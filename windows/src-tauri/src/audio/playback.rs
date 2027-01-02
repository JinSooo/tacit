use super::codec::SAMPLE_RATE;
use super::logic::{parse_time, valid_id, AudioMetadata, AudioSegment, AudioStatus, Track};
use super::recovery::allowed_by_policy;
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
        Ok((meta.removing_original_audio != Some(true) && allowed_by_policy(policy, &meta)
            && !policy.delete_conversations.iter().any(|id| id == reference)
            && meta.status == AudioStatus::Done
            && meta.transcript_device.as_deref().is_none_or(|owner| owner == device))
        .then_some(Self { meta, masks, bounds }))
    }

    fn clips(&self, range: Range) -> Option<(f64, f64, Vec<(&AudioSegment, f64, f64, f64)>)> {
        let (from, to) = range.seconds()?;
        let start = parse_time(&self.meta.t_start)?;
        let end = self.meta.t_end.as_deref().and_then(parse_time)?;
        let end = self.meta.segments.iter().filter_map(AudioSegment::coverage_end).fold(end, f64::max);
        let (start, end) = self.bounds.map_or((start, end), |[from, to]| (from as f64 / 1e6, to as f64 / 1e6));
        // Transcript clocks can lose fractional seconds at the start or end.
        if from < start - 0.001 || to > end + 0.001 {
            return None;
        }
        let (from, to) = (from.max(start), to.min(end));
        let clips: Vec<_> = self.meta.segments.iter().flat_map(|clip| {
            let (Some(start), Some(end)) = (clip.sample_start(), clip.coverage_end()) else { return Vec::new() };
            if start >= to || from >= end {
                return Vec::new();
            }
            let intervals = if clip.track == Track::Mic { vec![(start, end)] } else { self.meta.meeting_intervals(start, end) };
            intervals.into_iter().filter(|&(a, b)| a < to && from < b).map(|(a, b)| (clip, start, a, b)).collect()
        }).collect();
        // Whole chunks are checked, on both tracks of a meeting: a secret may be heard in either.
        let hidden = self.masks.iter().any(|clock| {
            (from..to).contains(clock) || clips.iter().any(|(_, _, a, b)| clock < b && clock + 1.0 > *a)
        });
        (!hidden && clips.iter().any(|(_, _, a, _)| *a < from + 1.0)).then_some((from, to, clips))
    }

    fn playable(&self, store: &AudioStore, range: Range) -> bool {
        self.clips(range).is_some_and(|(_, _, clips)| clips.iter().all(|(clip, _, _, _)| store.has_segment(&self.meta, &clip.file)))
    }

    fn wav(&self, store: &AudioStore, range: Range) -> Option<Vec<u8>> {
        let (from, to, clips) = self.clips(range)?;
        let frames = |seconds: f64| (seconds * SAMPLE_RATE as f64).round() as usize;
        let mut mixed = vec![0.0; frames(to - from)];
        let mut audible = false;
        for (clip, origin, start, end) in clips {
            let samples = store.read_segment(&self.meta, &clip.file).ok()?;
            let overlap = from.max(start);
            let (destination, first) = (frames(overlap - from), frames(overlap - origin));
            let count = frames(to.min(end) - overlap)
                .min(samples.len().saturating_sub(first))
                .min(mixed.len().saturating_sub(destination));
            audible |= count > 0;
            for (output, input) in mixed[destination..destination + count].iter_mut().zip(&samples[first..first + count]) {
                *output += *input;
            }
        }
        // Deleted or changed while it was read.
        (audible && !store.cut_fenced(&self.meta) && store.read_metadata(&store.directory(&self.meta).ok()?).ok().as_ref() == Some(&self.meta))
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
    let directory = state.paths.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let store = AudioStore::open_existing(&directory).map_err(|_| error)?;
        let Some(store) = store else { return Ok(None) };
        Ok(Recording::open(&store, &root, &revision, &device, &policy)?.map(|recording| use_recording(&store, recording)))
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

    #[test]
    fn partially_reclaimed_recording_is_unavailable_even_with_playable_pcm() {
        let (_dir, store, mut meta, root) = sample(1_800_000_000.0);
        assert!(Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().is_some());
        meta.removing_original_audio = Some(true);
        store.update_metadata(&meta).unwrap();
        assert!(Recording::open(&store, &root, ID, DEVICE, &keep(0)).unwrap().is_none());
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
        assert!(redacted.clips(range).is_none());
    }
}
