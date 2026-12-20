//! Durable history transfer and frozen-library withdrawals.
use super::RemoteCoordinator;
use crate::config::atomic_write;
use crate::device::binding::remote_dir;
use crate::device::session::{DeviceError, DeviceSession};
use crate::hub_supervisor::configure_no_window;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::{fs, path::PathBuf, process::Stdio, sync::atomic::Ordering, sync::Arc, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, sync::watch};

const IMPORT_STATE_FILE: &str = "import-state.json";

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct HistoryImportCounts {
    pub added: u64,
    pub exists: u64,
    pub deleted: u64,
    pub conflict: u64,
    pub rejected: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryImportState {
    pub session_id: Option<String>,
    pub snapshot_id: Option<String>,
    pub cursor: Option<String>,
    pub next_batch_number: u64,
    pub total: u64,
    pub private_count: u64,
    pub confirmed: u64,
    pub counts: HistoryImportCounts,
    pub finished: bool,
    pub change_cursor: u64,
    #[serde(default)]
    pub(super) exclusion_protocol: bool,
    #[serde(default)]
    page_offset: usize,
    #[serde(default)]
    pub(super) pending_count: Option<usize>,
    #[serde(default)]
    pending_fence: bool,
    #[serde(default)]
    pending_ids: Vec<String>,
    #[serde(default)]
    unverified_previous_ids: BTreeSet<String>,
    /// At most this many records at once, after a batch was too large for the connection.
    #[serde(default)]
    batch_limit: Option<usize>,
    #[serde(default)]
    reached_end: bool,
    #[serde(default)]
    request_snapshot: Option<String>,
    #[serde(default)]
    withdrawal_sessions: BTreeMap<String, u64>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub(super) paused: bool,
    #[serde(default)]
    pub(super) backup_deleting: bool,
    #[serde(default)]
    pub(super) backup_deleted: bool,
    #[serde(default)]
    pub(super) frozen_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub(super) last_reconciled_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub(super) backup_private_count: Option<u64>,
    #[serde(default)]
    backup_count_dirty: bool,
    #[serde(default)]
    pub(super) issues: BTreeMap<String, String>,
    #[serde(default)]
    mapped_ids: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    retry: Option<Retry>,
}

impl Default for HistoryImportState {
    fn default() -> Self {
        Self {
            session_id: None,
            snapshot_id: None,
            cursor: None,
            next_batch_number: 1,
            total: 0,
            private_count: 0,
            confirmed: 0,
            counts: HistoryImportCounts::default(),
            finished: false,
            change_cursor: 0,
            exclusion_protocol: true,
            page_offset: 0,
            pending_count: None,
            pending_fence: false,
            pending_ids: Vec::new(),
            unverified_previous_ids: BTreeSet::new(),
            batch_limit: None,
            reached_end: false,
            request_snapshot: None,
            withdrawal_sessions: BTreeMap::new(),
            last_error: None,
            paused: false,
            backup_deleting: false,
            backup_deleted: false,
            frozen_at: None,
            last_reconciled_at: None,
            backup_private_count: None,
            backup_count_dirty: false,
            issues: BTreeMap::new(),
            mapped_ids: BTreeMap::new(),
            retry: None,
        }
    }
}

impl HistoryImportState {
    /// The pending batch was refused as too large and can no longer arrive. Only a record that is
    /// alone in its batch is known to be the cause.
    fn refuse_oversize(&mut self, first: &str, count: usize) {
        if count > 1 {
            self.batch_limit = Some(count / 2);
        } else {
            self.issues.insert(first.to_owned(), "batch_too_large".into());
            self.page_offset += 1;
        }
    }

    pub(super) fn retry_pending(&self) -> bool {
        self.retry.is_some()
    }

    #[cfg(test)]
    pub(super) fn deleted_backup() -> Self {
        Self { backup_deleted: true, finished: true, ..Self::default() }
    }

    pub(super) fn has_sessions(&self) -> bool {
        self.session_id.is_some() || !self.withdrawal_sessions.is_empty()
    }

    pub(super) fn can_delete(&self) -> bool {
        self.finished && self.pending_count.is_none() && self.retry.is_none()
            && self.unverified_previous_ids.is_empty() && !self.backup_deleting && !self.backup_deleted
    }

    fn record_mapping(&mut self, session: &str, ids: impl IntoIterator<Item = String>) {
        let mapped = self.mapped_ids.entry(session.to_owned()).or_default();
        for id in ids {
            self.unverified_previous_ids.remove(&id);
            mapped.insert(id);
        }
    }

    pub(super) fn restart(&mut self, total: u64, private_count: u64) {
        if let Some(session) = self.session_id.take() {
            self.withdrawal_sessions.insert(session, self.change_cursor);
        }
        if let Some(session) = self.retry.take().and_then(|retry| retry.session) {
            self.withdrawal_sessions.entry(session).or_default();
        }
        *self = Self {
            withdrawal_sessions: std::mem::take(&mut self.withdrawal_sessions),
            mapped_ids: std::mem::take(&mut self.mapped_ids),
            unverified_previous_ids: std::mem::take(&mut self.unverified_previous_ids),
            paused: self.paused,
            frozen_at: self.frozen_at,
            last_reconciled_at: self.last_reconciled_at,
            backup_private_count: Some(private_count),
            total,
            private_count,
            finished: total == 0,
            ..Self::default()
        };
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct HistoryImportSnapshot {
    pub active: bool,
    pub paused: bool,
    pub finished: bool,
    pub total: u64,
    pub private_count: u64,
    pub confirmed: u64,
    pub counts: HistoryImportCounts,
    pub last_error: Option<String>,
    pub issues: Vec<HistoryIssue>,
    pub retry_pending: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct HistoryIssue {
    pub id: String,
    pub category: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Retry {
    id: String,
    snapshot: String,
    request_snapshot: String,
    identities: Value,
    session: Option<String>,
    received: bool,
    fencing: bool,
    #[serde(default)]
    pending_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Receipt {
    session_id: String,
    batch_number: u64,
    items: Vec<ReceiptItem>,
    counts: HistoryImportCounts,
}

#[derive(Deserialize)]
struct ReceiptItem {
    id: String,
    status: String,
    remote_id: Option<String>,
    code: Option<String>,
}

impl Receipt {
    fn checked(value: Value, session: &str, batch: u64, records: &[Value]) -> Result<Self, String> {
        let receipt: Self = serde_json::from_value(value).map_err(|_| "receipt_invalid")?;
        if receipt.session_id != session || receipt.batch_number != batch || receipt.items.len() != records.len() {
            return Err("receipt_invalid".into());
        }
        let mut counts = HistoryImportCounts::default();
        for (item, record) in receipt.items.iter().zip(records) {
            if record["id"].as_str() != Some(item.id.as_str()) || !valid_id(&item.id) {
                return Err("receipt_invalid".into());
            }
            match item.status.as_str() {
                "added" | "exists" if item.remote_id.as_deref().is_some_and(valid_id) => {
                    if item.status == "added" { counts.added += 1; } else { counts.exists += 1; }
                }
                "deleted" => counts.deleted += 1,
                "conflict" => counts.conflict += 1,
                "rejected" => counts.rejected += 1,
                _ => return Err("receipt_invalid".into()),
            }
        }
        if counts != receipt.counts {
            return Err("receipt_invalid".into());
        }
        Ok(receipt)
    }
}

impl ReceiptItem {
    fn category(&self) -> &str {
        const APPROVED: &[&str] = &[
            "record_conflict", "invalid_record", "out_of_scope", "private_record", "media_not_allowed",
            "device_collision", "correction_target", "unsafe_source_ref",
        ];
        self.code.as_deref().filter(|code| APPROVED.contains(code)).unwrap_or(&self.status)
    }

    fn mapped(&self) -> bool {
        matches!(self.status.as_str(), "added" | "exists" | "deleted")
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 26 && id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'A'..=b'H' | b'J'..=b'K' | b'M'..=b'N' | b'P'..=b'T' | b'V'..=b'Z'))
}

fn record_ids(records: &[Value]) -> Result<Vec<String>, String> {
    records.iter().map(|record| {
        record["id"].as_str().filter(|id| valid_id(id)).map(str::to_owned).ok_or_else(|| "receipt_invalid".into())
    }).collect()
}

fn fitting_records(records: &[Value], max_bytes: usize) -> usize {
    let mut bytes = 128;
    records.iter().take_while(|record| {
        bytes += record.to_string().len() + 2;
        bytes <= max_bytes.saturating_sub(64 * 1024)
    }).count()
}

impl RemoteCoordinator {
    pub(super) async fn run_history_export_preview(&self) -> Result<(u64, u64), String> {
        let mut cmd = Command::new(&self.paths.bun_exe);
        configure_no_window(&mut cmd);
        cmd.arg(self.paths.hub_cli())
            .arg("history-export")
            .arg("--data-dir")
            .arg(&self.paths.data_dir)
            .arg("--preview")
            .env("RA_DATA_DIR", &self.paths.data_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        cmd.kill_on_drop(true);
        let out = tokio::time::timeout(Duration::from_secs(25), cmd.output())
            .await
            .map_err(|_| "history_preview_failed".to_string())?
            .map_err(|_| "history_preview_failed".to_string())?;
        if !out.status.success() {
            return Err("history_preview_failed".to_string());
        }
        let val: Value =
            serde_json::from_slice(&out.stdout).map_err(|_| "history_preview_failed".to_string())?;
        let total = val.get("total").and_then(Value::as_u64).unwrap_or(0);
        let private_count = val
            .get("private_count")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        Ok((total, private_count))
    }

    pub(super) async fn prepare_history_import(&self, hub_id: &str, previous_generation: Option<u64>) -> Result<(), String> {
        if !self.paths.data_dir.join("history.db").is_file() {
            return Ok(());
        }
        let page = self.run_history_export_page(None, 1).await?;
        let total = page["total"].as_u64().ok_or("history_export_failed")?;
        let private_count = page["private_count"].as_u64().ok_or("history_export_failed")?;
        let mut state = load_import_state(&self.paths.data_dir, hub_id)?.unwrap_or_default();
        if let Some(generation) = previous_generation {
            self.preserve_pending_ids(&mut state).await?;
            state.paused = import_pause(&self.paths.data_dir, hub_id, generation).unwrap_or(state.paused);
            if state.frozen_at.is_none() {
                state.frozen_at = fs::symlink_metadata(self.paths.data_dir.join(crate::device::binding::BINDING_FILE))
                    .ok().and_then(|meta| meta.modified().ok()).map(DateTime::from);
            }
        } else {
            state.frozen_at = None;
            state.paused = false;
        }
        state.restart(total, private_count);
        state.frozen_at.get_or_insert_with(Utc::now);
        save_import_state(&self.paths.data_dir, hub_id, &state)
            .map_err(|_| "save_import_state_failed".to_string())
    }

    pub(super) async fn run_history_export_page(
        &self,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Value, String> {
        let mut cmd = Command::new(&self.paths.bun_exe);
        configure_no_window(&mut cmd);
        cmd.arg(self.paths.hub_cli())
            .arg("history-export")
            .arg("--data-dir")
            .arg(&self.paths.data_dir)
            .arg("--limit")
            .arg(limit.to_string());
        if let Some(cursor) = after {
            cmd.arg("--after").arg(cursor);
        }
        cmd.env("RA_DATA_DIR", &self.paths.data_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.kill_on_drop(true);
        let out = tokio::time::timeout(Duration::from_secs(25), cmd.output())
            .await.map_err(|_| "history_export_failed")?
            .map_err(|_| "history_export_failed")?;
        if !out.status.success() {
            if String::from_utf8_lossy(&out.stderr).contains("snapshot_changed") {
                return Err("snapshot_changed".to_string());
            }
            return Err("history_export_failed".to_string());
        }
        serde_json::from_slice(&out.stdout).map_err(|_| "history_export_failed".to_string())
    }

    async fn apply_withdrawals(&self, changes: &[Value]) -> Result<(), String> {
        if changes.is_empty() {
            return Ok(());
        }
        let mut cmd = Command::new(&self.paths.bun_exe);
        configure_no_window(&mut cmd);
        cmd.arg(self.paths.hub_cli()).arg("history-reconcile")
            .arg("--data-dir").arg(&self.paths.data_dir)
            .env("RA_DATA_DIR", &self.paths.data_dir)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|_| "reconcile_failed")?;
        let payload = json!({ "changes": changes }).to_string();
        let output = tokio::time::timeout(Duration::from_secs(25), async {
            child.stdin.take().ok_or("reconcile_failed")?
                .write_all(payload.as_bytes()).await.map_err(|_| "reconcile_failed")?;
            child.wait_with_output().await.map_err(|_| "reconcile_failed")
        }).await.map_err(|_| "reconcile_failed")??;
        let reply: Value = serde_json::from_slice(&output.stdout).map_err(|_| "reconcile_failed")?;
        let items = reply["items"].as_array().ok_or("reconcile_failed")?;
        if !output.status.success() || items.len() != changes.len()
            || items.iter().zip(changes).any(|(item, change)| item["id"] != change["id"]
                || !matches!(item["status"].as_str(), Some("applied" | "already" | "missing")))
        {
            return Err("reconcile_failed".into());
        }
        Ok(())
    }

    async fn verify_withdrawals(
        &self, session: &DeviceSession, session_id: &str, ids: &BTreeSet<String>,
    ) -> Result<(), String> {
        let ids: Vec<_> = ids.iter().collect();
        for page in ids.chunks(200) {
            let reply = session.send("history.import.verify", json!({
                "session_id": session_id, "ids": page, "withdrawal_only": true,
                "distill_exclusions": true, "read_nonce": read_nonce(),
            }), Duration::from_secs(25)).await.map_err(|_| "reconcile_offline")?;
            let items = reply.body["items"].as_array().ok_or("reconcile_failed")?;
            if reply.status != 200 || reply.body["distill_exclusions"] != true || items.len() != page.len() {
                return Err("reconcile_failed".into());
            }
            let mut changes = Vec::new();
            for (item, id) in items.iter().zip(page) {
                if item["id"].as_str() != Some(id.as_str()) {
                    return Err("reconcile_failed".into());
                }
                match item["status"].as_str() {
                    Some("present") => {}
                    Some(kind @ ("deleted" | "private" | "excluded")) => changes.push(json!({ "id": id, "kind": kind })),
                    _ => return Err("reconcile_failed".into()),
                }
            }
            self.apply_withdrawals(&changes).await?;
        }
        Ok(())
    }

    async fn reconcile_sessions(&self, session: &DeviceSession, state: &mut HistoryImportState) -> Result<(), String> {
        let hub_id = session.hub_id().await;
        let mut sessions: Vec<_> = state.withdrawal_sessions.keys().cloned().collect();
        if let Some(id) = state.session_id.as_ref() {
            sessions.push(id.clone());
        }
        loop {
            let mut heads = BTreeSet::new();
            for id in &sessions {
                let current = state.session_id.as_ref() == Some(id);
                let mut cursor = if current { state.change_cursor } else { state.withdrawal_sessions[id] };
                let mut verified = false;
                loop {
                    let reply = session.send("history.import.changes", json!({
                        "session_id": id, "after": cursor, "withdrawal_only": true,
                        "distill_exclusions": true, "read_nonce": read_nonce(),
                    }), Duration::from_secs(25)).await.map_err(|_| "reconcile_offline")?;
                    if reply.status == 409 && reply.body["error"] == "cursor_unknown" && !verified {
                        let ids = state.mapped_ids.get(id).ok_or("reconcile_failed")?;
                        self.verify_withdrawals(session, id, ids).await?;
                        cursor = 0;
                        state.backup_count_dirty = true;
                        verified = true;
                        continue;
                    }
                    let changes = reply.body["changes"].as_array().ok_or("reconcile_failed")?;
                    let next = reply.body["cursor"].as_u64().ok_or("reconcile_failed")?;
                    let head = reply.body["withdrawal_head"].as_u64().ok_or("reconcile_failed")?;
                    let more = reply.body["more"].as_bool().ok_or("reconcile_failed")?;
                    if reply.status != 200 || reply.body["distill_exclusions"] != true || next < cursor
                        || head < next || changes.len() > 200 || (changes.is_empty() && more)
                        || changes.is_empty() != (next == cursor)
                    {
                        return Err("reconcile_failed".into());
                    }
                    self.apply_withdrawals(changes).await?;
                    if !changes.is_empty() {
                        state.backup_count_dirty = true;
                    }
                    if current { state.change_cursor = next; }
                    else { state.withdrawal_sessions.insert(id.clone(), next); }
                    save_import_state(&self.paths.data_dir, &hub_id, state).map_err(|_| "save_import_state_failed")?;
                    if changes.is_empty() {
                        heads.insert(head);
                        break;
                    }
                    cursor = next;
                }
            }
            if heads.len() <= 1 {
                break;
            }
        }
        if state.backup_count_dirty {
            let (_, private) = self.run_history_export_preview().await?;
            state.backup_private_count = Some(private);
            state.backup_count_dirty = false;
        }
        state.last_reconciled_at = Some(Utc::now());
        Ok(())
    }

    async fn fence_import_batch(
        &self,
        session: &DeviceSession,
        state: &HistoryImportState,
    ) -> Result<bool, String> {
        let Some(session_id) = state
            .session_id
            .as_ref()
            .filter(|_| state.pending_count.is_some())
        else {
            return Ok(false);
        };
        let reply = session
            .send(
                "history.import.batch",
                json!({
                    "session_id": session_id, "batch_number": state.next_batch_number,
                    "records": [], "seal_empty": true,
                }),
                Duration::from_secs(25),
            )
            .await
            .map_err(|_| "reconcile_offline".to_string())?;
        if reply.status == 200 {
            Receipt::checked(reply.body, session_id, state.next_batch_number, &[])?;
            Ok(false)
        } else if reply.status == 409 && reply.body["error"] == "batch_changed" {
            Ok(true)
        } else {
            Err("reconcile_failed".to_string())
        }
    }

    pub(super) async fn preserve_pending_ids(&self, state: &mut HistoryImportState) -> Result<(), String> {
        let pending = self.pending_batch_ids(state).await?;
        state.unverified_previous_ids.extend(pending);
        if let Some(retry) = state.retry.as_ref().filter(|retry| retry.session.is_some() && !retry.received) {
            state.unverified_previous_ids.extend(self.retry_pending_ids(retry).await?);
        }
        Ok(())
    }

    // Legacy journals stored the count only. Reconstruct from the unchanged
    // exported page or stop: a new snapshot cannot prove which IDs were sent.
    async fn pending_batch_ids(&self, state: &HistoryImportState) -> Result<Vec<String>, String> {
        let Some(count) = state.pending_count else { return Ok(Vec::new()) };
        if !state.pending_ids.is_empty() {
            if state.pending_ids.len() != count || state.pending_ids.iter().any(|id| !valid_id(id)) {
                return Err("receipt_invalid".into());
            }
            return Ok(state.pending_ids.clone());
        }
        let page = self.run_history_export_page(state.cursor.as_deref(), 25).await?;
        if page["snapshot_id"].as_str() != state.snapshot_id.as_deref() {
            return Err("reconcile_failed".into());
        }
        let records = page["records"].as_array()
            .and_then(|records| records.get(state.page_offset..)?.get(..count))
            .ok_or("reconcile_failed")?;
        record_ids(records)
    }

    async fn retry_pending_ids(&self, retry: &Retry) -> Result<Vec<String>, String> {
        if !retry.pending_ids.is_empty() {
            return Ok(retry.pending_ids.clone());
        }
        let record = self.find_record(&retry.snapshot, &retry.id).await?;
        let mut ids = Vec::new();
        if let Some(parent) = record["corrects"].as_str().filter(|id| valid_id(id)) {
            ids.push(parent.to_owned());
        }
        ids.push(retry.id.clone());
        Ok(ids)
    }

    async fn recover_committed_batch(
        &self, session: &DeviceSession, state: &mut HistoryImportState, ids: &[String],
    ) -> Result<(), String> {
        let sid = state.session_id.clone().ok_or("receipt_invalid")?;
        let snapshot = state.request_snapshot.as_deref().ok_or("receipt_invalid")?;
        let totals = self.committed_counts(session, &sid, snapshot, state.next_batch_number).await?;
        let previous = &state.counts;
        let added = totals.added.checked_sub(previous.added).ok_or("receipt_invalid")?;
        let exists = totals.exists.checked_sub(previous.exists).ok_or("receipt_invalid")?;
        let deleted = totals.deleted.checked_sub(previous.deleted).ok_or("receipt_invalid")?;
        let rejected = totals.rejected.checked_sub(previous.rejected).ok_or("receipt_invalid")?;
        let conflict = totals.conflict.checked_sub(previous.conflict).ok_or("receipt_invalid")?;
        if added.saturating_add(exists).saturating_add(deleted).saturating_add(rejected).saturating_add(conflict) != ids.len() as u64 {
            return Err("receipt_invalid".into());
        }
        let mapped = self.verify_committed_ids(session, &sid, ids, added + exists + deleted).await?;
        for id in ids.iter().filter(|id| !mapped.contains_key(*id)) {
            state.issues.insert(id.clone(), "batch_item_not_imported".into());
        }
        state.record_mapping(&sid, mapped.into_keys());
        state.counts = totals;
        state.confirmed += added + exists + deleted;
        Ok(())
    }

    async fn committed_counts(
        &self, session: &DeviceSession, sid: &str, snapshot: &str, batch: u64,
    ) -> Result<HistoryImportCounts, String> {
        let status = session.send("history.import.status", json!({
            "session_id": sid, "read_nonce": read_nonce(),
        }), Duration::from_secs(25)).await.map_err(|_| "reconcile_offline")?;
        if status.status != 200 || status.body["session_id"] != sid || status.body["snapshot_id"] != snapshot
            || status.body["hub_id"] != session.hub_id().await
            || status.body["next_batch_number"].as_u64() != batch.checked_add(1)
            || status.body["distill_exclusions"] != true
        {
            return Err("receipt_invalid".into());
        }
        serde_json::from_value(status.body["counts"].clone()).map_err(|_| "receipt_invalid".into())
    }

    async fn verify_committed_ids(
        &self, session: &DeviceSession, sid: &str, ids: &[String], expected: u64,
    ) -> Result<BTreeMap<String, bool>, String> {
        let verified = session.send("history.import.verify", json!({
            "session_id": sid, "ids": ids, "withdrawal_only": true, "distill_exclusions": true, "read_nonce": read_nonce(),
        }), Duration::from_secs(25)).await.map_err(|_| "reconcile_offline")?;
        let items = verified.body["items"].as_array().ok_or("receipt_invalid")?;
        if verified.status != 200 || verified.body["distill_exclusions"] != true || items.len() != ids.len() {
            return Err("receipt_invalid".into());
        }
        let mut mapped = BTreeMap::new();
        for (item, id) in items.iter().zip(ids) {
            if item["id"] != *id { return Err("receipt_invalid".into()); }
            match item["status"].as_str() {
                Some(status @ ("present" | "deleted" | "private" | "excluded")) => { mapped.insert(id.clone(), status == "deleted"); }
                Some("unknown") => {}
                _ => return Err("receipt_invalid".into()),
            }
        }
        if mapped.len() as u64 != expected { return Err("receipt_invalid".into()); }
        Ok(mapped)
    }

    async fn settle_pending_batch(&self, session: &DeviceSession, state: &mut HistoryImportState) -> Result<(), String> {
        if self.fence_import_batch(session, state).await? {
            let ids = self.pending_batch_ids(state).await?;
            self.recover_committed_batch(session, state, &ids).await?;
        } else if let Some(sid) = state.session_id.as_ref().filter(|_| state.pending_count.is_some()) {
            state.mapped_ids.entry(sid.clone()).or_default();
        }
        Ok(())
    }

    pub(super) async fn reconcile_before_return(
        &self,
        session: &DeviceSession,
        state: &mut HistoryImportState,
    ) -> Result<(), String> {
        if state.retry.is_some() {
            return Err("retry_pending".into());
        }
        // If the last upload timed out, either its receipt already committed or
        // an empty batch now owns that number. No late batch can change the mapping.
        self.settle_pending_batch(session, state).await?;
        if state.pending_count.is_some() {
            state.restart(state.total, state.private_count);
        }
        if !state.unverified_previous_ids.is_empty() {
            return Err("reconcile_failed".into());
        }
        self.reconcile_sessions(session, state).await
    }

    pub(super) fn complete_backup_deletion(&self, hub_id: &str, state: &mut HistoryImportState) -> Result<(), String> {
        let (_, parts) = backup_files(&self.paths.data_dir)?;
        for part in parts {
            let result = if part.is_dir() { fs::remove_dir(&part) } else { fs::remove_file(&part) };
            match result {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("delete_backup_failed".into()),
            }
        }
        *state = HistoryImportState { backup_deleted: true, finished: true, ..HistoryImportState::default() };
        save_import_state(&self.paths.data_dir, hub_id, state).map_err(|_| "save_import_state_failed".into())
    }

    pub(super) async fn run_import_loop(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        // The initial check runs as soon as a finished backup comes online.
        let mut next_check = tokio::time::Instant::now();
        loop {
            if *shutdown.borrow() { break; }
            let Some(session) = self.session.read().await.clone() else { break; };
            let hub_id = session.hub_id().await;
            let delay = {
                let _step = self.import_step_lock.lock().await;
                if *shutdown.borrow() { break; }
                let binding = self.binding.read().await.clone();
                let state = self.import_state.read().await.clone();
                let Some(mut state) = state else { break; };
                state.paused = import_pause(&self.paths.data_dir, &hub_id, binding.generation).unwrap_or(state.paused);
                let mut delay = Duration::from_secs(15);
                if binding.phase == crate::device::binding::BindingPhase::Committed && !super::SwitchCheckpoint::exists(&self.paths.data_dir) && !state.backup_deleted {
                    let check_due = tokio::time::Instant::now() >= next_check;
                    let mut attempted = true;
                    let result = if state.backup_deleting {
                        self.complete_backup_deletion(&hub_id, &mut state)
                    } else if session.is_frozen().await {
                        attempted = false;
                        Ok(())
                    } else if state.finished && state.retry.is_some() {
                        self.retry_step(&session, &hub_id, &mut state).await
                    } else if state.finished && state.has_sessions() && check_due {
                        next_check = tokio::time::Instant::now() + Duration::from_secs(60);
                        self.reconcile_sessions(&session, &mut state).await
                    } else if !state.finished && (!state.paused || state.pending_count.is_some() || state.reached_end) {
                        self.import_running.store(true, Ordering::SeqCst);
                        delay = Duration::ZERO;
                        self.run_import_step(&session, &hub_id, &mut state).await.map(|_| ())
                    } else {
                        attempted = false;
                        Ok(())
                    };
                    self.import_running.store(false, Ordering::SeqCst);
                    if attempted {
                        state.last_error = result.err();
                        if save_import_state(&self.paths.data_dir, &hub_id, &state).is_ok() {
                            if delay.is_zero() && state.finished {
                                if let Some(projection) = self.projection().await {
                                    projection.wake_sync();
                                }
                            }
                            if state.last_error.is_some() {
                                delay = Duration::from_secs(30);
                            }
                            *self.import_state.write().await = Some(state);
                        } else {
                            delay = Duration::from_secs(30);
                        }
                        self.notify_change().await;
                    }
                }
                delay
            };
            if delay.is_zero() {
                tokio::task::yield_now().await;
                continue;
            }
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = self.import_wake.notified() => {}
                _ = shutdown.changed() => break,
            }
        }
    }

    async fn run_import_step(
        &self,
        session: &DeviceSession,
        hub_id: &str,
        state: &mut HistoryImportState,
    ) -> Result<bool, String> {
        // A cursor identifies a fixed-size source page. Transport changes only
        // affect how much of that page can fit in the next unconfirmed batch.
        let page = self
            .run_history_export_page(state.cursor.as_deref(), 25)
            .await;
        let page = match page {
            Ok(page) => page,
            Err(error) if error == "snapshot_changed" => {
                let first = self.run_history_export_page(None, 25).await?;
                let total = first["total"].as_u64().ok_or("history_export_failed")?;
                let private = first["private_count"].as_u64().ok_or("history_export_failed")?;
                self.settle_pending_batch(session, state).await?;
                state.restart(total, private);
                return Ok(state.finished);
            }
            Err(error) => return Err(error),
        };
        let snapshot_id = page["snapshot_id"]
            .as_str()
            .ok_or("history_export_failed")?;
        let total = page["total"].as_u64().ok_or("history_export_failed")?;
        let private_count = page["private_count"]
            .as_u64()
            .ok_or("history_export_failed")?;
        if state
            .snapshot_id
            .as_deref()
            .is_some_and(|previous| previous != snapshot_id)
        {
            self.settle_pending_batch(session, state).await?;
            state.restart(total, private_count);
            return Ok(state.finished);
        }
        state.total = total;
        state.private_count = private_count;
        state.snapshot_id = Some(snapshot_id.to_string());

        if state.session_id.is_none() {
            if import_pause(&self.paths.data_dir, hub_id, session.generation()).unwrap_or(state.paused) {
                return Ok(false);
            }
            let request_snapshot = state
                .request_snapshot
                .get_or_insert_with(|| read_nonce() + &read_nonce())
                .clone();
            save_import_state(&self.paths.data_dir, hub_id, state)
                .map_err(|_| "save_import_state_failed")?;
            let reply = Self::begin_history_session(
                session,
                hub_id,
                &request_snapshot,
                &page["identities"],
            )
            .await?;
            if reply["next_batch_number"] != 1 {
                return Err("import_begin_failed".to_string());
            }
            state.session_id = Some(
                reply["session_id"]
                    .as_str()
                    .ok_or("import_begin_failed")?
                    .to_string(),
            );
        }
        let session_id = state.session_id.as_deref().ok_or("import_begin_failed")?;
        let request_snapshot = state
            .request_snapshot
            .as_deref()
            .ok_or("import_begin_failed")?;
        let renew = || async {
            let reply =
                Self::begin_history_session(session, hub_id, request_snapshot, &page["identities"])
                    .await?;
            if reply["session_id"] != session_id {
                return Err("import_begin_failed".to_string());
            }
            Ok(false)
        };

        if state.reached_end {
            let reply = session
                .send(
                    "history.import.finish",
                    json!({
                        "session_id": session_id, "distill_exclusions": true,
                    }),
                    Duration::from_secs(25),
                )
                .await
                .map_err(|e| e.to_string())?;
            if reply.status == 403 && reply.body["error"] == "authorization_expired" {
                return renew().await;
            }
            if reply.status != 200 || reply.body["distill_exclusions"] != true {
                return Err("import_finish_failed".to_string());
            }
            state.finished = true;
            return Ok(true);
        }

        let records = page["records"].as_array().ok_or("history_export_failed")?;
        let remaining = records
            .get(state.page_offset..)
            .ok_or("history_export_failed")?;
        if remaining
            .iter()
            .any(|record| !record["distill_excluded"].is_boolean())
        {
            return Err("history_export_failed".to_string());
        }
        if !remaining.is_empty() {
            let budget = session.max_batch_bytes().await;
            if state.pending_count.is_none()
                && import_pause(&self.paths.data_dir, hub_id, session.generation()).unwrap_or(state.paused)
            {
                return Ok(false);
            }
            let count = state.pending_count.unwrap_or_else(|| {
                fitting_records(remaining, budget).min(state.batch_limit.unwrap_or(usize::MAX))
            });
            if count == 0 {
                let id = remaining[0]["id"].as_str().filter(|id| valid_id(id)).ok_or("receipt_invalid")?;
                state.issues.insert(id.to_owned(), "batch_too_large".into());
                state.page_offset += 1;
            } else {
                let chunk = remaining.get(..count).ok_or("history_export_failed")?;
                let ids = record_ids(chunk)?;
                if !state.pending_ids.is_empty() && state.pending_ids != ids {
                    return Err("receipt_invalid".into());
                }
                state.pending_count = Some(count);
                state.pending_ids = ids;
                save_import_state(&self.paths.data_dir, hub_id, state).map_err(|_| "save_import_state_failed")?;
                if state.pending_fence {
                    let occupied = self.fence_import_batch(session, state).await?;
                    if occupied {
                        let ids = state.pending_ids.clone();
                        self.recover_committed_batch(session, state, &ids).await?;
                        state.page_offset += count;
                    } else {
                        let id = chunk[0]["id"].as_str().filter(|id| valid_id(id)).ok_or("receipt_invalid")?;
                        state.refuse_oversize(id, count);
                    }
                    state.next_batch_number += 1;
                    state.pending_count = None;
                    state.pending_ids.clear();
                    state.pending_fence = false;
                    return Ok(false);
                }
                let body = json!({ "session_id": session_id, "batch_number": state.next_batch_number, "records": chunk });
                let reply = match session.send("history.import.batch", body, Duration::from_secs(30)).await {
                    Ok(reply) if reply.status == 413 || reply.body["error"] == "batch_too_large" => {
                        state.pending_fence = true;
                        return Ok(false);
                    }
                    Err(DeviceError::PayloadTooLarge) => {
                        state.pending_fence = true;
                        return Ok(false);
                    }
                    Ok(reply) => reply,
                    Err(error) => return Err(error.to_string()),
                };
                if reply.status == 403 && reply.body["error"] == "authorization_expired" {
                    return renew().await;
                }
                if reply.status != 200 {
                    return Err("import_batch_failed".into());
                }
                let receipt = Receipt::checked(reply.body, session_id, state.next_batch_number, chunk)?;
                let sid = session_id.to_owned();
                state.record_mapping(&sid, receipt.items.iter().filter(|item| item.mapped()).map(|item| item.id.clone()));
                for item in receipt.items.into_iter().filter(|item| !item.mapped()) {
                    let category = item.category().to_owned();
                    state.issues.insert(item.id, category);
                }
                state.counts.added += receipt.counts.added;
                state.counts.exists += receipt.counts.exists;
                state.counts.deleted += receipt.counts.deleted;
                state.counts.conflict += receipt.counts.conflict;
                state.counts.rejected += receipt.counts.rejected;
                state.confirmed += receipt.counts.added + receipt.counts.exists + receipt.counts.deleted;
                state.next_batch_number += 1;
                state.page_offset += count;
                state.pending_count = None;
                state.pending_ids.clear();
            }
        }
        if state.page_offset == records.len() {
            state.cursor = page["next_cursor"].as_str().map(str::to_string);
            state.page_offset = 0;
            state.batch_limit = None;
            state.reached_end = state.cursor.is_none();
        }
        Ok(false)
    }

    pub(super) async fn change_issue(&self, id: &str, retry: bool) -> Result<(), String> {
        let _switch = self.switch_lock.lock().await;
        let _step = self.import_step_lock.lock().await;
        let binding = self.binding.read().await.clone();
        let remote = binding.active_remote().ok_or("not_connected_remote")?;
        if binding.phase != crate::device::binding::BindingPhase::Committed {
            return Err("switch_recovery_failed".into());
        }
        let mut state = self.import_state.read().await.clone().ok_or("backup_unavailable")?;
        if !state.can_delete() || !state.issues.contains_key(id) || !valid_id(id) {
            return Err("issue_unavailable".into());
        }
        if retry {
            let first = self.run_history_export_page(None, 25).await?;
            state.retry = Some(Retry {
                id: id.to_owned(), snapshot: first["snapshot_id"].as_str().ok_or("history_export_failed")?.to_owned(),
                request_snapshot: read_nonce() + &read_nonce(), identities: first["identities"].clone(),
                session: None, received: false, fencing: false, pending_ids: Vec::new(),
            });
        } else {
            state.issues.insert(id.to_owned(), "kept_in_backup".into());
        }
        state.last_error = None;
        save_import_state(&self.paths.data_dir, &remote.hub_id, &state).map_err(|_| "save_import_state_failed")?;
        *self.import_state.write().await = Some(state);
        self.import_wake.notify_one();
        self.notify_change().await;
        Ok(())
    }

    async fn find_record(&self, snapshot: &str, id: &str) -> Result<Value, String> {
        let mut cursor = None;
        loop {
            let page = self.run_history_export_page(cursor.as_deref(), 25).await?;
            if page["snapshot_id"] != snapshot {
                return Err("snapshot_changed".into());
            }
            let records = page["records"].as_array().ok_or("history_export_failed")?;
            if let Some(record) = records.iter().find(|record| record["id"] == id) {
                return Ok(record.clone());
            }
            cursor = Some(page["next_cursor"].as_str().ok_or("issue_unavailable")?.to_owned());
        }
    }

    async fn retry_step(&self, session: &DeviceSession, hub: &str, state: &mut HistoryImportState) -> Result<(), String> {
        let Some(mut retry) = state.retry.clone() else { return Ok(()); };
        let begin = Self::begin_history_session(session, hub, &retry.request_snapshot, &retry.identities).await?;
        let sid = begin["session_id"].as_str().ok_or("receipt_invalid")?;
        if retry.session.as_deref().is_some_and(|previous| previous != sid) {
            return Err("receipt_invalid".into());
        }
        if !retry.received {
            let records = if retry.fencing {
                Vec::new()
            } else {
                let records = async {
                    let record = self.find_record(&retry.snapshot, &retry.id).await?;
                    let mut records = Vec::new();
                    if let Some(id) = record["corrects"].as_str() {
                        records.push(self.find_record(&retry.snapshot, id).await?);
                    }
                    records.push(record);
                    Ok::<_, String>(records)
                }.await;
                match records {
                    Ok(records) if fitting_records(&records, session.max_batch_bytes().await) == records.len() => records,
                    Ok(_) | Err(_) if retry.session.is_some() => {
                        retry.fencing = true;
                        Vec::new()
                    }
                    Ok(_) => {
                        state.retry = None;
                        return Err("batch_too_large".into());
                    }
                    Err(error) => {
                        state.retry = None;
                        return Err(error);
                    }
                }
            };
            retry.session = Some(sid.to_owned());
            if !retry.fencing {
                retry.pending_ids = record_ids(&records)?;
            }
            state.retry = Some(retry.clone());
            save_import_state(&self.paths.data_dir, hub, state).map_err(|_| "save_import_state_failed")?;
            let mut body = json!({ "session_id": sid, "batch_number": 1, "records": records });
            if retry.fencing {
                body["seal_empty"] = true.into();
            }
            let reply = session.send("history.import.batch", body, Duration::from_secs(25)).await;
            match reply {
                Ok(reply) if reply.status == 200 => {
                    let receipt = Receipt::checked(reply.body, sid, 1, &records)?;
                    if retry.fencing {
                        state.issues.insert(retry.id.clone(), "batch_too_large".into());
                    }
                    for item in receipt.items {
                        if item.mapped() {
                            state.record_mapping(sid, [item.id.clone()]);
                        }
                        if item.id == retry.id {
                            if item.mapped() {
                                state.issues.remove(&item.id);
                                state.confirmed = (state.confirmed + 1).min(state.total);
                                match item.status.as_str() {
                                    "added" => state.counts.added += 1,
                                    "exists" => state.counts.exists += 1,
                                    "deleted" => state.counts.deleted += 1,
                                    _ => {}
                                }
                            } else {
                                state.issues.insert(item.id.clone(), item.category().to_owned());
                            }
                        }
                    }
                }
                Ok(reply) if retry.fencing && reply.status == 409 && reply.body["error"] == "batch_changed" => {
                    let counts = self.committed_counts(session, sid, &retry.request_snapshot, 1).await?;
                    let mapped_count = counts.added.saturating_add(counts.exists).saturating_add(counts.deleted);
                    let total = mapped_count.saturating_add(counts.rejected).saturating_add(counts.conflict);
                    let mapped = if total == 0 {
                        BTreeMap::new()
                    } else {
                        let ids = self.retry_pending_ids(&retry).await?;
                        if total != ids.len() as u64 { return Err("receipt_invalid".into()); }
                        self.verify_committed_ids(session, sid, &ids, mapped_count).await?
                    };
                    if let Some(deleted) = mapped.get(&retry.id) {
                        state.issues.remove(&retry.id);
                        state.confirmed = (state.confirmed + 1).min(state.total);
                        if *deleted { state.counts.deleted += 1; } else { state.counts.exists += 1; }
                    } else {
                        let category = if total == 0 { "batch_too_large" } else { "batch_item_not_imported" };
                        state.issues.insert(retry.id.clone(), category.into());
                    }
                    state.record_mapping(sid, mapped.into_keys());
                }
                Ok(reply) if !retry.fencing && (reply.status == 413 || reply.body["error"] == "batch_too_large") => {
                    retry.fencing = true;
                    state.retry = Some(retry);
                    return Ok(());
                }
                Err(DeviceError::PayloadTooLarge) if !retry.fencing => {
                    retry.fencing = true;
                    state.retry = Some(retry);
                    return Ok(());
                }
                Err(error) => return Err(error.to_string()),
                Ok(_) => return Err("import_batch_failed".into()),
            }
            state.withdrawal_sessions.entry(sid.to_owned()).or_default();
            retry.received = true;
            state.retry = Some(retry.clone());
            save_import_state(&self.paths.data_dir, hub, state).map_err(|_| "save_import_state_failed")?;
        }
        let reply = session.send("history.import.finish", json!({
            "session_id": sid, "distill_exclusions": true,
        }), Duration::from_secs(25)).await.map_err(|e| e.to_string())?;
        if reply.status != 200 || reply.body["distill_exclusions"] != true || reply.body["session_id"] != sid
            || reply.body["snapshot_id"] != retry.request_snapshot || reply.body["finished_at"].as_str().is_none()
        {
            return Err("import_finish_failed".into());
        }
        state.retry = None;
        Ok(())
    }

    async fn begin_history_session(
        session: &DeviceSession,
        hub_id: &str,
        snapshot: &str,
        identities: &Value,
    ) -> Result<Value, String> {
        let reply = session
            .send(
                "history.import.begin",
                json!({
                    "hub_id": hub_id, "snapshot_id": snapshot, "identities": identities,
                }),
                Duration::from_secs(25),
            )
            .await
            .map_err(|e: DeviceError| e.to_string())?;
        if reply.status != 200
            || reply.body["distill_exclusions"] != true
            || reply.body["snapshot_id"] != snapshot
            || reply.body["hub_id"] != hub_id
        {
            return Err("import_begin_failed".to_string());
        }
        Ok(reply.body)
    }
}

/// List only the frozen database's own files, validating every entry before deletion.
pub(super) fn backup_files(dir: &std::path::Path) -> Result<(u64, Vec<PathBuf>), String> {
    const AUDIT: &str = "history.db.audit-pending";
    let mut paths = Vec::new();
    let mut bytes = 0u64;
    let mut database = None;
    for entry in fs::read_dir(dir).map_err(|_| "backup_unavailable")? {
        let entry = entry.map_err(|_| "backup_unavailable")?;
        let filename = entry.file_name();
        let Some(name) = filename.to_str() else { continue; };
        let migration = name.strip_prefix("history.db.migration-v").is_some_and(|tail| {
            tail.strip_suffix(".bak").or_else(|| tail.strip_suffix(".bak.tmp"))
                .is_some_and(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
        });
        if !migration && !matches!(name, "history.db" | "history.db-wal" | "history.db-shm" | "history.db-journal" | AUDIT) {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|_| "backup_unavailable")?;
        if crate::config::is_redirected(&meta) || (name == AUDIT && !meta.is_dir()) || (name != AUDIT && !meta.is_file()) {
            return Err("backup_unavailable".into());
        }
        if name == AUDIT {
            for pending in fs::read_dir(&path).map_err(|_| "backup_unavailable")? {
                let pending = pending.map_err(|_| "backup_unavailable")?.path();
                let meta = fs::symlink_metadata(&pending).map_err(|_| "backup_unavailable")?;
                if !meta.is_file() || crate::config::is_redirected(&meta) {
                    return Err("backup_unavailable".into());
                }
                bytes = bytes.saturating_add(meta.len());
                paths.push(pending);
            }
        } else {
            bytes = bytes.saturating_add(meta.len());
        }
        if name == "history.db" {
            database = Some(path);
        } else {
            paths.push(path);
        }
    }
    paths.extend(database);
    Ok((bytes, paths))
}

fn read_nonce() -> String {
    format!("{:032x}", rand::random::<u128>())
}

#[derive(Deserialize, Serialize)]
struct ImportPause {
    generation: u64,
    paused: bool,
}

pub(super) fn import_pause(data_dir: &std::path::Path, hub: &str, generation: u64) -> Option<bool> {
    let bytes = fs::read(remote_dir(data_dir, hub).join("history-pause.json")).ok()?;
    let pause: ImportPause = serde_json::from_slice(&bytes).ok()?;
    (pause.generation == generation).then_some(pause.paused)
}

pub(super) fn save_import_pause(data_dir: &std::path::Path, hub: &str, generation: u64, paused: bool) -> Result<(), String> {
    let bytes = serde_json::to_vec(&ImportPause { generation, paused }).map_err(|_| "save_import_state_failed")?;
    atomic_write(&remote_dir(data_dir, hub).join("history-pause.json"), &bytes).map_err(|_| "save_import_state_failed".into())
}

fn import_state_path(data_dir: &std::path::Path, hub_id: &str) -> PathBuf {
    remote_dir(data_dir, hub_id).join(IMPORT_STATE_FILE)
}

pub(super) fn load_import_state(data_dir: &std::path::Path, hub_id: &str) -> Result<Option<HistoryImportState>, String> {
    match fs::read(import_state_path(data_dir, hub_id)) {
        Ok(bytes) => {
            let mut state: HistoryImportState = serde_json::from_slice(&bytes).map_err(|_| "backup_unavailable")?;
            state.confirmed = state.total.min(state.counts.added.saturating_add(state.counts.exists).saturating_add(state.counts.deleted));
            Ok(Some(state))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("backup_unavailable".into()),
    }
}

pub(super) fn save_import_state(
    data_dir: &std::path::Path,
    hub_id: &str,
    state: &HistoryImportState,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    atomic_write(&import_state_path(data_dir, hub_id), &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGINAL: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const PRIVATE: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

    #[test]
    fn receipts_keep_individual_conflicts_and_rejections_and_reject_reordered_ids() {
        let sources = [json!({ "id": ORIGINAL }), json!({ "id": PRIVATE })];
        let body = json!({
            "session_id": "example", "batch_number": 1,
            "counts": { "added": 0, "exists": 0, "deleted": 0, "conflict": 1, "rejected": 1 },
            "items": [
                { "id": ORIGINAL, "status": "conflict", "code": "record_conflict" },
                { "id": PRIVATE, "status": "rejected", "code": "correction_target" }
            ]
        });
        let receipt = Receipt::checked(body.clone(), "example", 1, &sources).unwrap();
        assert_eq!(receipt.items.iter().map(ReceiptItem::category).collect::<Vec<_>>(), ["record_conflict", "correction_target"]);
        assert!(Receipt::checked(body, "example", 1, &[sources[1].clone(), sources[0].clone()]).is_err());
    }

    #[test]
    fn an_oversize_record_leaves_room_to_send_later_records() {
        let large = json!({ "id": ORIGINAL, "body": "x".repeat(800 * 1024) });
        let small = json!({ "id": PRIVATE });
        let records = [large, small];
        assert_eq!(fitting_records(&records, 640 * 1024), 0);
        assert_eq!(fitting_records(&records[1..], 640 * 1024), 1);
        assert_eq!(fitting_records(&records, 4 * 1024 * 1024), 2);
    }

    #[test]
    fn only_a_record_sent_alone_is_reported_as_too_large() {
        let mut state = HistoryImportState::default();
        state.refuse_oversize(ORIGINAL, 25);
        assert_eq!((state.batch_limit, state.page_offset), (Some(12), 0));
        assert!(state.issues.is_empty());
        state.refuse_oversize(ORIGINAL, 1);
        assert_eq!(state.page_offset, 1);
        assert_eq!(state.issues.keys().collect::<Vec<_>>(), [ORIGINAL]);
    }

    #[test]
    fn legacy_journal_retains_withdrawal_mapping_after_protocol_upgrade() {
        let legacy = json!({
            "session_id": "old-session", "snapshot_id": "old", "cursor": null, "next_batch_number": 2,
            "total": 1, "private_count": 0, "confirmed": 1, "counts": { "added": 1, "exists": 0, "deleted": 0, "conflict": 0, "rejected": 0 },
            "finished": true, "change_cursor": 8,
        });
        let parsed: HistoryImportState = serde_json::from_value(legacy).unwrap();
        assert!(!parsed.exclusion_protocol);
        let mut state = parsed;
        state.restart(1, 0);
        assert_eq!(state.withdrawal_sessions.get("old-session"), Some(&8));
        assert!(!state.can_delete());
    }

    #[test]
    fn backup_manifest_includes_migration_and_audit_copies_and_rejects_redirected_paths() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["history.db", "history.db-wal", "history.db.migration-v18.bak", "other-library.db"] {
            fs::write(dir.path().join(name), b"fixture").unwrap();
        }
        let audit = dir.path().join("history.db.audit-pending");
        fs::create_dir(&audit).unwrap();
        fs::write(audit.join("synthetic.enc"), b"audit").unwrap();
        let (bytes, files) = backup_files(dir.path()).unwrap();
        assert_eq!(bytes, 3 * 7 + 5);
        assert_eq!(files.last(), Some(&dir.path().join("history.db")));
        assert!(!files.contains(&dir.path().join("other-library.db")));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path().join("other-library.db"), audit.join("redirected")).unwrap();
            assert!(backup_files(dir.path()).is_err());
        }
    }

    fn exporter(root: &std::path::Path) -> RemoteCoordinator {
        let cli = root.join("hub/src/cli.ts");
        fs::create_dir_all(cli.parent().unwrap()).unwrap();
        fs::write(root.join("history.db"), b"fixture").unwrap();
        fs::write(&cli, format!(r#"
            if (process.argv.includes("--after")) {{
              console.error("snapshot_changed");
              process.exit(1);
            }}
            console.log(JSON.stringify({{ snapshot_id: "new-export", total: 2, private_count: 0,
              records: [{{ id: "{ORIGINAL}" }}, {{ id: "{PRIVATE}" }}], identities: [] }}));
        "#)).unwrap();
        RemoteCoordinator::new(crate::config::AppPaths { data_dir: root.into(), runtime_dir: root.into(), bun_exe: "bun".into() })
    }

    fn pending_batch() -> HistoryImportState {
        HistoryImportState {
            session_id: Some("pending-session".into()), snapshot_id: Some("old-export".into()),
            request_snapshot: Some("pending-snapshot".into()), cursor: Some("old-cursor".into()), total: 2,
            pending_count: Some(1), pending_ids: vec![ORIGINAL.into()], ..HistoryImportState::default()
        }
    }

    #[tokio::test]
    async fn repairing_preserves_the_freeze_date_and_requires_mapping_unverified_ids() {
        let dir = tempfile::tempdir().unwrap();
        let coordinator = exporter(dir.path());
        let hub = "fixture-hub";
        let frozen = "2026-01-02T00:00:00Z".parse().unwrap();
        let mut previous = pending_batch();
        previous.frozen_at = Some(frozen);
        save_import_state(dir.path(), hub, &previous).unwrap();

        coordinator.prepare_history_import(hub, Some(4)).await.unwrap();
        let mut repaired = load_import_state(dir.path(), hub).unwrap().unwrap();
        assert_eq!(repaired.frozen_at, Some(frozen));
        assert_eq!(repaired.unverified_previous_ids, BTreeSet::from([ORIGINAL.into()]));
        assert!(repaired.withdrawal_sessions.contains_key("pending-session"));
        repaired.finished = true;
        let key = crate::device::envelope::DeviceKeyPair::generate();
        let session = DeviceSession::new(dir.path().into(), 5, crate::device::binding::RemoteDeviceLink {
            hub_id: key.hub_id(), hub_pk: key.public_key_base64url(), device_id: "win-dddd5555".into(),
            hub_name: None, role: "admin".into(), addrs: vec![], manual_addr: None,
            last_direct_addr: None, relay: None, frozen: false,
        }, crate::device::envelope::DeviceKeyPair::generate(), None).unwrap();
        assert_eq!(coordinator.reconcile_before_return(&session, &mut repaired).await, Err("reconcile_failed".into()));
        assert!(!repaired.can_delete());
        repaired.record_mapping("new-session", [ORIGINAL.into()]);
        assert!(repaired.can_delete());
    }

    #[tokio::test]
    async fn a_committed_pending_batch_keeps_its_mapping_on_return_and_snapshot_restart() {
        use crate::device::{binding::RemoteDeviceLink, envelope::DeviceKeyPair};
        for returning in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let coordinator = exporter(dir.path());
            let hub = DeviceKeyPair::generate();
            let hub_id = hub.hub_id();
            let hub_pk = hub.public_key_base64url();
            let reply_hub = hub_id.clone();
            let device = DeviceKeyPair::generate();
            let mut changes = 0;
            let (origin, server) = super::super::tests::serve_device(if returning { 7 } else { 4 }, hub, device.public_key_bytes(),
                move |op, body| match op {
                    "history.import.batch" => {
                        assert_eq!(body["seal_empty"], true);
                        (409, json!({ "error": "batch_changed" }))
                    }
                    "history.import.status" => (200, json!({
                        "hub_id": reply_hub, "session_id": "pending-session", "snapshot_id": "pending-snapshot",
                        "next_batch_number": 2, "distill_exclusions": true, "counts": {
                            "added": 1, "exists": 0, "deleted": 0, "conflict": 0, "rejected": 0,
                        },
                    })),
                    "history.import.verify" => {
                        assert_eq!(body["ids"], json!([ORIGINAL]));
                        (200, json!({ "distill_exclusions": true, "items": [{ "id": ORIGINAL, "status": "present" }] }))
                    }
                    "history.import.changes" if changes == 0 => {
                        changes += 1;
                        (409, json!({ "error": "cursor_unknown" }))
                    }
                    "history.import.changes" => (200, json!({
                        "distill_exclusions": true, "changes": [], "cursor": 0, "withdrawal_head": 0, "more": false,
                    })),
                    _ => panic!("unexpected operation {op}"),
                }).await;
            let session = DeviceSession::new(dir.path().into(), 4, RemoteDeviceLink {
                hub_id: hub_id.clone(), hub_pk, device_id: "win-dddd5555".into(), hub_name: None, role: "admin".into(),
                addrs: vec![], manual_addr: None, last_direct_addr: Some(origin), relay: None, frozen: false,
            }, device, None).unwrap();
            let mut state = pending_batch();
            if returning {
                coordinator.reconcile_before_return(&session, &mut state).await.unwrap();
                assert!(state.last_reconciled_at.is_some());
            } else {
                assert!(!coordinator.run_import_step(&session, &hub_id, &mut state).await.unwrap());
            }
            assert_eq!(state.mapped_ids["pending-session"], BTreeSet::from([ORIGINAL.into()]));
            assert!(state.pending_count.is_none());
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn retry_recovers_a_committed_correction_and_its_original_after_fencing() {
        use crate::device::{binding::RemoteDeviceLink, envelope::DeviceKeyPair};
        let dir = tempfile::tempdir().unwrap();
        let coordinator = exporter(dir.path());
        let hub = DeviceKeyPair::generate();
        let hub_id = hub.hub_id();
        let hub_pk = hub.public_key_base64url();
        let device = DeviceKeyPair::generate();
        let reply_hub = hub_id.clone();
        let (origin, server) = super::super::tests::serve_device(6, hub, device.public_key_bytes(), move |op, body| {
            let mut reply = json!({
                "hub_id": reply_hub, "session_id": "retry-session", "snapshot_id": "retry-snapshot", "distill_exclusions": true,
            });
            match op {
                "history.import.begin" => {}
                "history.import.batch" => {
                    assert_eq!(body["seal_empty"], true);
                    return (409, json!({ "error": "batch_changed" }));
                }
                "history.import.status" => {
                    reply["next_batch_number"] = 2.into();
                    reply["counts"] = json!({ "added": 1, "exists": 1, "deleted": 0, "conflict": 0, "rejected": 0 });
                }
                "history.import.verify" => {
                    assert_eq!(body["ids"], json!([ORIGINAL, PRIVATE]));
                    reply["items"] = json!([{ "id": ORIGINAL, "status": "present" }, { "id": PRIVATE, "status": "private" }]);
                }
                "history.import.finish" => reply["finished_at"] = "2026-01-02T00:00:00Z".into(),
                _ => panic!("unexpected operation {op}"),
            }
            (200, reply)
        }).await;
        let session = DeviceSession::new(dir.path().into(), 4, RemoteDeviceLink {
            hub_id: hub_id.clone(), hub_pk, device_id: "win-dddd5555".into(), hub_name: None, role: "admin".into(),
            addrs: vec![], manual_addr: None, last_direct_addr: Some(origin), relay: None, frozen: false,
        }, device, None).unwrap();
        let mut state = HistoryImportState {
            finished: true, total: 2, confirmed: 1, issues: BTreeMap::from([(PRIVATE.into(), "conflict".into())]),
            retry: Some(Retry { id: PRIVATE.into(), snapshot: "old-export".into(), request_snapshot: "retry-snapshot".into(),
                identities: json!([]), session: Some("retry-session".into()), received: false, fencing: true,
                pending_ids: vec![ORIGINAL.into(), PRIVATE.into()] }),
            ..HistoryImportState::default()
        };
        coordinator.retry_step(&session, &hub_id, &mut state).await.unwrap();
        assert!(state.issues.is_empty() && state.retry.is_none());
        assert_eq!(state.confirmed, 2);
        assert_eq!(state.mapped_ids["retry-session"], BTreeSet::from([ORIGINAL.into(), PRIVATE.into()]));
        server.await.unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn withdrawals_resume_after_a_lost_reply_and_erase_text_from_the_frozen_database() {
        use crate::config::AppPaths;
        use crate::device::binding::RemoteDeviceLink;
        use crate::device::envelope::{derive_hub_id, open_request_bytes, seal_response_bytes, DeviceKeyPair, RequestPlaintext};
        use tokio::io::AsyncReadExt;
        let dir = tempfile::tempdir().unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap();
        let runtime = dir.path().join("runtime");
        let cli = runtime.join("hub/src/cli.ts");
        fs::create_dir_all(cli.parent().unwrap()).unwrap();
        let import_path = |name: &str| serde_json::to_string(&root.join(name).to_str().unwrap()).unwrap();
        let helpers = import_path("hub/test/helpers.ts");
        let hub = import_path("hub/src/db.ts");
        let reconcile = import_path("hub/src/history-reconcile.ts");
        let exporter = import_path("hub/src/history-export.ts");
        // Inject an invented key directly so the test process never opens a system secret store.
        let script = format!(r#"
          import {{ HubDB }} from {hub};
          import {{ fixture }} from {helpers};
          import {{ runHistoryReconcile }} from {reconcile};
          import {{ previewHistoryExport }} from {exporter};
          const key = "synthetic-db-key-0123456789";
          const path = process.env.RA_DATA_DIR + "/history.db";
          if (process.argv[2] === "history-reconcile") {{
            await runHistoryReconcile(process.argv.slice(3), () => key);
          }} else if (process.argv[2] === "history-export") {{
            console.log(JSON.stringify(previewHistoryExport(path, key)));
          }} else {{
            const db = new HubDB(path, key);
            if (process.argv[2] === "seed") {{
              if (db.ingest([
                fixture({{id:"{ORIGINAL}", source:"manual.note", body:"Synthetic deletion text"}}),
                fixture({{id:"{PRIVATE}", source:"manual.note", body:"Synthetic private text"}}),
              ]).accepted !== 2) throw new Error("seed");
            }} else {{
              const stillStored = db.db.prepare("SELECT count(*) FROM records WHERE id=? OR body=?").pluck()
                .get("{ORIGINAL}", "Synthetic deletion text");
              const privateRecord = db.effective("{PRIVATE}");
              if (stillStored !== 0 || privateRecord?.sensitivity !== "private" || privateRecord.body !== "Synthetic private text")
                throw new Error("withdrawal missing from the reopened database");
            }}
            db.close();
          }}
        "#);
        fs::write(&cli, script).unwrap();
        let run = |action| {
            std::process::Command::new("bun").arg(&cli).arg(action).env("RA_DATA_DIR", dir.path())
                .env("RA_SECRET_BACKEND", "sealed-file").output().unwrap()
        };
        let seed = run("seed");
        assert!(seed.status.success(), "{}", String::from_utf8_lossy(&seed.stderr));
        let paths = AppPaths { data_dir: dir.path().into(), runtime_dir: runtime, bun_exe: "bun".into() };
        let hub = DeviceKeyPair::generate();
        let hub_id = derive_hub_id(&hub.public_key_bytes());
        let device = DeviceKeyPair::generate();
        let device_public = device.public_key_bytes();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let session = DeviceSession::new(dir.path().into(), 1, RemoteDeviceLink {
            hub_id: hub_id.clone(), hub_pk: hub.public_key_base64url(), device_id: "win-dddd5555".into(),
            hub_name: None, role: "admin".into(), addrs: vec![], manual_addr: None,
            last_direct_addr: Some(origin), relay: None, frozen: false,
        }, device, None).unwrap();
        let server = tokio::spawn(async move {
            let expected = [0, 1, 1, 2];
            let mut next = 0;
            while next < expected.len() {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                let (head, length) = loop {
                    let mut chunk = [0; 4096];
                    let n = socket.read(&mut chunk).await.unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                    let Some(index) = bytes.windows(4).position(|x| x == b"\r\n\r\n") else { continue; };
                    let headers = std::str::from_utf8(&bytes[..index]).unwrap();
                    let length = headers.lines().filter_map(|line| line.split_once(':'))
                        .find(|(key, _)| key.eq_ignore_ascii_case("content-length")).unwrap().1.trim().parse::<usize>().unwrap();
                    if bytes.len() >= index + 4 + length { break (index + 4, length); }
                };
                let envelope = serde_json::from_slice(&bytes[head..head + length]).unwrap();
                let payload = open_request_bytes(&envelope, &hub, Some(&device_public)).unwrap();
                let request: RequestPlaintext = serde_json::from_slice(&payload).unwrap();
                let (status, body) = match request.op.as_str() {
                    "relay" => (200, json!({ "role": "admin", "relay": null })),
                    "history.import.changes" => {
                        assert_eq!(request.body["after"], expected[next]);
                        next += 1;
                        match next {
                            1 => (200, json!({ "changes": [{ "id": ORIGINAL, "kind": "deleted" }], "cursor": 1, "more": true })),
                            2 => (503, json!({ "error": "fixture_interruption" })),
                            3 => (200, json!({ "changes": [{ "id": PRIVATE, "kind": "private" }], "cursor": 2, "more": false })),
                            _ => (200, json!({ "changes": [], "cursor": 2, "more": false })),
                        }
                    }
                    op => panic!("unexpected operation {op}"),
                };
                let mut body = body;
                body["distill_exclusions"] = true.into();
                body["withdrawal_head"] = 2.into();
                let reply = json!({ "status": status, "body": body, "ts": Utc::now().to_rfc3339(), "nonce": request.nonce });
                let sealed = seal_response_bytes(&hub, &device_public, &request.nonce, &serde_json::to_vec(&reply).unwrap(), None).unwrap();
                let sealed = serde_json::to_vec(&sealed).unwrap();
                let header = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", sealed.len());
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(&sealed).await.unwrap();
            }
        });
        let mut state = HistoryImportState {
            session_id: Some("fixture-session".into()), finished: true, ..HistoryImportState::default()
        };
        let coordinator = RemoteCoordinator::new(paths.clone());
        assert!(coordinator.reconcile_sessions(&session, &mut state).await.is_err());
        let mut resumed = load_import_state(dir.path(), &hub_id).unwrap().unwrap();
        assert_eq!(resumed.change_cursor, 1);
        assert!(resumed.last_reconciled_at.is_none());
        drop(coordinator);
        let restarted = RemoteCoordinator::new(paths);
        restarted.reconcile_sessions(&session, &mut resumed).await.unwrap();
        assert_eq!(resumed.change_cursor, 2);
        assert!(resumed.last_reconciled_at.is_some());
        server.await.unwrap();
        let verified = run("verify");
        assert!(verified.status.success(), "{}", String::from_utf8_lossy(&verified.stderr));
    }
}
