//! When the transcription process runs (port of `shouldRunWorker` in `Collector/AudioCoordinator.swift`,
//! `docs/contracts.md` 5.6): started by the collector in batches, one at a time, at low priority, and gone when
//! done. It is the same executable as the collector (`Tacit.exe audio-worker`, see `transcribe::worker_main`).

use crate::audio::logic::AudioStatus;
use crate::audio::recorder::Shared;
use crate::audio::store::{AudioStore, MetaCache};
use crate::config::{read_device_id, read_token};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{watch, Notify};

/// A closed conversation is transcribed at once; everything else waits at least this long after the last run.
pub const MIN_INTERVAL: f64 = 600.0;
/// After a crash (not an ordinary failure) the same conversation is not retried for this long.
pub const CRASH_PAUSE: f64 = 600.0;
/// After a failed launch nothing is started for this long.
pub const LAUNCH_PAUSE: f64 = 60.0;
pub const WORKER_LOCK_FILE: &str = "audio-worker.lock";
const TICK: Duration = Duration::from_secs(10);
const SCAN_EVERY: f64 = 60.0;
/// A run longer than this is a hung one.
const RUN_LIMIT: Duration = Duration::from_secs(3 * 3600);
const LOG_LIMIT: u64 = 256 * 1024;

/// Cross-process exclusive lock on a data directory's audio storage. Held by the transcription worker
/// (and by retention/deletion cleanup) so a collector crash-restart never starts a second worker or
/// deletes directories out from under an orphaned worker. The OS releases the lock automatically if
/// the holder exits or crashes.
pub struct WorkerLock {
    _file: std::fs::File,
}

impl WorkerLock {
    /// Acquires the lock without blocking. Returns `Ok(None)` if another process already holds it.
    pub fn try_acquire(data_dir: &Path) -> std::io::Result<Option<Self>> {
        std::fs::create_dir_all(data_dir)?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data_dir.join(WORKER_LOCK_FILE))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(err)) => Err(err),
        }
    }

    /// Whether another process currently holds the lock. Does not create the lock file if absent.
    pub fn is_locked(data_dir: &Path) -> bool {
        let Ok(file) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(data_dir.join(WORKER_LOCK_FILE))
        else {
            return false;
        };
        match file.try_lock() {
            Ok(()) => {
                #[cfg(target_os = "macos")]
                let _ = file.unlock();
                false
            }
            Err(std::fs::TryLockError::WouldBlock) => true,
            Err(std::fs::TryLockError::Error(_)) => false,
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for WorkerLock {
    fn drop(&mut self) {
        // flock is shared by descriptors inherited across fork, until exec closes them.
        // Unlock the description explicitly so a parallel spawn cannot delay release.
        let _ = self._file.unlock();
    }
}

/// Extracts `--data-dir` from an `audio-worker` command line so `main` can take `WorkerLock` before
/// entering the worker.
pub fn data_dir_from_worker_args(args: &[String]) -> Option<PathBuf> {
    if args.get(1).map(String::as_str) != Some(super::SUBCOMMAND) {
        return None;
    }
    let mut iter = args[2..].iter();
    while let Some(flag) = iter.next() {
        let value = iter.next()?;
        if flag == "--data-dir" {
            return (!value.is_empty()).then(|| PathBuf::from(value));
        }
    }
    None
}

#[derive(Default)]
pub struct TranscribeState {
    /// The worker is running: the retention cleanup must not touch the conversations it reads.
    pub running: AtomicBool,
    cleanup_active: AtomicBool,
    voiceprint: Mutex<Option<String>>,
    voice_changed: AtomicBool,
    samples_requested: AtomicBool,
    scan_needed: AtomicBool,
    /// Mutual exclusion between retention/deletion cleanup and spawning/running the transcription worker.
    activity: Arc<tokio::sync::Mutex<()>>,
    pub wake: Notify,
}

pub struct CleanupGuard {
    state: Arc<TranscribeState>,
    _file_lock: Option<WorkerLock>,
    _activity: tokio::sync::OwnedMutexGuard<()>,
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        // Release the file lock before clearing `cleanup_active` and releasing `_activity`.
        self._file_lock = None;
        self.state.cleanup_active.store(false, Ordering::SeqCst);
    }
}

pub(crate) struct WorkerRunGuard {
    state: Arc<TranscribeState>,
    _activity: tokio::sync::OwnedMutexGuard<()>,
}

impl Drop for WorkerRunGuard {
    fn drop(&mut self) {
        self.state.running.store(false, Ordering::SeqCst);
    }
}

impl TranscribeState {
    /// Called with every `/v1/audio/sync` reply: a new voiceprint ("me" was confirmed or changed) and open sample
    /// requests are reasons to run.
    pub fn observe_sync(&self, reply: &Value) {
        let voiceprint = reply.get("voiceprint").filter(|v| !v.is_null()).map(Value::to_string);
        {
            let mut known = self.voiceprint.lock().unwrap();
            if *known != voiceprint {
                if voiceprint.is_some() {
                    self.voice_changed.store(true, Ordering::SeqCst);
                }
                *known = voiceprint;
            }
        }
        let requested = reply.get("sample_requests").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
        self.samples_requested.store(requested, Ordering::SeqCst);
        self.wake.notify_one();
    }

    /// The user just answered "is this your voice?": look again now.
    pub fn nudge(&self) {
        self.wake.notify_one();
    }

    /// A conversation just transitioned to `closed`: rescan disk and launch now instead of waiting for
    /// the periodic scan.
    pub fn conversation_closed(&self) {
        self.scan_needed.store(true, Ordering::SeqCst);
        self.wake.notify_one();
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    /// Non-blocking guard for retention / deletion cleanup. Returns `None` if a worker is running
    /// (in this process or an orphaned worker holding `WorkerLock` on `lock_dir`) or another cleanup
    /// is already in progress.
    pub fn try_acquire_cleanup(self: &Arc<Self>, lock_dir: Option<&Path>) -> Option<CleanupGuard> {
        let activity = Arc::clone(&self.activity).try_lock_owned().ok()?;
        if self.is_running() {
            return None;
        }
        let file_lock = match lock_dir {
            Some(dir) => match WorkerLock::try_acquire(dir) {
                Ok(Some(lock)) => Some(lock),
                Ok(None) | Err(_) => return None,
            },
            None => None,
        };
        self.cleanup_active.store(true, Ordering::SeqCst);
        Some(CleanupGuard { state: Arc::clone(self), _file_lock: file_lock, _activity: activity })
    }

    pub(crate) fn try_acquire_worker(self: &Arc<Self>) -> Option<WorkerRunGuard> {
        let activity = Arc::clone(&self.activity).try_lock_owned().ok()?;
        self.running.store(true, Ordering::SeqCst);
        Some(WorkerRunGuard { state: Arc::clone(self), _activity: activity })
    }

    /// Waits for any in-flight cleanup to finish, then marks the worker active until the guard drops.
    pub(crate) async fn acquire_worker(self: &Arc<Self>) -> WorkerRunGuard {
        let activity = Arc::clone(&self.activity).lock_owned().await;
        self.running.store(true, Ordering::SeqCst);
        WorkerRunGuard { state: Arc::clone(self), _activity: activity }
    }
}

/// What is on disk.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Inventory {
    pub closed: bool,
    pub waiting_me: bool,
    pub retryable_failed: bool,
}

pub fn inventory_of(metas: &[crate::audio::logic::AudioMetadata]) -> Inventory {
    Inventory {
        closed: metas.iter().any(|m| m.status == AudioStatus::Closed),
        waiting_me: metas.iter().any(|m| m.status == AudioStatus::WaitingMe),
        retryable_failed: metas.iter().any(|m| m.status == AudioStatus::Failed && m.attempts.unwrap_or(0) < 3),
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Timing {
    pub last_run: Option<f64>,
    pub crashed_at: Option<f64>,
    pub failed_launch_at: Option<f64>,
}

#[derive(Debug, Clone, Copy)]
pub struct Situation {
    pub paused: bool,
    pub running: bool,
    pub models_ready: bool,
    pub voice_changed: bool,
    pub has_voiceprint: bool,
    pub samples_requested: bool,
    pub inventory: Inventory,
}

/// The Mac's rules: a new voiceprint runs now; a closed conversation runs now (the Mac measured half an hour of
/// audio at 40 s, so the old 10-minute wait only delayed things); the rest — failed retries, open sample requests —
/// waits for 10 minutes since the last run. After a crash nothing runs for 10 minutes. Besides, a conversation that
/// still waits for "me" while a voiceprint exists is retried on the slow clock.
pub fn should_run(s: &Situation, t: &Timing, now: f64) -> bool {
    if s.paused || s.running || !s.models_ready || t.failed_launch_at.is_some_and(|at| now - at < LAUNCH_PAUSE) {
        return false;
    }
    if s.voice_changed {
        return true;
    }
    if s.inventory.closed && t.crashed_at.is_none_or(|at| now - at >= CRASH_PAUSE) {
        return true;
    }
    if t.last_run.is_some_and(|at| now - at < MIN_INTERVAL) {
        return false;
    }
    s.samples_requested || s.inventory.retryable_failed || (s.has_voiceprint && s.inventory.waiting_me)
}

pub struct LauncherContext {
    pub data_dir: PathBuf,
    pub ready_port: watch::Receiver<Option<u16>>,
    pub remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
    pub shared: Arc<Shared>,
    pub state: Arc<TranscribeState>,
    /// Asks the sync task to run (it acts on deletions after the worker is gone).
    pub sync_wake: Arc<Notify>,
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

pub fn models_ready(data_dir: &Path) -> bool {
    let dir = data_dir.join("models");
    [super::sherpa::SPEAKER_MODEL, super::sherpa::SENSE_VOICE_MODEL, super::sherpa::SENSE_VOICE_TOKENS].iter().all(|f| dir.join(f).is_file())
}

fn open_store(ctx: &LauncherContext) -> Option<Arc<AudioStore>> {
    if let Some(store) = ctx.shared.store.lock().unwrap().clone() {
        return Some(store);
    }
    if !ctx.data_dir.join("audio").is_dir() || !ctx.data_dir.join(crate::audio::store::KEY_FILE).is_file() {
        return None;
    }
    let store = Arc::new(AudioStore::open(&ctx.data_dir).ok()?);
    *ctx.shared.store.lock().unwrap() = Some(Arc::clone(&store));
    Some(store)
}

pub async fn run(ctx: LauncherContext, mut shutdown: watch::Receiver<bool>) {
    let mut timing = Timing::default();
    let mut cache = MetaCache::default();
    let mut inventory = Inventory::default();
    let mut scanned_at = 0.0;
    let mut was_external_running = false;
    let mut ready = ctx.ready_port.clone();
    loop {
        if *shutdown.borrow() {
            return;
        }
        let remote_session = if let Some(ref remote) = ctx.remote {
            if remote.is_remote().await {
                match remote.session().await {
                    Some(s) if !s.is_frozen().await => Some(s),
                    _ => None,
                }
            } else {
                None
            }
        } else {
            None
        };
        let is_remote_mode = match ctx.remote {
            Some(ref r) => r.is_remote().await,
            None => false,
        };
        let port = if is_remote_mode { None } else { *ready.borrow() };
        let has_backend = remote_session.is_some() || port.is_some();
        if has_backend {
          if let Some(store) = open_store(&ctx) {
            let external_running = !ctx.state.cleanup_active.load(Ordering::SeqCst) && WorkerLock::is_locked(&ctx.data_dir);
            if was_external_running && !external_running {
                // An orphaned worker from a previous collector exited: rescan and let cleanup run.
                scanned_at = 0.0;
                ctx.sync_wake.notify_one();
            }
            was_external_running = external_running;

            let force_scan = ctx.state.scan_needed.swap(false, Ordering::SeqCst);
            if force_scan || now() - scanned_at >= SCAN_EVERY || ctx.state.voice_changed.load(Ordering::SeqCst) {
                // The scan decrypts only metadata that changed; it runs off the async threads.
                let job = Arc::clone(&store);
                let joined = tokio::task::spawn_blocking(move || {
                    let result = job.conversations_cached(&mut cache).map(|scan| inventory_of(&scan.conversations));
                    (cache, result)
                })
                .await;
                match joined {
                    Ok((returned, result)) => {
                        cache = returned;
                        if let Ok(found) = result {
                            inventory = found;
                        }
                        scanned_at = now();
                    }
                    Err(_) => return,
                }
            }
            let situation = Situation {
                paused: ctx.shared.paused.load(Ordering::SeqCst),
                running: ctx.state.is_running() || external_running,
                models_ready: models_ready(&ctx.data_dir),
                voice_changed: ctx.state.voice_changed.load(Ordering::SeqCst),
                has_voiceprint: ctx.state.voiceprint.lock().unwrap().is_some(),
                samples_requested: ctx.state.samples_requested.load(Ordering::SeqCst),
                inventory,
            };
            if should_run(&situation, &timing, now()) {
                let run_guard = tokio::select! {
                    guard = ctx.state.acquire_worker() => guard,
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() { return; }
                        continue;
                    }
                };
                if WorkerLock::is_locked(&ctx.data_dir) {
                    drop(run_guard);
                    was_external_running = true;
                } else {
                    ctx.state.voice_changed.store(false, Ordering::SeqCst);
                    timing.last_run = Some(now());
                    let outcome = if let Some(session) = remote_session {
                        launch_stdio(&ctx.data_dir, session, &mut shutdown, None).await
                    } else {
                        launch(&ctx.data_dir, port.unwrap(), &mut shutdown, None).await
                    };
                    drop(run_guard);
                    match outcome {
                        Outcome::Finished => {}
                        Outcome::Crashed => timing.crashed_at = Some(now()),
                        Outcome::NotStarted | Outcome::RecoveryExpired | Outcome::RecoveryNoSpeech | Outcome::RecoveryUnconfirmedSelection => timing.failed_launch_at = Some(now()),
                    }
                    // What the run changed is on disk now: look again, and let the sync task delete what was waiting.
                    scanned_at = 0.0;
                    ctx.sync_wake.notify_one();
                }
            }
          }
        }
        tokio::select! {
            _ = tokio::time::sleep(TICK) => {}
            _ = ctx.state.wake.notified() => {}
            changed = ready.changed() => { if changed.is_err() { return; } }
            changed = shutdown.changed() => { if changed.is_err() || *shutdown.borrow() { return; } }
        }
    }
}

enum Outcome {
    Finished,
    Crashed,
    NotStarted,
    RecoveryExpired,
    RecoveryNoSpeech,
    RecoveryUnconfirmedSelection,
}

pub(crate) async fn launch_recovery(
    data_dir: &Path,
    session: Option<Arc<crate::device::session::DeviceSession>>,
    port: Option<u16>,
    shutdown: &mut watch::Receiver<bool>,
    locator: &str,
) -> Result<(), String> {
    if *shutdown.borrow() { return Err("recovery_unavailable".into()); }
    let outcome = match (session, port) {
        (Some(session), _) => launch_stdio(data_dir, session, shutdown, Some(locator)).await,
        (None, Some(port)) => launch(data_dir, port, shutdown, Some(locator)).await,
        _ => Outcome::NotStarted,
    };
    match outcome {
        Outcome::Finished => Ok(()),
        Outcome::RecoveryExpired => Err("recovery_expired".into()),
        Outcome::RecoveryNoSpeech => Err("recovery_no_speech".into()),
        Outcome::RecoveryUnconfirmedSelection => Err("recovery_unconfirmed_selection".into()),
        Outcome::Crashed | Outcome::NotStarted => Err("recovery_unavailable".into()),
    }
}

/// `Tacit.exe audio-worker --data-dir … --device … --hub http://127.0.0.1:<port>`: below-normal priority, no
/// window, stdout discarded (native libraries print there), stderr kept for the log.
async fn launch(data_dir: &Path, port: u16, shutdown: &mut watch::Receiver<bool>, retry: Option<&str>) -> Outcome {
    let (Some(device), Some(_)) = (read_device_id(data_dir), read_token(data_dir)) else { return Outcome::NotStarted };
    let Ok(exe) = std::env::current_exe() else { return Outcome::NotStarted };
    let mut command = tokio::process::Command::new(exe);
    command
        .arg("audio-worker")
        .arg("--data-dir")
        .arg(data_dir)
        .arg("--device")
        .arg(device)
        .arg("--hub")
        .arg(format!("http://127.0.0.1:{port}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(locator) = retry { command.args(["--retry", locator]); }
    #[cfg(windows)]
    {
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW);
    }
    let Ok(mut child) = command.spawn() else { return Outcome::NotStarted };
    let stderr = child.stderr.take();
    let log = log_path(data_dir);
    let logger = tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let Some(stderr) = stderr else { return };
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            append_log(&log, &line);
        }
    });
    let status = tokio::select! {
        status = child.wait() => status.ok(),
        _ = tokio::time::sleep(RUN_LIMIT) => { let _ = child.kill().await; None }
        _ = shutdown.changed() => { let _ = child.kill().await; None }
    };
    let _ = tokio::time::timeout(Duration::from_secs(2), logger).await;
    match status.and_then(|s| s.code()) {
        Some(0) => Outcome::Finished,
        Some(10) => Outcome::RecoveryExpired,
        Some(11) => Outcome::RecoveryNoSpeech,
        Some(14) => Outcome::RecoveryUnconfirmedSelection,
        // 1: some conversations failed, or the service was away; either way wait a little before the next run.
        Some(1) => Outcome::NotStarted,
        _ => Outcome::Crashed,
    }
}

/// Remote mode: `Tacit.exe audio-worker --data-dir … --device <win-id> --transport stdio`.
/// Host proxies whitelisted audio ops (`audio.sync`, `audio.embeddings`, `audio.skipped`,
/// `audio.samples`, `audio.lines`, and `ingest` restricted to `windows.audio`) through DeviceSession.
async fn launch_stdio(
    data_dir: &Path,
    session: Arc<crate::device::session::DeviceSession>,
    shutdown: &mut watch::Receiver<bool>,
    retry: Option<&str>,
) -> Outcome {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let Ok(exe) = std::env::current_exe() else { return Outcome::NotStarted };
    let device = session.device_id().await;
    let mut command = tokio::process::Command::new(exe);
    command
        .arg("audio-worker")
        .arg("--data-dir")
        .arg(data_dir)
        .arg("--device")
        .arg(&device)
        .arg("--transport")
        .arg("stdio")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(locator) = retry { command.args(["--retry", locator]); }
    #[cfg(windows)]
    {
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW);
    }
    let Ok(mut child) = command.spawn() else { return Outcome::NotStarted };
    let mut child_stdin = child.stdin.take();
    let child_stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let log = log_path(data_dir);
    let logger = tokio::spawn(async move {
        let Some(stderr) = stderr else { return };
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            append_log(&log, &line);
        }
    });
    let proxy = tokio::spawn(async move {
        let (Some(stdout), Some(ref mut stdin)) = (child_stdout, child_stdin.as_mut()) else { return };
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(req) = serde_json::from_str::<Value>(trimmed) else { continue };
            let id = req.get("id").and_then(Value::as_u64).unwrap_or(0);
            let op = req.get("op").and_then(Value::as_str).unwrap_or("");
            let mut body = req.get("body").cloned().unwrap_or_else(|| serde_json::json!({}));
            let allowed = matches!(
                op,
                "audio.sync" | "audio.embeddings" | "audio.skipped" | "audio.samples" | "audio.lines" | "ingest"
            );
            let wire = if !allowed {
                serde_json::json!({ "id": id, "ok": false, "status": 403, "body": { "error": "op_not_allowed" } })
            } else {
                let mut valid = true;
                if op == "ingest" {
                    if let Some(records) = body.get_mut("records").and_then(Value::as_array_mut) {
                        for rec in records.iter_mut() {
                            if rec.get("source").and_then(Value::as_str) != Some("windows.audio") {
                                valid = false;
                                break;
                            }
                            if let Some(obj) = rec.as_object_mut() {
                                obj.insert("device".into(), Value::String(device.clone()));
                            }
                        }
                    } else {
                        valid = false;
                    }
                }
                if !valid {
                    serde_json::json!({ "id": id, "ok": false, "status": 403, "body": { "error": "invalid_source" } })
                } else {
                    match session.send(op, body, Duration::from_secs(60)).await {
                        Ok(reply) => serde_json::json!({
                            "id": id,
                            "ok": (200..300).contains(&reply.status),
                            "status": reply.status,
                            "body": reply.body,
                        }),
                        Err(_) => serde_json::json!({ "id": id, "ok": false, "status": 503, "body": { "error": "network" } }),
                    }
                }
            };
            let line = format!("{wire}\n");
            if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                break;
            }
        }
    });
    let status = tokio::select! {
        status = child.wait() => status.ok(),
        _ = tokio::time::sleep(RUN_LIMIT) => { let _ = child.kill().await; None }
        _ = shutdown.changed() => { let _ = child.kill().await; None }
    };
    let _ = tokio::time::timeout(Duration::from_secs(2), proxy).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), logger).await;
    match status.and_then(|s| s.code()) {
        Some(0) => Outcome::Finished,
        Some(10) => Outcome::RecoveryExpired,
        Some(11) => Outcome::RecoveryNoSpeech,
        Some(14) => Outcome::RecoveryUnconfirmedSelection,
        Some(1) => Outcome::NotStarted,
        _ => Outcome::Crashed,
    }
}

fn log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join("audio-worker.log")
}

/// One line per conversation (id, status, counts, seconds, peak memory): no text, no names.
fn append_log(path: &Path, line: &str) {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::metadata(path).is_ok_and(|m| m.len() > LOG_LIMIT) {
        let _ = std::fs::remove_file(path);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let stamp = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S");
        let _ = writeln!(file, "{stamp} {}", line.chars().take(300).collect::<String>());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn idle() -> Situation {
        Situation {
            paused: false,
            running: false,
            models_ready: true,
            voice_changed: false,
            has_voiceprint: false,
            samples_requested: false,
            inventory: Inventory::default(),
        }
    }

    #[test]
    fn nothing_to_do_means_no_run() {
        assert!(!should_run(&idle(), &Timing::default(), 1000.0));
    }

    #[test]
    fn a_closed_conversation_runs_at_once_even_right_after_a_run() {
        let s = Situation { inventory: Inventory { closed: true, ..Default::default() }, ..idle() };
        assert!(should_run(&s, &Timing { last_run: Some(990.0), ..Default::default() }, 1000.0));
    }

    #[test]
    fn a_crash_pauses_closed_conversations_for_ten_minutes() {
        let s = Situation { inventory: Inventory { closed: true, ..Default::default() }, ..idle() };
        let crashed = Timing { crashed_at: Some(1000.0), ..Default::default() };
        assert!(!should_run(&s, &crashed, 1500.0));
        assert!(should_run(&s, &crashed, 1600.0));
    }

    #[test]
    fn a_new_voiceprint_runs_now_but_never_while_paused_running_or_without_models() {
        let s = Situation { voice_changed: true, has_voiceprint: true, ..idle() };
        let busy = Timing { last_run: Some(999.0), ..Default::default() };
        assert!(should_run(&s, &busy, 1000.0));
        assert!(!should_run(&Situation { paused: true, ..s }, &busy, 1000.0));
        assert!(!should_run(&Situation { running: true, ..s }, &busy, 1000.0));
        assert!(!should_run(&Situation { models_ready: false, ..s }, &busy, 1000.0));
        assert!(!should_run(&s, &Timing { failed_launch_at: Some(980.0), ..Default::default() }, 1000.0));
    }

    #[test]
    fn slow_reasons_wait_ten_minutes_after_the_last_run() {
        for s in [
            Situation { samples_requested: true, ..idle() },
            Situation { inventory: Inventory { retryable_failed: true, ..Default::default() }, ..idle() },
            Situation { has_voiceprint: true, inventory: Inventory { waiting_me: true, ..Default::default() }, ..idle() },
        ] {
            assert!(!should_run(&s, &Timing { last_run: Some(900.0), ..Default::default() }, 1000.0));
            assert!(should_run(&s, &Timing { last_run: Some(900.0), ..Default::default() }, 1600.0));
            assert!(should_run(&s, &Timing::default(), 1000.0));
        }
        // Waiting for "me" while no voiceprint exists is not a reason: the question to the user comes first.
        assert!(!should_run(&Situation { inventory: Inventory { waiting_me: true, ..Default::default() }, ..idle() }, &Timing::default(), 1000.0));
    }

    #[test]
    fn sync_replies_drive_the_state() {
        let state = TranscribeState::default();
        state.observe_sync(&json!({ "voiceprint": null, "sample_requests": [] }));
        assert!(!state.voice_changed.load(Ordering::SeqCst));
        assert!(!state.samples_requested.load(Ordering::SeqCst));
        let reply = json!({ "voiceprint": { "vector": [1.0], "threshold": 0.5 }, "sample_requests": [{ "id": "a" }] });
        state.observe_sync(&reply);
        assert!(state.voice_changed.load(Ordering::SeqCst));
        assert!(state.samples_requested.load(Ordering::SeqCst));
        state.voice_changed.store(false, Ordering::SeqCst);
        state.observe_sync(&reply);
        assert!(!state.voice_changed.load(Ordering::SeqCst), "the same voiceprint is not a change");
        state.observe_sync(&json!({ "voiceprint": { "vector": [0.5], "threshold": 0.5 }, "sample_requests": [] }));
        assert!(state.voice_changed.load(Ordering::SeqCst));
        assert!(!state.samples_requested.load(Ordering::SeqCst));
    }

    #[test]
    fn the_worker_log_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join("audio-worker.log");
        append_log(&path, "01J00000000000000000000001 Done segments=2");
        assert!(std::fs::read_to_string(&path).unwrap().contains("Done segments=2"));
        std::fs::write(&path, vec![b'x'; (LOG_LIMIT + 1) as usize]).unwrap();
        append_log(&path, "next");
        assert!(std::fs::read_to_string(&path).unwrap().trim_end().ends_with("next"));
        assert!(std::fs::metadata(&path).unwrap().len() < 1000);
    }

    #[test]
    fn worker_lock_prevents_a_second_holder_and_parses_data_dir() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!WorkerLock::is_locked(dir.path()));
        assert!(!dir.path().join(WORKER_LOCK_FILE).exists(), "is_locked must not create the lock file");

        let lock = WorkerLock::try_acquire(dir.path()).unwrap().expect("first lock succeeds");
        assert!(WorkerLock::is_locked(dir.path()));
        assert!(WorkerLock::try_acquire(dir.path()).unwrap().is_none(), "second holder must be refused");
        drop(lock);

        assert!(!WorkerLock::is_locked(dir.path()));
        assert!(WorkerLock::try_acquire(dir.path()).unwrap().is_some(), "lock is free after drop");

        let args: Vec<String> = ["Tacit.exe", "audio-worker", "--data-dir", r"C:\tmp\d", "--device", "win-1"]
            .into_iter()
            .map(str::to_string)
            .collect();
        assert_eq!(data_dir_from_worker_args(&args), Some(PathBuf::from(r"C:\tmp\d")));
        let other: Vec<String> = ["Tacit.exe", "--autostart"].into_iter().map(str::to_string).collect();
        assert_eq!(data_dir_from_worker_args(&other), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn worker_lock_releases_even_if_another_descriptor_still_refers_to_it() {
        let dir = tempfile::tempdir().unwrap();
        let lock = WorkerLock::try_acquire(dir.path()).unwrap().unwrap();
        // Like a child between fork and exec, this descriptor shares the locked file description.
        let inherited = lock._file.try_clone().unwrap();
        assert!(WorkerLock::is_locked(dir.path()));
        drop(lock);
        assert!(WorkerLock::try_acquire(dir.path()).unwrap().is_some());
        drop(inherited);
    }

    /// Subprocess helper for `worker_lock_holds_across_processes_and_releases_on_forced_exit`.
    /// No-op unless `TACIT_TEST_HOLD_LOCK_DIR` is set.
    #[test]
    fn hold_worker_lock_helper() {
        let Some(dir) = std::env::var_os("TACIT_TEST_HOLD_LOCK_DIR") else { return };
        let _lock = WorkerLock::try_acquire(Path::new(&dir))
            .expect("lock io")
            .expect("child acquires worker lock");
        println!("LOCKED");
        std::thread::sleep(Duration::from_secs(30));
    }

    #[test]
    fn worker_lock_holds_across_processes_and_releases_on_forced_exit() {
        use std::io::{BufRead, BufReader};
        let dir = tempfile::tempdir().unwrap();
        let exe = std::env::current_exe().unwrap();
        let mut child = std::process::Command::new(exe)
            .args(["--exact", "transcribe::launcher::tests::hold_worker_lock_helper", "--nocapture"])
            .env("TACIT_TEST_HOLD_LOCK_DIR", dir.path())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn helper");

        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        let mut locked = false;
        while stdout.read_line(&mut line).unwrap_or(0) > 0 {
            if line.trim() == "LOCKED" {
                locked = true;
                break;
            }
            line.clear();
        }
        assert!(locked, "helper process must acquire the lock");
        assert!(WorkerLock::is_locked(dir.path()), "parent must see cross-process lock");
        assert!(WorkerLock::try_acquire(dir.path()).unwrap().is_none(), "parent cannot acquire while child holds it");

        // Simulate abrupt crash (TerminateProcess on Windows / SIGKILL on Unix).
        let _ = child.kill();
        let _ = child.wait();

        assert!(!WorkerLock::is_locked(dir.path()), "OS must release lock when holder terminates");
        assert!(WorkerLock::try_acquire(dir.path()).unwrap().is_some());
    }

    #[tokio::test]
    async fn closing_a_conversation_wakes_launcher_and_rescans_immediately() {
        use crate::audio::logic::{iso, AudioMetadata, AudioSegment, Track};
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(AudioStore::with_key(dir.path(), [9; 32]).unwrap());
        // Create dummy model files so `models_ready` is true; omit `windows-device.json` so `launch`
        // returns `NotStarted` immediately without spawning a real worker, and notifies `sync_wake`.
        let models_dir = dir.path().join("models");
        for file in [
            crate::transcribe::sherpa::SPEAKER_MODEL,
            crate::transcribe::sherpa::SENSE_VOICE_MODEL,
            crate::transcribe::sherpa::SENSE_VOICE_TOKENS,
        ] {
            let p = models_dir.join(file);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"stub").unwrap();
        }

        let shared = Shared::new(true, Arc::new(AtomicBool::new(false)), "auto".into());
        *shared.store.lock().unwrap() = Some(Arc::clone(&store));
        let state = Arc::new(TranscribeState::default());
        let sync_wake = Arc::new(Notify::new());
        let (_port_tx, ready_port) = watch::channel(Some(47823));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let ctx = LauncherContext {
            data_dir: dir.path().to_path_buf(),
            ready_port,
            shared,
            state: Arc::clone(&state),
            sync_wake: Arc::clone(&sync_wake),
            remote: None,
        };
        let handle = tokio::spawn(run(ctx, shutdown_rx));

        // Let the initial scan finish while there are no closed conversations (sets `scanned_at = now`).
        tokio::time::sleep(Duration::from_millis(80)).await;

        // Now write a closed conversation and notify the launcher, just like `Recorder::close_conversation`.
        let t = now();
        let mut meta = AudioMetadata::with_id("01J00000000000000000000009".into(), t - 10.0);
        meta.segments.push(AudioSegment::new("mic-0001.enc".into(), Track::Mic, t - 9.0, t - 2.0, -20.0));
        meta.t_end = Some(iso(t - 2.0));
        meta.transition(AudioStatus::Closed, t, None).unwrap();
        store.write_metadata(&meta).unwrap();

        state.conversation_closed();
        // Must wake, rescan, and attempt launch well before SCAN_EVERY (60 s) or TICK (10 s).
        tokio::time::timeout(Duration::from_secs(2), sync_wake.notified())
            .await
            .expect("launcher must rescan and act immediately when a conversation closes");

        let _ = shutdown_tx.send(true);
        let _ = handle.await;
    }
}
