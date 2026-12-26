use super::logic::{
    parse_time, should_delete, valid_id, AudioMetadata, AudioSegment, AudioStatus, Track,
};
use super::store::{AudioStore, RecoveryListingCache, StoreError};
use crate::transcribe::{
    launcher, whisper,
    worker::{parse_sync, HttpHub, Hub, Sync},
    VoiceSample,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const REQUEST_FILE: &str = "retry.json";
const EXPIRED: &str = "recovery_expired";
const UNAVAILABLE: &str = "recovery_unavailable";
const BUSY: &str = "recovery_busy";

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Clip {
    pub segment: AudioSegment,
    fingerprint: String,
}

#[derive(Serialize)]
pub(crate) struct Recording {
    id: String,
    start: String,
    end: String,
    reason: AudioStatus,
    version: String,
    clips: Vec<Clip>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Selection {
    id: String,
    start: String,
    version: String,
    clips: Vec<Clip>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Request {
    pub selection: Selection,
    pub nonce: String,
}

pub(crate) struct Resolved {
    pub original: AudioMetadata,
    pub context: AudioMetadata,
    pub selected: HashMap<String, Clip>,
}

#[derive(Default, Serialize)]
pub(crate) struct RecoveryDay {
    scope: String,
    recordings: Vec<Recording>,
    meetings: Vec<PendingMeeting>,
    expiring: Vec<ExpiringRecording>,
}

#[derive(Serialize)]
struct ExpiringRecording {
    recording: Recording,
    /// Unix milliseconds, for the local clock in the viewer.
    deadline: f64,
}

struct ListingPolicy<'a> {
    now: f64,
    days: u32,
    live: Option<&'a Sync>,
    keep_pending: bool,
}

#[derive(Serialize)]
struct PendingMeeting {
    id: String,
    start: String,
    end: Option<String>,
    phase: &'static str,
}

fn meeting_phase(meta: &AudioMetadata) -> Option<&'static str> {
    if meta.removing_original_audio == Some(true) || meta.segments.is_empty() || !meta.has_meeting_context() {
        return None;
    }
    match meta.status {
        AudioStatus::Open => Some("recording"),
        AudioStatus::Closed | AudioStatus::WaitingMe => Some("pending"),
        AudioStatus::Failed if meta.attempts.unwrap_or(0) < 3 => Some("retry"),
        AudioStatus::Failed => Some("failed"),
        AudioStatus::Skipped | AudioStatus::Done => None,
    }
}

fn fingerprint(bytes: &[u8]) -> String {
    crate::device::envelope::encode_base64url(&Sha256::digest(bytes))
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64())
}

fn retained_until(sync: &Sync, end: f64) -> bool {
    sync.purge_before.is_none_or(|purge| end >= purge)
        && (sync.retention_days == 0 || end >= now() - f64::from(sync.retention_days) * 86_400.0)
}

pub(crate) fn allowed_by_policy(sync: &Sync, meta: &AudioMetadata) -> bool {
    !sync.delete_conversations.contains(&meta.id)
        && meta
            .t_end
            .as_deref()
            .and_then(parse_time)
            .is_some_and(|end| retained_until(sync, end))
}

fn retained(store: &AudioStore, meta: &AudioMetadata) -> HashMap<String, String> {
    meta.segments
        .iter()
        .filter_map(|segment| {
            let (hash, _) = store.recovery_segment(meta, &segment.file).ok()?;
            Some((segment.file.clone(), hash))
        })
        .collect()
}

pub(crate) fn read_exact(
    store: &AudioStore,
    meta: &AudioMetadata,
    clip: &Clip,
) -> Result<Vec<f32>, String> {
    let (hash, samples) = store
        .recovery_segment(meta, &clip.segment.file)
        .map_err(|_| EXPIRED)?;
    if hash != clip.fingerprint {
        return Err(EXPIRED.into());
    }
    Ok(samples)
}

fn overlaps(clip: &AudioSegment, other: &AudioSegment) -> bool {
    parse_time(&clip.t_start) < other.coverage_end() && parse_time(&other.t_start) < clip.coverage_end()
}

fn eligible<'a>(
    meta: &'a AudioMetadata,
    retained: &HashMap<String, String>,
) -> Vec<&'a AudioSegment> {
    let missing_system: Vec<_> = meta
        .segments
        .iter()
        .filter(|clip| clip.track == Track::Sys && !retained.contains_key(&clip.file))
        .collect();
    meta.segments
        .iter()
        .filter(|clip| {
            if !retained.contains_key(&clip.file) || (clip.track == Track::Sys && !meta.segment_in_meeting(clip)) {
                return false;
            }
            // A missing overlapping system track would let its microphone echo pass as speech.
            clip.track != Track::Mic
                || !missing_system.iter().any(|sys| overlaps(clip, sys))
        })
        .collect()
}

fn scan_day(
    store: &AudioStore,
    from: f64,
    to: f64,
    policy: ListingPolicy<'_>,
    cache: &mut RecoveryListingCache,
) -> Result<RecoveryDay, StoreError> {
    // Keep the last scan only, and never reuse verification performed with another audio key.
    let mut prior = std::mem::take(cache);
    cache.key_fingerprint = fingerprint(store.key());
    if prior.key_fingerprint != cache.key_fingerprint {
        prior = RecoveryListingCache::default();
    }
    let mut result = RecoveryDay::default();
    let days = policy.live.map_or(policy.days, |sync| sync.retention_days);
    let lifetime = f64::from(days) * 86_400.0;
    let cutoff = policy.now - lifetime;
    let window = (policy.live.is_some() && !policy.keep_pending && days > 0 && from <= policy.now && policy.now < to)
        .then_some((cutoff, cutoff + if days == 1 { 21_600.0 } else { 86_400.0 }));
    cache.metadata = std::mem::take(&mut prior.metadata);
    for meta in store.conversations_in_range(from, to, window, &mut cache.metadata)?.conversations {
        let Some(start) = parse_time(&meta.t_start).filter(|&start| start < to) else { continue };
        if policy.live.is_some_and(|sync| sync.delete_conversations.contains(&meta.id)) { continue; }
        let end = meta.t_end.as_deref().and_then(parse_time);
        let meeting = meeting_phase(&meta).filter(|_| end.unwrap_or(policy.now) >= from);
        let earlier = start < from;
        let deadline = end.filter(|&at| earlier && meta.status == AudioStatus::Failed
            && window.is_some_and(|(low, high)| at > low && at <= high)).map(|at| (at + lifetime) * 1000.0);
        let recoverable = (!earlier || deadline.is_some()) && meta.can_recover_recording()
            && !should_delete(&meta, policy.now, days, policy.live.and_then(|sync| sync.purge_before), false);
        if (!recoverable && meeting.is_none()) || store.cut_fenced(&meta) { continue; }
        if let Some(phase) = meeting {
            result.meetings.push(PendingMeeting {
                id: meta.id.clone(), start: meta.t_start.clone(), end: meta.t_end.clone(), phase,
            });
        }
        if !recoverable { continue; }
        let Ok(dir) = store.directory(&meta) else { continue };
        let present = meta
            .segments
            .iter()
            .filter_map(|segment| {
                let hash = store
                    .listing_recovery_fingerprint(dir.join(&segment.file), &prior, cache)
                    .ok()?;
                Some((segment.file.clone(), hash))
            })
            .collect();
        let mut clips: Vec<_> = eligible(&meta, &present)
            .into_iter()
            .map(|segment| Clip {
                segment: segment.clone(),
                fingerprint: present[&segment.file].clone(),
            })
            .collect();
        clips.sort_by(|left, right| {
            parse_time(&left.segment.t_start)
                .partial_cmp(&parse_time(&right.segment.t_start))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| left.segment.file.cmp(&right.segment.file))
        });
        if !clips.is_empty() {
            let recording = Recording {
                id: meta.id.clone(),
                start: meta.t_start.clone(),
                end: meta.t_end.clone().unwrap_or_default(),
                reason: meta.status,
                version: fingerprint(&meta.encoded()?),
                clips,
            };
            if let Some(deadline) = deadline {
                result.expiring.push(ExpiringRecording { recording, deadline });
            } else {
                result.recordings.push(recording);
            }
        }
    }
    result.recordings.sort_by(|a, b| {
        parse_time(&a.start)
            .partial_cmp(&parse_time(&b.start))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    result.expiring.sort_by(|a, b| a.deadline.total_cmp(&b.deadline).then_with(|| a.recording.id.cmp(&b.recording.id)));
    Ok(result)
}

fn locate(id: &str, start: &str) -> Result<AudioMetadata, String> {
    let ts = parse_time(start).ok_or(EXPIRED)?;
    if !valid_id(id) {
        return Err(EXPIRED.into());
    }
    let mut meta = AudioMetadata::with_id(id.into(), ts);
    meta.t_start = start.into();
    Ok(meta)
}

impl Request {
    pub(crate) fn locator(&self) -> String {
        format!(
            "{}/{}/{}",
            self.selection.start, self.selection.id, self.nonce
        )
    }

    pub(crate) fn take(store: &AudioStore, locator: &str) -> Result<Self, String> {
        let parts: Vec<_> = locator.split('/').collect();
        let [start, id, _] = parts.as_slice() else {
            return Err(EXPIRED.into());
        };
        let path = locate(id, start)?;
        let bytes = store
            .read_private(&path, REQUEST_FILE)
            .map_err(|_| EXPIRED)?
            .ok_or(EXPIRED)?;
        let request: Request = serde_json::from_slice(&bytes).map_err(|_| EXPIRED)?;
        if request.locator() != locator {
            return Err(EXPIRED.into());
        }
        std::fs::remove_file(
            store
                .directory(&path)
                .map_err(|_| EXPIRED)?
                .join(REQUEST_FILE),
        )
        .map_err(|_| UNAVAILABLE)?;
        Ok(request)
    }
}

fn selection_metadata(store: &AudioStore, selection: &Selection) -> Result<AudioMetadata, String> {
    let path = locate(&selection.id, &selection.start)?;
    let original = store
        .read_metadata(&store.directory(&path).map_err(|_| EXPIRED)?)
        .map_err(|_| EXPIRED)?;
    if store.cut_fenced(&original) { return Err(BUSY.into()); }
    if !original.can_recover_recording()
        || fingerprint(&original.encoded().map_err(|_| EXPIRED)?) != selection.version
        || selection.clips.is_empty()
    {
        return Err(EXPIRED.into());
    }
    let requested: HashSet<_> = selection
        .clips
        .iter()
        .map(|clip| clip.segment.file.as_str())
        .collect();
    if requested.len() != selection.clips.len() {
        return Err(EXPIRED.into());
    }
    Ok(original)
}

fn resolve_playback(store: &AudioStore, selection: &Selection, policy: &Sync) -> Result<Vec<f32>, String> {
    let [clip] = selection.clips.as_slice() else { return Err(EXPIRED.into()) };
    let meta = selection_metadata(store, selection)?;
    if !allowed_by_policy(policy, &meta) || !meta.segments.contains(&clip.segment)
        || (clip.segment.track == Track::Sys && !meta.segment_in_meeting(&clip.segment))
        || (clip.segment.track == Track::Mic && meta.segments.iter().any(|sys| {
            sys.track == Track::Sys && overlaps(&clip.segment, sys) && !store.has_segment(&meta, &sys.file)
        }))
    {
        return Err(EXPIRED.into());
    }
    read_exact(store, &meta, clip)
}

pub(crate) fn resolve(store: &AudioStore, selection: &Selection) -> Result<Resolved, String> {
    let original = selection_metadata(store, selection)?;
    let present = retained(store, &original);
    let allowed = eligible(&original, &present);
    if selection.clips.iter().any(|clip| {
        !allowed.contains(&&clip.segment)
            || present.get(&clip.segment.file) != Some(&clip.fingerprint)
    }) {
        return Err(EXPIRED.into());
    }
    let mut context = original.clone();
    context
        .segments
        .retain(|clip| present.contains_key(&clip.file));
    let selected = selection
        .clips
        .iter()
        .map(|clip| (clip.segment.file.clone(), clip.clone()))
        .collect();
    Ok(Resolved {
        original,
        context,
        selected,
    })
}

#[tauri::command]
pub(crate) async fn audio_recovery_day(
    state: tauri::State<'_, Arc<crate::AppState>>,
    from: String,
    to: String,
) -> Result<RecoveryDay, String> {
    let (from, to) = (
        parse_time(&from).ok_or(UNAVAILABLE)?,
        parse_time(&to).ok_or(UNAVAILABLE)?,
    );
    if to <= from || to - from > 27.0 * 3600.0 {
        return Err(UNAVAILABLE.into());
    }
    let (route_lock, route) = state
        .remote
        .audio_cleanup_route()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let directory = state.paths.data_dir.clone();
    let audio = Arc::clone(&state.audio);
    let Some(device) = route.device.as_deref() else {
        return Ok(RecoveryDay { scope: route.scope, ..Default::default() });
    };
    let keep_pending = state.remote.is_remote().await;
    let at = now();
    // Only a live local policy may justify a warning. Ask once per day refresh,
    // before choosing older directories, and never contact a remote just for this.
    let check_expiry = !keep_pending && from <= at && at < to && directory.join("audio").is_dir();
    let (route_lock, live) = if check_expiry {
        // An unresponsive policy endpoint must not hold up a backend switch. Pin the
        // request to the local service and check the binding again before touching files.
        drop(route_lock);
        let live = local_recovery_policy(state.inner(), device).await.ok();
        let (lock, current) = state.remote.audio_cleanup_route().await.map_err(|_| UNAVAILABLE)?;
        if current != route { return Err(EXPIRED.into()); }
        (lock, live)
    } else {
        (route_lock, None)
    };
    let mut result = tokio::task::spawn_blocking(move || {
        let mut cache = audio.recovery_listing.lock().unwrap();
        let Some(store) = AudioStore::open_existing(&directory)? else {
            *cache = RecoveryListingCache::default();
            return Ok(RecoveryDay::default());
        };
        let days = super::sync::load_retention(AudioStore::state_dir(&directory, store.root())).unwrap_or(7);
        scan_day(&store, from, to, ListingPolicy { now: now(), days, live: live.as_ref(), keep_pending }, &mut cache)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
    .map_err(|_| UNAVAILABLE)?;
    if !check_expiry && (!result.recordings.is_empty() || !result.meetings.is_empty()) {
        drop(route_lock);
        if let Ok(policy) = recovery_policy(state.inner(), device).await {
            result.meetings.retain(|meeting| !policy.delete_conversations.contains(&meeting.id));
            result.recordings.retain(|recording| {
                !policy.delete_conversations.contains(&recording.id)
                    && parse_time(&recording.end).is_some_and(|end| retained_until(&policy, end))
            });
        }
        let (_lock, current) = state.remote.audio_cleanup_route().await.map_err(|_| UNAVAILABLE)?;
        if current != route { return Err(EXPIRED.into()); }
    }
    result.scope = route.scope;
    Ok(result)
}

async fn local_recovery_policy(state: &crate::AppState, device: &str) -> Result<Sync, String> {
    let port = state.hub.ready_port().ok_or(UNAVAILABLE)?;
    let token = crate::config::read_token(&state.paths.data_dir).ok_or(UNAVAILABLE)?;
    let hub = HttpHub::new(&format!("http://127.0.0.1:{port}"), token).map_err(|_| UNAVAILABLE)?;
    let value = hub.get(&format!("/v1/audio/sync?device={device}")).await.map_err(|_| UNAVAILABLE)?;
    parse_sync(&value).map_err(|_| UNAVAILABLE.into())
}

async fn recovery_policy(state: &crate::AppState, device: &str) -> Result<Sync, String> {
    if !state.remote.is_remote().await { return local_recovery_policy(state, device).await; }
    let session = state.remote.session().await.ok_or(UNAVAILABLE)?;
    let response = session
        .send("audio.sync", serde_json::json!({}), Duration::from_secs(20))
        .await
        .map_err(|_| UNAVAILABLE)?;
    if response.status != 200 { return Err(UNAVAILABLE.into()); }
    parse_sync(&response.body).map_err(|_| UNAVAILABLE.into())
}

#[tauri::command]
pub(crate) async fn audio_recovery_play(
    state: tauri::State<'_, Arc<crate::AppState>>,
    scope: String,
    selection: Selection,
) -> Result<VoiceSample, String> {
    if selection.clips.len() != 1 {
        return Err(EXPIRED.into());
    }
    let (_route_lock, route) = state
        .remote
        .audio_cleanup_route()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if scope != route.scope {
        return Err(EXPIRED.into());
    }
    let policy =
        recovery_policy(state.inner(), route.device.as_deref().ok_or(UNAVAILABLE)?).await?;
    let directory = state.paths.data_dir.clone();
    let transcribe = Arc::clone(&state.audio.transcribe);
    tokio::task::spawn_blocking(move || {
        let Some(store) = AudioStore::open_existing(&directory).map_err(|_| UNAVAILABLE)? else {
            return Err(EXPIRED.into());
        };
        let _lease = transcribe
            .try_acquire_cleanup(Some(&directory))
            .ok_or(BUSY)?;
        let audio = resolve_playback(&store, &selection, &policy)?;
        use base64::Engine;
        Ok(VoiceSample {
            mime: "audio/wav".into(),
            data: base64::engine::general_purpose::STANDARD
                .encode(crate::transcribe::logic::wav(&audio)),
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn audio_recovery_retry(
    state: tauri::State<'_, Arc<crate::AppState>>,
    scope: String,
    selection: Selection,
) -> Result<(), String> {
    // Only manual requests share this guard. Downloading can run alongside automatic ASR and cleanup.
    let _request = state.audio.recovery_request.try_lock().map_err(|_| BUSY)?;
    let (route_lock, route) = state
        .remote
        .audio_cleanup_route()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if scope != route.scope {
        return Err(EXPIRED.into());
    }
    let directory = &state.paths.data_dir;
    let policy = recovery_policy(state.inner(), route.device.as_deref().ok_or(UNAVAILABLE)?).await?;

    let candidate = selection.clone();
    let local_data = directory.clone();
    tokio::task::spawn_blocking(move || {
        let store = AudioStore::open_existing(&local_data).map_err(|_| UNAVAILABLE)?.ok_or(EXPIRED)?;
        let resolved = resolve(&store, &candidate)?;
        if !allowed_by_policy(&policy, &resolved.original) {
            return Err(EXPIRED.into());
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|_| UNAVAILABLE)??;
    drop(route_lock);

    if !whisper::library_path().is_some_and(|path| path.is_file()) {
        return Err("recovery_model_missing_install".into());
    }
    let mut shutdown = state.shutdown_tx.subscribe();
    super::models::prepare_recovery_model(&state.paths, &mut shutdown).await?;

    let transcribe = &state.audio.transcribe;
    let _worker = transcribe.try_acquire_worker().ok_or(BUSY)?;
    let (route_lock, current) = state.remote.audio_cleanup_route().await.map_err(|_| UNAVAILABLE)?;
    let _audio_job = state.remote.try_audio_job().ok_or(BUSY)?;
    if current != route {
        return Err(EXPIRED.into());
    }
    if launcher::WorkerLock::is_locked(directory) {
        return Err(BUSY.into());
    }
    let remote = if state.remote.is_remote().await {
        Some(state.remote.session().await.ok_or(UNAVAILABLE)?)
    } else {
        None
    };
    let port = if remote.is_none() {
        Some(state.hub.ready_port().ok_or(UNAVAILABLE)?)
    } else {
        None
    };
    let path = locate(&selection.id, &selection.start)?;
    let request = Request {
        selection,
        nonce: super::logic::ulid(),
    };
    let locator = request.locator();
    let directory_worker = directory.clone();
    let request_file = tokio::task::spawn_blocking(move || {
        let store = AudioStore::open_existing(&directory_worker)
            .map_err(|_| UNAVAILABLE)?
            .ok_or(EXPIRED)?;
        store
            .write_private(
                &path,
                REQUEST_FILE,
                &serde_json::to_vec(&request).map_err(|_| UNAVAILABLE)?,
            )
            .map_err(|_| EXPIRED)?;
        store
            .directory(&path)
            .map(|p| p.join(REQUEST_FILE))
            .map_err(|_| EXPIRED.to_string())
    })
    .await
    .map_err(|_| UNAVAILABLE)??;
    drop(route_lock);
    // The worker rechecks the exact selection and fetches current retention before reading and saving it.
    let result = launcher::launch_recovery(
        directory,
        &state.uploader.journal,
        remote,
        port,
        &mut shutdown,
        &locator,
        &state.audio.shared.worker_launch_failed,
    )
    .await;
    let _ = std::fs::remove_file(request_file);
    transcribe.conversation_closed();
    state.audio.wake_sync();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{codec, logic::iso};
    use crate::transcribe::worker::{Inference, InferenceError, Recognition, Worker, WorkerError};
    use serde_json::{json, Value};
    use std::sync::Mutex;

    fn scan(store: &AudioStore, from: f64, to: f64, days: u32) -> Result<Vec<Recording>, StoreError> {
        Ok(scan_day(store, from, to, menu(days), &mut RecoveryListingCache::default())?.recordings)
    }

    fn menu(days: u32) -> ListingPolicy<'static> {
        ListingPolicy { now: now(), days, live: None, keep_pending: false }
    }

    struct FakeHub {
        replies: Mutex<Vec<(String, Value)>>,
        deleted: Mutex<Vec<String>>,
        receipt: Value,
    }
    impl Hub for FakeHub {
        async fn get(&self, _: &str) -> Result<Value, WorkerError> {
            Ok(
                json!({ "retention_days": 7, "voiceprint": null, "sample_requests": [],
                "delete_conversations": *self.deleted.lock().unwrap() }),
            )
        }
        async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError> {
            self.replies.lock().unwrap().push((path.into(), body));
            Ok(self.receipt.clone())
        }
    }

    #[derive(Default)]
    struct AutomaticModels {
        calls: usize,
    }
    impl Inference for AutomaticModels {
        fn embedding(&mut self, samples: &[f32]) -> Result<Vec<f32>, InferenceError> {
            let mut result = vec![0.0; 512];
            result[usize::from(samples[0] < 0.0)] = 1.0;
            Ok(result)
        }
        fn transcribe(&mut self, _: &[f32]) -> Result<Recognition, InferenceError> {
            self.calls += 1;
            Ok(Recognition {
                text: "自动转写用的虚构原文".into(),
                confidence: Some(0.9),
                language: Some("zh".into()),
            })
        }
    }

    fn whisper_clip(samples: &[f32]) -> Result<Recognition, InferenceError> {
        let text = if samples[0] < 0.0 { "合成的第一段" } else { "合成的第二段\r\nAtlas\n\n计划\r周五\u{2028}完成" };
        Ok(Recognition { text: text.into(), confidence: None, language: Some("zh".into()) })
    }

    fn conversation(
        store: &AudioStore,
        start: f64,
        meeting: bool,
        exhausted: bool,
    ) -> AudioMetadata {
        let mut meta = AudioMetadata::new(start);
        meta.meeting_apps = if meeting {
            vec!["fictional-meeting.exe".into()]
        } else {
            vec![]
        };
        for (i, track, value) in [
            (0, Track::Mic, -0.2),
            (1, Track::Sys, 0.5),
            (2, Track::Mic, 0.3),
        ] {
            let begin = start + f64::from(i) * 5.0;
            let clip = AudioSegment::new(
                format!("{}-{i:04}.enc", track.prefix()),
                track,
                begin,
                begin + 4.0,
                -20.0,
            );
            store
                .write_segment(
                    &meta,
                    &clip.file,
                    &codec::encode(&vec![value; 64_000]).unwrap(),
                )
                .unwrap();
            meta.segments.push(clip);
        }
        meta.t_end = Some(iso(start + 14.0));
        meta.transition(AudioStatus::Closed, start + 14.0, None)
            .unwrap();
        if exhausted {
            for _ in 0..3 {
                meta.transition(
                    AudioStatus::Failed,
                    start + 14.0,
                    Some("synthetic failure".into()),
                )
                .unwrap();
            }
        } else {
            meta.transition(AudioStatus::Skipped, start + 14.0, None)
                .unwrap();
        }
        store.write_metadata(&meta).unwrap();
        meta
    }

    fn worker(store: AudioStore) -> Worker<FakeHub, AutomaticModels> {
        Worker {
            store,
            hub: FakeHub {
                replies: Mutex::default(),
                deleted: Mutex::default(),
                receipt: json!({ "accepted": 1, "duplicates": 0, "rejected": [] }),
            },
            inference: AutomaticModels::default(),
            device: "win-fixture01".into(),
            report: Box::new(|_| {}),
            peak_memory: || 0,
            uploaded: false,
            remote: false,
            new_recordings_done: || {},
        }
    }

    fn select(recording: &Recording, clips: Vec<Clip>) -> Selection {
        Selection {
            id: recording.id.clone(),
            start: recording.start.clone(),
            version: recording.version.clone(),
            clips,
        }
    }

    fn local_policy(days: u32) -> Sync {
        Sync { retention_days: days, voiceprint: None, sample_requests: vec![], purge_before: None,
            delete_conversations: vec![], relisten: false }
    }

    #[test]
    fn recovery_expiry_matches_desktop_policy() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Case {
            name: String, days: u32, left: f64, show: bool,
            today: Option<bool>, spans_midnight: Option<bool>, past_day: Option<bool>,
            keep_pending: Option<bool>, purge: Option<bool>, deleting: Option<bool>, unavailable: Option<bool>, fenced: Option<bool>,
            status: Option<AudioStatus>, attempts: Option<u32>,
        }
        let cases: Vec<Case> = serde_json::from_str(
            include_str!("../../../../schema/fixtures/recording-recovery-expiry.json")).unwrap();
        let today = parse_time("2026-12-18T00:00:00Z").unwrap();
        for case in cases {
            let temp = tempfile::tempdir().unwrap();
            let store = AudioStore::with_key(temp.path(), [7; 32]).unwrap();
            let at = today + if case.today == Some(true) || case.spans_midnight == Some(true) { 22.0 } else { 12.0 } * 3600.0;
            let from = if case.past_day == Some(true) { today - 86_400.0 } else { today };
            let end = at + case.left - f64::from(case.days) * 86_400.0;
            let start = if case.spans_midnight == Some(true) { today - 120.0 } else { end - 14.0 };
            let mut meta = conversation(&store, start, false, true);
            meta.t_end = Some(iso(end));
            meta.status = case.status.unwrap_or(AudioStatus::Failed);
            meta.attempts = Some(case.attempts.unwrap_or(3));
            store.update_metadata(&meta).unwrap();
            if case.fenced == Some(true) {
                std::fs::write(store.directory(&meta).unwrap().join(crate::segment_cut::STATE), [1]).unwrap();
            }
            let mut sync = local_policy(case.days);
            if case.purge == Some(true) { sync.purge_before = Some(end + 1.0); }
            if case.deleting == Some(true) { sync.delete_conversations.push(meta.id.clone()); }
            let live = (case.unavailable != Some(true)).then_some(&sync);
            let policy = ListingPolicy { now: at, live, days: 7, keep_pending: case.keep_pending.unwrap_or(false) };
            let list = scan_day(&store, from, from + 86_400.0, policy, &mut RecoveryListingCache::default()).unwrap();
            assert_eq!(list.expiring.len(), usize::from(case.show), "{}", case.name);
            if let Some(due) = list.expiring.first() {
                assert_eq!(due.recording.id, meta.id);
                assert_eq!(due.recording.start, meta.t_start);
                assert_eq!(due.deadline, (at + case.left) * 1000.0, "{}", case.name);
            }
            if case.today == Some(true) { assert_eq!(list.recordings[0].id, meta.id); }
        }
    }

    #[test]
    fn recovery_expiry_only_reads_failed_audio_and_withdraws_changed_clips() {
        use super::super::store::{METADATA_READS, RECOVERY_READS};
        let temp = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(temp.path(), [7; 32]).unwrap();
        let today = parse_time("2026-12-18T00:00:00Z").unwrap();
        let at = today + 3600.0;
        let start = at - 29.0 * 86_400.0 - 3600.0;
        let skipped = conversation(&store, start, false, false);
        let audio = codec::encode(&vec![0.2; 64_000]).unwrap();
        for _ in 1..100 {
            let mut meta = skipped.clone();
            meta.id = super::super::logic::ulid();
            meta.segments.truncate(1);
            store.write_segment(&meta, &meta.segments[0].file, &audio).unwrap();
            store.write_metadata(&meta).unwrap();
        }
        let mut failed = conversation(&store, start, false, true);
        let _outside_window = conversation(&store, at - 14.0 * 86_400.0, false, true);
        let mut cache = RecoveryListingCache::default();
        let sync = local_policy(30);
        let mut load = |live| scan_day(&store, today, today + 86_400.0,
            ListingPolicy { now: at, days: 30, live, keep_pending: false }, &mut cache).unwrap();
        RECOVERY_READS.set(0);
        METADATA_READS.set(0);
        assert!(load(None).expiring.is_empty(), "a saved retention is insufficient without authorization");
        assert_eq!(METADATA_READS.get(), 0);
        let first = load(Some(&sync));
        assert!(first.recordings.is_empty());
        assert_eq!(first.expiring.len(), 1);
        assert_eq!(first.expiring[0].recording.id, failed.id);
        assert_eq!(RECOVERY_READS.get(), 3);
        assert_eq!(METADATA_READS.get(), 101);
        assert_eq!(load(Some(&sync)).expiring.len(), 1);
        assert_eq!(RECOVERY_READS.get(), 3);
        assert_eq!(METADATA_READS.get(), 101);
        let row = &first.expiring[0].recording;
        let selection = select(row, vec![row.clips[0].clone()]);
        assert!(resolve(&store, &selection).is_ok());
        let dir = store.directory(&failed).unwrap();
        // Non-meeting system audio alone cannot be rescued.
        std::fs::remove_file(dir.join(&failed.segments[0].file)).unwrap();
        store.write_segment(&failed, &failed.segments[2].file, &[1, 2, 3]).unwrap();
        assert!(load(Some(&sync)).expiring.is_empty());
        store.write_segment(&failed, &failed.segments[2].file, &audio).unwrap();
        assert_eq!(load(Some(&sync)).expiring.len(), 1);
        let file = dir.join("meta.json");
        let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
        failed.finish_recovery(at).unwrap();
        store.update_metadata(&failed).unwrap();
        std::fs::File::options().write(true).open(file).unwrap().set_modified(modified).unwrap();
        assert!(load(Some(&sync)).expiring.is_empty());
    }

    #[test]
    fn only_saved_meeting_speech_shows_progress_across_midnight() {
        let temp = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(temp.path(), [7; 32]).unwrap();
        let start = now() - 120.0;
        let mut meta = conversation(&store, start, true, false);
        let cases: Vec<(AudioStatus, u32, String)> = serde_json::from_str(
            include_str!("../../../../schema/fixtures/meeting-progress.json")).unwrap();
        for (status, attempts, phase) in cases {
            meta.status = status;
            meta.attempts = Some(attempts);
            assert_eq!(meeting_phase(&meta).unwrap_or_default(), phase);
        }
        meta.status = AudioStatus::Closed;
        store.update_metadata(&meta).unwrap();
        let list = scan_day(&store, start + 2.0, now(), menu(7), &mut RecoveryListingCache::default()).unwrap();
        assert!(list.recordings.is_empty());
        assert_eq!(list.meetings.len(), 1);
        assert_eq!(list.meetings[0].id, meta.id);
        meta.meeting_apps.clear();
        assert!(meeting_phase(&meta).is_none());
    }

    #[tokio::test]
    async fn recovery_listing_reuses_fingerprints_across_refreshes() {
        use super::super::store::RECOVERY_READS;
        let temp = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(temp.path(), [7; 32]).unwrap();
        let end = now();
        for index in 1..8 {
            conversation(&store, end - 60.0 * f64::from(index), false, false);
        }
        let mut overlapping = conversation(&store, end - 480.0, false, false);
        overlapping.segments[1].t_start = overlapping.segments[0].t_start.clone();
        overlapping.segments[1].t_end = overlapping.segments[0].t_end.clone();
        store.update_metadata(&overlapping).unwrap();

        RECOVERY_READS.set(0);
        let mut cache = RecoveryListingCache::default();
        let cold = scan_day(&store, end - 600.0, end, menu(7), &mut cache).unwrap().recordings;
        let cold_reads = RECOVERY_READS.get();
        let warm = scan_day(&store, end - 600.0, end, menu(7), &mut cache).unwrap().recordings;
        let warm_reads = RECOVERY_READS.get() - cold_reads;
        eprintln!("Recovery listing fixture: {cold_reads} cold full reads/decodes, {warm_reads} warm full reads/decodes");
        assert_eq!(cold.len(), 8);
        assert_eq!(serde_json::to_value(&cold).unwrap(), serde_json::to_value(&warm).unwrap());
        assert_eq!(cold_reads, 24);
        assert_eq!(warm_reads, 0);

        let row = &warm[0];
        assert_eq!(row.clips.len(), 2);
        assert!(row.clips.iter().all(|clip| clip.segment.track == Track::Mic));
        let clip = &row.clips[0];
        let selection = select(row, vec![clip.clone()]);
        let original = resolve(&store, &selection).unwrap().original;
        let policy = Sync { retention_days: 7, voiceprint: None, sample_requests: vec![], purge_before: None,
            delete_conversations: vec![], relisten: false };
        let before = RECOVERY_READS.get();
        assert!(!resolve_playback(&store, &selection, &policy).unwrap().is_empty());
        assert_eq!(RECOVERY_READS.get() - before, 1);

        let directory = store.directory(&original).unwrap();
        let path = directory.join(&clip.segment.file);
        let old = std::fs::metadata(&path).unwrap();
        // Re-encrypt the same FLAC with a new nonce at the same size, path and mtime.
        let payload = codec::encode(&vec![-0.2; 64_000]).unwrap();
        store.write_segment(&original, &clip.segment.file, &payload).unwrap();
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(old.modified().unwrap())).unwrap();
        assert_eq!(file.metadata().unwrap().len(), old.len());
        drop(file);
        assert!(resolve_playback(&store, &selection, &policy).is_err());
        assert!(resolve(&store, &selection).is_err());
        let replacement_scan_start = RECOVERY_READS.get();
        let updated = scan_day(&store, end - 600.0, end, menu(7), &mut cache).unwrap().recordings;
        assert_eq!(RECOVERY_READS.get() - replacement_scan_start, 1);
        assert_ne!(updated[0].clips[0].fingerprint, clip.fingerprint);
        let updated_selection = select(&updated[0], vec![updated[0].clips[0].clone()]);
        assert!(resolve(&store, &updated_selection).is_ok());

        // Removing the echo reference must hide the overlapping mic immediately and block ASR.
        std::fs::remove_file(directory.join(&overlapping.segments[1].file)).unwrap();
        assert!(resolve(&store, &updated_selection).is_err());
        let before = RECOVERY_READS.get();
        assert!(resolve_playback(&store, &updated_selection, &policy).is_err());
        assert_eq!(RECOVERY_READS.get(), before);
        let remaining = scan_day(&store, end - 600.0, end, menu(7), &mut cache).unwrap().recordings;
        assert_eq!(remaining[0].clips.len(), 1);
        assert_eq!(remaining[0].clips[0].segment.file, overlapping.segments[2].file);
        let mut worker = worker(store);
        assert!(matches!(
            worker.recover_selection(&updated_selection, &mut |_| panic!("expired clip reached manual ASR")).await,
            Err(WorkerError::RecoveryExpired)
        ));
        assert_eq!(worker.inference.calls, 0);
        assert!(worker.hub.replies.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn duplicate_recovery_needs_confirmation_of_the_actual_transcript() {
        let temp = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(temp.path(), [7; 32]).unwrap();
        let original = conversation(&store, now() - 60.0, false, false);
        let found = scan(&store, 0.0, now(), 7).unwrap();
        let picked = select(&found[0], vec![found[0].clips[0].clone()]);
        let mut worker = worker(store);
        worker.hub.receipt = json!({ "accepted": 0, "duplicates": 1, "rejected": [] });
        assert!(matches!(worker.recover_selection(&picked, &mut whisper_clip).await, Err(WorkerError::RecoveryUnconfirmedSelection)));
        worker.hub.receipt["verified_duplicates"] = json!(0);
        assert!(matches!(worker.recover_selection(&picked, &mut whisper_clip).await, Err(WorkerError::RecoveryUnconfirmedSelection)));
        let path = worker.store.directory(&original).unwrap();
        assert_eq!(worker.store.read_metadata(&path).unwrap().status, AudioStatus::Skipped);
        worker.hub.receipt["verified_duplicates"] = json!(1);
        worker.recover_selection(&picked, &mut whisper_clip).await.unwrap();
        assert_eq!(worker.store.read_metadata(&path).unwrap().status, AudioStatus::Done);
        assert!(worker.hub.replies.lock().unwrap().iter().all(|(_, body)| body["verify_audio_duplicate"] == true));
    }

    #[tokio::test]
    async fn recovery_bypasses_only_automatic_gating_and_saves_the_selected_clips_once() {
        for failed in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let store = AudioStore::with_key(temp.path(), [7; 32]).unwrap();
            let original = conversation(&store, now() - 60.0, false, failed);
            let found = scan(&store, 0.0, now(), 7).unwrap();
            assert_eq!(found.len(), 1);
            assert_eq!(
                found[0].reason,
                if failed {
                    AudioStatus::Failed
                } else {
                    AudioStatus::Skipped
                }
            );
            assert_eq!(found[0].clips.len(), 2, "ordinary system audio is excluded");
            let picked = select(&found[0], vec![found[0].clips[1].clone()]);
            let forbidden = &original.segments[1];
            let (fingerprint, _) = store.recovery_segment(&original, &forbidden.file).unwrap();
            let system = Clip {
                segment: forbidden.clone(),
                fingerprint,
            };
            assert!(resolve(&store, &select(&found[0], vec![system])).is_err());
            let mut worker = worker(store);
            assert_eq!(worker.run().await.unwrap(), 0);
            assert_eq!(worker.inference.calls, 0);
            let playback = resolve(&worker.store, &picked).unwrap();
            assert!(
                !read_exact(&worker.store, &playback.original, &picked.clips[0])
                    .unwrap()
                    .is_empty()
            );
            let path = worker.store.directory(&original).unwrap();
            std::fs::remove_file(path.join(&found[0].clips[0].segment.file)).unwrap();
            assert!(resolve(
                &worker.store,
                &select(&found[0], vec![found[0].clips[0].clone()])
            )
            .is_err());
            let req = Request {
                selection: picked.clone(),
                nonce: super::super::logic::ulid(),
            };
            worker
                .store
                .write_private(&original, REQUEST_FILE, &serde_json::to_vec(&req).unwrap())
                .unwrap();
            let mut manual_calls = 0;
            worker.recover(&req.locator(), &mut |samples| {
                manual_calls += 1;
                whisper_clip(samples)
            }).await.unwrap();
            assert!(!path.join(REQUEST_FILE).exists());
            assert!(matches!(
                worker.recover_selection(&picked, &mut |_| panic!("completed selection reached manual ASR")).await,
                Err(WorkerError::RecoveryExpired)
            ));
            let results = worker.hub.replies.lock().unwrap();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0].0, "/v1/ingest");
            let inserted = &results[0].1["records"][0];
            assert_eq!(inserted["source_ref"], original.id);
            let body = inserted["body"].as_str().unwrap();
            assert_eq!(body.lines().count(), 1);
            assert!(body.ends_with("：合成的第二段 Atlas 计划 周五 完成"));
            assert!(!body.contains("合成的第一段"));
            let meta = worker.store.read_metadata(&path).unwrap();
            assert_eq!(meta.status, AudioStatus::Done);
            assert_eq!(meta.segments, original.segments);
            assert_eq!(meta.manually_recovered, Some(true));
            assert_eq!(manual_calls, 1);
            assert_eq!(worker.inference.calls, 0);
        }
    }

    #[tokio::test]
    async fn missing_whisper_never_uses_automatic_asr_and_the_same_selection_can_retry() {
        let temp = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(temp.path(), [7; 32]).unwrap();
        let original = conversation(&store, now() - 60.0, false, false);
        let found = scan(&store, 0.0, now(), 7).unwrap();
        let picked = select(&found[0], found[0].clips.clone());
        let mut worker = worker(store);
        let mut missing = whisper::Whisper::new(temp.path());
        assert!(matches!(
            worker.recover_selection(&picked, &mut |pcm| missing.transcribe(pcm)).await,
            Err(WorkerError::Inference(InferenceError::Models))
        ));
        assert!(worker.hub.replies.lock().unwrap().is_empty());
        let folder = worker.store.directory(&original).unwrap();
        assert_eq!(worker.store.read_metadata(&folder).unwrap().status, AudioStatus::Skipped);

        let mut calls = 0;
        worker.recover_selection(&picked, &mut |samples| {
            assert_eq!(samples.len(), 64_000);
            calls += 1;
            whisper_clip(samples)
        }).await.unwrap();
        assert_eq!(calls, 2);
        assert_eq!(worker.inference.calls, 0);
        let replies = worker.hub.replies.lock().unwrap();
        let transcript = &replies[0].1["records"][0];
        let body = transcript["body"].as_str().unwrap();
        assert!(body.contains("合成的第一段") && body.contains("合成的第二段"));
        assert!(transcript["capture"]["confidence"].is_null());
    }

    #[tokio::test]
    async fn recovery_rechecks_retention_and_file_identity() {
        let temp = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(temp.path(), [1; 32]).unwrap();
        let original = conversation(&store, now() - 8.0 * 86400.0, true, true);
        assert!(scan(&store, 0.0, now(), 7).unwrap().is_empty());
        let found = scan(&store, 0.0, now(), 0).unwrap();
        assert_eq!(found[0].clips.len(), 3, "meeting audio stays eligible");
        let picked = select(&found[0], vec![found[0].clips[1].clone()]);
        let mut worker = worker(store);
        let mut extended = original.clone();
        let end = parse_time(original.t_end.as_deref().unwrap()).unwrap();
        let appended = AudioSegment::new("mic-0009.enc".into(), Track::Mic, end, end + 4.0, -25.0);
        worker
            .store
            .write_segment(
                &extended,
                &appended.file,
                &codec::encode(&vec![0.1; 64_000]).unwrap(),
            )
            .unwrap();
        extended.t_end = Some(iso(end + 4.0));
        extended.segments.push(appended);
        worker.store.update_metadata(&extended).unwrap();
        assert!(
            resolve(&worker.store, &picked).is_err(),
            "a previous approval cannot cover appended audio"
        );
        worker.store.update_metadata(&original).unwrap();
        assert!(matches!(
            worker.recover_selection(&picked, &mut |_| panic!("expired recording reached manual ASR")).await,
            Err(WorkerError::RecoveryExpired)
        ));
        assert_eq!(worker.inference.calls, 0);
        let directory = worker.store.directory(&original).unwrap();
        std::fs::write(directory.join(&picked.clips[0].segment.file), [1, 2, 3]).unwrap();
        assert!(resolve(&worker.store, &picked).is_err());
        assert_eq!(
            scan(&worker.store, 0.0, now(), 0).unwrap()[0].clips.len(),
            2
        );
    }
}
