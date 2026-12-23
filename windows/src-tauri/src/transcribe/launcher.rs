//! When the transcription process runs (port of `shouldRunWorker` in `Collector/AudioCoordinator.swift`,
//! `docs/contracts.md` 5.6): started by the collector in batches, one at a time, at low priority, and gone when
//! done. It is the same executable as the collector (`Tacit.exe audio-worker`, see `transcribe::worker_main`).

use crate::audio::logic::AudioStatus;
use crate::audio::recorder::Shared;
use crate::audio::store::{AudioStore, MetaCache};
use crate::diagnostic_log::{self, Event};
use crate::operation_trace::{
    self, Attrs, Context, Destination, ErrorCode, Journal, Operation, Outcome as TraceOutcome,
    RequestError, Status, Trace,
};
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

    pub(crate) fn reset_route(&self) {
        *self.voiceprint.lock().unwrap() = None;
        self.voice_changed.store(false, Ordering::SeqCst);
        self.samples_requested.store(false, Ordering::SeqCst);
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
    /// Transcribed without knowing the user's voice, or ready for it.
    pub closed: bool,
    pub open_meeting: bool,
    pub waiting_me: bool,
    pub retryable_failed: bool,
    pub relisten_due: bool,
    pub registration_pending: bool,
    /// Meetings saved before the user's voice was confirmed.
    pub owner_pending: bool,
}

/// `device`: what this computer is called at the backend in use. What was transcribed for another one waits for it.
pub fn inventory_of(metas: &[crate::audio::logic::AudioMetadata], device: Option<&str>, now: f64) -> Inventory {
    let done = || metas.iter().filter(|m| m.status == AudioStatus::Done && m.transcript_device.as_deref().is_none_or(|own| Some(own) == device));
    Inventory {
        open_meeting: metas.iter().any(|m| m.status == AudioStatus::Open && m.has_timed_meeting()),
        closed: metas.iter().any(|m| m.status == AudioStatus::Closed || (m.status == AudioStatus::WaitingMe && m.has_meeting_context())),
        waiting_me: metas.iter().any(|m| m.status == AudioStatus::WaitingMe),
        retryable_failed: metas.iter().any(|m| m.status == AudioStatus::Failed && m.attempts.unwrap_or(0) < 3),
        registration_pending: done().any(|m| m.removing_original_audio != Some(true) && m.cut_registration_pending == Some(true)),
        relisten_due: done().any(|m| m.removing_original_audio != Some(true) && m.relisten.as_ref().is_some_and(|index| index.due(now))),
        owner_pending: done().any(|m| m.owner_pending == Some(true)),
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
/// still waits for "me" while a voiceprint exists is retried on the slow clock. Pausing stops the recording only: what
/// was said before is still written down.
pub fn should_run(s: &Situation, t: &Timing, now: f64) -> bool {
    if s.running || !s.models_ready || t.failed_launch_at.is_some_and(|at| now - at < LAUNCH_PAUSE) {
        return false;
    }
    if s.voice_changed {
        return true;
    }
    if (s.inventory.closed || (s.inventory.open_meeting && t.last_run.is_none_or(|at| now - at >= 120.0))) && t.crashed_at.is_none_or(|at| now - at >= CRASH_PAUSE) {
        return true;
    }
    if t.last_run.is_some_and(|at| now - at < MIN_INTERVAL) {
        return false;
    }
    s.samples_requested || s.inventory.retryable_failed || s.inventory.relisten_due || s.inventory.registration_pending
        || (s.has_voiceprint && (s.inventory.waiting_me || s.inventory.owner_pending))
}

pub struct LauncherContext {
    pub data_dir: PathBuf,
    pub ready_port: watch::Receiver<Option<u16>>,
    pub remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
    pub shared: Arc<Shared>,
    pub state: Arc<TranscribeState>,
    /// Asks the sync task to run (it acts on deletions after the worker is gone).
    pub sync_wake: Arc<Notify>,
    pub(crate) journal: Arc<Journal>,
    pub(crate) speech_models: Option<Arc<crate::audio::models::BunModels>>,
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

pub fn models_ready(data_dir: &Path) -> bool {
    let dir = data_dir.join("models");
    [super::sherpa::SPEAKER_MODEL, super::sherpa::SENSE_VOICE_MODEL, super::sherpa::SENSE_VOICE_TOKENS].iter().all(|f| dir.join(f).is_file())
}

fn open_store(ctx: &LauncherContext) -> Option<Arc<AudioStore>> {
    let root = AudioStore::active_root(&ctx.data_dir).ok()?;
    if let Some(store) = ctx.shared.store.lock().unwrap().as_ref().filter(|store| store.root() == root) {
        return Some(Arc::clone(store));
    }
    AudioStore::open_existing_at(&ctx.data_dir, root).ok().flatten().map(Arc::new)
}

pub async fn run(ctx: LauncherContext, mut shutdown: watch::Receiver<bool>) {
    let mut timing = Timing::default();
    let mut cache = MetaCache::default();
    let mut inventory = Inventory::default();
    let mut scanned_at = 0.0;
    let mut previous_root = None;
    let mut was_external_running = false;
    let mut ready = ctx.ready_port.clone();
    loop {
        if *shutdown.borrow() {
            return;
        }
        if ctx.shared.enabled.load(Ordering::SeqCst) && !ctx.shared.paused.load(Ordering::SeqCst) {
            if let Some(models) = &ctx.speech_models {
                models.prepare_music_if_needed();
            }
        }
        let audio_job = ctx.remote.as_ref().and_then(|remote| remote.try_audio_job());
        let route_ready = (ctx.remote.is_none() || audio_job.is_some())
            && crate::device::switch::RemoteCoordinator::audio_can_start(&ctx.data_dir);
        let remote_session = if let Some(ref remote) = ctx.remote {
            if route_ready && remote.is_remote().await {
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
        let has_backend = route_ready && (remote_session.is_some() || port.is_some());
        if has_backend {
          if let Some(store) = open_store(&ctx) {
            if previous_root.as_deref() != Some(store.root()) {
                previous_root = Some(store.root().to_path_buf());
                timing = Timing::default();
                cache = MetaCache::default();
                inventory = Inventory::default();
                scanned_at = 0.0;
            }
            let external_running = !ctx.state.cleanup_active.load(Ordering::SeqCst) && WorkerLock::is_locked(&ctx.data_dir);
            if was_external_running && !external_running {
                // An orphaned worker from a previous collector exited: rescan and let cleanup run.
                scanned_at = 0.0;
                ctx.sync_wake.notify_one();
            }
            was_external_running = external_running;

            let force_scan = ctx.state.scan_needed.swap(false, Ordering::SeqCst);
            if force_scan || now() - scanned_at >= SCAN_EVERY || ctx.state.voice_changed.load(Ordering::SeqCst) {
                let device = match &remote_session {
                    Some(session) => Some(session.device_id().await),
                    None => crate::config::read_device_id(&ctx.data_dir),
                };
                // The scan decrypts only metadata that changed; it runs off the async threads.
                let job = Arc::clone(&store);
                let state = Arc::clone(&ctx.state);
                let data_dir = ctx.data_dir.clone();
                let joined = tokio::task::spawn_blocking(move || {
                    if !job.allows_relisten() {
                        if let Some(_lease) = state.try_acquire_cleanup(Some(&data_dir)) {
                            if job.clear_relisten_indices().is_err() { eprintln!("relisten_index_clear_failed"); }
                        }
                    }
                    let result = job.conversations_cached(&mut cache).map(|mut scan| {
                        scan.conversations.retain(|meta| !job.cut_fenced(meta));
                        let mut found = inventory_of(&scan.conversations, device.as_deref(), now());
                        found.open_meeting = found.open_meeting && super::quality::Settings::load(&data_dir).fast_local();
                        found
                    });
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
                running: ctx.state.is_running() || external_running,
                models_ready: models_ready(&ctx.data_dir),
                voice_changed: ctx.state.voice_changed.load(Ordering::SeqCst),
                has_voiceprint: ctx.state.voiceprint.lock().unwrap().is_some(),
                samples_requested: ctx.state.samples_requested.load(Ordering::SeqCst),
                inventory: Inventory {
                    relisten_due: inventory.relisten_due && ctx.shared.enabled.load(Ordering::SeqCst) && store.allows_relisten(),
                    ..inventory
                },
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
                    let outcome = launch_for_destination(
                        &ctx.data_dir, &ctx.journal, remote_session, port, &mut shutdown, None, &ctx.shared.worker_launch_failed,
                    ).await;
                    drop(run_guard);
                    match outcome {
                        Outcome::Finished => {}
                        Outcome::Crashed | Outcome::TimedOut | Outcome::Cancelled => timing.crashed_at = Some(now()),
                        Outcome::SpawnFailed | Outcome::NotStarted | Outcome::RecoveryExpired | Outcome::RecoveryNoSpeech | Outcome::RecoveryUnconfirmedSelection | Outcome::RefinementPartial => timing.failed_launch_at = Some(now()),
                    }
                    // What the run changed is on disk now: look again, and let the sync task delete what was waiting.
                    scanned_at = 0.0;
                    ctx.sync_wake.notify_one();
                }
            }
          }
        }
        drop(audio_job);
        tokio::select! {
            _ = tokio::time::sleep(TICK) => {}
            _ = ctx.state.wake.notified() => {}
            changed = ready.changed() => { if changed.is_err() { return; } }
            changed = shutdown.changed() => { if changed.is_err() || *shutdown.borrow() { return; } }
        }
    }
}

enum Outcome {
    SpawnFailed,
    Cancelled,
    TimedOut,
    Finished,
    Crashed,
    NotStarted,
    RecoveryExpired,
    RecoveryNoSpeech,
    RecoveryUnconfirmedSelection,
    RefinementPartial,
}

pub(crate) async fn launch_recovery(
    data_dir: &Path,
    journal: &Arc<Journal>,
    session: Option<Arc<crate::device::session::DeviceSession>>,
    port: Option<u16>,
    shutdown: &mut watch::Receiver<bool>,
    locator: &str,
    launch_failed: &AtomicBool,
) -> Result<(), String> {
    if *shutdown.borrow() { return Err("recovery_unavailable".into()); }
    let outcome = launch_for_destination(data_dir, journal, session, port, shutdown, Some(("--retry", locator)), launch_failed).await;
    match outcome {
        Outcome::Finished => Ok(()),
        Outcome::RecoveryExpired => Err("recovery_expired".into()),
        Outcome::RecoveryNoSpeech => Err("recovery_no_speech".into()),
        Outcome::RecoveryUnconfirmedSelection => Err("recovery_unconfirmed_selection".into()),
        Outcome::Crashed | Outcome::SpawnFailed | Outcome::NotStarted | Outcome::TimedOut | Outcome::Cancelled | Outcome::RefinementPartial => {
            Err("recovery_unavailable".into())
        }
    }
}

pub(crate) async fn launch_refinement(
    data_dir: &Path,
    journal: &Arc<Journal>,
    session: Option<Arc<crate::device::session::DeviceSession>>,
    port: Option<u16>,
    shutdown: &mut watch::Receiver<bool>,
    selection: &str,
    launch_failed: &AtomicBool,
) -> Result<bool, &'static str> {
    if *shutdown.borrow() { return Err("refinement_failed"); }
    match launch_for_destination(data_dir, journal, session, port, shutdown, Some(("--refine", selection)), launch_failed).await {
        Outcome::Finished => Ok(false),
        Outcome::RefinementPartial => Ok(true),
        _ => Err("refinement_failed"),
    }
}

async fn launch_for_destination(
    data_dir: &Path,
    journal: &Arc<Journal>,
    session: Option<Arc<crate::device::session::DeviceSession>>,
    port: Option<u16>,
    shutdown: &mut watch::Receiver<bool>,
    request: Option<(&str, &str)>,
    launch_failed: &AtomicBool,
) -> Outcome {
    let destination = match (session, port) {
        (Some(session), _) => Some(Destination::Remote(session)),
        (None, Some(port)) => Destination::local(data_dir, port),
        _ => None,
    };
    let Some(destination) = destination else {
        return Outcome::NotStarted;
    };
    let trace = journal.start(destination.scope(data_dir).await, Operation::Transcribe);
    let started = std::time::Instant::now();
    let outcome = launch_stdio(data_dir, destination, shutdown, request, trace.as_ref(), launch_failed).await;
    observe_worker(trace.as_ref(), &outcome, started);
    outcome
}

fn observe_worker(trace: Option<&Trace>, outcome: &Outcome, started: std::time::Instant) {
    if let Some(trace) = trace {
        let (result, error_code) = match outcome {
            Outcome::Finished => (TraceOutcome::Succeeded, None),
            Outcome::Cancelled => (TraceOutcome::Cancelled, Some(ErrorCode::Interrupted)),
            Outcome::TimedOut => (TraceOutcome::Failed, Some(ErrorCode::Timeout)),
            Outcome::RecoveryExpired
            | Outcome::RecoveryNoSpeech
            | Outcome::RecoveryUnconfirmedSelection | Outcome::RefinementPartial => {
                (TraceOutcome::Failed, Some(ErrorCode::InvalidInput))
            }
            Outcome::Crashed | Outcome::SpawnFailed | Outcome::NotStarted => {
                (TraceOutcome::Failed, Some(ErrorCode::Unknown))
            }
        };
        trace.finish(
            result,
            Attrs {
                error_code,
                duration_ms: Some(operation_trace::elapsed(started)),
                ..Attrs::default()
            },
        );
    }
}

/// The parent observes only the allowlisted business calls and worker exit. The worker receives no
/// local token or remote keys, and the proxy never forwards child-supplied diagnostic metadata.
async fn launch_stdio(
    data_dir: &Path,
    destination: Destination,
    shutdown: &mut watch::Receiver<bool>,
    request: Option<(&str, &str)>,
    trace: Option<&Trace>,
    launch_failed: &AtomicBool,
) -> Outcome {
    let Ok(exe) = std::env::current_exe() else {
        launch_failed.store(true, Ordering::Relaxed);
        return Outcome::SpawnFailed;
    };
    let device = destination.device().await;
    let mut command = tokio::process::Command::new(exe);
    command
        .arg("audio-worker")
        .arg("--data-dir")
        .arg(data_dir)
        .arg("--device")
        .arg(&device)
        .arg("--transport")
        .arg("stdio")
        .args(matches!(destination, Destination::Remote(_)).then_some(["--remote-delivery", "yes"]).into_iter().flatten())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some((flag, value)) = request { command.args([flag, value]); }
    #[cfg(windows)]
    {
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW);
    }
    run_worker_process(command, data_dir, device, destination, shutdown, trace, launch_failed).await
}

async fn run_worker_process(
    mut command: tokio::process::Command,
    data_dir: &Path,
    device: String,
    destination: Destination,
    shutdown: &mut watch::Receiver<bool>,
    trace: Option<&Trace>,
    launch_failed: &AtomicBool,
) -> Outcome {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let started = command.spawn();
    launch_failed.store(started.is_err(), Ordering::Relaxed);
    let Ok(mut child) = started else {
        diagnostic_log::record(data_dir, Event::AudioWorkerLaunchFailed);
        return Outcome::SpawnFailed;
    };
    if let Some(trace) = trace { trace.processing(); }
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
    let trace = trace.cloned();
    let mut proxy = tokio::spawn(async move {
        let (Some(stdout), Some(ref mut stdin)) = (child_stdout, child_stdin.as_mut()) else { return };
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            let id = req.get("id").and_then(Value::as_u64).unwrap_or(0);
            let op = req.get("op").and_then(Value::as_str).unwrap_or("");
            let body = req
                .get("body")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            let wire = match proxy_worker_request(&destination, &device, op, body, trace.as_ref())
                .await
            {
                Ok((status, body)) => {
                    serde_json::json!({ "id": id, "ok": (200..300).contains(&status), "status": status, "body": body })
                }
                Err((status, error)) => {
                    serde_json::json!({ "id": id, "ok": false, "status": status, "body": { "error": error } })
                }
            };
            let line = format!("{wire}\n");
            if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                break;
            }
        }
    });
    let status = tokio::select! {
        status = child.wait() => Ok(status.ok()),
        _ = tokio::time::sleep(RUN_LIMIT) => { let _ = child.kill().await; Err(Outcome::TimedOut) }
        _ = crate::hub_supervisor::wait_for_shutdown(shutdown) => { let _ = child.kill().await; Err(Outcome::Cancelled) }
    };
    if tokio::time::timeout(Duration::from_secs(2), &mut proxy)
        .await
        .is_err()
    {
        proxy.abort();
        let _ = proxy.await;
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), logger).await;
    let status = match status {
        Ok(status) => status,
        Err(outcome) => return outcome,
    };
    match status.and_then(|s| s.code()) {
        Some(0) => Outcome::Finished,
        Some(10) => Outcome::RecoveryExpired,
        Some(11) => Outcome::RecoveryNoSpeech,
        Some(14) => Outcome::RecoveryUnconfirmedSelection,
        Some(15) => Outcome::RefinementPartial,
        code => {
            diagnostic_log::record(data_dir, Event::AudioWorkerExit { status: code });
            if code == Some(1) { Outcome::NotStarted } else { Outcome::Crashed }
        }
    }
}

async fn proxy_worker_request(
    destination: &Destination,
    device: &str,
    op: &str,
    mut body: Value,
    trace: Option<&Trace>,
) -> Result<(u16, Value), (u16, &'static str)> {
    let object = body.as_object_mut().ok_or((400, "invalid_body"))?;
    object.remove("operation_context");
    let mut count = None;
    let path = match op {
        "audio.sync" => {
            let mut path = "/v1/audio/sync".to_string();
            let mut separator = '?';
            for flag in ["conversation_relisten", "local_terms"] {
                if object.get(flag).and_then(Value::as_i64) == Some(1) {
                    path.push(separator);
                    path.push_str(flag);
                    path.push_str("=1");
                    separator = '&';
                } else { object.remove(flag); }
            }
            path
        }
        "conversation.relisten.members" => "/v1/audio/conversation-relisten/members".to_string(),
        "conversation.relisten.set" => "/v1/audio/conversation-relisten".to_string(),
        "audio.cut.register" => super::registration::PATH.to_string(),
        "audio.embeddings" => "/v1/audio/embeddings".to_string(),
        "audio.samples" => "/v1/audio/samples".to_string(),
        "audio.lines" => "/v1/audio/lines".to_string(),
        "audio.skipped" => {
            let reference = object
                .get("conversation_ref")
                .and_then(Value::as_str)
                .filter(|id| crate::audio::logic::valid_id(id))
                .ok_or((400, "invalid_body"))?;
            format!("/v1/audio/conversations/{reference}/skipped")
        }
        "ingest" => {
            let records = object
                .get_mut("records")
                .and_then(Value::as_array_mut)
                .ok_or((403, "invalid_source"))?;
            for record in records.iter_mut() {
                if record.get("source").and_then(Value::as_str) != Some("windows.audio") {
                    return Err((403, "invalid_source"));
                }
                record["device"] = Value::String(device.into());
            }
            count = Some(records.len());
            "/v1/ingest".to_string()
        }
        _ => return Err((403, "op_not_allowed")),
    };
    let sending = !matches!(op, "audio.sync" | "conversation.relisten.members" | "audio.cut.register");
    if sending {
        Context::attach(trace.and_then(|trace| trace.sending(count)), &mut body);
    }
    let timeout = if matches!(destination, Destination::Local { .. }) {
        120
    } else {
        60
    };
    // The local transport normally adds a device field to audio operations.
    // Registration takes the owner only from authenticated provenance.
    let op = if op == "audio.cut.register" && matches!(destination, Destination::Local { .. }) { "cut.register" } else { op };
    if let Destination::Remote(session) = destination {
        if session.is_frozen().await { return Err((503, "remote_delivery_paused")); }
    }
    let (status, reply) = match destination.send(op, &path, body, Duration::from_secs(timeout)).await {
        Ok(reply) => reply,
        Err(error) => {
            if let Some(trace) = trace { trace.error(error.attrs()); }
            let code = match destination {
                Destination::Remote(session) if session.is_frozen().await => "remote_delivery_paused",
                Destination::Remote(_) if matches!(error.error_code, ErrorCode::Network | ErrorCode::Timeout) => "remote_delivery_pending",
                _ => "network",
            };
            return Err((503, code));
        }
    };
    if let Some(trace) = trace {
        if !(200..300).contains(&status) {
            trace.error(RequestError::http(status).attrs());
        } else if let Some(count) = count {
            let receipt = serde_json::to_vec(&reply)
                .ok()
                .and_then(|bytes| crate::uploader::DeliveryReceipt::parse(&bytes, count));
            if let Some(receipt) = receipt {
                trace.state(Attrs {
                    status: Some(Status::Acknowledged),
                    status_code: Some(status),
                    accepted: Some(receipt.accepted as u64),
                    duplicates: Some(receipt.duplicates as u64),
                    rejected: Some(receipt.rejected.len() as u64),
                    ..Attrs::default()
                });
            } else {
                trace.error(Attrs {
                    status_code: Some(status),
                    error_code: Some(ErrorCode::Unknown),
                    ..Attrs::default()
                });
            }
        } else if sending {
            trace.state(Attrs {
                status: Some(Status::Acknowledged),
                status_code: Some(status),
                ..Attrs::default()
            });
        }
    }
    Ok((status, reply))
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

    #[cfg(unix)]
    #[tokio::test]
    async fn worker_process_proxy_links_writes_and_reports_its_real_exit_result() {
        use crate::operation_trace::test_support::{assert_local, events, local_files, serve};
        use std::process::Stdio;

        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let mut hits = 0;
        let (port, server) = serve(2, move |headers, body| {
            hits += 1;
            if hits == 1 {
                assert_local(headers, "POST /v1/audio/embeddings ");
                assert_eq!(body["operation_context"]["seq"], 4);
                assert_eq!(body["device"], "win-fixture2");
                (200, json!({}))
            } else {
                assert_local(headers, "POST /v1/ingest ");
                assert_eq!(body["operation_context"]["seq"], 6);
                assert_eq!(body["operation_context"]["operation"], "audio.transcribe");
                assert_eq!(body["records"][0]["device"], "win-fixture2");
                (503, json!({"error":"synthetic storage failure"}))
            }
        })
        .await;
        let destination = Destination::local(dir.path(), port).unwrap();
        let journal = Journal::new(dir.path().into());
        let trace = journal
            .start(destination.scope(dir.path()).await, Operation::Transcribe)
            .unwrap();
        let mut command = tokio::process::Command::new("sh");
        command.args(["-c", r#"
printf '%s\n' '{"id":1,"op":"audio.embeddings","body":{"operation_context":{"seq":999}}}'
IFS= read -r reply || exit 2
case "$reply" in *'"ok":true'*) ;; *) exit 2 ;; esac
printf '%s\n' '{"id":2,"op":"ingest","body":{"records":[{"source":"windows.audio","body":"synthetic transcript"}]}}'
IFS= read -r reply || exit 2
case "$reply" in *'"status":503'*) exit 1 ;; *) exit 2 ;; esac
"#]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let (_shutdown, mut shutdown) = watch::channel(false);
        let started = std::time::Instant::now();
        let device = destination.device().await;
        let launch_failed = AtomicBool::new(false);
        let missing = tokio::process::Command::new(dir.path().join("missing-fixture-executable"));
        let outcome = run_worker_process(missing, dir.path(), device.clone(), destination, &mut shutdown, None, &launch_failed).await;
        assert!(matches!(outcome, Outcome::SpawnFailed));
        assert!(launch_failed.load(Ordering::Relaxed));
        let destination = Destination::local(dir.path(), port).unwrap();
        let outcome = run_worker_process(
            command,
            dir.path(),
            device,
            destination,
            &mut shutdown,
            Some(&trace),
            &launch_failed,
        )
        .await;
        assert!(!launch_failed.load(Ordering::Relaxed));
        assert!(matches!(outcome, Outcome::NotStarted));
        observe_worker(Some(&trace), &outcome, started);
        server.await.unwrap();
        let events = events(&journal, dir.path());
        assert_eq!(events[2]["attrs"]["status"], "processing");
        assert_eq!(events[4]["attrs"]["status"], "acknowledged");
        assert_eq!(events[6]["attrs"]["error_code"], "storage_busy");
        assert_eq!(events[7]["phase"], "result");
        assert_eq!(events[7]["outcome"], "failed");
        assert!(!events.to_string().contains("synthetic"));
    }

    fn idle() -> Situation {
        Situation {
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
    fn a_new_voiceprint_runs_now_but_never_while_running_or_without_models() {
        let s = Situation { voice_changed: true, has_voiceprint: true, ..idle() };
        let busy = Timing { last_run: Some(999.0), ..Default::default() };
        assert!(should_run(&s, &busy, 1000.0));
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
            Situation { has_voiceprint: true, inventory: Inventory { owner_pending: true, ..Default::default() }, ..idle() },
            Situation { inventory: Inventory { relisten_due: true, ..Default::default() }, ..idle() },
        ] {
            assert!(!should_run(&s, &Timing { last_run: Some(900.0), ..Default::default() }, 1000.0));
            assert!(should_run(&s, &Timing { last_run: Some(900.0), ..Default::default() }, 1600.0));
            assert!(should_run(&s, &Timing::default(), 1000.0));
        }
        // Waiting for "me" while no voiceprint exists is not a reason: the question to the user comes first.
        let unknown = Inventory { waiting_me: true, owner_pending: true, ..Default::default() };
        assert!(!should_run(&Situation { inventory: unknown, ..idle() }, &Timing::default(), 1000.0));
    }

    #[test]
    fn the_inventory_leaves_what_belongs_to_another_backend_alone() {
        use crate::audio::logic::{AudioMetadata, AudioSegment, MeetingPeriod, Track};
        let mut meeting = AudioMetadata::new(1_794_000_000.0);
        meeting.status = AudioStatus::Done;
        meeting.transcript_device = Some("win-home0001".into());
        meeting.owner_pending = Some(true);
        meeting.cut_registration_pending = Some(true);
        let of = |metas: &[AudioMetadata], device| inventory_of(metas, device, 1_794_000_100.0);
        let home = of(std::slice::from_ref(&meeting), Some("win-home0001"));
        assert!(home.owner_pending && home.registration_pending);
        assert_eq!(of(std::slice::from_ref(&meeting), Some("win-away0001")), Inventory::default());

        // A meeting held back by an earlier version, which waited for the voice there too.
        let mut waiting = AudioMetadata::new(1_794_000_000.0);
        waiting.status = AudioStatus::WaitingMe;
        assert!(!of(std::slice::from_ref(&waiting), None).closed);
        waiting.segments.push(AudioSegment::new("mic-0001.enc".into(), Track::Mic, 1_794_000_000.0, 1_794_000_005.0, -20.0));
        waiting.meeting_periods = Some(vec![MeetingPeriod { app: "zoom.exe".into(), start: 1_794_000_000.0, end: 1_794_000_009.0 }]);
        assert!(of(std::slice::from_ref(&waiting), None).closed);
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
            speech_models: None,
            journal: Journal::new(dir.path().into()),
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
