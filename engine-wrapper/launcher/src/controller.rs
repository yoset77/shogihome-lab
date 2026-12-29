//! Serialized service operations with nonblocking status snapshots.
//! Tauri runs these blocking operations off its event loop. The operation
//! lock also excludes migration from startup and restart.

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};

trait MutexExt<T> {
    fn lock_recover(&self) -> MutexGuard<'_, T>;
}

impl<T> MutexExt<T> for Mutex<T> {
    fn lock_recover(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

use crate::error::LauncherError;
use crate::service::{self, RunningService, ServicePlan};
use crate::supervisor::{StatusSnapshot, Supervisor, SupervisorRequest, SupervisorState};

pub struct Controller {
    operation: Mutex<()>,
    supervisor: Mutex<Supervisor>,
    services: Mutex<HashMap<String, RunningService>>,
    quitting: AtomicBool,
}

impl Controller {
    pub fn new(names: &[&str]) -> Self {
        Self {
            operation: Mutex::new(()),
            supervisor: Mutex::new(Supervisor::new(names)),
            services: Mutex::new(HashMap::new()),
            quitting: AtomicBool::new(false),
        }
    }

    pub fn status(&self) -> StatusSnapshot {
        self.supervisor.lock_recover().snapshot()
    }

    fn recover_after_panic(&self) {
        service::stop_all(&mut self.services.lock_recover());
        let mut supervisor = self.supervisor.lock_recover();
        if matches!(
            supervisor.state(),
            SupervisorState::Starting | SupervisorState::Stopping
        ) {
            let generation = supervisor.generation();
            supervisor.complete(generation, false);
        }
    }

    pub fn start(
        &self,
        plan: impl FnOnce() -> Result<ServicePlan, LauncherError>,
    ) -> Result<u64, LauncherError> {
        let _operation = self.operation.lock_recover();
        match catch_unwind(AssertUnwindSafe(|| self.start_inner(plan))) {
            Ok(result) => result,
            Err(payload) => {
                self.recover_after_panic();
                Err(LauncherError::msg(format!(
                    "service startup failed unexpectedly: {}",
                    panic_message(payload)
                )))
            }
        }
    }

    fn start_inner(
        &self,
        plan: impl FnOnce() -> Result<ServicePlan, LauncherError>,
    ) -> Result<u64, LauncherError> {
        if self.quitting.load(Ordering::SeqCst) {
            return Err("launcher is quitting".into());
        }
        let generation = self
            .supervisor
            .lock_recover()
            .request(SupervisorRequest::Start)
            .ok_or("already running")?;
        let result = (|| {
            let plan = plan()?;
            crate::logs::rotate_logs(&plan.log_dir)?;
            let mut services = self.services.lock_recover();
            for spec in &plan.specs {
                if self.quitting.load(Ordering::SeqCst) {
                    return Err("startup cancelled".into());
                }
                match service::spawn_service(spec, &plan.log_dir) {
                    Ok(child) => {
                        services.insert(spec.name.clone(), child);
                    }
                    Err(error) => {
                        self.supervisor
                            .lock_recover()
                            .service_failed(generation, &spec.name);
                        return Err(LauncherError::msg(format!("{}: {error}", spec.name)));
                    }
                }
            }
            match service::wait_ready_until(
                &mut services,
                &plan.expectations,
                service::READY_TIMEOUT,
                || self.quitting.load(Ordering::SeqCst),
            ) {
                Ok(()) => {
                    let mut supervisor = self.supervisor.lock_recover();
                    for name in services.keys() {
                        supervisor.service_ready(generation, name);
                    }
                    Ok(())
                }
                Err(failed) => {
                    let mut supervisor = self.supervisor.lock_recover();
                    for name in &failed {
                        supervisor.service_failed(generation, name);
                    }
                    Err(format!("services not ready: {}", failed.join(", ")).into())
                }
            }
        })();
        if result.is_err() {
            service::stop_all(&mut self.services.lock_recover());
        }
        self.supervisor
            .lock_recover()
            .complete(generation, result.is_ok());
        result.map(|()| generation)
    }

    pub fn stop(&self) -> Result<(), LauncherError> {
        let _operation = self.operation.lock_recover();
        self.stop_inner()
    }

    fn stop_inner(&self) -> Result<(), LauncherError> {
        if self.status().state == SupervisorState::Stopped {
            return Ok(());
        }
        let generation = self
            .supervisor
            .lock_recover()
            .request(SupervisorRequest::Stop)
            .ok_or("cannot stop")?;
        service::stop_all(&mut self.services.lock_recover());
        self.supervisor.lock_recover().complete(generation, true);
        Ok(())
    }

    pub fn restart(
        &self,
        plan: impl FnOnce() -> Result<ServicePlan, LauncherError>,
    ) -> Result<u64, LauncherError> {
        let _operation = self.operation.lock_recover();
        match catch_unwind(AssertUnwindSafe(|| {
            self.stop_inner()?;
            std::thread::sleep(service::RESTART_SETTLE);
            self.start_inner(plan)
        })) {
            Ok(result) => result,
            Err(payload) => {
                self.recover_after_panic();
                Err(LauncherError::msg(format!(
                    "service restart failed unexpectedly: {}",
                    panic_message(payload)
                )))
            }
        }
    }

    /// Persist `.env` settings while holding the same operation lock that
    /// serializes start/stop/restart/migration. The server+wrapper snapshot
    /// used at startup is taken under this lock, so saving here prevents a
    /// mixed plan (new server values + old wrapper values) from forming.
    /// Current settings are loaded and validated with Node under the lock.
    pub fn save_settings(
        &self,
        values: &std::collections::HashMap<String, crate::settings::SettingValue>,
        paths: &crate::settings::EnvPaths,
        server_program: &std::path::Path,
    ) -> Result<(), LauncherError> {
        let _operation = self.operation.lock_recover();
        crate::settings::save_with_program(values, paths, Some(server_program))
    }

    pub fn quit(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        let _operation = self.operation.lock_recover();
        let generation = self
            .supervisor
            .lock_recover()
            .request(SupervisorRequest::Quit);
        service::stop_all(&mut self.services.lock_recover());
        if let Some(generation) = generation {
            self.supervisor.lock_recover().complete(generation, true);
        }
    }

    /// Poll on a background timer; never wait behind startup or shutdown.
    pub fn check_health(&self) {
        let _operation = match self.operation.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return,
        };
        if self.status().state != SupervisorState::Running {
            return;
        }
        let mut services = self.services.lock_recover();
        let failed: Vec<String> = services
            .iter_mut()
            .filter_map(|(name, service)| match service.child.try_wait() {
                Ok(None) => None,
                _ => Some(name.clone()),
            })
            .collect();
        if !failed.is_empty() {
            self.supervisor.lock_recover().runtime_failure(&failed);
            service::stop_all(&mut services);
        }
    }

    pub fn while_stopped<T>(
        &self,
        action: impl FnOnce() -> Result<T, LauncherError>,
    ) -> Result<T, LauncherError> {
        let _operation = self.operation.lock_recover();
        if !matches!(
            self.status().state,
            SupervisorState::Stopped | SupervisorState::Failed
        ) || self.quitting.load(Ordering::SeqCst)
        {
            return Err("stop services before migrating".into());
        }
        action()
    }
}

impl Drop for Controller {
    fn drop(&mut self) {
        service::stop_all(
            self.services
                .get_mut()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
    }
}

fn panic_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(message) = payload.downcast_ref::<&str>() {
        (*message).to_string()
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message.clone()
    } else {
        "unknown panic".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::ServiceStatus;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    fn fixture(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("controller-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("shogihome")).unwrap();
        std::fs::create_dir_all(dir.join("engine-wrapper")).unwrap();
        let mut reservations = Vec::new();
        for (folder, key, bind) in [
            ("shogihome", "PORT", "127.0.0.1"),
            ("engine-wrapper", "LISTEN_PORT", "0.0.0.0"),
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            std::fs::write(
                dir.join(folder).join(".env"),
                format!("{key}={port}\nBIND_ADDRESS={bind}\nWRAPPER_ACCESS_TOKEN=fixture-test-token-at-least-32-characters\n"),
            )
            .unwrap();
            reservations.push(listener);
        }
        dir
    }

    fn plan(dir: &Path, listening: bool) -> Result<ServicePlan, LauncherError> {
        let mut plan = service::portable_services(dir)?;
        for spec in &mut plan.specs {
            let port_key = if spec.name == "server" {
                "PORT"
            } else {
                "LISTEN_PORT"
            };
            spec.program = PathBuf::from(if cfg!(windows) { "python" } else { "python3" });
            spec.args = vec![
                "-c".into(),
                if listening {
                    format!("import os,socket,time; print(os.environ['WRAPPER_ACCESS_TOKEN'], flush=True); time.sleep(.2); s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind((os.environ['BIND_ADDRESS'],int(os.environ['{port_key}']))); s.listen(); time.sleep(60)")
                } else {
                    "import time; time.sleep(60)".into()
                },
            ];
        }
        Ok(plan)
    }

    fn wait_until(check: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !check() {
            assert!(Instant::now() < deadline, "condition timed out");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn start_snapshot_restart_and_crash_detection_use_real_children() {
        let dir = fixture("lifecycle");
        let controller = Arc::new(Controller::new(&["server", "wrapper"]));
        let worker = {
            let controller = controller.clone();
            let dir = dir.clone();
            std::thread::spawn(move || controller.start(|| plan(&dir, true)))
        };
        wait_until(|| controller.status().state == SupervisorState::Starting);
        // Reading status during startup must not wait for readiness or recurse.
        assert!(serde_json::to_string(&controller.status())
            .unwrap()
            .contains("starting"));
        worker.join().unwrap().unwrap();
        assert_eq!(controller.status().state, SupervisorState::Running);
        assert!(controller.while_stopped(|| Ok(())).is_err());
        assert!(controller.start(|| plan(&dir, true)).is_err());
        let old_pid = controller.services.lock().unwrap()["wrapper"].pid;
        controller.restart(|| plan(&dir, true)).unwrap();
        assert_eq!(controller.status().state, SupervisorState::Running);
        assert_ne!(controller.services.lock().unwrap()["wrapper"].pid, old_pid);
        assert!(
            std::fs::read_to_string(dir.join("engine-wrapper/logs/wrapper.log"))
                .unwrap()
                .contains("fixture-test-token-at-least-32-characters")
        );
        controller
            .services
            .lock()
            .unwrap()
            .get_mut("wrapper")
            .unwrap()
            .child
            .kill()
            .unwrap();
        wait_until(|| {
            controller.check_health();
            controller.status().state == SupervisorState::Failed
        });
        assert_eq!(
            controller.status().services["wrapper"],
            ServiceStatus::Failed
        );
        assert!(controller.services.lock().unwrap().is_empty());
        controller.stop().unwrap();
        assert_eq!(controller.status().state, SupervisorState::Stopped);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn quit_during_readiness_cancels_start_and_prevents_late_restart() {
        let dir = fixture("quit");
        let controller = Arc::new(Controller::new(&["server", "wrapper"]));
        let worker = {
            let controller = controller.clone();
            let dir = dir.clone();
            std::thread::spawn(move || controller.start(|| plan(&dir, false)))
        };
        wait_until(|| controller.status().state == SupervisorState::Starting);
        controller.quit();
        assert!(worker.join().unwrap().is_err());
        assert_eq!(controller.status().state, SupervisorState::Stopped);
        assert!(controller.services.lock().unwrap().is_empty());
        assert!(controller.restart(|| plan(&dir, true)).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn partial_spawn_failure_rolls_back_sibling() {
        let dir = fixture("rollback");
        let controller = Controller::new(&["server", "wrapper"]);
        assert!(controller
            .start(|| {
                let mut plan = plan(&dir, true)?;
                plan.specs[1].program = dir.join("nonexistent");
                Ok(plan)
            })
            .is_err());
        assert_eq!(controller.status().state, SupervisorState::Failed);
        assert!(controller.services.lock().unwrap().is_empty());
        controller.while_stopped(|| Ok(())).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn save_settings_shares_the_operation_lock_with_startup_snapshot() {
        use crate::settings::{EnvPaths, SettingValue};
        use std::sync::mpsc;
        let dir = fixture("save-lock");
        let controller = Arc::new(Controller::new(&["server", "wrapper"]));
        let (locked_tx, locked_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        // Hold the operation lock in the background (as start/migration do).
        // The holder signals once the lock is owned and only releases when
        // the test says so: no sleep-based assumptions about scheduling.
        let holder = {
            let controller = controller.clone();
            std::thread::spawn(move || {
                controller.while_stopped(|| {
                    locked_tx.send(()).expect("test must be listening");
                    release_rx.recv().expect("test must release the lock");
                    Ok(())
                })
            })
        };
        locked_rx.recv().expect("holder must acquire the lock");
        let paths = EnvPaths::new(&dir.join("shogihome"), &dir.join("engine-wrapper"));
        let mut values = HashMap::new();
        values.insert(
            "WRAPPER_ACCESS_TOKEN".to_string(),
            SettingValue::Text("locked-test-token-at-least-32-characters".to_string()),
        );
        let (done_tx, done_rx) = mpsc::channel();
        let saver = {
            let controller = controller.clone();
            std::thread::spawn(move || {
                let result =
                    controller.save_settings(&values, &paths, std::path::Path::new("node"));
                done_tx.send(result).expect("test must be listening");
            })
        };
        // While the lock is held, the saver must not complete. A broken
        // implementation (no shared lock) would finish immediately and fail
        // here; a correct one stays blocked without any timing guess.
        assert!(
            done_rx.recv_timeout(Duration::from_millis(300)).is_err(),
            "save_settings must wait for the operation lock"
        );
        release_tx.send(()).expect("holder must be waiting");
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("save must complete after release")
            .unwrap();
        saver.join().expect("saver thread must finish");
        holder.join().expect("holder thread must finish").unwrap();
        let server_env = std::fs::read_to_string(dir.join("shogihome").join(".env")).unwrap();
        let wrapper_env = std::fs::read_to_string(dir.join("engine-wrapper").join(".env")).unwrap();
        assert!(server_env.contains("locked-test-token-at-least-32-characters"));
        assert!(wrapper_env.contains("locked-test-token-at-least-32-characters"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovers_from_a_poisoned_operation_lock() {
        let controller = Controller::new(&["server", "wrapper"]);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _operation = controller.operation.lock().unwrap();
            panic!("poison operation lock");
        }));
        assert!(result.is_err());
        assert_eq!(controller.while_stopped(|| Ok(42)).unwrap(), 42);
        assert_eq!(controller.status().state, SupervisorState::Stopped);
        controller.stop().unwrap();
    }

    #[test]
    fn start_panic_stops_children_and_marks_failed() {
        let dir = fixture("start-panic");
        let controller = Controller::new(&["server", "wrapper"]);
        let service_plan = plan(&dir, false).unwrap();
        let log_dir = service_plan.log_dir.clone();
        let svc = service::spawn_service(&service_plan.specs[0], &log_dir).unwrap();
        #[cfg(target_os = "linux")]
        let pid = svc.pid;
        controller
            .services
            .lock()
            .unwrap()
            .insert(svc.name.clone(), svc);

        let error = controller
            .start(|| -> Result<ServicePlan, LauncherError> { panic!("startup panic") })
            .unwrap_err();
        assert!(error.to_string().contains("startup panic"));
        assert_eq!(controller.status().state, SupervisorState::Failed);
        assert!(controller.services.lock().unwrap().is_empty());
        #[cfg(target_os = "linux")]
        assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());

        controller.start(|| plan(&dir, true)).unwrap();
        assert_eq!(controller.status().state, SupervisorState::Running);
        controller.stop().unwrap();
        assert_eq!(controller.status().state, SupervisorState::Stopped);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
