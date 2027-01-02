use super::{live_record, owner, policy, AudioMetadata, AudioStatus, AudioStore, Recording, Sync, Track};
use crate::audio::{
    familiar::{self, RATE},
    logic::{parse_time, ulid, valid_id},
    recovery::allowed_by_policy,
    store::voices::SavedVoice,
};
use crate::transcribe::{
    logic::wav,
    registration::refinement_locators,
    sherpa::{LocalModels, SPEAKER_MODEL},
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

const UNAVAILABLE: &str = "voice_unavailable";

struct Excerpt {
    samples: Vec<f32>,
    participant: String,
}

/// Use the authenticated registration, not a clock or range supplied by the UI.
fn excerpt(store: &AudioStore, rec: &Recording, root: &Value, device: &str, anchor: usize) -> Option<Excerpt> {
    if rec.bounds.is_some()
        || rec.kept_device.is_some()
        || !rec.masks.is_empty()
        || root["sensitivity"] == "private"
        || root["redactions"].as_u64().unwrap_or(0) != 0
        || !root["corrects"].is_null()
        || root["sync_preview"] == true
    {
        return None;
    }
    let meta = &rec.meta;
    let body = root["body"].as_str()?;
    if body.contains("[已脱敏") || body.to_ascii_lowercase().contains("[redacted") {
        return None;
    }
    let lines = refinement_locators(store, meta, device, body)?;
    let labels = body.split('\n').map(familiar::number).collect::<Vec<_>>();
    let participant = labels.get(anchor).copied().flatten()?;
    if lines.len() != labels.len() {
        return None;
    }
    let frames = lines
        .iter()
        .enumerate()
        .map(|(i, line)| {
            if line.index != i || labels[i] != Some(participant) {
                return 0;
            }
            let Some(clip) = meta.segments.iter().find(|s| s.file == line.file) else {
                return 0;
            };
            let (Some(at), Some(end)) = (clip.sample_start(), clip.coverage_end()) else {
                return 0;
            };
            let from = at + line.frames[0] as f64 / RATE as f64;
            let to = at + line.frames[1] as f64 / RATE as f64;
            if from >= to
                || to > end
                || (clip.track == Track::Sys && meta.meeting_intervals(from, to) != [(from, to)])
            {
                return 0;
            }
            line.frames[1] - line.frames[0]
        })
        .collect::<Vec<_>>();
    let selected = familiar::selection(anchor, &frames);
    if selected.is_empty() {
        return None;
    }
    let mut samples = Vec::new();
    let mut file = "";
    let mut decoded = vec![];
    for (i, count) in selected {
        let line = &lines[i];
        if lines.iter().any(|other| {
            other.index != i
                && other.file == line.file
                && other.frames[0] < line.frames[1]
                && line.frames[0] < other.frames[1]
        }) {
            return None;
        }
        if file != line.file {
            decoded = store.read_segment(meta, &line.file).ok()?;
            file = &line.file;
        }
        if line.frames[1] > decoded.len() {
            return None;
        }
        samples.extend_from_slice(decoded.get(line.frames[0]..line.frames[0] + count)?);
    }
    if store.cut_fenced(meta) || crate::segment_cut::is_replaced(store, meta) {
        return None;
    }
    Some(Excerpt {
        samples,
        participant: participant.into(),
    })
}

fn playable(store: &AudioStore, row: &SavedVoice, rules: &Sync) -> Option<bool> {
    let mut locator = AudioMetadata::with_id(row.reference.clone(), parse_time(&row.start)?);
    locator.t_start.clone_from(&row.start);
    let meta = store.read_metadata(&store.directory(&locator).ok()?).ok()?;
    Some(
        meta.status == AudioStatus::Done
            && allowed_by_policy(rules, &meta)
            && !crate::segment_cut::is_replaced(store, &meta)
            && !meta.segments.is_empty()
            && meta.segments.iter().all(|clip| store.has_segment(&meta, &clip.file)),
    )
}

fn display(store: &AudioStore, row: &SavedVoice, rules: Option<&Sync>) -> Value {
    json!({"id":row.id, "name":row.name, "at":row.start, "seconds":row.seconds,
           "playable":rules.and_then(|r| playable(store, row, r)).unwrap_or(false)})
}

pub(crate) enum Response {
    Json(Value),
    Audio(Vec<u8>),
}

fn compare(
    store: &AudioStore,
    recording: &Recording,
    source: &Excerpt,
    device: &str,
    models: &Path,
    rules: &Sync,
    suggest: bool,
) -> Result<Value, String> {
    let rows = store.saved_voices().map_err(|_| UNAVAILABLE)?;
    let known = rows
        .iter()
        .any(|v| v.reference == recording.meta.id && v.participant == source.participant);
    let mut response = json!({"seconds":source.samples.len() / RATE, "saved":known});
    let other = rows
        .iter()
        .filter(|v| {
            v.device == device
                && v.reference != recording.meta.id
                && !rules.delete_conversations.contains(&v.reference)
        })
        .collect::<Vec<_>>();
    if !known && suggest && !other.is_empty() {
        let vector = LocalModels::new(models)
            .embedding(&source.samples)
            .map_err(|_| UNAVAILABLE)?;
        if let Some(i) = familiar::closest(&vector, other.iter().map(|v| (v.name.as_str(), v.vector.as_slice()))) {
            response["match"] = display(store, other[i], Some(rules));
        }
    }
    let matched = response["match"]["id"].as_str();
    let can_browse = rows.iter().any(|row| {
        row.device == device && Some(row.id.as_str()) != matched && !rules.delete_conversations.contains(&row.reference)
    });
    response["canBrowse"] = json!(can_browse);
    Ok(response)
}

pub(crate) async fn run(
    state: tauri::State<'_, Arc<crate::AppState>>,
    name: &str,
    args: Value,
    visible: impl Fn() -> bool,
) -> Result<Response, String> {
    if !visible() || !owner(&state).await {
        return Err(UNAVAILABLE.into());
    }
    let (guard, route) = state.remote.audio_cleanup_route().await?;
    let device = route.device.clone().ok_or(UNAVAILABLE)?;
    let directory = state.paths.data_dir.clone();
    let transcribe = Arc::clone(&state.audio.transcribe);
    let sample = args["sample"].as_str().map(str::to_owned);
    if matches!(name, "voice_forget" | "voice_rename") {
        let id = sample.filter(|s| valid_id(s)).ok_or(UNAVAILABLE)?;
        let expected = args["expected"].as_str().ok_or(UNAVAILABLE)?.to_owned();
        let replacement = if name == "voice_rename" {
            Some(args["name"].as_str().ok_or(UNAVAILABLE)?.to_owned())
        } else {
            None
        };
        return tokio::task::spawn_blocking(move || {
            let _lease = transcribe.try_acquire_cleanup(Some(&directory)).ok_or("busy")?;
            let store = AudioStore::open_existing(&directory)
                .map_err(|_| UNAVAILABLE)?
                .ok_or(UNAVAILABLE)?;
            store
                .edit_voice(&id, &device, &expected, replacement.as_deref())
                .map_err(|_| UNAVAILABLE)?;
            Ok(Response::Json(Value::Bool(true)))
        })
        .await
        .map_err(|_| UNAVAILABLE)?;
    }
    let saved = if name == "voice_example_play" && sample.is_some() {
        let data = directory.clone();
        Some(
            tokio::task::spawn_blocking(move || {
                AudioStore::open_existing(&data)
                    .ok()??
                    .saved_voices()
                    .ok()?
                    .into_iter()
                    .find(|s| Some(&s.id) == sample.as_ref())
            })
            .await
            .map_err(|_| UNAVAILABLE)?
            .ok_or(UNAVAILABLE)?,
        )
    } else {
        None
    };
    drop(guard);
    let target = if name == "remembered_voices" {
        None
    } else {
        let (id, anchor) = if let Some(saved) = &saved {
            if saved.device != device {
                return Err(UNAVAILABLE.into());
            }
            (saved.reference.clone(), saved.anchor)
        } else {
            let id = args["id"].as_str().ok_or(UNAVAILABLE)?;
            if !valid_id(id) || args["revision"] != id || !args["sample"].is_null() {
                return Err(UNAVAILABLE.into());
            }
            (
                id.to_owned(),
                usize::try_from(args["line"].as_u64().ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?,
            )
        };
        let root = live_record(state.clone(), &id).await?;
        Some((id, anchor, root))
    };
    let policy = policy(&state, &device).await;
    let (_guard, current) = state.remote.audio_cleanup_route().await?;
    if current != route || !visible() || !owner(&state).await {
        return Err(UNAVAILABLE.into());
    }
    let command = name.to_owned();
    let response = tokio::task::spawn_blocking(move || {
        let _lease = if command == "voice_remember" {
            Some(transcribe.try_acquire_cleanup(Some(&directory)).ok_or("busy")?)
        } else {
            None
        };
        let store = AudioStore::open_existing(&directory).map_err(|_| UNAVAILABLE)?;
        let Some((id, anchor, root)) = target else {
            let Some(store) = store else {
                return Ok(Response::Json(json!([])));
            };
            let rules = policy.as_ref().ok();
            let items = store
                .saved_voices()
                .map_err(|_| UNAVAILABLE)?
                .iter()
                .filter(|v| {
                    v.device == device && rules.is_none_or(|r| !r.delete_conversations.contains(&v.reference))
                })
                .map(|v| display(&store, v, rules))
                .collect();
            return Ok(Response::Json(Value::Array(items)));
        };
        let policy = policy?;
        let missing = || {
            if command == "voice_review" {
                Ok(Response::Json(Value::Null))
            } else {
                Err(UNAVAILABLE.to_owned())
            }
        };
        let Some(store) = store else { return missing() };
        let Some(recording) = Recording::open(&store, &root, &id, &device, &policy)? else {
            return missing();
        };
        let Some(clip) = excerpt(&store, &recording, &root, &device, anchor) else {
            return missing();
        };
        if command == "voice_example_play" {
            if let Some(saved) = saved {
                if saved.participant != clip.participant
                    || !store
                        .saved_voices()
                        .map_err(|_| UNAVAILABLE)?
                        .iter()
                        .any(|v| v.id == saved.id)
                {
                    return Err(UNAVAILABLE.into());
                }
            }
            return Ok(Response::Audio(wav(&clip.samples)));
        }
        let models = directory.join("models");
        if !models.join(SPEAKER_MODEL).is_file() {
            return Err(UNAVAILABLE.into());
        }
        if command == "voice_remember" {
            let name = args["name"]
                .as_str()
                .filter(|s| familiar::valid_name(s))
                .ok_or(UNAVAILABLE)?;
            let vector = LocalModels::new(&models)
                .embedding(&clip.samples)
                .map_err(|_| UNAVAILABLE)?;
            let row = SavedVoice {
                id: ulid(),
                reference: id,
                device,
                participant: clip.participant,
                name: name.to_owned(),
                start: recording.meta.t_start.clone(),
                anchor,
                seconds: clip.samples.len() / RATE,
                vector,
            };
            if !allowed_by_policy(&policy, &recording.meta) {
                return Err(UNAVAILABLE.into());
            }
            store.remember_voice(&recording.meta, row).map_err(|_| UNAVAILABLE)?;
            return Ok(Response::Json(Value::Bool(true)));
        }
        compare(
            &store,
            &recording,
            &clip,
            &device,
            &models,
            &policy,
            args["compare"] == true,
        )
        .map(Response::Json)
    })
    .await
    .map_err(|_| UNAVAILABLE)??;
    if !visible() || !owner(&state).await {
        return Err(UNAVAILABLE.into());
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{
        codec,
        logic::{iso, AudioSegment},
        sync::Retention,
    };
    use crate::transcribe::{logic::TranscriptLine, registration};

    const ID: &str = "01J00000000000000000000001";
    const DEVICE: &str = "synthetic-mic";
    const AT: f64 = 1_800_000_000.0;

    fn fixture() -> (tempfile::TempDir, AudioStore, AudioMetadata, Value, Sync) {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), [9; 32]).unwrap();
        let mut meta = AudioMetadata::with_id(ID.into(), AT);
        meta.status = AudioStatus::Done;
        meta.t_end = Some(iso(AT + 6.));
        meta.transcript_device = Some(DEVICE.into());
        meta.meeting_periods = Some(vec![]);
        let segment = AudioSegment::new("mic-0001.enc".into(), Track::Mic, AT, AT + 6., -15.);
        meta.segments.push(segment.clone());
        store.write_metadata(&meta).unwrap();
        store
            .write_segment(&meta, &segment.file, &codec::encode(&vec![0.25; RATE * 6]).unwrap())
            .unwrap();
        let lines = (0..3)
            .map(|i| {
                let mut line = TranscriptLine::new(segment.clone(), "synthetic", "测试发言");
                line.first_frame = i * RATE * 2;
                line.clip_seconds = Some(2.);
                line
            })
            .collect::<Vec<_>>();
        let body = "[10:00:00] 对方 2：合成一\n[10:00:02] 对方 2：合成二\n[10:00:04] 对方 2：合成三";
        assert!(registration::save(&store, &meta, DEVICE, body, &lines));
        let root = json!({"id":ID, "source_ref":ID, "source":"windows.audio", "device":DEVICE,
                          "t_start":meta.t_start,"t_end":meta.t_end, "body":body});
        let policy = Sync {
            retention_days: 0,
            voiceprint: None,
            sample_requests: vec![],
            purge_before: None,
            delete_conversations: vec![],
            relisten: false,
        };
        (dir, store, meta, root, policy)
    }

    #[test]
    fn familiar_voice_requires_an_authorized_original() {
        let (_dir, store, _meta, mut root, mut policy) = fixture();
        let rec = Recording::open(&store, &root, ID, DEVICE, &policy).unwrap().unwrap();
        let audio = excerpt(&store, &rec, &root, DEVICE, 1).unwrap();
        assert_eq!(audio.samples.len(), 6 * RATE);
        assert_eq!(audio.participant, "2");
        assert!(excerpt(&store, &rec, &root, "other", 1).is_none());
        assert!(excerpt(&store, &rec, &root, DEVICE, 99).is_none());
        root["sensitivity"] = json!("private");
        assert!(excerpt(&store, &rec, &root, DEVICE, 1).is_none());
        root["sensitivity"] = json!("normal");
        root["body"] = json!(root["body"].as_str().unwrap().replace("对方 2", "对方 3"));
        assert!(excerpt(&store, &rec, &root, DEVICE, 1).is_none());
        policy.delete_conversations.push(ID.into());
        assert!(Recording::open(&store, &root, ID, DEVICE, &policy).unwrap().is_none());
    }

    #[test]
    fn familiar_voice_cannot_count_overlapping_speech_twice() {
        let (_dir, store, meta, root, rules) = fixture();
        let recording = Recording::open(&store, &root, ID, DEVICE, &rules).unwrap().unwrap();
        let lines = [0, 31000, 64000].map(|start| {
            let mut line = TranscriptLine::new(meta.segments[0].clone(), "synthetic", "合成");
            line.first_frame = start;
            line.clip_seconds = Some(2.);
            line
        });
        assert!(registration::save(&store, &meta, DEVICE, root["body"].as_str().unwrap(), &lines));
        assert!(excerpt(&store, &recording, &root, DEVICE, 1).is_none());
    }

    #[test]
    fn familiar_voice_survives_audio_cleanup_and_cannot_be_resurrected() {
        let (dir, store, meta, root, rules) = fixture();
        let recording = Recording::open(&store, &root, ID, DEVICE, &rules).unwrap().unwrap();
        let sample = excerpt(&store, &recording, &root, DEVICE, 1).unwrap();
        let voice = SavedVoice {
            id: ulid(),
            reference: ID.into(),
            device: DEVICE.into(),
            participant: sample.participant,
            name: "小满".into(),
            start: meta.t_start.clone(),
            anchor: 1,
            seconds: 6,
            vector: vec![0.25; 512],
        };
        for _ in 0..2 {
            store.remember_voice(&meta, voice.clone()).unwrap();
        }
        let rows = store.saved_voices().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(playable(&store, &rows[0], &rules), Some(true));
        let info = display(&store, &rows[0], Some(&rules));
        assert!(info.get("vector").is_none() && info.get("reference").is_none());
        let file = dir.path().join("audio").join(format!("familiar-{ID}.enc"));
        let ciphertext = std::fs::read(&file).unwrap();
        assert!(!ciphertext.windows(voice.name.len()).any(|w| w == voice.name.as_bytes()));
        let interrupted = file.with_extension("enc.next");
        std::fs::write(&interrupted, &ciphertext).unwrap();
        store.edit_voice(&voice.id, DEVICE, &voice.name, None).unwrap();
        assert!(!interrupted.exists());
        assert!(store.saved_voices().unwrap().is_empty());
        assert!(excerpt(&store, &recording, &root, DEVICE, 1).is_some());
        store.remember_voice(&meta, voice.clone()).unwrap();
        let later = AT + 10. * 86_400.;
        store.cleanup(later, &Retention::keep(7), None, &[]).unwrap();
        let reopened = AudioStore::with_key(dir.path(), [9; 32]).unwrap();
        assert_eq!(reopened.saved_voices().unwrap()[0].name, "小满");
        assert_ne!(playable(&reopened, &voice, &rules), Some(true));
        let edit = |device, old, new| reopened.edit_voice(&voice.id, device, old, new);
        assert!(edit("another", "小满", Some("夏至")).is_err());
        assert!(edit(DEVICE, "小满", Some("对方 3")).is_err());
        edit(DEVICE, "小满", Some("夏至")).unwrap();
        assert!(edit(DEVICE, "小满", Some("麦冬")).is_err());
        assert!(edit(DEVICE, "小满", None).is_err());
        let renamed = AudioStore::with_key(dir.path(), [9; 32]).unwrap().saved_voices().unwrap();
        assert_eq!(renamed[0].name, "夏至");
        assert_eq!(renamed[0].id, voice.id);
        assert_eq!(renamed[0].vector, rows[0].vector);
        let ciphertext = std::fs::read(&file).unwrap();
        assert!(!ciphertext.windows("夏至".len()).any(|w| w == "夏至".as_bytes()));
        assert_eq!(
            reopened
                .cleanup(later, &Retention::keep(7), None, &[ID.into()])
                .unwrap(),
            [ID]
        );
        assert!(!file.exists());
        assert!(reopened.saved_voices().unwrap().is_empty());
        assert!(edit(DEVICE, "夏至", Some("麦冬")).is_err());
        assert!(reopened.remember_voice(&meta, voice).is_err());
    }
}
