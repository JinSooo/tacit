//! The recorder: one thread that owns both tracks' VAD pipelines and the conversation being written
//! (port of the state machine in `AudioCoordinator.swift`). Capture threads only push 16 kHz frames
//! into its queue; VAD, FLAC encoding, encryption and disk writes all happen here, one after the other,
//! with a bounded queue as back-pressure (see `host::MAX_QUEUED_FRAMES`).

use super::codec;
use super::host::{CaptureFailure, CaptureHandle, CaptureHost, FrameSink, Msg, Source};
use super::logic::{
    self, dbfs, iso, resolve_microphone, AudioMetadata, AudioSegment, AudioStatus, ConversationBoundary,
    MeetingMicrophoneHistory, MicChoice, MicNotice, MicrophoneHealth, Track, UnixSeconds,
};
use super::models::Models;
use super::store::{AudioStore, MetaCache};
use super::vad::{Pipeline, VoiceDetector};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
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
    /// Hub retention (days, 0 = keep forever); -1 until known.
    pub retention_days: AtomicI64,
    /// Set on an off-to-on user toggle: retry failed startup without waiting for its schedule.
    pub manual_retry: AtomicBool,
}

impl Shared {
    pub fn new(enabled: bool, paused: Arc<AtomicBool>, microphone: String) -> Arc<Self> {
        Arc::new(Self {
            enabled: AtomicBool::new(enabled),
            paused,
            microphone: Mutex::new(microphone),
            snapshot: Mutex::new(AudioSnapshot::default()),
            store: Mutex::new(None),
            retention_days: AtomicI64::new(-1),
            manual_retry: AtomicBool::new(false),
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioSnapshot {
    /// `off`, `paused`, `preparing`, `recording`, `failed`
    pub state: String,
    /// Conversations that started today.
    pub today: usize,
    /// Conversations waiting for transcription.
    pub pending: usize,
    /// Display name of the microphone in use.
    pub mic_device: Option<String>,
    /// `disconnected` (fell back to automatic) or `no_device`
    pub mic_notice: Option<String>,
    /// `blocked` (Windows privacy settings) or `silent` (nothing but silence for 10 minutes)
    pub mic_issue: Option<String>,
    pub mic_failure: Option<String>,
    pub sys_failure: Option<String>,
    /// `model_downloading`, `model_failed`, `library_missing`, `vad_failed`, `start_blocked`, `storage`
    pub failure: Option<String>,
    /// Category of the last model download failure.
    pub model_error: Option<String>,
    pub last_saved_at: Option<String>,
    pub unreadable: usize,
}

struct TrackRun {
    handle: Box<dyn CaptureHandle>,
    generation: u64,
    device: String,
    /// For the system track: the output device being captured.
    output_id: Option<String>,
}

#[derive(Default)]
struct Retry {
    next_at: f64,
    backoff: f64,
}

/// Crash guard: a marker file exists while recording is being started. If the process dies in native
/// code during that time, the next launch stays off until the user switches recording on again.
pub struct StartGuard {
    marker: PathBuf,
    pub blocked: bool,
}

impl StartGuard {
    pub fn new(data_dir: &Path) -> Self {
        let marker = data_dir.join("audio-recording-starting");
        Self { blocked: marker.exists(), marker }
    }
    pub fn allow_manual_retry(&mut self) {
        let _ = std::fs::remove_file(&self.marker);
        self.blocked = false;
    }
    fn begin(&self) {
        let _ = std::fs::write(&self.marker, b"starting\n");
    }
    fn clear(&self) {
        let _ = std::fs::remove_file(&self.marker);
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
    guard: StartGuard,
    shutting_down: bool,
    generation: u64,
    mic: Option<TrackRun>,
    sys: Option<TrackRun>,
    pipelines: HashMap<Track, Pipeline<Box<dyn VoiceDetector>>>,
    last_frame_end: HashMap<Track, f64>,
    current: Option<AudioMetadata>,
    boundary: ConversationBoundary,
    health: MicrophoneHealth,
    history: MeetingMicrophoneHistory,
    mic_started_at: f64,
    mic_failure: Option<&'static str>,
    sys_failure: Option<&'static str>,
    failure: Option<&'static str>,
    mic_choice: Option<MicChoice>,
    mic_retry: Retry,
    sys_retry: Retry,
    last_start_attempt: f64,
    last_tick: f64,
    last_privacy_check: f64,
    privacy_blocked: bool,
    devices_dirty_at: Option<f64>,
    watch: Option<Box<dyn Send>>,
    last_saved_at: Option<f64>,
    applied_setting: String,
    model_retry_at: f64,
}

const RESTART_AFTER_FAILURE: f64 = 60.0;

impl Recorder {
    pub fn new(cfg: Config, shared: Arc<Shared>, tx: Sender<Msg>, rx: Receiver<Msg>, queued: Arc<AtomicUsize>) -> Self {
        let guard = StartGuard::new(&cfg.data_dir);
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
            guard,
            shutting_down: false,
            generation: 0,
            mic: None,
            sys: None,
            pipelines: HashMap::new(),
            last_frame_end: HashMap::new(),
            current: None,
            boundary: ConversationBoundary::default(),
            health: MicrophoneHealth::default(),
            history: MeetingMicrophoneHistory::default(),
            mic_started_at: 0.0,
            mic_failure: None,
            sys_failure: None,
            failure: None,
            mic_choice: None,
            mic_retry: Retry::default(),
            sys_retry: Retry::default(),
            last_start_attempt: f64::NEG_INFINITY,
            last_tick: f64::NEG_INFINITY,
            last_privacy_check: f64::NEG_INFINITY,
            privacy_blocked: false,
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
            Msg::Wake => self.tick(),
            Msg::Shutdown => {}
        }
    }

    fn want_recording(&self) -> bool {
        self.shared.enabled.load(Ordering::SeqCst)
            && !self.shared.paused.load(Ordering::SeqCst)
            && !self.shutting_down
    }

    // ------------------------------------------------------------------ periodic work

    pub fn tick(&mut self) {
        let now = (self.cfg.clock)();
        self.last_tick = now;
        if self.shared.manual_retry.swap(false, Ordering::SeqCst) {
            if self.guard.blocked {
                self.guard.allow_manual_retry();
            }
            if !self.is_active() {
                self.failure = None;
                self.last_start_attempt = f64::NEG_INFINITY;
                self.model_retry_at = f64::NEG_INFINITY;
            }
            self.mic_retry = Retry::default();
            self.sys_retry = Retry::default();
        }
        if !self.want_recording() {
            if self.is_active() {
                self.stop_all();
            }
            self.publish(now);
            return;
        }
        // Check Windows microphone privacy even when both tracks fail to start (e.g. mic blocked and no output device).
        if now - self.last_privacy_check >= 30.0 {
            self.last_privacy_check = now;
            self.privacy_blocked = self.cfg.probe.microphone_blocked();
        }
        if self.guard.blocked {
            self.failure = Some("start_blocked");
            self.publish(now);
            return;
        }
        if self.store.is_none() && !self.open_store() {
            self.publish(now);
            return;
        }

        if !self.is_active() && !self.start_tracks(now) {
            self.publish(now);
            return;
        }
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
        if self.current.is_some() && !speaking && self.boundary.should_close(now - 1.0) {
            self.close_conversation();
        }
        let history = &mut self.history;
        let probe = &self.cfg.probe;
        history.sample(true, self.current.is_some(), speaking, now, || probe.meeting_apps());

        // Never any frames from the microphone at all counts as silence too (permission denied without an error).
        if self.mic.is_some() && now - self.mic_started_at >= MicrophoneHealth::QUIET_SECONDS {
            let last = self.last_frame_end.get(&Track::Mic).copied().unwrap_or(self.mic_started_at);
            if now - last >= MicrophoneHealth::QUIET_SECONDS {
                self.health.observe(-160.0, last, now, true);
            }
        }
        if now - self.last_inventory >= 600.0 {
            self.refresh_inventory(now);
        }
        self.publish(now);
    }

    fn is_active(&self) -> bool {
        self.mic.is_some() || self.sys.is_some()
    }

    fn open_store(&mut self) -> bool {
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
                self.model_retry_at = now + RESTART_AFTER_FAILURE;
                let tx = self.tx.clone();
                self.cfg.models.start(Box::new(move |_ok| {
                    let _ = tx.send(Msg::Wake);
                }));
            }
            self.failure = Some(if self.cfg.models.last_failure().is_some() { "model_failed" } else { "model_downloading" });
            return false;
        }
        if now - self.last_start_attempt < RESTART_AFTER_FAILURE && self.failure.is_some() {
            return false;
        }
        self.last_start_attempt = now;
        self.guard.begin();
        let started = self.start_tracks_inner(now);
        self.guard.clear();
        started
    }

    fn start_tracks_inner(&mut self, now: f64) -> bool {
        self.failure = None;
        if self.watch.is_none() {
            self.watch = self.cfg.host.watch_devices(self.tx.clone()).ok();
        }
        self.start_system(now);
        self.start_microphone(now);
        if !self.is_active() {
            // Nothing could be started: report once and wait before trying again.
            if self.failure.is_none() {
                self.failure = Some("start_failed");
            }
            return false;
        }
        true
    }

    fn new_generation(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    fn sink(&self, track: Track, generation: u64) -> FrameSink {
        FrameSink::new(self.tx.clone(), track, generation, Arc::clone(&self.queued))
    }

    fn make_pipeline(&mut self, track: Track) -> bool {
        match (self.cfg.vad)() {
            Ok(vad) => {
                self.pipelines.insert(track, Pipeline::new(vad));
                self.last_frame_end.remove(&track);
                true
            }
            Err(code) => {
                self.failure = Some(code);
                false
            }
        }
    }

    fn start_system(&mut self, now: f64) {
        if self.sys.is_some() {
            return;
        }
        if !self.make_pipeline(Track::Sys) {
            self.sys_failure = self.failure;
            self.schedule_retry(Track::Sys, now);
            return;
        }
        let generation = self.new_generation();
        let output_id = self.cfg.host.default_output();
        match self.cfg.host.start(Source::Loopback, self.sink(Track::Sys, generation)) {
            Ok(handle) => {
                let device = handle.device_name();
                self.sys = Some(TrackRun { handle, generation, device, output_id });
                self.sys_failure = None;
                self.sys_retry = Retry::default();
            }
            Err(_) => {
                self.pipelines.remove(&Track::Sys);
                self.sys_failure = Some("start_failed");
                self.schedule_retry(Track::Sys, now);
            }
        }
    }

    fn start_microphone(&mut self, now: f64) {
        self.stop_microphone();
        self.mic_failure = None;
        let setting = self.shared.microphone.lock().unwrap().clone();
        self.applied_setting = setting.clone();
        let (devices, default) = match self.cfg.host.microphones() {
            Ok(v) => v,
            Err(_) => {
                self.mic_failure = Some("device_list");
                self.schedule_retry(Track::Mic, now);
                return;
            }
        };
        let choice = resolve_microphone(&devices, default.as_deref(), &setting);
        self.mic_choice = Some(choice.clone());
        let Some(device) = choice.device else {
            self.mic_failure = Some("no_device");
            self.schedule_retry(Track::Mic, now);
            return;
        };
        if !self.make_pipeline(Track::Mic) {
            self.mic_failure = Some("start_failed");
            self.schedule_retry(Track::Mic, now);
            return;
        }
        let generation = self.new_generation();
        match self.cfg.host.start(Source::Microphone(device.id.clone()), self.sink(Track::Mic, generation)) {
            Ok(handle) => {
                self.mic = Some(TrackRun { handle, generation, device: device.name.clone(), output_id: Some(device.id) });
                self.mic_started_at = now;
                self.mic_retry = Retry::default();
                self.health.reset();
            }
            Err(_) => {
                self.pipelines.remove(&Track::Mic);
                self.mic_failure = Some("start_failed");
                self.last_privacy_check = now;
                self.privacy_blocked = self.cfg.probe.microphone_blocked();
                self.schedule_retry(Track::Mic, now);
            }
        }
    }

    fn schedule_retry(&mut self, track: Track, now: f64) {
        let retry = if track == Track::Mic { &mut self.mic_retry } else { &mut self.sys_retry };
        retry.backoff = if retry.backoff == 0.0 { 5.0 } else { (retry.backoff * 2.0).min(RESTART_AFTER_FAILURE) };
        retry.next_at = now + retry.backoff;
    }

    fn retry_tracks(&mut self, now: f64) {
        if self.sys.is_none() && self.sys_failure.is_some() && now >= self.sys_retry.next_at {
            self.start_system(now);
        }
        if self.mic.is_none() && self.mic_failure.is_some() && now >= self.mic_retry.next_at {
            self.start_microphone(now);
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
            if output.is_some() && output != run.output_id {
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
        let run = if track == Track::Mic { &self.mic } else { &self.sys };
        if run.as_ref().is_none_or(|r| r.generation != generation) {
            return; // from a capture that has been replaced or stopped
        }
        self.process_frames(track, start, samples);
    }

    fn process_frames(&mut self, track: Track, start: UnixSeconds, samples: Vec<f32>) {
        let end = start + samples.len() as f64 / 16_000.0;
        self.last_frame_end.insert(track, end);
        if track == Track::Mic {
            self.health.observe(dbfs(&samples), start, end, true);
        }
        let Some(pipeline) = self.pipelines.get_mut(&track) else { return };
        let segments = pipeline.accept(&samples, start);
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
        let current = if track == Track::Mic { &self.mic } else { &self.sys };
        if current.as_ref().is_none_or(|r| r.generation != generation) {
            return;
        }
        let now = (self.cfg.clock)();
        let code = match reason {
            CaptureFailure::Behind => "behind",
            CaptureFailure::Stream => "stream",
            CaptureFailure::Format => "format",
        };
        self.stop_track(track);
        if track == Track::Mic {
            self.mic_failure = Some(code);
        } else {
            self.sys_failure = Some(code);
        }
        self.schedule_retry(track, now);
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
        let Some(store) = self.store.clone() else { return Ok(()) };
        if segment.samples.len() < codec::MIN_SAMPLES {
            return Ok(()); // a blip, not speech
        }
        let (start, end) = (segment.start, segment.end);
        // Do not close the open conversation if another track still has unflushed speech that bridges the gap.
        let should_close = {
            let mut active_start: Option<Option<f64>> = None;
            for (other_track, pipeline) in &self.pipelines {
                if *other_track != track && pipeline.speech_active() {
                    active_start = match (active_start, pipeline.active_speech_start()) {
                        (Some(None), _) | (_, None) => Some(None),
                        (None, Some(t)) => Some(Some(t)),
                        (Some(Some(a)), Some(b)) => Some(Some(a.min(b))),
                    };
                }
            }
            match active_start {
                None => self.boundary.should_close(start),
                Some(None) => false,
                Some(Some(other_start)) => self.boundary.should_close(start.min(other_start)),
            }
        };
        if should_close {
            self.close_conversation();
        }
        if self.current.is_none() {
            let meta = AudioMetadata::new(start);
            store.write_metadata(&meta)?;
            self.current = Some(meta);
        }
        let mut meta = self.current.clone().expect("conversation was just created");
        // The first segments of the two tracks can arrive out of order.
        if logic::parse_time(&meta.t_start).is_some_and(|t| start < t) {
            let old = meta.clone();
            meta.t_start = iso(start);
            store.move_open_conversation(&old, &meta)?;
            self.current = Some(meta.clone());
        }
        let index = meta.segments.iter().filter(|s| s.track == track).count() + 1;
        let file = format!("{}-{:04}.enc", track.prefix(), index);
        store.write_segment(&meta, &file, &codec::encode(&segment.samples).map_err(super::store::StoreError::Codec)?)?;
        meta.segments.push(AudioSegment::new(file, track, start, end, dbfs(&segment.samples)));

        let since = self.boundary.last_speech_end().unwrap_or(start);
        if !self.history.has_sample(since, end) {
            let apps = self.cfg.probe.meeting_apps();
            self.history.observe(apps, end);
        }
        for app in self.history.apps(since, end) {
            if !meta.meeting_apps.contains(&app) {
                meta.meeting_apps.push(app);
            }
        }
        meta.meeting_apps.sort();
        meta.updated_at = iso((self.cfg.clock)());
        store.write_metadata(&meta)?;
        self.current = Some(meta);
        self.boundary.observe(start, end);
        self.last_saved_at = Some(end);
        Ok(())
    }

    fn close_conversation(&mut self) {
        let (Some(mut meta), Some(store)) = (self.current.take(), self.store.clone()) else { return };
        let end = meta
            .segments
            .iter()
            .filter_map(|s| logic::parse_time(&s.t_end))
            .fold(None, |a: Option<f64>, b| Some(a.map_or(b, |a| a.max(b))))
            .or_else(|| logic::parse_time(&meta.t_start))
            .unwrap_or_default();
        meta.t_end = Some(iso(end));
        let result = meta
            .transition(AudioStatus::Closed, (self.cfg.clock)(), None)
            .map_err(super::store::StoreError::from)
            .and_then(|()| store.write_metadata(&meta));
        self.boundary.reset();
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
    }

    fn stop_microphone(&mut self) {
        self.stop_track(Track::Mic);
        self.health.reset();
    }

    fn stop_all(&mut self) {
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
        self.close_conversation();
        self.mic_failure = None;
        self.sys_failure = None;
        self.failure = None;
        self.mic_retry = Retry::default();
        self.sys_retry = Retry::default();
        self.watch = None;
        self.last_start_attempt = f64::NEG_INFINITY;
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
            if let Ok(scan) = store.conversations_cached(&mut self.cache) {
                self.inventory = scan.conversations;
                self.unreadable = scan.unreadable;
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
        } else if self.failure.is_some() || self.mic_failure.is_some() || self.sys_failure.is_some() {
            "failed"
        } else {
            "preparing"
        };
        let live = state == "recording" || state == "preparing";
        let today_prefix = logic::iso(now).get(..10).unwrap_or_default().to_string();
        let all = self
            .inventory
            .iter()
            .filter(|m| self.current.as_ref().is_none_or(|c| c.id != m.id))
            .chain(self.current.iter());
        let (mut today, mut pending) = (0, 0);
        for m in all {
            today += usize::from(m.t_start.starts_with(&today_prefix));
            pending += usize::from(matches!(m.status, AudioStatus::Closed | AudioStatus::WaitingMe | AudioStatus::Failed));
        }
        let mic_notice = self.mic_choice.as_ref().and_then(|c| c.notice.as_ref()).map(|n| match n {
            MicNotice::Disconnected => "disconnected".to_string(),
            MicNotice::NoDevice => "no_device".to_string(),
        });
        let mic_issue = if !enabled || paused {
            None
        } else if self.privacy_blocked {
            Some("blocked".to_string())
        } else if live && self.health.warning {
            Some("silent".to_string())
        } else {
            None
        };
        let snapshot = AudioSnapshot {
            state: state.into(),
            today,
            pending,
            mic_device: self.mic.as_ref().map(|m| m.device.clone()),
            mic_notice: if enabled && !paused { mic_notice } else { None },
            mic_issue,
            mic_failure: self.mic_failure.map(Into::into).filter(|_| enabled && !paused),
            sys_failure: self.sys_failure.map(Into::into).filter(|_| enabled && !paused),
            failure: self.failure.map(Into::into).filter(|_| enabled && !paused),
            model_error: self.cfg.models.last_failure(),
            last_saved_at: self.last_saved_at.map(iso),
            unreadable: self.unreadable,
        };
        let changed = {
            let mut current = self.shared.snapshot.lock().unwrap();
            let changed = *current != snapshot;
            *current = snapshot;
            changed
        };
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
        self.current.as_ref()
    }

    #[cfg(test)]
    pub fn pump(&mut self) {
        while let Some(msg) = self.deferred.pop_front().or_else(|| self.rx.try_recv().ok()) {
            self.handle(msg);
        }
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    /// Manual: with a fake `zoom.exe` running and a matching consent-store entry (see the test notes in the
    /// hand-over), the real probe must report it.
    #[test]
    #[ignore = "needs a prepared registry entry and a running zoom.exe"]
    fn the_real_probe_sees_a_meeting_app_using_the_microphone() {
        let apps = WindowsProbe.meeting_apps();
        eprintln!("meeting apps: {apps:?}");
        assert_eq!(apps, vec!["zoom.exe".to_string()]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::logic::MicDevice;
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
            };
            Ok(Box::new(FakeHandle { name, stopped: Arc::clone(&self.stopped), on_stop }))
        }
        fn watch_devices(&self, _: Sender<Msg>) -> Result<Box<dyn Send>, String> {
            Ok(Box::new(()))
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
    }

    impl SystemProbe for FakeProbe {
        fn meeting_apps(&self) -> Vec<String> {
            self.apps.lock().unwrap().clone()
        }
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

    fn mic(id: &str, name: &str, bluetooth: bool) -> MicDevice {
        MicDevice { id: id.into(), name: name.into(), bluetooth }
    }

    fn rig() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let clock = Clock0::new(1_800_000_000.0);
        let host = Arc::new(FakeHost::default());
        *host.devices.lock().unwrap() = (vec![mic("m1", "Array Microphone", false)], Some("m1".into()));
        *host.output.lock().unwrap() = Some("out1".into());
        let probe = Arc::new(FakeProbe::default());
        let models = Arc::new(FakeModels(AtomicBool::new(true)));
        let paused = Arc::new(AtomicBool::new(false));
        let shared = Shared::new(true, Arc::clone(&paused), "auto".into());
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
        /// Plays `seconds` of audio on a track, one 100 ms batch at a time, with the clock following the audio.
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
        assert_eq!(meta.t_end.as_deref(), Some(meta.segments[0].t_end.as_str()), "t_end is the last segment end");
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
        let t0 = r.start();
        let t = r.play(false, t0, 2.0, true);
        r.play(true, t0 + 0.5, 2.0, true);
        r.play(false, t, 1.0, false);
        r.play(true, t0 + 2.5, 1.0, false);
        let open = r.rec.current().unwrap().clone();
        let files: Vec<&str> = open.segments.iter().map(|s| s.file.as_str()).collect();
        assert!(files.contains(&"sys-0001.enc") && files.contains(&"mic-0001.enc"), "{files:?}");
        assert_eq!(r.conversations().len(), 1);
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
    fn privacy_block_and_ten_silent_minutes_are_reported_as_microphone_issues() {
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
        assert_eq!(r.rec.snapshot().mic_issue.as_deref(), Some("silent"));
        // a normal-level sound clears it
        sink.frames(t, vec![0.05; 1600]);
        r.pump();
        r.rec.tick();
        assert!(r.rec.snapshot().mic_issue.is_none());
    }

    #[test]
    fn a_microphone_that_delivers_no_frames_at_all_counts_as_silent() {
        let mut r = rig();
        let t0 = r.start();
        r.tick_at(t0 + 400.0);
        assert!(r.rec.snapshot().mic_issue.is_none());
        r.tick_at(t0 + 601.0);
        assert_eq!(r.rec.snapshot().mic_issue.as_deref(), Some("silent"));
    }

    #[test]
    fn auto_microphone_avoids_bluetooth_and_follows_device_changes() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() =
            (vec![mic("bt", "Headset (Hands-Free)", true), mic("m1", "Array Microphone", false)], Some("bt".into()));
        let t0 = r.start();
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("Array Microphone"), "default is Bluetooth: use the other microphone");

        // the Bluetooth headset is unplugged and a USB microphone becomes the default
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array Microphone", false), mic("usb", "USB Mic", false)], Some("usb".into()));
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 0.2); // bursts are debounced
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("Array Microphone"));
        r.tick_at(t0 + 1.5);
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("USB Mic"));
        assert_eq!(r.host.stopped.load(Ordering::SeqCst), 1, "only the microphone track was rebuilt");
    }

    #[test]
    fn a_chosen_microphone_that_disappears_falls_back_and_comes_back() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false), mic("usb", "USB Mic", false)], Some("m1".into()));
        *r.shared.microphone.lock().unwrap() = "usb".into();
        let t0 = r.start();
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("USB Mic"));
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false)], Some("m1".into()));
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 2.0);
        let snap = r.rec.snapshot();
        assert_eq!(snap.mic_device.as_deref(), Some("Array"));
        assert_eq!(snap.mic_notice.as_deref(), Some("disconnected"));
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false), mic("usb", "USB Mic", false)], Some("m1".into()));
        r.rec.handle(Msg::DevicesChanged);
        r.tick_at(t0 + 4.0);
        r.tick_at(t0 + 6.0);
        assert_eq!(r.rec.snapshot().mic_device.as_deref(), Some("USB Mic"));
        assert!(r.rec.snapshot().mic_notice.is_none());
    }

    #[test]
    fn changing_the_microphone_setting_rebuilds_only_that_track() {
        let mut r = rig();
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false), mic("usb", "USB Mic", false)], Some("m1".into()));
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
        *r.host.devices.lock().unwrap() = (vec![mic("m1", "Array", false), mic("usb", "USB Mic", false)], Some("m1".into()));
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
        r.tick_at(t0 + 2.0);
        assert_eq!(r.host.started().iter().filter(|s| **s == Source::Loopback).count(), 1);
        r.tick_at(t0 + 6.0);
        assert_eq!(r.host.started().iter().filter(|s| **s == Source::Loopback).count(), 2);
        assert!(r.rec.snapshot().sys_failure.is_none());
    }

    #[test]
    fn a_crash_marker_keeps_recording_off_until_the_user_switches_it_on_again() {
        let mut r = rig();
        std::fs::write(r.dir.path().join("audio-recording-starting"), b"starting\n").unwrap();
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
        r.rec.tick();
        let snap = r.rec.snapshot();
        assert_eq!((snap.state.as_str(), snap.failure.as_deref()), ("failed", Some("start_blocked")));
        assert!(r.host.started().is_empty());
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(r.clock.now() + 1.0);
        assert_eq!(r.rec.snapshot().state, "recording");
        assert!(!r.dir.path().join("audio-recording-starting").exists());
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
        let after_first = attempts.load(Ordering::SeqCst);
        r.tick_at(t0 + 10.0);
        assert_eq!(attempts.load(Ordering::SeqCst), after_first, "no retry storm");
        r.tick_at(t0 + 70.0);
        assert!(attempts.load(Ordering::SeqCst) > after_first);
    }

    #[test]
    fn re_enabling_recording_retries_a_failed_vad_without_waiting_for_automatic_backoff() {
        let mut r = rig();
        r.rec.cfg.vad = Arc::new(|| Err("vad_failed"));
        let start = r.start();
        assert_eq!(r.rec.snapshot().state, "failed");
        r.rec.cfg.vad = Arc::new(|| Ok(Box::new(FakeVad::new()) as Box<dyn VoiceDetector>));
        r.tick_at(start + 1.0);
        assert!(r.host.started().is_empty());
        r.shared.enabled.store(false, Ordering::SeqCst);
        r.tick_at(start + 2.0);
        r.shared.enabled.store(true, Ordering::SeqCst);
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(start + 3.0);
        assert_eq!(r.host.started().len(), 2);
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(start + 4.0);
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
        r.tick_at(start + 1.0);
        assert_eq!(r.rec.snapshot().state, "failed");
        r.shared.enabled.store(false, Ordering::SeqCst);
        r.tick_at(start + 2.0);
        r.shared.enabled.store(true, Ordering::SeqCst);
        r.shared.manual_retry.store(true, Ordering::SeqCst);
        r.tick_at(start + 3.0);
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
            (vec![mic("m1", "Array", false), mic("usb", "USB Mic", false)], Some("m1".into()));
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
        let first_end = r.rec.boundary.last_speech_end().unwrap();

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
        assert_eq!(meta.t_end.as_deref().and_then(logic::parse_time), Some(last_end));
        eprintln!("mic WAV: {} segments, {kept:.1} s kept of {speech_seconds:.1} s of speech, t_end ok", meta.segments.len());
    }
}
