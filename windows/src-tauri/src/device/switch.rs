//! Remote backend switch coordinator, resumable history import, backup reconciliation,
//! and local/remote lifecycle switching (`docs/contracts.md` 6.12).

use crate::config::{atomic_write, read_device_id, read_token, AppPaths};
use crate::device::binding::{
    list_retained_remotes, load_device_key, load_relay_token, read_hub_binding, read_remote_link,
    remote_dir, save_device_key, save_relay_token, write_agent_link, write_hub_binding,
    write_remote_link, AgentLink, BindingPhase, HubBinding, RemoteDeviceLink,
};
use crate::device::pairing::{
    computer_name, pair_with_invitation, parse_invitation, PairedChannel, PairedTarget,
    PairingError, ParsedInvitation,
};
use crate::device::projection::ProjectionCache;
use crate::device::session::{DeviceError, DeviceSession, SessionChannel, DIRECT_MAX_BYTES, RELAY_MAX_BYTES};
use crate::hub_supervisor::{configure_no_window, HubSupervisor};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::{watch, Mutex, Notify, RwLock};

const IMPORT_STATE_FILE: &str = "import-state.json";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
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
    pub last_error: Option<String>,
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
            last_error: None,
        }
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
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalBackupSnapshot {
    pub exists: bool,
    pub path: String,
    pub can_delete: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RetainedRemoteSnapshot {
    pub hub_id: String,
    pub hub_name: String,
    pub device_id: String,
    pub frozen: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RemoteBackendSnapshot {
    pub mode: String, // "local" | "remote"
    pub generation: u64,
    pub projection_generation: u64,
    pub binding_error: Option<String>,
    pub hub_id: Option<String>,
    pub hub_name: Option<String>,
    pub device_id: Option<String>,
    pub role: Option<String>,
    pub channel: Option<SessionChannel>,
    pub frozen: bool,
    pub has_relay: bool,
    pub direct_origin: Option<String>,
    pub import: Option<HistoryImportSnapshot>,
    pub local_backup: Option<LocalBackupSnapshot>,
    pub retained: Vec<RetainedRemoteSnapshot>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SwitchPreview {
    pub total: u64,
    pub private_count: u64,
    pub backup_path: String,
    pub paired_devices: Vec<PairedDeviceWarning>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairedDeviceWarning {
    pub id: String,
    pub name: String,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CheckedTarget {
    pub hub_id: String,
    pub hub_name: String,
    pub device_id: String,
    pub role: String,
    pub channel: PairedChannel,
    pub repairing: bool,
}

struct PendingPairing {
    target: PairedTarget,
    repairing: bool,
}

pub struct RemoteCoordinator {
    paths: AppPaths,
    binding: RwLock<HubBinding>,
    binding_error: RwLock<Option<String>>,
    session: RwLock<Option<Arc<DeviceSession>>>,
    projection: RwLock<Option<Arc<ProjectionCache>>>,
    bg_shutdown: Mutex<Option<watch::Sender<bool>>>,
    pending: Mutex<Option<PendingPairing>>,
    import_state: RwLock<Option<HistoryImportState>>,
    import_running: Arc<AtomicBool>,
    import_paused: Arc<AtomicBool>,
    import_wake: Arc<Notify>,
    foreground: Arc<AtomicBool>,
    on_change: RwLock<Option<Arc<dyn Fn() + Send + Sync>>>,
    switch_lock: Mutex<()>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct AudioCleanupRoute {
    pub scope: String,
    pub device: Option<String>,
}

impl RemoteCoordinator {
    pub fn new(paths: AppPaths) -> Self {
        let (binding, binding_error) = match read_hub_binding(&paths.data_dir) {
            Ok(b) => (b, None),
            Err(_) => (HubBinding::local(0), Some("binding_corrupt".to_string())),
        };
        Self {
            paths,
            binding: RwLock::new(binding),
            binding_error: RwLock::new(binding_error),
            session: RwLock::new(None),
            projection: RwLock::new(None),
            bg_shutdown: Mutex::new(None),
            pending: Mutex::new(None),
            import_state: RwLock::new(None),
            import_running: Arc::new(AtomicBool::new(false)),
            import_paused: Arc::new(AtomicBool::new(false)),
            import_wake: Arc::new(Notify::new()),
            foreground: Arc::new(AtomicBool::new(false)),
            on_change: RwLock::new(None),
            switch_lock: Mutex::new(()),
        }
    }

    pub async fn set_on_change(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        *self.on_change.write().await = Some(cb);
    }

    async fn notify_change(&self) {
        if let Some(cb) = self.on_change.read().await.clone() {
            cb();
        }
    }

    pub fn is_remote_on_disk(data_dir: &std::path::Path) -> bool {
        match read_hub_binding(data_dir) {
            Ok(b) => b.active_remote().is_some(),
            // Fail-closed: corrupt binding must never auto-start the local hub.
            Err(_) => true,
        }
    }

    pub async fn is_remote(&self) -> bool {
        self.binding.read().await.active_remote().is_some()
            || self.binding_error.read().await.is_some()
    }

    pub(crate) async fn live_read_binding(&self) -> Option<(u64, bool)> {
        let binding = self.binding.read().await;
        let remote = binding.active_remote().is_some();
        let stable = matches!(binding.phase, BindingPhase::Local | BindingPhase::Committed);
        (stable && self.binding_error.read().await.is_none()).then_some((binding.generation, remote))
    }

    pub async fn session(&self) -> Option<Arc<DeviceSession>> {
        self.session.read().await.clone()
    }

    pub async fn projection(&self) -> Option<Arc<ProjectionCache>> {
        self.projection.read().await.clone()
    }

    pub(crate) async fn viewer_cache_space(&self, reclaim: bool) -> Result<(u64, u64), String> {
        let _lock = self.switch_lock.lock().await;
        let unavailable = "local_space_unavailable";
        if self.binding_error.read().await.as_deref() == Some("binding_corrupt") {
            return Err(unavailable.into());
        }
        let binding = self.binding.read().await;
        let Some(remote) = binding.active_remote() else {
            return Ok((0, 0)); // Local routes read directly from the hub database.
        };
        let result = match self.projection().await {
            Some(cache) => cache.file_space(reclaim).await,
            None => ProjectionCache::inactive_file_space(&self.paths.data_dir, &remote.hub_id, reclaim),
        };
        result.map_err(|_| unavailable.into())
    }

    pub(crate) async fn local_extension_delete_guard(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        let lock = self.switch_lock.lock().await;
        let saved = read_hub_binding(&self.paths.data_dir).map_err(|_| "background_unavailable")?;
        if self.binding_error.read().await.is_some()
            || saved != *self.binding.read().await
            || !matches!(saved.phase, BindingPhase::Local)
        {
            return Err("background_unavailable".into());
        }
        Ok(lock)
    }

    pub(crate) async fn audio_cleanup_route(&self) -> Result<(tokio::sync::MutexGuard<'_, ()>, AudioCleanupRoute), String> {
        let lock = self.switch_lock.lock().await;
        let unavailable = "local_space_unavailable";
        let directory = &self.paths.data_dir;
        let binding = read_hub_binding(directory).map_err(|_| unavailable)?;
        if self.binding_error.read().await.is_some() || binding != *self.binding.read().await {
            return Err(unavailable.into());
        }
        let (hub, device) = match (&binding.phase, binding.active_remote()) {
            (BindingPhase::Committed, Some(remote)) => {
                let link = read_remote_link(directory, &remote.hub_id).map_err(|_| unavailable)?;
                if link.frozen || link.hub_pk != remote.hub_pk { return Err(unavailable.into()); }
                if let Some(session) = self.session().await {
                    if session.is_frozen().await || session.device_id().await != link.device_id {
                        return Err(unavailable.into());
                    }
                }
                (remote.hub_id.as_str(), Some(link.device_id))
            }
            (BindingPhase::Local, None) => {
                let device = directory.join("history.db").is_file().then(|| read_device_id(directory)).flatten();
                ("local", device)
            }
            _ => return Err(unavailable.into()),
        };
        let scope = format!("{}/{}/{}", binding.generation, hub, device.as_deref().unwrap_or_default());
        Ok((lock, AudioCleanupRoute { scope, device }))
    }

    pub async fn set_foreground(&self, visible: bool) {
        self.foreground.store(visible, Ordering::Relaxed);
        if let Some(session) = self.session().await {
            session.set_foreground(visible);
        }
        if let Some(proj) = self.projection().await {
            if !visible {
                proj.clear_memory().await;
            } else {
                proj.wake_sync();
            }
        }
    }

    /// Initialize active remote session & background tasks on app startup if bound to remote.
    pub async fn start_if_remote(self: &Arc<Self>) {
        let _lock = self.switch_lock.lock().await;
        let binding = self.binding.read().await.clone();
        let Some(remote_ref) = binding.active_remote() else {
            return;
        };
        if let Err(err) = self
            .activate_remote_runtime(&remote_ref.hub_id, binding.generation)
            .await
        {
            *self.binding_error.write().await = Some(err);
        }
    }

    pub async fn shutdown(&self) {
        self.stop_remote_runtime().await;
    }

    async fn stop_remote_runtime(&self) {
        if let Some(tx) = self.bg_shutdown.lock().await.take() {
            let _ = tx.send(true);
        }
        self.import_wake.notify_waiters();
        *self.session.write().await = None;
        if let Some(projection) = self.projection.write().await.take() {
            projection.retire().await;
        }
        self.import_running.store(false, Ordering::SeqCst);
    }

    async fn activate_remote_runtime(
        self: &Arc<Self>,
        hub_id: &str,
        generation: u64,
    ) -> Result<(), String> {
        self.stop_remote_runtime().await;
        let link = read_remote_link(&self.paths.data_dir, hub_id)
            .map_err(|_| "remote_link_missing".to_string())?;
        let keys = load_device_key(&self.paths.data_dir, hub_id)
            .map_err(|_| "remote_key_missing".to_string())?;
        let relay_token = load_relay_token(&self.paths.data_dir, hub_id).unwrap_or(None);

        let session = Arc::new(
            DeviceSession::new(
                self.paths.data_dir.clone(),
                generation,
                link,
                keys,
                relay_token,
            )
            .map_err(|_| "remote_session_init_failed".to_string())?,
        );
        session.set_foreground(self.foreground.load(Ordering::Relaxed));

        let projection = Arc::new(ProjectionCache::open(&self.paths.data_dir, hub_id));
        let proj_for_hook = Arc::clone(&projection);
        session
            .set_projection_hook(Arc::new(move |push| {
                let p = Arc::clone(&proj_for_hook);
                tokio::spawn(async move {
                    p.handle_push(push).await;
                });
            }))
            .await;

        let loaded_import = load_import_state(&self.paths.data_dir, hub_id);
        *self.import_state.write().await = loaded_import;
        *self.session.write().await = Some(Arc::clone(&session));
        *self.projection.write().await = Some(Arc::clone(&projection));
        *self.binding_error.write().await = None;

        let (tx, rx) = watch::channel(false);
        *self.bg_shutdown.lock().await = Some(tx);

        // 1. Relay downlink & direct re-probe pump.
        let s1 = Arc::clone(&session);
        let r1 = rx.clone();
        tokio::spawn(async move {
            s1.run_downlink_pump(r1).await;
        });

        // 2. Projection sync loop.
        let p2 = Arc::clone(&projection);
        let s2 = Arc::clone(&session);
        let fg = Arc::clone(&self.foreground);
        let r2 = rx.clone();
        tokio::spawn(async move {
            p2.run_sync_loop(s2, fg, r2).await;
        });

        // 3. Resumable history import loop (runs only if unfinished import state exists).
        let coord = Arc::clone(self);
        let r3 = rx;
        tokio::spawn(async move {
            coord.run_import_loop(r3).await;
        });

        self.notify_change().await;
        Ok(())
    }

    pub async fn snapshot(&self) -> RemoteBackendSnapshot {
        let binding = self.binding.read().await.clone();
        let binding_error = self.binding_error.read().await.clone();
        let active_remote = binding.active_remote();
        let active_hub_id = active_remote.map(|r| r.hub_id.clone());
        let retained = list_retained_remotes(&self.paths.data_dir, active_hub_id.as_deref())
            .into_iter()
            .map(|l| RetainedRemoteSnapshot {
                hub_name: l.hub_name.unwrap_or_else(|| l.hub_id.clone()),
                hub_id: l.hub_id,
                device_id: l.device_id,
                frozen: l.frozen,
            })
            .collect();

        let session = self.session.read().await.clone();
        let (hub_name, device_id, role, channel, frozen, has_relay, direct_origin) =
            if let Some(ref s) = session {
                let link = s.link_snapshot().await;
                (
                    Some(s.hub_name().await),
                    Some(link.device_id),
                    Some(link.role),
                    Some(s.channel().await),
                    link.frozen,
                    link.relay.is_some(),
                    s.direct_origin().await,
                )
            } else if let Some(ref r) = active_remote {
                let link = read_remote_link(&self.paths.data_dir, &r.hub_id).ok();
                (
                    link.as_ref().and_then(|l| l.hub_name.clone()),
                    link.as_ref().map(|l| l.device_id.clone()),
                    link.as_ref().map(|l| l.role.clone()),
                    Some(SessionChannel::Offline),
                    link.as_ref().is_some_and(|l| l.frozen),
                    link.as_ref().is_some_and(|l| l.relay.is_some()),
                    link.as_ref().and_then(|l| l.last_direct_addr.clone()),
                )
            } else {
                (None, None, None, None, false, false, None)
            };

        let import = self.import_state.read().await.as_ref().map(|st| {
            HistoryImportSnapshot {
                active: self.import_running.load(Ordering::Relaxed),
                paused: self.import_paused.load(Ordering::Relaxed),
                finished: st.finished,
                total: st.total,
                private_count: st.private_count,
                confirmed: st.confirmed,
                counts: st.counts.clone(),
                last_error: st.last_error.clone(),
            }
        });

        let local_backup = if active_remote.is_some() {
            let db_path = self.paths.data_dir.join("history.db");
            let exists = db_path.is_file();
            let import_in_flight = import
                .as_ref()
                .is_some_and(|i| !i.finished && i.total > 0);
            let switching_back = binding.phase == BindingPhase::SwitchingBack;
            Some(LocalBackupSnapshot {
                exists,
                path: db_path.display().to_string(),
                can_delete: exists && !import_in_flight && !switching_back,
            })
        } else {
            None
        };

        let projection_generation = match self.projection().await {
            Some(projection) => projection.generation().await,
            None => 0,
        };
        RemoteBackendSnapshot {
            mode: if active_remote.is_some() || binding_error.is_some() {
                "remote".to_string()
            } else {
                "local".to_string()
            },
            generation: binding.generation,
            projection_generation,
            binding_error,
            hub_id: active_hub_id,
            hub_name,
            device_id,
            role,
            channel,
            frozen,
            has_relay,
            direct_origin,
            import,
            local_backup,
            retained,
        }
    }

    pub fn parse_invite(&self, uri: &str) -> Result<ParsedInvitation, String> {
        parse_invitation(uri).map_err(|e| e.code().to_string())
    }

    pub async fn check_connection(
        &self,
        uri: &str,
        manual_addr: Option<String>,
        repairing: bool,
    ) -> Result<CheckedTarget, String> {
        let invitation = parse_invitation(uri).map_err(|e| e.code().to_string())?;
        let expected_hub = if repairing {
            self.binding
                .read()
                .await
                .active_remote()
                .map(|r| r.hub_id.clone())
        } else {
            None
        };
        let target = pair_with_invitation(
            &invitation,
            manual_addr.as_deref(),
            expected_hub.as_deref(),
            &computer_name(),
        )
        .await
        .map_err(|e: PairingError| e.code().to_string())?;

        let checked = CheckedTarget {
            hub_id: target.hub_id.clone(),
            hub_name: target.hub_name.clone(),
            device_id: target.device_id.clone(),
            role: target.role.clone(),
            channel: target.channel.clone(),
            repairing,
        };
        *self.pending.lock().await = Some(PendingPairing { target, repairing });
        Ok(checked)
    }

    pub async fn cancel_pending(&self) {
        let Some(pending) = self.pending.lock().await.take() else {
            return;
        };
        // Best-effort cleanup of the unused paired device on the remote Hub.
        let link = RemoteDeviceLink {
            hub_id: pending.target.hub_id.clone(),
            hub_pk: pending.target.hub_pk.clone(),
            device_id: pending.target.device_id.clone(),
            hub_name: Some(pending.target.hub_name.clone()),
            role: pending.target.role.clone(),
            addrs: pending.target.addrs.clone(),
            manual_addr: pending.target.manual_addr.clone(),
            last_direct_addr: match &pending.target.channel {
                PairedChannel::Direct { origin } => Some(origin.clone()),
                PairedChannel::Relay => None,
            },
            relay: pending.target.relay.as_ref().map(|r| r.metadata()),
            frozen: false,
        };
        let token = pending.target.relay.map(|r| r.token);
        if let Ok(temp_session) = DeviceSession::new(
            self.paths.data_dir.clone(),
            0,
            link,
            pending.target.device_keys,
            token,
        ) {
            let _ = temp_session
                .send(
                    "devices.remove",
                    json!({ "id": pending.target.device_id }),
                    Duration::from_secs(8),
                )
                .await;
        }
    }

    pub async fn switch_preview(&self, local_hub_port: Option<u16>) -> Result<SwitchPreview, String> {
        let db_path = self.paths.data_dir.join("history.db");
        let (total, private_count) = if db_path.is_file() {
            self.run_history_export_preview().await.unwrap_or((0, 0))
        } else {
            (0, 0)
        };

        let mut paired_devices = Vec::new();
        if let (Some(port), Some(token)) = (local_hub_port, read_token(&self.paths.data_dir)) {
            if let Ok(client) = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
            {
                if let Ok(resp) = client
                    .get(format!("http://127.0.0.1:{port}/v1/settings/devices"))
                    .bearer_auth(token)
                    .send()
                    .await
                {
                    if let Ok(val) = resp.json::<Value>().await {
                        if let Some(devices) = val.get("devices").and_then(Value::as_array) {
                            for d in devices {
                                let platform = d.get("platform").and_then(Value::as_str).unwrap_or("");
                                let role = d.get("role").and_then(Value::as_str).unwrap_or("");
                                if role != "agent" && matches!(platform, "android" | "mac" | "windows") {
                                    paired_devices.push(PairedDeviceWarning {
                                        id: d.get("id").and_then(Value::as_str).unwrap_or("").into(),
                                        name: d.get("name").and_then(Value::as_str).unwrap_or("").into(),
                                        platform: platform.into(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(SwitchPreview {
            total,
            private_count,
            backup_path: db_path.display().to_string(),
            paired_devices,
        })
    }

    /// Commit switching from local (or re-pairing a frozen remote) to the pending paired target.
    pub async fn commit_switch(
        self: &Arc<Self>,
        hub: &Arc<HubSupervisor>,
    ) -> Result<RemoteBackendSnapshot, String> {
        let _lock = self.switch_lock.lock().await;
        let pending = self
            .pending
            .lock()
            .await
            .take()
            .ok_or_else(|| "no_pending_pairing".to_string())?;
        let target = pending.target;

        // 1. Stop local Hub so `history.db` is cleanly closed and frozen.
        if !pending.repairing {
            hub.stop_for_remote().await;
        }

        // 2. Persist remote device link and DPAPI-protected keys.
        let link = RemoteDeviceLink {
            hub_id: target.hub_id.clone(),
            hub_pk: target.hub_pk.clone(),
            device_id: target.device_id.clone(),
            hub_name: Some(target.hub_name.clone()),
            role: target.role.clone(),
            addrs: target.addrs.clone(),
            manual_addr: target.manual_addr.clone(),
            last_direct_addr: match &target.channel {
                PairedChannel::Direct { origin } => Some(origin.clone()),
                PairedChannel::Relay => None,
            },
            relay: target.relay.as_ref().map(|r| r.metadata()),
            frozen: false,
        };
        save_device_key(&self.paths.data_dir, &target.hub_id, &target.device_keys)
            .map_err(|_| "save_device_key_failed".to_string())?;
        save_relay_token(
            &self.paths.data_dir,
            &target.hub_id,
            target.relay.as_ref().map(|r| r.token.as_str()),
        )
        .map_err(|_| "save_relay_token_failed".to_string())?;
        write_remote_link(&self.paths.data_dir, &link)
            .map_err(|_| "save_remote_link_failed".to_string())?;

        // 3. Prepare initial history import state if a local DB exists.
        let db_path = self.paths.data_dir.join("history.db");
        if db_path.is_file() {
            let existing = load_import_state(&self.paths.data_dir, &target.hub_id);
            if existing.is_none() || pending.repairing {
                let (total, private_count) =
                    self.run_history_export_preview().await.unwrap_or((0, 0));
                let mut state = existing.unwrap_or_default();
                if pending.repairing {
                    // Re-pairing opens a fresh import session under the new identity; Hub deduplicates.
                    state.session_id = None;
                    state.cursor = None;
                    state.next_batch_number = 1;
                    state.confirmed = 0;
                    state.counts = HistoryImportCounts::default();
                    state.finished = total == 0;
                } else {
                    state.total = total;
                    state.private_count = private_count;
                    state.finished = total == 0;
                }
                let _ = save_import_state(&self.paths.data_dir, &target.hub_id, &state);
            }
        }

        // 4. Commit hub-binding.json atomically.
        let next_gen = self.binding.read().await.generation.saturating_add(1);
        let new_binding =
            HubBinding::remote_committed(next_gen, target.hub_id.clone(), target.hub_pk.clone());
        write_hub_binding(&self.paths.data_dir, &new_binding)
            .map_err(|_| "write_binding_failed".to_string())?;
        *self.binding.write().await = new_binding;

        // 5. Start remote session, projection sync, and import loop.
        self.activate_remote_runtime(&target.hub_id, next_gen).await?;

        // 6. Best-effort remote AI agent enrollment (works over direct or relay).
        if let Some(session) = self.session().await {
            let _ = self.enroll_remote_agent(&session).await;
        }

        Ok(self.snapshot().await)
    }

    pub async fn reconnect_retained(
        self: &Arc<Self>,
        hub_id: &str,
        hub: &Arc<HubSupervisor>,
    ) -> Result<RemoteBackendSnapshot, String> {
        let _lock = self.switch_lock.lock().await;
        let link = read_remote_link(&self.paths.data_dir, hub_id)
            .map_err(|_| "remote_link_missing".to_string())?;
        let keys = load_device_key(&self.paths.data_dir, hub_id)
            .map_err(|_| "remote_key_missing".to_string())?;
        let relay_token = load_relay_token(&self.paths.data_dir, hub_id).unwrap_or(None);

        // Verify live admin access before stopping the local Hub.
        let probe = DeviceSession::new(
            self.paths.data_dir.clone(),
            0,
            link.clone(),
            keys,
            relay_token,
        )
        .map_err(|_| "remote_session_init_failed".to_string())?;
        let check = probe
            .send(
                "status.get",
                json!({ "read_nonce": crate::device::envelope::random_nonce_base64url() }),
                Duration::from_secs(15),
            )
            .await
            .map_err(|e| e.to_string())?;
        if check.status != 200 {
            return Err("device_revoked".to_string());
        }
        // Check we still have admin privileges.
        let admin_check = probe
            .send("devices.list", json!({}), Duration::from_secs(15))
            .await
            .map_err(|e| e.to_string())?;
        if admin_check.status == 403 {
            return Err("requires_admin_invite".to_string());
        }

        hub.stop_for_remote().await;

        let next_gen = self.binding.read().await.generation.saturating_add(1);
        let new_binding =
            HubBinding::remote_committed(next_gen, link.hub_id.clone(), link.hub_pk.clone());
        write_hub_binding(&self.paths.data_dir, &new_binding)
            .map_err(|_| "write_binding_failed".to_string())?;
        *self.binding.write().await = new_binding;

        self.activate_remote_runtime(&link.hub_id, next_gen).await?;
        if let Some(session) = self.session().await {
            let _ = self.enroll_remote_agent(&session).await;
        }
        Ok(self.snapshot().await)
    }

    pub async fn reauthenticate(&self, manual_addr: Option<String>) -> Result<RemoteBackendSnapshot, String> {
        let session = self
            .session()
            .await
            .ok_or_else(|| "not_connected_remote".to_string())?;
        session
            .reauthenticate(manual_addr.as_deref())
            .await
            .map_err(|e| e.to_string())?;
        if let Some(proj) = self.projection().await {
            proj.wake_sync();
        }
        self.import_wake.notify_one();
        self.notify_change().await;
        Ok(self.snapshot().await)
    }

    pub async fn pause_import(&self) -> RemoteBackendSnapshot {
        self.import_paused.store(true, Ordering::SeqCst);
        self.notify_change().await;
        self.snapshot().await
    }

    pub async fn resume_import(&self) -> RemoteBackendSnapshot {
        self.import_paused.store(false, Ordering::SeqCst);
        self.import_wake.notify_one();
        self.notify_change().await;
        self.snapshot().await
    }

    /// Switch back to local Windows Hub after reconciling remote deletions/privacy withdrawals
    /// against the frozen local backup (`docs/contracts.md` 6.12.3).
    pub async fn switch_back_to_local(
        self: &Arc<Self>,
        hub: &Arc<HubSupervisor>,
    ) -> Result<RemoteBackendSnapshot, String> {
        let _lock = self.switch_lock.lock().await;
        let current = self.binding.read().await.clone();
        let remote_ref = current
            .active_remote()
            .cloned()
            .ok_or_else(|| "already_local".to_string())?;

        // Pause import while reconciling.
        self.import_paused.store(true, Ordering::SeqCst);

        // If we imported records from the local backup, reconcile remote deletions & privacy
        // withdrawals BEFORE reopening the local DB. Fail closed if remote is unreachable.
        let db_path = self.paths.data_dir.join("history.db");
        if db_path.is_file() {
            if let Some(mut imp) = load_import_state(&self.paths.data_dir, &remote_ref.hub_id) {
                if let Some(ref session_id) = imp.session_id.clone() {
                    let session = self
                        .session()
                        .await
                        .ok_or_else(|| "reconcile_offline".to_string())?;
                    let switching = HubBinding::remote_switching_back(
                        current.generation,
                        remote_ref.hub_id.clone(),
                        remote_ref.hub_pk.clone(),
                    );
                    let _ = write_hub_binding(&self.paths.data_dir, &switching);
                    *self.binding.write().await = switching;

                    let reconcile_res = self
                        .reconcile_imported_changes(&session, session_id, &mut imp)
                        .await;
                    let _ = save_import_state(&self.paths.data_dir, &remote_ref.hub_id, &imp);
                    if let Err(err) = reconcile_res {
                        // Stay on remote; restore committed phase so user can retry when online.
                        let restored = HubBinding::remote_committed(
                            current.generation,
                            remote_ref.hub_id.clone(),
                            remote_ref.hub_pk.clone(),
                        );
                        let _ = write_hub_binding(&self.paths.data_dir, &restored);
                        *self.binding.write().await = restored;
                        return Err(err);
                    }
                }
            }
        }

        // Clear remote projection cache before leaving remote mode.
        if let Some(proj) = self.projection().await {
            proj.retire().await;
            proj.clear_all().await;
        }
        self.stop_remote_runtime().await;
        *self.import_state.write().await = None;

        // Atomically switch binding back to local and restart local Hub.
        let next_gen = current.generation.saturating_add(1);
        let local_binding = HubBinding::local(next_gen);
        write_hub_binding(&self.paths.data_dir, &local_binding)
            .map_err(|_| "write_binding_failed".to_string())?;
        *self.binding.write().await = local_binding;
        *self.binding_error.write().await = None;

        hub.resume_local().await;
        self.notify_change().await;
        Ok(self.snapshot().await)
    }

    pub async fn delete_local_backup(&self) -> Result<RemoteBackendSnapshot, String> {
        let _lock = self.switch_lock.lock().await;
        let binding = self.binding.read().await.clone();
        if binding.active_remote().is_none() || binding.phase == BindingPhase::SwitchingBack {
            return Err("cannot_delete_backup".to_string());
        }
        if let Some(ref st) = *self.import_state.read().await {
            if !st.finished && st.total > 0 {
                return Err("import_in_progress".to_string());
            }
        }
        let db_path = self.paths.data_dir.join("history.db");
        if db_path.is_file() {
            fs::remove_file(&db_path).map_err(|_| "delete_backup_failed".to_string())?;
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            let sidecar = self.paths.data_dir.join(format!("history.db{suffix}"));
            let _ = fs::remove_file(sidecar);
        }
        self.notify_change().await;
        Ok(self.snapshot().await)
    }

    /// Enroll remote AI agent identity using Hub CLI's DPAPI-backed `agent-key-prepare`
    /// so the private key stays inside `secrets.enc` and `agent-cli` reads it natively.
    pub async fn enroll_remote_agent(&self, session: &DeviceSession) -> Result<(), String> {
        let hub_id = session.hub_id().await;
        let hub_pk = session.hub_pk().await;
        let mut cmd = Command::new(&self.paths.bun_exe);
        configure_no_window(&mut cmd);
        cmd.arg(self.paths.hub_cli())
            .arg("agent-key-prepare")
            .arg("--data-dir")
            .arg(&self.paths.data_dir)
            .arg("--hub-id")
            .arg(&hub_id)
            .env("RA_DATA_DIR", &self.paths.data_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let out = cmd
            .output()
            .await
            .map_err(|_| "agent_key_prepare_failed".to_string())?;
        if !out.status.success() {
            return Err("agent_key_prepare_failed".to_string());
        }
        let parsed: Value =
            serde_json::from_slice(&out.stdout).map_err(|_| "agent_key_prepare_failed".to_string())?;
        let agent_pk = parsed
            .get("public_key")
            .and_then(Value::as_str)
            .ok_or_else(|| "agent_key_prepare_failed".to_string())?;

        let reply = session
            .send(
                "agent.enroll",
                json!({ "agent_pk": agent_pk }),
                Duration::from_secs(20),
            )
            .await
            .map_err(|e| e.to_string())?;
        if reply.status != 200 {
            return Err("agent_enroll_failed".to_string());
        }
        let agent_device_id = reply
            .body
            .get("device_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "agent_enroll_failed".to_string())?;
        let link_meta = session.link_snapshot().await;
        let address = session
            .direct_origin()
            .await
            .or_else(|| link_meta.candidate_direct_addrs().into_iter().next())
            .ok_or_else(|| "agent_needs_direct_address".to_string())?;

        write_agent_link(
            &self.paths.data_dir,
            &AgentLink {
                hub_id,
                hub_pk,
                device_id: agent_device_id.to_string(),
                address,
            },
        )
        .map_err(|_| "write_agent_link_failed".to_string())?;
        Ok(())
    }

    async fn run_history_export_preview(&self) -> Result<(u64, u64), String> {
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
        let out = cmd
            .output()
            .await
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

    async fn run_history_export_page(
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
            .stderr(Stdio::null());
        let out = cmd
            .output()
            .await
            .map_err(|_| "history_export_failed".to_string())?;
        if !out.status.success() {
            return Err("history_export_failed".to_string());
        }
        serde_json::from_slice(&out.stdout).map_err(|_| "history_export_failed".to_string())
    }

    async fn reconcile_imported_changes(
        &self,
        session: &DeviceSession,
        session_id: &str,
        imp: &mut HistoryImportState,
    ) -> Result<(), String> {
        loop {
            let reply = session
                .send(
                    "history.import.changes",
                    json!({
                        "session_id": session_id,
                        "after": imp.change_cursor,
                        "withdrawal_only": true,
                    }),
                    Duration::from_secs(25),
                )
                .await
                .map_err(|_| "reconcile_offline".to_string())?;
            if reply.status != 200 {
                return Err("reconcile_failed".to_string());
            }
            let changes = reply
                .body
                .get("changes")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let next_cursor = reply
                .body
                .get("cursor")
                .and_then(Value::as_u64)
                .unwrap_or(imp.change_cursor);
            let more = reply
                .body
                .get("more")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            if !changes.is_empty() {
                let mut cmd = Command::new(&self.paths.bun_exe);
                configure_no_window(&mut cmd);
                cmd.arg(self.paths.hub_cli())
                    .arg("history-reconcile")
                    .arg("--data-dir")
                    .arg(&self.paths.data_dir)
                    .env("RA_DATA_DIR", &self.paths.data_dir)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null());
                let mut child = cmd
                    .spawn()
                    .map_err(|_| "reconcile_failed".to_string())?;
                if let Some(mut stdin) = child.stdin.take() {
                    let payload = json!({ "changes": changes }).to_string();
                    stdin
                        .write_all(payload.as_bytes())
                        .await
                        .map_err(|_| "reconcile_failed".to_string())?;
                }
                let out = child
                    .wait_with_output()
                    .await
                    .map_err(|_| "reconcile_failed".to_string())?;
                if !out.status.success() {
                    return Err("reconcile_failed".to_string());
                }
            }

            imp.change_cursor = next_cursor;
            if !more {
                break;
            }
        }
        Ok(())
    }

    async fn run_import_loop(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        loop {
            if *shutdown.borrow() {
                self.import_running.store(false, Ordering::SeqCst);
                return;
            }
            let session = match self.session().await {
                Some(s) => s,
                None => {
                    self.import_running.store(false, Ordering::SeqCst);
                    return;
                }
            };
            let hub_id = session.hub_id().await;
            let state = match self.import_state.read().await.clone() {
                Some(s) if !s.finished && s.total > 0 => s,
                _ => {
                    self.import_running.store(false, Ordering::SeqCst);
                    return;
                }
            };

            if self.import_paused.load(Ordering::SeqCst) || session.is_frozen().await {
                self.import_running.store(false, Ordering::SeqCst);
                tokio::select! {
                    _ = self.import_wake.notified() => continue,
                    _ = tokio::time::sleep(Duration::from_secs(15)) => continue,
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() { return; }
                    }
                }
            }

            self.import_running.store(true, Ordering::SeqCst);
            let mut next_state = state;
            let step = self.run_import_step(&session, &hub_id, &mut next_state).await;
            match step {
                Ok(done) => {
                    next_state.last_error = None;
                    let _ = save_import_state(&self.paths.data_dir, &hub_id, &next_state);
                    *self.import_state.write().await = Some(next_state);
                    self.notify_change().await;
                    if done {
                        self.import_running.store(false, Ordering::SeqCst);
                        if let Some(proj) = self.projection().await {
                            proj.wake_sync();
                        }
                        return;
                    }
                }
                Err(err) => {
                    next_state.last_error = Some(err);
                    let _ = save_import_state(&self.paths.data_dir, &hub_id, &next_state);
                    *self.import_state.write().await = Some(next_state);
                    self.import_running.store(false, Ordering::SeqCst);
                    self.notify_change().await;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(30)) => {}
                        _ = self.import_wake.notified() => {}
                        changed = shutdown.changed() => {
                            if changed.is_err() || *shutdown.borrow() { return; }
                        }
                    }
                }
            }
        }
    }

    async fn run_import_step(
        &self,
        session: &DeviceSession,
        hub_id: &str,
        state: &mut HistoryImportState,
    ) -> Result<bool, String> {
        let limit = if session.is_direct().await { 100 } else { 25 };
        let page = self
            .run_history_export_page(state.cursor.as_deref(), limit)
            .await?;
        let snapshot_id = page
            .get("snapshot_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "history_export_failed".to_string())?
            .to_string();
        let identities = page
            .get("identities")
            .cloned()
            .unwrap_or_else(|| json!([]));
        let total = page.get("total").and_then(Value::as_u64).unwrap_or(state.total);
        let private_count = page
            .get("private_count")
            .and_then(Value::as_u64)
            .unwrap_or(state.private_count);
        state.total = total;
        state.private_count = private_count;

        // Open or resume remote import session.
        if state.session_id.is_none() {
            let reply = session
                .send(
                    "history.import.begin",
                    json!({
                        "hub_id": hub_id,
                        "snapshot_id": snapshot_id,
                        "identities": identities,
                    }),
                    Duration::from_secs(25),
                )
                .await
                .map_err(|e: DeviceError| e.to_string())?;
            if reply.status != 200 {
                return Err("import_begin_failed".to_string());
            }
            state.session_id = reply
                .body
                .get("session_id")
                .and_then(Value::as_str)
                .map(str::to_string);
            state.snapshot_id = Some(snapshot_id);
            if let Some(nb) = reply.body.get("next_batch_number").and_then(Value::as_u64) {
                state.next_batch_number = nb;
            }
        }

        let session_id = state
            .session_id
            .clone()
            .ok_or_else(|| "import_begin_failed".to_string())?;
        let records = page
            .get("records")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let next_cursor = page
            .get("next_cursor")
            .and_then(Value::as_str)
            .map(str::to_string);

        // Respect direct (4 MiB) / relay (640 KiB) batch byte cap.
        let max_bytes = if session.is_direct().await {
            DIRECT_MAX_BYTES - 64 * 1024
        } else {
            RELAY_MAX_BYTES - 64 * 1024
        };
        let mut idx = 0usize;
        while idx < records.len() {
            let mut chunk = Vec::new();
            let mut bytes = 128usize;
            while idx < records.len() && chunk.len() < 200 {
                let rec_len = serde_json::to_vec(&records[idx])
                    .map(|v| v.len())
                    .unwrap_or(0);
                if !chunk.is_empty() && bytes + rec_len > max_bytes {
                    break;
                }
                bytes += rec_len + 2;
                chunk.push(records[idx].clone());
                idx += 1;
            }
            let reply = session
                .send(
                    "history.import.batch",
                    json!({
                        "session_id": session_id,
                        "batch_number": state.next_batch_number,
                        "records": chunk,
                    }),
                    Duration::from_secs(30),
                )
                .await
                .map_err(|e| e.to_string())?;
            if reply.status != 200 {
                return Err("import_batch_failed".to_string());
            }
            if let Some(c) = reply.body.get("counts") {
                state.counts.added += c.get("added").and_then(Value::as_u64).unwrap_or(0);
                state.counts.exists += c.get("exists").and_then(Value::as_u64).unwrap_or(0);
                state.counts.deleted += c.get("deleted").and_then(Value::as_u64).unwrap_or(0);
                state.counts.conflict += c.get("conflict").and_then(Value::as_u64).unwrap_or(0);
                state.counts.rejected += c.get("rejected").and_then(Value::as_u64).unwrap_or(0);
            }
            state.confirmed += chunk.len() as u64;
            state.next_batch_number += 1;
        }

        state.cursor = next_cursor;
        if state.cursor.is_none() {
            let finish = session
                .send(
                    "history.import.finish",
                    json!({ "session_id": session_id }),
                    Duration::from_secs(25),
                )
                .await
                .map_err(|e| e.to_string())?;
            if finish.status != 200 {
                return Err("import_finish_failed".to_string());
            }
            state.finished = true;
            return Ok(true);
        }
        Ok(false)
    }
}

fn import_state_path(data_dir: &std::path::Path, hub_id: &str) -> PathBuf {
    remote_dir(data_dir, hub_id).join(IMPORT_STATE_FILE)
}

fn load_import_state(data_dir: &std::path::Path, hub_id: &str) -> Option<HistoryImportState> {
    let text = fs::read_to_string(import_state_path(data_dir, hub_id)).ok()?;
    serde_json::from_str(&text).ok()
}

fn save_import_state(
    data_dir: &std::path::Path,
    hub_id: &str,
    state: &HistoryImportState,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    atomic_write(&import_state_path(data_dir, hub_id), &bytes)
}
