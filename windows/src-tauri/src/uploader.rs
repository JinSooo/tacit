use crate::config::{read_device_id, read_token};
use crate::hub_supervisor::wait_for_shutdown;
use crate::locale::Lang;
use crate::operation_trace::{
    Attrs, Context, ErrorCode, Journal, Outcome, RequestError, Scope, Status, Trace, CONTEXT_BYTES,
};
use crate::outbox::{
    default_cipher, DiskOutbox, OutboxError, PlatformCipher, DEFAULT_OUTBOX_MAX_BYTES,
};
use crate::record::Record;
use crate::redaction::redact_record;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::sync::{mpsc, watch, Mutex};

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

#[derive(Debug)]
enum UploadError {
    Cancelled,
    Failed(String, RequestError),
}

impl UploadError {
    fn failed(message: impl Into<String>, error_code: ErrorCode) -> Self {
        Self::Failed(
            message.into(),
            RequestError {
                error_code,
                status: None,
            },
        )
    }
}

fn observe_spill_error(trace: Option<&Trace>, error_code: ErrorCode) {
    if let Some(trace) = trace {
        trace.error(
            RequestError {
                error_code,
                status: None,
            }
            .attrs(),
        );
    }
}

fn observe_upload(trace: Option<&Trace>, result: &Result<DeliveryReceipt, UploadError>) {
    let Some(trace) = trace else { return };
    match result {
        Ok(receipt) => trace.finish(
            Outcome::Succeeded,
            Attrs {
                status: Some(Status::Acknowledged),
                accepted: Some(receipt.accepted as u64),
                duplicates: Some(receipt.duplicates as u64),
                rejected: Some(receipt.rejected.len() as u64),
                ..Attrs::default()
            },
        ),
        Err(UploadError::Failed(_, error)) => {
            let mut attrs = error.attrs();
            // The business queue keeps an unconfirmed batch even after an unexpected reply.
            attrs.retryable = Some(true);
            trace.error(attrs);
        }
        Err(UploadError::Cancelled) => trace.state(Attrs {
            status: Some(Status::Interrupted),
            retryable: Some(true),
            ..Attrs::default()
        }),
    }
}

#[derive(Serialize)]
struct IngestBody<'a> {
    device: &'a str,
    records: &'a [Record],
}

#[derive(Debug)]
pub struct PreparedBatch {
    first_id: String,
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

    Ok(PreparedBatch {
        first_id: pending[0].id.clone(),
        count: take,
        body,
    })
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
    pub outbox_quarantined: u64,
    pub last_error: Option<String>,
}

pub struct UploaderState {
    pub memory: VecDeque<Record>,
    pub status: ScreenUploadStatus,
    pub acked_pending_delete: HashMap<String, PathBuf>,
}

/// Reported when the encrypted outbox is full and records can only wait in memory.
pub fn queue_full_message(lang: Lang) -> String {
    lang.pick(
        "待发送记录已满，等待后台恢复连接后再继续保存。",
        "Pending upload queue is full. Waiting for the background service to reconnect.",
    )
    .to_string()
}

/// Progress of the requests made with [`Uploader::flush_receipt`], in the order they were queued.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct FlushReceipts {
    /// How many of those requests the upload loop has finished handling.
    handled: u64,
    /// Whether the most recent one left nothing waiting (in memory or in the outbox).
    delivered: bool,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FlushError {
    #[error("the upload loop is not running")]
    Unavailable,
    #[error("records are still waiting to be delivered")]
    NotDelivered,
    #[error("the upload loop did not answer in time")]
    TimedOut,
}

pub struct Uploader {
    data_dir: PathBuf,
    /// System language; the preference file wins when it names one.
    lang: Lang,
    client: reqwest::Client,
    outbox: DiskOutbox<PlatformCipher>,
    pub(crate) journal: Arc<Journal>,
    ready_port: watch::Receiver<Option<u16>>,
    remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
    state: Arc<Mutex<UploaderState>>,
    /// Number of requests queued so far; held while one is sent so numbering follows the queue.
    receipts_queued: std::sync::Mutex<u64>,
    receipts: watch::Sender<FlushReceipts>,
}

impl Uploader {
    pub fn new(
        data_dir: PathBuf,
        lang: Lang,
        ready_port: watch::Receiver<Option<u16>>,
    ) -> Self {
        Self::with_outbox_max_bytes(data_dir, lang, ready_port, DEFAULT_OUTBOX_MAX_BYTES)
    }

    pub fn with_remote(mut self, remote: Arc<crate::device::switch::RemoteCoordinator>) -> Self {
        self.remote = Some(remote);
        self
    }

    pub fn with_outbox_max_bytes(
        data_dir: PathBuf,
        lang: Lang,
        ready_port: watch::Receiver<Option<u16>>,
        max_bytes: u64,
    ) -> Self {
        let outbox = DiskOutbox::new(
            data_dir.join("outbox-windows"),
            max_bytes,
            default_cipher(),
        );
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .no_proxy()
            .build()
            .expect("reqwest client build");
        Self {
            journal: Journal::new(data_dir.clone()),
            data_dir,
            lang,
            client,
            outbox,
            ready_port,
            remote: None,
            receipts_queued: std::sync::Mutex::new(0),
            receipts: watch::channel(FlushReceipts::default()).0,
            state: Arc::new(Mutex::new(UploaderState {
                memory: VecDeque::new(),
                status: ScreenUploadStatus::default(),
                acked_pending_delete: HashMap::new(),
            })),
        }
    }

    fn lang(&self) -> Lang {
        crate::locale::resolve(&self.data_dir, self.lang)
    }

    /// Ask the upload loop to send everything it holds, and wait until it has done so.
    ///
    /// The request goes through the same queue as captured records (as an empty batch), so it is
    /// handled after every record captured before it, and by the loop itself, never in parallel
    /// with its timer. Returns `Ok` only when nothing is left waiting afterwards.
    pub async fn flush_receipt(
        &self,
        queue: &mpsc::UnboundedSender<Vec<Record>>,
        timeout: Duration,
    ) -> Result<(), FlushError> {
        let mut progress = self.receipts.subscribe();
        let ticket = {
            let mut queued = self.receipts_queued.lock().map_err(|_| FlushError::Unavailable)?;
            queue.send(Vec::new()).map_err(|_| FlushError::Unavailable)?;
            *queued += 1;
            *queued
        };
        let reached = tokio::time::timeout(timeout, progress.wait_for(|p| p.handled >= ticket))
            .await
            .map_err(|_| FlushError::TimedOut)?
            .map_err(|_| FlushError::Unavailable)?;
        if reached.delivered {
            Ok(())
        } else {
            Err(FlushError::NotDelivered)
        }
    }

    /// Called by the upload loop after it flushed for an empty batch (a request from `flush_receipt`).
    async fn finish_receipt(&self) {
        let status = self.status().await;
        let delivered = status.pending_memory == 0 && status.outbox_files == 0;
        self.receipts.send_modify(|p| {
            p.handled += 1;
            p.delivered = delivered;
        });
    }

    pub fn ready_port_rx(&self) -> watch::Receiver<Option<u16>> {
        self.ready_port.clone()
    }

    pub async fn status(&self) -> ScreenUploadStatus {
        let mut st = self.state.lock().await;
        self.refresh_disk_stats(&mut st);
        st.status.clone()
    }

    fn refresh_disk_stats(&self, st: &mut UploaderState) {
        let disk = self.outbox.stats();
        st.status.pending_memory = st.memory.len();
        st.status.outbox_files = disk.files;
        st.status.outbox_bytes = disk.bytes;
        st.status.outbox_dropped = disk.dropped_files;
        st.status.outbox_quarantined = disk.quarantined_files;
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

    /// Retry deleting any outbox batch files that were already acknowledged by Hub
    /// but failed to delete on an earlier attempt.
    pub async fn retry_delete_acked(&self) {
        let pending: Vec<(String, PathBuf)> = {
            let st = self.state.lock().await;
            st.acked_pending_delete
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };
        if pending.is_empty() {
            return;
        }
        let mut deleted = Vec::new();
        for (id, path) in pending {
            if self.outbox.remove(&path).is_ok() {
                deleted.push(id);
            }
        }
        if !deleted.is_empty() {
            let mut st = self.state.lock().await;
            for id in deleted {
                st.acked_pending_delete.remove(&id);
            }
            self.refresh_disk_stats(&mut st);
        }
    }

    /// Try to flush disk outbox and in-memory records to Hub (non-cancellable convenience wrapper).
    pub async fn flush(&self) {
        let (_tx, mut rx) = watch::channel(false);
        self.flush_cancellable(&mut rx).await;
    }

    /// Try to flush disk outbox and in-memory records to Hub, aborting immediately on shutdown.
    /// Never sends records or tokens unless the managed Hub has been verified ready on a port.
    pub async fn flush_cancellable(&self, shutdown: &mut watch::Receiver<bool>) {
        self.retry_delete_acked().await;

        if *shutdown.borrow() {
            return;
        }

        if let Some(ref remote) = self.remote {
            if remote.is_remote().await {
                self.flush_remote_cancellable(remote, shutdown).await;
                return;
            }
        }

        let Some(port) = *self.ready_port.borrow() else {
            let device =
                read_device_id(&self.data_dir).unwrap_or_else(|| "win-pending".to_string());
            self.spill_memory_to_outbox(&device).await;
            return;
        };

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
        let url = format!("http://127.0.0.1:{port}/v1/ingest");

        // 1. Drain oldest disk outbox files first, skipping any acknowledged files awaiting delete retry.
        loop {
            if *shutdown.borrow() {
                return;
            }
            let skip_ids: HashSet<String> = {
                let st = self.state.lock().await;
                st.acked_pending_delete.keys().cloned().collect()
            };
            let oldest = match self.outbox.peek_oldest_skipping(&skip_ids) {
                Ok(Some(item)) => item,
                Ok(None) => {
                    let mut st = self.state.lock().await;
                    self.refresh_disk_stats(&mut st);
                    break;
                }
                Err(_) => break,
            };
            let mut records = oldest.records;
            for r in &mut records {
                if r.device.is_empty() {
                    r.device = device.clone();
                }
            }
            match self
                .send_all_chunks_cancellable(&url, &token, &device, &records, shutdown)
                .await
            {
                Ok((acc, dup, rej)) => {
                    if self.outbox.remove(&oldest.path).is_err() {
                        let mut st = self.state.lock().await;
                        st.acked_pending_delete
                            .insert(oldest.id.clone(), oldest.path.clone());
                    }
                    self.record_success(acc, dup, rej).await;
                }
                Err(UploadError::Cancelled) => return,
                Err(UploadError::Failed(err, _)) => {
                    self.record_error(err).await;
                    self.spill_memory_to_outbox(&device).await;
                    return;
                }
            }
        }

        // 2. Drain in-memory queue.
        loop {
            if *shutdown.borrow() {
                return;
            }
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

            match self
                .post_batch_cancellable(&url, &token, &device, &prepared, shutdown)
                .await
            {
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
                Err(UploadError::Cancelled) => return,
                Err(UploadError::Failed(err, _)) => {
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

    /// Flush outbox and in-memory records to a paired remote Hub via encrypted DeviceSession.
    /// Rewrites `record.device` only on the wire copy and respects direct (4 MiB) / relay (640 KiB) caps.
    async fn flush_remote_cancellable(
        &self,
        remote: &crate::device::switch::RemoteCoordinator,
        shutdown: &mut watch::Receiver<bool>,
    ) {
        let Some(session) = remote.session().await else {
            self.spill_memory_to_outbox("win-pending").await;
            return;
        };
        if session.is_frozen().await {
            self.spill_memory_to_outbox("win-pending").await;
            return;
        }
        let device = session.device_id().await;
        let scope = Scope::remote(&self.data_dir, &session).await;
        let max_bytes = session.max_batch_bytes().await.saturating_sub(32 * 1024);

        // 1. Drain oldest disk outbox files first.
        loop {
            if *shutdown.borrow() {
                return;
            }
            let skip_ids: HashSet<String> = {
                let st = self.state.lock().await;
                st.acked_pending_delete.keys().cloned().collect()
            };
            let oldest = match self.outbox.peek_oldest_skipping(&skip_ids) {
                Ok(Some(item)) => item,
                Ok(None) => {
                    let mut st = self.state.lock().await;
                    self.refresh_disk_stats(&mut st);
                    break;
                }
                Err(_) => break,
            };
            let mut records = oldest.records;
            for r in &mut records {
                r.device = device.clone();
            }
            match self
                .send_remote_chunks(
                    &session,
                    &device,
                    &records,
                    max_bytes,
                    shutdown,
                    scope.as_ref(),
                )
                .await
            {
                Ok((acc, dup, rej)) => {
                    if self.outbox.remove(&oldest.path).is_err() {
                        let mut st = self.state.lock().await;
                        st.acked_pending_delete
                            .insert(oldest.id.clone(), oldest.path.clone());
                    }
                    self.record_success(acc, dup, rej).await;
                }
                Err(UploadError::Cancelled) => return,
                Err(UploadError::Failed(err, _)) => {
                    self.record_error(err).await;
                    self.spill_memory_to_outbox(&device).await;
                    return;
                }
            }
        }

        // 2. Drain in-memory queue.
        loop {
            if *shutdown.borrow() {
                return;
            }
            let mut slice: Vec<Record> = {
                let st = self.state.lock().await;
                if st.memory.is_empty() {
                    break;
                }
                st.memory.iter().take(BATCH_RECORD_LIMIT).cloned().collect()
            };
            for r in &mut slice {
                r.device = device.clone();
            }
            let prepared = match build_batch(&device, &slice, BATCH_RECORD_LIMIT, max_bytes) {
                Ok(p) => p,
                Err(BatchError::RecordTooLarge) => {
                    // Single record exceeds relay limit: keep in outbox for direct connection.
                    self.spill_memory_to_outbox(&device).await;
                    return;
                }
                Err(BatchError::Empty) => break,
            };
            let count = prepared.count;
            match self
                .send_remote_batch(&session, &slice[..count], shutdown, scope.clone())
                .await
            {
                Ok(receipt) => {
                    {
                        let mut st = self.state.lock().await;
                        for _ in 0..count {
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
                Err(UploadError::Cancelled) => return,
                Err(UploadError::Failed(err, _)) => {
                    self.record_error(err).await;
                    self.spill_memory_to_outbox(&device).await;
                    return;
                }
            }
        }
    }

    async fn send_remote_chunks(
        &self,
        session: &crate::device::session::DeviceSession,
        device: &str,
        records: &[Record],
        max_bytes: usize,
        shutdown: &mut watch::Receiver<bool>,
        scope: Option<&Scope>,
    ) -> Result<(u64, u64, u64), UploadError> {
        let (chunks, skipped) = split_batches(device, records, BATCH_RECORD_LIMIT, max_bytes);
        if chunks.is_empty() && skipped > 0 {
            return Err(UploadError::failed(
                "record_too_large_for_channel",
                ErrorCode::InvalidInput,
            ));
        }
        let mut acc = 0u64;
        let mut dup = 0u64;
        let mut rej = skipped as u64;
        for chunk in chunks {
            let receipt = self
                .send_remote_batch(session, &chunk, shutdown, scope.cloned())
                .await?;
            acc += receipt.accepted as u64;
            dup += receipt.duplicates as u64;
            rej += receipt.rejected.len() as u64;
        }
        Ok((acc, dup, rej))
    }

    async fn send_remote_batch(
        &self,
        session: &crate::device::session::DeviceSession,
        records: &[Record],
        shutdown: &mut watch::Receiver<bool>,
        scope: Option<Scope>,
    ) -> Result<DeliveryReceipt, UploadError> {
        let mut body = serde_json::json!({ "records": records });
        let trace = self.journal.upload(scope, &records[0].id, records.len());
        Context::attach(
            trace
                .as_ref()
                .and_then(|trace| trace.sending(Some(records.len()))),
            &mut body,
        );
        let request = async {
            let reply = session
                .send("ingest", body, Duration::from_secs(30))
                .await
                .map_err(|error| {
                    UploadError::Failed(error.to_string(), RequestError::remote(error))
                })?;
            if reply.status != 200 {
                return Err(UploadError::Failed(
                    format!("remote_ingest_{}", reply.status),
                    RequestError::http(reply.status),
                ));
            }
            serde_json::to_vec(&reply.body)
                .ok()
                .and_then(|bytes| DeliveryReceipt::parse(&bytes, records.len()))
                .ok_or_else(|| UploadError::failed("invalid_receipt", ErrorCode::Unknown))
        };
        let result = tokio::select! {
            res = request => res,
            _ = wait_for_shutdown(shutdown) => Err(UploadError::Cancelled),
        };
        observe_upload(trace.as_ref(), &result);
        result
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
        let mut spill_error: Option<String> = None;
        let scope = Scope::current(&self.data_dir);
        for chunk in chunks {
            let trace = self
                .journal
                .upload(scope.clone(), &chunk[0].id, chunk.len());
            match self.outbox.save_batch(&chunk) {
                Ok(_) => {
                    saved_count += chunk.len();
                    if let Some(trace) = &trace {
                        trace.state(Attrs {
                            status: Some(Status::Requeued),
                            ..Attrs::default()
                        });
                    }
                }
                Err(OutboxError::Full) => {
                    observe_spill_error(trace.as_ref(), ErrorCode::StorageBusy);
                    spill_error = Some(queue_full_message(self.lang()));
                    break;
                }
                Err(err) => {
                    observe_spill_error(trace.as_ref(), ErrorCode::Storage);
                    spill_error = Some(format!("outbox save failed: {err}"));
                    break;
                }
            }
        }
        let mut st = self.state.lock().await;
        let remove_n = (saved_count + skipped).min(st.memory.len());
        for _ in 0..remove_n {
            st.memory.pop_front();
        }
        st.status.rejected_total += skipped as u64;
        if let Some(err) = spill_error {
            st.status.last_error = Some(err);
        }
        self.refresh_disk_stats(&mut st);
    }

    async fn send_all_chunks_cancellable(
        &self,
        url: &str,
        token: &str,
        device: &str,
        records: &[Record],
        shutdown: &mut watch::Receiver<bool>,
    ) -> Result<(u64, u64, u64), UploadError> {
        let (chunks, skipped) =
            split_batches(device, records, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT);
        let mut acc = 0u64;
        let mut dup = 0u64;
        let mut rej = skipped as u64;
        for chunk in chunks {
            let prep = build_batch(device, &chunk, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT)
                .map_err(|error| UploadError::failed(error.to_string(), ErrorCode::InvalidInput))?;
            let receipt = self
                .post_batch_cancellable(url, token, device, &prep, shutdown)
                .await?;
            acc += receipt.accepted as u64;
            dup += receipt.duplicates as u64;
            rej += receipt.rejected.len() as u64;
        }
        Ok((acc, dup, rej))
    }

    async fn post_batch_cancellable(
        &self,
        url: &str,
        token: &str,
        device: &str,
        prepared: &PreparedBatch,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Result<DeliveryReceipt, UploadError> {
        if *shutdown.borrow() {
            return Err(UploadError::Cancelled);
        }

        let scope = Scope::local(&self.data_dir, device);
        let trace = self
            .journal
            .upload(scope, &prepared.first_id, prepared.count);
        let context = trace
            .as_ref()
            .and_then(|trace| trace.sending(Some(prepared.count)));
        let mut request_body = prepared.body.clone();
        if request_body.len() <= BATCH_BYTE_LIMIT - CONTEXT_BYTES {
            if let Some(context) = context.and_then(|context| serde_json::to_vec(&context).ok()) {
                request_body.pop();
                request_body.extend_from_slice(b",\"operation_context\":");
                request_body.extend_from_slice(&context);
                request_body.push(b'}');
            }
        }
        let request_fut = async {
            let resp = self
                .client
                .post(url)
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "application/json")
                .body(request_body)
                .send()
                .await
                .map_err(|e| {
                    UploadError::Failed(format!("connect failed: {e}"), RequestError::network(&e))
                })?;

            let status = resp.status();
            let body = resp
                .bytes()
                .await
                .map_err(|e| UploadError::Failed(format!("read response failed: {e}"), RequestError::network(&e)))?;
            if !status.is_success() {
                return Err(UploadError::Failed(
                    format!("HTTP {}", status.as_u16()),
                    RequestError::http(status.as_u16()),
                ));
            }
            DeliveryReceipt::parse(&body, prepared.count)
                .ok_or_else(|| UploadError::failed("invalid delivery receipt", ErrorCode::Unknown))
        };

        let result = tokio::select! {
            biased;
            _ = wait_for_shutdown(shutdown) => Err(UploadError::Cancelled),
            res = request_fut => res,
        };
        observe_upload(trace.as_ref(), &result);
        result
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
        self.refresh_disk_stats(&mut st);
    }

    async fn record_error(&self, err: String) {
        let mut st = self.state.lock().await;
        st.status.last_error = Some(err);
        self.refresh_disk_stats(&mut st);
    }
}

/// Spawn the background upload task that receives records from the capture thread,
/// flushes periodically every 15 seconds (and immediately when Hub becomes ready),
/// and cancels any in-flight HTTP request to spill unconfirmed records to outbox on shutdown.
pub fn spawn_uploader_loop(
    uploader: Arc<Uploader>,
    mut rx: mpsc::UnboundedReceiver<Vec<Record>>,
    mut shutdown: watch::Receiver<bool>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut ready_port = uploader.ready_port_rx();
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            if *shutdown.borrow() {
                break;
            }
            tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown) => {
                    break;
                }
                Some(records) = rx.recv() => {
                    // An empty batch is a request to send everything now (see `flush_receipt`).
                    let requested = records.is_empty();
                    uploader.enqueue(records).await;
                    uploader.flush_cancellable(&mut shutdown).await;
                    if requested {
                        uploader.finish_receipt().await;
                    }
                }
                _ = ticker.tick() => {
                    uploader.flush_cancellable(&mut shutdown).await;
                }
                changed = ready_port.changed() => {
                    if changed.is_ok() && ready_port.borrow().is_some() {
                        uploader.flush_cancellable(&mut shutdown).await;
                    }
                }
            }
            if *shutdown.borrow() {
                break;
            }
        }

        // Drain any remaining queued messages (e.g. from capture shutdown flush) and persist
        // all unconfirmed records to the encrypted disk outbox before exiting.
        while let Ok(records) = rx.try_recv() {
            uploader.enqueue(records).await;
        }
        uploader.spill_all_on_shutdown().await;
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::{Capture, RecordContext};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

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
        use crate::operation_trace::test_support::{assert_local, events, local_files, serve};
        use serde_json::json;

        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let mut previous_key = None;
        let (port, server) = serve(2, move |headers, body| {
            assert_local(headers, "POST /v1/ingest ");
            assert_eq!(body["device"], "win-fixture2");
            let context = &body["operation_context"];
            assert_eq!(context["operation"], "sync.upload");
            let key = context["trace_key"].as_str().unwrap();
            assert_eq!(key.len(), 32);
            if let Some(first_key) = &previous_key {
                assert_eq!(key, first_key);
                assert_eq!(context["seq"], 6);
                (200, json!({"accepted":1,"duplicates":0,"rejected":[]}))
            } else {
                assert_eq!(context["seq"], 3);
                previous_key = Some(key.to_owned());
                (200, json!({"accepted":0,"duplicates":0,"rejected":[]}))
            }
        })
        .await;
        let (_ptx, prx) = watch::channel(Some(port));

        let uploader = Uploader::new(dir.path().to_path_buf(), Lang::En, prx.clone());
        let record = mk_record(0, 0);
        let record_id = record.id.clone();
        uploader.enqueue(vec![record]).await;
        uploader.flush().await;
        let st = uploader.status().await;
        assert_eq!(st.outbox_files, 1);
        assert_eq!(st.accepted_total, 0);
        drop(uploader);

        let restarted = Uploader::new(dir.path().to_path_buf(), Lang::En, prx);
        restarted.flush().await;
        let st = restarted.status().await;
        assert_eq!(st.outbox_files, 0);
        assert_eq!(st.accepted_total, 1);
        let events = events(&restarted.journal, dir.path());
        assert_eq!(events[3]["phase"], "error");
        assert_eq!(events[4]["attrs"]["status"], "requeued");
        assert_eq!(events[6]["phase"], "result");
        assert_eq!(events[6]["outcome"], "succeeded");
        assert_eq!(events[6]["attrs"]["accepted"], 1);
        assert!(!events.to_string().contains(&record_id));
        assert!(!events.to_string().contains("doc-0.txt"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn unavailable_diagnostic_storage_does_not_block_business_delivery() {
        use crate::operation_trace::test_support::{assert_local, local_files, serve};
        use serde_json::json;

        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        std::fs::create_dir(dir.path().join("windows-operation-traces.dpapi")).unwrap();
        let (port, server) = serve(1, |headers, body| {
            assert_local(headers, "POST /v1/ingest ");
            assert!(body.get("operation_context").is_none());
            assert_eq!(body["records"].as_array().unwrap().len(), 1);
            (200, json!({"accepted":1,"duplicates":0,"rejected":[]}))
        })
        .await;
        let (_ptx, prx) = watch::channel(Some(port));
        let uploader = Uploader::new(dir.path().into(), Lang::En, prx);
        uploader.enqueue(vec![mk_record(0, 0)]).await;
        uploader.flush().await;
        assert_eq!(uploader.status().await.accepted_total, 1);
        assert_eq!(uploader.status().await.pending_memory, 0);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn uploader_does_not_send_when_hub_not_ready() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-unready1"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "secret-never-send\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(dir.path().join("hub.json"), format!(r#"{{"port":{port}}}"#)).unwrap();

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);
        let server = tokio::spawn(async move {
            if let Ok(Ok((_sock, _))) =
                tokio::time::timeout(Duration::from_millis(300), listener.accept()).await
            {
                hits_srv.fetch_add(1, Ordering::SeqCst);
            }
        });

        let (_ptx, prx) = watch::channel(None);
        let uploader = Uploader::new(dir.path().to_path_buf(), Lang::Zh, prx);
        uploader.enqueue(vec![mk_record(0, 0)]).await;
        uploader.flush().await;

        server.await.unwrap();
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "uploader must not contact port before Hub is verified ready"
        );
        assert_eq!(uploader.status().await.outbox_files, 1);
    }

    #[tokio::test]
    async fn slow_upload_cancels_on_shutdown_and_spills_unconfirmed_records() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-slow0001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "slow-test-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel::<()>();

        // Mock server accepts the POST and intentionally hangs for 30s without responding.
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let _ = accepted_tx.send(());
            tokio::time::sleep(Duration::from_secs(30)).await;
        });

        let (_ptx, prx) = watch::channel(Some(port));
        let uploader = Arc::new(Uploader::new(dir.path().to_path_buf(), Lang::Zh, prx));
        let (rec_tx, rec_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_handle =
            spawn_uploader_loop(Arc::clone(&uploader), rec_rx, shutdown_rx);

        rec_tx.send(vec![mk_record(1, 0)]).unwrap();
        // Wait until the slow HTTP request is actually in flight on the server.
        tokio::time::timeout(Duration::from_secs(3), accepted_rx)
            .await
            .unwrap()
            .unwrap();

        // Enqueue one more record (simulating capture flush right before shutdown).
        rec_tx.send(vec![mk_record(2, 0)]).unwrap();
        let start = Instant::now();
        let _ = shutdown_tx.send(true);

        tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("uploader loop must cancel in-flight request quickly on shutdown")
            .unwrap();

        assert!(
            start.elapsed() < Duration::from_secs(2),
            "shutdown stalled on slow upload: {:?}",
            start.elapsed()
        );
        let st = uploader.status().await;
        assert_eq!(st.pending_memory, 0, "all unconfirmed records must be spilled");
        assert!(st.outbox_files >= 1, "unconfirmed records must be saved to outbox");
        let saved = uploader.outbox.peek_oldest().unwrap().unwrap();
        assert_eq!(saved.records.len(), 2, "both unconfirmed records must be preserved");
        server.abort();
    }

    #[tokio::test]
    async fn acked_batch_delete_failure_skips_batch_sends_next_and_retries_delete() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-ack00001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "ack-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (_ptx, prx) = watch::channel(Some(port));
        let uploader = Uploader::new(dir.path().to_path_buf(), Lang::Zh, prx);

        let batch1_path = uploader.outbox.save_batch(&[mk_record(1, 0)]).unwrap();
        let batch2_path = uploader.outbox.save_batch(&[mk_record(2, 0)]).unwrap();
        assert!(batch2_path.exists());
        // Simulate OS lock preventing deletion of batch 1.
        uploader.outbox.block_removal(&batch1_path);

        let received_titles = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let titles_srv = Arc::clone(&received_titles);
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 16384];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                if let Some(body) = req.split("\r\n\r\n").nth(1) {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
                        if let Some(t) = val["records"][0]["title"].as_str() {
                            titles_srv.lock().unwrap().push(t.to_string());
                        }
                    }
                }
                let resp_body = r#"{"accepted":1,"duplicates":0,"rejected":[]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        // First flush sends batch 1 (fails delete -> remembered) AND proceeds to send batch 2!
        uploader.flush().await;
        server.await.unwrap();

        let titles = received_titles.lock().unwrap().clone();
        assert_eq!(titles, vec!["Notepad · doc-1.txt", "Notepad · doc-2.txt"]);
        assert!(batch1_path.exists(), "batch 1 still locked on disk");
        assert!(!batch2_path.exists(), "batch 2 must have been deleted");

        // Second flush while batch 1 is still locked must NOT resend batch 1.
        uploader.flush().await;
        assert_eq!(uploader.status().await.accepted_total, 2);

        // Once unlocked, periodic delete retry removes batch 1.
        uploader.outbox.unblock_removal(&batch1_path);
        uploader.flush().await;
        assert!(!batch1_path.exists(), "batch 1 must be deleted once unlocked");
        assert_eq!(uploader.status().await.outbox_files, 0);
    }

    #[tokio::test]
    async fn full_outbox_with_undeletable_file_reports_status_error() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-full0001"}"#,
        )
        .unwrap();
        let (_ptx, prx) = watch::channel(None);
        // Save first batch to measure platform-encrypted size (DPAPI on Windows adds overhead),
        // then create an Uploader capped just above 1 batch so a 2nd batch cannot fit.
        let seed = Uploader::new(dir.path().to_path_buf(), Lang::Zh, prx.clone());
        let first = seed.outbox.save_batch(&[mk_record(1, 0)]).unwrap();
        let first_len = std::fs::metadata(&first).unwrap().len();
        let cap = first_len + 16;

        let uploader =
            Uploader::with_outbox_max_bytes(dir.path().to_path_buf(), Lang::Zh, prx, cap);
        uploader.outbox.block_removal(&first);

        uploader.enqueue(vec![mk_record(2, 0)]).await;
        uploader.flush().await;

        let st = uploader.status().await;
        assert_eq!(st.outbox_files, 1);
        assert!(st.outbox_bytes <= cap);
        assert_eq!(st.pending_memory, 1, "unsaved record stays in memory");
        assert!(
            st.last_error
                .as_deref()
                .is_some_and(|e| e.contains("待发送记录已满")),
            "expected outbox full error in status, got {:?}",
            st.last_error
        );
        uploader.outbox.unblock_removal(&first);
    }

    async fn receipt_fixture(
        responses: Vec<(&'static str, &'static str)>,
        ready: bool,
    ) -> (
        tempfile::TempDir,
        Arc<Uploader>,
        mpsc::UnboundedSender<Vec<Record>>,
        watch::Sender<bool>,
        tauri::async_runtime::JoinHandle<()>,
        tokio::task::JoinHandle<()>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-recpt001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "receipt-test-token\n").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for (status, body) in responses {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 16384];
                let _ = sock.read(&mut buf).await;
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let (ptx, prx) = watch::channel(ready.then_some(port));
        // Keep the sender alive for the whole test.
        std::mem::forget(ptx);
        let uploader = Arc::new(Uploader::new(dir.path().to_path_buf(), Lang::En, prx));
        let (rec_tx, rec_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = spawn_uploader_loop(Arc::clone(&uploader), rec_rx, shutdown_rx);
        (dir, uploader, rec_tx, shutdown_tx, handle, server)
    }

    #[tokio::test]
    async fn a_flush_request_is_answered_only_after_records_queued_before_it_were_delivered() {
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(
            vec![("200 OK", r#"{"accepted":1,"duplicates":0,"rejected":[]}"#)],
            true,
        )
        .await;
        queue.send(vec![mk_record(1, 0)]).unwrap();
        uploader.flush_receipt(&queue, Duration::from_secs(5)).await.unwrap();
        let status = uploader.status().await;
        assert_eq!(status.accepted_total, 1, "the record was sent before the request returned");
        assert_eq!((status.pending_memory, status.outbox_files), (0, 0));
        let _ = shutdown.send(true);
        handle.await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_flush_request_with_nothing_delivered_is_an_error_not_a_success() {
        // The backend is not ready: the record stays queued, so the request must not report success.
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(vec![], false).await;
        queue.send(vec![mk_record(1, 0)]).unwrap();
        assert_eq!(
            uploader.flush_receipt(&queue, Duration::from_secs(5)).await,
            Err(FlushError::NotDelivered)
        );
        let _ = shutdown.send(true);
        handle.await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn a_failed_delivery_is_reported_to_the_flush_request() {
        // The backend answers with an error, so the record is spilled to the outbox and not delivered.
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(
            vec![("500 Internal Server Error", "{}")],
            true,
        )
        .await;
        queue.send(vec![mk_record(1, 0)]).unwrap();
        let first = uploader.flush_receipt(&queue, Duration::from_secs(5)).await;
        assert_eq!(first, Err(FlushError::NotDelivered), "a failed delivery is reported");
        let _ = shutdown.send(true);
        handle.await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_flush_request_fails_when_the_loop_is_gone() {
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(vec![], true).await;
        let _ = shutdown.send(true);
        handle.await.unwrap();
        drop(queue);
        let (closed_tx, closed_rx) = mpsc::unbounded_channel::<Vec<Record>>();
        drop(closed_rx);
        assert_eq!(
            uploader.flush_receipt(&closed_tx, Duration::from_millis(200)).await,
            Err(FlushError::Unavailable)
        );
        server.abort();
    }
}
