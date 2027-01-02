//! Recording (data source `windows.audio`): two tracks (microphone and system sound), voice-only,
//! split into conversations, encrypted on this PC, cleaned up by the retention setting.
//!
//! * `wasapi`   — capture (Windows only): microphone + loopback, resampled to 16 kHz mono.
//! * `vad`      — sherpa-onnx Silero VAD through its C API, and the per-track pipeline.
//! * `recorder` — the single recorder thread: conversations, devices, health, status.
//! * `store`    — encrypted `audio/<day>/<ULID>/` layout of `docs/contracts.md` 5.3; `decode_segment` for the transcriber.
//! * `sync`     — retention / purge / delete requests from the background service.
//! * `consent`  — Windows microphone privacy state and "which meeting app is using the microphone".
//!
//! Transcription is not part of this module: a conversation ends as `status: "closed"` and waits.

pub mod codec;
pub mod consent;
pub(crate) mod familiar;
pub mod host;
pub mod logic;
mod meeting;
#[cfg(windows)]
mod sessions;
pub mod models;
pub(crate) mod model_cleanup;
mod model_stage;
pub(crate) mod playback;
pub mod recorder;
mod reclaim;
pub(crate) mod recovery;
pub(crate) mod retention;
pub(crate) mod refinement;
pub mod resample;
pub mod store;
pub mod sync;
pub(crate) mod transcription;
#[cfg(test)]
mod testwav;
pub mod vad;
#[cfg(windows)]
pub mod wasapi;

pub use recorder::AudioSnapshot;
pub(crate) use reclaim::{OriginalAudioCandidates, OriginalAudioSpace, PendingSamples, SavedTranscript};
pub use store::{decode_segment, load_or_create_key, AudioStore};

use crate::config::{atomic_write, AppPaths};
use host::{CaptureHost, Msg};
use logic::{normalize_microphone_setting, MicDevice, MIC_BUILTIN};
use recorder::{Config, Recorder, Shared, VadFactory, WindowsProbe};
use serde::Serialize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use tokio::sync::{watch, Notify};

const SETTINGS_FILE: &str = "audio-settings.json";

pub fn load_microphone_setting(data_dir: &Path) -> String {
    std::fs::read_to_string(data_dir.join(SETTINGS_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v.get("microphone").and_then(|m| m.as_str()).map(str::to_string))
        .filter(|m| valid_setting(m))
        .unwrap_or_else(|| MIC_BUILTIN.to_string())
}

fn save_microphone_setting(data_dir: &Path, setting: &str) -> std::io::Result<()> {
    let setting = normalize_microphone_setting(setting);
    atomic_write(&data_dir.join(SETTINGS_FILE), serde_json::json!({ "microphone": setting }).to_string().as_bytes())
}

/// Settings and endpoint ids are short printable strings.
fn valid_setting(setting: &str) -> bool {
    !setting.is_empty() && setting.len() <= 256 && !setting.chars().any(char::is_control)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MicrophoneList {
    /// `builtin`, `system` or a device id. Older settings can still contain `auto`.
    pub setting: String,
    pub devices: Vec<MicDevice>,
    /// `None` when the devices could not be listed.
    pub listed: bool,
}

pub struct AudioService {
    pub shared: Arc<Shared>,
    host: Arc<dyn CaptureHost>,
    data_dir: std::path::PathBuf,
    speech_models: Arc<models::BunModels>,
    tx: Sender<Msg>,
    sync_wake: Arc<Notify>,
    transcribe: Arc<crate::transcribe::launcher::TranscribeState>,
    recovery_listing: Mutex<store::RecoveryListingCache>,
    recovery_request: tokio::sync::Mutex<()>,
    refinement_job: refinement::RefinementJob,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

pub(crate) struct CaptureHandoff(Arc<AudioService>);

impl Drop for CaptureHandoff {
    fn drop(&mut self) {
        self.0.shared.switching.store(false, Ordering::SeqCst);
        self.0.wake();
        self.0.wake_sync();
        self.0.transcribe.conversation_closed();
    }
}

#[cfg(windows)]
fn platform_host() -> Arc<dyn CaptureHost> {
    Arc::new(wasapi::WasapiHost::new())
}

/// Elsewhere (development machines) there is no capture backend: nothing records and the list is empty.
#[cfg(not(windows))]
fn platform_host() -> Arc<dyn CaptureHost> {
    struct NoHost;
    impl CaptureHost for NoHost {
        fn microphones(&self) -> Result<(Vec<MicDevice>, Option<String>), String> {
            Ok((Vec::new(), None))
        }
        fn default_output(&self) -> Option<String> {
            None
        }
        fn start(&self, _: host::Source, _: host::FrameSink) -> Result<Box<dyn host::CaptureHandle>, String> {
            Err("unsupported platform".into())
        }
        fn watch_devices(&self, _: Sender<Msg>) -> Result<Box<dyn Send>, String> {
            Err("unsupported platform".into())
        }
    }
    Arc::new(NoHost)
}

/// Loads the sherpa-onnx library once and builds a detector per track.
pub fn production_vad(data_dir: &Path) -> VadFactory {
    let model = models::vad_model(data_dir);
    let api: Mutex<Option<Arc<vad::SherpaApi>>> = Mutex::new(None);
    Arc::new(move || {
        let mut guard = api.lock().unwrap();
        if guard.is_none() {
            *guard = Some(vad::SherpaApi::load(&vad::library_path()).map_err(|_| "library_missing")?);
        }
        let detector = vad::SherpaVad::new(Arc::clone(guard.as_ref().unwrap()), &model).map_err(|_| "vad_failed")?;
        Ok(Box::new(detector) as Box<dyn vad::VoiceDetector>)
    })
}

impl AudioService {
    /// Starts the recorder thread. Nothing is captured, no key is created and no model is downloaded
    /// until recording is both enabled and not paused.
    pub fn start(
        paths: &AppPaths,
        enabled: bool,
        paused: Arc<AtomicBool>,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Arc<Self> {
        let host = platform_host();
        let shared = Shared::new(enabled, paused, load_microphone_setting(&paths.data_dir));
        let (tx, rx) = channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let transcribe: Arc<crate::transcribe::launcher::TranscribeState> = Arc::default();
        let on_closed: Arc<dyn Fn() + Send + Sync> = {
            let state = Arc::clone(&transcribe);
            Arc::new(move || state.conversation_closed())
        };
        let speech_models = Arc::new(models::BunModels::new(paths.data_dir.clone(), paths.bun_exe.clone(), paths.hub_cli()));
        let config = Config {
            data_dir: paths.data_dir.clone(),
            host: Arc::clone(&host),
            vad: production_vad(&paths.data_dir),
            models: speech_models.clone(),
            probe: Arc::new(WindowsProbe),
            clock: recorder::system_clock(),
            on_change,
            on_closed,
        };
        let recorder = Recorder::new(config, Arc::clone(&shared), tx.clone(), rx, queued);
        let thread = std::thread::Builder::new()
            .name("tacit-audio".into())
            .spawn(move || recorder.run())
            .ok();
        Arc::new(Self {
            shared,
            host,
            data_dir: paths.data_dir.clone(),
            speech_models,
            tx,
            sync_wake: Arc::new(Notify::new()),
            transcribe,
            recovery_listing: Mutex::default(),
            recovery_request: tokio::sync::Mutex::new(()),
            refinement_job: refinement::RefinementJob::default(),
            thread: Mutex::new(thread),
        })
    }

    /// Spawns the retention / deletion sync with the background service.
    pub fn spawn_sync(
        &self,
        ready_port: watch::Receiver<Option<u16>>,
        remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
        shutdown: watch::Receiver<bool>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        let ctx = sync::SyncContext {
            data_dir: self.data_dir.clone(),
            ready_port,
            remote,
            shared: Arc::clone(&self.shared),
            wake: Arc::clone(&self.sync_wake),
            transcribe: Arc::clone(&self.transcribe),
        };
        tauri::async_runtime::spawn(sync::run(ctx, shutdown))
    }

    /// Spawns the scheduler of the transcription process (`crate::transcribe`).
    pub(crate) fn spawn_transcriber(
        &self,
        journal: Arc<crate::operation_trace::Journal>,
        ready_port: watch::Receiver<Option<u16>>,
        remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
        shutdown: watch::Receiver<bool>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        let ctx = crate::transcribe::launcher::LauncherContext {
            journal,
            speech_models: Some(Arc::clone(&self.speech_models)),
            data_dir: self.data_dir.clone(),
            ready_port,
            remote,
            shared: Arc::clone(&self.shared),
            state: Arc::clone(&self.transcribe),
            sync_wake: Arc::clone(&self.sync_wake),
        };
        tauri::async_runtime::spawn(crate::transcribe::launcher::run(ctx, shutdown))
    }

    pub(crate) async fn settle_for_switch(self: &Arc<Self>) -> Result<CaptureHandoff, String> {
        self.shared.switching.store(true, Ordering::SeqCst);
        let guard = CaptureHandoff(self.clone());
        let (send, receive) = tokio::sync::oneshot::channel();
        *self.shared.settle.lock().unwrap() = Some(send);
        self.wake();
        if !matches!(tokio::time::timeout(std::time::Duration::from_secs(30), receive).await, Ok(Ok(true))) {
            return Err("requests_still_pending".into());
        }
        self.transcribe.reset_route();
        *self.recovery_listing.lock().unwrap() = Default::default();
        Ok(guard)
    }

    pub fn snapshot(&self) -> AudioSnapshot {
        self.shared.snapshot.lock().unwrap().clone()
    }

    pub(crate) async fn local_originals(
        &self,
        devices: Vec<String>,
    ) -> Result<OriginalAudioCandidates, String> {
        let data_dir = self.data_dir.clone();
        tokio::task::spawn_blocking(move || reclaim::scan(&data_dir, &devices))
            .await
            .map_err(|_| "local_space_unavailable".to_string())?
    }

    pub(crate) async fn reclaim_originals(
        &self,
        devices: Vec<String>,
        confirmed: std::collections::HashMap<String, SavedTranscript>,
        samples: Option<PendingSamples>,
        selected: std::collections::HashSet<String>,
    ) -> Result<OriginalAudioSpace, String> {
        let data_dir = self.data_dir.clone();
        let transcribe = self.transcribe.clone();
        tokio::task::spawn_blocking(move || reclaim::reclaim(&data_dir, &transcribe, &devices, &confirmed, samples.as_ref(), &selected))
            .await
            .map_err(|_| "local_space_unavailable".to_string())?
    }

    pub fn set_enabled(&self, enabled: bool) {
        let previous = self.shared.enabled.swap(enabled, Ordering::SeqCst);
        if enabled && !previous {
            self.shared.manual_retry.store(true, Ordering::SeqCst);
        }
        self.wake();
    }

    /// Pause / resume / quit changed something: look again now.
    pub fn wake(&self) {
        let _ = self.tx.send(Msg::Wake);
    }

    /// The computer goes to sleep (`true`) or woke up.
    pub fn sleep(&self, begins: bool) {
        let _ = self.tx.send(Msg::Sleep(begins));
    }

    pub fn wake_sync(&self) {
        self.sync_wake.notify_one();
    }

    pub fn set_microphone(&self, setting: &str) -> Result<(), String> {
        if !valid_setting(setting) {
            return Err("invalid_microphone".into());
        }
        save_microphone_setting(&self.data_dir, setting).map_err(|_| "microphone_save_failed".to_string())?;
        *self.shared.microphone.lock().unwrap() = normalize_microphone_setting(setting).to_string();
        self.wake();
        Ok(())
    }

    pub fn microphones(&self) -> MicrophoneList {
        let setting = self.shared.microphone.lock().unwrap().clone();
        match self.host.microphones() {
            Ok((devices, _)) => MicrophoneList { setting, devices, listed: true },
            Err(_) => MicrophoneList { setting, devices: Vec::new(), listed: false },
        }
    }

    /// Ends the recording (closing any conversation in progress) and waits for the thread.
    pub fn shutdown(&self) {
        let _ = self.tx.send(Msg::Shutdown);
        if let Some(thread) = self.thread.lock().unwrap().take() {
            let _ = thread.join();
        }
    }
}

// ---------------------------------------------------------------------- commands

pub(crate) async fn audio_microphones(state: tauri::State<'_, Arc<crate::AppState>>) -> Result<MicrophoneList, String> {
    let audio = Arc::clone(&state.audio);
    tokio::task::spawn_blocking(move || audio.microphones()).await.map_err(|_| "microphones_unavailable".to_string())
}

pub(crate) fn audio_set_microphone(state: tauri::State<'_, Arc<crate::AppState>>, setting: String) -> Result<(), String> {
    state.audio.set_microphone(&setting)
}

/// Opens Windows "Privacy & security › Microphone".
pub(crate) fn audio_open_microphone_settings() -> Result<(), String> {
    crate::shell::open("ms-settings:privacy-microphone").then_some(()).ok_or_else(|| "cannot_open_settings".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn microphone_setting_roundtrips_and_rejects_junk() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load_microphone_setting(dir.path()), "builtin");
        save_microphone_setting(dir.path(), "system").unwrap();
        assert_eq!(load_microphone_setting(dir.path()), "system");
        save_microphone_setting(dir.path(), "{0.0.1.00000000}.{abc}").unwrap();
        assert_eq!(load_microphone_setting(dir.path()), "{0.0.1.00000000}.{abc}");
        std::fs::write(dir.path().join(SETTINGS_FILE), r#"{"microphone":"auto"}"#).unwrap();
        assert_eq!(load_microphone_setting(dir.path()), "auto");
        save_microphone_setting(dir.path(), "auto").unwrap();
        assert_eq!(load_microphone_setting(dir.path()), "builtin");
        std::fs::write(dir.path().join(SETTINGS_FILE), r#"{"microphone":""}"#).unwrap();
        assert_eq!(load_microphone_setting(dir.path()), "builtin");
        std::fs::write(dir.path().join(SETTINGS_FILE), "not json").unwrap();
        assert_eq!(load_microphone_setting(dir.path()), "builtin");
        assert!(!valid_setting("a\nb"));
        assert!(!valid_setting(&"x".repeat(300)));
    }

    #[test]
    fn native_voice_samples_use_only_the_host_for_audio_access() {
        let app: serde_json::Value = serde_json::from_str(include_str!("../../../nsh.json")).unwrap();
        let capabilities = &app["capabilities"];
        // The host streams decrypted samples from memory. NSH's audio
        // sources can stage blobs in a temporary file.
        assert_eq!(capabilities["host"], serde_json::json!(["invoke"]));
        assert!(capabilities.get("audio").is_none());
        // Imported movies are the only exception. The URL is a short-lived
        // per-item lease. It cannot open voice samples or other Hub routes.
        assert_eq!(capabilities["network"], serde_json::json!({
            "http": [{"host":"127.0.0.1","scheme":"http","methods":["GET","HEAD"],"pathPrefix":"/v1/media/preview/"}]
        }));
        assert!(capabilities.get("fs").is_none());
    }
}
