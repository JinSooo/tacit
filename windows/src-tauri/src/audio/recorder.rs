//! The recorder: one thread that owns both tracks' VAD pipelines and the conversation being written
//! (port of the state machine in `AudioCoordinator.swift`). Capture threads only push 16 kHz frames
//! into its queue; VAD, FLAC encoding, encryption and disk writes all happen here, one after the other,
//! with a bounded queue as back-pressure (see `host::MAX_QUEUED_FRAMES`).

use super::codec;
use super::host::{CaptureFailure, CaptureHandle, CaptureHost, FrameSink, Msg, Source};
use super::logic::{
    self, dbfs, iso, resolve_microphone, AudioMetadata, AudioSegment, AudioStatus, ConversationBoundary,
    MeetingMicrophoneHistory, MeetingPeriod, MicChoice, MicNotice, MicrophoneHealth, Track, UnixSeconds,
};
use super::meeting::{MeetingRoute, ProcessId};
use super::models::Models;
use super::store::{AudioStore, MetaCache};
use super::vad::{Pipeline, VoiceDetector};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

impl VoiceDetector for Box<dyn VoiceDetector> {
    fn accept(&mut self, window: &[f32]) {
        (**self).accept(window)
    }
    fn flush(&mut self) {
        (**self).flush()
    }
    fn reset(&mut self) {
        (**self).reset()
    }
    fn detected(&self) -> bool {
        (**self).detected()
    }
    fn take_segments(&mut self) -> Vec<(i64, Vec<f32>)> {
        (**self).take_segments()
    }
}

/// Wall-clock seconds; replaced by a manual clock in tests.
pub type Clock = Arc<dyn Fn() -> UnixSeconds + Send + Sync>;

pub fn system_clock() -> Clock {
    Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_secs_f64())
    })
}

/// Creates the voice detector for one track, or a failure code (`library_missing`, `vad_failed`).
pub type VadFactory = Arc<dyn Fn() -> Result<Box<dyn VoiceDetector>, &'static str> + Send + Sync>;

/// What the system says about the microphone, probed rarely and only while recording.
pub trait SystemProbe: Send + Sync {
    /// Meeting apps (canonical names) that are using the microphone right now.
    fn meeting_apps(&self) -> Vec<String>;
    fn external_mic_active(&self) -> bool { false }
    fn watch_activity(&self, _tx: Sender<Msg>) -> Option<Box<dyn Send>> { None }
    /// Windows privacy settings block the microphone for desktop apps.
    fn microphone_blocked(&self) -> bool;
}

pub struct WindowsProbe;

impl SystemProbe for WindowsProbe {
    #[cfg(windows)]
    fn meeting_apps(&self) -> Vec<String> {
        let entries = super::consent::microphone_entries();
        let active: Vec<&super::consent::ConsentEntry> = entries
            .iter()
            .filter(|e| e.in_use() && logic::meeting_app_for_key(&e.leaf, e.packaged).is_some())
            .collect();
        if active.is_empty() {
            return Vec::new();
        }
        let running = if active.iter().any(|e| !e.packaged) {
            super::consent::running_programs()
        } else {
            Vec::new()
        };
        let packages = if active.iter().any(|e| e.packaged) {
            super::consent::running_package_families()
        } else {
            Vec::new()
        };
        super::consent::active_meeting_apps(
            &entries,
            |exe| running.iter().any(|r| r == exe),
            |pkg| packages.iter().any(|r| r == pkg),
        )
    }
    #[cfg(not(windows))]
    fn meeting_apps(&self) -> Vec<String> {
        Vec::new()
    }
    #[cfg(windows)]
    fn external_mic_active(&self) -> bool {
        let executable = std::env::current_exe().ok().and_then(|path| path.file_name().map(|name| name.to_string_lossy().into_owned()));
        super::consent::microphone_entries().iter().any(|entry| {
            entry.in_use() && !executable.as_ref().is_some_and(|name| !entry.packaged && entry.program().eq_ignore_ascii_case(name))
        })
    }
    #[cfg(windows)]
    fn watch_activity(&self, tx: Sender<Msg>) -> Option<Box<dyn Send>> {
        super::consent::watch_microphone(tx).ok()
    }
    #[cfg(windows)]
    fn microphone_blocked(&self) -> bool {
        super::consent::microphone_blocked()
    }
    #[cfg(not(windows))]
    fn microphone_blocked(&self) -> bool {
        false
    }
}

pub struct Config {
    pub data_dir: PathBuf,
    pub host: Arc<dyn CaptureHost>,
    pub vad: VadFactory,
    pub models: Arc<dyn Models>,
    pub probe: Arc<dyn SystemProbe>,
    pub clock: Clock,
    /// Called (from the recorder thread) whenever the published snapshot changed.
    pub on_change: Arc<dyn Fn() + Send + Sync>,
    /// Called (from the recorder thread) when a conversation is closed on disk.
    pub on_closed: Arc<dyn Fn() + Send + Sync>,
}

/// State shared with the rest of the app. Everything the UI or the sync task needs lives here.
pub struct Shared {
    pub enabled: AtomicBool,
    pub paused: Arc<AtomicBool>,
    pub microphone: Mutex<String>,
    pub snapshot: Mutex<AudioSnapshot>,
    pub store: Mutex<Option<Arc<AudioStore>>>,
    pub(super) switching: AtomicBool,
    pub(super) settle: Mutex<Option<tokio::sync::oneshot::Sender<bool>>>,
    live_level: Mutex<Option<(std::time::Instant, f64)>>,
    pub(crate) mic_quiet_levels: Mutex<logic::MicrophoneLevelHistogram>,
    /// Set on an off-to-on user toggle: retry failed startup without waiting for its schedule.
    pub manual_retry: AtomicBool,
    pub(crate) sync_cleanup_failed: AtomicBool,
    /// The retention cleanup that runs while no backend answers. Shown like a failed folder check, as on the Mac.
    pub(crate) local_cleanup_failed: AtomicBool,
    pub(crate) worker_launch_failed: AtomicBool,
}

impl Shared {
    pub fn new(enabled: bool, paused: Arc<AtomicBool>, microphone: String) -> Arc<Self> {
        Arc::new(Self {
            enabled: AtomicBool::new(enabled),
            paused,
            microphone: Mutex::new(microphone),
            snapshot: Mutex::new(AudioSnapshot::default()),
            store: Mutex::new(None),
            switching: AtomicBool::new(false),
            settle: Mutex::new(None),
            live_level: Mutex::new(None),
            mic_quiet_levels: Mutex::new(logic::MicrophoneLevelHistogram::default()),
            manual_retry: AtomicBool::new(false),
            sync_cleanup_failed: AtomicBool::new(false),
            local_cleanup_failed: AtomicBool::new(false),
            worker_launch_failed: AtomicBool::new(false),
        })
    }
    pub(crate) fn live_level(&self) -> f64 {
        if !self.enabled.load(Ordering::Relaxed) || self.paused.load(Ordering::Relaxed) {
            return 0.0;
        }
        self.live_level.lock().unwrap().filter(|(at, _)| at.elapsed().as_millis() < 500).map_or(0.0, |(_, level)| level)
    }

}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioSnapshot {
    /// `off`, `paused`, `preparing`, `recording`, `failed`
    pub state: String,
    /// Conversations that started today.
    pub today: usize,
    /// Conversations waiting for transcription, including those whose last attempt failed.
    pub pending: usize,
    pub failed: usize,
    /// Display name of the microphone in use.
    pub mic_device: Option<String>,
    /// `disconnected_using_builtin`, `disconnected` (fell back to automatic), or `no_device`
    pub mic_notice: Option<String>,
    /// `blocked` (Windows privacy settings), `silent` (nothing but zeros, so muted or broken), or `quiet` (very low for
    /// 10 minutes, which may just be a quiet room)
    pub mic_issue: Option<String>,
    pub mic_failure: Option<String>,
    pub mic_report: InputReport,
    pub sys_report: InputReport,
    pub sys_failure: Option<String>,
    /// `model_downloading`, `model_failed`, `library_missing`, `vad_failed`, `start_blocked`, `storage`
    pub failure: Option<String>,
    /// Category of the last model download failure.
    pub model_error: Option<String>,
    pub models_ready: bool,
    pub maintenance_failures: Vec<&'static str>,
    pub last_saved_at: Option<String>,
    pub unreadable: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InputReport {
    phase: &'static str,
    reason: Option<String>,
    interrupted_at: Option<String>,
    recovered_at: Option<String>,
}

impl Default for InputReport {
    fn default() -> Self {
        Self { phase: "off", reason: None, interrupted_at: None, recovered_at: None }
    }
}

impl InputReport {
    /// `since`: when the trouble began, if it was noticed later.
    fn update(&mut self, enabled: bool, flow: Flow, reason: Option<String>, since: Option<f64>, at: f64) {
        if !enabled {
            *self = Self::default();
        } else if let Some(reason) = reason {
            if self.interrupted_at.is_none() || self.recovered_at.is_some() {
                self.interrupted_at = Some(iso(since.unwrap_or(at)));
                self.recovered_at = None;
            }
            self.phase = "interrupted";
            self.reason = Some(reason);
        } else if flow != Flow::Waiting {
            self.phase = if flow == Flow::Receiving { "receiving" } else { "idle" };
            self.reason = None;
            if self.interrupted_at.is_some() && self.recovered_at.is_none() {
                self.recovered_at = Some(iso(at));
            }
        } else if self.phase != "interrupted" {
            self.phase = "idle";
        }
    }
}

/// What an input did lately.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Flow {
    Waiting,
    Receiving,
    /// Open, and nothing on this computer makes a sound.
    Quiet,
}

struct TrackRun {
    handle: Box<dyn CaptureHandle>,
    generation: u64,
    device: String,
    /// For the system track: the output device being captured.
    output_id: Option<String>,
    started: f64,
    /// When the last samples arrived here.
    received: Option<f64>,
}

impl TrackRun {
    fn new(handle: Box<dyn CaptureHandle>, generation: u64, device: String, output_id: Option<String>, now: f64) -> Self {
        Self { handle, generation, device, output_id, started: now, received: None }
    }
    fn last_sign(&self) -> f64 {
        self.received.unwrap_or(self.started)
    }
}

/// A marker file exists while an input is being opened. When the app dies in native code during that time, the next launch
/// tries once more by itself. After a second crash this input stays off until the user switches recording on again.
/// The other input is not affected (`RecordingStartGuard` on the Mac).
struct StartGuard {
    marker: PathBuf,
    blocked: bool,
    recovering: bool,
}

impl StartGuard {
    const STARTING: &[u8] = b"starting\n";

    fn new(data_dir: &Path, track: Track) -> Self {
        let marker = data_dir.join(if track == Track::Mic { "audio-recording-starting" } else { "audio-system-starting" });
        let recovering = std::fs::read(&marker).is_ok_and(|left| left == Self::STARTING);
        Self { blocked: marker.exists() && !recovering, recovering, marker }
    }
    fn allow_manual_retry(&mut self) -> std::io::Result<()> {
        self.clear()?;
        self.blocked = false;
        Ok(())
    }
    /// Reaches the disk before the device is touched: a faulty audio driver can take Windows down with it.
    fn begin(&self) {
        let note = if self.recovering { b"retrying\n" } else { Self::STARTING };
        let _ = std::fs::File::create(&self.marker).and_then(|mut file| file.write_all(note).and_then(|()| file.sync_all()));
    }
    fn clear(&mut self) -> std::io::Result<()> {
        match std::fs::remove_file(&self.marker) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        self.recovering = false;
        Ok(())
    }
}

/// One input beyond the capture running right now. Each has its own crash guard and retry clock.
struct Input {
    guard: StartGuard,
    failure: Option<&'static str>,
    /// When the failure began, if that was before it was noticed.
    failed_since: Option<f64>,
    retry_at: f64,
    failures: u32,
}

impl Input {
    fn new(data_dir: &Path, track: Track) -> Self {
        Self { guard: StartGuard::new(data_dir, track), failure: None, failed_since: None, retry_at: f64::NEG_INFINITY, failures: 0 }
    }
    fn due(&self, now: f64) -> bool {
        // A clock set back must not postpone the next try by hours.
        !self.guard.blocked && (now >= self.retry_at || self.retry_at - now > RETRY_LIMIT)
    }
    /// Tries again after 1, 2, 4 … 60 seconds.
    fn fail(&mut self, reason: &'static str, since: Option<f64>, now: f64) {
        (self.failure, self.failed_since) = (Some(reason), since);
        self.retry_at = now + f64::from(1u32 << self.failures).min(RETRY_LIMIT);
        self.failures = (self.failures + 1).min(6);
    }
    fn reset(&mut self) {
        (self.failure, self.failed_since, self.failures, self.retry_at) = (None, None, 0, f64::NEG_INFINITY);
    }
}

pub struct Recorder {
    cfg: Config,
    shared: Arc<Shared>,
    tx: Sender<Msg>,
    rx: Receiver<Msg>,
    deferred: VecDeque<Msg>,
    queued: Arc<AtomicUsize>,
    store: Option<Arc<AudioStore>>,
    cache: MetaCache,
    inventory: Vec<AudioMetadata>,
    unreadable: usize,
    last_inventory: f64,
    shutting_down: bool,
    /// Ticks left until a missing wake-up notice is made up for.
    asleep: Option<u32>,
    generation: u64,
    mic: Option<TrackRun>,
    sys: Option<TrackRun>,
    pipelines: HashMap<Track, Pipeline<Box<dyn VoiceDetector>>>,
    last_frame_end: HashMap<Track, f64>,
    open: BTreeMap<Scope, Conversation>,
    health: MicrophoneHealth,
    history: MeetingMicrophoneHistory,
    meeting: Option<MeetingRoute>,
    legacy_meeting: Option<String>,
    meeting_probe_at: Option<f64>,
    activity_watch: Option<Box<dyn Send>>,
    system_input: SystemInput,
    failed_meeting_targets: BTreeSet<ProcessId>,
    mic_input: Input,
    sys_input: Input,
    failure: Option<&'static str>,
    mic_choice: Option<MicChoice>,
    /// The microphone has sent nothing but zeros since then.
    zeros_since: Option<f64>,
    zeros_reopened_at: f64,
    /// Sound has been playing since then without any of it arriving here.
    sounding_since: Option<f64>,
    /// When Windows may be asked about muting and playback again.
    probe_at: f64,
    last_tick: f64,
    last_privacy_check: f64,
    privacy_blocked: bool,
    relisten_allowed: Option<bool>,
    guard_clear_failed: bool,
    device_watch_failed: bool,
    inventory_failed: bool,
    devices_dirty_at: Option<f64>,
    watch: Option<Box<dyn Send>>,
    last_saved_at: Option<f64>,
    applied_setting: String,
    model_retry_at: f64,
}

const RETRY_LIMIT: f64 = 60.0;
/// An input that should send sound and has not for this long is opened again.
const STALLED_AFTER: f64 = 5.0;
const ZEROS_AFTER: f64 = 15.0;
/// A wake-up notice that never comes must not keep recording off: these many ticks (seconds awake) end the sleep.
const SLEEP_TICKS: u32 = 10;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum SystemInput {
    #[default]
    Echo,
    Timed,
    Meeting { app: String, target: ProcessId },
}

/// Daily talk and each meeting are separate recordings from the first write: a meeting is transcribed as a
/// whole, daily talk only when the user speaks in it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Scope {
    Daily,
    Meeting(String),
}

#[derive(Clone)]
struct Conversation {
    meta: AudioMetadata,
    boundary: ConversationBoundary,
}

impl Recorder {
    pub fn new(cfg: Config, shared: Arc<Shared>, tx: Sender<Msg>, rx: Receiver<Msg>, queued: Arc<AtomicUsize>) -> Self {
        let (mic_input, sys_input) = (Input::new(&cfg.data_dir, Track::Mic), Input::new(&cfg.data_dir, Track::Sys));
        let applied_setting = shared.microphone.lock().unwrap().clone();
        Self {
            cfg,
            shared,
            tx,
            rx,
            deferred: VecDeque::new(),
            queued,
            store: None,
            cache: MetaCache::default(),
            inventory: Vec::new(),
            unreadable: 0,
            last_inventory: f64::NEG_INFINITY,
            shutting_down: false,
            asleep: None,
            generation: 0,
            mic: None,
            sys: None,
            pipelines: HashMap::new(),
            last_frame_end: HashMap::new(),
            open: BTreeMap::new(),
            health: MicrophoneHealth::default(),
            history: MeetingMicrophoneHistory::default(),
            meeting: None,
            legacy_meeting: None,
            meeting_probe_at: None,
            activity_watch: None,
            system_input: SystemInput::Echo,
            failed_meeting_targets: BTreeSet::new(),
            mic_input,
            sys_input,
            failure: None,
            mic_choice: None,
            zeros_since: None,
            zeros_reopened_at: f64::NEG_INFINITY,
            sounding_since: None,
            probe_at: f64::NEG_INFINITY,
            last_tick: f64::NEG_INFINITY,
            last_privacy_check: f64::NEG_INFINITY,
            privacy_blocked: false,
            relisten_allowed: None,
            guard_clear_failed: false,
            device_watch_failed: false,
            inventory_failed: false,
            devices_dirty_at: None,
            watch: None,
            last_saved_at: None,
            applied_setting,
            model_retry_at: f64::NEG_INFINITY,
        }
    }

    pub fn run(mut self) {
        loop {
            let msg = if let Some(m) = self.deferred.pop_front() {
                Ok(m)
            } else {
                self.rx.recv_timeout(Duration::from_millis(500))
            };
            match msg {
                Ok(Msg::Shutdown) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Ok(msg) => self.handle(msg),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            }
            if (self.cfg.clock)() - self.last_tick >= 1.0 {
                self.tick();
            }
        }
        self.shutdown();
    }

    pub fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Frames { track, generation, start, samples } => {
                self.queued.fetch_sub(1, Ordering::AcqRel);
                self.on_frames(track, generation, start, samples);
            }
            Msg::CaptureFailed { track, generation, reason } => self.on_capture_failed(track, generation, reason),
            Msg::DevicesChanged => {
                self.devices_dirty_at.get_or_insert((self.cfg.clock)());
            }
            Msg::MicrophoneWatchLost => {
                self.activity_watch = None;
                self.activity_changed();
            }
            Msg::MicrophoneActivityChanged => self.activity_changed(),
            Msg::Wake => self.tick(),
            // What was said until now is saved before the computer sleeps. Both inputs are opened anew afterwards.
            Msg::Sleep(begins) => {
                self.asleep = begins.then_some(SLEEP_TICKS);
                if !begins && self.is_active() {
                    self.stop_all();
                }
                self.tick();
            }
            Msg::Shutdown => {}
        }
    }

    fn want_recording(&self) -> bool {
        self.shared.enabled.load(Ordering::SeqCst)
            && !self.shared.paused.load(Ordering::SeqCst)
            && !self.shared.switching.load(Ordering::SeqCst)
            && !self.shutting_down
            && self.asleep.is_none()
    }

    // ------------------------------------------------------------------ periodic work

    pub fn tick(&mut self) {
        let now = (self.cfg.clock)();
        self.last_tick = now;
        let settle = self.shared.settle.lock().unwrap().take();
        if let Some(settle) = settle {
            let ok = self.settle_route();
            self.publish(now);
            let _ = settle.send(ok);
        }
        self.asleep = self.asleep.and_then(|left| left.checked_sub(1));
        if self.shared.manual_retry.swap(false, Ordering::SeqCst) {
            self.guard_clear_failed = false;
            self.last_privacy_check = f64::NEG_INFINITY;
            for input in [&mut self.mic_input, &mut self.sys_input] {
                self.guard_clear_failed |= input.guard.allow_manual_retry().is_err();
                input.failures = 0;
                input.retry_at = f64::NEG_INFINITY;
            }
            if !self.is_active() {
                self.failure = None;
                self.model_retry_at = f64::NEG_INFINITY;
            }
        }
        let enabled = self.shared.enabled.load(Ordering::SeqCst);
        // Observe privacy even when a track cannot start or recording is temporarily paused.
        if enabled && now - self.last_privacy_check >= 30.0 {
            self.last_privacy_check = now;
            self.privacy_blocked = self.cfg.probe.microphone_blocked();
        }
        self.update_relisten(enabled && !self.privacy_blocked);
        if !self.want_recording() {
            if self.is_active() || self.watch.is_some() || self.activity_watch.is_some() {
                self.stop_all();
            }
            self.publish(now);
            return;
        }
        if self.store.is_none() {
            if !self.open_store() {
                self.publish(now);
                return;
            }
            self.relisten_allowed = None;
            self.update_relisten(enabled && !self.privacy_blocked);
        }

        if !self.is_active() && !self.start_tracks(now) {
            self.publish(now);
            return;
        }
        if self.meeting_probe_at.is_some_and(|at| now >= at) {
            self.read_meeting(now, false);
        } else if self.activity_watch.is_none() && self.meeting_probe_at.is_none() && self.cfg.probe.external_mic_active() {
            self.read_meeting(now, true);
        }
        self.apply_system_input(now);
        self.check_inputs(now);
        self.retry_tracks(now);
        self.apply_device_changes(now);
        self.apply_setting_change(now);

        // A loopback stream sends nothing while the machine is silent, so a speech segment in progress never
        // sees its trailing silence: end it once the track has been quiet for a moment.
        for track in [Track::Mic, Track::Sys] {
            let idle = self.last_frame_end.get(&track).is_none_or(|end| now - end >= 1.5);
            if idle && self.pipelines.get(&track).is_some_and(|p| p.speech_active()) {
                let segments = self.pipelines.get_mut(&track).map(|p| p.flush()).unwrap_or_default();
                self.save_all(track, segments);
            }
        }
        let speaking = self.pipelines.values().any(|p| p.speech_active());
        if !speaking {
            self.close_quiet(now - 1.0);
        }

        if now - self.last_inventory >= 600.0 {
            self.refresh_inventory(now);
        }
        self.publish(now);
    }

    fn update_relisten(&mut self, allowed: bool) {
        if self.relisten_allowed == Some(allowed) || self.shared.switching.load(Ordering::SeqCst) { return; }
        let result: Result<_, super::store::StoreError> = (|| {
            let existing;
            let store = if let Some(store) = self.store.as_deref() { store } else {
                existing = AudioStore::open_existing(&self.cfg.data_dir)?;
                let Some(store) = existing.as_ref() else { return Ok(true) };
                store
            };
            if !allowed { store.set_relisten_allowed(false)?; }
            if !store.allows_relisten() {
                let Some(_lease) = crate::transcribe::launcher::WorkerLock::try_acquire(&self.cfg.data_dir)? else {
                    return Ok(false);
                };
                store.clear_relisten_indices()?;
                store.set_relisten_allowed(allowed)?;
            }
            Ok(true)
        })();
        match result {
            Ok(true) => {
                self.relisten_allowed = Some(allowed);
                if !allowed { (self.cfg.on_closed)(); }
            }
            Ok(false) => {}
            Err(_) => self.inventory_failed = true,
        }
    }

    fn is_active(&self) -> bool {
        self.mic.is_some() || self.sys.is_some()
    }

    fn open_store(&mut self) -> bool {
        if !crate::device::switch::RemoteCoordinator::audio_can_start(&self.cfg.data_dir) {
            return false;
        }
        match AudioStore::open(&self.cfg.data_dir) {
            Ok(store) => {
                let store = Arc::new(store);
                // Left over from a crash or forced exit: close what was open.
                let recovered = store.recover_interrupted((self.cfg.clock)()).is_ok();
                *self.shared.store.lock().unwrap() = Some(Arc::clone(&store));
                self.store = Some(store);
                self.failure = None;
                if recovered {
                    (self.cfg.on_closed)();
                }
                true
            }
            Err(_) => {
                self.failure = Some("storage");
                false
            }
        }
    }

    /// Returns false while something (models, library) is not ready yet.
    fn start_tracks(&mut self, now: f64) -> bool {
        if !self.cfg.models.ready() {
            if now >= self.model_retry_at {
                // No-op while a download is running; after a failure it is retried once a minute.
                self.model_retry_at = now + RETRY_LIMIT;
                let tx = self.tx.clone();
                self.cfg.models.start(Box::new(move |_ok| {
                    let _ = tx.send(Msg::Wake);
                }));
            }
            self.failure = Some(if self.cfg.models.last_failure().is_some() { "model_failed" } else { "model_downloading" });
            return false;
        }
        if self.failure.is_some() && !self.mic_input.due(now) && !self.sys_input.due(now) {
            return false;
        }
        self.failure = None;
        if self.watch.is_none() {
            self.watch = self.cfg.host.watch_devices(self.tx.clone()).ok();
            self.device_watch_failed = self.watch.is_none();
        }
        if self.activity_watch.is_none() {
            self.activity_watch = self.cfg.probe.watch_activity(self.tx.clone());
        }
        if self.cfg.probe.external_mic_active() {
            self.read_meeting(now, true);
        }
        self.start_system(now);
        self.start_microphone(now);
        if !self.is_active() {
            let blocked = self.mic_input.guard.blocked && self.sys_input.guard.blocked;
            self.failure.get_or_insert(if blocked { "start_blocked" } else { "start_failed" });
            return false;
        }
        true
    }

    fn input(&mut self, track: Track) -> &mut Input {
        if track == Track::Mic { &mut self.mic_input } else { &mut self.sys_input }
    }

    fn run_of(&self, track: Track) -> Option<&TrackRun> {
        if track == Track::Mic { self.mic.as_ref() } else { self.sys.as_ref() }
    }

    /// Opens an input behind its crash guard.
    fn open(&mut self, track: Track, now: f64, open: fn(&mut Self) -> Result<(), &'static str>) {
        if self.input(track).guard.blocked {
            self.input(track).failure = Some("start_blocked");
            return;
        }
        self.input(track).guard.begin();
        let opened = open(self);
        self.guard_clear_failed |= self.input(track).guard.clear().is_err();
        match opened {
            Ok(()) => {
                (self.input(track).failure, self.input(track).failed_since) = (None, None);
                if matches!(self.failure, Some("start_failed" | "vad_failed" | "library_missing")) {
                    self.failure = None;
                }
            }
            Err(reason) => {
                self.pipelines.remove(&track);
                self.input(track).fail(reason, None, now);
            }
        }
    }

    fn new_generation(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    fn sink(&self, track: Track, generation: u64) -> FrameSink {
        FrameSink::new(self.tx.clone(), track, generation, Arc::clone(&self.queued))
    }

    fn make_pipeline(&mut self, track: Track) -> Result<(), &'static str> {
        let vad = (self.cfg.vad)().inspect_err(|code| self.failure = Some(code))?;
        self.pipelines.insert(track, Pipeline::new(vad));
        self.last_frame_end.remove(&track);
        Ok(())
    }

    fn activity_changed(&mut self) {
        if !self.want_recording() || !self.is_active() {
            return;
        }
        let now = (self.cfg.clock)();
        if self.meeting_probe_at.is_some() || self.cfg.probe.external_mic_active() {
            self.read_meeting(now, true);
            self.apply_system_input(now);
        }
    }

    fn read_meeting(&mut self, now: f64, recheck: bool) {
        let keep_checking = match self.cfg.host.meeting_processes() {
            Ok(processes) => {
                // Retry only for a new call or a different process tree. Output changes, a
                // temporary mute and an unreadable session list do not end the current call.
                self.failed_meeting_targets.retain(|id| {
                    processes.iter().any(|p| p.root == *id && (p.input || p.output))
                });
                self.meeting = MeetingRoute::resolve(&processes, self.meeting.as_ref());
                self.legacy_meeting = None;
                self.meeting.is_some() || processes.iter().any(|process| process.input)
            }
            Err(_) => {
                self.meeting = None;
                let apps = self.cfg.probe.meeting_apps();
                self.legacy_meeting = match apps.as_slice() {
                    [app] => Some(app.clone()),
                    _ => None,
                };
                self.legacy_meeting.is_some()
            }
        };
        // Consent can change just before WASAPI publishes the new capture session.
        self.meeting_probe_at = (keep_checking || recheck).then_some(now + 1.0);
        let app = self.meeting.as_ref().map(|route| &route.app).or(self.legacy_meeting.as_ref());
        self.history.observe(app.cloned().into_iter().collect(), now, None);
        self.persist_meeting_periods(now);
    }

    fn desired_system_input(&self) -> SystemInput {
        if let Some(route) = &self.meeting {
            return match route.target() {
                Some(target) if !self.failed_meeting_targets.contains(&target) => SystemInput::Meeting { app: route.app.clone(), target },
                // One tree at a time can be isolated. For a call spread over several, keep what plays during it.
                _ => SystemInput::Timed,
            };
        }
        if self.legacy_meeting.is_some() { SystemInput::Timed } else { SystemInput::Echo }
    }

    fn apply_system_input(&mut self, now: f64) {
        if self.sys.is_some() && self.system_input != self.desired_system_input() {
            self.stop_track(Track::Sys);
            self.start_system(now);
        }
    }

    fn start_system(&mut self, now: f64) {
        if self.sys.is_none() {
            self.open(Track::Sys, now, Self::open_system);
        }
    }

    fn open_system(&mut self) -> Result<(), &'static str> {
        self.make_pipeline(Track::Sys)?;
        let generation = self.new_generation();
        let output_id = self.cfg.host.default_output();
        self.system_input = self.desired_system_input();
        let mut opened = match &self.system_input {
            SystemInput::Meeting { target, .. } => self.cfg.host.start(Source::ProcessLoopback(*target), self.sink(Track::Sys, generation)),
            _ => self.cfg.host.start(Source::Loopback, self.sink(Track::Sys, generation)),
        };
        // A process vanishing during activation says nothing about the OS's loopback support.
        if let SystemInput::Meeting { target, .. } = self.system_input {
            if opened.is_err() && self.cfg.host.process_is_running(target) {
                self.failed_meeting_targets.insert(target);
                self.system_input = SystemInput::Timed;
                opened = self.cfg.host.start(Source::Loopback, self.sink(Track::Sys, generation));
            }
        }
        let handle = opened.map_err(|_| "start_failed")?;
        let device = handle.device_name();
        self.sys = Some(TrackRun::new(handle, generation, device, output_id, (self.cfg.clock)()));
        self.sounding_since = None;
        Ok(())
    }

    fn start_microphone(&mut self, now: f64) {
        self.stop_microphone();
        self.open(Track::Mic, now, Self::open_microphone);
    }

    fn open_microphone(&mut self) -> Result<(), &'static str> {
        let setting = self.shared.microphone.lock().unwrap().clone();
        self.applied_setting = setting.clone();
        let (devices, default) = self.cfg.host.microphones().map_err(|_| "device_list")?;
        let choice = resolve_microphone(&devices, default.as_deref(), &setting);
        self.mic_choice = Some(choice.clone());
        let device = choice.device.ok_or("no_device")?;
        self.make_pipeline(Track::Mic).map_err(|_| "start_failed")?;
        let generation = self.new_generation();
        let opened = self.cfg.host.start(Source::Microphone(device.id.clone()), self.sink(Track::Mic, generation));
        let handle = opened.map_err(|_| {
            self.last_privacy_check = (self.cfg.clock)();
            self.privacy_blocked = self.cfg.probe.microphone_blocked();
            if self.privacy_blocked { self.update_relisten(false); }
            "start_failed"
        })?;
        self.mic = Some(TrackRun::new(handle, generation, device.name, Some(device.id), (self.cfg.clock)()));
        self.health.reset();
        Ok(())
    }

    fn retry_tracks(&mut self, now: f64) {
        if self.sys.is_none() && self.sys_input.due(now) {
            self.start_system(now);
        }
        if self.mic.is_none() && self.mic_input.due(now) {
            self.start_microphone(now);
        }
    }

    fn fail(&mut self, track: Track, reason: &'static str, since: Option<f64>, now: f64) {
        self.stop_track(track);
        self.input(track).fail(reason, since, now);
    }

    /// Notices an input that is open but broken (`AudioInputSession.tick` on the Mac).
    fn check_inputs(&mut self, now: f64) {
        // Samples waiting in the queue say that this thread was busy, not that a device went quiet.
        if self.queued.load(Ordering::Acquire) > 0 {
            return;
        }
        // A microphone sends samples all the time, also in a silent room.
        if let Some(last) = self.mic.as_ref().map(TrackRun::last_sign).filter(|last| now - last >= STALLED_AFTER) {
            self.fail(Track::Mic, "stalled", Some(last), now);
        }
        let zeros = self.zeros_since.is_some_and(|since| self.mic.is_some() && now - since >= ZEROS_AFTER);
        if zeros && self.zeros_since.is_some_and(|since| self.zeros_reopened_at < since) {
            // As on the Mac: one new attempt per run of zeros helps a broken stream, never a loop while it is muted.
            self.zeros_reopened_at = now;
            self.start_microphone(now);
        }
        let heard = self.sys.as_ref().map(TrackRun::last_sign).filter(|last| now - last >= STALLED_AFTER);
        if heard.is_none() {
            self.sounding_since = None;
        }
        if now < self.probe_at && self.probe_at - now <= STALLED_AFTER || heard.is_none() {
            return;
        }
        self.probe_at = now + STALLED_AFTER;
        // Loopback sends nothing while nothing plays, so silence means trouble only while Windows reports sound.
        let Some(last) = heard else { return };
        let meeting = matches!(self.system_input, SystemInput::Meeting { .. })
            .then(|| self.meeting.as_ref().map(MeetingRoute::process_ids).unwrap_or_default());
        if !self.cfg.host.sounding(meeting.as_deref()) {
            self.sounding_since = None;
        } else if self.sounding_since.get_or_insert(now).max(last) + STALLED_AFTER <= now {
            self.fail(Track::Sys, "stalled", self.sounding_since, now);
        }
    }

    /// The microphone or the output device changed: rebuild only the track whose device is affected.
    fn apply_device_changes(&mut self, now: f64) {
        let Some(since) = self.devices_dirty_at else { return };
        if now - since < 1.0 {
            return; // changes come in bursts
        }
        self.devices_dirty_at = None;
        if let Ok((devices, default)) = self.cfg.host.microphones() {
            let setting = self.shared.microphone.lock().unwrap().clone();
            let choice = resolve_microphone(&devices, default.as_deref(), &setting);
            let current = self.mic.as_ref().and_then(|m| m.output_id.clone());
            if choice.device.as_ref().map(|d| d.id.clone()) != current {
                self.start_microphone(now);
            } else {
                self.mic_choice = Some(choice);
            }
        }
        if let Some(run) = &self.sys {
            let output = self.cfg.host.default_output();
            if output != run.output_id {
                self.stop_track(Track::Sys);
                self.start_system(now);
            }
        }
    }

    fn apply_setting_change(&mut self, now: f64) {
        let setting = self.shared.microphone.lock().unwrap().clone();
        if setting != self.applied_setting {
            self.start_microphone(now);
        }
    }

    // ------------------------------------------------------------------ audio in

    fn on_frames(&mut self, track: Track, generation: u64, start: UnixSeconds, samples: Vec<f32>) {
        if self.run_of(track).is_none_or(|run| run.generation != generation) {
            return; // from a capture that has been replaced or stopped
        }
        let now = (self.cfg.clock)();
        let run = if track == Track::Mic { &mut self.mic } else { &mut self.sys };
        let settled = run.as_mut().is_some_and(|run| {
            run.received = Some(now);
            now - run.started >= STALLED_AFTER
        });
        if settled {
            self.input(track).failures = 0;
        }
        if track == Track::Mic {
            if samples.iter().all(|sample| *sample == 0.0) {
                self.zeros_since.get_or_insert(now);
            } else {
                self.zeros_since = None;
            }
        }
        self.process_frames(track, start, samples);
    }

    fn process_frames(&mut self, track: Track, start: UnixSeconds, samples: Vec<f32>) {
        let end = start + samples.len() as f64 / 16_000.0;
        self.last_frame_end.insert(track, end);
        let Some(pipeline) = self.pipelines.get_mut(&track) else { return };
        let mic_level = (track == Track::Mic).then(|| dbfs(&samples));
        if let Some(level) = mic_level.filter(|_| !pipeline.speech_active()) {
            self.shared.mic_quiet_levels.lock().unwrap().observe(level, end - start);
        }
        let segments = pipeline.accept(&samples, start);
        if let Some(level) = mic_level {
            self.health.observe(level, start, end, true);
            let current = pipeline.speech_active().then(|| {
                (std::time::Instant::now(), ((level + 60.0) / 45.0).clamp(0.0, 1.0))
            });
            *self.shared.live_level.lock().unwrap() = current;
        }
        let awaiting_buffer = {
            let snapshot = self.shared.snapshot.lock().unwrap();
            let report = if track == Track::Mic { &snapshot.mic_report } else { &snapshot.sys_report };
            report.phase != "receiving"
        };
        if awaiting_buffer && self.want_recording() {
            self.publish((self.cfg.clock)());
        }
        self.save_all(track, segments);
    }

    /// Processes any frames already queued for capture runs that just stopped (including the final
    /// batch flushed by the capture thread during `handle.stop()`), keeping unrelated messages in order.
    fn drain_stopped_frames(&mut self, stopped: &[(Track, u64)]) {
        if stopped.is_empty() {
            return;
        }
        let mut pending: Vec<Msg> = self.deferred.drain(..).collect();
        while let Ok(msg) = self.rx.try_recv() {
            pending.push(msg);
        }
        for msg in pending {
            match msg {
                Msg::Frames { track, generation, start, samples }
                    if stopped.contains(&(track, generation)) =>
                {
                    self.queued.fetch_sub(1, Ordering::AcqRel);
                    self.process_frames(track, start, samples);
                }
                other => self.deferred.push_back(other),
            }
        }
    }

    fn on_capture_failed(&mut self, track: Track, generation: u64, reason: CaptureFailure) {
        if self.run_of(track).is_none_or(|run| run.generation != generation) {
            return;
        }
        let now = (self.cfg.clock)();
        let code = match reason {
            CaptureFailure::Behind => "behind",
            CaptureFailure::Stream => "stream",
            CaptureFailure::Format => "format",
        };
        self.fail(track, code, None, now);
        self.publish(now);
    }

    // ------------------------------------------------------------------ conversations

    fn save_all(&mut self, track: Track, segments: Vec<super::vad::SpeechSegment>) {
        for segment in segments {
            if self.save(track, &segment).is_err() {
                self.failure = Some("storage");
            }
        }
    }

    fn save(&mut self, track: Track, segment: &super::vad::SpeechSegment) -> Result<(), super::store::StoreError> {
        if self.store.is_none() || segment.samples.len() < codec::MIN_SAMPLES {
            return Ok(()); // a blip, not speech
        }
        let (start, end) = (segment.start, segment.end);
        let now = (self.cfg.clock)();
        // Do not close an open conversation if another track still has unflushed speech that bridges the gap.
        let bridged = self
            .pipelines
            .iter()
            .filter(|(other, pipeline)| **other != track && pipeline.speech_active())
            .map(|(_, pipeline)| pipeline.active_speech_start())
            .try_fold(start, |at, other| other.map(|other| at.min(other)));
        if let Some(at) = bridged {
            self.close_quiet(at);
        }

        if track == Track::Sys {
            // Keep the input's ownership through stop/flush, even if the meeting has already changed.
            let scope = match &self.system_input {
                SystemInput::Echo => Some(Scope::Daily),
                SystemInput::Timed => None,
                SystemInput::Meeting { app, .. } => Some(Scope::Meeting(app.clone())),
            };
            if let Some(scope) = scope {
                self.append(track, scope, &segment.samples, start, end, now)?;
                self.last_saved_at = Some(end);
                return Ok(());
            }
        }

        // One utterance can cross the edge of a meeting. Every sample goes to exactly one recording.
        let periods = self.history.periods(start, end, &[]);
        let mut cuts: Vec<f64> = periods.iter().flat_map(|p| [p.start.max(start), p.end.min(end)]).chain([start, end]).collect();
        cuts.sort_by(f64::total_cmp);
        let (total, mut offset) = (segment.samples.len(), 0);
        for (lower, upper) in cuts.iter().zip(&cuts[1..]) {
            let mut through = (((upper - start) * 16_000.0).round() as usize).min(total);
            if *upper == end || total - through < codec::MIN_SAMPLES {
                through = total;
            }
            if through < offset + codec::MIN_SAMPLES {
                continue; // Too short to encode. The next part takes it.
            }
            let mut apps: Vec<_> = periods.iter().filter(|p| p.start < *upper && *lower < p.end).map(|p| &p.app).collect();
            apps.dedup();
            let scope = if let [app] = apps[..] { Scope::Meeting(app.clone()) } else { Scope::Daily };
            let at = |frame: usize| if frame == total { end } else { start + frame as f64 / 16_000.0 };
            self.append(track, scope, &segment.samples[offset..through], at(offset), at(through), now)?;
            offset = through;
        }
        self.last_saved_at = Some(end);
        Ok(())
    }

    fn append(&mut self, track: Track, scope: Scope, samples: &[f32], start: f64, end: f64, now: f64) -> Result<(), super::store::StoreError> {
        let Some(store) = self.store.clone() else { return Ok(()) };
        // Talk before and after a meeting is two recordings, even when the meeting was short.
        let before = self.open.get(&scope).filter(|_| scope == Scope::Daily).and_then(|open| open.boundary.last_speech_end());
        if before.is_some_and(|at| at < start && !self.history.periods(at, start, &[]).is_empty()) {
            self.close_conversation(&scope);
        }
        let mut conversation = match self.open.get(&scope) {
            Some(open) => open.clone(),
            None => {
                let mut meta = AudioMetadata::new(start);
                meta.meeting_periods = Some(Vec::new());
                store.write_metadata(&meta)?;
                Conversation { meta, boundary: ConversationBoundary::default() }
            }
        };
        // The first segments of the two tracks can arrive out of order.
        if logic::parse_time(&conversation.meta.t_start).is_some_and(|t| start < t) {
            let old = conversation.meta.clone();
            conversation.meta.t_start = iso(start);
            store.move_open_conversation(&old, &conversation.meta)?;
        }
        self.open.insert(scope.clone(), conversation.clone());
        let Conversation { meta, boundary } = &mut conversation;
        let index = meta.segments.iter().filter(|s| s.track == track).count() + 1;
        let file = format!("{}-{:04}.enc", track.prefix(), index);
        store.write_segment(meta, &file, &codec::encode(samples).map_err(super::store::StoreError::Codec)?)?;
        meta.segments.push(AudioSegment::new(file, track, start, end, dbfs(samples)));
        boundary.observe(start, end);
        if let (Track::Sys, Scope::Meeting(app), SystemInput::Meeting { .. }) = (track, &scope, &self.system_input) {
            // A scoped system segment remains part of the call even if its packets were drained after a route change.
            meta.meeting_periods.get_or_insert_with(Vec::new).push(MeetingPeriod { app: app.clone(), start, end });
        }
        self.update_meeting_periods(meta, &scope, boundary.last_speech_end().unwrap_or(end));
        meta.updated_at = iso(now);
        store.write_metadata(meta)?;
        self.open.insert(scope, conversation);
        Ok(())
    }

    fn update_meeting_periods(&self, meta: &mut AudioMetadata, scope: &Scope, speech_end: f64) {
        let (Scope::Meeting(app), Some(start)) = (scope, logic::parse_time(&meta.t_start)) else { return };
        let end = speech_end.floor() + 1.0;
        let mut periods = self.history.periods(start, end, meta.meeting_periods.as_deref().unwrap_or_default());
        periods.retain(|period| period.app == *app);
        for period in &mut periods {
            period.end = period.end.min(end);
        }
        meta.meeting_apps = if periods.is_empty() { Vec::new() } else { vec![app.clone()] };
        meta.meeting_periods = Some(periods);
    }

    /// Saves late evidence of a meeting before a crash can lose it.
    fn persist_meeting_periods(&mut self, now: f64) {
        let Some(store) = self.store.clone() else { return };
        for (scope, open) in self.open.clone() {
            let Some(end) = open.boundary.last_speech_end() else { continue };
            let mut meta = open.meta.clone();
            self.update_meeting_periods(&mut meta, &scope, end);
            if meta.meeting_periods == open.meta.meeting_periods {
                continue;
            }
            meta.updated_at = iso(now);
            if store.write_metadata(&meta).is_ok() {
                self.open.insert(scope, Conversation { meta, ..open });
            } else {
                self.failure = Some("storage");
            }
        }
    }

    fn close_quiet(&mut self, at: f64) {
        let quiet: Vec<_> = self.open.iter().filter(|(_, open)| open.boundary.should_close(at)).map(|(scope, _)| scope.clone()).collect();
        for scope in quiet {
            self.close_conversation(&scope);
        }
    }

    fn close_conversation(&mut self, scope: &Scope) {
        let Some(store) = self.store.clone() else { return };
        let Some(Conversation { mut meta, boundary }) = self.open.remove(scope) else { return };
        let end = boundary.last_speech_end().or_else(|| logic::parse_time(&meta.t_start)).unwrap_or_default();
        self.update_meeting_periods(&mut meta, scope, end);
        meta.t_end = Some(iso(end));
        let result = meta
            .transition(AudioStatus::Closed, (self.cfg.clock)(), None)
            .map_err(super::store::StoreError::from)
            .and_then(|()| store.write_metadata(&meta));
        if result.is_err() {
            self.failure = Some("storage");
        } else {
            (self.cfg.on_closed)();
        }
        self.last_inventory = f64::NEG_INFINITY; // recount soon
    }

    // ------------------------------------------------------------------ stopping

    fn stop_track(&mut self, track: Track) {
        let run = if track == Track::Mic { self.mic.take() } else { self.sys.take() };
        if let Some(run) = run {
            let generation = run.generation;
            run.handle.stop();
            self.drain_stopped_frames(&[(track, generation)]);
        }
        self.generation += 1;
        if let Some(mut pipeline) = self.pipelines.remove(&track) {
            let segments = pipeline.flush();
            self.save_all(track, segments);
        }
        self.last_frame_end.remove(&track);
        if track == Track::Mic {
            *self.shared.live_level.lock().unwrap() = None;
        }
    }

    fn stop_microphone(&mut self) {
        self.stop_track(Track::Mic);
        self.health.reset();
    }

    fn settle_route(&mut self) -> bool {
        let ok = self.stop_all();
        self.store = None;
        *self.shared.store.lock().unwrap() = None;
        self.cache = MetaCache::default();
        self.inventory.clear();
        self.relisten_allowed = None;
        self.inventory_failed = false;
        self.unreadable = 0;
        self.last_inventory = f64::NEG_INFINITY;
        self.last_saved_at = None;
        *self.shared.mic_quiet_levels.lock().unwrap() = Default::default();
        ok
    }

    fn stop_all(&mut self) -> bool {
        self.failure = None;
        let mut stopped = Vec::new();
        if let Some(run) = self.mic.take() {
            let generation = run.generation;
            run.handle.stop();
            stopped.push((Track::Mic, generation));
        }
        if let Some(run) = self.sys.take() {
            let generation = run.generation;
            run.handle.stop();
            stopped.push((Track::Sys, generation));
        }
        self.drain_stopped_frames(&stopped);
        self.generation += 1;
        let mut flushed = Vec::new();
        for track in [Track::Mic, Track::Sys] {
            if let Some(mut pipeline) = self.pipelines.remove(&track) {
                for segment in pipeline.flush() {
                    flushed.push((track, segment));
                }
            }
            self.last_frame_end.remove(&track);
        }
        flushed.sort_by(|a, b| a.1.start.total_cmp(&b.1.start));
        for (track, segment) in flushed {
            if self.save(track, &segment).is_err() {
                self.failure = Some("storage");
            }
        }
        self.health.reset();
        *self.shared.live_level.lock().unwrap() = None;
        for scope in self.open.keys().cloned().collect::<Vec<_>>() {
            self.close_conversation(&scope);
        }
        self.history = Default::default();
        self.meeting = None;
        self.legacy_meeting = None;
        self.meeting_probe_at = None;
        self.activity_watch = None;
        self.system_input = SystemInput::Echo;
        self.failed_meeting_targets.clear();
        let ok = self.failure != Some("storage");
        self.failure = None;
        self.mic_input.reset();
        self.sys_input.reset();
        (self.zeros_since, self.zeros_reopened_at) = (None, f64::NEG_INFINITY);
        self.watch = None;
        ok
    }

    pub fn shutdown(&mut self) {
        self.shutting_down = true;
        self.stop_all();
        let now = (self.cfg.clock)();
        self.publish(now);
    }

    // ------------------------------------------------------------------ status

    fn refresh_inventory(&mut self, now: f64) {
        self.last_inventory = now;
        if let Some(store) = &self.store {
            match store.conversations_cached(&mut self.cache) {
                Ok(scan) => {
                    self.inventory = scan.conversations;
                    self.unreadable = scan.unreadable;
                    self.inventory_failed = false;
                }
                Err(_) => self.inventory_failed = true,
            }
        }
    }

    fn publish(&mut self, now: f64) {
        let enabled = self.shared.enabled.load(Ordering::SeqCst);
        let paused = self.shared.paused.load(Ordering::SeqCst);
        let state = if !enabled {
            "off"
        } else if paused {
            "paused"
        } else if self.is_active() {
            "recording"
        } else if matches!(self.failure, Some("model_downloading")) {
            "preparing"
        } else if self.failure.is_some() || self.mic_input.failure.is_some() || self.sys_input.failure.is_some() {
            "failed"
        } else {
            "preparing"
        };
        let live = state == "recording" || state == "preparing";
        // The local calendar day it is now, also for recordings made in another time zone, as on the Mac.
        let local_day = |at: f64| chrono::DateTime::from_timestamp(at.floor() as i64, 0)
            .map(|at| at.with_timezone(&chrono::Local).date_naive());
        let today_day = local_day(now);
        let all = self
            .inventory
            .iter()
            .filter(|m| !self.open.values().any(|open| open.meta.id == m.id))
            .chain(self.open.values().map(|open| &open.meta));
        let (mut today, mut pending, mut failed) = (0, 0, 0);
        for m in all {
            today += usize::from(today_day.is_some() && logic::parse_time(&m.t_start).and_then(local_day) == today_day);
            failed += usize::from(m.status == AudioStatus::Failed);
            pending += usize::from(matches!(m.status, AudioStatus::Closed | AudioStatus::WaitingMe | AudioStatus::Failed));
        }
        let mic_notice = self.mic_choice.as_ref().and_then(|c| c.notice.as_ref()).map(|n| match n {
            MicNotice::DisconnectedUsingBuiltin => "disconnected_using_builtin".to_string(),
            MicNotice::Disconnected => "disconnected".to_string(),
            MicNotice::NoDevice => "no_device".to_string(),
        });
        let mic_issue = if !enabled || paused {
            None
        } else if self.privacy_blocked {
            Some("blocked".to_string())
        } else if self.zeros_since.is_some_and(|since| now - since >= ZEROS_AFTER) {
            Some("silent".to_string())
        } else if live && self.health.warning {
            Some("quiet".to_string())
        } else {
            None
        };
        let mut current = self.shared.snapshot.lock().unwrap();
        let mut mic_report = current.mic_report.clone();
        let mut sys_report = current.sys_report.clone();
        let common = self.failure.filter(|issue| matches!(*issue, "start_blocked" | "storage" | "vad_failed" | "library_missing"));
        let flow = |track| if self.last_frame_end.contains_key(&track) { Flow::Receiving } else { Flow::Waiting };
        // Opened again and nothing plays: there is nothing left that could be missing.
        let quiet = self.sys.as_ref().is_some_and(|run| now - run.started >= STALLED_AFTER) && self.sounding_since.is_none();
        let sys_flow = if quiet && flow(Track::Sys) == Flow::Waiting { Flow::Quiet } else { flow(Track::Sys) };
        let (mic_failure, sys_failure) = (self.mic_input.failure, self.sys_input.failure);
        let silent = mic_issue.clone().filter(|issue| issue != "quiet");
        let silent_since = (silent.as_deref() == Some("silent")).then_some(self.zeros_since).flatten();
        mic_report.update(enabled && !paused, flow(Track::Mic), silent.or_else(|| mic_failure.or(common).map(str::to_string)),
            silent_since.or(self.mic_input.failed_since), now);
        sys_report.update(enabled && !paused, sys_flow, sys_failure.or(common).map(str::to_string), self.sys_input.failed_since, now);
        let snapshot = AudioSnapshot {
            state: state.into(),
            today,
            pending,
            failed,
            mic_device: self.mic.as_ref().map(|m| m.device.clone()),
            mic_notice: if enabled && !paused { mic_notice } else { None },
            mic_issue,
            mic_report,
            sys_report,
            mic_failure: mic_failure.map(Into::into).filter(|_| enabled && !paused),
            sys_failure: sys_failure.map(Into::into).filter(|_| enabled && !paused),
            failure: self.failure.map(Into::into).filter(|_| enabled && !paused),
            model_error: self.cfg.models.last_failure(),
            models_ready: self.cfg.models.ready(),
            maintenance_failures: [
                self.shared.worker_launch_failed.load(Ordering::Relaxed).then_some("worker_launch_failed"),
                self.guard_clear_failed.then_some("guard_clear_failed"),
                (enabled && !paused && self.device_watch_failed).then_some("device_watch_failed"),
                self.shared.sync_cleanup_failed.load(Ordering::Relaxed).then_some("sync_cleanup_failed"),
                (self.inventory_failed || self.shared.local_cleanup_failed.load(Ordering::Relaxed)).then_some("inventory_failed"),
            ].into_iter().flatten().collect(),
            last_saved_at: self.last_saved_at.map(iso),
            unreadable: self.unreadable,
        };
        let changed = *current != snapshot;
        *current = snapshot;
        drop(current);
        if changed {
            (self.cfg.on_change)();
        }
    }

    #[cfg(test)]
    pub fn snapshot(&self) -> AudioSnapshot {
        self.shared.snapshot.lock().unwrap().clone()
    }

    #[cfg(test)]
    pub fn current(&self) -> Option<&AudioMetadata> {
        assert!(self.open.len() <= 1, "more than one conversation is open");
        self.open.values().next().map(|open| &open.meta)
    }

    #[cfg(test)]
    pub fn pump(&mut self) {
        while let Some(msg) = self.deferred.pop_front().or_else(|| self.rx.try_recv().ok()) {
            self.handle(msg);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::logic::MicDevice;
    use crate::audio::meeting::MeetingProcess;
    use crate::audio::store::decode_segment;
    use crate::audio::vad::tests::FakeVad;
    use std::sync::atomic::AtomicU64;
    use std::sync::mpsc::channel;

    struct Clock0(Arc<AtomicU64>);

    impl Clock0 {
        fn new(t: f64) -> Self {
            Self(Arc::new(AtomicU64::new(t.to_bits())))
        }
        fn clock(&self) -> Clock {
            let t = Arc::clone(&self.0);
            Arc::new(move || f64::from_bits(t.load(Ordering::SeqCst)))
        }
        fn now(&self) -> f64 {
            f64::from_bits(self.0.load(Ordering::SeqCst))
        }
        fn set(&self, t: f64) {
            self.0.store(t.to_bits(), Ordering::SeqCst);
        }
    }

    struct FakeHandle {
        name: String,
        stopped: Arc<AtomicUsize>,
        on_stop: Option<Box<dyn FnOnce() + Send>>,
    }

    impl CaptureHandle for FakeHandle {
        fn device_name(&self) -> String {
            self.name.clone()
        }
        fn stop(mut self: Box<Self>) {
            self.stopped.fetch_add(1, Ordering::SeqCst);
            if let Some(cb) = self.on_stop.take() {
                cb();
            }
        }
    }

    type OnStopFactory = Mutex<Option<Box<dyn Fn(&Source, FrameSink) -> Option<Box<dyn FnOnce() + Send>> + Send + Sync>>>;

    #[derive(Default)]
    struct FakeHost {
        devices: Mutex<(Vec<MicDevice>, Option<String>)>,
        output: Mutex<Option<String>>,
        sinks: Mutex<Vec<(Source, FrameSink)>>,
        stopped: Arc<AtomicUsize>,
        fail_loopback: AtomicBool,
        fail_mic: AtomicBool,
        fail_watch: AtomicBool,
        sessions: Mutex<Option<Vec<MeetingProcess>>>,
        session_reads: AtomicUsize,
        process_starts: AtomicUsize,
        fail_process: AtomicBool,
        sounding: AtomicBool,
        on_stop: OnStopFactory,
    }

    impl FakeHost {
        fn sink(&self, mic: bool) -> FrameSink {
            self.sinks
                .lock()
                .unwrap()
                .iter()
                .rev()
                .find(|(s, _)| matches!(s, Source::Microphone(_)) == mic)
                .map(|(_, k)| k.clone())
                .expect("track started")
        }
        fn started(&self) -> Vec<Source> {
            self.sinks.lock().unwrap().iter().map(|(s, _)| s.clone()).collect()
        }
    }

    impl CaptureHost for FakeHost {
        fn microphones(&self) -> Result<(Vec<MicDevice>, Option<String>), String> {
            Ok(self.devices.lock().unwrap().clone())
        }
        fn default_output(&self) -> Option<String> {
            self.output.lock().unwrap().clone()
        }
        fn start(&self, source: Source, sink: FrameSink) -> Result<Box<dyn CaptureHandle>, String> {
            if source == Source::Loopback && self.fail_loopback.load(Ordering::SeqCst) {
                return Err("no output".into());
            }
            if matches!(source, Source::Microphone(_)) && self.fail_mic.load(Ordering::SeqCst) {
                return Err("mic denied".into());
            }
            if matches!(source, Source::ProcessLoopback(_)) {
                self.process_starts.fetch_add(1, Ordering::SeqCst);
                if self.fail_process.load(Ordering::SeqCst) {
                    return Err("process loopback unavailable".into());
                }
            }
            let on_stop = self
                .on_stop
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|f| f(&source, sink.clone()));
            self.sinks.lock().unwrap().push((source.clone(), sink));
            let name = match source {
                Source::Microphone(id) => format!("mic:{id}"),
                Source::Loopback => "loopback".into(),
                Source::ProcessLoopback(_) => "process loopback".into(),
            };
            Ok(Box::new(FakeHandle { name, stopped: Arc::clone(&self.stopped), on_stop }))
        }
        fn meeting_processes(&self) -> Result<Vec<MeetingProcess>, String> {
            self.session_reads.fetch_add(1, Ordering::SeqCst);
            self.sessions.lock().unwrap().clone().ok_or_else(|| "no session telemetry".into())
        }
        fn sounding(&self, _: Option<&[ProcessId]>) -> bool {
            self.sounding.load(Ordering::SeqCst)
        }
        fn watch_devices(&self, _: Sender<Msg>) -> Result<Box<dyn Send>, String> {
            if self.fail_watch.load(Ordering::Relaxed) { Err("fixture watch failure".into()) } else { Ok(Box::new(())) }
        }
    }

    struct FakeModels(AtomicBool);

    impl Models for FakeModels {
        fn ready(&self) -> bool {
            self.0.load(Ordering::SeqCst)
        }
        fn start(&self, done: Box<dyn FnOnce(bool) + Send>) {
            done(true);
        }
        fn last_failure(&self) -> Option<String> {
            None
        }
    }

    #[derive(Default)]
    struct FakeProbe {
        apps: Mutex<Vec<String>>,
        blocked: AtomicBool,
        watching: AtomicBool,
    }

    impl SystemProbe for FakeProbe {
        fn meeting_apps(&self) -> Vec<String> {
            self.apps.lock().unwrap().iter().filter(|app| logic::meeting_app_for_key(app, false).is_some()).cloned().collect()
        }
        fn watch_activity(&self, _: Sender<Msg>) -> Option<Box<dyn Send>> {
            self.watching.load(Ordering::SeqCst).then(|| Box::new(()) as Box<dyn Send>)
        }
        fn external_mic_active(&self) -> bool { !self.apps.lock().unwrap().is_empty() }
        fn microphone_blocked(&self) -> bool {
            self.blocked.load(Ordering::SeqCst)
        }
    }

    struct Rig {
        rec: Recorder,
        tx: Sender<Msg>,
        host: Arc<FakeHost>,
        probe: Arc<FakeProbe>,
        clock: Clock0,
        shared: Arc<Shared>,
        models: Arc<FakeModels>,
        dir: tempfile::TempDir,
        paused: Arc<AtomicBool>,
        changes: Arc<AtomicUsize>,
        closed_count: Arc<AtomicUsize>,
    }

    fn mic(id: &str, name: &str, bluetooth: bool, built_in: bool) -> MicDevice {
        MicDevice { id: id.into(), name: name.into(), bluetooth, built_in }
    }

    fn rig() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let clock = Clock0::new(1_800_000_000.0);
        let host = Arc::new(FakeHost::default());
        *host.devices.lock().unwrap() = (vec![mic("m1", "Array Microphone", false, true)], Some("m1".into()));
        *host.output.lock().unwrap() = Some("out1".into());
        let probe = Arc::new(FakeProbe::default());
        let models = Arc::new(FakeModels(AtomicBool::new(true)));
        let paused = Arc::new(AtomicBool::new(false));
        let shared = Shared::new(true, Arc::clone(&paused), logic::MIC_BUILTIN.into());
        let (tx, rx) = channel();
        let changes = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&changes);
        let closed_count = Arc::new(AtomicUsize::new(0));
        let closed_counter = Arc::clone(&closed_count);
        let cfg = Config {
            data_dir: dir.path().into(),
            host: Arc::clone(&host) as Arc<dyn CaptureHost>,
            vad: Arc::new(|| Ok(Box::new(FakeVad::new()) as Box<dyn VoiceDetector>)),
            models: Arc::clone(&models) as Arc<dyn Models>,
            probe: Arc::clone(&probe) as Arc<dyn SystemProbe>,
            clock: clock.clock(),
            on_change: Arc::new(move || {
                counter.fetch_add(1, Ordering::SeqCst);
            }),
            on_closed: Arc::new(move || {
                closed_counter.fetch_add(1, Ordering::SeqCst);
            }),
        };
        let rec = Recorder::new(cfg, Arc::clone(&shared), tx.clone(), rx, Arc::new(AtomicUsize::new(0)));
        Rig { rec, tx, host, probe, clock, shared, models, dir, paused, changes, closed_count }
    }

    impl Rig {
        fn pump(&mut self) {
            self.rec.pump();
        }
        fn tick_at(&mut self, t: f64) {
            self.clock.set(t);
            self.pump();
            self.rec.tick();
        }
        /// Plays `seconds` of audio on a track, one 100 ms batch at a time, with the clock following the audio
        /// and a tick every second, as in `run`.
        fn play(&mut self, mic: bool, from: f64, seconds: f64, loud: bool) -> f64 {
            let sink = self.host.sink(mic);
            let n = (seconds * 10.0).round() as usize;
            for i in 0..n {
                let start = from + i as f64 * 0.1;
                let samples: Vec<f32> = (0..1600)
                    .map(|k| if loud { 0.3 * ((k + i * 1600) as f32 * 0.2).sin() } else { 0.0005 * (k as f32 * 0.3).sin() })
                    .collect();
                assert!(sink.frames(start, samples));
                self.clock.set(start + 0.1);
                self.pump();
                if (0.95..60.0).contains(&(self.clock.now() - self.rec.last_tick)) {
                    self.rec.tick();
                }
            }
            from + n as f64 * 0.1
        }
        fn conversations(&self) -> Vec<AudioMetadata> {
            let store = AudioStore::open(self.dir.path()).unwrap();
            let mut all = store.conversations().unwrap().conversations;
            all.sort_by(|a, b| a.t_start.cmp(&b.t_start).then(a.id.cmp(&b.id)));
            all
        }
        fn start(&mut self) -> f64 {
            let t = self.clock.now();
            self.rec.tick();
            t
        }
    }

    #[test]
    fn nothing_is_created_while_recording_is_off_or_paused() {
        let mut r = rig();
        r.shared.enabled.store(false, Ordering::SeqCst);
        r.rec.tick();
        assert_eq!(r.rec.snapshot().state, "off");
        assert!(!r.dir.path().join("audio").exists() && !r.dir.path().join(crate::audio::store::KEY_FILE).exists());
        assert!(r.host.started().is_empty());
        r.shared.enabled.store(true, Ordering::SeqCst);
        r.paused.store(true, Ordering::SeqCst);
        r.rec.tick();
        assert_eq!(r.rec.snapshot().state, "paused");
        assert!(r.host.started().is_empty() && !r.dir.path().join("audio").exists());
    }

    #[test]
    fn a_phrase_becomes_an_encrypted_segment_and_the_conversation_closes_after_a_minute() {
        let mut r = rig();
        let t0 = r.start();
        assert_eq!(r.rec.snapshot().state, "recording");
        assert_eq!(r.host.started(), vec![Source::Loopback, Source::Microphone("m1".into())]);

        let mut t = r.play(false, t0, 2.0, false);
        t = r.play(false, t, 3.0, true);
        t = r.play(false, t, 2.0, false);
        let speech_start = t0 + 2.0;

        let open = r.rec.current().expect("conversation is open").clone();
        assert_eq!(open.status, AudioStatus::Open);
        assert!(open.t_end.is_none());
        assert_eq!(open.segments.len(), 1);
        assert_eq!(open.segments[0].file, "sys-0001.enc");

        r.tick_at(t + 30.0);
        assert_eq!(r.conversations()[0].status, AudioStatus::Open, "30 s of quiet is not enough");
        r.tick_at(t + 62.0);
        let all = r.conversations();
        assert_eq!(all.len(), 1);
        let meta = &all[0];
        assert_eq!(meta.status, AudioStatus::Closed);
        let seg_end = logic::parse_time(&meta.segments[0].t_end).unwrap();
        assert_eq!(meta.t_end.as_deref(), Some(iso(seg_end).as_str()), "t_end is the whole second of the last segment end");
        assert!((logic::parse_time(&meta.segments[0].t_start).unwrap() - speech_start).abs() <= 1.0);
        assert!(seg_end >= speech_start + 3.0);
        assert!(meta.meeting_apps.is_empty());

        // The file decodes to exactly the length of the speech the VAD cut (3 s of voice + its 0.5 s hang).
        let store = AudioStore::open(r.dir.path()).unwrap();
        let samples = store.read_segment(meta, "sys-0001.enc").unwrap();
        let seconds = samples.len() as f64 / 16_000.0;
        assert!((3.4..=3.6).contains(&seconds), "{seconds}");
        let path = store.directory(meta).unwrap().join("sys-0001.enc");
        assert_eq!(decode_segment(&path, store.key()).unwrap().len(), samples.len());
        assert!(r.rec.snapshot().today >= 1 || r.rec.snapshot().pending >= 1);
    }

    #[test]
    fn speech_with_no_trailing_frames_is_ended_by_the_idle_flush() {
        // A loopback stream goes silent without sending anything: the segment must still be completed.
        let mut r = rig();
        let t0 = r.start();
        let t = r.play(false, t0, 2.0, true);
        assert!(r.rec.current().is_none(), "VAD has not seen the end of the speech yet");
        r.tick_at(t + 3.0);
        assert_eq!(r.rec.current().map(|m| m.segments.len()), Some(1));
        r.tick_at(t + 3.0 + 62.0);
        assert_eq!(r.conversations()[0].status, AudioStatus::Closed);
    }

    #[test]
    fn a_pause_of_more_than_a_minute_starts_a_new_conversation() {
        let mut r = rig();
        let t0 = r.start();
        let mut t = r.play(false, t0, 2.0, true);
        t = r.play(false, t, 1.0, false);
        // 30 s later: same conversation
        t += 30.0;
        t = r.play(false, t, 2.0, true);
        t = r.play(false, t, 1.0, false);
        r.tick_at(t + 5.0);
        assert_eq!(r.conversations().len(), 1);
        assert_eq!(r.conversations()[0].segments.len(), 2);
        // 90 s later: a new one
        t += 90.0;
        t = r.play(false, t, 2.0, true);
        r.play(false, t, 1.0, false);
        let all = r.conversations();
        assert_eq!(all.len(), 2, "{all:?}");
        assert_eq!(all[0].status, AudioStatus::Closed);
        assert_eq!(all[1].status, AudioStatus::Open);
        assert_ne!(all[0].id, all[1].id);
    }

    #[test]
    fn both_tracks_share_one_conversation_with_per_track_file_numbers() {
        let mut r = rig();
        let t0 = r.start() + 0.125;
        let t = r.play(false, t0, 2.0, true);
        r.play(true, t0 + 0.5, 2.0, true);
        r.play(false, t, 1.0, false);
        r.play(true, t0 + 2.5, 1.0, false);
        let open = r.rec.current().unwrap().clone();
        let files: Vec<&str> = open.segments.iter().map(|s| s.file.as_str()).collect();
        assert!(files.contains(&"sys-0001.enc") && files.contains(&"mic-0001.enc"), "{files:?}");
        assert_eq!(r.conversations().len(), 1);
        let sys = open.segments.iter().find(|s| s.track == Track::Sys).unwrap();
        let mic = open.segments.iter().find(|s| s.track == Track::Mic).unwrap();
        assert_eq!(mic.sample_start_us.unwrap() - sys.sample_start_us.unwrap(), 500_000);
        assert!(sys.t_start.contains(".125") && mic.t_start.contains(".625"));
        assert!(!open.t_start.contains('.'));
    }

    #[test]
    fn pausing_closes_the_conversation_and_no_new_segment_appears_afterwards() {
        let mut r = rig();
        let t0 = r.start();
        let t = r.play(false, t0, 2.0, true); // speech in progress, not yet ended
        r.paused.store(true, Ordering::SeqCst);
        r.tick_at(t + 0.2);
        assert_eq!(r.rec.snapshot().state, "paused");
        let all = r.conversations();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].status, AudioStatus::Closed, "the speech in progress is saved and the conversation closed");
        assert_eq!(all[0].segments.len(), 1);
        assert_eq!(r.host.stopped.load(Ordering::SeqCst), 2, "both tracks were stopped");
        // late frames from the old capture are ignored
        let sink = r.host.sink(false);
        sink.frames(t + 1.0, vec![0.3; 1600]);
        r.pump();
        r.tick_at(t + 10.0);
        assert_eq!(r.conversations().len(), 1);
        assert_eq!(r.conversations()[0].segments.len(), 1);
        // resume starts fresh captures
        r.paused.store(false, Ordering::SeqCst);
        r.tick_at(t + 12.0);
        assert_eq!(r.rec.snapshot().state, "recording");
        assert_eq!(r.host.started().len(), 4);
    }

    #[test]
    fn switching_flushes_both_tracks_to_the_outgoing_store_and_starts_fresh() {
        use crate::device::binding::{write_hub_binding, HubBinding};
        let mut r = rig();
        let t = r.start();
        r.play(false, t, 2.0, true);
        let end = r.play(true, t, 2.0, true);
        let old_mic = r.host.sink(true);
        let local = AudioStore::open(r.dir.path()).unwrap();

        let (send, mut settled) = tokio::sync::oneshot::channel();
        r.shared.switching.store(true, Ordering::SeqCst);
        *r.shared.settle.lock().unwrap() = Some(send);
        r.rec.handle(Msg::Wake);
        assert!(settled.try_recv().unwrap());
        assert_eq!(r.host.stopped.load(Ordering::SeqCst), 2);
        let closed = local.conversations().unwrap().conversations;
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].status, AudioStatus::Closed);
        assert_eq!(closed[0].t_end.as_deref(), Some(iso(end).as_str()));
        assert_eq!(closed[0].segments.len(), 2);

        let key = crate::device::envelope::DeviceKeyPair::generate();
        let remote = |generation| HubBinding::remote_committed(generation, key.hub_id(), key.public_key_base64url());
        write_hub_binding(r.dir.path(), &remote(1)).unwrap();
        r.shared.switching.store(false, Ordering::SeqCst);
        r.tick_at(end + 1.0);
        old_mic.frames(end + 1.0, vec![0.3; 1600]);
        r.pump();
        assert!(r.conversations().is_empty());
        r.play(true, end + 1.0, 2.0, true);
        assert!(r.rec.settle_route());
        let recorded = r.conversations();
        assert_eq!(recorded.len(), 1);
        assert_ne!(recorded[0].id, closed[0].id);

        write_hub_binding(r.dir.path(), &remote(2)).unwrap();
        assert!(r.conversations().is_empty());
        write_hub_binding(r.dir.path(), &HubBinding::local(3)).unwrap();
        assert_eq!(r.conversations()[0].id, closed[0].id);
    }

    #[test]
    fn shutdown_closes_the_conversation_in_progress() {
        let mut r = rig();
        let t0 = r.start();
        let t = r.play(false, t0, 2.0, true);
        r.play(false, t, 0.8, false);
        assert!(r.rec.current().is_some());
        r.rec.shutdown();
        let all = r.conversations();
        assert_eq!(all[0].status, AudioStatus::Closed);
        assert!(all[0].t_end.is_some());
    }

    #[test]
    fn recording_waits_for_the_models_then_starts_by_itself() {
        let mut r = rig();
        r.models.0.store(false, Ordering::SeqCst);
        r.rec.tick();
        let snap = r.rec.snapshot();
        assert_eq!((snap.state.as_str(), snap.failure.as_deref()), ("preparing", Some("model_downloading")));
        assert!(r.host.started().is_empty());
        assert!(!snap.models_ready);
        r.models.0.store(true, Ordering::SeqCst);
        r.tick_at(r.clock.now() + 1.0);
        assert_eq!(r.rec.snapshot().state, "recording");
        assert!(r.rec.snapshot().failure.is_none());
    }

    #[test]
    fn a_failing_loopback_does_not_stop_the_microphone() {
        let mut r = rig();
        r.host.fail_loopback.store(true, Ordering::SeqCst);
        let t0 = r.start();
        let snap = r.rec.snapshot();
        assert_eq!(snap.state, "recording");
        assert_eq!(snap.sys_failure.as_deref(), Some("start_failed"));
        assert_eq!(snap.mic_device.as_deref(), Some("Array Microphone"));
        // once an output device exists, the retry picks it up
        r.host.fail_loopback.store(false, Ordering::SeqCst);
        r.tick_at(t0 + 70.0);
        assert!(r.host.started().contains(&Source::Loopback));
        assert!(r.rec.snapshot().sys_failure.is_none());
    }

    #[test]
    fn nothing_can_be_started_without_any_device() {
        let mut r = rig();
        r.host.fail_loopback.store(true, Ordering::SeqCst);
        *r.host.devices.lock().unwrap() = (Vec::new(), None);
        r.rec.tick();
        let snap = r.rec.snapshot();
        assert_eq!(snap.state, "failed");
        assert_eq!(snap.mic_failure.as_deref(), Some("no_device"));
    }

    fn session(app: &str, pid: u32, input: bool, output: bool) -> MeetingProcess {
        let id = ProcessId { pid, created: u64::from(pid) };
        MeetingProcess { id, root: id, app: app.into(), input, output }
    }

    fn session_rig() -> Rig {
        let r = rig();
        *r.host.sessions.lock().unwrap() = Some(Vec::new());
        r.probe.watching.store(true, Ordering::SeqCst);
        r
    }

    fn activity(r: &mut Rig, at: f64, processes: Vec<MeetingProcess>) {
        *r.probe.apps.lock().unwrap() = processes.iter().filter(|p| p.input).map(|p| p.app.clone()).collect();
        *r.host.sessions.lock().unwrap() = Some(processes);
        r.clock.set(at);
        r.rec.handle(Msg::MicrophoneActivityChanged);
    }

    fn tone(seconds: f64, amplitude: f32) -> Vec<f32> {
        (0..(seconds * 16_000.0).round() as usize).map(|i| amplitude * (i as f32 * 0.25).sin()).collect()
    }

    #[test]
    fn a_messenger_voice_message_keeps_system_sound_out_of_the_meeting_track() {
        let mut r = session_rig();
        let t0 = r.start();
        activity(&mut r, t0, vec![session("wechat.exe", 9, true, false), session("player.exe", 12, false, true)]);
        let end = r.play(false, t0, 2.0, true);
        r.play(true, end, 2.0, true);
        r.rec.shutdown();
        let all = r.conversations();
        assert_eq!(all.len(), 1);
        assert!(!all[0].has_meeting_context());
        assert_eq!(all[0].segments.iter().filter(|s| s.track == Track::Mic).count(), 1);
        assert!(all[0].meeting_intervals(t0, end).is_empty());
        assert_eq!(r.host.process_starts.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn idle_recording_and_daily_speech_do_not_enumerate_audio_sessions() {
        let mut r = session_rig();
        let t0 = r.start();
        r.tick_at(t0 + 30.0);
        let end = r.play(true, t0 + 30.0, 2.0, true);
        r.play(true, end, 2.0, false);
        r.rec.handle(Msg::MicrophoneActivityChanged); // our own input or an unrelated registry update
        r.tick_at(end + 30.0);
        assert_eq!(r.host.session_reads.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_dedicated_call_keeps_first_words_and_the_same_capture_through_mute() {
        let mut r = session_rig();
        let t0 = r.start();
        let mic = session("zoom.exe", 9, true, false);
        activity(&mut r, t0, vec![mic.clone()]);
        let system = r.host.sink(false);
        assert_eq!(r.host.started().last(), Some(&Source::ProcessLoopback(mic.root)));
        // The helper begins playback before the next session read. The process tree is already being captured.
        assert!(system.frames(t0 + 0.1, tone(1.0, 0.3)));
        let playback = MeetingProcess { id: ProcessId { pid: 10, created: 10 }, input: false, output: true, ..mic.clone() };
        *r.host.sessions.lock().unwrap() = Some(vec![mic, playback.clone()]);
        r.tick_at(t0 + 1.2);
        activity(&mut r, t0 + 1.3, vec![playback.clone()]);
        r.tick_at(t0 + 4.0);
        assert!(system.frames(t0 + 4.0, tone(1.0, 0.4)));
        r.tick_at(t0 + 5.5);
        assert_eq!(r.host.process_starts.load(Ordering::SeqCst), 1);
        r.rec.shutdown();
        let all = r.conversations();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].meeting_apps, ["zoom.exe"]);
        let tracks = &all[0].segments;
        assert_eq!(tracks.len(), 2, "{tracks:?}");
        assert!(tracks.iter().all(|s| s.track == Track::Sys && all[0].segment_in_meeting(s)));
        assert!((tracks[0].sample_start().unwrap() - (t0 + 0.1)).abs() < 0.1);
    }

    #[test]
    fn meeting_capture_does_not_promote_global_playback_or_bridge_two_daily_conversations() {
        use super::super::vad::SpeechSegment;
        let mut r = session_rig();
        let t0 = r.start();
        let global = r.host.sink(false);
        let app = session("zoom.exe", 9, true, true);
        let crossing = SpeechSegment {
            start: t0,
            end: t0 + 8.0,
            samples: [tone(2.125, 0.1), tone(4.0, 0.3), tone(1.875, 0.6)].concat(),
        };
        // The final global packet is already queued when the capture changes.
        assert!(global.frames(t0 + 3.0, tone(1.0, 0.08)));
        activity(&mut r, t0 + 4.125, vec![app.clone(), session("player.exe", 12, false, true)]);
        let isolated = r.host.sink(false);
        assert_eq!(r.host.started().last(), Some(&Source::ProcessLoopback(app.root)));
        // A late packet from the old capture cannot be reclassified as the meeting.
        assert!(global.frames(t0 + 4.5, tone(1.0, 0.08)));
        assert!(isolated.frames(t0 + 3.0, tone(2.0, 0.4)));
        // The first observation supplies a 2.125 s edge. An empty next observation ends the call.
        activity(&mut r, t0 + 7.0, Vec::new());
        r.rec.save(Track::Mic, &crossing).unwrap();
        r.rec.shutdown();
        let all = r.conversations();
        assert_eq!(all.iter().map(|m| m.meeting_apps.len()).collect::<Vec<_>>(), [0, 1, 0], "{all:?}");
        let call = &all[1];
        assert_eq!(call.segments.iter().filter(|s| s.track == Track::Sys).count(), 1);
        let sys = call.segments.iter().find(|s| s.track == Track::Sys).unwrap();
        let store = AudioStore::open(r.dir.path()).unwrap();
        let signal = store.read_segment(call, &sys.file).unwrap();
        assert!((dbfs(&signal) - dbfs(&tone(2.0, 0.4))).abs() < 1.5);
        assert!(call.segments.iter().all(|s| call.segment_in_meeting(s)));
        assert_eq!(all.iter().filter(|m| !m.has_meeting_context()).flat_map(|m| &m.segments).filter(|s| s.track == Track::Sys).count(), 1);
    }

    #[test]
    fn a_call_spread_over_several_process_trees_still_records_the_other_side() {
        let mut r = session_rig();
        let t0 = r.start();
        activity(&mut r, t0 + 3.0, vec![session("zoom.exe", 9, true, true), session("zoom.exe", 20, false, true)]);
        assert_eq!(r.host.started().last(), Some(&Source::Loopback));
        r.play(false, t0 + 3.0, 2.0, true);
        r.rec.shutdown();
        assert_eq!(r.host.process_starts.load(Ordering::SeqCst), 0);
        let all = r.conversations();
        assert_eq!(all.len(), 1);
        assert!(all[0].has_timed_meeting());
        assert!(all[0].segments.iter().any(|s| s.track == Track::Sys && all[0].segment_in_meeting(s)));
    }

    #[test]
    fn failed_process_activation_does_not_follow_a_new_call_or_a_reused_pid() {
        let mut r = session_rig();
        let t0 = r.start();
        let call = session("zoom.exe", 9, true, true);
        r.host.fail_process.store(true, Ordering::SeqCst);
        activity(&mut r, t0 + 1.0, vec![call.clone()]);
        assert_eq!(r.host.started().last(), Some(&Source::Loopback));
        r.host.fail_process.store(false, Ordering::SeqCst);
        activity(&mut r, t0 + 2.0, vec![MeetingProcess { input: false, ..call.clone() }]);
        activity(&mut r, t0 + 3.0, vec![call.clone()]);
        assert_eq!(r.host.process_starts.load(Ordering::SeqCst), 1);
        activity(&mut r, t0 + 4.0, vec![]);
        activity(&mut r, t0 + 70.0, vec![call.clone()]);
        assert_eq!(r.host.started().last(), Some(&Source::ProcessLoopback(call.root)));
        r.host.fail_process.store(true, Ordering::SeqCst);
        let second = session("wemeetapp.exe", 20, true, true);
        activity(&mut r, t0 + 71.0, vec![second.clone()]);
        assert_eq!(r.host.started().last(), Some(&Source::Loopback));
        r.host.fail_process.store(false, Ordering::SeqCst);
        let reused = ProcessId { created: 21, ..second.root };
        activity(&mut r, t0 + 72.0, vec![MeetingProcess { root: reused, id: reused, ..second }]);
        assert_eq!(r.host.started().last(), Some(&Source::ProcessLoopback(reused)));
        assert_eq!(r.host.process_starts.load(Ordering::SeqCst), 4);
        r.rec.shutdown();
    }

    #[test]
    fn failed_process_activation_falls_back_once_even_after_an_output_change() {
        let mut r = session_rig();
        let t0 = r.start();
        r.host.fail_process.store(true, Ordering::SeqCst);
        activity(&mut r, t0 + 3.0, vec![session("zoom.exe", 9, true, true)]);
        assert_eq!(r.host.started().last(), Some(&Source::Loopback));
        let end = r.play(false, t0 + 3.0, 2.0, true);
        r.play(false, end, 1.0, false);
        *r.host.output.lock().unwrap() = Some("out2".into());
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(end + 2.0);
        r.rec.shutdown();
        assert_eq!(r.host.process_starts.load(Ordering::SeqCst), 1);
        let all = r.conversations();
        assert_eq!(all.len(), 1);
        assert!(all[0].has_timed_meeting());
        assert!(all[0].segments.iter().any(|s| s.track == Track::Sys));
    }

    #[test]
    fn meeting_apps_using_the_microphone_are_written_to_the_conversation() {
        let mut r = rig();
        let t0 = r.start();
        *r.probe.apps.lock().unwrap() = vec!["zoom.exe".into(), "chrome.exe".into()];
        let t = r.play(true, t0, 2.0, true);
        r.play(true, t, 1.0, false);
        let open = r.rec.current().unwrap();
        assert_eq!(open.meeting_apps, vec!["zoom.exe".to_string()]);
    }

    #[test]
    fn a_meeting_that_started_before_the_first_word_is_still_noticed() {
        let mut r = rig();
        let t0 = r.start();
        // nobody speaks yet; the probe is idle. The meeting app starts using the microphone.
        *r.probe.apps.lock().unwrap() = vec!["wechat.exe".into()];
        let t = r.play(true, t0, 1.0, false);
        let t = r.play(true, t, 2.0, true);
        r.play(true, t, 1.0, false);
        assert_eq!(r.rec.current().unwrap().meeting_apps, vec!["wechat.exe".to_string()]);
    }

    #[test]
    fn talk_before_during_and_after_a_call_is_three_recordings_without_losing_a_sample() {
        let mut r = rig();
        let t0 = r.start();
        // One sentence runs into the call: the part before it belongs to the daily recording.
        let t = r.play(true, t0, 6.0, true);
        *r.probe.apps.lock().unwrap() = vec!["zoom.exe".into()];
        r.tick_at(t);
        let t = r.play(true, t, 3.0, true);
        let t = r.play(true, t, 1.0, false);
        let t = r.play(false, t, 2.0, true);
        let t = r.play(false, t, 1.0, false);
        r.probe.apps.lock().unwrap().clear();
        r.tick_at(t);
        let t = r.play(true, t + 5.0, 2.0, true);
        r.play(true, t, 1.0, false);
        r.paused.store(true, Ordering::SeqCst);
        r.rec.tick();

        let all = r.conversations();
        assert_eq!(all.iter().map(|m| m.meeting_apps.len()).collect::<Vec<_>>(), [0, 1, 0], "{all:?}");
        assert!(all.iter().all(|m| m.status == AudioStatus::Closed && m.meeting_periods.is_some()));
        let tracks = all[1].segments.iter().map(|s| s.track).collect::<Vec<_>>();
        assert_eq!(tracks, [Track::Mic, Track::Sys]);
        // The call starts two seconds before it was first seen, at the same sample where the daily part ends.
        let (daily, call) = (&all[0].segments[0], &all[1].segments[0]);
        let cut = (t0 + 4.0) * 1_000_000.0;
        assert!((call.sample_start_us.unwrap() as f64 - cut).abs() <= 100_000.0, "{daily:?} {call:?}");
        let store = AudioStore::open(r.dir.path()).unwrap();
        let frames = store.read_segment(&all[0], &daily.file).unwrap().len() as i64;
        assert!((daily.sample_start_us.unwrap() + frames * 125 / 2 - call.sample_start_us.unwrap()).abs() <= 1);
    }

    #[test]
    fn a_privacy_block_is_an_interruption_and_ten_quiet_minutes_are_only_a_hint() {
        let mut r = rig();
        let t0 = r.start();
        assert!(r.rec.snapshot().mic_issue.is_none());
        r.probe.blocked.store(true, Ordering::SeqCst);
        r.tick_at(t0 + 31.0);
        assert_eq!(r.rec.snapshot().mic_issue.as_deref(), Some("blocked"));
        r.probe.blocked.store(false, Ordering::SeqCst);
        r.tick_at(t0 + 62.0);
        assert!(r.rec.snapshot().mic_issue.is_none());

        // microphone frames below -70 dBFS for 10 minutes
        let sink = r.host.sink(true);
        let mut t = t0 + 62.0;
        while t < t0 + 62.0 + 601.0 {
            sink.frames(t, vec![0.00001; 1600]);
            t += 0.1;
            r.clock.set(t);
            if (t * 10.0) as i64 % 100 == 0 {
                r.pump();
            }
        }
        r.pump();
        r.rec.tick();
        assert_eq!(r.rec.snapshot().mic_issue.as_deref(), Some("quiet"));
        assert_eq!(r.rec.snapshot().mic_report.phase, "receiving");
        // a normal-level sound clears it
        sink.frames(t, vec![0.05; 1600]);
        r.pump();
        r.rec.tick();
        assert!(r.rec.snapshot().mic_issue.is_none());
    }

    fn opened(r: &Rig, mic: bool) -> usize {
        r.host.started().iter().filter(|source| matches!(source, Source::Microphone(_)) == mic).count()
    }

    #[test]
    fn a_microphone_that_stops_sending_is_opened_again_within_seconds() {
        let mut r = rig();
        let t0 = r.start();
        let last = r.play(true, t0, 2.0, false);
        r.tick_at(last + 4.0);
        assert_eq!((opened(&r, true), r.rec.snapshot().mic_failure), (1, None));
        r.tick_at(last + 5.0);
        let snap = r.rec.snapshot();
        assert_eq!((snap.mic_failure.as_deref(), snap.mic_report.interrupted_at), (Some("stalled"), Some(iso(last))));
        assert_eq!(snap.state, "recording", "system sound goes on");
        r.tick_at(last + 6.0);
        assert_eq!(opened(&r, true), 2);
        assert_eq!(r.rec.snapshot().mic_report.phase, "interrupted", "open, but nothing arrived yet");
        // Still nothing: the next attempts come after 2, 4, 8 … seconds.
        r.tick_at(last + 11.0);
        r.tick_at(last + 12.0);
        assert_eq!(opened(&r, true), 2);
        r.tick_at(last + 13.0);
        assert_eq!(opened(&r, true), 3);
        r.play(true, last + 13.0, 0.5, false);
        let report = r.rec.snapshot().mic_report;
        assert_eq!((report.phase, report.interrupted_at), ("receiving", Some(iso(last))));
        assert!(report.recovered_at.is_some());
        // Samples that wait in the queue say that the recorder was busy, not that the microphone broke.
        r.clock.set(last + 30.0);
        r.host.sink(true).frames(last + 14.0, vec![0.0005; 1600]);
        r.rec.tick();
        assert_eq!(opened(&r, true), 3);
    }

    #[test]
    fn missing_system_sound_matters_only_while_something_plays() {
        let mut r = rig();
        let t0 = r.start();
        for second in 1..=60 {
            r.host.sink(true).frames(t0 + f64::from(second) - 0.1, vec![0.0005; 1600]);
            r.tick_at(t0 + f64::from(second));
        }
        assert_eq!((opened(&r, false), r.rec.snapshot().sys_report.phase), (1, "idle"));
        r.host.sounding.store(true, Ordering::SeqCst);
        let mut noticed = None;
        for second in 61..=75 {
            r.host.sink(true).frames(t0 + f64::from(second) - 0.1, vec![0.0005; 1600]);
            r.tick_at(t0 + f64::from(second));
            if r.rec.snapshot().sys_failure.as_deref() == Some("stalled") {
                noticed.get_or_insert(second);
            }
        }
        assert!(noticed.is_some_and(|second| second <= 70), "{noticed:?}");
        assert!(opened(&r, false) > 1);
        assert_eq!(r.rec.snapshot().sys_report.phase, "interrupted");
        // The player stopped. With the loopback open again, nothing can be missing any more.
        r.host.sounding.store(false, Ordering::SeqCst);
        for second in 76..=100 {
            r.host.sink(true).frames(t0 + f64::from(second) - 0.1, vec![0.0005; 1600]);
            r.tick_at(t0 + f64::from(second));
        }
        let report = r.rec.snapshot().sys_report;
        assert!(report.phase == "idle" && report.recovered_at.is_some(), "{report:?}");
        assert_eq!(opened(&r, true), 1);
    }

    #[test]
    fn pure_zeros_reopen_the_microphone_once_per_run_and_warn_after_fifteen_seconds_as_on_the_mac() {
        let mut r = rig();
        let mut t = r.start();
        let mut zeros = |r: &mut Rig, seconds: u32| {
            for _ in 0..seconds {
                r.host.sink(true).frames(t, vec![0.0; 1600]);
                t += 1.0;
                r.tick_at(t);
            }
            t
        };
        zeros(&mut r, 14);
        assert_eq!((opened(&r, true), r.rec.snapshot().mic_issue), (1, None), "a moment of zeros is no problem yet");
        zeros(&mut r, 2);
        let snap = r.rec.snapshot();
        assert_eq!(opened(&r, true), 2);
        assert_eq!((snap.mic_issue.as_deref(), snap.mic_report.reason.as_deref()), (Some("silent"), Some("silent")));
        let at = zeros(&mut r, 120);
        assert_eq!((opened(&r, true), r.rec.snapshot().mic_issue.as_deref()), (2, Some("silent")), "no retry loop while muted");
        r.play(true, at, 1.0, false);
        assert_eq!((r.rec.snapshot().mic_issue, r.rec.snapshot().mic_report.phase), (None, "receiving"));
        let mut t = at + 1.0;
        for _ in 0..16 {
            r.host.sink(true).frames(t, vec![0.0; 1600]);
            t += 1.0;
            r.tick_at(t);
        }
        assert_eq!((opened(&r, true), r.rec.snapshot().mic_issue.as_deref()), (3, Some("silent")), "a new run of zeros gets its own attempt");
    }

    #[test]
    fn sleep_saves_what_was_said_and_waking_up_opens_both_inputs_anew() {
        let mut r = rig();
        let t0 = r.start();
        let end = r.play(true, t0, 3.0, true);
        r.rec.handle(Msg::Sleep(true));
        assert!(!r.rec.is_active());
        let all = r.conversations();
        assert_eq!((all.len(), all[0].status), (1, AudioStatus::Closed));
        r.clock.set(end + 8.0 * 3600.0);
        r.rec.handle(Msg::Sleep(false));
        assert_eq!((opened(&r, true), opened(&r, false)), (2, 2));
        assert_eq!(r.rec.snapshot().mic_report.interrupted_at, None);

        // Without the notice before sleeping, both inputs may be dead afterwards.
        r.play(true, r.clock.now(), 1.0, true);
        r.clock.set(end + 10.0 * 3600.0);
        r.rec.handle(Msg::Sleep(false));
        assert_eq!((opened(&r, true), r.conversations().len()), (3, 2));
        // Without the one afterwards, recording goes on by itself after a few seconds awake.
        r.rec.handle(Msg::Sleep(true));
        let awake = end + 20.0 * 3600.0;
        for second in 0..5 {
            r.tick_at(awake + f64::from(second));
        }
        assert!(!r.rec.is_active());
        for second in 5..12 {
            r.tick_at(awake + f64::from(second));
        }
        assert!(r.rec.is_active());
    }

    #[test]
    fn desktop_default_avoids_bluetooth_and_follows_device_changes() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() =
            (vec![mic("bt", "Headset (Hands-Free)", true, false), mic("m1", "Wired Microphone", false, false)], Some("bt".into()));
        let t0 = r.start();
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("Wired Microphone"), "default is Bluetooth: use the other microphone");

        // the Bluetooth headset is unplugged and a USB microphone becomes the default
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Wired Microphone", false, false), mic("usb", "USB Mic", false, false)], Some("usb".into()));
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 0.2); // bursts are debounced
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("Wired Microphone"));
        r.tick_at(t0 + 1.5);
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("USB Mic"));
        assert_eq!(r.host.stopped.load(Ordering::SeqCst), 1, "only the microphone track was rebuilt");
    }

    #[test]
    fn builtin_microphone_keeps_recording_when_the_system_default_changes() {
        let mut r = rig();
        let t0 = r.start();
        *r.host.devices.lock().unwrap() = (
            vec![mic("m1", "Array Microphone", false, true), mic("usb", "USB Mic", false, false)],
            Some("usb".into()),
        );
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 1.5);
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("Array Microphone"));
        assert_eq!(r.host.stopped.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_chosen_microphone_that_disappears_falls_back_and_comes_back() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false, true), mic("usb", "USB Mic", false, false)], Some("m1".into()));
        *r.shared.microphone.lock().unwrap() = "usb".into();
        let t0 = r.start();
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("USB Mic"));
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false, true)], Some("m1".into()));
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 2.0);
        let snap = r.rec.snapshot();
        assert_eq!(snap.mic_device.as_deref(), Some("Array"));
        assert_eq!(snap.mic_notice.as_deref(), Some("disconnected_using_builtin"));
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false, true), mic("usb", "USB Mic", false, false)], Some("m1".into()));
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 4.0);
        r.tick_at(t0 + 6.0);
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("USB Mic"));
        assert!(r.rec.snapshot().mic_notice.is_none());
    }

    #[test]
    fn changing_the_microphone_setting_rebuilds_only_that_track() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false, true), mic("usb", "USB Mic", false, false)], Some("m1".into()));
        let t0 = r.start();
        *r.shared.microphone.lock().unwrap() = "usb".into();
        r.tick_at(t0 + 1.0);
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("USB Mic"));
        assert_eq!(r.host.stopped.load(Ordering::SeqCst), 1);
        assert_eq!(r.host.started().iter().filter(|s| **s == Source::Loopback).count(), 1);
    }

    #[test]
    fn a_new_default_output_device_moves_the_loopback_capture() {
        let mut r = rig();
        let t0 = r.start();
        *r.host.output.lock().unwrap() = Some("out2".into());
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 0.1);
        r.tick_at(t0 + 1.5);
        assert_eq!(r.host.started().iter().filter(|s| **s == Source::Loopback).count(), 2);
        assert_eq!(r.host.stopped.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn frames_of_a_replaced_capture_are_dropped() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false, true), mic("usb", "USB Mic", false, false)], Some("m1".into()));
        let t0 = r.start();
        let old = r.host.sink(true);
        *r.shared.microphone.lock().unwrap() = "usb".into();
        r.tick_at(t0 + 1.0);
        old.frames(t0 + 1.0, vec![0.3; 1600]);
        r.pump();
        assert!(r.rec.current().is_none());
        assert!(r.rec.snapshot().mic_failure.is_none());
    }

    #[test]
    fn a_recorder_that_cannot_keep_up_stops_the_track_instead_of_growing_without_bound() {
        let mut r = rig();
        let t0 = r.start();
        let sink = r.host.sink(true);
        let mut accepted = 0;
        for i in 0..(crate::audio::host::MAX_QUEUED_FRAMES + 5) {
            if sink.frames(t0 + i as f64 * 0.1, vec![0.0; 160]) {
                accepted += 1;
            }
        }
        assert_eq!(accepted, crate::audio::host::MAX_QUEUED_FRAMES);
        r.pump();
        assert_eq!(r.rec.snapshot().mic_failure.as_deref(), Some("behind"));
        assert!(r.rec.snapshot().mic_device.is_none(), "the track was stopped");
    }

    #[test]
    fn a_broken_stream_is_retried_after_a_short_pause() {
        let mut r = rig();
        let t0 = r.start();
        r.host.sink(false).failed(CaptureFailure::Stream);
        r.pump();
        assert_eq!(r.rec.snapshot().sys_failure.as_deref(), Some("stream"));
        assert_eq!(r.rec.snapshot().state, "recording", "the microphone keeps running");
        r.tick_at(t0 + 0.5);
        assert_eq!(r.host.started().iter().filter(|s| **s == Source::Loopback).count(), 1);
        r.tick_at(t0 + 1.0);
        assert_eq!(r.host.started().iter().filter(|s| **s == Source::Loopback).count(), 2);
        assert!(r.rec.snapshot().sys_failure.is_none());
    }

    #[test]
    fn microphone_interruption_ends_on_the_first_returned_buffer() {
        let mut r = rig();
        let at = r.start();
        r.play(true, at, 0.6, true);
        assert_eq!(r.rec.snapshot().mic_report.phase, "receiving");
        assert!(r.rec.shared.live_level() > 0.0);
        r.host.sink(true).failed(CaptureFailure::Stream);
        r.pump();
        let interrupted = r.rec.snapshot().mic_report;
        assert_eq!(interrupted.phase, "interrupted");
        assert_eq!(interrupted.reason.as_deref(), Some("stream"));
        assert_eq!(r.rec.shared.live_level(), 0.0);
        r.tick_at(at + 2.0);
        assert_eq!(r.rec.snapshot().mic_report, interrupted);
        r.play(true, at + 2.0, 0.6, false);
        r.tick_at(at + 3.0);
        let recovered = r.rec.snapshot().mic_report;
        assert_eq!(recovered.phase, "receiving");
        assert_eq!(recovered.interrupted_at, interrupted.interrupted_at);
        assert!(recovered.recovered_at > interrupted.interrupted_at);
        assert_eq!(r.rec.shared.live_level(), 0.0);
        *r.rec.shared.live_level.lock().unwrap() = Some((std::time::Instant::now() - std::time::Duration::from_millis(500), 0.7));
        assert_eq!(r.rec.shared.live_level(), 0.0);
    }

    #[test]
    fn a_crash_while_one_input_opens_is_retried_once_and_never_stops_the_other() {
        let mut r = rig();
        let marker = r.dir.path().join("audio-recording-starting");
        let restarted = |r: &mut Rig| {
            let (tx, rx) = channel();
            let cfg = Config {
                data_dir: r.dir.path().into(),
                host: Arc::clone(&r.host) as Arc<dyn CaptureHost>,
                vad: Arc::new(|| Ok(Box::new(FakeVad::new()) as Box<dyn VoiceDetector>)),
                models: Arc::clone(&r.models) as Arc<dyn Models>,
                probe: Arc::clone(&r.probe) as Arc<dyn SystemProbe>,
                clock: r.clock.clock(),
                on_change: Arc::new(|| {}),
                on_closed: Arc::new(|| {}),
            };
            r.rec = Recorder::new(cfg, Arc::clone(&r.shared), tx, rx, Arc::new(AtomicUsize::new(0)));
        };
        // What the marker says while the microphone opens decides what the next start may do.
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (notes, path) = (Arc::clone(&seen), marker.clone());
        *r.host.on_stop.lock().unwrap() = Some(Box::new(move |source, _| {
            if matches!(source, Source::Microphone(_)) {
                notes.lock().unwrap().push(std::fs::read_to_string(&path).unwrap());
            }
            None
        }));
        restarted(&mut r);
        r.rec.tick();
        std::fs::write(&marker, "starting\n").unwrap();
        restarted(&mut r);
        r.rec.tick();
        assert_eq!(*seen.lock().unwrap(), ["starting\n", "retrying\n"]);
        assert_eq!((opened(&r, true), opened(&r, false), marker.exists()), (2, 2, false));

        // It crashed again.
        std::fs::write(&marker, "retrying\n").unwrap();
        restarted(&mut r);
        let t0 = r.start();
        for second in 1..=200 {
            r.tick_at(t0 + f64::from(second));
        }
        let snap = r.rec.snapshot();
        assert_eq!((snap.state.as_str(), opened(&r, true)), ("recording", 2));
        assert_eq!((snap.mic_report.phase, snap.mic_report.reason.as_deref(), snap.sys_report.phase), ("interrupted", Some("start_blocked"), "idle"));
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(t0 + 201.0);
        assert_eq!((opened(&r, true), marker.exists()), (3, false));

        std::fs::write(&marker, "retrying\n").unwrap();
        std::fs::write(r.dir.path().join("audio-system-starting"), "retrying\n").unwrap();
        restarted(&mut r);
        r.rec.tick();
        let snap = r.rec.snapshot();
        assert_eq!((snap.state.as_str(), snap.failure.as_deref()), ("failed", Some("start_blocked")));
    }

    #[test]
    fn a_missing_sherpa_library_is_reported_and_retried_later() {
        let mut r = rig();
        let attempts = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&attempts);
        r.rec.cfg.vad = Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Err("library_missing")
        });
        let t0 = r.start();
        let snap = r.rec.snapshot();
        assert_eq!((snap.state.as_str(), snap.failure.as_deref()), ("failed", Some("library_missing")));
        assert!(r.host.started().is_empty());
        for second in 1..=600 {
            r.tick_at(t0 + f64::from(second));
        }
        let tried = attempts.load(Ordering::SeqCst) / 2;
        assert!((14..=17).contains(&tried), "after 1, 2, 4 … and then every 60 seconds, not {tried} times");
    }

    #[test]
    fn re_enabling_recording_retries_a_failed_vad_without_waiting_for_automatic_backoff() {
        let mut r = rig();
        r.rec.cfg.vad = Arc::new(|| Err("vad_failed"));
        let start = r.start();
        assert_eq!(r.rec.snapshot().state, "failed");
        r.rec.cfg.vad = Arc::new(|| Ok(Box::new(FakeVad::new()) as Box<dyn VoiceDetector>));
        r.tick_at(start + 0.4);
        assert!(r.host.started().is_empty());
        r.shared.enabled.store(false, Ordering::SeqCst);
        r.tick_at(start + 0.5);
        r.shared.enabled.store(true, Ordering::SeqCst);
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(start + 0.6);
        assert_eq!(r.host.started().len(), 2);
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(start + 2.0);
        assert_eq!(r.host.started().len(), 2, "active tracks must not be started again");
    }

    #[test]
    fn re_enabling_recording_retries_hosts_that_could_not_start() {
        let mut r = rig();
        r.host.fail_loopback.store(true, Ordering::SeqCst);
        r.host.fail_mic.store(true, Ordering::SeqCst);
        let start = r.start();
        assert_eq!(r.rec.snapshot().state, "failed");
        r.host.fail_loopback.store(false, Ordering::SeqCst);
        r.host.fail_mic.store(false, Ordering::SeqCst);
        r.tick_at(start + 0.4);
        assert_eq!(r.rec.snapshot().state, "failed");
        r.shared.enabled.store(false, Ordering::SeqCst);
        r.tick_at(start + 0.5);
        r.shared.enabled.store(true, Ordering::SeqCst);
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(start + 0.6);
        assert_eq!(r.rec.snapshot().state, "recording");
        assert_eq!(r.host.started().len(), 2);
    }

    #[test]
    fn re_enabling_recording_retries_the_model_download_before_its_automatic_deadline() {
        struct BrokenDownload(AtomicUsize);
        impl Models for BrokenDownload {
            fn ready(&self) -> bool { false }
            fn start(&self, done: Box<dyn FnOnce(bool) + Send>) {
                self.0.fetch_add(1, Ordering::SeqCst);
                done(false);
            }
            fn last_failure(&self) -> Option<String> { Some("synthetic_failure".into()) }
        }
        let mut r = rig();
        let download = Arc::new(BrokenDownload(AtomicUsize::new(0)));
        r.rec.cfg.models = download.clone();
        let start = r.start();
        assert_eq!(r.rec.snapshot().failure.as_deref(), Some("model_failed"));
        assert_eq!(download.0.load(Ordering::SeqCst), 1);
        r.tick_at(start + 1.0);
        assert_eq!(download.0.load(Ordering::SeqCst), 1);
        r.shared.enabled.store(false, Ordering::SeqCst);
        r.tick_at(start + 2.0);
        r.shared.enabled.store(true, Ordering::SeqCst);
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(start + 3.0);
        assert_eq!(download.0.load(Ordering::SeqCst), 2);
        r.tick_at(start + 4.0);
        assert_eq!(download.0.load(Ordering::SeqCst), 2);
        assert!(r.host.started().is_empty());
    }

    #[test]
    fn a_crash_leftover_conversation_is_closed_when_recording_starts() {
        let mut r = rig();
        {
            let store = AudioStore::open(r.dir.path()).unwrap();
            let mut meta = AudioMetadata::new(r.clock.now() - 500.0);
            meta.segments.push(AudioSegment::new("sys-0001.enc".into(), Track::Sys, r.clock.now() - 499.0, r.clock.now() - 490.0, -30.0));
            store.write_metadata(&meta).unwrap();
        }
        r.start();
        let all = r.conversations();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].status, AudioStatus::Closed);
    }

    #[test]
    fn status_changes_notify_the_ui_but_an_unchanged_status_does_not() {
        let mut r = rig();
        let t0 = r.start();
        let after_start = r.changes.load(Ordering::SeqCst);
        assert!(after_start >= 1);
        r.tick_at(t0 + 1.0);
        r.tick_at(t0 + 2.0);
        assert_eq!(r.changes.load(Ordering::SeqCst), after_start);
        r.paused.store(true, Ordering::SeqCst);
        r.tick_at(t0 + 3.0);
        assert!(r.changes.load(Ordering::SeqCst) > after_start);
    }

    fn loud_batch(seed: usize, len: usize) -> Vec<f32> {
        (0..len).map(|k| 0.3 * ((k + seed * len) as f32 * 0.2).sin()).collect()
    }

    #[test]
    fn tail_frames_queued_before_and_during_stop_are_saved_on_pause() {
        let mut r = rig();
        let t0 = r.clock.now();
        *r.host.on_stop.lock().unwrap() = Some(Box::new(move |source, sink| {
            if matches!(source, Source::Microphone(_)) {
                Some(Box::new(move || {
                    // Simulates wasapi.rs flushing its final batch inside Handle::stop().
                    for i in 0..10 {
                        let _ = sink.frames(t0 + 1.0 + i as f64 * 0.1, loud_batch(10 + i, 1600));
                    }
                }))
            } else {
                None
            }
        }));
        r.start();
        let sink = r.host.sink(true);
        // Queue 1.0 s of speech without pumping yet, then pause before the recorder reads it.
        for i in 0..10 {
            assert!(sink.frames(t0 + i as f64 * 0.1, loud_batch(i, 1600)));
        }
        r.paused.store(true, Ordering::SeqCst);
        r.clock.set(t0 + 2.0);
        r.rec.tick();

        let all = r.conversations();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].status, AudioStatus::Closed);
        let store = AudioStore::open(r.dir.path()).unwrap();
        let samples = store.read_segment(&all[0], "mic-0001.enc").unwrap();
        let seconds = samples.len() as f64 / 16_000.0;
        assert!(seconds >= 1.9, "expected ~2.0 s of tail speech (queued + stop flush), got {seconds:.2} s");
    }

    #[test]
    fn tail_frames_queued_before_and_during_stop_are_saved_on_shutdown() {
        let r = rig();
        let t0 = r.clock.now();
        *r.host.on_stop.lock().unwrap() = Some(Box::new(move |source, sink| {
            if matches!(source, Source::Microphone(_)) {
                Some(Box::new(move || {
                    for i in 0..10 {
                        let _ = sink.frames(t0 + 1.0 + i as f64 * 0.1, loud_batch(10 + i, 1600));
                    }
                }))
            } else {
                None
            }
        }));
        let tx = r.tx.clone();
        let host = Arc::clone(&r.host);
        let dir_path = r.dir.path().to_path_buf();
        let mut rec = r.rec;
        rec.tick(); // start both tracks
        let sink = host.sink(true);
        // Queue 1.0 s of speech, then immediately send Shutdown before the thread runs.
        for i in 0..10 {
            assert!(sink.frames(t0 + i as f64 * 0.1, loud_batch(i, 1600)));
        }
        tx.send(Msg::Shutdown).unwrap();
        rec.run();

        let store = AudioStore::open(&dir_path).unwrap();
        let all = store.conversations().unwrap().conversations;
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].status, AudioStatus::Closed);
        let samples = store.read_segment(&all[0], "mic-0001.enc").unwrap();
        let seconds = samples.len() as f64 / 16_000.0;
        assert!(seconds >= 1.9, "expected ~2.0 s of tail speech on shutdown, got {seconds:.2} s");
    }

    #[test]
    fn tail_frames_are_saved_when_switching_microphones() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() =
            (vec![mic("m1", "Array", false, true), mic("usb", "USB Mic", false, false)], Some("m1".into()));
        let t0 = r.clock.now();
        *r.host.on_stop.lock().unwrap() = Some(Box::new(move |source, sink| {
            if matches!(source, Source::Microphone(id) if id == "m1") {
                Some(Box::new(move || {
                    for i in 0..10 {
                        let _ = sink.frames(t0 + 1.0 + i as f64 * 0.1, loud_batch(10 + i, 1600));
                    }
                }))
            } else {
                None
            }
        }));
        r.start();
        let old_sink = r.host.sink(true);
        // Queue 1.0 s of speech on m1 without pumping, then switch microphone to usb.
        for i in 0..10 {
            assert!(old_sink.frames(t0 + i as f64 * 0.1, loud_batch(i, 1600)));
        }
        *r.shared.microphone.lock().unwrap() = "usb".into();
        r.clock.set(t0 + 2.0);
        r.rec.tick();

        let open = r.rec.current().expect("m1 tail speech must be saved before switching to usb");
        assert_eq!(open.segments.len(), 1);
        let store = AudioStore::open(r.dir.path()).unwrap();
        let samples = store.read_segment(open, "mic-0001.enc").unwrap();
        let seconds = samples.len() as f64 / 16_000.0;
        assert!(seconds >= 1.9, "expected ~2.0 s of tail speech before mic switch, got {seconds:.2} s");
    }

    #[test]
    fn interleaved_tracks_do_not_split_conversation_when_other_track_bridges_the_gap() {
        let mut r = rig();
        let t0 = r.start();
        // The quiet samples a microphone sends all the time are left out here.
        r.rec.mic.as_mut().unwrap().received = Some(f64::INFINITY);
        // Segment 1 ends around t0 + 3.0 (say reference t = 0).
        let t = r.play(false, t0, 2.0, true);
        let end1 = r.play(false, t, 1.0, false);
        let first_end = logic::parse_time(&r.rec.current().unwrap().segments[0].t_end).unwrap();

        // System sound starts 55 s after segment 1 ended and keeps talking through +70 s.
        let sys_start = first_end + 55.0;
        let _ = r.play(false, sys_start, 8.0, true); // 55..63 (still active, not emitted yet)
        assert!(r.rec.pipelines.get(&Track::Sys).unwrap().speech_active());

        // Microphone speaks a short phrase at +61..+62 and finishes at +62.5 (BEFORE system finishes).
        let mic_end = r.play(true, first_end + 61.0, 1.0, true);
        let _ = r.play(true, mic_end, 1.0, false);
        assert_eq!(r.conversations().len(), 1, "active system speech at +55 s bridges the gap");
        assert_eq!(r.rec.current().unwrap().segments.len(), 2);

        // System continues until +70 s and finishes.
        let sys_end = r.play(false, sys_start + 8.0, 7.0, true);
        let _ = r.play(false, sys_end, 1.0, false);
        let all = r.conversations();
        assert_eq!(all.len(), 1, "must stay one conversation, not split into two: {all:?}");
        assert_eq!(all[0].segments.len(), 3);
        let _ = end1;
    }

    #[test]
    fn interleaved_tracks_split_just_after_sixty_seconds_of_silence() {
        let mut r = rig();
        let t0 = r.start();
        let t = r.play(false, t0, 2.0, true);
        r.play(false, t, 1.0, false);
        let first_end = r.rec.open[&Scope::Daily].boundary.last_speech_end().unwrap();

        // System VAD confirms just before +60.6 s, with an estimated segment start
        // just after +60.3 s. Its longer segment is still active when the mic is saved.
        let sys_start = first_end + 60.3;
        let mut system = vec![0.001; 9 * 512];
        system.extend([0.3; 512]);
        r.rec.process_frames(Track::Sys, sys_start, system);
        assert!(r.rec.pipelines[&Track::Sys].speech_active());

        let mic_end = r.play(true, first_end + 60.1, 1.0, true);
        r.play(true, mic_end, 1.0, false);
        assert_eq!(r.conversations().len(), 2, "the mic should start a new conversation");

        let sys_end = r.play(false, sys_start + 0.32, 3.0, true);
        r.play(false, sys_end, 1.0, false);
        let all = r.conversations();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].status, AudioStatus::Closed);
        assert_eq!(all[0].segments.len(), 1);
        assert_eq!(all[1].segments.len(), 2);
    }

    #[test]
    fn interleaved_tracks_still_split_when_real_silence_exceeds_sixty_seconds() {
        let mut r = rig();
        let t0 = r.start();
        let t = r.play(false, t0, 2.0, true);
        let _ = r.play(false, t, 1.0, false);
        let first_end = logic::parse_time(&r.rec.current().unwrap().segments[0].t_end).unwrap();

        // Real silence is 70 s (> 60 s): system starts at +70 s (unflushed), mic speaks +72..+73 s.
        let sys_start = first_end + 70.0;
        let _ = r.play(false, sys_start, 5.0, true);
        let mic_end = r.play(true, first_end + 72.0, 1.0, true);
        let _ = r.play(true, mic_end, 1.0, false);
        let sys_end = r.play(false, sys_start + 5.0, 3.0, true);
        let _ = r.play(false, sys_end, 1.0, false);

        let all = r.conversations();
        assert_eq!(all.len(), 2, "real 70 s silence must split into two conversations: {all:?}");
        assert_eq!(all[0].status, AudioStatus::Closed);
        assert_eq!(all[1].status, AudioStatus::Open);
        assert_eq!(all[1].segments.len(), 2);
    }

    #[test]
    fn recording_and_microphone_permission_control_the_persistent_relisten_gate() {
        let mut r = rig();
        let now = r.start();
        let store = AudioStore::open(r.dir.path()).unwrap();
        assert!(store.allows_relisten());
        r.shared.enabled.store(false, Ordering::SeqCst);
        r.tick_at(now + 1.0);
        assert!(!store.allows_relisten());
        r.shared.enabled.store(true, Ordering::SeqCst);
        r.probe.blocked.store(true, Ordering::SeqCst);
        r.tick_at(now + 31.0);
        assert!(!store.allows_relisten());
        r.probe.blocked.store(false, Ordering::SeqCst);
        r.tick_at(now + 62.0);
        assert!(store.allows_relisten());
    }

    #[test]
    fn maintenance_failures_remain_visible_even_while_audio_is_recording() {
        let mut r = rig();
        r.host.fail_watch.store(true, Ordering::Relaxed);
        let now = r.start();
        r.shared.sync_cleanup_failed.store(true, Ordering::Relaxed);
        r.shared.worker_launch_failed.store(true, Ordering::Relaxed);
        std::fs::create_dir(&r.rec.mic_input.guard.marker).unwrap();
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(now + 1.0);
        assert_eq!(r.rec.snapshot().state, "recording");
        assert_eq!(r.rec.snapshot().maintenance_failures, ["worker_launch_failed", "guard_clear_failed", "device_watch_failed", "sync_cleanup_failed"]);
        let audio_root = r.rec.store.as_ref().unwrap().root().to_owned();
        std::fs::rename(&audio_root, r.dir.path().join("fixture-offline")).unwrap();
        std::fs::write(audio_root, b"not a directory").unwrap();
        r.rec.refresh_inventory(now + 2.0);
        r.rec.publish(now + 2.0);
        assert!(r.rec.snapshot().maintenance_failures.contains(&"inventory_failed"));
    }

    #[test]
    fn privacy_block_is_reported_even_when_both_tracks_fail_to_start() {
        let mut r = rig();
        r.host.fail_loopback.store(true, Ordering::SeqCst);
        r.host.fail_mic.store(true, Ordering::SeqCst);
        r.probe.blocked.store(true, Ordering::SeqCst);
        let t0 = r.start();
        let snap = r.rec.snapshot();
        assert_eq!(snap.state, "failed");
        assert_eq!(snap.mic_issue.as_deref(), Some("blocked"), "privacy prompt must still appear when both tracks fail");

        // Pausing hides the issue; resuming brings it back.
        r.paused.store(true, Ordering::SeqCst);
        r.tick_at(t0 + 1.0);
        assert_eq!(r.rec.snapshot().state, "paused");
        assert!(r.rec.snapshot().mic_issue.is_none());

        r.paused.store(false, Ordering::SeqCst);
        r.tick_at(t0 + 2.0);
        assert_eq!(r.rec.snapshot().mic_issue.as_deref(), Some("blocked"));

        // Turning privacy back on clears it at the next check.
        r.probe.blocked.store(false, Ordering::SeqCst);
        r.tick_at(t0 + 35.0);
        assert!(r.rec.snapshot().mic_issue.is_none());
    }

    #[test]
    fn closing_a_conversation_notifies_the_transcriber() {
        let mut r = rig();
        let t0 = r.start();
        let before = r.closed_count.load(Ordering::SeqCst);
        let mut t = r.play(false, t0, 2.0, true);
        t = r.play(false, t, 1.0, false);
        assert_eq!(r.closed_count.load(Ordering::SeqCst), before);
        r.tick_at(t + 62.0);
        assert_eq!(r.closed_count.load(Ordering::SeqCst), before + 1);
    }

    /// The microphone path without a microphone: a speech WAV goes through the whole recorder
    /// (real VAD, FLAC, encryption, disk) as if it came from the microphone. Needs the sherpa-onnx
    /// library, the Silero model and a WAV: `TACIT_SHERPA_DIR`, `TACIT_VAD_MODEL`, `TACIT_TEST_WAV`.
    #[test]
    fn a_speech_file_fed_as_the_microphone_becomes_a_decodable_closed_conversation() {
        let (Some(dir), Some(model), Some(speech)) = (
            std::env::var_os("TACIT_SHERPA_DIR"),
            std::env::var_os("TACIT_VAD_MODEL"),
            crate::audio::testwav::from_env_16k(),
        ) else {
            eprintln!("skipped: sherpa-onnx library, model or speech WAV not configured");
            return;
        };
        let api = crate::audio::vad::SherpaApi::load(&Path::new(&dir).join(crate::audio::vad::DLL_NAME)).unwrap();
        let model = PathBuf::from(model);
        let mut r = rig();
        r.rec.cfg.vad = Arc::new(move || {
            crate::audio::vad::SherpaVad::new(Arc::clone(&api), &model)
                .map(|v| Box::new(v) as Box<dyn VoiceDetector>)
                .map_err(|_| "vad_failed")
        });
        let t0 = r.start();
        assert_eq!(r.rec.snapshot().state, "recording");

        let sink = r.host.sink(true);
        let mut audio = vec![0.0005f32; 16_000 * 2];
        audio.extend(&speech);
        audio.extend(vec![0.0005f32; 16_000 * 3]);
        let began = std::time::Instant::now();
        for (i, chunk) in audio.chunks(1600).enumerate() {
            let start = t0 + i as f64 * 0.1;
            assert!(sink.frames(start, chunk.to_vec()));
            r.clock.set(start + 0.1);
            r.pump();
        }
        let end = t0 + audio.len() as f64 / 16_000.0;
        eprintln!(
            "pipeline cost: {:.0} ms of work for {:.1} s of audio ({:.1} ms per second of audio)",
            began.elapsed().as_secs_f64() * 1000.0,
            audio.len() as f64 / 16_000.0,
            began.elapsed().as_secs_f64() * 1000.0 / (audio.len() as f64 / 16_000.0)
        );
        r.tick_at(end + 5.0);
        assert!(r.rec.current().is_some(), "still within the 60 s window");
        r.tick_at(end + 62.0);

        let all = r.conversations();
        assert_eq!(all.len(), 1);
        let meta = &all[0];
        assert_eq!(meta.status, AudioStatus::Closed);
        let store = AudioStore::open(r.dir.path()).unwrap();
        let mut total = 0usize;
        let mut last_end = 0.0f64;
        for segment in &meta.segments {
            assert_eq!(segment.track, Track::Mic);
            let samples = decode_segment(&store.directory(meta).unwrap().join(&segment.file), store.key()).unwrap();
            let seconds = samples.len() as f64 / 16_000.0;
            let span = logic::parse_time(&segment.t_end).unwrap() - logic::parse_time(&segment.t_start).unwrap();
            assert!((seconds - span).abs() <= 1.0, "{} decodes to {seconds:.2} s but spans {span:.2} s", segment.file);
            total += samples.len();
            last_end = last_end.max(logic::parse_time(&segment.t_end).unwrap());
        }
        let speech_seconds = speech.len() as f64 / 16_000.0;
        let kept = total as f64 / 16_000.0;
        assert!(kept > speech_seconds * 0.6 && kept < speech_seconds + 1.5, "kept {kept:.1} of {speech_seconds:.1} s");
        assert_eq!(meta.t_end.as_deref().and_then(logic::parse_time), Some(last_end.floor()));
        eprintln!("mic WAV: {} segments, {kept:.1} s kept of {speech_seconds:.1} s of speech, t_end ok", meta.segments.len());
    }
}
