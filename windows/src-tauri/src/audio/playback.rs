#[cfg(any(windows, test))]
pub(crate) mod archive;

use super::codec::SAMPLE_RATE;
use super::logic::{parse_time, valid_id, AudioMetadata, AudioSegment, AudioStatus, Track};
use super::recovery::allowed_by_policy;
use super::retention::{not_deleted, Change, Status};
use super::store::AudioStore;
use crate::transcribe::worker::{parse_sync, HttpHub, Hub, Sync};
use chrono::{DateTime, NaiveTime, TimeZone};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

pub(crate) mod voices;

#[derive(Clone, Copy, Deserialize)]
pub(crate) struct Range {
    from: f64,
    to: f64,
}

impl Range {
    fn seconds(self) -> Option<(f64, f64)> {
        let (from, to) = (self.from / 1000.0, self.to / 1000.0);
        // Bound a single IPC response; a whole conversation can play several ranges.
        (from.is_finite() && to.is_finite() && (0.0..=900.0).contains(&(to - from)) && from < to)
            .then_some((from, to))
    }
}

#[derive(Deserialize, PartialEq)]
struct PassageCue {
    from_us: i64,
    to_us: i64,
}

#[derive(Deserialize, PartialEq)]
struct Passage {
    id: String,
    record_id: String,
    version_id: String,
    current_version_id: String,
    note_id: String,
    cue: PassageCue,
}

impl Passage {
    fn range(&self) -> Option<Range> {
        if self.version_id != self.current_version_id
            || !valid_id(&self.note_id) || !valid_id(&self.record_id) || !valid_id(&self.version_id)
            || self.cue.from_us < -9_007_199_254_740_991 || self.cue.to_us > 9_007_199_254_740_991
        {
            return None;
        }
        let range = Range { from: self.cue.from_us as f64 / 1000.0, to: self.cue.to_us as f64 / 1000.0 };
        range.seconds().map(|_| range)
    }
}

fn masks(body: &str, start: &str) -> Option<Vec<f64>> {
    let start = DateTime::parse_from_rfc3339(start).ok()?;
    body.lines()
        .filter(|line| line.contains("[已脱敏") || line.to_ascii_lowercase().contains("[redacted"))
        .map(|line| {
            let clock = line.trim_start().strip_prefix('[')?.split_once(']')?.0;
            let clock = NaiveTime::parse_from_str(clock, "%H:%M:%S").ok()?;
            let date = start
                .offset()
                .from_local_datetime(&start.date_naive().and_time(clock))
                .single()?;
            let offset = if date.timestamp() < start.timestamp() - 60 {
                86_400
            } else {
                0
            };
            Some((date.timestamp() + offset) as f64)
        })
        .collect()
}

struct Recording {
    meta: AudioMetadata,
    masks: Vec<f64>,
    bounds: Option<[i64; 2]>,
    kept_device: Option<String>,
}

struct PlaybackClip<'a> {
    segment: &'a AudioSegment,
    origin: f64,
    start: f64,
    end: f64,
    // Only precise replay needs to decode a candidate before deciding coverage.
    samples: Option<Arc<Vec<f32>>>,
}

impl Recording {
    /// The sound behind one transcript of this computer, as long as it is kept. Nothing for other devices, for a version
    /// of the transcript that is no longer the current one, or when a hidden secret cannot be located in time.
    fn open(store: &AudioStore, root: &Value, revision: &str, device: &str, policy: &Sync) -> Result<Option<Self>, String> {
        use crate::segment_cut;
        let parse = || -> Option<(&str, &str, &str, &str, Vec<f64>)> {
            let string = |key: &str| root[key].as_str();
            let (id, reference, start, end) = (string("id")?, string("source_ref")?, string("t_start")?, string("t_end")?);
            let current = root["corrections"].as_array().and_then(|rows| rows.last()).unwrap_or(root);
            if string("source")? != "windows.audio" || string("device")? != device
                || !valid_id(id) || current["id"].as_str() != Some(revision)
            {
                return None;
            }
            let mut masks = masks(string("body")?, start)?;
            masks.extend(self::masks(current["body"].as_str()?, start)?);
            Some((id, reference, start, end, masks))
        };
        let Some((id, reference, start, end, masks)) = parse() else { return Ok(None) };
        let (meta, bounds) = if segment_cut::valid_reference(reference) {
            let fragment = match segment_cut::fragment(store, reference) {
                Ok(result) => result,
                Err(super::store::StoreError::Busy) => return Err("busy".into()),
                Err(_) => return Ok(None),
            };
            let Some((meta, fragment)) = fragment else { return Ok(None) };
            use crate::transcribe::registration::micros;
            if fragment.record != id || Some(fragment.span[0]) != micros(start) || Some(fragment.span[1]) != micros(end) {
                return Ok(None);
            }
            (meta, Some(fragment.span))
        } else {
            let original = || {
                let mut locator = AudioMetadata::with_id(id.to_owned(), parse_time(start)?);
                locator.t_start = start.to_owned();
                store.read_metadata(&store.directory(&locator).ok()?).ok()
            };
            if reference != id { return Ok(None); }
            let Some(meta) = original() else { return Ok(None) };
            if store.cut_fenced(&meta) { return Err("busy".into()); }
            if segment_cut::is_replaced(store, &meta) || parse_time(&meta.t_start) != parse_time(start)
                || meta.t_end.as_deref().and_then(parse_time) != parse_time(end)
            {
                return Ok(None);
            }
            (meta, None)
        };
        if store.cut_fenced(&meta) { return Err("busy".into()); }
        let expired = !allowed_by_policy(policy, &meta);
        Ok((meta.removing_original_audio != Some(true) && not_deleted(policy, &meta)
            && !policy.delete_conversations.iter().any(|id| id == reference)
            && meta.status == AudioStatus::Done
            && meta.transcript_device.as_deref().is_none_or(|owner| owner == device)
            && (!expired || store.kept_original(&meta, Some(device)).unwrap_or(false)))
        .then_some(Self { meta, masks, bounds, kept_device: expired.then(|| device.into()) }))
    }

    fn clips(&self, range: Range, exact: Option<&AudioStore>) -> Option<(f64, f64, Vec<PlaybackClip<'_>>)> {
        let (from, to) = range.seconds()?;
        let start = parse_time(&self.meta.t_start)?;
        let mut end = self.meta.t_end.as_deref().and_then(parse_time)?;
        let mut clips = Vec::new();
        for segment in &self.meta.segments {
            let (Some(origin), Some(estimate)) = (segment.sample_start(), segment.coverage_end()) else { continue };
            end = end.max(estimate);
            if origin >= to || estimate + 0.001 <= from { continue; }
            // Registration uses the original sample clock. The corresponding
            // millisecond metadata truncates up to 16 frames, including on
            // non-final blocks. Reuse the same authenticated decode for mixing.
            let (finish, samples) = match (exact, segment.sample_start_us) {
                (Some(store), Some(us)) => {
                    let samples = store.read_segment(&self.meta, &segment.file).ok()?;
                    let count = i64::try_from(samples.len()).ok()?;
                    let duration = count.checked_mul(125)?.checked_add(1)? / 2;
                    let last = us.checked_add(duration)? as f64 / 1e6;
                    if (last - estimate).abs() > 0.0011 { return None; }
                    (last, Some(Arc::new(samples)))
                }
                (Some(_), None) => return None,
                _ => (estimate, None),
            };
            end = end.max(finish);
            if from >= finish { continue; }
            let intervals = if segment.track == Track::Mic { vec![(origin, finish)] }
                else { self.meta.meeting_intervals(origin, finish) };
            for (a, b) in intervals {
                if a < to && from < b {
                    clips.push(PlaybackClip { segment, origin, start: a, end: b, samples: samples.clone() });
                }
            }
        }
        let (start, end) = self.bounds.map_or((start, end), |[from, to]| (from as f64 / 1e6, to as f64 / 1e6));
        // Only ordinary transcript clocks may be clipped to fit.
        let tolerance = if exact.is_some() { 0.000001 } else { 0.001 };
        if from < start - tolerance || to > end + tolerance { return None; }
        let (from, to) = (from.max(start), to.min(end));
        clips.retain(|c| c.start < to && from < c.end);
        // Whole chunks are checked, on both tracks of a meeting: a secret may be heard in either.
        let hidden = self.masks.iter().any(|clock| {
            (from..to).contains(clock) || clips.iter().any(|c| clock < &c.end && clock + 1.0 > c.start)
        });
        if hidden || !clips.iter().any(|c| c.start < from + 1.0) { return None; }
        if exact.is_some() {
            clips.sort_by(|a, b| a.start.total_cmp(&b.start));
            let mut reached = from;
            for c in &clips {
                if c.start - reached > tolerance { return None; }
                reached = reached.max(c.end);
            }
            if to - reached > tolerance { return None; }
        }
        Some((from, to, clips))
    }

    fn playable(&self, store: &AudioStore, range: Range) -> bool {
        self.clips(range, None).is_some_and(|(_, _, clips)| clips.iter().all(|c| store.has_segment(&self.meta, &c.segment.file)))
    }

    fn covers_passage(&self, store: &AudioStore, range: Range) -> bool {
        self.clips(range, Some(store)).is_some()
    }

    fn wav(&self, store: &AudioStore, range: Range) -> Option<Vec<u8>> {
        self.mix(store, range, false)
    }

    fn mix(&self, store: &AudioStore, range: Range, exact: bool) -> Option<Vec<u8>> {
        let (from, to, clips) = self.clips(range, exact.then_some(store))?;
        let frames = |seconds: f64| (seconds * SAMPLE_RATE as f64).round() as usize;
        let mut mixed = vec![0.0; frames(to - from)];
        let mut audible = false;
        for PlaybackClip { segment, origin, start, end, samples } in clips {
            let samples = match samples {
                Some(decoded) => decoded,
                None => Arc::new(store.read_segment(&self.meta, &segment.file).ok()?),
            };
            let overlap = from.max(start);
            let (destination, first) = (frames(overlap - from), frames(overlap - origin));
            let expected = if exact { frames(to.min(end) - from).saturating_sub(destination) }
                else { frames(to.min(end) - overlap) };
            let count = expected
                .min(samples.len().saturating_sub(first))
                .min(mixed.len().saturating_sub(destination));
            if exact && count != expected { return None; }
            if count == 0 { continue; }
            audible |= count > 0;
            for (output, input) in mixed[destination..destination + count].iter_mut().zip(&samples[first..first + count]) {
                *output += *input;
            }
        }
        // Deleted or changed while it was read.
        (audible && !store.cut_fenced(&self.meta)
            && self.kept_device.as_deref().is_none_or(|device| store.kept_original(&self.meta, Some(device)).unwrap_or(false))
            && store.read_metadata(&store.directory(&self.meta).ok()?).ok().as_ref() == Some(&self.meta))
            .then(|| crate::transcribe::logic::wav(&mixed))
    }
}

async fn live_record(
    state: tauri::State<'_, Arc<crate::AppState>>,
    id: &str,
) -> Result<Value, String> {
    if let Some(session) = state.remote.session().await {
        // Bypass the projection cache for an action that exposes original audio.
        let include_private = session.is_direct().await && session.role().await == "admin";
        let request = json!({ "ids": [id], "include_private": include_private, "include_corrections": true });
        let reply = crate::remote_ops::read_record_pages(request, |body| {
            let session = &session;
            async move {
                let reply = session.send("records.get", body, Duration::from_secs(8))
                    .await.map_err(|_| "playback_unavailable")?;
                Ok(crate::hub_api::HubResponse { status: reply.status, body: reply.body })
            }
        }).await?;
        return (reply.status == 200 && reply.body["id"] == id).then_some(reply.body)
            .ok_or_else(|| "playback_unavailable".into());
    }
    if state.remote.is_remote().await {
        return Err("playback_unavailable".into());
    }
    let reply = crate::hub_api::request(&state, reqwest::Method::GET, &format!("/v1/records/{id}"), None, None).await?;
    (reply.status == 200 && reply.body["id"] == id)
        .then_some(reply.body)
        .ok_or_else(|| "playback_unavailable".into())
}

async fn policy(state: &crate::AppState, device: &str) -> Result<Sync, String> {
    let error = "playback_unavailable";
    let value = if state.remote.is_remote().await {
        let session = state.remote.session().await.ok_or(error)?;
        let response = session
            .send("audio.sync", json!({}), Duration::from_secs(8))
            .await
            .map_err(|_| error)?;
        if response.status != 200 {
            return Err(error.into());
        }
        response.body
    } else {
        let port = state.hub.ready_port().ok_or(error)?;
        let token = crate::config::read_token(&state.paths.data_dir).ok_or(error)?;
        let hub = HttpHub::new(&format!("http://127.0.0.1:{port}"), token).map_err(|_| error)?;
        hub.get(&format!("/v1/audio/sync?device={device}"))
            .await
            .map_err(|_| error)?
    };
    parse_sync(&value).map_err(|_| error.into())
}

async fn owner(state: &crate::AppState) -> bool {
    if !state.remote.is_remote().await { return true; }
    let Some(session) = state.remote.session().await else { return false };
    !session.is_frozen().await && session.is_direct().await && session.role().await == "admin"
}

/// Owner action from the visible reader. The target is a single live root,
/// never a time window or the collection of recordings in a conversation.
pub(crate) async fn recording_retention(
    state: tauri::State<'_, Arc<crate::AppState>>,
    id: String,
    revision: String,
    change: Option<Change>,
    visible: impl Fn() -> bool,
) -> Result<Option<Status>, String> {
    let error = "retention_unavailable";
    if !valid_id(&id) || !valid_id(&revision) || !visible() || !owner(&state).await { return Err(error.into()); }
    let (guard, route) = state.remote.audio_cleanup_route().await?;
    drop(guard);
    let device = route.device.clone().ok_or(error)?;
    let root = live_record(state.clone(), &id).await?;
    let current = root["corrections"].as_array().and_then(|rows| rows.last()).unwrap_or(&root);
    if root["source"] != "windows.audio" || root["device"] != device
        || !current["body"].as_str().is_some_and(|text| !text.trim().is_empty())
    {
        return Err(error.into());
    }
    let policy = policy(&state, &device).await?;
    let (_guard, current) = state.remote.audio_cleanup_route().await?;
    if current != route || !owner(&state).await || !visible() { return Err(error.into()); }
    let directory = state.paths.data_dir.clone();
    let transcribe = Arc::clone(&state.audio.transcribe);
    tokio::task::spawn_blocking(move || {
        let _lease = if change.is_some() {
            Some(transcribe.try_acquire_cleanup(Some(&directory)).ok_or("busy")?)
        } else { None };
        let store = AudioStore::open_existing(&directory).map_err(|_| error)?.ok_or(error)?;
        let Some(recording) = Recording::open(&store, &root, &revision, &device, &policy)? else {
            return if change.is_some() { Err(error.into()) } else { Ok(None) };
        };
        store.recording_retention(&recording.meta, &device, &policy, change).map_err(|_| error.into())
    }).await.map_err(|_| error)?
}

/// Opens the recording behind a transcript and hands it to `use_recording`, unless this computer does not have it.
async fn read<T: Send + 'static>(
    state: tauri::State<'_, Arc<crate::AppState>>,
    root: Value,
    revision: String,
    use_recording: impl FnOnce(&AudioStore, Recording) -> T + Send + 'static,
) -> Result<Option<T>, String> {
    let error = "playback_unavailable";
    let (lock, route) = state.remote.audio_cleanup_route().await?;
    drop(lock);
    let device = route.device.clone().ok_or(error)?;
    if root["source"] != "windows.audio" || root["device"].as_str() != Some(&device) {
        return Ok(None);
    }
    let policy = policy(state.inner(), &device).await?;
    let (_lock, current) = state.remote.audio_cleanup_route().await?;
    if current != route {
        return Err(error.into());
    }
    let may_use_kept = owner(&state).await;
    let directory = state.paths.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let store = AudioStore::open_existing(&directory).map_err(|_| error)?;
        let Some(store) = store else { return Ok(None) };
        Ok(Recording::open(&store, &root, &revision, &device, &policy)?
            .filter(|recording| recording.kept_device.is_none() || may_use_kept)
            .map(|recording| use_recording(&store, recording)))
    })
    .await
    .map_err(|_| error)?
}

/// Which parts of a transcript can be played back here. Asked repeatedly, so only the files are looked up.
pub(crate) async fn conversation_audio_available(
    state: tauri::State<'_, Arc<crate::AppState>>,
    id: String,
    revision: String,
    ranges: Vec<Range>,
) -> Result<Vec<bool>, String> {
    if ranges.len() > 10_000 || !valid_id(&id) || !valid_id(&revision) {
        return Err("playback_unavailable".into());
    }
    let parts = ranges.len();
    let root = live_record(state.clone(), &id).await?;
    let playable = read(state, root, revision, move |store, recording| {
        ranges.into_iter().map(|range| recording.playable(store, range)).collect()
    })
    .await?;
    Ok(playable.unwrap_or_else(|| vec![false; parts]))
}

pub(crate) async fn conversation_audio_range(
    state: tauri::State<'_, Arc<crate::AppState>>,
    id: String,
    revision: String,
    range: Range,
) -> Result<Vec<u8>, String> {
    let error = "playback_unavailable";
    if !valid_id(&id) || !valid_id(&revision) {
        return Err(error.into());
    }
    let root = live_record(state.clone(), &id).await?;
    let wav = read(state.clone(), root.clone(), revision, move |store, recording| recording.wav(store, range)).await?;
    // Sound of a record that was deleted or changed meanwhile is not handed out.
    if live_record(state, &id).await? != root {
        return Err(error.into());
    }
    wav.flatten().ok_or_else(|| error.into())
}

/// The window sends a link id. Resolve the immutable range here and recheck
/// the link after reading audio: unlinking a note doesn't change its source.
pub(crate) async fn passage_audio(
    state: tauri::State<'_, Arc<crate::AppState>>,
    id: String,
    generation: u64,
    playing: bool,
) -> Result<Option<Vec<u8>>, String> {
    let error = "playback_unavailable";
    if !valid_id(&id) || state.remote.live_read_binding().await != Some((generation, false)) {
        return Err(error.into());
    }
    let get = |path: String| {
        let state = state.clone();
        async move {
            let pin = std::collections::BTreeMap::from([("backend_generation".into(), generation.to_string())]);
            let result = crate::hub_api::request(&state, reqwest::Method::GET, &path, Some(pin), None).await?;
            (result.status == 200).then_some(result.body).ok_or_else(|| "playback_unavailable".to_string())
        }
    };
    let path = format!("/v1/saved-passages/{id}");
    let link: Passage = serde_json::from_value(get(path.clone()).await?).map_err(|_| error)?;
    let range = link.range().filter(|_| link.id == id).ok_or(error)?;
    let record = format!("/v1/records/{}", link.record_id);
    let root = get(record.clone()).await?;
    let audio = read(state.clone(), root.clone(), link.version_id.clone(), move |store, recording| {
        if playing { recording.mix(store, range, true) }
        else { recording.covers_passage(store, range).then(Vec::new) }
    }).await?.flatten();
    if audio.is_some() && (get(record).await? != root ||
        serde_json::from_value::<Passage>(get(path).await?).map_err(|_| error)? != link)
    {
        return Err(error.into());
    }
    Ok(audio)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{codec, logic::iso};
    use chrono::Timelike;
    use std::time::{SystemTime, UNIX_EPOCH};

    const ID: &str = "01J00000000000000000000001";
    const DEVICE: &str = "win-fiction";

    fn sample(at: f64) -> (tempfile::TempDir, AudioStore, AudioMetadata, Value) {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), [4; 32]).unwrap();
        let mut meta = AudioMetadata::with_id(ID.into(), at);
        meta.t_end = Some(iso(at + 1.0));
        meta.status = AudioStatus::Done;
        meta.transcript_device = Some(DEVICE.into());
        meta.segments.push(AudioSegment::new(
            "mic-000000.enc".into(),
            Track::Mic,
            at,
            at + 1.0,
            -10.0,
        ));
        store.write_metadata(&meta).unwrap();
        let samples: Vec<f32> = (0..16_000)
            .map(|i| if i < 8000 { 0.25 } else { -0.5 })
            .collect();
        store
            .write_segment(
                &meta,
                &meta.segments[0].file,
                &codec::encode(&samples).unwrap(),
            )
            .unwrap();
        let root = json!({ "id": ID, "source_ref": ID, "source": "windows.audio", "device": DEVICE,
            "t_start": meta.t_start, "t_end": meta.t_end, "body": "[10:00:00] 我：纸样放在桌上。" });
        (dir, store, meta, root)
    }

    fn keep(days: u32) -> Sync {
        Sync {
            retention_days: days,
            purge_before: None,
            delete_conversations: vec![],
            voiceprint: None,
            sample_requests: vec![],
            relisten: false,
        }
    }

    use super::super::{retention::{keep_fixture, RECEIPT}, sync::Retention};

    #[test]
    fn shared_retention_cases_survive_reopen_and_deletion_wins() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Case { name: String, kept: bool, expired: bool, manual_delete: bool, remove: bool }
        let cases: Vec<Case> = serde_json::from_str(include_str!("../../../../schema/fixtures/recording-retention.json")).unwrap();
        let at = 1_760_000_000.0;
        for case in cases {
            let (dir, store, meta, _) = sample(at);
            let path = store.directory(&meta).unwrap();
            if case.kept {
                keep_fixture(&store, &meta, DEVICE);
                let receipt = std::fs::read(path.join(RECEIPT)).unwrap();
                assert!(receipt.starts_with(b"RAAE1"));
                assert!(!receipt.windows(DEVICE.len()).any(|bytes| bytes == DEVICE.as_bytes()));
            }
            drop(store);
            let store = AudioStore::with_key(dir.path(), [4; 32]).unwrap();
            let now = at + if case.expired { 8.0 * 86400.0 } else { 60.0 };
            let deleting = if case.manual_delete { vec![meta.id.clone()] } else { Vec::new() };
            let removed = store.cleanup(now, &Retention::keep(7), None, &deleting).unwrap();
            assert_eq!(removed.contains(&meta.id), case.remove, "{}", case.name);
            assert_eq!(path.exists(), !case.remove, "{}", case.name);
            if !case.remove {
                assert_eq!(store.kept_original(&meta, Some(DEVICE)).unwrap(), case.kept);
                assert!(!store.read_segment(&meta, &meta.segments[0].file).unwrap().is_empty());
            }
        }
    }

    #[test]
    fn retained_expired_audio_has_no_processing_exception_and_cancel_invalidates_active_reads() {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as f64 - 172_800.0;
        let (_dir, store, mut meta, mut root) = sample(at);
        let range = Range { from: at * 1000.0, to: (at + 1.0) * 1000.0 };
        let policy = keep(1);
        assert!(store.recording_retention(&meta, DEVICE, &policy, None).unwrap().is_none());
        let before = store.recording_retention(&meta, DEVICE, &keep(3), None).unwrap().unwrap();
        let change = Change { version: before.version, keep: true };
        assert!(store.recording_retention(&meta, DEVICE, &policy, Some(change)).is_err());
        keep_fixture(&store, &meta, DEVICE);
        meta.owner_pending = Some(true);
        meta.cut_registration_pending = Some(true);
        store.update_metadata(&meta).unwrap();
        for file in ["speakers.json", "pending-transcript.enc", "meeting-progress.enc", "retry.json"] {
            store.write_private(&meta, file, b"synthetic").unwrap();
        }
        let now = at + 172_800.0;
        assert!(store.cleanup(now, &Retention::keep(1), None, &[]).unwrap().is_empty());
        meta = store.read_metadata(&store.directory(&meta).unwrap()).unwrap();
        assert_eq!((meta.owner_pending, meta.cut_registration_pending), (None, None));
        for file in ["speakers.json", "pending-transcript.enc", "meeting-progress.enc", "retry.json"] {
            assert!(store.read_private(&meta, file).unwrap().is_none());
        }
        assert!(!allowed_by_policy(&policy, &meta));
        assert!(Recording::open(&store, &root, "obsolete", DEVICE, &policy).unwrap().is_none());
        let reader = Recording::open(&store, &root, ID, DEVICE, &policy).unwrap().unwrap();
        assert!(reader.wav(&store, range).is_some());
        assert!(Recording::open(&store, &root, ID, "other", &policy).unwrap().is_none());
        let mut purge = keep(1);
        purge.purge_before = Some(now);
        assert!(Recording::open(&store, &root, ID, DEVICE, &purge).unwrap().is_none());
        let mut delete = keep(1);
        delete.delete_conversations.push(meta.id.clone());
        assert!(Recording::open(&store, &root, ID, DEVICE, &delete).unwrap().is_none());
        let start = DateTime::parse_from_rfc3339(&meta.t_start).unwrap();
        root["body"] = json!(format!("[{}] 我：[已脱敏:secret]", start.format("%H:%M:%S")));
        assert!(Recording::open(&store, &root, ID, DEVICE, &policy).unwrap().unwrap().wav(&store, range).is_none());
        let state = store.recording_retention(&meta, DEVICE, &policy, None).unwrap().unwrap();
        let change = Change { version: state.version, keep: false };
        assert!(store.recording_retention(&meta, DEVICE, &policy, Some(change)).unwrap().is_none());
        assert!(reader.wav(&store, range).is_none());
        assert_eq!(store.cleanup(now, &Retention::keep(1), None, &[]).unwrap(), [meta.id]);
    }

    #[test]
    fn retention_binds_to_the_current_files_not_only_their_names_or_times() {
        let at = 1_760_000_000.0;
        let (_dir, store, meta, _) = sample(at);
        let initial = store.recording_retention(&meta, DEVICE, &keep(0), None).unwrap().unwrap();
        let replace = || store.write_segment(&meta, &meta.segments[0].file, &codec::encode(&vec![0.3; 16000]).unwrap()).unwrap();
        replace();
        let stale = Change { version: initial.version, keep: true };
        assert!(store.recording_retention(&meta, DEVICE, &keep(0), Some(stale)).is_err());
        let kept = keep_fixture(&store, &meta, DEVICE);
        assert!(!store.kept_original(&meta, Some("other")).unwrap());
        let cancel = || Change { version: kept.version.clone(), keep: false };
        let released = store.recording_retention(&meta, DEVICE, &keep(0), Some(cancel())).unwrap().unwrap();
        assert!(!released.kept);
        keep_fixture(&store, &meta, DEVICE);
        assert!(store.recording_retention(&meta, DEVICE, &keep(0), Some(cancel())).is_err());
        replace();
        assert!(!store.kept_original(&meta, Some(DEVICE)).unwrap());
        assert_eq!(store.cleanup(at + 172_800.0, &Retention::keep(1), None, &[]).unwrap(), [meta.id]);
    }

    #[test]
    fn missing_or_damaged_audio_never_gets_a_grant_and_purge_ignores_a_broken_receipt() {
        let at = 1_760_000_000.0;
        let (_dir, store, mut meta, _) = sample(at);
        let path = store.directory(&meta).unwrap();
        meta.segments.push(AudioSegment::new("sys-0001.enc".into(), Track::Sys, at, at + 1.0, -8.0));
        store.write_metadata(&meta).unwrap();
        assert!(store.recording_retention(&meta, DEVICE, &keep(0), None).is_err());
        store.write_segment(&meta, "sys-0001.enc", b"invalid").unwrap();
        let initial = store.recording_retention(&meta, DEVICE, &keep(0), None).unwrap().unwrap();
        let change = Change { version: initial.version, keep: true };
        assert!(store.recording_retention(&meta, DEVICE, &keep(0), Some(change)).is_err());
        assert!(!path.join(RECEIPT).exists());
        store.write_segment(&meta, "sys-0001.enc", &codec::encode(&vec![0.3; 16000]).unwrap()).unwrap();
        keep_fixture(&store, &meta, DEVICE);
        std::fs::write(path.join(RECEIPT), b"bad").unwrap();
        store.write_private(&meta, "speakers.json", b"synthetic").unwrap();
        let now = at + 172_800.0;
        assert!(store.recording_retention(&meta, DEVICE, &keep(0), None).is_err());
        assert!(store.cleanup(now, &Retention::keep(1), None, &[]).unwrap().is_empty());
        assert!(store.read_private(&meta, "speakers.json").unwrap().is_none());
        assert_eq!(store.cleanup(now, &Retention::keep(0), Some(now), &[]).unwrap(), [meta.id]);
        assert!(!path.exists());
    }

    #[test]
    fn partially_reclaimed_recording_is_unavailable_even_with_playable_pcm() {
        let (_dir, store, mut meta, root) = sample(1_800_000_000.0);
        assert!(Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().is_some());
        meta.removing_original_audio = Some(true);
        store.update_metadata(&meta).unwrap();
        assert!(Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().is_none());
    }

    #[test]
    fn saved_passages_keep_subsecond_offsets_and_require_verified_coverage() {
        let at = 1_800_000_000.0;
        let (_dir, store, _, root) = sample(at);
        let recording = Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap();
        let mut item: Passage = serde_json::from_value(json!({
            "id":ID, "note_id":ID, "record_id":ID, "version_id":ID, "current_version_id":ID,
            "cue":{"from_us":1_800_000_000_499_000_i64, "to_us":1_800_000_000_501_000_i64}
        })).unwrap();
        let range = item.range().unwrap();
        assert!(recording.covers_passage(&store, range));
        assert_eq!(recording.mix(&store, range, true).unwrap().len(), 44 + 32 * 2);
        let meta = &recording.meta;
        store.write_segment(meta, &meta.segments[0].file, &codec::encode(&vec![0.2; 8_000]).unwrap()).unwrap();
        assert!(recording.mix(&store, range, true).is_none());
        // The requested start can also lie beyond the decoded samples.
        store.write_segment(meta, &meta.segments[0].file, &codec::encode(&vec![0.2; 4_000]).unwrap()).unwrap();
        assert!(recording.mix(&store, range, true).is_none());
        assert!(recording.wav(&store, range).is_none());
        item.cue.to_us += 1_000_000;
        assert!(!recording.covers_passage(&store, item.range().unwrap()));
        item.current_version_id = "old".to_string();
        assert!(item.range().is_none());
    }

    #[test]
    fn a_registered_passage_keeps_the_last_half_millisecond_of_a_nonfinal_block() {
        let at = 1_800_000_000.0;
        let (_dir, store, mut meta, mut root) = sample(at);
        let first = at + 0.0005;
        meta.segments[0] = AudioSegment::new("mic-000000.enc".into(), Track::Mic, first, first + 2.0, -10.0);
        meta.segments.push(AudioSegment::new("mic-000001.enc".into(), Track::Mic, at + 3.0, at + 4.0, -10.0));
        meta.t_end = Some(iso(at + 4.0));
        root["t_end"] = json!(meta.t_end);
        store.update_metadata(&meta).unwrap();
        let file = &meta.segments[0].file;
        let mut samples = vec![0.25; 32_000];
        samples[31_999] = -0.5;
        store.write_segment(&meta, file, &codec::encode(&samples).unwrap()).unwrap();
        let recording = Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap();
        let range = Range { from: first * 1000.0, to: (first + 2.0) * 1000.0 };
        assert!(recording.covers_passage(&store, range));
        let pcm = recording.mix(&store, range, true).unwrap();
        assert_eq!(pcm.len(), 44 + 2 * samples.len());
        assert!(i16::from_le_bytes(pcm[pcm.len()-2..].try_into().unwrap()) < 0);
        store.write_segment(&meta, file, &codec::encode(&samples[..31_999]).unwrap()).unwrap();
        assert!(!recording.covers_passage(&store, range));
        assert!(recording.mix(&store, range, true).is_none());
    }

    #[test]
    fn playback_range_reads_only_the_requested_samples() {
        let at = 1_800_000_000.0;
        let (_dir, store, _, root) = sample(at);
        let recording = Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap();
        let wav = recording
            .wav(
                &store,
                Range {
                    from: at * 1000.0 + 499.0,
                    to: at * 1000.0 + 501.0,
                },
            )
            .unwrap();
        let pcm: Vec<_> = wav[44..]
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        assert_eq!(pcm.len(), 32);
        assert!(pcm[..16]
            .iter()
            .all(|sample| *sample == 8192 || *sample == 8191));
        assert!(pcm[16..]
            .iter()
            .all(|sample| *sample == -16384 || *sample == -16383));
    }

    #[test]
    fn playback_limits_the_system_track_to_the_meeting_and_reads_legacy_end_second() {
        let at = 1_800_000_000.0;
        let (_dir, store, mut meta, root) = sample(at);
        let full = Range { from: at * 1000.0, to: (at + 1.0) * 1000.0 };
        let original = Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap().wav(&store, full).unwrap();
        meta.segments[0].t_start = iso(at);
        meta.segments[0].t_end = iso(at);
        meta.segments[0].sample_start_us = None;
        store.write_metadata(&meta).unwrap();
        assert_eq!(Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap().wav(&store, full).unwrap(), original);

        let system = AudioSegment::new("sys-0001.enc".into(), Track::Sys, at, at + 1.0, -10.0);
        store.write_segment(&meta, &system.file, &codec::encode(&vec![0.25; 16_000]).unwrap()).unwrap();
        meta.segments.push(system);
        meta.meeting_apps = vec!["zoom.exe".into()];
        meta.meeting_periods = Some(vec![super::super::logic::MeetingPeriod { app: "zoom.exe".into(), start: at + 0.25, end: at + 0.75 }]);
        store.write_metadata(&meta).unwrap();
        let mixed = Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap().wav(&store, full).unwrap();
        let [lower, upper] = [44 + 4_000 * 2, 44 + 12_000 * 2];
        assert_eq!(mixed[..lower], original[..lower]);
        assert_ne!(mixed[lower..upper], original[lower..upper]);
        assert_eq!(mixed[upper..], original[upper..]);
    }

    #[test]
    fn playback_range_withdraws_expired_damaged_and_redacted_audio() {
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as f64
            - 172_800.0;
        let (_dir, store, meta, mut root) = sample(at);
        let range = Range {
            from: at * 1000.0,
            to: (at + 1.0) * 1000.0,
        };
        assert!(Recording::open(&store, &root, ID, DEVICE, &keep(1)).unwrap().is_none());
        let recording = Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap();
        std::fs::write(
            store.directory(&meta).unwrap().join(&meta.segments[0].file),
            b"damaged",
        )
        .unwrap();
        assert!(recording.wav(&store, range).is_none());
        std::fs::remove_file(store.directory(&meta).unwrap().join(&meta.segments[0].file)).unwrap();
        assert!(!recording.playable(&store, range));
        let start = DateTime::parse_from_rfc3339(&meta.t_start).unwrap();
        root["body"] = json!(format!(
            "[{:02}:{:02}:{:02}] 我：[已脱敏:secret]",
            start.hour(),
            start.minute(),
            start.second()
        ));
        let redacted = Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().unwrap();
        assert!(redacted.clips(range, None).is_none());
    }
}
