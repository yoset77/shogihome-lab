//! `shogihome-wrapper`: standalone TCP relay between the ShogiHome server
//! and USI engines.
//!
//! Configuration (CLI > environment > `<config-dir>/.env` > defaults):
//! - `--config-dir <dir>` — directory holding `engines.json` and `.env`
//!   (default: `<exe-dir>/engine-wrapper` when it holds `engines.json`,
//!   else the directory containing this executable; never the process
//!   CWD and never an ancestor search).
//! - `BIND_ADDRESS` / `--bind-address` (default `127.0.0.1`)
//! - `LISTEN_PORT` / `--port` (default `4082`)
//! - `WRAPPER_ACCESS_TOKEN` (required outside loopback; at least 32 characters
//!   when set, and not all whitespace; unset/empty disables auth on loopback)
//! - `ENGINE_HIGH_QOS` (default false; Windows engine processes only)
//! - `--no-env-file` — skip `<config-dir>/.env` (the launcher passes this
//!   and hands over an already-resolved environment snapshot instead).
//!
//! File values are literal (`${VAR}` is not expanded). An explicitly
//! exported (even empty) environment variable always wins over the file.
//!
//! Only `BIND_ADDRESS`, `LISTEN_PORT`, `WRAPPER_ACCESS_TOKEN`, and
//! `ENGINE_HIGH_QOS` are read from `<config-dir>/.env`. Other entries are
//! ignored and never reach engines: engines inherit the OS/launcher process
//! environment except `WRAPPER_ACCESS_TOKEN` (PATH and system-wide GPU/library
//! setup belong there). The launcher forwards the same four keys to supervised
//! wrappers, so standalone
//! and supervised launches observe the same engine environment.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinSet;

mod admission;
mod auth;
mod config;
mod encoding;
mod line_reader;
mod process;
mod relay;

use crate::admission::ConnectionLimits;
use crate::config::{load_engines, log, resolve_config_dir};
use crate::relay::{handle_connection, RelayContext};

/// Graceful-shutdown deadline for live sessions (matches Node's 10s).
const SHUTDOWN_DEADLINE: Duration = Duration::from_secs(10);
const ACCEPT_ERROR_INITIAL_BACKOFF: Duration = Duration::from_millis(50);
const ACCEPT_ERROR_MAX_BACKOFF: Duration = Duration::from_secs(1);
const ACCEPT_ERROR_LOG_INTERVAL: Duration = Duration::from_secs(5);

struct AcceptErrorState {
    consecutive: u32,
    suppressed: u64,
    last_log: Option<Instant>,
}

impl AcceptErrorState {
    fn new() -> Self {
        Self {
            consecutive: 0,
            suppressed: 0,
            last_log: None,
        }
    }

    fn record_success(&mut self) {
        self.consecutive = 0;
    }

    /// Returns the retry delay and, when a log should be emitted, the number
    /// of errors suppressed since the previous log entry.
    fn record_error(&mut self, now: Instant) -> (Duration, Option<u64>) {
        self.consecutive = self.consecutive.saturating_add(1);
        let shift = self.consecutive.saturating_sub(1).min(5);
        let delay = ACCEPT_ERROR_INITIAL_BACKOFF
            .saturating_mul(1u32 << shift)
            .min(ACCEPT_ERROR_MAX_BACKOFF);
        let should_log = match self.last_log {
            Some(last) => now.duration_since(last) >= ACCEPT_ERROR_LOG_INTERVAL,
            None => true,
        };
        if should_log {
            self.last_log = Some(now);
            (delay, Some(std::mem::take(&mut self.suppressed)))
        } else {
            self.suppressed = self.suppressed.saturating_add(1);
            (delay, None)
        }
    }
}

fn print_usage() {
    eprintln!(
        "usage: shogihome-wrapper [--config-dir DIR] [--bind-address ADDR] [--port PORT] [--no-env-file]"
    );
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let mut config_override: Option<PathBuf> = None;
    let mut cli_bind: Option<String> = None;
    let mut cli_port: Option<u16> = None;
    let mut no_env_file = false;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--config-dir" => {
                i += 1;
                match args.get(i) {
                    Some(dir) if !dir.starts_with("--") => {
                        config_override = Some(PathBuf::from(dir));
                    }
                    _ => {
                        eprintln!("missing value for --config-dir");
                        print_usage();
                        std::process::exit(2);
                    }
                }
            }
            "--bind-address" => {
                i += 1;
                match args.get(i) {
                    Some(addr) if !addr.starts_with("--") => {
                        cli_bind = Some(addr.clone());
                    }
                    _ => {
                        eprintln!("missing value for --bind-address");
                        print_usage();
                        std::process::exit(2);
                    }
                }
            }
            "--port" => {
                i += 1;
                match args.get(i).and_then(|v| v.parse::<u16>().ok()) {
                    Some(p) => cli_port = Some(p),
                    None => {
                        eprintln!("missing or invalid value for --port");
                        print_usage();
                        std::process::exit(2);
                    }
                }
            }
            "--no-env-file" => no_env_file = true,
            "--help" | "-h" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            other => {
                eprintln!("unknown argument: {other}");
                print_usage();
                std::process::exit(2);
            }
        }
        i += 1;
    }

    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    let config_dir = resolve_config_dir(&exe, config_override.as_deref());

    let file_values = if no_env_file {
        std::collections::HashMap::new()
    } else {
        let content = match shogihome_env_file::read_env_file(&config_dir.join(".env")) {
            Ok(content) => content,
            Err(e) => {
                eprintln!("failed to read {}: {e}", config_dir.join(".env").display());
                std::process::exit(1);
            }
        };
        shogihome_env_file::parse_env(&content)
    };
    let mut env_values = std::collections::HashMap::new();
    for key in [
        "BIND_ADDRESS",
        "LISTEN_PORT",
        "WRAPPER_ACCESS_TOKEN",
        "ENGINE_HIGH_QOS",
    ] {
        // Presence (even empty) beats the file.
        if let Ok(value) = std::env::var(key) {
            env_values.insert(key.to_string(), value);
        }
    }
    let runtime =
        match crate::config::resolve_runtime(cli_bind, cli_port, &env_values, &file_values) {
            Ok(runtime) => runtime,
            Err(e) => {
                eprintln!("invalid wrapper configuration: {e}");
                std::process::exit(2);
            }
        };

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");
    let exit = rt.block_on(async_main(
        config_dir,
        runtime.bind,
        runtime.port,
        runtime.token,
        runtime.engine_high_qos,
    ));
    // A stalled registry read owns no engine and may still be running.
    rt.shutdown_timeout(Duration::from_secs(1));
    exit
}

async fn async_main(
    config_dir: PathBuf,
    bind: String,
    port: u16,
    token: Option<String>,
    engine_high_qos: bool,
) -> ExitCode {
    #[cfg(not(windows))]
    if engine_high_qos {
        log::warn_compat("ENGINE_HIGH_QOS is supported only on Windows; ignoring it");
    }
    let listener = match TcpListener::bind((bind.as_str(), port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("failed to bind {bind}:{port}: {e}");
            std::process::exit(1);
        }
    };
    let listen_addr = match listener.local_addr() {
        Ok(address) => address,
        Err(e) => {
            eprintln!("failed to inspect wrapper listener: {e}");
            std::process::exit(1);
        }
    };
    if let Err(e) = crate::config::validate_bind_auth(listen_addr.ip(), token.is_some()) {
        eprintln!("invalid wrapper configuration: {e}");
        std::process::exit(2);
    }
    let engines = load_engines(&config_dir);
    log::info(&format!(
        "shogihome-wrapper listening on {listen_addr} ({} engines, config {})",
        engines.len(),
        config_dir.display()
    ));
    for e in &engines {
        let id = e.get("id").and_then(|v| v.as_str()).unwrap_or("?");
        let name = e.get("name").and_then(|v| v.as_str()).unwrap_or("?");
        let path = e.get("path").and_then(|v| v.as_str()).unwrap_or("?");
        log::info(&format!("  - {id}: {name} ({path})"));
    }

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let ctx = RelayContext {
        config_dir: Arc::from(config_dir),
        access_token: token.map(|t| Arc::from(t.as_str())),
        #[cfg(windows)]
        engine_high_qos,
        shutdown: shutdown_rx,
    };

    let shutdown_signal = wait_for_signal();
    tokio::pin!(shutdown_signal);
    let mut sessions = JoinSet::new();
    let limits = ConnectionLimits::new();
    let mut rejected = 0u64;
    let mut last_rejection_log = tokio::time::Instant::now();
    let mut accept_errors = AcceptErrorState::new();
    loop {
        tokio::select! {
            biased;
            _ = &mut shutdown_signal => break,
            _ = sessions.join_next(), if !sessions.is_empty() => {},
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    accept_errors.record_success();
                    let Some(permit) = limits.try_accept() else {
                        drop(stream);
                        rejected = rejected.saturating_add(1);
                        if last_rejection_log.elapsed() >= std::time::Duration::from_secs(5) {
                            log::warn_compat(&format!("connection capacity exceeded; rejected {rejected} connections"));
                            rejected = 0;
                            last_rejection_log = tokio::time::Instant::now();
                        }
                        continue;
                    };
                    let ctx = ctx.clone();
                    sessions.spawn(async move {
                        handle_connection(stream, ctx, permit).await;
                    });
                }
                Err(e) => {
                    let (delay, suppressed) = accept_errors.record_error(Instant::now());
                    if let Some(suppressed) = suppressed {
                        let suffix = if suppressed == 0 {
                            String::new()
                        } else {
                            format!(" ({suppressed} earlier errors suppressed)")
                        };
                        log::warn_compat(&format!("accept failed: {e}{suffix}"));
                    }
                    tokio::select! {
                        biased;
                        _ = &mut shutdown_signal => break,
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            },
        }
    }

    drop(listener);
    log::info("shutdown requested; draining sessions");
    shutdown_tx.send_replace(true);
    drain_sessions(&mut sessions, SHUTDOWN_DEADLINE).await
}

async fn drain_sessions(sessions: &mut JoinSet<()>, deadline: Duration) -> ExitCode {
    let drain = async { while sessions.join_next().await.is_some() {} };
    if tokio::time::timeout(deadline, drain).await.is_ok() {
        log::info("all sessions closed; exiting");
        return ExitCode::SUCCESS;
    }
    log::warn_compat("shutdown deadline exceeded; forcing session cleanup");
    // Wait for cancellation to drop every owned engine and kill its tree.
    sessions.shutdown().await;
    ExitCode::FAILURE
}

#[cfg(test)]
mod accept_error_tests {
    use super::*;

    #[test]
    fn accept_errors_back_off_and_rate_limit_logs() {
        let mut state = AcceptErrorState::new();
        let start = Instant::now();

        assert_eq!(
            state.record_error(start),
            (Duration::from_millis(50), Some(0))
        );
        assert_eq!(
            state.record_error(start + Duration::from_millis(10)),
            (Duration::from_millis(100), None)
        );
        assert_eq!(
            state.record_error(start + Duration::from_secs(5)),
            (Duration::from_millis(200), Some(1))
        );
        for _ in 0..10 {
            state.record_error(start + Duration::from_secs(5));
        }
        assert_eq!(
            state.record_error(start + Duration::from_secs(11)),
            (Duration::from_secs(1), Some(10))
        );

        state.record_success();
        assert_eq!(
            state.record_error(start + Duration::from_secs(20)),
            (Duration::from_millis(50), Some(0))
        );
    }
}

async fn wait_for_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate()).expect("failed to watch SIGTERM");
        let hangup = async {
            // Preserve an ignored SIGHUP inherited from nohup.
            if sighup_is_ignored().expect("failed to inspect SIGHUP disposition") {
                std::future::pending().await
            } else {
                signal(SignalKind::hangup())
                    .expect("failed to watch SIGHUP")
                    .recv()
                    .await
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = term.recv() => {},
            _ = hangup => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(unix)]
fn sighup_is_ignored() -> std::io::Result<bool> {
    // SAFETY: A zeroed sigaction is valid; a null new action only queries the current one.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        if libc::sigaction(libc::SIGHUP, std::ptr::null(), &mut action) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(action.sa_sigaction == libc::SIG_IGN)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::path::Path;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn shutdown_deadline_cleans_up_the_session_engine_tree() {
        let mut child =
            shogihome_process::spawn_async_engine(Path::new("/bin/sh"), Path::new("/")).unwrap();
        let mut stdin = child.stdin().take().unwrap();
        let mut stdout = BufReader::new(child.stdout().take().unwrap());
        stdin
            .write_all(b"sleep 60 & echo ready; wait\n")
            .await
            .unwrap();
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(3), stdout.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(line, "ready\n");

        let mut sessions = JoinSet::new();
        sessions.spawn(async move {
            let _child = child;
            std::future::pending().await
        });
        assert_eq!(
            drain_sessions(&mut sessions, Duration::from_millis(50)).await,
            ExitCode::FAILURE
        );
        assert!(sessions.is_empty());
        // The sleeper inherits stdout; killing only the shell would leave it open.
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), stdout.read_line(&mut line))
                .await
                .unwrap()
                .unwrap(),
            0
        );
    }
}
