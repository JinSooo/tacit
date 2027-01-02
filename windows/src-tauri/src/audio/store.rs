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

pub(crate) mod voices;

pub const KEY_FILE: &str = "audio-key.dpapi";
const DOC_HEADER: &[u8] = b"RAAE1";
const NONCE: usize = 12;
const TAG: usize = 16;

#[cfg(test)]
std::thread_local! {
    pub(crate) static RECOVERY_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static METADATA_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("audio recording is busy")]
    Busy,
    #[error("crypto error")]
    Crypto,
    #[error("metadata error: {0}")]
    Meta(#[from] AudioError),
    #[error("codec error: {0}")]
    Codec(#[from] CodecError),
}

pub type Key32 = [u8; 32];

/// Private per-conversation files besides `meta.json`.
pub(super) const TRANSCRIPT: &str = "pending-transcript.enc";
pub(crate) const MEETING_PROGRESS: &str = "meeting-progress.enc";
pub const PRIVATE_FILES: [&str; 6] = [MEETING_PROGRESS, TRANSCRIPT, "speakers.json", super::recovery::REQUEST_FILE, crate::transcribe::registration::LOCATORS, super::retention::RECEIPT];

fn check_private_name(name: &str) -> Result<(), StoreError> {
    if [crate::segment_cut::JOURNAL, crate::segment_cut::STATE].contains(&name) {
        return Ok(());
    }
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

pub(crate) fn open(key: &Key32, combined: &[u8], aad: &[u8]) -> Result<Vec<u8>, StoreError> {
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stamp {
    Inventory(u64, Option<std::time::SystemTime>),
    Recovery(RecoveryStamp),
}

#[derive(Default)]
pub struct MetaCache {
    map: std::collections::HashMap<PathBuf, (Stamp, AudioMetadata)>,
    verify_identity: bool,
}

impl MetaCache {
    fn stamp(&self, dir: &Path) -> Option<Stamp> {
        let path = dir.join("meta.json");
        let info = fs::symlink_metadata(&path).ok()?;
        if !info.is_file() || is_redirected(&info) { return None; }
        if self.verify_identity {
            // A replacement with the same size and mtime may have withdrawn the recording.
            return recovery_stamp(&fs::File::open(path).ok()?).map(Stamp::Recovery);
        }
        Some(Stamp::Inventory(info.len(), info.modified().ok()))
    }
}

/// Only used by the timeline scan. Playback and transcription reopen and validate every needed file.
#[derive(Default)]
pub(crate) struct RecoveryListingCache {
    pub(super) key_fingerprint: String,
    pub(super) metadata: MetaCache,
    fingerprints: HashMap<PathBuf, (RecoveryStamp, String)>,
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub(super) struct RecoveryStamp {
    device: u64,
    file: u64,
    length: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

#[cfg(windows)]
pub(super) fn recovery_stamp(file: &fs::File) -> Option<RecoveryStamp> {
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
pub(super) fn recovery_stamp(file: &fs::File) -> Option<RecoveryStamp> {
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

/// Written once the folder shared by every backend before 0.5 has been assigned to the backend bound at upgrade.
const ROUTED_AUDIO: &str = ".routed-audio";

fn is_day(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 10 && bytes.iter().enumerate().all(|(i, b)| if i == 4 || i == 7 { *b == b'-' } else { b.is_ascii_digit() })
}

pub struct AudioStore {
    root: PathBuf,
    key: Key32,
}

fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| is_redirected(&m))
}

pub(crate) fn reject_link(path: &Path) -> Result<(), StoreError> {
    if is_link(path) { Err(AudioError::InvalidPath.into()) } else { Ok(()) }
}

#[cfg(windows)]
pub(crate) fn replace_existing_atomic(tmp: &Path, dst: &Path) -> std::io::Result<()> {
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
pub(crate) fn replace_existing_atomic(tmp: &Path, dst: &Path) -> std::io::Result<()> {
    fs::rename(tmp, dst)
}

/// Atomic temp-file + replace that never creates parent directories. If the conversation directory
/// was removed before or during the write, opening the temp file or replacing the target fails with
/// `NotFound` without bringing the deleted directory back.
fn atomic_write_in_existing_dir(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let suffix: u64 = rand::random();
    let tmp = path.with_file_name(format!(".{file_name}.{suffix:016x}.tmp"));
    write_with_temporary_file(path, tmp, data)
}

fn write_with_temporary_file(path: &Path, tmp: PathBuf, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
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
        let root = Self::active_root(data_dir)?;
        Self::open_at(data_dir, root)
    }

    pub(crate) fn root_for(data_dir: &Path, binding: &crate::device::binding::HubBinding) -> PathBuf {
        match binding.active_remote() {
            Some(remote) => data_dir.join(&remote.dir).join(format!("audio-generation-{}", binding.generation)),
            None => data_dir.join("audio"),
        }
    }

    /// Before 0.5 every recording shared one folder, whichever backend it was sent to. Like the old send queue, that
    /// folder belongs to the backend the binding named when this version first started: while that is another
    /// computer, its recordings move to that computer's folder, so they are transcribed for it, kept for its
    /// retention and played back while connected to it. A failure leaves them in place; the next start retries.
    pub(crate) fn assign_legacy_audio(data_dir: &Path) -> std::io::Result<()> {
        let marker = data_dir.join(ROUTED_AUDIO);
        if marker.is_file() {
            return Ok(());
        }
        let Ok(binding) = crate::device::binding::read_hub_binding(data_dir) else { return Ok(()) };
        let legacy = data_dir.join("audio");
        if binding.active_remote().is_some() && legacy.is_dir() && !is_link(&legacy) {
            let target = Self::root_for(data_dir, &binding);
            for day in fs::read_dir(&legacy)? {
                let day = day?.path();
                let Some(name) = day.file_name().and_then(std::ffi::OsStr::to_str).filter(|name| is_day(name)) else { continue };
                if is_link(&day) || !day.is_dir() {
                    continue;
                }
                let destination = target.join(name);
                if !destination.exists() {
                    fs::create_dir_all(&target)?;
                    fs::rename(&day, &destination)?;
                    continue;
                }
                for recording in fs::read_dir(&day)? {
                    let recording = recording?.path();
                    let to = destination.join(recording.file_name().ok_or(ErrorKind::InvalidInput)?);
                    if fs::symlink_metadata(&to).is_ok() {
                        return Err(ErrorKind::AlreadyExists.into());
                    }
                    fs::rename(&recording, to)?;
                }
                fs::remove_dir(&day)?;
            }
        }
        atomic_write(&marker, b"")
    }

    /// The shared folder can no longer hold the active remote's recordings once they were assigned, or when it is gone.
    pub(crate) fn legacy_audio_settled(data_dir: &Path) -> bool {
        data_dir.join(ROUTED_AUDIO).is_file()
            || fs::symlink_metadata(data_dir.join("audio")).is_err_and(|e| e.kind() == ErrorKind::NotFound)
    }

    pub(crate) fn active_root(data_dir: &Path) -> Result<PathBuf, StoreError> {
        let binding = crate::device::binding::read_hub_binding(data_dir).map_err(|_| AudioError::InvalidPath)?;
        Ok(Self::root_for(data_dir, &binding))
    }

    pub(crate) fn open_at(data_dir: &Path, root: PathBuf) -> Result<Self, StoreError> {
        reject_link(root.parent().ok_or(AudioError::InvalidPath)?)?;
        reject_link(&root)?;
        let key = load_or_create_key(data_dir)?;
        fs::create_dir_all(&root)?;
        Ok(Self { root, key })
    }

    #[cfg(test)]
    pub fn with_key(data_dir: &Path, key: Key32) -> Result<Self, StoreError> {
        let root = data_dir.join("audio");
        fs::create_dir_all(&root)?;
        reject_link(&root)?;
        Ok(Self { root, key })
    }

    /// Maintenance can inspect existing audio while recording is off. It must never
    /// create a new key, including when an existing store has lost its key.
    pub(crate) fn open_existing(data_dir: &Path) -> Result<Option<Self>, StoreError> {
        let root = Self::active_root(data_dir)?;
        Self::open_existing_at(data_dir, root)
    }

    pub(crate) fn open_existing_at(data_dir: &Path, root: PathBuf) -> Result<Option<Self>, StoreError> {
        reject_link(root.parent().ok_or(AudioError::InvalidPath)?)?;
        match fs::symlink_metadata(&root) {
            Ok(meta) if meta.is_dir() && !is_redirected(&meta) => {}
            Ok(_) => return Err(AudioError::InvalidPath.into()),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        let mut entries = fs::read_dir(&root)?;
        while let Some(entry) = entries.next().transpose()? {
            if entry.file_name() != super::sync::STATE_FILE {
                let key = unseal(&default_cipher(), &fs::read(data_dir.join(KEY_FILE))?)?;
                return Ok(Some(Self { root, key }));
            }
        }
        Ok(None)
    }

    pub(crate) fn state_dir<'a>(data_dir: &'a Path, root: &'a Path) -> &'a Path {
        if root == data_dir.join("audio") { data_dir } else { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn allows_relisten(&self) -> bool {
        fs::symlink_metadata(self.root.join(".relisten-disabled")).is_err_and(|e| e.kind() == ErrorKind::NotFound)
    }

    pub(crate) fn set_relisten_allowed(&self, allowed: bool) -> Result<(), StoreError> {
        if allowed == self.allows_relisten() { return Ok(()); }
        let path = self.root.join(".relisten-disabled");
        if allowed { fs::remove_file(path)?; }
        else { atomic_write_in_existing_dir(&path, b"")?; }
        Ok(())
    }

    // The caller holds the worker lock, so a worker cannot restore one of these indices.
    pub(crate) fn clear_relisten_indices(&self) -> Result<(), StoreError> {
        for mut meta in self.conversations()?.conversations.into_iter().filter(|meta| meta.relisten.is_some()) {
            meta.relisten = None;
            self.update_metadata(&meta)?;
        }
        Ok(())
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
        #[cfg(test)]
        METADATA_READS.set(METADATA_READS.get() + 1);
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
        self.scan(None, |_| true, |_| true)
    }

    /// Most retained recordings have no pending text. Avoid opening their
    /// encrypted metadata on every offline search, but always re-read and
    /// validate the current metadata, cut state and owner of any candidate.
    pub(crate) fn pending_previews(&self, device: &str) -> Result<Vec<serde_json::Value>, StoreError> {
        let scan = self.scan(None, |_| true, |dir| dir.join(TRANSCRIPT).try_exists().unwrap_or(true))?;
        Ok(scan.conversations.iter().filter_map(|meta| self.preview(meta, device)).collect())
    }

    /// Like `conversations`, but reuses the parsed metadata of files that did not change
    /// (same length and modification time), so a periodic inventory does not decrypt everything again.
    pub fn conversations_cached(&self, cache: &mut MetaCache) -> Result<Scan, StoreError> {
        self.scan(Some(cache), |_| true, |_| true)
    }

    pub(crate) fn conversations_in_range(
        &self, from: f64, to: f64, expiring: Option<(f64, f64)>, cache: &mut MetaCache,
    ) -> Result<Scan, StoreError> {
        use super::logic::iso_in;
        // Directory dates use the recorder's time zone. Check adjacent dates if it changed.
        let dates = |from, to| (iso_in(from - 86_400.0, &chrono::Utc), iso_in(to + 86_400.0, &chrono::Utc));
        let selected = dates(from, to);
        // Allow overnight recordings. Never widen the scan to the entire retention period.
        let due = expiring.map(|(start, end)| dates(start - 86_400.0, end));
        cache.verify_identity = true;
        self.scan(Some(cache), |day| {
            let includes = |(first, last): &(String, String)| day >= &first[..10] && day <= &last[..10];
            includes(&selected) || due.as_ref().is_some_and(includes)
        }, |_| true)
    }

    pub(crate) fn cut_conversations(&self) -> Result<Scan, StoreError> {
        self.scan(None, |_| true, |dir| !fs::symlink_metadata(dir.join(crate::segment_cut::STATE))
            .is_err_and(|err| err.kind() == ErrorKind::NotFound))
    }

    pub(crate) fn cut_origin(&self, id: &str) -> Result<Option<AudioMetadata>, StoreError> {
        let mut matches = self.scan(None, |_| true, |dir| dir.file_name().is_some_and(|name| name == id))?.conversations;
        if matches.len() > 1 { return Err(AudioError::InvalidMetadata.into()); }
        Ok(matches.pop())
    }

    fn scan(
        &self, mut cache: Option<&mut MetaCache>, includes_day: impl Fn(&str) -> bool, includes_dir: impl Fn(&Path) -> bool,
    ) -> Result<Scan, StoreError> {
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
                if is_link(&dir) || !dir.is_dir() || !includes_dir(&dir) {
                    continue;
                }
                let stamp = cache.as_deref().and_then(|cache| cache.stamp(&dir));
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
                            if !cache.verify_identity || cache.stamp(&dir) == Some(stamp) {
                                cache.map.insert(dir.clone(), (stamp, meta.clone()));
                                seen.insert(dir.clone());
                            }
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

    pub(crate) fn cut_fenced(&self, meta: &AudioMetadata) -> bool {
        self.directory(meta).map_or(true, |dir| crate::segment_cut::fenced(self, &dir))
    }

    pub fn read_segment(&self, meta: &AudioMetadata, file: &str) -> Result<Vec<f32>, StoreError> {
        if self.cut_fenced(meta) { return Err(StoreError::Busy); }
        if meta.removing_original_audio == Some(true) { return Err(StoreError::Meta(AudioError::InvalidMetadata)); }
        self.validate_file(file)?;
        let path = self.directory(meta)?.join(file);
        reject_link(&path)?;
        decode_segment(&path, &self.key)
    }

    /// Whether the file is there. Reading it can still fail.
    pub(crate) fn has_segment(&self, meta: &AudioMetadata, file: &str) -> bool {
        meta.removing_original_audio != Some(true) && !self.cut_fenced(meta) && self.validate_file(file).is_ok()
            && self.directory(meta).is_ok_and(|dir| fs::symlink_metadata(dir.join(file))
                .is_ok_and(|info| info.is_file() && !is_redirected(&info)))
    }

    pub(crate) fn recovery_segment(&self, meta: &AudioMetadata, file: &str) -> Result<(String, Vec<f32>), StoreError> {
        if self.cut_fenced(meta) { return Err(StoreError::Busy); }
        if meta.removing_original_audio == Some(true) { return Err(StoreError::Meta(AudioError::InvalidMetadata)); }
        self.cut_mapping_segment(meta, file)
    }

    pub(crate) fn cut_mapping_segment(&self, meta: &AudioMetadata, file: &str) -> Result<(String, Vec<f32>), StoreError> {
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
        let (fingerprint, samples) = self.read_recovery_segment(&mut file)?;
        if samples.is_empty() { return Err(CodecError::Invalid.into()); }
        if let Some(before) = before {
            if recovery_stamp(&file).as_ref() == Some(&before) {
                current.fingerprints.insert(path, (before, fingerprint.clone()));
            }
        }
        Ok(fingerprint)
    }

    pub(super) fn read_recovery_segment(&self, file: &mut fs::File) -> Result<(String, Vec<f32>), StoreError> {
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

    pub(crate) fn save_voice(&self, device: &str, raw: &serde_json::Value) -> Result<(), StoreError> {
        let path = self.root.join("offline-voice.enc");
        reject_link(&path)?;
        if !raw["voiceprint"].is_object() {
            if path.try_exists()? { fs::remove_file(path)?; }
            return Ok(());
        }
        let value = serde_json::json!({
            "device": device, "voiceprint": { "vector": raw["voiceprint"]["vector"], "threshold": raw["voiceprint"]["threshold"] },
            "retention_days": raw["retention_days"], "sample_requests": [], "delete_conversations": []
        });
        let data = serde_json::to_vec(&value).map_err(|_| StoreError::Crypto)?;
        atomic_write_in_existing_dir(&path, &seal(&self.key, &data, device.as_bytes())?)?;
        Ok(())
    }

    pub(crate) fn offline_voice(&self, device: &str) -> Option<serde_json::Value> {
        let path = self.root.join("offline-voice.enc");
        reject_link(&path).ok()?;
        let data = open(&self.key, &fs::read(path).ok()?, device.as_bytes()).ok()?;
        let row: serde_json::Value = serde_json::from_slice(&data).ok()?;
        (row["device"] == device).then_some(row)
    }

    pub(crate) fn preview(&self, meta: &AudioMetadata, device: &str) -> Option<serde_json::Value> {
        if self.cut_fenced(meta) || !matches!(meta.status, AudioStatus::Closed | AudioStatus::WaitingMe | AudioStatus::Failed) { return None; }
        let bytes = self.read_private(meta, TRANSCRIPT).ok()??;
        let row: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
        (row["device"] == device && row["id"] == meta.id && row["source"] == "windows.audio" && row["t_start"] == meta.t_start).then_some(row)
    }

    pub(crate) fn save_preview(&self, meta: &AudioMetadata, record: &crate::record::Record) -> Result<(), StoreError> {
        let safe = serde_json::json!({
            "id": record.id, "device": record.device, "source": record.source, "kind": record.kind,
            "title": record.title, "body": record.body, "t_start": record.t_start, "t_end": record.t_end,
            "sensitivity": record.sensitivity
        });
        self.write_private(meta, TRANSCRIPT, &serde_json::to_vec(&safe).map_err(|_| StoreError::Crypto)?)
    }

    pub(crate) fn clear_progress(&self, meta: &AudioMetadata) -> Result<(), StoreError> {
        let path = self.directory(meta)?.join(MEETING_PROGRESS);
        reject_link(&path)?;
        if path.try_exists()? { fs::remove_file(path)?; }
        Ok(())
    }

    pub(crate) fn remove_preview(&self, meta: &AudioMetadata) -> Result<(), StoreError> {
        let path = self.directory(meta)?.join(TRANSCRIPT);
        reject_link(&path)?;
        if path.try_exists()? { fs::remove_file(path)?; }
        Ok(())
    }

    pub fn read_private(&self, meta: &AudioMetadata, name: &str) -> Result<Option<Vec<u8>>, StoreError> {
        check_private_name(name)?;
        self.read_private_at(&self.directory(meta)?, name)
    }

    pub(crate) fn read_private_at(&self, dir: &Path, name: &str) -> Result<Option<Vec<u8>>, StoreError> {
        check_private_name(name)?;
        let path = dir.join(name);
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
        retention: &super::sync::Retention,
        purge_before: Option<UnixSeconds>,
        deleting: &[String],
    ) -> Result<Vec<String>, StoreError> {
        if !retention.is_valid() || !deleting.iter().all(|id| logic::valid_id(id)) {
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
                if crate::segment_cut::fenced(self, &path) {
                    if let Some(id) = requested { still_open.insert(id.clone()); }
                    if purge_before.is_some() { purge_error.get_or_insert(StoreError::Busy); }
                    continue;
                }
                let id = match (requested, self.read_metadata(&path)) {
                    (_, Ok(meta)) if meta.status == AudioStatus::Open => {
                        still_open.insert(meta.id);
                        continue;
                    }
                    (Some(_), Ok(meta)) => meta.id,
                    (None, Ok(meta)) if logic::should_delete(&meta, now, 0, purge_before, false) => meta.id,
                    (None, Ok(meta)) if logic::should_delete(&meta, now, retention.days(&meta), None, retention.keep_pending()) => {
                        // A failed read cannot authorize deleting the only copy.
                        // It cannot extend processing consent either.
                        if !matches!(self.kept_original(&meta, None), Ok(false)) {
                            // Report a failed cache removal after processing
                            // other originals, including explicit deletions.
                            if let Err(error) = self.expire_processing_data(&meta) {
                                purge_error.get_or_insert(error);
                            }
                            continue;
                        }
                        meta.id
                    }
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
            if !still_open.contains(id) {
                // Deleting the record must also work after automatic audio expiry.
                self.forget_voices(id)?;
                if !deleted.contains(id) { deleted.push(id.clone()); }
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
    use crate::audio::sync::Retention;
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

    #[test]
    fn offline_previews_skip_unrelated_metadata_and_recheck_finished_and_removed_items() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let owner = "win-abcdefgh";
        let mut a = closed_meta(A, NOW - 10.0, NOW);
        let b = closed_meta(B, NOW - 40.0, NOW - 30.0);
        store.write_metadata(&a).unwrap();
        store.write_metadata(&b).unwrap();
        let mut row = crate::record::Record::new(owner.into(), "windows.audio".into(), "event".into(),
            1_794_000_000_000, None, None, "展厅".into(), "待复核".into(),
            crate::record::Capture { method: "api".into(), confidence: None });
        row.t_start = a.t_start.clone();
        row.id = a.id.clone();
        store.save_preview(&a, &row).unwrap();
        METADATA_READS.set(0);
        let result = store.pending_previews(owner).unwrap();
        assert_eq!(METADATA_READS.get(), 1);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["id"], A);
        assert!(store.pending_previews("win-bbbbbbbb").unwrap().is_empty());
        store.remove_preview(&a).unwrap();
        METADATA_READS.set(0);
        assert!(store.pending_previews(owner).unwrap().is_empty());
        assert_eq!(METADATA_READS.get(), 0);
        store.save_preview(&a, &row).unwrap();
        a.transition(AudioStatus::Done, NOW + 1.0, None).unwrap();
        store.write_metadata(&a).unwrap();
        assert!(store.pending_previews(owner).unwrap().is_empty());
        assert_eq!(store.conversations().unwrap().conversations.len(), 2);
    }
    const NOW: f64 = 1_795_000_000.0;

    #[cfg(windows)]
    #[test]
    fn native_audio_survives_windows_key_backup_and_cli_restore() {
        let Some(bun) = std::env::var_os("TACIT_TEST_BUN") else { return };
        restore_fixture(bun, &tone(32_000));
    }

    #[cfg(windows)]
    fn restore_fixture(bun: std::ffi::OsString, samples: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let dir = tempdir().unwrap();
        let source = dir.path().join("source");
        let target = dir.path().join("target");
        let store = AudioStore::open(&source).unwrap();
        let meta = closed_meta(A, NOW - samples.len() as f64 / 16_000.0, NOW);
        write_conversation(&store, &meta, samples);
        let original = store.read_segment(&meta, "sys-0001.enc").unwrap();
        drop(store);
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hub/test/fixtures/windows-audio-restore.ts");
        let status = std::process::Command::new(bun)
            .arg(fixture)
            .arg(dir.path())
            .env("RA_DATA_DIR", &source)
            .env("RA_SECRET_BACKEND", "dpapi")
            .env_remove("RA_DB_KEY")
            .status()
            .unwrap();
        assert!(status.success());
        // Original recordings are copied separately. Never create a new key during verification.
        fs::rename(source.join("audio"), target.join("audio")).unwrap();
        let recovered = AudioStore::open_existing(&target).unwrap().unwrap();
        let metadata = recovered.read_metadata(&recovered.directory(&meta).unwrap()).unwrap();
        assert_eq!(metadata.status, AudioStatus::Closed);
        let restored = recovered.read_segment(&metadata, "sys-0001.enc").unwrap();
        assert!(original == restored);
        (original, restored)
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "needs a synthetic speech WAV, Sherpa DLLs, local speech models and Bun"]
    fn restored_speech_preserves_local_transcription_and_speaker_embedding() {
        use crate::transcribe::{sherpa::SherpaInference, worker::Inference};
        // Use the same fixture paths as the VAD/recorder tests. Only the
        // downloaded models are shared. Both data directories are disposable.
        let bun = std::env::var_os("TACIT_TEST_BUN").expect("TACIT_TEST_BUN");
        let model = PathBuf::from(std::env::var_os("TACIT_VAD_MODEL").expect("TACIT_VAD_MODEL"));
        let models = model.parent().unwrap();
        let speech = crate::audio::testwav::from_env_16k().expect("TACIT_TEST_WAV");
        let (before, after) = restore_fixture(bun, &speech);
        let evaluate = |audio: &[f32]| {
            let mut engine = SherpaInference::new(models);
            let text = engine.transcribe(audio).unwrap().text;
            let vector = engine.embedding(audio).unwrap();
            assert!(!text.trim().is_empty());
            assert_eq!(vector.len(), 512);
            (text, vector)
        };
        let (text, embedding) = evaluate(&before);
        let (restored, voice) = evaluate(&after);
        assert!(text == restored);
        let similarity: f32 = embedding.iter().zip(voice).map(|(a, b)| a * b).sum();
        assert!(similarity > 0.99999, "speaker similarity {similarity}");
    }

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
    fn recordings_from_before_0_5_move_once_to_the_computer_the_upgrade_found_connected() {
        use crate::device::binding::{write_hub_binding, HubBinding};
        let dir = tempdir().unwrap();
        let old = AudioStore::with_key(dir.path(), KEY).unwrap();
        write_conversation(&old, &closed_meta(A, NOW - 10.0, NOW), &tone(1600));
        write_conversation(&old, &closed_meta(B, NOW + 86_400.0, NOW + 86_410.0), &tone(1600));
        fs::write(old.root().join(".relisten-disabled"), b"").unwrap();
        let key = crate::device::envelope::DeviceKeyPair::generate();
        let binding = HubBinding::remote_committed(3, key.hub_id(), key.public_key_base64url());
        write_hub_binding(dir.path(), &binding).unwrap();
        let target = AudioStore::root_for(dir.path(), &binding);
        // A day that already exists on the other side is merged recording by recording.
        let day = closed_meta(A, NOW - 10.0, NOW).day().unwrap();
        fs::create_dir_all(target.join(&day)).unwrap();
        assert!(!AudioStore::legacy_audio_settled(dir.path()));

        AudioStore::assign_legacy_audio(dir.path()).unwrap();
        let remote = AudioStore { root: target, key: KEY };
        let mut moved: Vec<_> = remote.conversations().unwrap().conversations.into_iter().map(|meta| meta.id).collect();
        moved.sort();
        assert_eq!(moved, [A, B]);
        assert!(old.conversations().unwrap().conversations.is_empty());
        assert!(old.root().join(".relisten-disabled").exists(), "only recordings move");
        assert!(AudioStore::legacy_audio_settled(dir.path()));

        // Once assigned, later recordings in this computer's folder stay where they are.
        write_conversation(&old, &closed_meta(A, NOW - 10.0, NOW), &tone(1600));
        AudioStore::assign_legacy_audio(dir.path()).unwrap();
        assert_eq!(old.conversations().unwrap().conversations.len(), 1);
    }

    #[test]
    fn an_upgrade_bound_to_this_computer_keeps_its_recordings_and_never_moves_them_later() {
        use crate::device::binding::{write_hub_binding, HubBinding};
        let dir = tempdir().unwrap();
        AudioStore::assign_legacy_audio(dir.path()).unwrap();
        let local = AudioStore::with_key(dir.path(), KEY).unwrap();
        write_conversation(&local, &closed_meta(A, NOW - 10.0, NOW), &tone(1600));
        let key = crate::device::envelope::DeviceKeyPair::generate();
        write_hub_binding(dir.path(), &HubBinding::remote_committed(1, key.hub_id(), key.public_key_base64url())).unwrap();
        AudioStore::assign_legacy_audio(dir.path()).unwrap();
        assert_eq!(local.conversations().unwrap().conversations.len(), 1);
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
        assert!(store.cleanup(NOW, &Retention::keep(0), None, &[]).unwrap().is_empty());
        // 7 days: only the old one
        assert_eq!(store.cleanup(NOW, &Retention::keep(7), None, &[]).unwrap(), vec![A.to_string()]);
        assert!(!store.directory(&old).unwrap().exists());
        assert!(store.directory(&fresh).unwrap().exists());
        // purge "now": every closed conversation, never the open one
        assert_eq!(store.cleanup(NOW, &Retention::keep(0), Some(NOW), &[]).unwrap(), vec![B.to_string()]);
        assert!(store.directory(&open).unwrap().exists());
        // asking to delete an open one must not ack it; asking for an unknown one acks it
        let acked = store.cleanup(NOW, &Retention::keep(0), None, &[open.id.clone(), "01J0000000000000000000000Z".into()]).unwrap();
        assert_eq!(acked, vec!["01J0000000000000000000000Z".to_string()]);
        // invalid ids are refused outright
        assert!(store.cleanup(NOW, &Retention::keep(0), None, &["../x".into()]).is_err());
        assert!(store.cleanup(NOW, &Retention::keep(400), None, &[]).is_err());
    }

    #[test]
    fn explicit_delete_removes_the_directory_and_empty_day_folder() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let m = closed_meta(A, NOW - 120.0, NOW - 60.0);
        write_conversation(&store, &m, &tone(1600));
        let day = store.directory(&m).unwrap().parent().unwrap().to_path_buf();
        assert_eq!(store.cleanup(NOW, &Retention::keep(0), None, &[A.into()]).unwrap(), vec![A.to_string()]);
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
        assert!(store.cleanup(NOW, &Retention::keep(0), Some(NOW), &[]).is_err(), "purge cannot verify the end time");
        assert!(path.is_dir());

        assert_eq!(store.cleanup(NOW, &Retention::keep(0), Some(NOW), &[A.into()]).unwrap(), vec![A.to_string()]);
        assert!(!path.exists(), "an acknowledged deletion must remove the audio");
    }

    #[test]
    fn recovery_closes_interrupted_conversations_and_drops_empty_ones() {
        let dir = tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), KEY).unwrap();
        let mut with_audio = AudioMetadata::with_id(A.into(), NOW - 100.0);
        // Version 0.4.0 can leave an open recording with only whole-second clocks.
        with_audio.segments.push(AudioSegment {
            file: "mic-0001.enc".into(), track: Track::Mic, t_start: iso(NOW - 99.0),
            t_end: iso(NOW - 90.0), dbfs: -30.0, sample_start_us: None,
        });
        store.write_metadata(&with_audio).unwrap();
        store.write_segment(&with_audio, "mic-0001.enc", &codec::encode(&tone(16_000 * 9)).unwrap()).unwrap();
        let empty = AudioMetadata::with_id(B.into(), NOW - 50.0);
        store.write_metadata(&empty).unwrap();

        store.recover_interrupted(NOW).unwrap();
        let metas = store.conversations().unwrap().conversations;
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].status, AudioStatus::Closed);
        assert_eq!(metas[0].t_end.as_deref(), Some(iso(NOW - 90.0).as_str()));
        assert!(metas[0].meeting_periods.is_none());
        assert_eq!(store.read_segment(&metas[0], "mic-0001.enc").unwrap().len(), 16_000 * 9);
        assert_eq!(store.cleanup(NOW, &Retention::keep(0), Some(NOW), &[]).unwrap(), vec![A.to_string()]);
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
                eprintln!("  {} {:?} {}–{} starts at {:?} us, {} frames, recorded span {:.3} s",
                    segment.file, segment.track, segment.t_start, segment.t_end, segment.sample_start_us, samples.len(), span);
            }
        }
    }
}
