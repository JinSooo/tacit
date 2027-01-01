use crate::transcribe::{
    cloud,
    quality::{self, Mode, Quality, Settings},
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

const FAILED: &str = "transcription_settings_failed";
const PREPARE_FAILED: &str = "transcription_model_unavailable";
const CANCELLED: &str = "transcription_cancelled";
static DOWNLOAD: Mutex<Option<watch::Sender<bool>>> = Mutex::new(None);

struct Download;

/// Keep a quality switch from starting between the final model check and removal.
pub(super) fn while_idle<T>(run: impl FnOnce() -> T) -> Option<T> {
    let slot = DOWNLOAD.try_lock().ok()?;
    slot.is_none().then(run)
}

impl Download {
    fn begin() -> Result<(Self, watch::Receiver<bool>), &'static str> {
        let mut slot = DOWNLOAD.lock().unwrap();
        if slot.is_some() {
            return Err(PREPARE_FAILED);
        }
        let (tx, rx) = watch::channel(false);
        *slot = Some(tx);
        Ok((Self, rx))
    }
}

impl Drop for Download {
    fn drop(&mut self) {
        DOWNLOAD.lock().unwrap().take();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TranscriptionStatus {
    settings: Settings,
    qualities: Vec<Quality>,
    installed: Vec<Quality>,
    has_key: bool,
    key_unavailable: bool,
    can_test: bool,
}

fn status(paths: &crate::config::AppPaths) -> TranscriptionStatus {
    let settings = Settings::load(&paths.data_dir);
    let models = paths.data_dir.join("models");
    let mut qualities = vec![Quality::Fast];
    if quality::library_path().is_some_and(|path| path.is_file()) {
        qualities.extend([Quality::Precise, Quality::High]);
    }
    let installed = qualities
        .iter()
        .copied()
        .filter(|&q| q == Quality::Fast || q.installed(&models).is_some())
        .collect();
    let key = if settings.mode == Mode::Cloud && cloud::preset(&settings.preset).is_some() {
        cloud::read_key(&paths.data_dir, &settings.preset).map(|value| value.is_some())
    } else {
        Ok(false)
    };
    let can_test = matches!(key, Ok(true)) && cloud::Endpoint::from_settings(&settings).is_some();
    TranscriptionStatus {
        settings,
        qualities,
        installed,
        has_key: matches!(key, Ok(true)),
        key_unavailable: key.is_err(),
        can_test,
    }
}

pub(crate) async fn audio_transcription_status(state: tauri::State<'_, Arc<crate::AppState>>) -> Result<TranscriptionStatus, String> {
    let paths = state.paths.clone();
    tokio::task::spawn_blocking(move || status(&paths)).await.map_err(|_| FAILED.into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsUpdate {
    mode: Mode,
    preset: String,
    #[serde(rename = "workspaceID")]
    workspace_id: String,
    #[serde(rename = "baseURL")]
    base_url: String,
    model: String,
}

pub(crate) async fn audio_transcription_save(
    state: tauri::State<'_, Arc<crate::AppState>>,
    update: SettingsUpdate,
) -> Result<TranscriptionStatus, String> {
    let _guard = state.settings_write_lock.lock().await;
    if cloud::preset(&update.preset).is_none() || [&update.workspace_id, &update.base_url, &update.model].iter().any(|v| v.len() > 2048) {
        return Err(FAILED.into());
    }
    let paths = state.paths.clone();
    tokio::task::spawn_blocking(move || {
        let old = Settings::load(&paths.data_dir);
        Settings {
            mode: update.mode,
            preset: update.preset,
            workspace_id: update.workspace_id,
            base_url: update.base_url,
            model: update.model,
            quality: old.quality,
        }
        .save(&paths.data_dir)
        .map_err(|_| FAILED)?;
        Ok(status(&paths))
    })
    .await
    .map_err(|_| FAILED)?
}

pub(crate) async fn audio_transcription_key(
    state: tauri::State<'_, Arc<crate::AppState>>,
    preset: String,
    key: Option<String>,
) -> Result<TranscriptionStatus, String> {
    let _guard = state.settings_write_lock.lock().await;
    let paths = state.paths.clone();
    tokio::task::spawn_blocking(move || {
        cloud::update_key(&paths.data_dir, &preset, key.as_deref()).map_err(|_| "transcription_key_failed")?;
        Ok(status(&paths))
    })
    .await
    .map_err(|_| FAILED)?
}

pub(crate) async fn audio_transcription_test(state: tauri::State<'_, Arc<crate::AppState>>) -> Result<(), String> {
    let dir = state.paths.data_dir.clone();
    let (endpoint, key) = tokio::task::spawn_blocking(move || {
        let settings = Settings::load(&dir);
        let endpoint = cloud::Endpoint::from_settings(&settings).ok_or("response")?;
        let key = cloud::read_key(&dir, &settings.preset).ok().flatten().ok_or("key")?;
        Ok::<_, &str>((endpoint, key))
    })
    .await
    .map_err(|_| FAILED)??;
    let client = cloud::client().map_err(|err| err.code())?;
    endpoint
        .recognize(&client, &vec![0.0; 16_000], &key)
        .await
        .map(|_| ())
        .map_err(|err| err.code().into())
}

pub(crate) fn audio_transcription_cancel() {
    if let Some(job) = DOWNLOAD.lock().unwrap().as_ref() {
        job.send_replace(true);
    }
}

pub(crate) async fn audio_transcription_quality(
    state: tauri::State<'_, Arc<crate::AppState>>,
    quality: Quality,
    allow_download: bool,
) -> Result<TranscriptionStatus, String> {
    let (_job, mut cancel) = Download::begin()?;
    let paths = &state.paths;
    let before = Settings::load(&paths.data_dir);
    if before.mode != Mode::Local {
        return Err(FAILED.into());
    }
    if quality != Quality::Fast {
        super::models::prepare_transcription(
            paths, quality, allow_download, &mut cancel, &mut state.shutdown_tx.subscribe(),
        ).await?;
    }
    let _settings = state.settings_write_lock.lock().await;
    let _cancel_guard = DOWNLOAD.lock().unwrap();
    if *cancel.borrow() {
        return Err(CANCELLED.into());
    }
    let mut next = Settings::load(&paths.data_dir);
    if next != before {
        return Err(CANCELLED.into());
    }
    next.quality = Some(quality.name().into());
    next.save(&paths.data_dir).map_err(|_| FAILED)?;
    Ok(status(paths))
}
