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
const TICK: Duration = Duration::from_secs(10);
const SCAN_EVERY: f64 = 60.0;
/// A run longer than this is a hung one.
const RUN_LIMIT: Duration = Duration::from_secs(3 * 3600);
const LOG_LIMIT: u64 = 256 * 1024;

#[derive(Default)]
pub struct TranscribeState {
    /// The worker is running: the retention cleanup must not touch the conversations it reads.
    pub running: AtomicBool,
    voiceprint: Mutex<Option<String>>,
    voice_changed: AtomicBool,
    samples_requested: AtomicBool,
    pub wake: Notify,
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

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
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
    let mut ready = ctx.ready_port.clone();
    loop {
        if *shutdown.borrow() {
            return;
        }
        let port = *ready.borrow();
        if let (Some(port), Some(store)) = (port, open_store(&ctx)) {
            if now() - scanned_at >= SCAN_EVERY || ctx.state.voice_changed.load(Ordering::SeqCst) {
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
                running: ctx.state.is_running(),
                models_ready: models_ready(&ctx.data_dir),
                voice_changed: ctx.state.voice_changed.load(Ordering::SeqCst),
                has_voiceprint: ctx.state.voiceprint.lock().unwrap().is_some(),
                samples_requested: ctx.state.samples_requested.load(Ordering::SeqCst),
                inventory,
            };
            if should_run(&situation, &timing, now()) {
                ctx.state.voice_changed.store(false, Ordering::SeqCst);
                ctx.state.running.store(true, Ordering::SeqCst);
                timing.last_run = Some(now());
                let outcome = launch(&ctx, port, &mut shutdown).await;
                ctx.state.running.store(false, Ordering::SeqCst);
                match outcome {
                    Outcome::Finished => {}
                    Outcome::Crashed => timing.crashed_at = Some(now()),
                    Outcome::NotStarted => timing.failed_launch_at = Some(now()),
                }
                // What the run changed is on disk now: look again, and let the sync task delete what was waiting.
                scanned_at = 0.0;
                ctx.sync_wake.notify_one();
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
}

/// `Tacit.exe audio-worker --data-dir … --device … --hub http://127.0.0.1:<port>`: below-normal priority, no
/// window, stdout discarded (native libraries print there), stderr kept for the log.
async fn launch(ctx: &LauncherContext, port: u16, shutdown: &mut watch::Receiver<bool>) -> Outcome {
    let (Some(device), Some(_)) = (read_device_id(&ctx.data_dir), read_token(&ctx.data_dir)) else { return Outcome::NotStarted };
    let Ok(exe) = std::env::current_exe() else { return Outcome::NotStarted };
    let mut command = tokio::process::Command::new(exe);
    command
        .arg("audio-worker")
        .arg("--data-dir")
        .arg(&ctx.data_dir)
        .arg("--device")
        .arg(device)
        .arg("--hub")
        .arg(format!("http://127.0.0.1:{port}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW);
    }
    let Ok(mut child) = command.spawn() else { return Outcome::NotStarted };
    let stderr = child.stderr.take();
    let log = log_path(&ctx.data_dir);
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
        // 1: some conversations failed, or the service was away; either way wait a little before the next run.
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
}
