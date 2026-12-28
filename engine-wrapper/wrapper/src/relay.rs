//! Per-connection TCP relay between the server and one engine process.
//!
//! Protocol (see `docs/architecture/remote-engine.md` "Wrapper to USI Engine"):
//! - optional CRAM-SHA256 auth, then one command line (`list` / `run <id>`
//!   / legacy `research` / `game`);
//! - `list` writes the full `engines.json` array and closes (server parses
//!   on EOF);
//! - after `run`, every client line is engine input; configured options are
//!   injected once immediately before the first forwarded `isready`;
//! - one buffered input stream survives all phases, so `run`+`usi` arriving
//!   in a single TCP read is never lost;
//! - any auth failure fails closed: buffered `run` lines are never processed
//!   and no engine is spawned.

use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::TcpStream;
use tokio::sync::watch;

use crate::admission::ConnectionPermit;
use crate::auth;
use crate::config::{
    find_engine, format_option, load_engines, load_engines_document, log, resolve_engine_path,
};
use crate::encoding::{decode_line, MAX_LINE_BYTES};
use crate::line_reader::read_line_bounded;
use crate::process::{is_not_found, spawn_engine, EngineChild};

const QUIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const TERM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
const DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);
/// Maximum raw stderr bytes retained for one log line. Longer lines are
/// logged with a truncation marker instead of ending the session.
const MAX_ENGINE_STDERR_LINE_BYTES: usize = 16 * 1024;
/// Upper bound for one socket/stdin write (including flush). Every relay
/// write races this timeout against listener shutdown so a peer that stops
/// reading can never wedge termination or cancellation.
const WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Shared per-listener state cloned into each connection task.
#[derive(Clone)]
pub struct RelayContext {
    pub config_dir: Arc<Path>,
    pub access_token: Option<Arc<str>>,
    #[cfg(windows)]
    pub engine_high_qos: bool,
    pub shutdown: watch::Receiver<bool>,
}

/// Serve one client connection until close. Owns the engine child (if any)
/// and runs exactly one cleanup at the end.
///
/// Pre-spawn I/O races listener shutdown: no child is owned yet, so shutdown
/// can end the connection without waiting for the configuration read.
pub async fn handle_connection(stream: TcpStream, ctx: RelayContext, mut permit: ConnectionPermit) {
    let (read_half, write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let mut writer = write_half;
    let mut shutdown = ctx.shutdown.clone();
    if *shutdown.borrow() {
        let _ = writer.shutdown().await;
        return;
    }

    // One absolute deadline covers auth and the first command, including trickled input.
    // No engine exists yet, so cancelling this future only needs to drop the socket.
    let initial = tokio::time::timeout_at(permit.deadline, async {
        if let Some(token) = ctx.access_token.clone() {
            if !handshake(&mut reader, &mut writer, &token, &mut shutdown).await {
                return None;
            }
        }
        read_line_cancel(&mut reader, &mut shutdown).await
    })
    .await;
    let command = match initial {
        Ok(Some(line)) => line,
        _ => return,
    };
    permit.finish_initial();

    if command == "list" {
        let Some(document) =
            load_registry(&ctx.config_dir, &mut shutdown, load_engines_document).await
        else {
            return;
        };
        // Forward the document verbatim so the server can read resource
        // settings; legacy array roots still arrive as an array.
        let body = match document {
            Ok(document) => serde_json::to_string(&document).unwrap_or_else(|_| "[]".to_string()),
            Err(err) => {
                log::warn_compat(&err);
                "[]".to_string()
            }
        };
        let mut payload = body.into_bytes();
        payload.push(b'\n');
        let _ = socket_write(&mut writer, &payload, &mut shutdown).await;
        let _ = writer.shutdown().await;
        return;
    }

    let engine_id = if let Some(id) = command.strip_prefix("run ") {
        id.trim().to_string()
    } else if command == "research" || command == "game" {
        command.clone()
    } else {
        write_error(
            &mut writer,
            "WRAPPER_ERROR: Invalid command. Use 'list' or 'run <id>'.",
            &mut shutdown,
        )
        .await;
        return;
    };

    let Some(engines) = load_registry(&ctx.config_dir, &mut shutdown, load_engines).await else {
        return;
    };
    let Some(def) = find_engine(&engines, &engine_id) else {
        write_error(
            &mut writer,
            &format!("WRAPPER_ERROR: Engine ID '{engine_id}' not found."),
            &mut shutdown,
        )
        .await;
        return;
    };
    let Some(path_str) = def.get("path").and_then(|v| v.as_str()) else {
        write_error(
            &mut writer,
            "WRAPPER_ERROR: Engine path configuration error.",
            &mut shutdown,
        )
        .await;
        return;
    };
    let Some((engine_path, engine_dir)) = resolve_engine_path(&ctx.config_dir, path_str) else {
        write_error(
            &mut writer,
            "WRAPPER_ERROR: Engine path configuration error.",
            &mut shutdown,
        )
        .await;
        return;
    };

    // Snapshot configured options at spawn time (insertion order preserved).
    let option_lines: Vec<String> = def
        .get("options")
        .and_then(|v| v.as_object())
        .map(|map| {
            map.iter()
                .filter_map(|(name, value)| match format_option(name, value) {
                    Some(line) => Some(line),
                    None => {
                        log::warn_compat(&format!("skipping option with invalid value: {name}"));
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    let mut child = match spawn_engine(&engine_path, &engine_dir) {
        Ok(child) => child,
        Err(e) => {
            log::warn_compat(&format!("failed to start engine '{engine_id}': {e}"));
            let msg = if is_not_found(&e) {
                "WRAPPER_ERROR: Engine executable not found."
            } else {
                "WRAPPER_ERROR: Failed to start engine process."
            };
            write_error(&mut writer, msg, &mut shutdown).await;
            return;
        }
    };
    #[cfg(windows)]
    if ctx.engine_high_qos {
        if crate::process::is_batch_script(&engine_path) {
            log::warn_compat(&format!(
                "HighQoS for engine '{engine_id}' applies to cmd.exe, not necessarily the engine launched by the script"
            ));
        }
        if let Err(e) = child.set_high_qos() {
            log::warn_compat(&format!(
                "failed to set HighQoS for engine '{engine_id}': {e}"
            ));
        }
    }
    let engine_pid = child.id();
    log::info(&format!(
        "started engine '{engine_id}' path {} pid {:?}",
        engine_path.display(),
        engine_pid
    ));
    let stderr_prefix = format!("engine '{engine_id}' pid {engine_pid} stderr");

    let stdin = relay_loop(
        &mut reader,
        &mut writer,
        &mut child,
        option_lines,
        &ctx,
        &stderr_prefix,
    )
    .await;
    cleanup(&mut writer, &mut child, stdin).await;
}

async fn load_registry<T: Send + 'static>(
    config_dir: &Arc<Path>,
    shutdown: &mut watch::Receiver<bool>,
    load: fn(&Path) -> T,
) -> Option<T> {
    let config_dir = Arc::clone(config_dir);
    tokio::select! {
        biased;
        _ = shutdown.changed() => None,
        result = tokio::task::spawn_blocking(move || load(&config_dir)) => match result {
            Ok(value) => Some(value),
            Err(err) => {
                log::warn_compat(&format!("engine registry load task failed: {err}"));
                None
            }
        }
    }
}

/// CRAM-SHA256 handshake. Returns true when the client may proceed.
/// Every wait races shutdown: aborting here owns no child, so there is
/// nothing to clean up beyond closing the socket.
async fn handshake(
    reader: &mut BufReader<OwnedReadHalf>,
    writer: &mut OwnedWriteHalf,
    token: &str,
    shutdown: &mut watch::Receiver<bool>,
) -> bool {
    let nonce = auth::generate_nonce();
    let challenge = format!("auth_cram_sha256 {nonce}\n");
    if socket_write(writer, challenge.as_bytes(), shutdown)
        .await
        .is_err()
    {
        return false;
    }
    let line = match read_line_cancel(reader, shutdown).await {
        Some(line) => line,
        None => return false,
    };
    if let Some(digest) = line.strip_prefix("auth ") {
        if auth::verify_digest(token, &nonce, digest.trim()) {
            return socket_write(writer, b"auth_ok\n", shutdown).await.is_ok();
        }
        log::warn_compat("authentication failed");
        write_error(writer, "WRAPPER_ERROR: Authentication failed", shutdown).await;
        return false;
    }
    log::warn_compat("unexpected command during auth");
    write_error(writer, "WRAPPER_ERROR: Authentication required", shutdown).await;
    false
}

/// Read one `\n`-terminated line, returning the trimmed text.
/// `None` on EOF (no bytes), read error, oversized line, or listener
/// shutdown. Buffered bytes stay in `reader`. Only used before an engine
/// is spawned, where ending the whole connection is always safe.
///
/// Bounded while reading (see `line_reader`): a peer that never sends `\n`
/// cannot grow memory without bound.
async fn read_line_cancel(
    reader: &mut BufReader<OwnedReadHalf>,
    shutdown: &mut watch::Receiver<bool>,
) -> Option<String> {
    let mut buf = Vec::new();
    read_line_bounded(reader, &mut buf, shutdown).await
}

async fn write_error(writer: &mut OwnedWriteHalf, msg: &str, shutdown: &mut watch::Receiver<bool>) {
    let mut payload = msg.as_bytes().to_vec();
    payload.push(b'\n');
    let _ = socket_write(writer, &payload, shutdown).await;
    let _ = writer.shutdown().await;
}

/// Bidirectional relay until client EOF, engine exit, write failure, or
/// listener shutdown. All writes to the engine stdin and to the socket pass
/// through this single loop, so output bytes can never interleave.
///
/// Returns the engine stdin handle still open so cleanup can deliver `quit`
/// before closing it (closing stdin first would let the engine exit on EOF
/// without ever seeing `quit`, unlike both previous wrappers).
async fn relay_loop(
    reader: &mut BufReader<OwnedReadHalf>,
    writer: &mut OwnedWriteHalf,
    child: &mut EngineChild,
    option_lines: Vec<String>,
    ctx: &RelayContext,
    stderr_prefix: &str,
) -> Option<tokio::process::ChildStdin> {
    let mut stdin = child.stdin().take();
    let mut stdout: Option<Box<dyn AsyncRead + Unpin + Send>> =
        child.stdout().take().map(|p| Box::new(p) as _);
    let mut stderr: Option<Box<dyn AsyncRead + Unpin + Send>> =
        child.stderr().take().map(|p| Box::new(p) as _);
    let mut options_applied = false;
    let mut shutdown = ctx.shutdown.clone();

    let mut cbuf: Vec<u8> = Vec::new();
    let mut obuf: Vec<u8> = Vec::new();
    let mut stderr_lines = EngineStderrBuffer::default();
    let mut otmp = vec![0u8; 8192];
    let mut etmp = vec![0u8; 8192];
    let mut stdout_eof = stdout.is_none();
    let mut stderr_eof = stderr.is_none();

    loop {
        // Inner line read gets its own shutdown handle: the outer branch
        // already borrows `shutdown` mutably, and two mutable borrows of
        // the same receiver are rejected.
        let mut line_shutdown = shutdown.clone();
        tokio::select! {
            biased;

            _ = shutdown.changed() => break,

            result = child.wait() => {
                match result {
                    Ok(status) => log::info(&format!("engine exited with {status}")),
                    Err(e) => log::warn_compat(&format!("engine wait failed: {e}")),
                }
                // Reaped leaders may leave helpers holding the inherited pipes.
                child.terminate_tree(false);
                // Preserve buffered terminal output, but never wait indefinitely
                // on a pipe or on a client that has stopped reading. Stderr is
                // logged locally and must not depend on the client socket.
                let _ = tokio::time::timeout(DRAIN_TIMEOUT, async {
                    tokio::join!(
                        async {
                            if let Some(out) = stdout.as_mut() {
                                let _ =
                                    drain_stream(out, &mut obuf, writer, &mut shutdown).await;
                            }
                        },
                        async {
                            if let Some(err) = stderr.as_mut() {
                                drain_stderr(err, &mut stderr_lines, stderr_prefix).await;
                            }
                        },
                    );
                })
                .await;
                break;
            }

            command = read_line_bounded(reader, &mut cbuf, &mut line_shutdown), if stdin.is_some() => {
                match command {
                    None => break, // Client FIN, oversize, error, or shutdown.
                    Some(command) => {
                        let Some(stdin) = stdin.as_mut() else { break };
                        if command == "isready" && !options_applied {
                            let mut failed = false;
                            for line in &option_lines {
                                let mut payload = line.as_bytes().to_vec();
                                payload.push(b'\n');
                                if stdin_write(stdin, &payload, &mut shutdown).await.is_err() {
                                    failed = true;
                                    break;
                                }
                            }
                            if failed {
                                break;
                            }
                            options_applied = true;
                        }
                        let mut payload = command.into_bytes();
                        payload.push(b'\n');
                        if stdin_write(stdin, &payload, &mut shutdown).await.is_err() {
                            break;
                        }
                    }
                }
            }

            result = async {
                match stdout.as_mut() {
                    Some(out) => out.read(&mut otmp).await,
                    None => std::future::pending().await,
                }
            }, if !stdout_eof => {
                match result {
                    Ok(0) => {
                        stdout_eof = true;
                        if flush_line(&mut obuf, writer, &mut shutdown).await.is_err() {
                            break;
                        }
                    }
                    Ok(n) => {
                        if forward_bytes(&otmp[..n], &mut obuf, writer, &mut shutdown).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => stdout_eof = true,
                }
            }

            result = async {
                match stderr.as_mut() {
                    Some(err) => err.read(&mut etmp).await,
                    None => std::future::pending().await,
                }
            }, if !stderr_eof => {
                match result {
                    Ok(0) => {
                        stderr_eof = true;
                        finish_stderr_lines(&mut stderr_lines, stderr_prefix);
                    }
                    Ok(n) => {
                        log_stderr_chunk(&mut stderr_lines, &etmp[..n], stderr_prefix);
                    }
                    Err(_) => {
                        stderr_eof = true;
                        finish_stderr_lines(&mut stderr_lines, stderr_prefix);
                    }
                }
            }
        }

        // Both output streams closed while the client is still here: the
        // engine is going away; stop relaying and let cleanup reap it.
        if stdout_eof && stderr_eof {
            // Give the child a moment to report its exit status first.
            break;
        }
    }

    // Flush any buffered stderr line on every exit path so logging does not
    // depend on the relay staying open.
    finish_stderr_lines(&mut stderr_lines, stderr_prefix);
    stdin
}

/// Write one payload to the socket, racing shutdown and a per-write timeout.
/// `Err(())` means the relay loop must stop: shutdown, timeout, or a write
/// failure (all route to the single cleanup path).
async fn socket_write(
    writer: &mut OwnedWriteHalf,
    data: &[u8],
    shutdown: &mut watch::Receiver<bool>,
) -> Result<(), ()> {
    tokio::select! {
        biased;
        _ = shutdown.changed() => Err(()),
        res = tokio::time::timeout(WRITE_TIMEOUT, writer.write_all(data)) => {
            match res {
                Ok(Ok(())) => Ok(()),
                _ => Err(()),
            }
        }
    }?;
    tokio::select! {
        biased;
        _ = shutdown.changed() => Err(()),
        res = tokio::time::timeout(WRITE_TIMEOUT, writer.flush()) => {
            match res {
                Ok(Ok(())) => Ok(()),
                _ => Err(()),
            }
        }
    }
}

/// Write one payload to the engine stdin under the same cancel/timeout
/// budget as socket writes.
async fn stdin_write(
    stdin: &mut tokio::process::ChildStdin,
    data: &[u8],
    shutdown: &mut watch::Receiver<bool>,
) -> Result<(), ()> {
    tokio::select! {
        biased;
        _ = shutdown.changed() => Err(()),
        res = tokio::time::timeout(WRITE_TIMEOUT, stdin.write_all(data)) => {
            match res {
                Ok(Ok(())) => Ok(()),
                _ => Err(()),
            }
        }
    }?;
    tokio::select! {
        biased;
        _ = shutdown.changed() => Err(()),
        res = tokio::time::timeout(WRITE_TIMEOUT, stdin.flush()) => {
            match res {
                Ok(Ok(())) => Ok(()),
                _ => Err(()),
            }
        }
    }
}

/// Forward complete lines, retaining only the unfinished line between reads.
/// An oversized line or socket write failure ends the relay.
async fn forward_bytes(
    chunk: &[u8],
    pending: &mut Vec<u8>,
    writer: &mut OwnedWriteHalf,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<(), ()> {
    for fragment in chunk.split_inclusive(|&byte| byte == b'\n') {
        if pending.len() + fragment.len() > MAX_LINE_BYTES {
            log::warn_compat(&format!(
                "engine output line exceeds {MAX_LINE_BYTES} bytes; closing relay"
            ));
            return Err(());
        }
        pending.extend_from_slice(fragment);
        if fragment.ends_with(b"\n") {
            flush_line(pending, writer, shutdown).await?;
        }
    }
    Ok(())
}

/// Forward a complete line or an unterminated trailing line at EOF.
async fn flush_line(
    pending: &mut Vec<u8>,
    writer: &mut OwnedWriteHalf,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<(), ()> {
    if pending.is_empty() {
        return Ok(());
    }
    let text = decode_line(trim_newline(pending));
    pending.clear();
    let mut payload = text.into_bytes();
    payload.push(b'\n');
    socket_write(writer, &payload, shutdown).await
}

fn trim_newline(line: &[u8]) -> &[u8] {
    let mut end = line.len();
    while end > 0 && (line[end - 1] == b'\n' || line[end - 1] == b'\r') {
        end -= 1;
    }
    &line[..end]
}

#[derive(Debug, PartialEq, Eq)]
struct StderrLine {
    text: String,
    truncated: bool,
}

/// Bounded line buffer for engine stderr. Stderr is log-only: complete lines
/// are decoded and logged, while oversized lines retain a bounded prefix and
/// are marked truncated so a noisy engine cannot grow memory or end the relay.
#[derive(Default)]
struct EngineStderrBuffer {
    pending: Vec<u8>,
    truncated: bool,
}

impl EngineStderrBuffer {
    fn push(&mut self, chunk: &[u8]) -> Vec<StderrLine> {
        let mut lines = Vec::new();
        let mut start = 0;
        for (index, &byte) in chunk.iter().enumerate() {
            if byte != b'\n' {
                continue;
            }
            self.append(&chunk[start..index]);
            if let Some(line) = self.flush() {
                lines.push(line);
            }
            start = index + 1;
        }
        self.append(&chunk[start..]);
        lines
    }

    fn finish(&mut self) -> Option<StderrLine> {
        self.flush()
    }

    fn append(&mut self, bytes: &[u8]) {
        let remaining = MAX_ENGINE_STDERR_LINE_BYTES.saturating_sub(self.pending.len());
        if bytes.len() > remaining {
            self.pending.extend_from_slice(&bytes[..remaining]);
            self.truncated = true;
        } else {
            self.pending.extend_from_slice(bytes);
        }
    }

    fn flush(&mut self) -> Option<StderrLine> {
        let truncated = std::mem::replace(&mut self.truncated, false);
        let pending = std::mem::take(&mut self.pending);
        let trimmed = trim_newline(&pending);
        if trimmed.is_empty() && !truncated {
            return None;
        }
        let text = decode_line(trimmed);
        if text.is_empty() && !truncated {
            return None;
        }
        Some(StderrLine { text, truncated })
    }
}

fn log_stderr_line(prefix: &str, line: StderrLine) {
    if line.truncated {
        log::warn_compat(&format!("{prefix}: {} [truncated]", line.text));
    } else {
        log::info(&format!("{prefix}: {}", line.text));
    }
}

fn log_stderr_chunk(buffer: &mut EngineStderrBuffer, chunk: &[u8], prefix: &str) {
    for line in buffer.push(chunk) {
        log_stderr_line(prefix, line);
    }
}

fn finish_stderr_lines(buffer: &mut EngineStderrBuffer, prefix: &str) {
    if let Some(line) = buffer.finish() {
        log_stderr_line(prefix, line);
    }
}

/// Read a pipe to EOF, forwarding everything (used after engine exit).
/// Stops early on a dead client so the post-exit drain cannot wedge cleanup.
async fn drain_stream(
    pipe: &mut (dyn AsyncRead + Unpin + Send),
    pending: &mut Vec<u8>,
    writer: &mut OwnedWriteHalf,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<(), ()> {
    let mut tmp = vec![0u8; 8192];
    loop {
        match pipe.read(&mut tmp).await {
            Ok(0) => break,
            Ok(n) => forward_bytes(&tmp[..n], pending, writer, shutdown).await?,
            Err(_) => break,
        }
    }
    flush_line(pending, writer, shutdown).await
}

/// Read engine stderr to EOF, logging each bounded line (used after engine exit).
async fn drain_stderr(
    pipe: &mut (dyn AsyncRead + Unpin + Send),
    buffer: &mut EngineStderrBuffer,
    prefix: &str,
) {
    let mut tmp = vec![0u8; 8192];
    loop {
        match pipe.read(&mut tmp).await {
            Ok(0) => break,
            Ok(n) => log_stderr_chunk(buffer, &tmp[..n], prefix),
            Err(_) => break,
        }
    }
    finish_stderr_lines(buffer, prefix);
}

/// Idempotent end-of-session cleanup: `quit` -> 5s -> tree SIGTERM/taskkill
/// -> 3s -> tree SIGKILL, then close the client socket. Already-exited
/// engines skip escalation; every child is reaped with `wait()`.
async fn cleanup(
    writer: &mut OwnedWriteHalf,
    child: &mut EngineChild,
    mut stdin: Option<tokio::process::ChildStdin>,
) {
    match child.try_wait() {
        Ok(Some(status)) => {
            log::info(&format!("engine already exited with {status}"));
        }
        Ok(None) => {
            if stdin.is_none() {
                stdin = child.stdin().take();
            }
            // The whole quit handshake shares QUIT_TIMEOUT: the write itself
            // must not extend the documented "quit -> 5s -> terminate" bound.
            let quit_deadline = std::time::Instant::now() + QUIT_TIMEOUT;
            if let Some(mut stdin) = stdin {
                let remaining = quit_deadline.saturating_duration_since(std::time::Instant::now());
                if !remaining.is_zero() {
                    let _ = tokio::time::timeout(remaining, async {
                        stdin.write_all(b"quit\n").await?;
                        stdin.flush().await
                    })
                    .await;
                }
                drop(stdin);
            }
            let remaining = quit_deadline.saturating_duration_since(std::time::Instant::now());
            // When the quit write consumed the whole budget, skip straight to
            // escalation instead of waiting with a zero timeout.
            let graceful: bool = if remaining.is_zero() {
                false
            } else {
                match tokio::time::timeout(remaining, child.wait()).await {
                    Ok(Ok(status)) => {
                        log::info(&format!("engine exited gracefully with {status}"));
                        true
                    }
                    _ => false,
                }
            };
            // `graceful` replaces the old match arm; escalation below handles
            // the non-graceful case uniformly.
            match graceful {
                true => {}
                false => {
                    log::warn_compat("engine did not exit after quit; escalating");
                    child.terminate_tree(true);
                    match tokio::time::timeout(TERM_TIMEOUT, child.wait()).await {
                        Ok(Ok(status)) => {
                            log::info(&format!("engine exited after terminate with {status}"));
                        }
                        _ => {
                            log::warn_compat("engine did not terminate; killing");
                            child.terminate_tree(false);
                            let _ = child.wait().await;
                        }
                    }
                }
            }
        }
        Err(e) => {
            log::warn_compat(&format!("engine wait failed during cleanup: {e}"));
        }
    }
    child.terminate_tree(false);
    let _ = writer.shutdown().await;
}

#[cfg(test)]
#[path = "relay_tests.rs"]
mod admission_tests;
