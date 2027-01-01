//! UI bridge for one-off, local re-transcription of an existing conversation.
use crate::operation_trace::Destination;
use crate::transcribe::{
    self, launcher,
    quality::{self, Quality},
    relisten, worker,
};
use crate::AppState;
use serde::Serialize;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const FAILED: &str = "refinement_failed";
const BUSY: &str = "refinement_busy";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RefinementOptions {
    scope: String,
    available_roots: Vec<String>,
    qualities: Vec<RefinementQuality>,
}

#[derive(Serialize)]
pub(crate) struct RefinementQuality {
    quality: Quality,
    installed: bool,
    bytes: u64,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Preparing,
    Transcribing,
    Finished,
    Partial,
    Failed,
}

#[derive(Clone, Serialize)]
pub(crate) struct RefinementState {
    phase: Phase,
    error: Option<&'static str>,
}

#[derive(Default)]
pub(super) struct RefinementJob(Mutex<Option<(String, RefinementState)>>);

impl RefinementJob {
    pub(super) fn pending(&self) -> bool {
        self.0.lock().unwrap().as_ref()
            .is_some_and(|(_, status)| matches!(status.phase, Phase::Preparing | Phase::Transcribing))
    }

    fn start(&self) -> Result<String, &'static str> {
        let mut job = self.0.lock().unwrap();
        if job
            .as_ref()
            .is_some_and(|(_, status)| matches!(status.phase, Phase::Preparing | Phase::Transcribing))
        {
            return Err(BUSY);
        }
        let id = super::logic::ulid();
        *job = Some((
            id.clone(),
            RefinementState {
                phase: Phase::Preparing,
                error: None,
            },
        ));
        Ok(id)
    }

    fn set(&self, phase: Phase, error: Option<&'static str>) {
        if let Some((_, status)) = self.0.lock().unwrap().as_mut() {
            *status = RefinementState { phase, error };
        }
    }

    fn state(&self, id: &str) -> Option<RefinementState> {
        let job = self.0.lock().unwrap();
        job.as_ref().filter(|(current, _)| current == id).map(|(_, status)| status.clone())
    }
}

async fn destination(state: &AppState) -> Result<(Option<Arc<crate::device::session::DeviceSession>>, Option<u16>), &'static str> {
    if state.remote.is_remote().await {
        let session = state.remote.session().await.ok_or(FAILED)?;
        if session.is_frozen().await {
            return Err(FAILED);
        }
        Ok((Some(session), None))
    } else {
        Ok((None, Some(state.hub.ready_port().ok_or(FAILED)?)))
    }
}

pub(crate) async fn audio_refinement_options(state: tauri::State<'_, Arc<AppState>>, roots: Vec<String>) -> Result<RefinementOptions, String> {
    if !transcribe::valid_refinement_roots(&roots) {
        return Err(FAILED.into());
    }
    let (_route_lock, route) = state.remote.audio_cleanup_route().await.map_err(|_| FAILED)?;
    let mut options = RefinementOptions {
        scope: route.scope,
        available_roots: Vec::new(),
        qualities: Vec::new(),
    };
    if !quality::library_path().is_some_and(|path| path.is_file()) {
        return Ok(options);
    }
    let dir = state.paths.data_dir.clone();
    let (session, port) = destination(state.inner()).await?;
    let hub = match (session, port) {
        (Some(session), _) => Destination::Remote(session),
        (None, Some(port)) => Destination::local(&dir, port).ok_or(FAILED)?,
        _ => return Err(FAILED.into()),
    };
    if Some(hub.device().await.as_str()) != route.device.as_deref() {
        return Err(FAILED.into());
    }
    let timeout = Duration::from_secs(20);
    let (code, reply) = hub
        .send(
            "audio.sync",
            "/v1/audio/sync?conversation_relisten=1",
            json!({ "conversation_relisten": 1 }),
            timeout,
        )
        .await
        .map_err(|_| FAILED)?;
    if code != 200 {
        return Err(FAILED.into());
    }
    let sync = worker::parse_sync(&reply).map_err(|_| FAILED)?;
    if !sync.relisten {
        return Ok(options);
    }
    let store_dir = dir.clone();
    let candidates = tokio::task::spawn_blocking(move || {
        let store = super::store::AudioStore::open_existing(&store_dir).ok().flatten()?;
        let originals = store
            .conversations()
            .ok()?
            .conversations
            .into_iter()
            .filter_map(|meta| {
                if store.cut_fenced(&meta) || !roots.contains(&meta.id)
                    || meta.status != super::logic::AudioStatus::Done
                    || !super::recovery::allowed_by_policy(&sync, &meta)
                {
                    return None;
                }
                (meta.removing_original_audio != Some(true)).then_some(meta)
            })
            .collect::<Vec<_>>();
        let fragments = crate::segment_cut::fragment_roots(&store, &roots).into_iter().filter(|(meta, part)| {
            meta.removing_original_audio != Some(true) && super::recovery::allowed_by_policy(&sync, meta)
                && !sync.delete_conversations.contains(&part.reference)
        }).collect::<Vec<_>>();
        Some((store, originals, fragments))
    })
    .await
    .map_err(|_| FAILED)?;

    let Some((store, originals, fragments)) = candidates else { return Ok(options) };
    for (id, original) in originals.into_iter().map(|meta| (meta.id.clone(), Ok(meta))).chain(
        fragments.into_iter().map(|(meta, part)| (part.record.clone(), Err((meta, part)))),
    ) {
        let result = hub
            .send(
                "conversation.relisten.members",
                "/v1/audio/conversation-relisten/members",
                json!({ "record_id": id }),
                timeout,
            )
            .await;
        if let Ok((200, reply)) = result {
            let supported = serde_json::from_value(reply).is_ok_and(|details| match &original {
                Ok(meta) => relisten::original_index(&store, meta, route.device.as_deref().unwrap_or_default(), &details).is_some(),
                Err((meta, part)) => relisten::fragment_index(part, &details).is_some_and(|index| index.has_originals(&store, meta)),
            });
            if supported { options.available_roots.push(id); }
        }
    }
    if !options.available_roots.is_empty() {
        options.qualities = [Quality::Precise, Quality::High]
            .into_iter()
            .filter_map(|quality| {
                let model = quality.model()?;
                Some(RefinementQuality {
                    quality,
                    installed: quality.installed(&dir.join("models")).is_some(),
                    bytes: model.files.iter().map(|f| f.bytes).sum(),
                })
            })
            .collect();
    }
    Ok(options)
}

pub(crate) async fn audio_refinement_start(
    state: tauri::State<'_, Arc<AppState>>,
    scope: String,
    roots: Vec<String>,
    quality: Quality,
    allow_download: bool,
) -> Result<String, String> {
    if quality == Quality::Fast || !transcribe::valid_refinement_roots(&roots) || !quality::library_path().is_some_and(|path| path.is_file()) {
        return Err(FAILED.into());
    }
    let (_route_lock, route) = state.remote.audio_cleanup_route().await.map_err(|_| FAILED)?;
    if scope != route.scope {
        return Err(FAILED.into());
    }
    // Preparation can run while the automatic worker is finishing. Manual recovery shares the job guard.
    let _available = state.audio.recovery_request.try_lock().map_err(|_| BUSY)?;
    let id = state.audio.refinement_job.start()?;
    drop(_available);
    let app = Arc::clone(state.inner());
    tauri::async_runtime::spawn(async move {
        match refine(&app, route, roots, quality, allow_download).await {
            Ok(false) => app.audio.refinement_job.set(Phase::Finished, None),
            Ok(true) => app.audio.refinement_job.set(Phase::Partial, None),
            Err(code) => app.audio.refinement_job.set(Phase::Failed, Some(code)),
        }
    });
    Ok(id)
}

async fn refine(
    app: &AppState,
    route: crate::device::switch::AudioCleanupRoute,
    roots: Vec<String>,
    quality: Quality,
    allow_download: bool,
) -> Result<bool, &'static str> {
    let _request = app.audio.recovery_request.try_lock().map_err(|_| BUSY)?;
    let mut shutdown = app.shutdown_tx.subscribe();
    let (_running, mut cancel) = tokio::sync::watch::channel(false);
    super::models::prepare_transcription(&app.paths, quality, allow_download, &mut cancel, &mut shutdown)
        .await
        .map_err(|code| if code == super::models::DOWNLOAD_REQUIRED { code } else { FAILED })?;
    let transcribe = &app.audio.transcribe;
    let _worker = transcribe.try_acquire_worker().ok_or(BUSY)?;
    let (route_lock, current) = app.remote.audio_cleanup_route().await.map_err(|_| FAILED)?;
    let _audio_job = app.remote.try_audio_job().ok_or(BUSY)?;
    if current != route {
        return Err(FAILED);
    }
    if launcher::WorkerLock::is_locked(&app.paths.data_dir) {
        return Err(BUSY);
    }
    let (session, port) = destination(app).await?;
    drop(route_lock);
    app.audio.refinement_job.set(Phase::Transcribing, None);
    let request = format!("{},{}", quality.name(), roots.join(","));
    let result = launcher::launch_refinement(
        &app.paths.data_dir, &app.uploader.journal, session, port, &mut shutdown, &request, &app.audio.shared.worker_launch_failed,
    ).await;
    transcribe.conversation_closed();
    app.audio.wake_sync();
    result
}

pub(crate) fn audio_refinement_state(state: tauri::State<'_, Arc<AppState>>, operation_id: String) -> Option<RefinementState> {
    state.audio.refinement_job.state(&operation_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_refinement_cannot_replace_a_running_operation() {
        let job = RefinementJob::default();
        let first = job.start().unwrap();
        assert!(matches!(job.state(&first).unwrap().phase, Phase::Preparing));
        assert_eq!(job.start(), Err(BUSY));
        job.set(Phase::Transcribing, None);
        assert_eq!(job.start(), Err(BUSY));
        job.set(Phase::Partial, None);
        assert!(matches!(job.state(&first).unwrap().phase, Phase::Partial));
        let second = job.start().unwrap();
        assert!(job.state(&first).is_none());
        assert!(matches!(job.state(&second).unwrap().phase, Phase::Preparing));
    }
}
