use super::logic::{parse_time, AudioMetadata, AudioStatus};
use super::store::{AudioStore, StoreError};
use crate::config::is_redirected;
use crate::device::envelope::encode_base64url;
use crate::transcribe::launcher::TranscribeState;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Default)]
pub(crate) struct OriginalAudioSpace {
    pub bytes: u64,
    pub freed_bytes: u64,
    pub incomplete: bool,
    pub file_tokens: Vec<String>,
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

pub(crate) struct PendingSamples {
    pub device: String,
    pub ids: HashSet<String>,
}

struct ConversationFiles {
    meta: AudioMetadata,
    files: Vec<OriginalFile>,
    has_speaker_mapping: bool,
}

struct OriginalFile {
    path: PathBuf,
    size: u64,
    token: String,
}

#[cfg(unix)]
fn file_id(_path: &Path, info: &fs::Metadata) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Ok((info.dev(), info.ino()))
}

#[cfg(windows)]
fn file_id(path: &Path, _info: &fs::Metadata) -> io::Result<(u64, u64)> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    // A metadata-only handle can identify a file even when another program holds its audio open.
    let file = fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(|_| io::Error::last_os_error())?;
    Ok((
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

#[derive(Default)]
pub(crate) struct OriginalAudioCandidates(Vec<ConversationFiles>);

impl OriginalAudioCandidates {
    pub(crate) fn unverified_ids(&self) -> Vec<&str> {
        self.0
            .iter()
            .filter(|c| c.meta.transcript_device.is_none())
            .map(|c| c.meta.id.as_str())
            .collect()
    }

    pub(crate) fn needs_sample_check(&self) -> bool {
        self.0.iter().any(|c| c.has_speaker_mapping)
    }

    pub(crate) fn space(
        self,
        devices: &[String],
        confirmed: &HashMap<String, SavedTranscript>,
        samples: Option<&PendingSamples>,
    ) -> OriginalAudioSpace {
        let mut result = OriginalAudioSpace::default();
        for file in self.eligible(devices, confirmed, samples).flat_map(|c| c.files) {
            result.bytes += file.size;
            result.file_tokens.push(file.token);
        }
        result
    }

    fn eligible<'a>(
        self,
        devices: &'a [String],
        confirmed: &'a HashMap<String, SavedTranscript>,
        samples: Option<&'a PendingSamples>,
    ) -> impl Iterator<Item = ConversationFiles> + 'a {
        self.0
            .into_iter()
            .filter_map(move |mut c| {
                let device = c.meta.transcript_device.as_deref().or_else(|| {
                    confirmed
                        .get(&c.meta.id)
                        .filter(|p| p.matches(&c.meta, devices))
                        .map(|p| p.device.as_str())
                })?;
                let current = samples.filter(|s| s.device == device);
                if c.meta.removing_original_audio != Some(true) && (current.is_some_and(|s| s.ids.contains(&c.meta.id))
                    || (c.has_speaker_mapping && current.is_none()))
                {
                    return None;
                }
                c.meta.transcript_device = Some(device.to_owned());
                Some(c)
            })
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
    samples: Option<&PendingSamples>,
    selected: &HashSet<String>,
) -> Result<OriginalAudioSpace, String> {
    // Hold the same in-process and OS file locks as retention, including during the
    // fresh eligibility scan. The recorder only writes segments of open conversations.
    let _guard = transcribe
        .try_acquire_cleanup(Some(data_dir))
        .ok_or("local_space_busy")?;
    let unavailable = |_| "local_space_unavailable".to_string();
    let Some(store) = AudioStore::open_existing(data_dir).map_err(unavailable)? else {
        return Ok(OriginalAudioSpace::default());
    };
    reclaim_selected(&store, devices, confirmed, samples, selected, |path| fs::remove_file(path)).map_err(unavailable)
}

fn reclaim_selected(
    store: &AudioStore, devices: &[String], confirmed: &HashMap<String, SavedTranscript>, samples: Option<&PendingSamples>,
    selected: &HashSet<String>, mut remove: impl FnMut(&Path) -> io::Result<()>,
) -> Result<OriginalAudioSpace, StoreError> {
    let mut result = OriginalAudioSpace::default();
    for mut recording in candidates(store, devices)?.eligible(devices, confirmed, samples) {
        let requested = recording.files.iter().any(|file| selected.contains(&file.token));
        if requested && recording.meta.removing_original_audio != Some(true) {
            // A locked file can survive the first pass. Fence all original audio before unlinking any of it.
            recording.meta.removing_original_audio = Some(true);
            recording.meta.relisten = None;
            recording.meta.cut_registration_pending = None;
            store.update_metadata(&recording.meta)?;
        }
        for file in recording.files {
            if selected.contains(&file.token) {
                match remove(&file.path) {
                    Ok(()) => {
                        result.freed_bytes += file.size;
                        continue;
                    }
                    Err(error) if error.kind() == ErrorKind::NotFound => continue,
                    Err(_) => result.incomplete = true,
                }
            }
            result.bytes += file.size;
            result.file_tokens.push(file.token);
        }
    }
    Ok(result)
}

fn candidates(
    store: &AudioStore,
    devices: &[String],
) -> Result<OriginalAudioCandidates, StoreError> {
    let mut candidates = OriginalAudioCandidates::default();
    for meta in store.conversations()?.conversations {
        if store.cut_fenced(&meta) || meta.status != AudioStatus::Done
            || meta.manually_recovered == Some(true)
            || !matches!(store.kept_original(&meta, None), Ok(false))
            || meta
                .transcript_device
                .as_ref()
                .is_some_and(|device| !devices.contains(device))
        {
            continue;
        }
        let directory = store.directory(&meta)?;
        let (has_speaker_mapping, speakers) = match store.read_private(&meta, "speakers.json") {
            Ok(None) => (false, None),
            Ok(Some(bytes)) => match serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|v| v["hub"].as_array().map(|rows| !rows.is_empty()))
            {
                Some(mapped) => (mapped, Some(encode_base64url(&Sha256::digest(bytes)))),
                None if meta.removing_original_audio == Some(true) => (false, None),
                None => continue,
            },
            Err(_) if meta.removing_original_audio == Some(true) => (false, None),
            Err(_) => continue,
        };
        let has_speaker_mapping = has_speaker_mapping && meta.removing_original_audio != Some(true);
        let mut files = Vec::new();
        let mut seen = HashSet::new();
        for segment in &meta.segments {
            if !seen.insert(&segment.file) {
                continue;
            }
            let path = directory.join(&segment.file);
            match fs::symlink_metadata(&path) {
                Ok(info) if info.is_file() && !is_redirected(&info) => {
                    let identity = (
                        file_id(&path, &info)?,
                        info.len(),
                        info.modified()?,
                        info.created().ok(),
                    );
                    let stamp = (
                        &meta.id,
                        &meta.t_start,
                        &meta.t_end,
                        &segment.file,
                        identity,
                        &speakers,
                    );
                    let encoded = serde_json::to_vec(&stamp).map_err(io::Error::other)?;
                    let token = encode_base64url(&Sha256::digest(encoded));
                    files.push(OriginalFile {
                        path,
                        size: info.len(),
                        token,
                    });
                }
                Ok(_) => {} // The audio store never writes links, junctions or directories as segments.
                Err(error) if error.kind() == ErrorKind::NotFound => {} // Already reclaimed.
                Err(error) => return Err(error.into()),
            }
        }
        if files.is_empty() {
            continue;
        }
        candidates.0.push(ConversationFiles {
            meta,
            files,
            has_speaker_mapping,
        });
    }
    Ok(candidates)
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
    fn retention_cache_failure_still_allows_an_unrelated_explicit_delete() {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), [3; 32]).unwrap();
        let saved = clip(&store, 1, AudioStatus::Done, Some(LOCAL));
        let other = clip(&store, 2, AudioStatus::Closed, Some(LOCAL));
        for segment in &saved.segments {
            let data = crate::audio::codec::encode(&vec![0.2; 64000]).unwrap();
            store.write_segment(&saved, &segment.file, &data).unwrap();
        }
        crate::audio::retention::keep_fixture(&store, &saved, LOCAL);
        let invalid = store.directory(&saved).unwrap().join("speakers.json");
        fs::create_dir(&invalid).unwrap();
        let pending = crate::audio::store::TRANSCRIPT;
        store.write_private(&saved, pending, b"synthetic").unwrap();
        let now = START + 2.0 * 86_400.0;
        let policy = crate::audio::sync::Retention::keep(1);
        assert!(store.cleanup(now, &policy, None, &[other.id.clone()]).is_err());
        assert!(invalid.is_dir());
        assert!(store.read_private(&saved, pending).unwrap().is_none());
        assert!(!store.directory(&other).unwrap().exists());
        assert!(store.kept_original(&saved, Some(LOCAL)).unwrap());
        assert_eq!(store.cleanup(now, &policy, None, &[saved.id.clone()]).unwrap(), [saved.id]);
    }

    #[test]
    fn retention_protects_only_the_chosen_recording_even_with_a_stale_space_estimate() {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), [3; 32]).unwrap();
        let devices = [LOCAL.to_owned()];
        let none = HashMap::new();
        let saved = clip(&store, 1, AudioStatus::Done, Some(LOCAL));
        let other = clip(&store, 2, AudioStatus::Done, Some(LOCAL));
        for recording in [&saved, &other] {
            for segment in &recording.segments {
                let data = crate::audio::codec::encode(&vec![0.2; 64000]).unwrap();
                store.write_segment(recording, &segment.file, &data).unwrap();
            }
        }
        let estimate = || candidates(&store, &devices).unwrap().space(&devices, &none, None);
        let before = estimate();
        let selected = before.file_tokens.into_iter().collect();
        crate::audio::retention::keep_fixture(&store, &saved, LOCAL);
        assert_eq!(estimate().bytes, before.bytes / 2);
        let report = reclaim_selected(&store, &devices, &none, None, &selected, |p| fs::remove_file(p)).unwrap();
        assert_eq!(report.freed_bytes, before.bytes / 2);
        assert!(saved.segments.iter().all(|s| store.has_segment(&saved, &s.file)));
        assert!(!other.segments.iter().any(|s| store.has_segment(&other, &s.file)));
        assert_eq!(estimate().bytes, 0);
    }

    #[test]
    fn local_space_preserves_unproven_audio_and_nonaudio_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let devices = [LOCAL.to_owned()];
        let transcribe = Arc::new(TranscribeState::default());
        let none = HashMap::new();
        assert_eq!(
            scan(root, &devices)
                .unwrap()
                .space(&devices, &none, None)
                .bytes,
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
            .write_private(&saved, "speakers.json", br#"{"hub":[]}"#)
            .unwrap();
        let saved_dir = store.directory(&saved).unwrap();
        let audio_bytes = fs::metadata(saved_dir.join("mic-0001.enc")).unwrap().len();
        let offline = scan(root, &devices).unwrap().space(&devices, &none, None);
        assert_eq!(offline.bytes, 2 * audio_bytes);
        let online = serde_json::from_slice::<Vec<Value>>(&fs::read(&history_file).unwrap())
            .unwrap()
            .iter()
            .filter_map(SavedTranscript::from_record)
            .collect();
        let before = scan(root, &devices).unwrap().space(&devices, &online, None);
        assert_eq!(before.bytes, 4 * audio_bytes);
        let selected = before.file_tokens.iter().cloned().collect();

        let worker = WorkerLock::try_acquire(root).unwrap().unwrap();
        assert_eq!(
            reclaim(root, &transcribe, &devices, &online, None, &selected).unwrap_err(),
            "local_space_busy"
        );
        assert!(saved_dir.join("mic-0001.enc").exists());
        drop(worker);
        let outcome = reclaim(root, &transcribe, &devices, &online, None, &selected).unwrap();
        assert_eq!(
            (outcome.bytes, outcome.freed_bytes, outcome.incomplete),
            (0, before.bytes, false)
        );
        assert_eq!(
            reclaim(root, &transcribe, &devices, &online, None, &selected)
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

    #[test]
    fn locked_original_stays_fenced_and_can_be_reclaimed_offline() {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::open(dir.path()).unwrap();
        let devices = [LOCAL.to_owned()];
        let mut original = clip(&store, 1, AudioStatus::Done, None);
        original.relisten = Some(serde_json::from_value(json!({
            "lines":[{"file":original.segments[1].file,"clock":"12:00:00","start_ms":1,"frames":16000}],
            "body_digest":vec![0; 32],"pending":null,
        })).unwrap());
        store.update_metadata(&original).unwrap();
        store.write_private(&original, "speakers.json", br#"{"hub":[{}]}"#).unwrap();
        let history = HashMap::from([SavedTranscript::from_record(&transcript(&original, LOCAL, "Fictional minutes")).unwrap()]);
        let pending = PendingSamples { device: LOCAL.into(), ids: HashSet::new() };
        let preview = candidates(&store, &devices).unwrap().space(&devices, &history, Some(&pending));
        let path = store.directory(&original).unwrap();
        let locked = &original.segments[1].file;
        let outcome = reclaim_selected(&store, &devices, &history, Some(&pending), &preview.file_tokens.into_iter().collect(), |file| {
            assert_eq!(store.read_metadata(&path).unwrap().removing_original_audio, Some(true));
            if file.ends_with(locked) { return Err(io::Error::from(ErrorKind::PermissionDenied)); }
            fs::remove_file(file)
        }).unwrap();
        assert!(outcome.incomplete);
        assert!(outcome.freed_bytes > 0);
        assert!(path.join(locked).is_file());
        let marked = store.read_metadata(&path).unwrap();
        assert!(marked.relisten.is_none());
        assert!(!store.has_segment(&marked, locked));
        assert!(store.read_segment(&marked, locked).is_err());
        let offline = candidates(&store, &devices).unwrap().space(&devices, &HashMap::new(), None);
        assert_eq!(offline.bytes, outcome.bytes);
        let retry = reclaim_selected(&store, &devices, &HashMap::new(), None, &offline.file_tokens.into_iter().collect(),
            |file| fs::remove_file(file)).unwrap();
        assert_eq!((retry.bytes, retry.freed_bytes, retry.incomplete), (0, offline.bytes, false));
        assert!(!path.join(locked).exists());
        assert!(store.read_private(&marked, "speakers.json").unwrap().is_some());
    }

    #[test]
    fn confirmation_only_removes_originals_listed_in_the_preview() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let store = AudioStore::open(root).unwrap();
        let devices = [LOCAL.to_owned()];
        let history = HashMap::new();
        let state = Arc::new(TranscribeState::default());
        let first = clip(&store, 1, AudioStatus::Done, Some(LOCAL));
        let preview = scan(root, &devices)
            .unwrap()
            .space(&devices, &history, None);
        let selected = preview.file_tokens.into_iter().collect();
        let later = clip(&store, 2, AudioStatus::Done, Some(LOCAL));
        let after = reclaim(root, &state, &devices, &history, None, &selected).unwrap();
        assert_eq!(after.freed_bytes, preview.bytes);
        assert_eq!(after.bytes, preview.bytes);
        assert_eq!(after.file_tokens.len(), later.segments.len());
        assert!(after
            .file_tokens
            .iter()
            .all(|token| !selected.contains(token)));
        for segment in &first.segments {
            assert!(!store
                .directory(&first)
                .unwrap()
                .join(&segment.file)
                .exists());
            assert!(store
                .directory(&later)
                .unwrap()
                .join(&segment.file)
                .is_file());
        }
    }

    #[tokio::test]
    async fn local_space_follows_the_active_pairing_and_protects_old_and_revoked_audio() {
        use crate::config::AppPaths;
        use crate::device::binding::{
            write_hub_binding, write_remote_link, HubBinding, RemoteDeviceLink, BINDING_FILE,
        };
        use crate::device::{envelope::DeviceKeyPair, switch::RemoteCoordinator};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let paths = AppPaths {
            data_dir: root.into(),
            runtime_dir: root.into(),
            bun_exe: root.join("bun"),
        };
        let pair = |id: &str, frozen| {
            let key = DeviceKeyPair::generate();
            let link = RemoteDeviceLink {
                hub_id: key.hub_id(),
                hub_pk: key.public_key_base64url(),
                device_id: id.into(),
                frozen,
                hub_name: None,
                role: "admin".into(),
                addrs: Vec::new(),
                manual_addr: None,
                last_direct_addr: None,
                relay: None,
            };
            write_remote_link(root, &link).unwrap();
            link
        };
        let old = pair("win-aaaaaaaa", true);
        let mut active = pair("win-bbbbbbbb", false);
        let local = "win-cccccccc";
        fs::write(
            root.join("windows-device.json"),
            json!({ "device": local }).to_string(),
        )
        .unwrap();
        fs::write(root.join("history.db"), b"retained local history").unwrap();
        let store = AudioStore::open(root).unwrap();
        let old_clip = clip(&store, 1, AudioStatus::Done, Some(&old.device_id));
        let local_clip = clip(&store, 3, AudioStatus::Done, Some(local));
        let local_route = RemoteCoordinator::new(paths.clone())
            .audio_cleanup_route()
            .await
            .unwrap()
            .1;
        assert_eq!(local_route.device.as_deref(), Some(local));
        write_hub_binding(
            root,
            &HubBinding::remote_committed(2, active.hub_id.clone(), active.hub_pk.clone()),
        )
        .unwrap();
        let remote_store = AudioStore::open(root).unwrap();
        let active_clip = clip(&remote_store, 2, AudioStatus::Done, Some(&active.device_id));
        let coordinator = RemoteCoordinator::new(paths.clone());
        let (lock, route) = coordinator.audio_cleanup_route().await.unwrap();
        assert_ne!(route.scope, local_route.scope);
        assert_eq!(route.device.as_ref(), Some(&active.device_id));
        let devices = route.device.as_slice();
        let history = HashMap::new();
        let preview = scan(root, devices).unwrap().space(devices, &history, None);
        let result = reclaim(
            root,
            &Arc::new(TranscribeState::default()),
            devices,
            &history,
            None,
            &preview.file_tokens.into_iter().collect(),
        )
        .unwrap();
        assert!(result.freed_bytes > 0);
        assert!(!remote_store
            .directory(&active_clip)
            .unwrap()
            .join("mic-0001.enc")
            .exists());
        for meta in [old_clip, local_clip] {
            assert!(store
                .directory(&meta)
                .unwrap()
                .join("mic-0001.enc")
                .is_file());
        }
        drop(lock);
        active.frozen = true;
        write_remote_link(root, &active).unwrap();
        assert!(coordinator.audio_cleanup_route().await.is_err());
        fs::write(root.join(BINDING_FILE), b"invalid binding").unwrap();
        assert!(coordinator.audio_cleanup_route().await.is_err());
        assert!(RemoteCoordinator::new(paths)
            .audio_cleanup_route()
            .await
            .is_err());
    }

    #[test]
    fn confirmation_preserves_a_replaced_segment_and_new_segments_of_the_same_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let store = AudioStore::open(root).unwrap();
        let devices = [LOCAL.to_owned()];
        let history = HashMap::new();
        let state = Arc::new(TranscribeState::default());
        let mut meta = clip(&store, 1, AudioStatus::Done, Some(LOCAL));
        let preview = scan(root, &devices)
            .unwrap()
            .space(&devices, &history, None);
        let selected = preview.file_tokens.into_iter().collect();
        let folder = store.directory(&meta).unwrap();
        // Replace with another file of exactly the same length at the same path.
        store
            .write_segment(&meta, "mic-0002.enc", b"replaced audio!")
            .unwrap();
        let replacement = fs::read(folder.join("mic-0002.enc")).unwrap();
        assert_eq!(replacement.len() as u64, preview.bytes / 2);
        store
            .write_segment(&meta, "mic-0003.enc", b"new audio")
            .unwrap();
        meta.segments.push(AudioSegment::new(
            "mic-0003.enc".into(),
            Track::Mic,
            START,
            START + 4.0,
            -15.0,
        ));
        store.write_metadata(&meta).unwrap();
        let after = reclaim(root, &state, &devices, &history, None, &selected).unwrap();
        assert_eq!(after.freed_bytes, preview.bytes / 2);
        assert!(!folder.join("mic-0001.enc").exists());
        assert_eq!(fs::read(folder.join("mic-0002.enc")).unwrap(), replacement);
        assert!(folder.join("mic-0003.enc").is_file());
    }

    #[test]
    fn a_pending_listening_sample_keeps_its_original_until_the_hub_releases_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let store = AudioStore::open(root).unwrap();
        let meta = clip(&store, 1, AudioStatus::Done, Some(LOCAL));
        store
            .write_private(&meta, "speakers.json", br#"{"hub":[{"local":"S1"}]}"#)
            .unwrap();
        let path = store.directory(&meta).unwrap().join(&meta.segments[0].file);
        let original = fs::read(&path).unwrap();
        let devices = [LOCAL.to_owned()];
        let history = HashMap::new();
        let state = Arc::new(TranscribeState::default());
        let clear = PendingSamples {
            device: LOCAL.into(),
            ids: HashSet::new(),
        };
        let scan_space = |samples: Option<&PendingSamples>| {
            scan(root, &devices)
                .unwrap()
                .space(&devices, &history, samples)
        };
        assert_eq!(scan_space(None).bytes, 0);
        let preview = scan_space(Some(&clear));
        assert!(preview.bytes > 0);
        let selected = preview.file_tokens.into_iter().collect();
        let waiting = PendingSamples {
            device: LOCAL.into(),
            ids: HashSet::from([meta.id]),
        };
        assert_eq!(
            reclaim(root, &state, &devices, &history, Some(&waiting), &selected)
                .unwrap()
                .freed_bytes,
            0
        );
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(
            reclaim(root, &state, &devices, &history, Some(&clear), &selected)
                .unwrap()
                .freed_bytes,
            preview.bytes
        );
        assert!(!path.exists());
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
            .space(&devices, &HashMap::new(), None);
        let selected = before.file_tokens.iter().cloned().collect();
        let first = reclaim(root, &state, &devices, &HashMap::new(), None, &selected).unwrap();
        assert!(held_path.is_file());
        assert!(first.incomplete);
        assert!(first.freed_bytes > 0);
        assert_eq!(first.bytes, held.metadata().unwrap().len());
        assert_eq!(before.bytes, first.bytes + first.freed_bytes);
        drop(held);
        let retry = reclaim(root, &state, &devices, &HashMap::new(), None, &selected).unwrap();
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
