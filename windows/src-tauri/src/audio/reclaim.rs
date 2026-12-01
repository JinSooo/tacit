use super::logic::{parse_time, AudioMetadata, AudioStatus};
use super::store::{AudioStore, StoreError};
use crate::config::is_redirected;
use crate::transcribe::launcher::TranscribeState;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OriginalAudioSpace {
    pub bytes: u64,
    pub freed_bytes: u64,
    pub incomplete: bool,
}

pub(crate) struct SavedTranscript {
    device: String,
    start: f64,
    end: f64,
}

impl SavedTranscript {
    pub(crate) fn from_record(record: &Value) -> Option<(String, Self)> {
        let id = record["id"].as_str()?;
        if record["source"].as_str() != Some("windows.audio")
            || record["redacted_private"].as_bool() == Some(true)
            || record["source_ref"].as_str() != Some(id)
            || !record["body"]
                .as_str()
                .is_some_and(|body| !body.trim().is_empty())
        {
            return None;
        }
        Some((
            id.into(),
            Self {
                device: record["device"].as_str()?.into(),
                start: parse_time(record["t_start"].as_str()?)?,
                end: parse_time(record["t_end"].as_str()?)?,
            },
        ))
    }

    fn matches(&self, meta: &AudioMetadata, devices: &[String]) -> bool {
        devices.contains(&self.device)
            && parse_time(&meta.t_start) == Some(self.start)
            && meta.t_end.as_deref().and_then(parse_time) == Some(self.end)
    }
}

#[derive(Default)]
pub(crate) struct OriginalAudioCandidates {
    proven: Vec<(PathBuf, u64)>,
    unverified: Vec<(AudioMetadata, Vec<(PathBuf, u64)>)>,
}

impl OriginalAudioCandidates {
    pub(crate) fn unverified_ids(&self) -> Vec<&str> {
        self.unverified
            .iter()
            .map(|(meta, _)| meta.id.as_str())
            .collect()
    }

    pub(crate) fn space(
        self,
        devices: &[String],
        confirmed: &HashMap<String, SavedTranscript>,
    ) -> OriginalAudioSpace {
        OriginalAudioSpace {
            bytes: self
                .eligible(devices, confirmed)
                .map(|(_, size)| size)
                .sum(),
            ..Default::default()
        }
    }

    fn eligible<'a>(
        self,
        devices: &'a [String],
        confirmed: &'a HashMap<String, SavedTranscript>,
    ) -> impl Iterator<Item = (PathBuf, u64)> + 'a {
        self.proven.into_iter().chain(
            self.unverified
                .into_iter()
                .filter_map(move |(meta, files)| {
                    confirmed
                        .get(&meta.id)
                        .filter(|proof| proof.matches(&meta, devices))
                        .map(|_| files)
                })
                .flatten(),
        )
    }
}

pub(super) fn scan(data_dir: &Path, devices: &[String]) -> Result<OriginalAudioCandidates, String> {
    if devices.is_empty() {
        return Ok(OriginalAudioCandidates::default());
    }
    let unavailable = |_| "local_space_unavailable".to_string();
    let Some(store) = AudioStore::open_existing(data_dir).map_err(unavailable)? else {
        return Ok(OriginalAudioCandidates::default());
    };
    candidates(&store, devices).map_err(unavailable)
}

pub(super) fn reclaim(
    data_dir: &Path,
    transcribe: &Arc<TranscribeState>,
    devices: &[String],
    confirmed: &HashMap<String, SavedTranscript>,
) -> Result<OriginalAudioSpace, String> {
    // Hold the same in-process and OS file locks as retention, including during the
    // fresh eligibility scan. The recorder only writes segments of open conversations.
    let _guard = transcribe
        .try_acquire_cleanup(Some(data_dir))
        .ok_or("local_space_busy")?;
    Ok(remove_files(
        scan(data_dir, devices)?.eligible(devices, confirmed),
    ))
}

fn candidates(
    store: &AudioStore,
    devices: &[String],
) -> Result<OriginalAudioCandidates, StoreError> {
    let mut candidates = OriginalAudioCandidates::default();
    for meta in store.conversations()?.conversations {
        if meta.status != AudioStatus::Done
            || meta
                .transcript_device
                .as_ref()
                .is_some_and(|device| !devices.contains(device))
        {
            continue;
        }
        let directory = store.directory(&meta)?;
        let mut files = Vec::new();
        let mut seen = HashSet::new();
        for segment in &meta.segments {
            if !seen.insert(&segment.file) {
                continue;
            }
            let path = directory.join(&segment.file);
            match fs::symlink_metadata(&path) {
                Ok(info) if info.is_file() && !is_redirected(&info) => {
                    files.push((path, info.len()));
                }
                Ok(_) => {} // The audio store never writes links, junctions or directories as segments.
                Err(error) if error.kind() == ErrorKind::NotFound => {} // Already reclaimed.
                Err(error) => return Err(error.into()),
            }
        }
        if meta.transcript_device.is_some() {
            candidates.proven.extend(files);
        } else if !files.is_empty() {
            candidates.unverified.push((meta, files));
        }
    }
    Ok(candidates)
}

fn remove_files(files: impl IntoIterator<Item = (PathBuf, u64)>) -> OriginalAudioSpace {
    let mut result = OriginalAudioSpace::default();
    for (path, size) in files {
        match fs::remove_file(path) {
            Ok(()) => result.freed_bytes += size,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => {
                result.bytes += size;
                result.incomplete = true;
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::logic::{iso, AudioSegment, Track};
    use crate::transcribe::launcher::WorkerLock;
    use serde_json::json;

    const LOCAL: &str = "win-local";
    const OTHER: &str = "win-other";
    const START: f64 = 1_760_000_000.0;

    fn clip(
        store: &AudioStore,
        index: u32,
        status: AudioStatus,
        proof: Option<&str>,
    ) -> AudioMetadata {
        let mut meta = AudioMetadata::with_id(format!("01J{index:023}"), START);
        if status != AudioStatus::Open {
            meta.t_end = Some(iso(START + 4.0));
            meta.transition(AudioStatus::Closed, START + 4.0, None)
                .unwrap();
            if status != AudioStatus::Closed {
                meta.transition(
                    status,
                    START + 5.0,
                    (status == AudioStatus::Failed).then(|| "test_failure".into()),
                )
                .unwrap();
            }
        }
        meta.transcript_device = proof.map(str::to_owned);
        for i in 1..=2 {
            let name = format!("mic-{i:04}.enc");
            store
                .write_segment(&meta, &name, b"synthetic audio")
                .unwrap();
            meta.segments.push(AudioSegment::new(
                name,
                Track::Mic,
                START,
                START + 4.0,
                -15.0,
            ));
        }
        store.write_metadata(&meta).unwrap();
        meta
    }

    fn transcript(meta: &AudioMetadata, device: &str, body: &str) -> Value {
        json!({
            "id": meta.id, "source_ref": meta.id, "source": "windows.audio", "device": device,
            "t_start": meta.t_start, "t_end": meta.t_end, "body": body
        })
    }

    #[test]
    fn local_space_preserves_unproven_audio_and_nonaudio_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let devices = [LOCAL.to_owned()];
        let transcribe = Arc::new(TranscribeState::default());
        let none = HashMap::new();
        assert_eq!(
            scan(root, &devices).unwrap().space(&devices, &none).bytes,
            0
        );
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
        let store = AudioStore::open(root).unwrap();
        let saved = clip(&store, 1, AudioStatus::Done, Some(LOCAL));
        let legacy = clip(&store, 2, AudioStatus::Done, None);
        let other = clip(&store, 3, AudioStatus::Done, Some(OTHER));
        let empty = clip(&store, 4, AudioStatus::Done, None);
        let unknown = clip(&store, 5, AudioStatus::Done, None);
        let mut protected = vec![other, empty.clone(), unknown.clone()];
        for (i, status) in [
            AudioStatus::Open,
            AudioStatus::Closed,
            AudioStatus::WaitingMe,
            AudioStatus::Failed,
            AudioStatus::Skipped,
        ]
        .into_iter()
        .enumerate()
        {
            protected.push(clip(&store, 6 + i as u32, status, None));
        }
        let plain = clip(&store, 11, AudioStatus::Done, Some(LOCAL));
        fs::write(
            store.directory(&plain).unwrap().join("meta.json"),
            plain.encoded().unwrap(),
        )
        .unwrap();
        protected.push(plain);
        let history = json!([
            transcript(&saved, LOCAL, "The fictional launch date is Friday."),
            transcript(&legacy, LOCAL, "The fictional venue is the library."),
            transcript(&empty, LOCAL, ""),
            transcript(&unknown, OTHER, "This record belongs to another PC."),
        ]);
        let history = serde_json::to_vec(&history).unwrap();
        let history_file = root.join("synthetic-history.json");
        fs::write(&history_file, &history).unwrap();
        let preserved = [
            "outbox-windows/pending.enc",
            "models/download.partial",
            "backup/history.db",
            "windows-collector.json",
        ];
        for file in preserved {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, file).unwrap();
        }
        store
            .write_private(&saved, "speakers.json", b"speaker metadata")
            .unwrap();
        let saved_dir = store.directory(&saved).unwrap();
        let audio_bytes = fs::metadata(saved_dir.join("mic-0001.enc")).unwrap().len();
        let offline = scan(root, &devices).unwrap().space(&devices, &none);
        assert_eq!(offline.bytes, 2 * audio_bytes);
        let online = serde_json::from_slice::<Vec<Value>>(&fs::read(&history_file).unwrap())
            .unwrap()
            .iter()
            .filter_map(SavedTranscript::from_record)
            .collect();
        let before = scan(root, &devices).unwrap().space(&devices, &online);
        assert_eq!(before.bytes, 4 * audio_bytes);

        let worker = WorkerLock::try_acquire(root).unwrap().unwrap();
        assert_eq!(
            reclaim(root, &transcribe, &devices, &online).unwrap_err(),
            "local_space_busy"
        );
        assert!(saved_dir.join("mic-0001.enc").exists());
        drop(worker);
        let outcome = reclaim(root, &transcribe, &devices, &online).unwrap();
        assert_eq!(
            (outcome.bytes, outcome.freed_bytes, outcome.incomplete),
            (0, before.bytes, false)
        );
        assert_eq!(
            reclaim(root, &transcribe, &devices, &online)
                .unwrap()
                .freed_bytes,
            0
        );
        assert_eq!(fs::read(history_file).unwrap(), history);
        for file in preserved {
            assert_eq!(fs::read(root.join(file)).unwrap(), file.as_bytes());
        }
        for meta in &protected {
            assert!(meta.segments.iter().all(|s| store
                .directory(meta)
                .unwrap()
                .join(&s.file)
                .is_file()));
        }
        assert!(store
            .read_private(&saved, "speakers.json")
            .unwrap()
            .is_some());
        assert!(saved_dir.join("meta.json").is_file());
        println!(
            "original audio: offline before={} B, online before={} B, freed={} B, retry=0 B, remaining={} B; preserved {} conversations, transcript text, outbox, model download, backup, settings, speaker metadata",
            offline.bytes, before.bytes, outcome.freed_bytes, outcome.bytes, protected.len()
        );
    }

    #[cfg(windows)]
    #[test]
    fn local_space_reports_locked_files_and_retries_them() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let store = AudioStore::open(root).unwrap();
        let meta = clip(&store, 1, AudioStatus::Done, Some(LOCAL));
        let devices = [LOCAL.to_owned()];
        let state = Arc::new(TranscribeState::default());
        let held_path = store.directory(&meta).unwrap().join("mic-0002.enc");
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&held_path)
            .unwrap();
        let before = scan(root, &devices)
            .unwrap()
            .space(&devices, &HashMap::new());
        let first = reclaim(root, &state, &devices, &HashMap::new()).unwrap();
        assert!(held_path.is_file());
        assert!(first.incomplete);
        assert!(first.freed_bytes > 0);
        assert_eq!(first.bytes, held.metadata().unwrap().len());
        assert_eq!(before.bytes, first.bytes + first.freed_bytes);
        drop(held);
        let retry = reclaim(root, &state, &devices, &HashMap::new()).unwrap();
        assert_eq!(
            (retry.bytes, retry.freed_bytes, retry.incomplete),
            (0, first.bytes, false)
        );
        assert!(!held_path.exists());
        println!(
            "locked original audio: before={} B, first freed={} B, first remaining={} B, retry freed={} B, remaining={} B",
            before.bytes, first.freed_bytes, first.bytes, retry.freed_bytes, retry.bytes
        );
    }
}
