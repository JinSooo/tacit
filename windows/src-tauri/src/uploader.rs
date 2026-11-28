use crate::config::{current_port, read_device_id, read_token};
use crate::outbox::{default_cipher, DiskOutbox, PlatformCipher, DEFAULT_OUTBOX_MAX_BYTES};
use crate::record::Record;
use crate::redaction::redact_record;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::sync::{mpsc, Mutex};

pub const BATCH_RECORD_LIMIT: usize = 200;
pub const BATCH_BYTE_LIMIT: usize = 4 * 1024 * 1024; // 4 MiB
const MEMORY_FALLBACK_CAPACITY: usize = 5000;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Rejection {
    pub index: usize,
    pub errors: Vec<String>,
}

/// Complete Hub delivery receipt matching `collector/Sources/CollectorCore/DeliveryReceipt.swift`.
/// Records are only deleted when accepted + duplicates + rejected.len() == batch_count.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DeliveryReceipt {
    pub accepted: usize,
    pub duplicates: usize,
    pub rejected: Vec<Rejection>,
}

impl DeliveryReceipt {
    pub fn parse(data: &[u8], batch_count: usize) -> Option<Self> {
        let receipt: Self = serde_json::from_slice(data).ok()?;
        let total = receipt
            .accepted
            .checked_add(receipt.duplicates)?
            .checked_add(receipt.rejected.len())?;
        if total != batch_count {
            return None;
        }
        let mut seen = HashSet::with_capacity(receipt.rejected.len());
        for rej in &receipt.rejected {
            if rej.index >= batch_count || rej.errors.is_empty() || !seen.insert(rej.index) {
                return None;
            }
        }
        Some(receipt)
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum BatchError {
    #[error("empty input")]
    Empty,
    #[error("single record exceeds batch byte limit")]
    RecordTooLarge,
}

#[derive(Serialize)]
struct IngestBody<'a> {
    device: &'a str,
    records: &'a [Record],
}

#[derive(Debug)]
pub struct PreparedBatch {
    pub count: usize,
    pub body: Vec<u8>,
}

/// Build one ingest batch respecting both `max_count` (200) and `max_bytes` (4 MiB).
pub fn build_batch(
    device: &str,
    pending: &[Record],
    max_count: usize,
    max_bytes: usize,
) -> Result<PreparedBatch, BatchError> {
    if pending.is_empty() {
        return Err(BatchError::Empty);
    }
    let base_bytes = serde_json::to_vec(&IngestBody {
        device,
        records: &[],
    })
    .map_err(|_| BatchError::RecordTooLarge)?
    .len();

    let mut total_bytes = base_bytes;
    let mut take = 0usize;

    for record in pending.iter().take(max_count) {
        let rec_bytes = serde_json::to_vec(record)
            .map_err(|_| BatchError::RecordTooLarge)?
            .len();
        let sep = if take == 0 { 0 } else { 1 };
        if total_bytes + sep + rec_bytes > max_bytes {
            break;
        }
        total_bytes += sep + rec_bytes;
        take += 1;
    }

    if take == 0 {
        return Err(BatchError::RecordTooLarge);
    }

    let body = serde_json::to_vec(&IngestBody {
        device,
        records: &pending[..take],
    })
    .map_err(|_| BatchError::RecordTooLarge)?;

    Ok(PreparedBatch { count: take, body })
}

/// Split a slice of records into chunks that each fit within `max_count` and `max_bytes`.
/// Single oversized records are skipped and counted.
pub fn split_batches(
    device: &str,
    records: &[Record],
    max_count: usize,
    max_bytes: usize,
) -> (Vec<Vec<Record>>, usize) {
    let mut batches = Vec::new();
    let mut skipped = 0usize;
    let mut idx = 0usize;
    while idx < records.len() {
        match build_batch(device, &records[idx..], max_count, max_bytes) {
            Ok(prep) => {
                batches.push(records[idx..idx + prep.count].to_vec());
                idx += prep.count;
            }
            Err(BatchError::RecordTooLarge) => {
                skipped += 1;
                idx += 1;
            }
            Err(BatchError::Empty) => break,
        }
    }
    (batches, skipped)
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ScreenUploadStatus {
    pub last_run_at: Option<String>,
    pub accepted_total: u64,
    pub duplicates_total: u64,
    pub rejected_total: u64,
    pub pending_memory: usize,
    pub outbox_files: usize,
    pub outbox_bytes: u64,
    pub outbox_dropped: u64,
    pub last_error: Option<String>,
}

pub struct UploaderState {
    pub memory: VecDeque<Record>,
    pub status: ScreenUploadStatus,
}

pub struct Uploader {
    data_dir: PathBuf,
    client: reqwest::Client,
    outbox: DiskOutbox<PlatformCipher>,
    state: Arc<Mutex<UploaderState>>,
}

impl Uploader {
    pub fn new(data_dir: PathBuf) -> Self {
        let outbox = DiskOutbox::new(
            data_dir.join("outbox-windows"),
            DEFAULT_OUTBOX_MAX_BYTES,
            default_cipher(),
        );
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .no_proxy()
            .build()
            .expect("reqwest client build");
        Self {
            data_dir,
            client,
            outbox,
            state: Arc::new(Mutex::new(UploaderState {
                memory: VecDeque::new(),
                status: ScreenUploadStatus::default(),
            })),
        }
    }

    pub async fn status(&self) -> ScreenUploadStatus {
        let mut st = self.state.lock().await;
        let disk = self.outbox.stats();
        st.status.pending_memory = st.memory.len();
        st.status.outbox_files = disk.files;
        st.status.outbox_bytes = disk.bytes;
        st.status.outbox_dropped = disk.dropped_files;
        st.status.clone()
    }

    pub async fn enqueue(&self, records: Vec<Record>) {
        if records.is_empty() {
            return;
        }
        let mut st = self.state.lock().await;
        for rec in records {
            st.memory.push_back(redact_record(&rec));
        }
        while st.memory.len() > MEMORY_FALLBACK_CAPACITY {
            st.memory.pop_front();
        }
        st.status.pending_memory = st.memory.len();
    }

    /// Try to flush disk outbox and in-memory records to Hub.
    /// If Hub is unreachable or returns an invalid receipt, spills in-memory records to DPAPI outbox.
    pub async fn flush(&self) {
        let device = match read_device_id(&self.data_dir) {
            Some(d) => d,
            None => {
                self.spill_memory_to_outbox("win-pending").await;
                return;
            }
        };
        let Some(token) = read_token(&self.data_dir) else {
            self.spill_memory_to_outbox(&device).await;
            return;
        };
        let port = current_port(&self.data_dir);
        let url = format!("http://127.0.0.1:{port}/v1/ingest");

        // 1. Drain oldest disk outbox files first.
        loop {
            let oldest = match self.outbox.peek_oldest() {
                Ok(Some(item)) => item,
                Ok(None) => break,
                Err(_) => break,
            };
            let mut records = oldest.records;
            for r in &mut records {
                if r.device.is_empty() {
                    r.device = device.clone();
                }
            }
            match self.send_all_chunks(&url, &token, &device, &records).await {
                Ok((acc, dup, rej)) => {
                    let _ = self.outbox.remove(&oldest.path);
                    self.record_success(acc, dup, rej).await;
                }
                Err(err) => {
                    self.record_error(err).await;
                    self.spill_memory_to_outbox(&device).await;
                    return;
                }
            }
        }

        // 2. Drain in-memory queue.
        loop {
            let slice: Vec<Record> = {
                let st = self.state.lock().await;
                if st.memory.is_empty() {
                    break;
                }
                st.memory.iter().take(BATCH_RECORD_LIMIT).cloned().collect()
            };

            let prepared = match build_batch(&device, &slice, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT) {
                Ok(p) => p,
                Err(BatchError::RecordTooLarge) => {
                    let mut st = self.state.lock().await;
                    st.memory.pop_front();
                    st.status.rejected_total += 1;
                    continue;
                }
                Err(BatchError::Empty) => break,
            };

            match self.post_batch(&url, &token, &prepared).await {
                Ok(receipt) => {
                    {
                        let mut st = self.state.lock().await;
                        for _ in 0..prepared.count {
                            st.memory.pop_front();
                        }
                    }
                    self.record_success(
                        receipt.accepted as u64,
                        receipt.duplicates as u64,
                        receipt.rejected.len() as u64,
                    )
                    .await;
                }
                Err(err) => {
                    self.record_error(err).await;
                    self.spill_memory_to_outbox(&device).await;
                    return;
                }
            }
        }
    }

    /// Spill any remaining in-memory records to DPAPI-encrypted outbox on shutdown.
    pub async fn spill_all_on_shutdown(&self) {
        let device = read_device_id(&self.data_dir).unwrap_or_else(|| "win-pending".to_string());
        self.spill_memory_to_outbox(&device).await;
    }

    async fn spill_memory_to_outbox(&self, device: &str) {
        let records: Vec<Record> = {
            let st = self.state.lock().await;
            if st.memory.is_empty() {
                return;
            }
            st.memory.iter().cloned().collect()
        };
        let (chunks, skipped) =
            split_batches(device, &records, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT);
        let mut saved_count = 0usize;
        for chunk in chunks {
            if self.outbox.save_batch(&chunk).is_ok() {
                saved_count += chunk.len();
            } else {
                break;
            }
        }
        let mut st = self.state.lock().await;
        let remove_n = (saved_count + skipped).min(st.memory.len());
        for _ in 0..remove_n {
            st.memory.pop_front();
        }
        st.status.rejected_total += skipped as u64;
        let disk = self.outbox.stats();
        st.status.pending_memory = st.memory.len();
        st.status.outbox_files = disk.files;
        st.status.outbox_bytes = disk.bytes;
        st.status.outbox_dropped = disk.dropped_files;
    }

    async fn send_all_chunks(
        &self,
        url: &str,
        token: &str,
        device: &str,
        records: &[Record],
    ) -> Result<(u64, u64, u64), String> {
        let (chunks, skipped) =
            split_batches(device, records, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT);
        let mut acc = 0u64;
        let mut dup = 0u64;
        let mut rej = skipped as u64;
        for chunk in chunks {
            let prep = build_batch(device, &chunk, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT)
                .map_err(|e| e.to_string())?;
            let receipt = self.post_batch(url, token, &prep).await?;
            acc += receipt.accepted as u64;
            dup += receipt.duplicates as u64;
            rej += receipt.rejected.len() as u64;
        }
        Ok((acc, dup, rej))
    }

    async fn post_batch(
        &self,
        url: &str,
        token: &str,
        prepared: &PreparedBatch,
    ) -> Result<DeliveryReceipt, String> {
        let resp = self
            .client
            .post(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(prepared.body.clone())
            .send()
            .await
            .map_err(|e| format!("connect failed: {e}"))?;

        let status = resp.status();
        let body = resp
            .bytes()
            .await
            .map_err(|e| format!("read response failed: {e}"))?;
        if !status.is_success() {
            return Err(format!("HTTP {}", status.as_u16()));
        }
        DeliveryReceipt::parse(&body, prepared.count)
            .ok_or_else(|| "invalid delivery receipt".to_string())
    }

    async fn record_success(&self, accepted: u64, duplicates: u64, rejected: u64) {
        let mut st = self.state.lock().await;
        st.status.accepted_total += accepted;
        st.status.duplicates_total += duplicates;
        st.status.rejected_total += rejected;
        st.status.last_run_at = Some(crate::record::format_local_iso(
            chrono::Utc::now().timestamp_millis(),
        ));
        st.status.last_error = None;
        let disk = self.outbox.stats();
        st.status.pending_memory = st.memory.len();
        st.status.outbox_files = disk.files;
        st.status.outbox_bytes = disk.bytes;
        st.status.outbox_dropped = disk.dropped_files;
    }

    async fn record_error(&self, err: String) {
        let mut st = self.state.lock().await;
        st.status.last_error = Some(err);
    }
}

/// Spawn the background upload task that receives records from the capture thread
/// and flushes periodically every 15 seconds.
pub fn spawn_uploader_loop(
    uploader: Arc<Uploader>,
    mut rx: mpsc::UnboundedReceiver<Vec<Record>>,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                Some(records) = rx.recv() => {
                    uploader.enqueue(records).await;
                    uploader.flush().await;
                }
                _ = ticker.tick() => {
                    uploader.flush().await;
                }
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        // Drain remaining queued messages from capture flush.
                        while let Ok(records) = rx.try_recv() {
                            uploader.enqueue(records).await;
                        }
                        let _ = tokio::time::timeout(Duration::from_secs(2), uploader.flush()).await;
                        uploader.spill_all_on_shutdown().await;
                        break;
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::{Capture, RecordContext};
    use std::path::PathBuf;

    fn mk_record(idx: usize, body_len: usize) -> Record {
        Record::new(
            "win-batch001".to_string(),
            "windows.screen".to_string(),
            "span".to_string(),
            1_794_000_000_000 + (idx as i64) * 1000,
            Some(1_794_000_020_000 + (idx as i64) * 1000),
            Some(RecordContext {
                app: Some("notepad.exe".to_string()),
                window: Some(format!("doc-{idx}.txt")),
                url: None,
                repo: None,
                cwd: None,
                chat: None,
                place: None,
                extra: None,
            }),
            format!("Notepad · doc-{idx}.txt"),
            "a".repeat(body_len),
            Capture {
                method: "api".to_string(),
                confidence: None,
            },
        )
    }

    #[test]
    fn receipt_validation_matches_fixture_and_rejects_malformed() {
        let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../schema/fixtures/ingest-receipt.json");
        let raw = std::fs::read(&fixture_path).unwrap();
        let receipt = DeliveryReceipt::parse(&raw, 3).expect("valid fixture receipt");
        assert_eq!(receipt.accepted, 1);
        assert_eq!(receipt.duplicates, 1);
        assert_eq!(receipt.rejected.len(), 1);
        assert_eq!(receipt.rejected[0].index, 2);

        assert!(DeliveryReceipt::parse(
            br#"{"accepted":0,"duplicates":2,"rejected":[]}"#,
            2
        )
        .is_some());

        for bad in [
            b"{}".as_slice(),
            br#"{"accepted":1,"duplicates":0,"rejected":[]}"#,
            br#"{"accepted":true,"duplicates":1,"rejected":[]}"#,
            br#"{"accepted":0,"duplicates":0,"rejected":[{"index":1,"errors":["x"]},{"index":1,"errors":["x"]}]}"#,
            br#"{"accepted":1,"duplicates":0,"rejected":[{"index":2,"errors":["x"]}]}"#,
            br#"{"accepted":1,"duplicates":0,"rejected":[{"index":1,"errors":[]}]}"#,
        ] {
            assert!(
                DeliveryReceipt::parse(bad, 2).is_none(),
                "expected invalid receipt: {}",
                String::from_utf8_lossy(bad)
            );
        }
    }

    #[test]
    fn batch_splitting_respects_count_and_byte_limits() {
        let many: Vec<Record> = (0..250).map(|i| mk_record(i, 0)).collect();
        let (batches, skipped) =
            split_batches("win-batch001", &many, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT);
        assert_eq!(skipped, 0);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].len(), 200);
        assert_eq!(batches[1].len(), 50);

        // Byte limit splitting: 3 records each ~1200 bytes with a 2800-byte limit.
        let large: Vec<Record> = (0..3).map(|i| mk_record(i, 1000)).collect();
        let (byte_batches, skipped2) = split_batches("win-batch001", &large, 200, 2800);
        assert_eq!(skipped2, 0);
        assert_eq!(byte_batches.len(), 2);
        assert_eq!(byte_batches[0].len(), 2);
        assert_eq!(byte_batches[1].len(), 1);

        // Oversized single record returns RecordTooLarge.
        let huge = vec![mk_record(0, 5000)];
        assert_eq!(
            build_batch("win-batch001", &huge, 200, 1000).unwrap_err(),
            BatchError::RecordTooLarge
        );
    }

    #[tokio::test]
    async fn uploader_spills_on_failure_and_deletes_only_on_valid_receipt() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-up000001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "test-secret-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(dir.path().join("hub.json"), format!(r#"{{"port":{port}}}"#)).unwrap();

        // First request returns an incomplete/invalid receipt; second returns a valid receipt.
        let server = tokio::spawn(async move {
            for (idx, body) in [
                r#"{"accepted":0,"duplicates":0,"rejected":[]}"#,
                r#"{"accepted":1,"duplicates":0,"rejected":[]}"#,
            ]
            .into_iter()
            .enumerate()
            {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                let _ = idx;
            }
        });

        let uploader = Uploader::new(dir.path().to_path_buf());
        uploader.enqueue(vec![mk_record(0, 0)]).await;

        // First flush gets invalid receipt -> must spill to DPAPI outbox and NOT drop record.
        uploader.flush().await;
        let st1 = uploader.status().await;
        assert_eq!(st1.outbox_files, 1);
        assert_eq!(st1.accepted_total, 0);

        // Second flush gets valid receipt -> outbox file must be deleted and accepted_total == 1.
        uploader.flush().await;
        let st2 = uploader.status().await;
        assert_eq!(st2.outbox_files, 0);
        assert_eq!(st2.accepted_total, 1);

        server.await.unwrap();
    }
}
