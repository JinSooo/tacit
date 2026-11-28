use crate::config::atomic_write;
use crate::record::Record;
use crate::redaction::redact_record;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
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
    pub dropped_files: u64,
    pub corrupted_files: u64,
    pub quarantined_files: u64,
}

#[derive(Debug)]
pub struct OutboxBatchFile {
    pub id: String,
    pub path: PathBuf,
    pub records: Vec<Record>,
}

pub struct DiskOutbox<C: OutboxCipher> {
    dir: PathBuf,
    max_bytes: u64,
    cipher: C,
    seq: AtomicU64,
    dropped_files: AtomicU64,
    corrupted_files: AtomicU64,
    #[cfg(test)]
    blocked_removals: std::sync::Mutex<HashSet<PathBuf>>,
}

impl<C: OutboxCipher> DiskOutbox<C> {
    pub fn new(dir: PathBuf, max_bytes: u64, cipher: C) -> Self {
        Self {
            dir,
            max_bytes,
            cipher,
            seq: AtomicU64::new(0),
            dropped_files: AtomicU64::new(0),
            corrupted_files: AtomicU64::new(0),
            #[cfg(test)]
            blocked_removals: std::sync::Mutex::new(HashSet::new()),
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

    /// Evict oldest deletable files until `existing + needed_bytes <= max_bytes`.
    /// Returns `Err(OutboxError::Full)` if sufficient space cannot be freed.
    fn make_space_for(&self, needed_bytes: u64) -> Result<u64, OutboxError> {
        if needed_bytes > self.max_bytes {
            return Err(OutboxError::Full);
        }
        let files = self.list_bin_files()?;
        let mut total: u64 = files.iter().map(|(_, len)| *len).sum();
        let mut dropped = 0u64;
        for (path, len) in files {
            if total.saturating_add(needed_bytes) <= self.max_bytes {
                break;
            }
            if self.try_remove_file(&path).is_ok() {
                total = total.saturating_sub(len);
                dropped += 1;
            }
        }
        if dropped > 0 {
            self.dropped_files.fetch_add(dropped, Ordering::Relaxed);
        }
        if total.saturating_add(needed_bytes) > self.max_bytes {
            return Err(OutboxError::Full);
        }
        Ok(dropped)
    }

    /// Redact, encrypt, make space BEFORE writing, and persist a batch of records to
    /// `<dir>/<ts>-<seq>.bin`. Refuses to write with `OutboxError::Full` if space cannot be freed.
    pub fn save_batch(&self, records: &[Record]) -> Result<PathBuf, OutboxError> {
        if records.is_empty() {
            return Err(OutboxError::Crypto("cannot save empty batch".to_string()));
        }
        fs::create_dir_all(&self.dir)?;
        let clean: Vec<Record> = records.iter().map(redact_record).collect();
        let plain = serde_json::to_vec(&clean)?;
        let cipher = self.cipher.encrypt(&plain)?;

        self.make_space_for(cipher.len() as u64)?;

        let ts = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let file = self.dir.join(format!("{ts:016}-{seq:08}.bin"));
        atomic_write(&file, &cipher)?;
        Ok(file)
    }

    /// Return the oldest readable batch file without deleting it.
    pub fn peek_oldest(&self) -> Result<Option<OutboxBatchFile>, OutboxError> {
        self.peek_oldest_skipping(&HashSet::new())
    }

    /// Return the oldest readable batch file whose batch ID is not in `skip_ids`.
    /// Files that fail decryption or JSON parsing are moved to `<dir>/quarantine/` rather than deleted.
    pub fn peek_oldest_skipping(
        &self,
        skip_ids: &HashSet<String>,
    ) -> Result<Option<OutboxBatchFile>, OutboxError> {
        let files = self.list_bin_files()?;
        for (path, _) in files {
            let Some(id) = path
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string)
            else {
                continue;
            };
            if skip_ids.contains(&id) {
                continue;
            }
            let bytes = match fs::read(&path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            match self
                .cipher
                .decrypt(&bytes)
                .and_then(|plain| Ok(serde_json::from_slice::<Vec<Record>>(&plain)?))
            {
                Ok(records) if !records.is_empty() => {
                    return Ok(Some(OutboxBatchFile { id, path, records }));
                }
                _ => {
                    self.quarantine_file(&path);
                }
            }
        }
        Ok(None)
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
        let moved = if fs::rename(path, &dest).is_ok() {
            true
        } else if fs::copy(path, &dest).is_ok() {
            let _ = self.try_remove_file(path);
            true
        } else {
            false
        };
        if moved {
            self.corrupted_files.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Delete an acknowledged outbox file.
    pub fn remove(&self, path: &Path) -> Result<(), OutboxError> {
        if path.exists() {
            self.try_remove_file(path)?;
        }
        Ok(())
    }

    /// Enforce total disk size cap by deleting the oldest deletable files first.
    pub fn enforce_cap(&self) -> Result<u64, OutboxError> {
        let files = self.list_bin_files()?;
        let mut total: u64 = files.iter().map(|(_, len)| *len).sum();
        let mut dropped = 0u64;
        for (path, len) in files {
            if total <= self.max_bytes {
                break;
            }
            if self.try_remove_file(&path).is_ok() {
                total = total.saturating_sub(len);
                dropped += 1;
            }
        }
        if dropped > 0 {
            self.dropped_files.fetch_add(dropped, Ordering::Relaxed);
        }
        Ok(dropped)
    }

    pub fn stats(&self) -> OutboxStats {
        let files = self.list_bin_files().unwrap_or_default();
        let bytes = files.iter().map(|(_, len)| *len).sum();
        let quarantined = self.count_quarantine_files();
        let corrupted = self.corrupted_files.load(Ordering::Relaxed).max(quarantined);
        OutboxStats {
            bytes,
            files: files.len(),
            dropped_files: self.dropped_files.load(Ordering::Relaxed),
            corrupted_files: corrupted,
            quarantined_files: quarantined,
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
        if !self.dir.exists() {
            return Ok(Vec::new());
        }
        let mut entries: Vec<(String, PathBuf, u64)> = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !name.ends_with(".bin") || name.starts_with('.') {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    entries.push((name.to_string(), path, meta.len()));
                }
            }
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(entries
            .into_iter()
            .map(|(_, path, len)| (path, len))
            .collect())
    }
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

        let stats = outbox.stats();
        assert!(stats.bytes <= 650, "bytes {} exceeded cap", stats.bytes);
        assert!(stats.dropped_files >= 2, "expected oldest files dropped");

        let oldest = outbox.peek_oldest().unwrap().unwrap();
        assert_ne!(oldest.records[0].title, "first");
        assert_ne!(oldest.records[0].title, "second");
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

        let stats = outbox.stats();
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

        let stats = outbox.stats();
        assert_eq!(stats.files, 1);
        assert!(stats.bytes <= 400, "bytes {} exceeded cap 400", stats.bytes);

        outbox.unblock_removal(&first);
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
}
