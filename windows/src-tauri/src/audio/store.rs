//! Local encrypted audio storage (`docs/contracts.md` 5.3), shared by the recorder and the
//! transcription process.
//!
//! ```text
//! <data dir>/audio/<YYYY-MM-DD>/<conversation ULID>/
//!   meta.json            RAAE1 ‖ nonce(12) ‖ ciphertext ‖ tag(16), AAD = "meta.json" (plain JSON is still read)
//!   mic-0001.enc …       nonce(12) ‖ ciphertext ‖ tag(16), AES-256-GCM, no AAD; plaintext is a FLAC stream
//!   sys-0001.enc …
//! ```
//!
//! The 32-byte key is random, sealed with DPAPI (current user) in `<data dir>/audio-key.dpapi`.
//! Nothing decrypted ever touches the disk. Writes go to a temp file first and are renamed.

use super::codec::{self, CodecError};
use super::logic::{self, AudioError, AudioMetadata, AudioStatus, Track, UnixSeconds};
use crate::config::{atomic_write, is_redirected};
use crate::outbox::{default_cipher, OutboxCipher};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

pub const KEY_FILE: &str = "audio-key.dpapi";
const DOC_HEADER: &[u8] = b"RAAE1";
const NONCE: usize = 12;
const TAG: usize = 16;

#[cfg(test)]
std::thread_local! {
    pub(crate) static RECOVERY_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("crypto error")]
    Crypto,
    #[error("metadata error: {0}")]
    Meta(#[from] AudioError),
    #[error("codec error: {0}")]
    Codec(#[from] CodecError),
}

pub type Key32 = [u8; 32];

/// Private per-conversation files besides `meta.json`.
pub const PRIVATE_FILES: [&str; 2] = ["speakers.json", super::recovery::REQUEST_FILE];

fn check_private_name(name: &str) -> Result<(), StoreError> {
    if PRIVATE_FILES.contains(&name) { Ok(()) } else { Err(AudioError::InvalidPath.into()) }
}

/// Loads the audio key, creating it on first use. The key file is DPAPI-sealed for the current user.
pub fn load_or_create_key(data_dir: &Path) -> Result<Key32, StoreError> {
    let path = data_dir.join(KEY_FILE);
    let cipher = default_cipher();
    if let Ok(sealed) = fs::read(&path) {
        return unseal(&cipher, &sealed);
    }
    fs::create_dir_all(data_dir)?;
    let key: Key32 = rand::random();
    let sealed = cipher.encrypt(&key).map_err(|_| StoreError::Crypto)?;
    // create_new: if another process won the race, use its key instead of overwriting it.
    match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(mut file) => {
            use std::io::Write;
            file.write_all(&sealed)?;
            file.sync_all()?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    // Read back: this is what every other process will see.
    unseal(&cipher, &fs::read(&path)?)
}

fn unseal(cipher: &impl OutboxCipher, sealed: &[u8]) -> Result<Key32, StoreError> {
    let plain = cipher.decrypt(sealed).map_err(|_| StoreError::Crypto)?;
    plain.try_into().map_err(|_| StoreError::Crypto)
}

fn seal(key: &Key32, plain: &[u8], aad: &[u8]) -> Result<Vec<u8>, StoreError> {
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let nonce: [u8; NONCE] = rand::random();
    let mut out = nonce.to_vec();
    out.extend(
        cipher
            .encrypt(Nonce::from_slice(&nonce), Payload { msg: plain, aad })
            .map_err(|_| StoreError::Crypto)?,
    );
    Ok(out)
}

fn open(key: &Key32, combined: &[u8], aad: &[u8]) -> Result<Vec<u8>, StoreError> {
    if combined.len() < NONCE + TAG {
        return Err(StoreError::Crypto);
    }
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    cipher
        .decrypt(Nonce::from_slice(&combined[..NONCE]), Payload { msg: &combined[NONCE..], aad })
        .map_err(|_| StoreError::Crypto)
}

/// Decrypts and decodes one segment file to 16 kHz mono samples in [-1, 1].
/// This is the entry point for the transcription process.
pub fn decode_segment(path: &Path, key: &Key32) -> Result<Vec<f32>, StoreError> {
    let combined = fs::read(path)?;
    Ok(codec::decode(&open(key, &combined, b"")?)?)
}

/// Encrypts an already-encoded segment payload (see `codec::encode`).
pub fn seal_segment(key: &Key32, payload: &[u8]) -> Result<Vec<u8>, StoreError> {
    seal(key, payload, b"")
}

#[derive(Debug, Default)]
pub struct Scan {
    pub conversations: Vec<AudioMetadata>,
    /// Directories whose metadata could not be read or validated. They are left untouched.
    pub unreadable: usize,
}

type Stamp = (u64, Option<std::time::SystemTime>);

#[derive(Default)]
pub struct MetaCache {
    map: std::collections::HashMap<PathBuf, (Stamp, AudioMetadata)>,
}

/// Only used by the timeline scan. Playback and transcription reopen and validate every needed file.
#[derive(Default)]
pub(crate) struct RecoveryListingCache {
    pub(super) key_fingerprint: String,
    fingerprints: HashMap<PathBuf, (RecoveryStamp, String)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct RecoveryStamp {
    device: u64,
    file: u64,
    length: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

#[cfg(windows)]
fn recovery_stamp(file: &fs::File) -> Option<RecoveryStamp> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
    };

    let handle = HANDLE(file.as_raw_handle());
    let mut identity = BY_HANDLE_FILE_INFORMATION::default();
    let mut times = FILE_BASIC_INFO::default();
    // Both queries use the live std::fs::File handle and write into initialized output structs.
    unsafe {
        GetFileInformationByHandle(handle, &mut identity).ok()?;
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut times as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        ).ok()?;
    }
    let combine = |high, low| (u64::from(high) << 32) | u64::from(low);
    let id = combine(identity.nFileIndexHigh, identity.nFileIndexLow);
    // Without a stable identity or change time, keep validating this volume on every scan.
    (id != 0 && times.ChangeTime > 0).then_some(RecoveryStamp {
        device: u64::from(identity.dwVolumeSerialNumber),
        file: id,
        length: combine(identity.nFileSizeHigh, identity.nFileSizeLow),
        modified: (times.LastWriteTime, 0),
        changed: (times.ChangeTime, 0),
    })
}

#[cfg(unix)]
fn recovery_stamp(file: &fs::File) -> Option<RecoveryStamp> {
    use std::os::unix::fs::MetadataExt;
    let info = file.metadata().ok()?;
    Some(RecoveryStamp {
        device: info.dev(),
        file: info.ino(),
        length: info.len(),
        modified: (info.mtime(), info.mtime_nsec()),
        changed: (info.ctime(), info.ctime_nsec()),
    })
}

pub struct AudioStore {
    root: PathBuf,
    key: Key32,
}

fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| is_redirected(&m))
}

fn reject_link(path: &Path) -> Result<(), StoreError> {
    if is_link(path) { Err(AudioError::InvalidPath.into()) } else { Ok(()) }
}

#[cfg(windows)]
fn replace_existing_atomic(tmp: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};

    let src_wide: Vec<u16> = tmp.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let dst_wide: Vec<u16> = dst.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let flags = MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH;
    let mut last_err = None;
    for attempt in 0..5u64 {
        let res = unsafe { MoveFileExW(PCWSTR(src_wide.as_ptr()), PCWSTR(dst_wide.as_ptr()), flags) };
        match res {
            Ok(()) => return Ok(()),
            Err(_) => {
                let io_err = std::io::Error::last_os_error();
                let raw = io_err.raw_os_error().unwrap_or(0);
                if (raw == 5 || raw == 32) && attempt < 4 {
                    last_err = Some(io_err);
                    std::thread::sleep(std::time::Duration::from_millis(10 * (attempt + 1)));
                    continue;
                }
                return Err(io_err);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("MoveFileExW failed")))
}

#[cfg(not(windows))]
fn replace_existing_atomic(tmp: &Path, dst: &Path) -> std::io::Result<()> {
    fs::rename(tmp, dst)
}

/// Atomic temp-file + replace that never creates parent directories. If the conversation directory
/// was removed before or during the write, opening the temp file or replacing the target fails with
/// `NotFound` without bringing the deleted directory back.
fn atomic_write_in_existing_dir(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let suffix: u64 = rand::random();
    let tmp = path.with_file_name(format!(".{file_name}.{suffix:016x}.tmp"));
    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = replace_existing_atomic(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

impl AudioStore {
    pub fn open(data_dir: &Path) -> Result<Self, StoreError> {
        Self::with_key(data_dir, load_or_create_key(data_dir)?)
    }

    pub fn with_key(data_dir: &Path, key: Key32) -> Result<Self, StoreError> {
        let root = data_dir.join("audio");
        fs::create_dir_all(&root)?;
        reject_link(&root)?;
        Ok(Self { root, key })
    }

    /// Maintenance can inspect existing audio while recording is off. It must never
    /// create a new key, including when an existing store has lost its key.
    pub(crate) fn open_existing(data_dir: &Path) -> Result<Option<Self>, StoreError> {
        let root = data_dir.join("audio");
        match fs::symlink_metadata(&root) {
            Ok(meta) if meta.is_dir() && !is_redirected(&meta) => {}
            Ok(_) => return Err(AudioError::InvalidPath.into()),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        if fs::read_dir(&root)?.next().is_none() {
            return Ok(None);
        }
        let key = unseal(&default_cipher(), &fs::read(data_dir.join(KEY_FILE))?)?;
        Ok(Some(Self { root, key }))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn key(&self) -> &Key32 {
        &self.key
    }

    pub fn directory(&self, meta: &AudioMetadata) -> Result<PathBuf, StoreError> {
        meta.validate()?;
        let parent = self.root.join(meta.day()?);
        let dir = parent.join(&meta.id);
        reject_link(&parent)?;
        reject_link(&dir)?;
        Ok(dir)
    }

    /// The two tracks' first segments can arrive out of order; the open directory moves with the start time.
    pub fn move_open_conversation(&self, old: &AudioMetadata, new: &AudioMetadata) -> Result<(), StoreError> {
        if old.status != AudioStatus::Open || new.status != AudioStatus::Open || old.id != new.id {
            return Err(AudioError::InvalidTransition.into());
        }
        let (from, to) = (self.directory(old)?, self.directory(new)?);
        if from == to {
            return Ok(());
        }
        fs::create_dir_all(to.parent().ok_or(AudioError::InvalidPath)?)?;
        fs::rename(&from, &to)?;
        if let Err(e) = self.write_metadata(new) {
            let _ = fs::rename(&to, &from);
            return Err(e);
        }
        Ok(())
    }

    pub fn write_metadata(&self, meta: &AudioMetadata) -> Result<(), StoreError> {
        let dir = self.directory(meta)?;
        fs::create_dir_all(&dir)?;
        let mut out = DOC_HEADER.to_vec();
        out.extend(seal(&self.key, &meta.encoded()?, b"meta.json")?);
        atomic_write(&dir.join("meta.json"), &out)?;
        Ok(())
    }

    pub fn read_metadata(&self, dir: &Path) -> Result<AudioMetadata, StoreError> {
        reject_link(dir)?;
        let file = dir.join("meta.json");
        reject_link(&file)?;
        let data = fs::read(&file)?;
        let meta = match data.strip_prefix(DOC_HEADER) {
            Some(rest) => AudioMetadata::decode(&open(&self.key, rest, b"meta.json")?)?,
            None => {
                let mut meta = AudioMetadata::decode(&data)?; // legacy / hand-written JSON
                meta.transcript_device = None;
                meta
            }
        };
        if self.directory(&meta)? != dir {
            return Err(AudioError::InvalidPath.into());
        }
        Ok(meta)
    }

    pub fn conversations(&self) -> Result<Scan, StoreError> {
        self.scan(None, |_| true)
    }

    /// Like `conversations`, but reuses the parsed metadata of files that did not change
    /// (same length and modification time), so a periodic inventory does not decrypt everything again.
    pub fn conversations_cached(&self, cache: &mut MetaCache) -> Result<Scan, StoreError> {
        self.scan(Some(cache), |_| true)
    }

    pub(crate) fn conversations_in_range(&self, from: f64, to: f64) -> Result<Scan, StoreError> {
        use super::logic::iso_in;
        // Directory dates use the recorder's time zone. Check adjacent dates if it changed.
        let first = iso_in(from - 86_400.0, &chrono::Utc);
        let last = iso_in(to + 86_400.0, &chrono::Utc);
        self.scan(None, |day| day >= &first[..10] && day <= &last[..10])
    }

    fn scan(&self, mut cache: Option<&mut MetaCache>, includes_day: impl Fn(&str) -> bool) -> Result<Scan, StoreError> {
        let mut scan = Scan::default();
        let mut seen = std::collections::HashSet::new();
        for day in fs::read_dir(&self.root)? {
            let day = day?.path();
            if !day.file_name().and_then(std::ffi::OsStr::to_str).is_some_and(&includes_day)
                || is_link(&day) || !day.is_dir() {
                continue;
            }
            for dir in fs::read_dir(&day)? {
                let dir = dir?.path();
                if is_link(&dir) || !dir.is_dir() {
                    continue;
                }
                let stamp = fs::metadata(dir.join("meta.json")).ok().map(|m| (m.len(), m.modified().ok()));
                if let (Some(cache), Some(stamp)) = (cache.as_deref(), stamp) {
                    if let Some((cached, meta)) = cache.map.get(&dir) {
                        if *cached == stamp {
                            seen.insert(dir.clone());
                            scan.conversations.push(meta.clone());
                            continue;
                        }
                    }
                }
                match self.read_metadata(&dir) {
                    Ok(meta) => {
                        if let (Some(cache), Some(stamp)) = (cache.as_deref_mut(), stamp) {
                            cache.map.insert(dir.clone(), (stamp, meta.clone()));
                            seen.insert(dir.clone());
                        }
                        scan.conversations.push(meta);
                    }
                    Err(_) => scan.unreadable += 1,
                }
            }
        }
        if let Some(cache) = cache {
            cache.map.retain(|path, _| seen.contains(path));
        }
        Ok(scan)
    }

    pub fn write_segment(&self, meta: &AudioMetadata, file: &str, payload: &[u8]) -> Result<(), StoreError> {
        self.validate_file(file)?;
        let dir = self.directory(meta)?;
        fs::create_dir_all(&dir)?;
        atomic_write(&dir.join(file), &seal_segment(&self.key, payload)?)?;
        Ok(())
    }

    pub fn read_segment(&self, meta: &AudioMetadata, file: &str) -> Result<Vec<f32>, StoreError> {
        self.validate_file(file)?;
        let path = self.directory(meta)?.join(file);
        reject_link(&path)?;
        decode_segment(&path, &self.key)
    }

    pub(crate) fn recovery_segment(&self, meta: &AudioMetadata, file: &str) -> Result<(String, Vec<f32>), StoreError> {
        self.validate_file(file)?;
        let path = self.directory(meta)?.join(file);
        reject_link(&path)?;
        self.read_recovery_segment(&mut fs::File::open(path)?)
    }

    pub(super) fn listing_recovery_fingerprint(
        &self,
        path: PathBuf,
        prior: &RecoveryListingCache,
        current: &mut RecoveryListingCache,
    ) -> Result<String, StoreError> {
        let info = fs::symlink_metadata(&path)?;
        if !info.is_file() || is_redirected(&info) {
            return Err(AudioError::InvalidPath.into());
        }
        let mut file = fs::File::open(&path)?;
        let before = recovery_stamp(&file);
        if let (Some(before), Some((cached, fingerprint))) = (&before, prior.fingerprints.get(&path)) {
            if before == cached {
                current.fingerprints.insert(path, (*before, fingerprint.clone()));
                return Ok(fingerprint.clone());
            }
        }
        let (fingerprint, _) = self.read_recovery_segment(&mut file)?;
        if let Some(before) = before {
            if recovery_stamp(&file).as_ref() == Some(&before) {
                current.fingerprints.insert(path, (before, fingerprint.clone()));
            }
        }
        Ok(fingerprint)
    }

    fn read_recovery_segment(&self, file: &mut fs::File) -> Result<(String, Vec<f32>), StoreError> {
        use sha2::{Digest, Sha256};
        #[cfg(test)]
        RECOVERY_READS.set(RECOVERY_READS.get() + 1);
        let mut ciphertext = Vec::new();
        file.read_to_end(&mut ciphertext)?;
        let token = crate::device::envelope::encode_base64url(&Sha256::digest(&ciphertext));
        let samples = codec::decode(&open(&self.key, &ciphertext, b"")?)?;
        Ok((token, samples))
    }

    /// Small private files next to the segments (the transcriber's speaker cache), sealed like `meta.json`:
    /// `RAAE1 ‖ nonce ‖ ciphertext ‖ tag`, AAD = the file name. Only names in `PRIVATE_FILES` are accepted.
    pub fn write_private(&self, meta: &AudioMetadata, name: &str, data: &[u8]) -> Result<(), StoreError> {
        check_private_name(name)?;
        let dir = self.directory(meta)?;
        // Never bring back a conversation the retention cleanup (or a deletion) just removed.
        if !dir.is_dir() {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound).into());
        }
        let mut out = DOC_HEADER.to_vec();
        out.extend(seal(&self.key, data, name.as_bytes())?);
        atomic_write_in_existing_dir(&dir.join(name), &out)?;
        Ok(())
    }

    pub fn read_private(&self, meta: &AudioMetadata, name: &str) -> Result<Option<Vec<u8>>, StoreError> {
        check_private_name(name)?;
        let path = self.directory(meta)?.join(name);
        reject_link(&path)?;
        let data = match fs::read(&path) {
            Ok(data) => data,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let rest = data.strip_prefix(DOC_HEADER).ok_or(StoreError::Crypto)?;
        Ok(Some(open(&self.key, rest, name.as_bytes())?))
    }

    /// Whether the conversation's directory is still there (retention cleanup may remove it at any time).
    pub fn exists(&self, meta: &AudioMetadata) -> bool {
        self.directory(meta).is_ok_and(|dir| dir.join("meta.json").is_file())
    }

    /// Rewrites the status of a conversation that is still on disk. A directory that disappeared meanwhile
    /// is never recreated.
    pub fn update_metadata(&self, meta: &AudioMetadata) -> Result<(), StoreError> {
        let dir = self.directory(meta)?;
        if !dir.join("meta.json").is_file() {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound).into());
        }
        let mut out = DOC_HEADER.to_vec();
        out.extend(seal(&self.key, &meta.encoded()?, b"meta.json")?);
        atomic_write_in_existing_dir(&dir.join("meta.json"), &out)?;
        Ok(())
    }

    fn validate_file(&self, file: &str) -> Result<(), StoreError> {
        if logic::valid_segment_file(file, Track::Mic) || logic::valid_segment_file(file, Track::Sys) {
            Ok(())
        } else {
            Err(AudioError::InvalidPath.into())
        }
    }

    /// Deletes conversations that are past retention, before `purge_before`, or listed in `deleting`.
    /// Open conversations are never touched. Returns the ids that may be acknowledged to the hub:
    /// everything deleted plus requested ids that are not on this machine (anymore).
    pub fn cleanup(
        &self,
        now: UnixSeconds,
        retention_days: u32,
        purge_before: Option<UnixSeconds>,
        deleting: &[String],
    ) -> Result<Vec<String>, StoreError> {
        if retention_days > 365 || !deleting.iter().all(|id| logic::valid_id(id)) {
            return Err(AudioError::InvalidMetadata.into());
        }
        match fs::symlink_metadata(&self.root) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(AudioError::InvalidPath.into()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(deleting.to_vec()),
            Err(e) => return Err(e.into()),
        }

        // The directory names, not readable metadata, determine whether requested audio is present.
        let mut deleted = Vec::new();
        let mut still_open = std::collections::HashSet::new();
        let mut purge_error = None;
        for day in fs::read_dir(&self.root)? {
            let day = day?;
            let kind = day.file_type()?;
            if kind.is_symlink() {
                return Err(AudioError::InvalidPath.into());
            }
            if !kind.is_dir() {
                continue;
            }
            let mut removed = false;
            for dir in fs::read_dir(day.path())? {
                let dir = dir?;
                let name = dir.file_name();
                let requested = deleting.iter().find(|id| name == id.as_str());
                if !dir.file_type()?.is_dir() {
                    if requested.is_some() {
                        return Err(AudioError::InvalidPath.into());
                    }
                    continue;
                }
                let path = dir.path();
                let id = match (requested, self.read_metadata(&path)) {
                    (_, Ok(meta)) if meta.status == AudioStatus::Open => {
                        still_open.insert(meta.id);
                        continue;
                    }
                    (Some(_), Ok(meta)) => meta.id,
                    (None, Ok(meta)) if logic::should_delete(&meta, now, retention_days, purge_before) => meta.id,
                    (Some(_), Err(StoreError::Io(e))) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
                    // The requested id identifies the directory even if metadata is missing or corrupt.
                    (Some(id), Err(_)) => id.clone(),
                    // A date-based purge still needs a readable end time before it can be acknowledged.
                    (None, Err(e)) if purge_before.is_some() => {
                        purge_error.get_or_insert(e);
                        continue;
                    }
                    _ => continue,
                };
                if let Err(error) = fs::remove_dir_all(&path) {
                    if error.kind() != ErrorKind::NotFound
                        || !fs::symlink_metadata(&path).is_err_and(|e| e.kind() == ErrorKind::NotFound)
                    {
                        return Err(error.into());
                    }
                }
                deleted.push(id);
                removed = true;
            }
            if removed {
                let _ = fs::remove_dir(day.path()); // succeeds only when the day directory is empty
            }
        }
        if let Some(error) = purge_error {
            return Err(error);
        }
        deleted.retain(|id| !still_open.contains(id));
        for id in deleting {
            if !still_open.contains(id) && !deleted.contains(id) {
                deleted.push(id.clone());
            }
        }
        Ok(deleted)
    }

    /// After a crash or forced exit: close conversations left open, drop those with no segments.
    pub fn recover_interrupted(&self, now: UnixSeconds) -> Result<(), StoreError> {
        for mut meta in self.conversations()?.conversations.into_iter().filter(|m| m.status == AudioStatus::Open) {
            let end = meta.segments.iter().filter_map(|s| logic::parse_time(&s.t_end)).fold(None, |a: Option<f64>, b| Some(a.map_or(b, |a| a.max(b))));
            match end {
                None => fs::remove_dir_all(self.directory(&meta)?)?,
                Some(end) => {
                    meta.t_end = Some(logic::iso(end));
                    meta.transition(AudioStatus::Closed, now, None)?;
                    self.write_metadata(&meta)?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::logic::{iso, AudioSegment};
    use tempfile::tempdir;

    const KEY: Key32 = [7; 32];

    fn tone(n: usize) -> Vec<f32> {
        (0..n).map(|i| 0.3 * (i as f32 * 0.05).sin()).collect()
    }

    fn closed_meta(id: &str, start: f64, end: f64) -> AudioMetadata {
        let mut m = AudioMetadata::with_id(id.into(), start);
        m.segments.push(AudioSegment::new("sys-0001.enc".into(), Track::Sys, start, end, -20.0));
        m.t_end = Some(iso(end));
        m.transition(AudioStatus::Closed, end, None).unwrap();
        m
    }

    fn write_conversation(store: &AudioStore, meta: &AudioMetadata, samples: &[f32]) {
        store.write_metadata(meta).unwrap();
        store.write_segment(meta, "sys-0001.enc", &codec::encode(samples).unwrap()).unwrap();
    }

    const A: &str = "01J00000000000000000000001";
    const B: &str = "01J00000000000000000000002";
    const NOW: f64 = 1_795_000_000.0;

    #[test]
    fn segment_file_is_nonce_ciphertext_tag_and_decodes_to_the_same_length() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let samples = tone(16_000 * 2 + 5);
        let meta = closed_meta(A, NOW - 10.0, NOW);
        write_conversation(&store, &meta, &samples);

        let path = store.directory(&meta).unwrap().join("sys-0001.enc");
        let raw = fs::read(&path).unwrap();
        let payload = codec::encode(&samples).unwrap();
        assert_eq!(raw.len(), NONCE + payload.len() + TAG);
        assert!(!raw.windows(4).any(|w| w == b"fLaC"), "plaintext FLAC magic must not appear on disk");

        let back = decode_segment(&path, &KEY).unwrap();
        assert_eq!(back.len(), samples.len());
        assert_eq!(store.read_segment(&meta, "sys-0001.enc").unwrap().len(), samples.len());
        assert!(decode_segment(&path, &[8; 32]).is_err(), "wrong key must fail");
        let mut tampered = raw.clone();
        *tampered.last_mut().unwrap() ^= 1;
        fs::write(&path, tampered).unwrap();
        assert!(decode_segment(&path, &KEY).is_err(), "tag must be checked");
    }

    #[test]
    fn nonces_are_never_reused() {
        let a = seal_segment(&KEY, b"same").unwrap();
        let b = seal_segment(&KEY, b"same").unwrap();
        assert_ne!(a[..NONCE], b[..NONCE]);
    }

    #[test]
    fn metadata_is_encrypted_on_disk_and_plain_json_is_still_read() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let meta = closed_meta(A, NOW - 10.0, NOW);
        store.write_metadata(&meta).unwrap();
        let path = store.directory(&meta).unwrap();
        let raw = fs::read(path.join("meta.json")).unwrap();
        assert!(raw.starts_with(b"RAAE1"));
        assert!(!String::from_utf8_lossy(&raw).contains("segments"));
        assert_eq!(store.read_metadata(&path).unwrap(), meta);
        fs::write(path.join("meta.json"), meta.encoded().unwrap()).unwrap();
        assert_eq!(store.read_metadata(&path).unwrap(), meta);
    }

    #[test]
    fn metadata_in_the_wrong_directory_is_rejected() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let meta = closed_meta(A, NOW - 10.0, NOW);
        store.write_metadata(&meta).unwrap();
        let moved = store.root().join("2000-01-01").join(A);
        fs::create_dir_all(moved.parent().unwrap()).unwrap();
        fs::rename(store.directory(&meta).unwrap(), &moved).unwrap();
        assert!(store.read_metadata(&moved).is_err());
        let scan = store.conversations().unwrap();
        assert_eq!((scan.conversations.len(), scan.unreadable), (0, 1));
    }

    #[test]
    fn open_conversation_moves_when_an_earlier_segment_arrives() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let old = AudioMetadata::with_id(A.into(), logic::parse_time("2026-11-30T00:00:05+00:00").unwrap());
        store.write_metadata(&old).unwrap();
        let mut new = old.clone();
        new.t_start = "2026-11-29T23:59:58+00:00".into();
        store.move_open_conversation(&old, &new).unwrap();
        assert!(!store.directory(&old).unwrap().exists());
        assert_eq!(store.read_metadata(&store.directory(&new).unwrap()).unwrap().t_start, new.t_start);
    }

    #[test]
    fn cleanup_applies_retention_purge_and_explicit_deletes_but_never_open_ones() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let old = closed_meta(A, NOW - 20.0 * 86_400.0, NOW - 20.0 * 86_400.0 + 60.0);
        let fresh = closed_meta(B, NOW - 120.0, NOW - 60.0);
        let open = AudioMetadata::with_id("01J00000000000000000000003".into(), NOW - 30.0);
        for m in [&old, &fresh] {
            write_conversation(&store, m, &tone(1600));
        }
        store.write_metadata(&open).unwrap();

        // retention 0 = keep; nothing deleted
        assert!(store.cleanup(NOW, 0, None, &[]).unwrap().is_empty());
        // 7 days: only the old one
        assert_eq!(store.cleanup(NOW, 7, None, &[]).unwrap(), vec![A.to_string()]);
        assert!(!store.directory(&old).unwrap().exists());
        assert!(store.directory(&fresh).unwrap().exists());
        // purge "now": every closed conversation, never the open one
        assert_eq!(store.cleanup(NOW, 0, Some(NOW), &[]).unwrap(), vec![B.to_string()]);
        assert!(store.directory(&open).unwrap().exists());
        // asking to delete an open one must not ack it; asking for an unknown one acks it
        let acked = store.cleanup(NOW, 0, None, &[open.id.clone(), "01J0000000000000000000000Z".into()]).unwrap();
        assert_eq!(acked, vec!["01J0000000000000000000000Z".to_string()]);
        // invalid ids are refused outright
        assert!(store.cleanup(NOW, 0, None, &["../x".into()]).is_err());
        assert!(store.cleanup(NOW, 400, None, &[]).is_err());
    }

    #[test]
    fn explicit_delete_removes_the_directory_and_empty_day_folder() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let m = closed_meta(A, NOW - 120.0, NOW - 60.0);
        write_conversation(&store, &m, &tone(1600));
        let day = store.directory(&m).unwrap().parent().unwrap().to_path_buf();
        assert_eq!(store.cleanup(NOW, 0, None, &[A.into()]).unwrap(), vec![A.to_string()]);
        assert!(!day.exists());
    }

    #[test]
    fn review_delete_removes_a_conversation_with_corrupt_metadata() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let meta = closed_meta(A, NOW - 120.0, NOW - 60.0);
        write_conversation(&store, &meta, &tone(1600));
        let path = store.directory(&meta).unwrap();
        fs::write(path.join("meta.json"), "corrupt").unwrap();
        assert_eq!(store.conversations().unwrap().unreadable, 1);
        assert!(store.cleanup(NOW, 0, Some(NOW), &[]).is_err(), "purge cannot verify the end time");
        assert!(path.is_dir());

        assert_eq!(store.cleanup(NOW, 0, Some(NOW), &[A.into()]).unwrap(), vec![A.to_string()]);
        assert!(!path.exists(), "an acknowledged deletion must remove the audio");
    }

    #[test]
    fn recovery_closes_interrupted_conversations_and_drops_empty_ones() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let mut with_audio = AudioMetadata::with_id(A.into(), NOW - 100.0);
        with_audio.segments.push(AudioSegment::new("mic-0001.enc".into(), Track::Mic, NOW - 99.0, NOW - 90.0, -30.0));
        store.write_metadata(&with_audio).unwrap();
        let empty = AudioMetadata::with_id(B.into(), NOW - 50.0);
        store.write_metadata(&empty).unwrap();

        store.recover_interrupted(NOW).unwrap();
        let metas = store.conversations().unwrap().conversations;
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].status, AudioStatus::Closed);
        assert_eq!(metas[0].t_end.as_deref(), Some(iso(NOW - 90.0).as_str()));
    }

    #[test]
    fn invalid_segment_names_are_refused() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let m = closed_meta(A, NOW - 120.0, NOW - 60.0);
        assert!(store.write_segment(&m, "../evil.enc", b"x").is_err());
        assert!(store.write_segment(&m, "meta.json", b"x").is_err());
    }

    #[test]
    fn key_is_created_once_and_reused() {
        let dir = tempdir().unwrap();
        let first = load_or_create_key(dir.path()).unwrap();
        let second = load_or_create_key(dir.path()).unwrap();
        assert_eq!(first, second);
        let on_disk = fs::read(dir.path().join(KEY_FILE)).unwrap();
        #[cfg(windows)]
        assert!(!on_disk.windows(32).any(|w| w == first), "key must be DPAPI-sealed");
        assert!(!on_disk.is_empty());
    }

    #[test]
    fn update_metadata_and_write_private_never_recreate_a_deleted_directory() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let mut meta = closed_meta(A, NOW - 120.0, NOW - 60.0);
        write_conversation(&store, &meta, &tone(1600));
        let conv_dir = store.directory(&meta).unwrap();
        let day_dir = conv_dir.parent().unwrap().to_path_buf();

        // Remove the conversation (and its empty day directory), simulating manual deletion mid-run.
        fs::remove_dir_all(&day_dir).unwrap();
        assert!(!day_dir.exists());

        meta.transition(AudioStatus::Done, NOW, None).unwrap();
        let err = store.update_metadata(&meta).unwrap_err();
        assert!(matches!(err, StoreError::Io(ref io) if io.kind() == std::io::ErrorKind::NotFound), "{err:?}");
        assert!(!conv_dir.exists() && !day_dir.exists(), "update_metadata must not recreate deleted dirs");

        let err = store.write_private(&meta, "speakers.json", b"{}").unwrap_err();
        assert!(matches!(err, StoreError::Io(ref io) if io.kind() == std::io::ErrorKind::NotFound), "{err:?}");
        assert!(!conv_dir.exists() && !day_dir.exists(), "write_private must not recreate deleted dirs");

        // Even calling the low-level helper directly on a deleted directory must fail without recreating it.
        let err = atomic_write_in_existing_dir(&conv_dir.join("meta.json"), b"data").unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        assert!(!conv_dir.exists() && !day_dir.exists());
    }

    /// Manual (end-to-end preparation): writes a finished conversation holding the speech WAV into the data
    /// directory `RA_DATA_DIR`, using that directory's own DPAPI key, as the recorder would have left it.
    #[test]
    #[ignore = "writes into RA_DATA_DIR"]
    fn fixture_closed_conversation() {
        let dir = std::path::PathBuf::from(std::env::var_os("RA_DATA_DIR").expect("RA_DATA_DIR"));
        let speech = crate::audio::testwav::from_env_16k().expect("TACIT_TEST_WAV");
        let store = AudioStore::open(&dir).unwrap();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64();
        let seconds = speech.len() as f64 / 16_000.0;
        let start = now - 600.0;
        let mut meta = AudioMetadata::new(start);
        meta.segments.push(AudioSegment::new("sys-0001.enc".into(), Track::Sys, start, start + seconds, dbfs_of(&speech)));
        meta.t_end = Some(iso(start + seconds));
        meta.transition(AudioStatus::Closed, now, None).unwrap();
        store.write_metadata(&meta).unwrap();
        store.write_segment(&meta, "sys-0001.enc", &codec::encode(&speech).unwrap()).unwrap();
        eprintln!("fixture {} written, {seconds:.1} s", meta.id);
    }

    fn dbfs_of(samples: &[f32]) -> f64 {
        crate::audio::logic::dbfs(samples)
    }

    /// Manual: decodes every segment of every conversation in `RA_DATA_DIR` and compares with the recorded span.
    #[test]
    #[ignore = "reads RA_DATA_DIR"]
    fn decode_data_dir_conversations() {
        let dir = std::path::PathBuf::from(std::env::var_os("RA_DATA_DIR").expect("RA_DATA_DIR"));
        let store = AudioStore::open(&dir).unwrap();
        let scan = store.conversations().unwrap();
        eprintln!("{} conversations, {} unreadable", scan.conversations.len(), scan.unreadable);
        for meta in &scan.conversations {
            eprintln!("{} status {:?} t_start {} t_end {:?} apps {:?}", meta.id, meta.status, meta.t_start, meta.t_end, meta.meeting_apps);
            for segment in &meta.segments {
                let samples = decode_segment(&store.directory(meta).unwrap().join(&segment.file), store.key()).unwrap();
                let span = logic::parse_time(&segment.t_end).unwrap() - logic::parse_time(&segment.t_start).unwrap();
                eprintln!("  {} {:?} decodes to {:.2} s, recorded span {:.2} s", segment.file, segment.track, samples.len() as f64 / 16_000.0, span);
            }
        }
    }
}
