use crate::config::atomic_write;
use crate::record::Record;
use crate::redaction::redact_record;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use thiserror::Error;

pub const DEFAULT_OUTBOX_MAX_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB

#[derive(Debug, Error)]
pub enum OutboxError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("encryption error: {0}")]
    Crypto(String),
    #[error("outbox is full")]
    Full,
}

pub trait OutboxCipher: Send + Sync {
    fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, OutboxError>;
    fn decrypt(&self, cipher: &[u8]) -> Result<Vec<u8>, OutboxError>;
}

#[cfg(windows)]
pub struct DpapiCipher;

#[cfg(windows)]
impl DpapiCipher {
    const ENTROPY: &'static [u8] = b"tacit-windows-outbox-v1";
}

#[cfg(windows)]
impl OutboxCipher for DpapiCipher {
    fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, OutboxError> {
        use windows::Win32::Foundation::{LocalFree, HLOCAL};
        use windows::Win32::Security::Cryptography::{
            CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let input = CRYPT_INTEGER_BLOB {
            cbData: plain.len() as u32,
            pbData: plain.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: Self::ENTROPY.len() as u32,
            pbData: Self::ENTROPY.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        let ok = unsafe {
            CryptProtectData(
                &input,
                None,
                Some(&entropy),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if let Err(err) = ok {
            return Err(OutboxError::Crypto(format!("CryptProtectData failed: {err}")));
        }
        let bytes = unsafe {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        };
        unsafe {
            let _ = LocalFree(HLOCAL(output.pbData as *mut _));
        }
        Ok(bytes)
    }

    fn decrypt(&self, cipher: &[u8]) -> Result<Vec<u8>, OutboxError> {
        use windows::Win32::Foundation::{LocalFree, HLOCAL};
        use windows::Win32::Security::Cryptography::{
            CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let input = CRYPT_INTEGER_BLOB {
            cbData: cipher.len() as u32,
            pbData: cipher.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: Self::ENTROPY.len() as u32,
            pbData: Self::ENTROPY.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                None,
                Some(&entropy),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if let Err(err) = ok {
            return Err(OutboxError::Crypto(format!(
                "CryptUnprotectData failed: {err}"
            )));
        }
        let bytes = unsafe {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        };
        unsafe {
            let _ = LocalFree(HLOCAL(output.pbData as *mut _));
        }
        Ok(bytes)
    }
}

#[cfg(not(windows))]
pub struct FallbackCipher;

#[cfg(not(windows))]
impl OutboxCipher for FallbackCipher {
    fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, OutboxError> {
        Ok(plain.to_vec())
    }

    fn decrypt(&self, cipher: &[u8]) -> Result<Vec<u8>, OutboxError> {
        Ok(cipher.to_vec())
    }
}

#[cfg(windows)]
pub type PlatformCipher = DpapiCipher;

#[cfg(not(windows))]
pub type PlatformCipher = FallbackCipher;

pub fn default_cipher() -> PlatformCipher {
    #[cfg(windows)]
    {
        DpapiCipher
    }
    #[cfg(not(windows))]
    {
        FallbackCipher
    }
}

#[derive(Debug, Clone, Default)]
pub struct OutboxStats {
    pub bytes: u64,
    pub files: usize,
    /// Records in those files, without the skipped batches. `None` while a batch cannot be opened.
    pub records: Option<usize>,
    pub dropped_records: u64,
    pub quarantined_files: u64,
}

#[derive(Debug)]
pub struct OutboxBatchFile {
    pub id: String,
    pub path: PathBuf,
    pub records: Vec<Record>,
}

// Capture and WeChat import open the same queue independently. Count an import's
// evictions in the uploader and keep reservations serialized through the write.
#[derive(Default)]
struct SpaceBudget {
    writes: Mutex<()>,
    dropped_records: AtomicU64,
}

static SPACE_BUDGETS: LazyLock<Mutex<HashMap<PathBuf, Weak<SpaceBudget>>>> =
    LazyLock::new(Mutex::default);

const STAGE_SUFFIX: &str = ".bin.wechat-pending";

pub struct DiskOutbox<C: OutboxCipher> {
    dir: PathBuf,
    max_bytes: u64,
    cipher: C,
    seq: AtomicU64,
    budget: Arc<SpaceBudget>,
    /// Records per batch file, where the name does not say it: written by an earlier version, or rewritten since.
    counts: Mutex<HashMap<PathBuf, usize>>,
    #[cfg(test)]
    blocked_removals: Mutex<HashSet<PathBuf>>,
}

impl<C: OutboxCipher> DiskOutbox<C> {
    pub fn new(dir: PathBuf, max_bytes: u64, cipher: C) -> Self {
        let mut budgets = SPACE_BUDGETS.lock().unwrap();
        budgets.retain(|_, budget| budget.strong_count() > 0);
        let entry = budgets.entry(dir.clone()).or_default();
        let budget = entry.upgrade().unwrap_or_else(|| {
            let budget = Arc::new(SpaceBudget::default());
            *entry = Arc::downgrade(&budget);
            budget
        });
        Self {
            dir,
            max_bytes,
            cipher,
            seq: AtomicU64::new(0),
            budget,
            counts: Mutex::default(),
            #[cfg(test)]
            blocked_removals: Mutex::new(HashSet::new()),
        }
    }

    #[cfg(test)]
    pub(crate) fn block_removal(&self, path: &Path) {
        self.blocked_removals
            .lock()
            .unwrap()
            .insert(path.to_path_buf());
    }

    #[cfg(test)]
    pub(crate) fn unblock_removal(&self, path: &Path) {
        self.blocked_removals.lock().unwrap().remove(path);
    }

    pub(crate) fn batch_path(&self, id: &str) -> Option<PathBuf> {
        (Path::new(id).file_name().and_then(|name| name.to_str()) == Some(id)
            && id.ends_with(".bin") && !id.starts_with('.')).then(|| self.dir.join(id))
    }

    // Publish the receipt before trying to remove the batch. A failed deletion must survive restart.
    pub(crate) fn acknowledge(&self, path: &Path) -> Result<(), OutboxError> {
        if !path.exists() {
            return Ok(());
        }
        let marker = Self::receipt_marker(path);
        atomic_write(&marker, b"")?;
        self.remove(path)?;
        let _ = fs::remove_file(marker);
        Ok(())
    }

    pub(crate) fn receipt_marker(path: &Path) -> PathBuf {
        path.with_file_name(format!(".received-{}", path.file_name().unwrap_or_default().to_string_lossy()))
    }

    fn acknowledged(&self, path: &Path) -> bool {
        let marker = Self::receipt_marker(path);
        if !marker.is_file() {
            return false;
        }
        if self.remove(path).is_ok() {
            let _ = fs::remove_file(marker);
        }
        true
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn quarantine_dir(&self) -> PathBuf {
        self.dir.join("quarantine")
    }

    fn try_remove_file(&self, path: &Path) -> std::io::Result<()> {
        #[cfg(test)]
        {
            if self.blocked_removals.lock().unwrap().contains(path) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated undeletable file",
                ));
            }
        }
        fs::remove_file(path)
    }

    fn evict(&self, path: &Path) -> bool {
        let mut counts = self.counts.lock().unwrap();
        let count = self.batch_record_count(path, &mut counts);
        match self.try_remove_file(path) {
            Ok(()) => {
                counts.remove(path);
                self.budget.dropped_records.fetch_add(count.unwrap_or(0) as u64, Ordering::Relaxed);
                true
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                counts.remove(path);
                true
            }
            Err(_) => false,
        }
    }

    /// Rewrites one batch without its oldest records so that it takes at most `limit` bytes, in place, so it keeps its
    /// queue position (like `withdraw_versions`). None when the batch cannot be read or would keep no record.
    fn trim_oldest_records(&self, path: &Path, limit: u64) -> Option<u64> {
        let records = self.read_batch(&fs::read(path).ok()?).ok()?;
        let sizes = records.iter().map(|record| serde_json::to_vec(record).map(|bytes| bytes.len() as u64))
            .collect::<Result<Vec<_>, _>>().ok()?;
        let plain = |from: usize| 2 + sizes[from..].iter().sum::<u64>() + (sizes.len() - from).saturating_sub(1) as u64;
        // DPAPI pads to whole blocks, so the estimate can be one record off either way: confirm by sealing.
        let overhead = self.cipher.encrypt(b"").ok()?.len() as u64;
        let estimate = (1..records.len()).find(|&from| plain(from) + overhead <= limit).unwrap_or(records.len());
        let mut from = estimate.saturating_sub(1).max(1);
        while from < records.len() {
            let sealed = self.cipher.encrypt(&serde_json::to_vec(&records[from..]).ok()?).ok()?;
            if sealed.len() as u64 <= limit {
                atomic_write(path, &sealed).ok()?;
                self.counts.lock().unwrap().insert(path.to_owned(), records.len() - from);
                self.budget.dropped_records.fetch_add(from as u64, Ordering::Relaxed);
                return Some(sealed.len() as u64);
            }
            from += 1;
        }
        None
    }

    fn batch_record_count(&self, path: &Path, counts: &mut HashMap<PathBuf, usize>) -> Option<usize> {
        if let Some(count) = counts.get(path) {
            return Some(*count);
        }
        if let Some(count) = named_count(path) {
            return Some(count);
        }
        let count = self.read_batch(&fs::read(path).ok()?).map_or(0, |records| records.len());
        counts.insert(path.to_owned(), count);
        Some(count)
    }

    /// Evict oldest deletable files until `existing + needed_bytes <= max_bytes`.
    /// Returns `Err(OutboxError::Full)` if sufficient space cannot be freed.
    fn make_space_for(&self, needed_bytes: u64, preserve: bool) -> Result<(), OutboxError> {
        if needed_bytes > self.max_bytes {
            return Err(OutboxError::Full);
        }
        let (files, staged) = self.list_files(true)?;
        if staged.saturating_add(needed_bytes) > self.max_bytes {
            return Err(OutboxError::Full);
        }
        let mut total = files.iter().map(|(_, len)| *len).sum::<u64>().saturating_add(staged);
        if preserve && total.saturating_add(needed_bytes) > self.max_bytes {
            return Err(OutboxError::Full);
        }
        for (path, len) in files {
            let excess = total.saturating_add(needed_bytes).saturating_sub(self.max_bytes);
            if excess == 0 {
                break;
            }
            // As on the Mac, the last batch needed gives up only its oldest records, not all of them.
            if len > excess {
                if let Some(kept) = self.trim_oldest_records(&path, len - excess) {
                    total = total.saturating_sub(len).saturating_add(kept);
                    continue;
                }
            }
            if self.evict(&path) {
                total = total.saturating_sub(len);
            }
        }
        if total.saturating_add(needed_bytes) > self.max_bytes {
            return Err(OutboxError::Full);
        }
        Ok(())
    }

    /// Redact, encrypt, make space BEFORE writing, and persist a batch of records to
    /// `<dir>/<ts>-<seq>-<records>.bin`. Refuses to write with `OutboxError::Full` if space cannot be freed.
    pub fn save_batch(&self, records: &[Record]) -> Result<PathBuf, OutboxError> {
        self.save_routed(records, false)
    }

    pub(crate) fn save_routed(&self, records: &[Record], preserve: bool) -> Result<PathBuf, OutboxError> {
        if records.is_empty() {
            return Err(OutboxError::Crypto("cannot save empty batch".to_string()));
        }
        fs::create_dir_all(&self.dir)?;
        let clean: Vec<Record> = records.iter().map(redact_record).collect();
        let plain = serde_json::to_vec(&clean)?;
        let cipher = self.cipher.encrypt(&plain)?;

        let _writes = self.budget.writes.lock().unwrap();
        self.make_space_for(cipher.len() as u64, preserve)?;

        let ts = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let file = loop {
            let seq = self.seq.fetch_add(1, Ordering::Relaxed);
            let path = self.dir.join(format!("{ts:016}-{seq:08}-{}.bin", clean.len()));
            if !path.try_exists()? { break path; }
        };
        atomic_write(&file, &cipher)?;
        Ok(file)
    }

    /// A staged import takes space immediately, but is visible to the uploader only after its receipt is saved.
    pub(crate) fn save_staged(&self, name: &str, sealed: &[u8]) -> Result<PathBuf, OutboxError> {
        let _writes = self.budget.writes.lock().unwrap();
        fs::create_dir_all(&self.dir)?;
        self.make_space_for(sealed.len() as u64, true)?;
        let path = self.dir.join(stage_name(name));
        atomic_write(&path, sealed)?;
        Ok(path)
    }

    pub(crate) fn publish_staged(&self, name: &str) -> std::io::Result<bool> {
        let _writes = self.budget.writes.lock().unwrap();
        match fs::rename(self.dir.join(stage_name(name)), self.dir.join(name)) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn withdraw_versions(&self, versions: &HashSet<&str>) -> Result<(), OutboxError> {
        // A rewrite must not recreate a batch evicted by an import while it was being edited.
        let _writes = self.budget.writes.lock().unwrap();
        for (path, _) in self.list_bin_files()? {
            let bytes = fs::read(&path)?;
            let mut records = self.read_batch(&bytes)?;
            let before = records.len();
            records.retain(|record| !versions.contains(record.id.as_str()));
            if records.len() == before { continue; }
            if records.is_empty() {
                self.remove(&path)?;
            } else {
                // Keep the same queue position and publish the retained records atomically.
                let encrypted = self.cipher.encrypt(&serde_json::to_vec(&records)?)?;
                atomic_write(&path, &encrypted)?;
                if let Ok(mut counts) = self.counts.lock() { counts.insert(path, records.len()); }
            }
        }
        Ok(())
    }

    /// The waiting batches in queue order with their records, without those whose receipt is in. Leaves the queue as
    /// it is: a batch that cannot be read is skipped here and moved aside by the sender.
    pub(crate) fn waiting_batches(&self) -> Result<Vec<OutboxBatchFile>, OutboxError> {
        let mut batches = Vec::new();
        for (path, _) in self.list_bin_files()? {
            let Some(id) = file_id(&path).filter(|_| !Self::receipt_marker(&path).is_file()) else { continue };
            if let Ok(records) = fs::read(&path).map_err(OutboxError::from).and_then(|raw| self.read_batch(&raw)) {
                batches.push(OutboxBatchFile { id, path, records });
            }
        }
        Ok(batches)
    }

    /// Takes over the records `moving` accepts from a batch of another queue (both seal with the same key), keeping
    /// its queue position. The name stays the same apart from the record count, so repeating this after an
    /// interruption adds nothing.
    pub(crate) fn adopt(&self, source: &Self, batch: &OutboxBatchFile, moving: impl Fn(&Record) -> bool) -> Result<(), OutboxError> {
        let (taken, kept): (Vec<Record>, Vec<Record>) = batch.records.iter().cloned().partition(|record| moving(record));
        if taken.is_empty() {
            return Ok(());
        }
        fs::create_dir_all(&self.dir)?;
        {
            let _writes = self.budget.writes.lock().unwrap();
            let name = if kept.is_empty() { batch.id.clone() } else { counted_name(&batch.id, taken.len()) };
            let target = self.dir.join(&name);
            let existing = match fs::read(&target) {
                Ok(raw) => Some(self.read_batch(&raw).ok()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error.into()),
            };
            match existing {
                None if kept.is_empty() => fs::rename(&batch.path, &target)?,
                None => {
                    atomic_write(&target, &self.cipher.encrypt(&serde_json::to_vec(&taken)?)?)?;
                    self.counts.lock().unwrap().insert(target, taken.len());
                }
                // Written before an interruption.
                Some(Some(records)) if records == taken => {}
                // Another batch has the name.
                Some(_) => {
                    let sealed = self.cipher.encrypt(&serde_json::to_vec(&taken)?)?;
                    let seq = self.seq.fetch_add(1, Ordering::Relaxed);
                    let ts = chrono::Utc::now().timestamp_millis().max(0) as u64;
                    atomic_write(&self.dir.join(format!("{ts:016}-{seq:08}-{}.bin", taken.len())), &sealed)?;
                }
            }
        }
        if kept.is_empty() {
            return source.remove(&batch.path);
        }
        let _writes = source.budget.writes.lock().unwrap();
        atomic_write(&batch.path, &source.cipher.encrypt(&serde_json::to_vec(&kept)?)?)?;
        source.counts.lock().unwrap().insert(batch.path.clone(), kept.len());
        Ok(())
    }

    /// Saves one batch as two. A crash in between leaves records twice; the backend knows each by its ID.
    pub fn split(&self, path: &Path) -> Result<(), OutboxError> {
        let records = self.read_batch(&fs::read(path)?)?;
        let (first, second) = records.split_at(records.len() / 2);
        self.save_batch(first)?;
        self.save_batch(second)?;
        self.remove(path)
    }

    fn read_batch(&self, bytes: &[u8]) -> Result<Vec<Record>, OutboxError> {
        Ok(serde_json::from_slice(&self.cipher.decrypt(bytes)?)?)
    }

    /// Return the oldest readable batch file without deleting it.
    pub fn peek_oldest(&self) -> Result<Option<OutboxBatchFile>, OutboxError> {
        Ok(self.oldest(&HashSet::new(), 1, 0)?.pop())
    }

    /// The oldest readable batches, as many as fit into one request (at least one), without those in `skip_ids`.
    /// Files that fail decryption or JSON parsing are moved to `<dir>/quarantine/` rather than deleted.
    pub fn oldest(
        &self,
        skip_ids: &HashSet<String>,
        max_records: usize,
        max_bytes: u64,
    ) -> Result<Vec<OutboxBatchFile>, OutboxError> {
        let mut batches: Vec<OutboxBatchFile> = Vec::new();
        let (mut records, mut bytes) = (0, 0);
        for (path, len) in self.list_bin_files()? {
            let Some(id) = file_id(&path).filter(|id| !skip_ids.contains(id) && !self.acknowledged(&path)) else {
                continue;
            };
            if !batches.is_empty() && bytes + len > max_bytes {
                break;
            }
            let Ok(raw) = fs::read(&path) else {
                continue;
            };
            match self.read_batch(&raw) {
                Ok(batch) if !batch.is_empty() => {
                    if !batches.is_empty() && records + batch.len() > max_records {
                        break;
                    }
                    records += batch.len();
                    bytes += len;
                    batches.push(OutboxBatchFile { id, path, records: batch });
                    if records >= max_records || bytes >= max_bytes {
                        break;
                    }
                }
                _ => self.quarantine_file(&path),
            }
        }
        Ok(batches)
    }

    /// The newest batch saved so far.
    pub fn newest_id(&self) -> Option<String> {
        file_id(&self.list_bin_files().ok()?.pop()?.0)
    }

    /// Whether a batch up to and including `last` is still here, apart from those in `skip_ids`.
    pub fn holds_until(&self, last: &str, skip_ids: &HashSet<String>) -> bool {
        self.list_bin_files().map_or(true, |files| {
            files.iter().filter(|(path, _)| !self.acknowledged(path)).filter_map(|(path, _)| file_id(path)).any(|id| id.as_str() <= last && !skip_ids.contains(&id))
        })
    }

    fn quarantine_file(&self, path: &Path) {
        let qdir = self.quarantine_dir();
        if fs::create_dir_all(&qdir).is_err() {
            return;
        }
        let base_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("corrupt.bin");
        let mut dest = qdir.join(base_name);
        if dest.exists() {
            let suffix: u32 = rand::random();
            dest = qdir.join(format!("{suffix:08x}-{base_name}"));
        }
        if fs::rename(path, &dest).is_err() && fs::copy(path, &dest).is_ok() {
            let _ = self.try_remove_file(path);
        }
    }

    /// Delete an acknowledged outbox file.
    pub fn remove(&self, path: &Path) -> Result<(), OutboxError> {
        if path.exists() {
            self.try_remove_file(path)?;
        }
        Ok(())
    }

    pub fn bytes(&self) -> u64 {
        self.list_bin_files().map_or(0, |files| files.iter().map(|(_, len)| *len).sum())
    }

    pub fn dropped_records(&self) -> u64 {
        self.budget.dropped_records.load(Ordering::Relaxed)
    }

    pub fn stats(&self, skip_ids: &HashSet<String>) -> OutboxStats {
        let files = self.list_bin_files();
        let records = files.as_ref().ok().and_then(|files| {
            let mut known = self.counts.lock().ok()?;
            known.retain(|path, _| files.iter().any(|(file, _)| file == path));
            files
                .iter()
                .filter(|(path, _)| file_id(path).is_some_and(|id| !skip_ids.contains(&id) && !Self::receipt_marker(path).is_file()))
                .try_fold(0, |total, (path, _)| Some(total + self.batch_record_count(path, &mut known)?))
        });
        let files = files.unwrap_or_default();
        OutboxStats {
            bytes: files.iter().map(|(_, len)| *len).sum(),
            files: files.len(),
            records,
            dropped_records: self.dropped_records(),
            quarantined_files: self.count_quarantine_files(),
        }
    }

    fn count_quarantine_files(&self) -> u64 {
        let qdir = self.quarantine_dir();
        let Ok(rd) = fs::read_dir(&qdir) else {
            return 0;
        };
        let mut count = 0u64;
        for entry in rd.flatten() {
            if entry.metadata().is_ok_and(|m| m.is_file()) {
                count += 1;
            }
        }
        count
    }

    fn list_bin_files(&self) -> Result<Vec<(PathBuf, u64)>, OutboxError> {
        self.list_files(false).map(|(files, _)| files)
    }

    fn list_files(&self, include_staged: bool) -> Result<(Vec<(PathBuf, u64)>, u64), OutboxError> {
        if !self.dir.exists() {
            return Ok((Vec::new(), 0));
        }
        let mut entries: Vec<(String, PathBuf, u64)> = Vec::new();
        let mut staged = 0u64;
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') {
                if include_staged && name.ends_with(STAGE_SUFFIX) {
                    if let Ok(meta) = entry.metadata() {
                        if meta.is_file() {
                            staged = staged.saturating_add(meta.len());
                        }
                    }
                }
                continue;
            }
            if !name.ends_with(".bin") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    entries.push((name.to_string(), path, meta.len()));
                }
            }
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        let batches = entries.into_iter().map(|(_, path, len)| (path, len)).collect();
        Ok((batches, staged))
    }
}

pub(crate) fn stage_name(name: &str) -> String {
    format!(".{name}.wechat-pending")
}

/// The same batch name with another record count, for the part of a batch that moves to another queue.
fn counted_name(name: &str, count: usize) -> String {
    let stem = name.strip_suffix(".bin").unwrap_or(name);
    let saved = stem.rsplit_once('-').filter(|_| named_count(Path::new(name)).is_some()).map_or(stem, |(saved, _)| saved);
    format!("{saved}-{count}.bin")
}

fn file_id(path: &Path) -> Option<String> {
    Some(path.file_name()?.to_str()?.to_owned())
}

/// The record count in the name `save_batch` gives. Versions before 0.5.0 left it out, and so does the WeChat import.
fn named_count(path: &Path) -> Option<usize> {
    let mut parts = path.file_stem()?.to_str()?.split('-');
    let saved = parts.nth(1)?;
    (saved.len() == 8 && saved.bytes().all(|byte| byte.is_ascii_digit())).then(|| parts.next()?.parse().ok())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::{Capture, RecordContext};
    use tempfile::tempdir;

    struct XorCipher(u8);
    impl OutboxCipher for XorCipher {
        fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, OutboxError> {
            Ok(plain.iter().map(|b| b ^ self.0).collect())
        }
        fn decrypt(&self, cipher: &[u8]) -> Result<Vec<u8>, OutboxError> {
            Ok(cipher.iter().map(|b| b ^ self.0).collect())
        }
    }

    fn sample_record(title: &str) -> Record {
        Record::new(
            "win-outbox01".to_string(),
            "windows.screen".to_string(),
            "span".to_string(),
            1_794_000_000_000,
            Some(1_794_000_020_000),
            Some(RecordContext {
                app: Some("notepad.exe".to_string()),
                window: Some(title.to_string()),
                url: None,
                repo: None,
                cwd: None,
                chat: None,
                place: None,
                extra: None,
            }),
            title.to_string(),
            String::new(),
            Capture {
                method: "api".to_string(),
                confidence: None,
            },
        )
    }

    #[test]
    fn encrypts_redacts_and_roundtrips_outbox() {
        let dir = tempdir().unwrap();
        let outbox = DiskOutbox::new(dir.path().to_path_buf(), 1024 * 1024, XorCipher(0x5A));
        let secret = format!("ghp_{}", "aB3".repeat(12));
        let file = outbox.save_batch(&[sample_record(&secret)]).unwrap();

        // Raw file on disk must not contain plaintext secret or even unencrypted JSON.
        let raw = fs::read(&file).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains(&secret));
        assert!(!String::from_utf8_lossy(&raw).contains("windows.screen"));

        let loaded = outbox.peek_oldest().unwrap().unwrap();
        assert_eq!(loaded.records.len(), 1);
        assert_eq!(loaded.records[0].title, "[已脱敏:GitHub]");
        assert_eq!(loaded.records[0].sensitivity, "redacted");

        outbox.remove(&loaded.path).unwrap();
        assert!(outbox.peek_oldest().unwrap().is_none());
    }

    #[test]
    fn enforces_byte_cap_by_dropping_oldest_files() {
        let dir = tempdir().unwrap();
        // Each single-record file is ~280 bytes; cap at 650 bytes so at most 2 files remain.
        let outbox = DiskOutbox::new(dir.path().to_path_buf(), 650, XorCipher(0x33));
        outbox.save_batch(&[sample_record("first")]).unwrap();
        outbox.save_batch(&[sample_record("second")]).unwrap();
        outbox.save_batch(&[sample_record("third")]).unwrap();
        outbox.save_batch(&[sample_record("fourth")]).unwrap();

        let stats = outbox.stats(&HashSet::new());
        assert!(stats.bytes <= 650, "bytes {} exceeded cap", stats.bytes);
        assert!(stats.dropped_records >= 2, "expected oldest files dropped");

        let oldest = outbox.peek_oldest().unwrap().unwrap();
        assert_ne!(oldest.records[0].title, "first");
        assert_ne!(oldest.records[0].title, "second");
    }

    #[test]
    fn a_full_queue_gives_up_only_as_many_old_records_as_the_new_batch_needs() {
        let dir = tempdir().unwrap();
        let window = |batch: &OutboxBatchFile, i: usize| batch.records[i].context.as_ref().unwrap().window.clone().unwrap();
        let old: Vec<Record> = (0..10).map(|i| sample_record(&format!("old {i}"))).collect();
        let probe = DiskOutbox::new(dir.path().join("probe"), 1 << 20, XorCipher(0x21));
        let full = fs::metadata(probe.save_batch(&old).unwrap()).unwrap().len();
        let one = fs::metadata(probe.save_batch(&[sample_record("new")]).unwrap()).unwrap().len();
        let cap = full + one - 1;
        let outbox = DiskOutbox::new(dir.path().join("queue"), cap, XorCipher(0x21));
        outbox.save_batch(&old).unwrap();
        outbox.save_batch(&[sample_record("new")]).unwrap();

        let kept = outbox.oldest(&HashSet::new(), 100, u64::MAX).unwrap();
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].records.len(), 9, "only the oldest record made room");
        assert_eq!(window(&kept[0], 0), "old 1");
        assert_eq!(window(&kept[1], 0), "new");
        let stats = outbox.stats(&HashSet::new());
        assert_eq!(stats.dropped_records, 1);
        assert!(stats.bytes <= cap, "bytes {} exceeded cap {cap}", stats.bytes);
    }

    #[test]
    fn counts_records_evicted_from_batches_written_before_restart() {
        let dir = tempdir().unwrap();
        let original = DiskOutbox::new(dir.path().to_path_buf(), 4096, XorCipher(0x33));
        original.save_batch(&[sample_record("first"), sample_record("second")]).unwrap();
        let restart = DiskOutbox::new(dir.path().to_path_buf(), 400, XorCipher(0x33));
        restart.save_batch(&[sample_record("latest")]).unwrap();
        let stats = restart.stats(&HashSet::new());
        assert_eq!(stats.files, 1);
        assert_eq!(stats.dropped_records, 2);
        assert_eq!(stats.records, Some(1));
    }

    #[test]
    fn quarantines_unreadable_corrupt_file_instead_of_deleting() {
        let dir = tempdir().unwrap();
        let outbox = DiskOutbox::new(dir.path().to_path_buf(), 1024 * 1024, XorCipher(0x5A));
        let corrupt = dir.path().join("0000000000000001-00000000.bin");
        fs::write(&corrupt, b"corrupted-not-valid-json").unwrap();
        let valid_file = outbox.save_batch(&[sample_record("valid-batch")]).unwrap();
        assert!(valid_file.exists());

        let loaded = outbox.peek_oldest().unwrap().unwrap();
        assert_eq!(loaded.records[0].title, "valid-batch");
        assert!(!corrupt.exists(), "corrupt file should be moved out of active dir");

        let quarantined = outbox
            .quarantine_dir()
            .join("0000000000000001-00000000.bin");
        assert!(quarantined.exists(), "corrupt file must be preserved in quarantine/");
        assert_eq!(fs::read(&quarantined).unwrap(), b"corrupted-not-valid-json");

        let stats = outbox.stats(&HashSet::new());
        assert_eq!(stats.quarantined_files, 1);
    }

    #[test]
    fn refuses_write_when_undeletable_old_files_prevent_freeing_space() {
        let dir = tempdir().unwrap();
        // Each batch is ~280 bytes; cap at 400 bytes so only 1 batch fits.
        let outbox = DiskOutbox::new(dir.path().to_path_buf(), 400, XorCipher(0x33));
        let first = outbox.save_batch(&[sample_record("locked-first")]).unwrap();
        outbox.block_removal(&first);

        let err = outbox
            .save_batch(&[sample_record("second-must-fail")])
            .unwrap_err();
        assert!(matches!(err, OutboxError::Full), "expected OutboxError::Full, got {err:?}");

        let stats = outbox.stats(&HashSet::new());
        assert_eq!(stats.files, 1);
        assert!(stats.bytes <= 400, "bytes {} exceeded cap 400", stats.bytes);

        outbox.unblock_removal(&first);
    }

    #[test]
    fn withdrawing_a_replaced_version_rewrites_a_mixed_batch_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let outbox = DiskOutbox::new(dir.path().join("outbox"), DEFAULT_OUTBOX_MAX_BYTES, default_cipher());
        let mut deleted = sample_record("removed");
        deleted.id = "01J00000000000000000000001".into();
        let mut retained = sample_record("kept");
        retained.id = "01J00000000000000000000002".into();
        let path = outbox.save_batch(&[deleted.clone(), retained.clone()]).unwrap();
        outbox.withdraw_versions(&HashSet::from([deleted.id.as_str()])).unwrap();
        let batch = outbox.peek_oldest().unwrap().unwrap();
        assert_eq!(batch.path, path);
        assert_eq!(batch.records.len(), 1);
        assert_eq!(batch.records[0].id, retained.id);
        assert_eq!(outbox.stats(&HashSet::new()).records, Some(1));
        outbox.withdraw_versions(&HashSet::from([retained.id.as_str()])).unwrap();
        assert!(outbox.peek_oldest().unwrap().is_none());
    }

    #[test]
    fn a_batch_moved_again_after_an_interruption_is_not_duplicated() {
        let dir = tempfile::tempdir().unwrap();
        let source = DiskOutbox::new(dir.path().join("remote"), DEFAULT_OUTBOX_MAX_BYTES, default_cipher());
        let target = DiskOutbox::new(dir.path().join("local"), DEFAULT_OUTBOX_MAX_BYTES, default_cipher());
        let moving = sample_record("moving");
        let staying = Record { source: "manual.correction".into(), ..sample_record("staying") };
        let whole = sample_record("whole");
        let mixed = source.save_batch(&[moving.clone(), staying.clone()]).unwrap();
        source.save_batch(std::slice::from_ref(&whole)).unwrap();
        let before = fs::read(&mixed).unwrap();
        let movable = |record: &Record| record.source != "manual.correction";
        let ids = |queue: &DiskOutbox<PlatformCipher>| queue.waiting_batches().unwrap().into_iter()
            .map(|batch| batch.records.into_iter().map(|record| record.id).collect::<Vec<_>>()).collect::<Vec<_>>();
        for batch in source.waiting_batches().unwrap() {
            target.adopt(&source, &batch, movable).unwrap();
        }
        // Cut off after writing the moved part and before the rest was rewritten.
        fs::write(&mixed, before).unwrap();
        for batch in source.waiting_batches().unwrap() {
            target.adopt(&source, &batch, movable).unwrap();
        }
        assert_eq!(ids(&target), [vec![moving.id], vec![whole.id]], "queue order kept, nothing twice");
        assert_eq!(ids(&source), [vec![staying.id]]);
        assert_eq!((target.stats(&HashSet::new()).records, source.stats(&HashSet::new()).records), (Some(2), Some(1)));
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_cipher_roundtrips_on_windows() {
        let cipher = DpapiCipher;
        let plain = b"tacit dpapi test payload";
        let encrypted = cipher.encrypt(plain).unwrap();
        assert_ne!(encrypted.as_slice(), plain.as_slice());
        let decrypted = cipher.decrypt(&encrypted).unwrap();
        assert_eq!(decrypted.as_slice(), plain.as_slice());
    }

    #[test]
    fn remote_batch_cannot_displace_an_unacknowledged_record() {
        let dir = tempfile::tempdir().unwrap();
        let disk = DiskOutbox::new(dir.path().to_owned(), 2048, XorCipher(0x33));
        let path = disk.save_routed(&[sample_record("first")], true).unwrap();
        let next = DiskOutbox::new(dir.path().to_owned(), disk.bytes(), XorCipher(0x33));
        assert!(matches!(next.save_routed(&[sample_record("second")], true), Err(OutboxError::Full)));
        assert_eq!(next.waiting_batches().unwrap().len(), 1);
        assert_eq!(next.waiting_batches().unwrap()[0].records[0].title, "first");
        next.remove(&path).unwrap();
        assert!(next.waiting_batches().unwrap().is_empty());
    }
}
