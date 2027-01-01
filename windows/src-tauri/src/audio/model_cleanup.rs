//! Only optional, re-downloadable assets from the bundled transcription catalogue.
use crate::config::is_redirected;
use crate::device::envelope::{encode_base64url, encode_hex};
use crate::local_storage::allocation;
use crate::transcribe::{
    launcher::WorkerLock,
    quality::{Model, Quality, Settings, SETTINGS_FILE},
};
use crate::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Arc,
};

const BUSY: &str = "local_space_busy";
const CHANGED: &str = "local_space_changed";
const FAILED: &str = "local_space_unavailable";

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Selection {
    quality: Quality,
    bytes: u64,
    incomplete: bool,
    token: String,
}

fn eligible(candidate: Quality, selected: Quality, busy: bool) -> bool {
    !busy && candidate != Quality::Fast && candidate != selected
}

// A cloud transcription setting can still have a saved local preference.
fn selected(root: &Path) -> Result<Quality, &'static str> {
    let path = root.join(SETTINGS_FILE);
    match path.symlink_metadata() {
        Ok(m)
            if m.is_file()
                && !is_redirected(&m)
                && m.len() <= 65_536
                && allocation(&path, &m).is_ok_and(|a| a.links == 1) =>
        {
            ()
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        _ => return Err(FAILED),
    }
    let settings = Settings::read(root).map_err(|_| FAILED)?;
    match settings.quality.as_deref() {
        None | Some("fast") => Ok(Quality::Fast),
        Some("precise") => Ok(Quality::Precise),
        Some("high") => Ok(Quality::High),
        _ => Err(FAILED),
    }
}

struct Candidate<'a> {
    path: PathBuf,
    digest: &'a str,
    #[cfg(windows)]
    identity: (u64, u64),
}

fn catalogue_files<'a>(
    root: &Path,
    quality: Quality,
    model: &'a Model,
) -> io::Result<Option<(Selection, Vec<Candidate<'a>>)>> {
    let models = root.join("models");
    let directory = models.join(&model.directory);
    for path in [root, &models, &directory] {
        let metadata = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        if !metadata.is_dir() || is_redirected(&metadata) {
            return Ok(None);
        }
    }
    // Never recurse into staging folders or remove an unrecognised item.
    for entry in fs::read_dir(&directory)? {
        let entry = entry?;
        let name = entry.file_name();
        if name.to_str().is_some_and(super::model_stage::staging_name) {
            let meta = entry.path().symlink_metadata()?;
            if meta.is_dir() && !is_redirected(&meta) {
                continue;
            }
        }
        if !model.files.iter().any(|f| f.file.as_str() == name) {
            return Ok(None);
        }
    }

    let mut token = Sha256::new();
    let mut bytes = 0;
    let mut files = Vec::new();
    for spec in &model.files {
        let path = directory.join(&spec.file);
        let metadata = match path.symlink_metadata() {
            // A previous partial removal can be retried.
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            result => result?,
        };
        if is_redirected(&metadata) || !metadata.is_file() {
            return Ok(None);
        }
        let Some(digest) = spec.expected_digest(metadata.len()) else {
            return Ok(None);
        };
        let data = allocation(&path, &metadata)?;
        if data.links != 1 {
            return Ok(None);
        }
        token.update(serde_json::to_vec(&(
            &spec.file,
            data.identity,
            metadata.len(),
            metadata.modified()?,
            data.bytes,
        ))?);
        bytes += data.bytes;
        files.push(Candidate {
            path,
            digest,
            #[cfg(windows)]
            identity: data.identity,
        });
    }
    if bytes == 0 {
        return Ok(None);
    }
    Ok(Some((
        Selection {
            quality,
            bytes,
            incomplete: files.len() != model.files.len(),
            token: encode_base64url(&token.finalize()),
        },
        files,
    )))
}

fn inspect(root: &Path, candidate: Quality, busy: bool) -> Result<Option<Selection>, &'static str> {
    if !eligible(candidate, selected(root)?, busy) {
        return Ok(None);
    }
    let model = candidate.model().ok_or(FAILED)?;
    Ok(catalogue_files(root, candidate, model)
        .map_err(|_| FAILED)?
        .map(|(s, _)| s))
}

fn matches_digest(path: &Path, expected: &str) -> io::Result<bool> {
    let mut options = fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT.0);
    }
    let mut file = options.read(true).open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(encode_hex(&hasher.finalize()) == expected)
}

fn confirmed<'a>(
    root: &Path,
    preview: &Selection,
    model: &'a Model,
) -> Result<Vec<Candidate<'a>>, &'static str> {
    if !eligible(preview.quality, selected(root)?, false) {
        return Err(CHANGED);
    }
    let (current, files) = catalogue_files(root, preview.quality, model)
        .map_err(|_| FAILED)?
        .ok_or(CHANGED)?;
    if current != *preview {
        return Err(CHANGED);
    }
    Ok(files)
}

fn verify(root: &Path, preview: &Selection, model: &Model) -> Result<(), &'static str> {
    for file in confirmed(root, preview, model)? {
        if !matches_digest(&file.path, file.digest).map_err(|_| FAILED)? {
            return Err(CHANGED);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn unlink(root: &Path, preview: &Selection, model: &Model) -> Result<(), &'static str> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows::Win32::Foundation::{BOOLEAN, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_DISPOSITION_INFO,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
    };
    // Reserve all handles before touching any file. A late writer, an external
    // hard link or a path replacement must not redirect removal to new bytes.
    let mut handles = Vec::new();
    for candidate in confirmed(root, preview, model)? {
        let file = fs::OpenOptions::new()
            .access_mode(DELETE.0 | FILE_READ_ATTRIBUTES.0)
            .share_mode(FILE_SHARE_READ.0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(candidate.path)
            .map_err(|_| BUSY)?;
        let info = crate::local_storage::allocation_for_handle(&file).map_err(|_| FAILED)?;
        if info.identity != candidate.identity || info.links != 1 {
            return Err(CHANGED);
        }
        handles.push(file);
    }
    confirmed(root, preview, model)?;
    let info = FILE_DISPOSITION_INFO {
        DeleteFile: BOOLEAN(1),
    };
    for file in handles {
        // Only the open file checked above can be deleted. Leave the directory
        // itself alone, even if another writer adds files during this operation.
        unsafe {
            SetFileInformationByHandle(
                HANDLE(file.as_raw_handle()),
                FileDispositionInfo,
                (&info as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of_val(&info) as u32,
            )
            .map_err(|_| FAILED)?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn unlink(root: &Path, preview: &Selection, model: &Model) -> Result<(), &'static str> {
    for file in confirmed(root, preview, model)? {
        fs::remove_file(file.path).map_err(|_| FAILED)?;
    }
    Ok(())
}

fn busy(app: &AppState) -> bool {
    app.audio.transcribe.is_running()
        || app.audio.refinement_job.pending()
        || WorkerLock::is_locked(&app.paths.data_dir)
        || super::transcription::while_idle(|| ()).is_none()
}

pub(crate) async fn preview(
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Vec<Selection>, String> {
    let app = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || {
        let root = &app.paths.data_dir;
        let busy = busy(&app);
        [Quality::Precise, Quality::High]
            .into_iter()
            .filter_map(|q| inspect(root, q, busy).transpose())
            .collect::<Result<Vec<_>, _>>()
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(str::to_owned)
}

pub(crate) async fn remove(
    state: tauri::State<'_, Arc<AppState>>,
    selection: Selection,
) -> Result<(), String> {
    let app = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || {
        let root = &app.paths.data_dir;
        let model = selection.quality.model().ok_or(CHANGED)?;
        if busy(&app) {
            return Err(BUSY);
        }
        // Verify the catalogue bytes only after consent. Never keep the worker lock
        // during a multi-GB read. Recheck the same preview under all writer gates.
        verify(root, &selection, model)?;
        let _preferences = app.settings_write_lock.try_lock().map_err(|_| BUSY)?;
        let _manual = app.audio.recovery_request.try_lock().map_err(|_| BUSY)?;
        if app.audio.refinement_job.pending() {
            return Err(BUSY);
        }
        let _workers = app
            .audio
            .transcribe
            .try_acquire_cleanup(Some(root))
            .ok_or(BUSY)?;
        super::transcription::while_idle(|| unlink(root, &selection, model)).ok_or(BUSY)?
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shares_protection_rules_with_mac() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../../schema/fixtures/desktop-model-cleanup.json"
        ))
        .unwrap();
        for row in cases {
            let quality = |key: &str| serde_json::from_value(row[key].clone()).unwrap();
            assert_eq!(
                eligible(
                    quality("candidate"),
                    quality("selected"),
                    row["busy"].as_bool().unwrap()
                ),
                row["eligible"]
            );
        }
        for quality in [Quality::High, Quality::Precise] {
            let model = quality.model().unwrap();
            for file in &model.files {
                assert_eq!(file.expected_digest(file.bytes).unwrap().len(), 64);
            }
        }
    }

    fn sandbox() -> (tempfile::TempDir, Model, PathBuf, Selection) {
        let dir = tempfile::tempdir().unwrap();
        let weights = dir.path().join("models/optional/model.bin");
        fs::create_dir_all(weights.parent().unwrap()).unwrap();
        let content = vec![7; 8192];
        fs::write(&weights, &content).unwrap();
        let model: Model = serde_json::from_value(json!({
            "quality":"precise", "directory":"optional", "files":[
                { "file":"model.bin", "bytes":8192, "sha256":encode_hex(&Sha256::digest(&content)) }
            ]
        }))
        .unwrap();
        let (selection, _) = catalogue_files(dir.path(), Quality::Precise, &model)
            .unwrap()
            .unwrap();
        (dir, model, weights, selection)
    }

    #[test]
    fn validates_only_listed_files_and_preserves_the_base_model() {
        let (dir, model, weights, selection) = sandbox();
        let other = dir.path().join("models/base.bin");
        fs::write(&other, b"needed").unwrap();
        verify(dir.path(), &selection, &model).unwrap();
        unlink(dir.path(), &selection, &model).unwrap();
        assert!(!weights.exists());
        assert_eq!(fs::read(&other).unwrap(), b"needed");
        assert!(unlink(dir.path(), &selection, &model).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn a_concurrent_writer_blocks_removal_even_after_the_digest_matched() {
        let (dir, model, weights, selection) = sandbox();
        verify(dir.path(), &selection, &model).unwrap();
        let writer = fs::OpenOptions::new().write(true).open(&weights).unwrap();
        assert_eq!(unlink(dir.path(), &selection, &model), Err(BUSY));
        assert!(weights.exists());
        drop(writer);
        verify(dir.path(), &selection, &model).unwrap();
        unlink(dir.path(), &selection, &model).unwrap();
        assert!(!weights.exists());
    }

    #[test]
    fn one_shard_is_reclaimable_and_marked_incomplete_until_the_model_changes() {
        let (dir, mut model, weights, _) = sandbox();
        model.files.push(serde_json::from_value(json!({
            "file":"second.bin", "bytes":8192, "sha256":encode_hex(&Sha256::digest(vec![7; 8192]))
        })).unwrap());
        let (partial, files) = catalogue_files(dir.path(), Quality::Precise, &model)
            .unwrap()
            .unwrap();
        assert!(partial.incomplete);
        assert_eq!(files.len(), 1);
        verify(dir.path(), &partial, &model).unwrap();
        let second = weights.with_file_name("second.bin");
        fs::copy(&weights, &second).unwrap();
        assert_eq!(unlink(dir.path(), &partial, &model), Err(CHANGED));
        let (complete, _) = catalogue_files(dir.path(), Quality::Precise, &model)
            .unwrap()
            .unwrap();
        assert!(!complete.incomplete);
        fs::remove_file(second).unwrap();
        verify(dir.path(), &partial, &model).unwrap();
        unlink(dir.path(), &partial, &model).unwrap();
        assert!(!weights.exists());
    }

    #[test]
    fn interrupted_download_does_not_hide_verified_files_or_authorize_temporary_bytes() {
        let (dir, model, weights, selection) = sandbox();
        let scratch = weights.parent().unwrap().join(".download-aB2eF3");
        fs::create_dir(&scratch).unwrap();
        let unfinished = scratch.join("model.bin");
        fs::write(&unfinished, b"unverified").unwrap();
        let unexpected = weights.parent().unwrap().join(".download-my-notes");
        fs::create_dir(&unexpected).unwrap();
        assert!(verify(dir.path(), &selection, &model).is_err());
        fs::remove_dir(unexpected).unwrap();
        verify(dir.path(), &selection, &model).unwrap();
        unlink(dir.path(), &selection, &model).unwrap();
        assert!(!weights.exists());
        assert_eq!(fs::read(unfinished).unwrap(), b"unverified");
    }

    #[test]
    fn changes_after_preview_and_unreadable_settings_protect_the_files() {
        let (dir, model, weights, selection) = sandbox();
        verify(dir.path(), &selection, &model).unwrap();
        for json in [
            r#"{"mode":"cloud","quality":"precise"}"#,
            r#"{"quality":"future"}"#,
            "{",
        ] {
            fs::write(dir.path().join("transcription-settings.json"), json).unwrap();
            assert!(unlink(dir.path(), &selection, &model).is_err());
            assert!(weights.exists());
        }
        Settings::default().save(dir.path()).unwrap();
        let unknown = weights.with_extension("tmp");
        fs::write(&unknown, b"downloading").unwrap();
        assert!(unlink(dir.path(), &selection, &model).is_err());
        assert!(unknown.exists() && weights.exists());
        fs::remove_file(unknown).unwrap();
        let linked = dir.path().join("linked");
        fs::hard_link(&weights, &linked).unwrap();
        assert!(unlink(dir.path(), &selection, &model).is_err());
        assert!(weights.exists());
        fs::remove_file(&linked).unwrap();
        fs::rename(&weights, &linked).unwrap();
        fs::write(&weights, vec![8; 8192]).unwrap();
        assert!(unlink(dir.path(), &selection, &model).is_err());
        let (replacement, _) = catalogue_files(dir.path(), Quality::Precise, &model)
            .unwrap()
            .unwrap();
        assert_eq!(verify(dir.path(), &replacement, &model), Err(CHANGED));
        assert_eq!(fs::read(&weights).unwrap(), vec![8; 8192]);
    }
}
