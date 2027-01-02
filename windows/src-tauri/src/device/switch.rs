//! Remote backend switch coordinator, resumable history import, backup reconciliation,
//! and local/remote lifecycle switching (`docs/contracts.md` 6.12).

use crate::config::{read_device_id, read_token, AppPaths};
use crate::device::binding::{
    list_retained_remotes, load_device_key, load_relay_token, read_hub_binding, read_remote_link,
    write_hub_binding, write_remote_link, BindingPhase, HubBinding,
};
use crate::device::pairing::{
    computer_name, normalize_origin, pair_with_key, parse_invitation, PairedChannel,
    PairingError, ParsedInvitation,
};
use crate::device::projection::ProjectionCache;
use crate::device::session::{DeviceError, DeviceSession, SessionChannel};
use super::envelope::DeviceKeyPair;
use super::switch_checkpoint::{PairRequest, PreparedPairing, SwitchCheckpoint, UnfinishedPairing};
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use crate::hub_supervisor::{configure_no_window, HubSupervisor};
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::{watch, Mutex, Notify, RwLock};

#[path = "history_import.rs"]
mod history_import;
#[path = "linked_recordings.rs"]
mod linked_recordings;
use history_import::{import_pause, load_import_state, save_import_pause, save_import_state, HistoryImportSnapshot, HistoryImportState, HistoryIssue, backup_files};

/// Present while a return has no library to go back to. The local backend creates a new one to prove that it can write;
/// if the return is undone, that library goes too, or the next return would take it for a kept one and refuse.
const EMPTY_RETURN_FILE: &str = "return-empty";

/// The library a failed return to an empty backup created. Only while the local Hub is stopped.
fn remove_empty_return(dir: &std::path::Path) -> Result<(), String> {
    if dir.join(EMPTY_RETURN_FILE).exists() {
        for suffix in ["", "-journal", "-wal", "-shm"] {
            remove_if_present(&dir.join(format!("history.db{suffix}"))).map_err(|_| "switch_recovery_failed")?;
        }
        remove_if_present(&dir.join(EMPTY_RETURN_FILE)).map_err(|_| "switch_recovery_failed")?;
    }
    Ok(())
}

fn remove_if_present(path: &std::path::Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
#[derive(Debug, Clone, Serialize)]
pub struct LocalBackupSnapshot {
    pub exists: bool,
    pub path: String,
    pub can_delete: bool,
    pub frozen_at: Option<DateTime<Utc>>,
    pub bytes: Option<u64>,
    pub private_count: Option<u64>,
    pub unuploaded_count: Option<u64>,
    pub last_reconciled_at: Option<DateTime<Utc>>,
    pub delete_block: Option<&'static str>,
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
    pub projection_withdrawal: Option<super::projection::Withdrawal>,
    pub binding_error: Option<String>,
    pub hub_id: Option<String>,
    pub hub_name: Option<String>,
    pub device_id: Option<String>,
    pub role: Option<String>,
    pub channel: Option<SessionChannel>,
    pub frozen: bool,
    pub has_relay: bool,
    pub direct_origin: Option<String>,
    pub agent_needs_direct: bool,
    pub import: Option<HistoryImportSnapshot>,
    pub local_backup: Option<LocalBackupSnapshot>,
    pub retained: Vec<RetainedRemoteSnapshot>,
    pub recovery: Option<&'static str>,
    pub prepared: Option<CheckedTarget>,
    pub can_cancel_repair: bool,
    pub awaiting_pairing: bool,
    /// A switch, a return or a recovery is running right now.
    pub switching: bool,
    pub unfinished_pairing: bool,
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

impl From<&PreparedPairing> for CheckedTarget {
    fn from(pairing: &PreparedPairing) -> Self {
        Self {
            hub_id: pairing.link.hub_id.clone(),
            hub_name: pairing.link.hub_name.clone().unwrap_or_else(|| pairing.link.hub_id.clone()),
            device_id: pairing.link.device_id.clone(),
            role: pairing.link.role.clone(),
            channel: pairing.channel.clone(),
            repairing: pairing.repairing,
        }
    }
}

pub struct RemoteCoordinator {
    paths: AppPaths,
    binding: RwLock<HubBinding>,
    binding_error: RwLock<Option<String>>,
    session: RwLock<Option<Arc<DeviceSession>>>,
    projection: RwLock<Option<Arc<ProjectionCache>>>,
    bg_shutdown: Mutex<Option<watch::Sender<bool>>>,
    linked_recordings: Mutex<watch::Sender<()>>,
    import_state: RwLock<Option<HistoryImportState>>,
    import_running: Arc<AtomicBool>,
    awaiting_pairing: AtomicBool,
    switching: AtomicBool,
    import_wake: Arc<Notify>,
    foreground: Arc<AtomicBool>,
    on_change: RwLock<Option<Arc<dyn Fn() + Send + Sync>>>,
    switch_lock: Mutex<()>,
    import_step_lock: Mutex<()>,
    audio_jobs: RwLock<()>,
    plugin_jobs: RwLock<()>,
    uploader: std::sync::OnceLock<std::sync::Weak<crate::uploader::Uploader>>,
    audio: std::sync::OnceLock<std::sync::Weak<crate::audio::AudioService>>,
}

struct AudioHandoff<'a> {
    _worker: Option<crate::transcribe::launcher::WorkerLock>,
    _jobs: tokio::sync::RwLockWriteGuard<'a, ()>,
    _capture: Option<crate::audio::CaptureHandoff>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct AudioCleanupRoute {
    pub scope: String,
    pub device: Option<String>,
}

pub(crate) struct WriteHandoff<'a> {
    _plugins: tokio::sync::RwLockWriteGuard<'a, ()>,
    _audio: AudioHandoff<'a>,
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
            linked_recordings: Mutex::new(watch::Sender::new(())),
            import_state: RwLock::new(None),
            import_running: Arc::new(AtomicBool::new(false)),
            awaiting_pairing: AtomicBool::new(false),
            switching: AtomicBool::new(false),
            import_wake: Arc::new(Notify::new()),
            foreground: Arc::new(AtomicBool::new(false)),
            on_change: RwLock::new(None),
            switch_lock: Mutex::new(()),
            import_step_lock: Mutex::new(()),
            audio_jobs: RwLock::new(()),
            plugin_jobs: RwLock::new(()),
            uploader: std::sync::OnceLock::new(),
            audio: std::sync::OnceLock::new(),
        }
    }

    pub(crate) fn attach_audio(&self, audio: &Arc<crate::audio::AudioService>) {
        let _ = self.audio.set(Arc::downgrade(audio));
    }

    pub(crate) fn attach_uploader(&self, uploader: &Arc<crate::uploader::Uploader>) {
        let _ = self.uploader.set(Arc::downgrade(uploader));
    }

    pub(crate) fn try_plugin_job(&self) -> Option<tokio::sync::RwLockReadGuard<'_, ()>> {
        self.plugin_jobs.try_read().ok()
    }

    pub(crate) fn wait_for_plugin_job(&self) -> tokio::sync::RwLockReadGuard<'_, ()> {
        self.plugin_jobs.blocking_read()
    }

    async fn settle_workers(&self, next: &HubBinding) -> Result<WriteHandoff<'_>, String> {
        let plugins = tokio::time::timeout(Duration::from_secs(30), self.plugin_jobs.write())
            .await.map_err(|_| "requests_still_pending")?;
        let audio = self.settle_audio(next).await?;
        Ok(WriteHandoff { _plugins: plugins, _audio: audio })
    }

    pub(crate) async fn settle_local_workers(&self) -> Result<WriteHandoff<'_>, String> {
        let binding = self.binding.read().await.clone();
        self.settle_workers(&binding).await
    }

    pub(crate) fn audio_can_start(dir: &std::path::Path) -> bool {
        !SwitchCheckpoint::exists(dir)
            && read_hub_binding(dir).is_ok_and(|binding| binding.phase != BindingPhase::SwitchingBack)
    }

    pub(crate) fn try_audio_job(&self) -> Option<tokio::sync::RwLockReadGuard<'_, ()>> {
        self.audio_jobs.try_read().ok()
    }

    async fn settle_audio(&self, next: &HubBinding) -> Result<AudioHandoff<'_>, String> {
        let busy = "requests_still_pending";
        let jobs = tokio::time::timeout(Duration::from_secs(30), self.audio_jobs.write()).await.map_err(|_| busy)?;
        let audio = self.audio.get().and_then(std::sync::Weak::upgrade);
        let dir = &self.paths.data_dir;
        let (capture, worker) = if let Some(audio) = audio {
            let worker = crate::transcribe::launcher::WorkerLock::try_acquire(dir).map_err(|_| busy)?.ok_or(busy)?;
            let capture = audio.settle_for_switch().await?;
            let target = crate::audio::AudioStore::root_for(dir, next);
            if let Some(store) = crate::audio::AudioStore::open_existing_at(dir, target).map_err(|_| busy)? {
                let now = Utc::now().timestamp_millis() as f64 / 1000.0;
                store.recover_interrupted(now).map_err(|_| busy)?;
            }
            (Some(capture), Some(worker))
        } else {
            (None, None)
        };
        Ok(AudioHandoff { _capture: capture, _worker: worker, _jobs: jobs })
    }

    pub async fn set_on_change(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        *self.on_change.write().await = Some(cb);
    }

    async fn notify_change(&self) {
        if let Some(cb) = self.on_change.read().await.clone() {
            cb();
        }
    }

    /// One switch at a time. The steps it leaves on disk meanwhile are no interrupted switch.
    async fn exclusively(&self, operation: impl std::future::Future<Output = Result<(), String>>) -> Result<RemoteBackendSnapshot, String> {
        if self.switching.load(Ordering::SeqCst) {
            return Err("switch_write_paused".into());
        }
        let _lock = self.switch_lock.lock().await;
        self.switching.store(true, Ordering::SeqCst);
        self.cancel_linked_recordings().await;
        self.notify_change().await;
        let result = operation.await;
        self.switching.store(false, Ordering::SeqCst);
        self.notify_change().await;
        result?;
        Ok(self.snapshot().await)
    }

    pub fn is_remote_on_disk(data_dir: &std::path::Path) -> bool {
        if SwitchCheckpoint::exists(data_dir) {
            return true;
        }
        match read_hub_binding(data_dir) {
            Ok(b) => b.active_remote().is_some(),
            // Fail-closed: corrupt binding must never auto-start the local hub.
            Err(_) => true,
        }
    }

    pub async fn is_remote(&self) -> bool {
        SwitchCheckpoint::exists(&self.paths.data_dir) || self.binding.read().await.active_remote().is_some()
            || self.binding_error.read().await.is_some()
    }

    pub(crate) async fn live_read_binding(&self) -> Option<(u64, bool)> {
        let binding = self.binding.read().await;
        let remote = binding.active_remote().is_some();
        let stable = matches!(binding.phase, BindingPhase::Local | BindingPhase::Committed);
        (stable && !SwitchCheckpoint::exists(&self.paths.data_dir) && self.binding_error.read().await.is_none()).then_some((binding.generation, remote))
    }

    pub async fn session(&self) -> Option<Arc<DeviceSession>> {
        if self.binding.read().await.phase != BindingPhase::Committed || SwitchCheckpoint::exists(&self.paths.data_dir) {
            return None;
        }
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

    pub(crate) async fn local_maintenance_guard(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        let lock = self.switch_lock.lock().await;
        let saved = read_hub_binding(&self.paths.data_dir).map_err(|_| "background_unavailable")?;
        if SwitchCheckpoint::exists(&self.paths.data_dir) || self.binding_error.read().await.is_some()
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
        if SwitchCheckpoint::exists(directory) || self.binding_error.read().await.is_some() || binding != *self.binding.read().await {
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

    /// Runs once when Tacit starts. An interrupted switch is finished and an interrupted return undone, as on the Mac.
    /// If that is not possible yet, the page keeps showing the state with its buttons.
    pub async fn start(self: &Arc<Self>, hub: &Arc<HubSupervisor>) {
        let dir = &self.paths.data_dir;
        PairRequest::clear_expired(dir);
        let phase = self.binding.read().await.phase.clone();
        if SwitchCheckpoint::exists(dir) {
            let _ = self.recover_at_start(hub).await;
        } else if phase == BindingPhase::SwitchingBack {
            let _ = self.cancel_return().await;
        } else {
            if phase == BindingPhase::Local {
                let _ = remove_if_present(&dir.join(EMPTY_RETURN_FILE));
                // A return that was cut off right after the binding changed left its copies for reading.
                for link in list_retained_remotes(dir, None) {
                    let _ = ProjectionCache::inactive_file_space(dir, &link.hub_id, true);
                }
            } else {
                // A failed empty return could not remove its new library while the local Hub was still starting.
                // Nothing runs the local Hub yet.
                let _ = remove_empty_return(dir);
            }
            self.start_if_remote().await;
        }
    }

    /// Initialize active remote session & background tasks on app startup if bound to remote.
    pub async fn start_if_remote(self: &Arc<Self>) {
        let _lock = self.switch_lock.lock().await;
        let binding = self.binding.read().await.clone();
        if SwitchCheckpoint::exists(&self.paths.data_dir) || binding.phase == BindingPhase::SwitchingBack {
            return;
        }
        let Some(remote_ref) = binding.active_remote() else {
            return;
        };
        if let Err(err) = self.activate_remote_runtime(&remote_ref.hub_id, binding.generation).await {
            *self.binding_error.write().await = Some(err);
        } else if crate::device::session::read_enrolled_agent(&self.paths.data_dir, &remote_ref.hub_id, &remote_ref.hub_pk).is_none() {
            // The app can be interrupted after the binding is published and before enrollment.
            let coordinator = Arc::clone(self);
            tokio::spawn(async move {
                let _switch = coordinator.switch_lock.lock().await;
                if let Some(session) = coordinator.session().await {
                    if session.generation() == binding.generation && !session.is_frozen().await {
                        let _ = coordinator.enroll_remote_agent(&session).await;
                    }
                }
            });
        }
    }

    pub async fn shutdown(&self) {
        self.stop_remote_runtime(true).await;
    }

    async fn stop_remote_runtime(&self, shutting_down: bool) {
        if let Some(tx) = self.bg_shutdown.lock().await.take() {
            let _ = tx.send(true);
        }
        self.import_wake.notify_waiters();
        if let Some(session) = self.session.write().await.take() {
            session.retire().await;
        }
        self.cancel_linked_recordings().await;
        if let Some(projection) = self.projection.write().await.take() {
            projection.retire(shutting_down).await;
        }
        self.import_running.store(false, Ordering::SeqCst);
    }

    async fn activate_remote_runtime(
        self: &Arc<Self>,
        hub_id: &str,
        generation: u64,
    ) -> Result<(), String> {
        self.stop_remote_runtime(false).await;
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
        projection.bind_history(&session.device_id().await).await;
        session.attach_sync_cache(Arc::clone(&projection)).await;
        let proj_for_hook = Arc::clone(&projection);
        session
            .set_projection_hook(Arc::new(move |push| {
                let p = Arc::clone(&proj_for_hook);
                tokio::spawn(async move {
                    p.handle_push(push).await;
                });
            }))
            .await;

        let mut loaded_import = load_import_state(&self.paths.data_dir, hub_id)?;
        if loaded_import.is_none() && self.paths.data_dir.join("history.db").is_file() {
            self.prepare_history_import(hub_id, None).await?;
            loaded_import = load_import_state(&self.paths.data_dir, hub_id)?;
        }
        if let Some(state) = loaded_import
            .as_mut()
            .filter(|state| !state.exclusion_protocol)
        {
            self.preserve_pending_ids(state).await?;
            state.restart(state.total, state.private_count);
            save_import_state(&self.paths.data_dir, hub_id, state)
                .map_err(|_| "save_import_state_failed".to_string())?;
        }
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

        let sync_session = Arc::clone(&session);
        let sync_shutdown = rx.clone();
        tokio::spawn(async move {
            sync_session.run_sync_text(sync_shutdown).await;
        });

        tokio::spawn(Arc::clone(self).run_linked_recordings(Arc::clone(&session), rx.clone()));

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
        let checkpoint = SwitchCheckpoint::load(&self.paths.data_dir).ok().flatten();
        let can_cancel_repair = checkpoint.as_ref().is_some_and(|saved|
            saved.pairing.as_ref().is_some_and(|pairing| pairing.repairing)
                && !saved.installing && saved.previous == binding);
        let switching = self.switching.load(Ordering::SeqCst);
        let interrupted = if SwitchCheckpoint::exists(&self.paths.data_dir) {
            Some(if checkpoint.as_ref().and_then(|saved| saved.pairing.as_ref()).is_some_and(|pairing| pairing.repairing) {
                "repair"
            } else {
                "switch"
            })
        } else if binding.phase == BindingPhase::SwitchingBack {
            Some("return")
        } else {
            None
        };
        let recovery = interrupted.filter(|_| !switching);
        let prepared = if interrupted.is_none() {
            PreparedPairing::load(&self.paths.data_dir).ok().flatten()
                .filter(|pairing| !pairing.expired())
                .as_ref().map(CheckedTarget::from)
        } else {
            None
        };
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
                    if interrupted.is_none() { Some(s.channel().await) } else { Some(SessionChannel::Offline) },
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
                paused: !st.finished && active_remote.and_then(|remote| import_pause(&self.paths.data_dir, &remote.hub_id, binding.generation))
                    .unwrap_or(st.paused),
                finished: st.finished,
                total: st.total,
                private_count: st.private_count,
                confirmed: st.confirmed,
                counts: st.counts.clone(),
                last_error: st.last_error.clone(),
                issues: st.issues.iter().map(|(id, category)| HistoryIssue { id: id.clone(), category: category.clone() }).collect(),
                retry_pending: st.retry_pending(),
            }
        });

        let local_backup = if active_remote.is_some() {
            let db_path = self.paths.data_dir.join("history.db");
            let exists = db_path.is_file();
            let state = self.import_state.read().await;
            let busy = self.import_step_lock.try_lock().is_err();
            let delete_block = if binding.phase == BindingPhase::SwitchingBack {
                Some("returning")
            } else if busy || interrupted.is_some() {
                Some("busy")
            } else if state.as_ref().is_some_and(|state| state.pending_count.is_some() || state.retry_pending()) {
                Some("pending_receipt")
            } else if state.as_ref().is_none_or(|state| !state.can_delete()) {
                Some("import_in_progress")
            } else {
                None
            };
            let size = backup_files(&self.paths.data_dir).ok().map(|(size, _)| size);
            Some(LocalBackupSnapshot {
                exists,
                path: db_path.display().to_string(),
                can_delete: exists && size.is_some() && delete_block.is_none(),
                bytes: size,
                frozen_at: state.as_ref().and_then(|state| state.frozen_at).or_else(|| {
                    fs::symlink_metadata(self.paths.data_dir.join("hub-binding.json")).ok()?.modified().ok().map(DateTime::from)
                }),
                private_count: state.as_ref().map(|state| state.backup_private_count.unwrap_or(state.private_count)),
                unuploaded_count: state.as_ref().map(|state| state.total.saturating_sub(state.confirmed)),
                last_reconciled_at: state.as_ref().and_then(|state| state.last_reconciled_at),
                delete_block,
            })
        } else {
            None
        };

        let (projection_generation, projection_withdrawal) = match self.projection().await {
            Some(projection) => projection.reader_revision().await,
            None => (0, None),
        };
        let agent_needs_direct = match (&channel, active_remote) {
            (Some(SessionChannel::Direct { origin }), Some(remote)) =>
                crate::device::session::read_enrolled_agent(&self.paths.data_dir, &remote.hub_id, &remote.hub_pk)
                    .is_none_or(|agent| agent.address != *origin),
            _ => false,
        };
        RemoteBackendSnapshot {
            agent_needs_direct,
            mode: if active_remote.is_some() || binding_error.is_some() || interrupted.is_some() {
                "remote".to_string()
            } else {
                "local".to_string()
            },
            generation: binding.generation,
            projection_generation,
            projection_withdrawal,
            binding_error: binding_error.or_else(|| recovery.map(|_| "switch_recovery_failed".to_string())),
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
            recovery,
            prepared,
            can_cancel_repair,
            awaiting_pairing: self.awaiting_pairing.load(Ordering::Relaxed),
            switching,
            unfinished_pairing: UnfinishedPairing::exists(&self.paths.data_dir),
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
        let _lock = self.switch_lock.lock().await;
        let dir = &self.paths.data_dir;
        let binding = self.binding.read().await.clone();
        if SwitchCheckpoint::exists(dir) || binding.phase == BindingPhase::SwitchingBack {
            let repairing = repairing || SwitchCheckpoint::load(dir)?.is_some_and(|saved| {
                saved.pairing.as_ref().is_some_and(|pairing| pairing.repairing)
            });
            return Err(if repairing { "repair_recovery_required" } else { "switch_recovery_failed" }.into());
        }
        let invitation = parse_invitation(uri).map_err(|e| e.code().to_string())?;
        let expected_hub = if repairing {
            let remote = binding.active_remote().ok_or("not_frozen")?;
            Some(remote.hub_id.as_str())
        } else {
            if binding.active_remote().is_some() {
                return Err("return_first".into());
            }
            None
        };
        if invitation.role != "admin" {
            return Err("requires_admin_invite".into());
        }
        if expected_hub.is_some_and(|hub| hub != invitation.hub_id) {
            return Err("hub_mismatch".into());
        }
        if repairing {
            self.require_frozen(&binding).await?;
        }
        if let Some(prepared) = PreparedPairing::load(dir)? {
            if !prepared.expired() {
                if prepared.link.hub_id != invitation.hub_id || prepared.link.hub_pk != invitation.hub_pk || prepared.repairing != repairing {
                    return Err("preparation_exists".into());
                }
                return Ok(CheckedTarget::from(&prepared));
            }
            // Like the Mac's cleanup of expired preparations, this never holds up the new pairing. One the remote
            // computer could not be told about stays on the page as an unfinished pairing.
            self.give_up(&prepared).await;
            PreparedPairing::clear(dir)?;
            PairRequest::clear(dir)?;
        }
        let expires = invitation.expires_at.parse::<DateTime<Utc>>().map_err(|_| "invalid_invite")?;
        // As on the Mac, the identity of an earlier connection to this computer is tried first, also at the
        // invitation's addresses. Only one it refuses is replaced, so the computer does not list this one twice.
        if !repairing && read_remote_link(dir, &invitation.hub_id).is_ok() {
            if expires <= Utc::now() {
                return Err("invite_expired".into());
            }
            match self.probe_retained(&invitation.hub_id, manual_addr.as_deref(), &invitation.addrs).await {
                Ok(prepared) => {
                    prepared.save(dir)?;
                    return Ok(CheckedTarget::from(&prepared));
                }
                Err(error) if error == "retained_invalid" => {}
                Err(error) => return Err(error),
            }
        }
        let fingerprint = Sha256::digest(uri.trim().as_bytes()).into();
        let key = PairRequest::key_for(dir, fingerprint, expires)?;
        let retained = read_remote_link(dir, &invitation.hub_id).ok();
        let last_origin = retained.as_ref().and_then(|link| link.last_direct_addr.as_deref());
        let callback = self.on_change.read().await.clone();
        let result = pair_with_key(&invitation, manual_addr.as_deref(), last_origin, expected_hub, &computer_name(), key, || {
            self.awaiting_pairing.store(true, Ordering::Relaxed);
            if let Some(callback) = &callback {
                callback();
            }
        }).await;
        self.awaiting_pairing.store(false, Ordering::Relaxed);
        self.notify_change().await;
        let target = result.map_err(|e: PairingError| e.code().to_string())?;
        let prepared = PreparedPairing::new(target, repairing, expires);
        prepared.save(dir)?;
        PairRequest::clear(dir)?;
        Ok(CheckedTarget::from(&prepared))
    }

    pub async fn cancel_pending(self: &Arc<Self>) -> Result<(), String> {
        let _lock = self.switch_lock.lock().await;
        let dir = &self.paths.data_dir;
        let checkpoint = SwitchCheckpoint::load(dir)?;
        if let Some(saved) = &checkpoint {
            let binding = self.binding.read().await.clone();
            if saved.installing || saved.previous != binding
                || !saved.pairing.as_ref().is_some_and(|pairing| pairing.repairing)
            {
                let repairing = saved.pairing.as_ref().is_some_and(|pairing| pairing.repairing);
                return Err(if repairing { "repair_recovery_required" } else { "switch_recovery_failed" }.into());
            }
        }
        let mut removed = true;
        if let Some(pending) = PreparedPairing::load(dir)? {
            removed = self.give_up(&pending).await;
        }
        PreparedPairing::clear(dir)?;
        PairRequest::clear(dir)?;
        if let Some(saved) = checkpoint {
            SwitchCheckpoint::clear(dir)?;
            let session = self.session().await;
            if let Some(session) = session {
                session.cancel_handoff();
            } else {
                let remote = saved.previous.active_remote().ok_or("switch_checkpoint_invalid")?;
                self.activate_remote_runtime(&remote.hub_id, saved.previous.generation).await?;
            }
        }
        self.notify_change().await;
        if !removed {
            return Err("remote_cleanup_required".into());
        }
        Ok(())
    }

    /// The remote computer already lists this pairing. If it cannot be told, the page asks the user to look there.
    async fn give_up(&self, pending: &PreparedPairing) -> bool {
        if pending.retained {
            return true;
        }
        let removed = match DeviceSession::new(
            self.paths.data_dir.clone(), 0, pending.link.clone(),
            DeviceKeyPair::from_raw_bytes(pending.key), pending.token.clone(),
        ) {
            Ok(session) => {
                // This session must never update the active identity's connection files.
                session.disable_persistence().await;
                let request = session.send("devices.remove", json!({ "id": pending.link.device_id }), Duration::from_secs(8));
                matches!(session.with_temporary_downlink(request).await, Ok(reply) if reply.status == 200)
            }
            Err(_) => false,
        };
        if !removed {
            UnfinishedPairing::note(&self.paths.data_dir);
        }
        removed
    }

    pub async fn dismiss_unfinished_pairing(&self) -> Result<RemoteBackendSnapshot, String> {
        UnfinishedPairing::dismiss(&self.paths.data_dir)?;
        self.notify_change().await;
        Ok(self.snapshot().await)
    }

    pub async fn switch_preview(&self, local_hub_port: Option<u16>) -> Result<SwitchPreview, String> {
        if self.switching.load(Ordering::SeqCst) {
            return Err("switch_write_paused".into());
        }
        // Without the local Hub nobody could name the phones that have to pair again.
        let port = local_hub_port.ok_or("history_preview_failed")?;
        let db_path = self.paths.data_dir.join("history.db");
        let (total, private_count) = if db_path.is_file() {
            self.run_history_export_preview().await?
        } else {
            (0, 0)
        };

        let token = read_token(&self.paths.data_dir).ok_or("history_preview_failed")?;
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5))
            .build().map_err(|_| "history_preview_failed")?;
        let devices = client.get(format!("http://127.0.0.1:{port}/v1/settings/devices")).bearer_auth(token)
            .send().await.and_then(|response| response.error_for_status()).map_err(|_| "history_preview_failed")?
            .json::<Value>().await.map_err(|_| "history_preview_failed")?;
        let mut paired_devices = Vec::new();
        for device in devices["devices"].as_array().ok_or("history_preview_failed")? {
            if device["platform"] == "android" {
                paired_devices.push(PairedDeviceWarning {
                    id: device["id"].as_str().ok_or("history_preview_failed")?.into(),
                    name: device["name"].as_str().ok_or("history_preview_failed")?.into(),
                    platform: "android".into(),
                });
            }
        }

        Ok(SwitchPreview {
            total,
            private_count,
            backup_path: db_path.display().to_string(),
            paired_devices,
        })
    }

    async fn require_frozen(&self, binding: &HubBinding) -> Result<(), String> {
        let remote = binding.active_remote().filter(|_| binding.phase == BindingPhase::Committed).ok_or("not_frozen")?;
        let frozen = match self.session().await {
            Some(session) => session.is_frozen().await,
            None => read_remote_link(&self.paths.data_dir, &remote.hub_id).is_ok_and(|link| link.hub_pk == remote.hub_pk && link.frozen),
        };
        frozen.then_some(()).ok_or_else(|| "not_frozen".into())
    }

    /// Commit switching from local (or re-pairing a frozen remote) to the pending paired target.
    pub async fn commit_switch(self: &Arc<Self>, hub: &Arc<HubSupervisor>) -> Result<RemoteBackendSnapshot, String> {
        self.exclusively(self.commit(hub)).await
    }

    async fn commit(self: &Arc<Self>, hub: &Arc<HubSupervisor>) -> Result<(), String> {
        let dir = &self.paths.data_dir;
        if SwitchCheckpoint::exists(dir) {
            return Err("switch_recovery_failed".into());
        }
        let pairing = PreparedPairing::load(dir)?.ok_or("no_pending_pairing")?;
        if pairing.expired() {
            return Err("invite_expired".into());
        }
        let previous = self.binding.read().await.clone();
        if !matches!(previous.phase, BindingPhase::Local | BindingPhase::Committed)
            || previous.active_remote().map(|remote| (remote.hub_id.as_str(), remote.hub_pk.as_str()))
                != pairing.repairing.then_some((pairing.link.hub_id.as_str(), pairing.link.hub_pk.as_str()))
        {
            return Err("hub_mismatch".into());
        }
        if previous.active_remote().is_none() {
            // A marker an earlier return left behind is stale: the library here is in use now and must never be
            // taken for the empty one that return made.
            remove_if_present(&dir.join(EMPTY_RETURN_FILE)).map_err(|_| "write_binding_failed")?;
        }
        let next = HubBinding::remote_committed(
            previous.generation.checked_add(1).ok_or("write_binding_failed")?,
            pairing.link.hub_id.clone(), pairing.link.hub_pk.clone(),
        );
        let import_step = self.import_step_lock.lock().await;
        if pairing.repairing {
            self.require_frozen(&previous).await?;
            if let Some(mut state) = load_import_state(dir, &pairing.link.hub_id)? {
                // An old journal might no longer be able to reconstruct a batch
                // from its cursor. Check before retiring the old device.
                self.preserve_pending_ids(&mut state).await?;
            }
        }
        let workers = self.settle_workers(&next).await?;
        let uploader = self.uploader.get().and_then(std::sync::Weak::upgrade);
        let delivery = match &uploader {
            Some(uploader) => Some(uploader.settle_for_maintenance().await?),
            None => None,
        };
        // A retained identity is already installed.
        let checkpoint = SwitchCheckpoint { previous, next, pairing: (!pairing.retained).then_some(pairing), installing: false };
        checkpoint.save(dir)?;
        drop(import_step);
        let repairing = checkpoint.pairing.as_ref().is_some_and(|pairing| pairing.repairing);
        if let Err(error) = self.finish_switch(checkpoint, hub).await {
            return Err(if repairing && SwitchCheckpoint::exists(dir) { "repair_recovery_required".into() } else { error });
        }
        drop(delivery);
        drop(workers);
        self.enroll_active_agent().await;
        Ok(())
    }

    async fn finish_switch(
        self: &Arc<Self>,
        mut checkpoint: SwitchCheckpoint,
        hub: &Arc<HubSupervisor>,
    ) -> Result<(), String> {
        let dir = &self.paths.data_dir;
        let current = read_hub_binding(dir).map_err(|_| "binding_corrupt")?;
        let remote = checkpoint.next.active_remote().cloned().ok_or("switch_checkpoint_invalid")?;
        if current == checkpoint.previous {
            // Going back is safe while nothing replaced the identity in use. A first connection never does. A
            // re-pairing does once its pairing is being installed, possibly in an earlier, interrupted run.
            let first_connection = checkpoint.previous.active_remote().is_none();
            let mut identity_kept = first_connection || checkpoint.pairing.is_none() || !checkpoint.installing;
            let published = async {
                hub.stop_for_remote().await?;
                let _import_step = self.import_step_lock.lock().await;
                if let Some(session) = self.session.read().await.clone() {
                    session.begin_handoff().await?;
                }
                self.stop_remote_runtime(false).await;
                checkpoint.installing = true;
                checkpoint.save(dir)?;
                let previous_generation = checkpoint.previous.active_remote().map(|_| checkpoint.previous.generation);
                self.prepare_history_import(&remote.hub_id, previous_generation).await?;
                if let Some(pairing) = &checkpoint.pairing {
                    identity_kept &= first_connection;
                    pairing.install(dir)?;
                }
                // What waits for this computer goes to the remote one, as on the Mac.
                if let Some(uploader) = self.uploader.get().and_then(std::sync::Weak::upgrade).filter(|_| first_connection) {
                    uploader.prepare_handover(None, Some(&remote.hub_id), Some(Default::default()))
                        .map_err(|_| "outbox_not_persisted")?;
                }
                write_hub_binding(dir, &checkpoint.next).map_err(|_| "write_binding_failed".to_string())
            }.await;
            if let Err(error) = published {
                if identity_kept && read_hub_binding(dir).is_ok_and(|binding| binding == checkpoint.previous) {
                    self.undo_unpublished_switch(&checkpoint, hub).await?;
                }
                self.finish_handover();
                return Err(error);
            }
        } else if current != checkpoint.next {
            return Err("switch_checkpoint_invalid".into());
        }
        *self.binding.write().await = checkpoint.next.clone();
        self.finish_handover();
        if let Err(error) = PreparedPairing::discard_set_aside(dir, &remote.hub_id) {
            eprintln!("[warn] the replaced remote identity could not be removed: {error}");
        }
        PreparedPairing::clear(dir)?;
        PairRequest::clear(dir)?;
        if let Err(error) = self.activate_remote_runtime(&remote.hub_id, checkpoint.next.generation).await {
            *self.binding_error.write().await = Some(error.clone());
            return Err(error);
        }
        SwitchCheckpoint::clear(dir)?;
        self.import_wake.notify_one();
        self.notify_change().await;
        Ok(())
    }

    /// Use the previous backend again after a switch whose binding never named the new one, as the Mac recovers an
    /// unpublished switch (RemoteSwitch.recoverState). The prepared pairing stays, so it can be tried again or cancelled.
    async fn undo_unpublished_switch(self: &Arc<Self>, checkpoint: &SwitchCheckpoint, hub: &Arc<HubSupervisor>) -> Result<(), String> {
        if let Some(pairing) = checkpoint.pairing.as_ref().filter(|_| checkpoint.installing) {
            pairing.uninstall(&self.paths.data_dir)?;
        }
        SwitchCheckpoint::clear(&self.paths.data_dir)?;
        match checkpoint.previous.active_remote() {
            None => hub.resume_local().await,
            Some(remote) => match self.session().await {
                Some(session) => session.cancel_handoff(),
                None => {
                    if let Err(error) = self.activate_remote_runtime(&remote.hub_id, checkpoint.previous.generation).await {
                        *self.binding_error.write().await = Some(error);
                    }
                }
            },
        }
        self.notify_change().await;
        Ok(())
    }

    /// Moves the waiting records a switch planned, or drops the plan when the binding did not change. A failure leaves
    /// the plan for the next delivery round.
    fn finish_handover(&self) {
        if let Some(uploader) = self.uploader.get().and_then(std::sync::Weak::upgrade) {
            if let Err(error) = uploader.finish_handover() {
                eprintln!("[warn] waiting records could not move to the new backend: {error}");
            }
        }
    }

    async fn enroll_active_agent(&self) {
        if let Some(session) = self.session().await {
            let _ = self.enroll_remote_agent(&session).await;
        }
    }

    /// A switch cut off before its binding named the new backend goes back at the next start, as the Mac's
    /// RemoteSwitch.recoverState does: the prepared pairing stays, so it can be confirmed again or cancelled. A binding
    /// already published, or a re-pairing that may have replaced the identity in use, is finished instead.
    async fn recover_at_start(self: &Arc<Self>, hub: &Arc<HubSupervisor>) -> Result<(), String> {
        let dir = &self.paths.data_dir;
        let saved = SwitchCheckpoint::load(dir)?.ok_or("switch_checkpoint_invalid")?;
        let unpublished = read_hub_binding(dir).is_ok_and(|binding| binding == saved.previous);
        let identity_kept = saved.previous.active_remote().is_none() || saved.pairing.is_none() || !saved.installing;
        if unpublished && identity_kept {
            return self.exclusively(self.undo_unpublished_switch(&saved, hub)).await.map(|_| ());
        }
        self.recover_switch(hub).await.map(|_| ())
    }

    pub async fn recover_switch(self: &Arc<Self>, hub: &Arc<HubSupervisor>) -> Result<RemoteBackendSnapshot, String> {
        self.exclusively(async {
            let saved = SwitchCheckpoint::load(&self.paths.data_dir)?.ok_or("switch_checkpoint_invalid")?;
            let workers = self.settle_workers(&saved.next).await?;
            let uploader = self.uploader.get().and_then(std::sync::Weak::upgrade);
            let delivery = match &uploader {
                Some(uploader) => Some(uploader.settle_for_maintenance().await?),
                None => None,
            };
            let repairing = saved.pairing.as_ref().is_some_and(|pairing| pairing.repairing);
            if let Err(error) = self.finish_switch(saved, hub).await {
                return Err(if repairing && SwitchCheckpoint::exists(&self.paths.data_dir) { "repair_recovery_required".into() } else { error });
            }
            drop(delivery);
            drop(workers);
            self.enroll_active_agent().await;
            Ok(())
        }).await
    }

    /// Connect again with what an earlier connection left here. The switch itself is confirmed like a new one.
    pub async fn reconnect_retained(&self, hub_id: &str, manual_addr: Option<&str>) -> Result<CheckedTarget, String> {
        let _lock = self.switch_lock.lock().await;
        let dir = &self.paths.data_dir;
        if self.binding.read().await.phase != BindingPhase::Local || SwitchCheckpoint::exists(dir) || PreparedPairing::load(dir)?.is_some() {
            return Err("preparation_exists".into());
        }
        let prepared = self.probe_retained(hub_id, manual_addr, &[]).await?;
        prepared.save(dir)?;
        Ok(CheckedTarget::from(&prepared))
    }

    /// Checks an earlier connection's identity with the remote computer, also at `addresses`. Only a device that may
    /// still manage that computer can switch to it.
    async fn probe_retained(&self, hub_id: &str, manual_addr: Option<&str>, addresses: &[String]) -> Result<PreparedPairing, String> {
        let dir = &self.paths.data_dir;
        let mut link = read_remote_link(dir, hub_id).map_err(|_| "retained_invalid")?;
        let keys = load_device_key(dir, hub_id).map_err(|_| "retained_invalid")?;
        let token = load_relay_token(dir, hub_id).unwrap_or(None);
        if let Some(raw) = manual_addr.map(str::trim).filter(|raw| !raw.is_empty()) {
            link.manual_addr = Some(normalize_origin(raw, false).ok_or("invalid_manual_address")?);
        }
        for address in addresses {
            if !link.addrs.contains(address) {
                link.addrs.push(address.clone());
            }
        }
        link.frozen = false; // The remote computer decides again.
        let key = keys.private_key_bytes();
        let probe = DeviceSession::new(dir.clone(), 0, link, keys, token).map_err(|_| "retained_invalid")?;
        let refused = |error: DeviceError| match error {
            DeviceError::Revoked | DeviceError::PermissionDenied => "retained_invalid",
            _ => "unreachable",
        };
        // Only a device that may manage the remote computer can switch to it.
        let replies = probe.with_temporary_downlink(async {
            let status = probe.verify_reconnection(Duration::from_secs(15)).await.map_err(refused)?.status;
            let admin = probe.send("devices.list", json!({}), Duration::from_secs(15)).await.map_err(refused)?.status;
            Ok::<_, &str>([status, admin])
        }).await?;
        if replies.contains(&403) {
            return Err("retained_invalid".into());
        }
        if replies != [200, 200] {
            return Err("unreachable".into());
        }
        let link = probe.link_snapshot().await;
        write_remote_link(dir, &link).map_err(|_| "save_remote_link_failed")?;
        let channel = match probe.channel().await {
            SessionChannel::Direct { origin } => PairedChannel::Direct { origin },
            _ => PairedChannel::Relay,
        };
        Ok(PreparedPairing { link, channel, key, token: None, repairing: false, retained: true, expires_at: None })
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

    pub async fn set_import_paused(&self, paused: bool) -> Result<RemoteBackendSnapshot, String> {
        let _lock = self.switch_lock.lock().await;
        let binding = self.binding.read().await.clone();
        let remote = binding.active_remote().ok_or("not_connected_remote")?;
        if binding.phase != BindingPhase::Committed || SwitchCheckpoint::exists(&self.paths.data_dir) {
            return Err("switch_recovery_failed".into());
        }
        if self.import_state.read().await.is_none() {
            return Err("backup_unavailable".into());
        }
        save_import_pause(&self.paths.data_dir, &remote.hub_id, binding.generation, paused)?;
        self.import_wake.notify_one();
        self.notify_change().await;
        Ok(self.snapshot().await)
    }

    pub async fn change_import_issue(&self, id: &str, retry: bool) -> Result<RemoteBackendSnapshot, String> {
        self.change_issue(id, retry).await?;
        Ok(self.snapshot().await)
    }

    pub async fn cancel_return(self: &Arc<Self>) -> Result<RemoteBackendSnapshot, String> {
        self.exclusively(async {
            let binding = self.binding.read().await.clone();
            if binding.phase != BindingPhase::SwitchingBack {
                return Err("not_returning".into());
            }
            let remote = binding.active_remote().ok_or("binding_corrupt")?;
            let _audio = self.settle_audio(&binding).await?;
            // The local backend is not running here: it was stopped, or never started after a restart.
            self.restore_remote_after_return(&binding, true).await?;
            if self.session().await.is_none() {
                self.activate_remote_runtime(&remote.hub_id, binding.generation).await?;
            }
            Ok(())
        }).await
    }

    async fn restore_remote_after_return(&self, binding: &HubBinding, local_stopped: bool) -> Result<(), String> {
        // Without a stopped local backend the marker stays, and the next start or return removes the library.
        if local_stopped {
            remove_empty_return(&self.paths.data_dir)?;
        }
        let mut committed = binding.clone();
        committed.phase = BindingPhase::Committed;
        write_hub_binding(&self.paths.data_dir, &committed).map_err(|_| "write_binding_failed")?;
        *self.binding.write().await = committed;
        if let Some(session) = self.session.read().await.as_ref() {
            session.cancel_handoff();
        }
        self.import_wake.notify_one();
        Ok(())
    }

    pub async fn return_is_empty(&self, hub: &Arc<HubSupervisor>) -> Result<bool, String> {
        if self.switching.load(Ordering::SeqCst) {
            return Err("switch_write_paused".into());
        }
        let _lock = self.switch_lock.lock().await;
        let _step = self.import_step_lock.lock().await;
        Self::remove_failed_return(&self.paths.data_dir, hub).await?;
        let current = self.binding.read().await.clone();
        let empty = self.check_return_backup(&current).await?;
        if !empty {
            self.run_history_export_page(None, 1).await?;
        }
        Ok(empty)
    }

    /// A failed empty return leaves its new library until the local Hub has stopped. Once it has, the library goes, so
    /// the return can be tried again without restarting Tacit; until then this says the local service did not stop.
    async fn remove_failed_return(dir: &std::path::Path, hub: &Arc<HubSupervisor>) -> Result<(), String> {
        if dir.join(EMPTY_RETURN_FILE).exists() {
            hub.stop_for_remote().await?;
            remove_empty_return(dir)?;
        }
        Ok(())
    }

    async fn check_return_backup(&self, binding: &HubBinding) -> Result<bool, String> {
        if binding.phase != BindingPhase::Committed || SwitchCheckpoint::exists(&self.paths.data_dir) {
            return Err("switch_recovery_failed".into());
        }
        let state = self.import_state.read().await;
        if state.as_ref().is_some_and(|state| state.backup_deleting) {
            return Err("backup_unavailable".into());
        }
        let meta = fs::symlink_metadata(self.paths.data_dir.join("history.db"));
        match meta {
            Ok(_) if state.as_ref().is_some_and(|state| state.backup_deleted) => Err("backup_unavailable".into()),
            Ok(meta) if meta.is_file() && !crate::config::is_redirected(&meta) => Ok(false),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if state.as_ref().is_some_and(|state| state.backup_deleted)
                    || state.is_none() && backup_files(&self.paths.data_dir)?.1.is_empty()
                {
                    Ok(true)
                } else {
                    Err("backup_unavailable".into())
                }
            }
            _ => Err("backup_unavailable".into()),
        }
    }

    /// Check the backup against the remote computer, then let the local Hub prove that it works.
    /// Only after that the binding changes, so a failure leaves the remote one in use.
    pub async fn return_to_local(
        self: &Arc<Self>, hub: &Arc<HubSupervisor>, allow_empty: bool,
    ) -> Result<RemoteBackendSnapshot, String> {
        self.exclusively(self.go_local(hub, allow_empty)).await
    }

    async fn go_local(self: &Arc<Self>, hub: &Arc<HubSupervisor>, allow_empty: bool) -> Result<(), String> {
        let dir = &self.paths.data_dir;
        let current = self.binding.read().await.clone();
        let remote = current.active_remote().ok_or("already_local")?;
        let _import_step = self.import_step_lock.lock().await;
        Self::remove_failed_return(dir, hub).await?;
        let empty = self.check_return_backup(&current).await?;
        if empty && !allow_empty {
            return Err("empty_return_confirmation_required".into());
        }
        let local = HubBinding::local(current.generation.checked_add(1).ok_or("write_binding_failed")?);
        let _workers = self.settle_workers(&local).await?;
        let uploader = self.uploader.get().and_then(std::sync::Weak::upgrade);
        let _delivery = match &uploader {
            Some(uploader) => Some(uploader.settle_for_maintenance().await?),
            None => None,
        };
        let switching = HubBinding::remote_switching_back(
            current.generation, remote.hub_id.clone(), remote.hub_pk.clone(),
        );
        let marker = dir.join(EMPTY_RETURN_FILE);
        if empty {
            crate::config::atomic_write(&marker, b"").map_err(|_| "write_binding_failed")?;
        } else {
            remove_if_present(&marker).map_err(|_| "write_binding_failed")?;
        }
        write_hub_binding(dir, &switching).map_err(|_| "write_binding_failed")?;
        *self.binding.write().await = switching.clone();
        let checked = async {
            let session = self.session.read().await.clone();
            if let Some(session) = &session {
                session.begin_handoff().await?;
            }
            if !empty {
                self.apply_remote_withdrawals(session.clone().ok_or("reconcile_offline")?, &remote.hub_id).await?;
            }
            hub.start_for_return().await?;
            // What the remote computer cannot have yet comes back here, as on the Mac. Without the mailbox journal
            // everything stays for it.
            if let Some(uploader) = &uploader {
                uploader.prepare_handover(Some(&remote.hub_id), None, session.map(|session| session.mailed_files())).map_err(|_| "outbox_not_persisted")?;
            }
            write_hub_binding(dir, &local).map_err(|_| "write_binding_failed".to_string())
        }.await;
        if let Err(error) = checked {
            // The remote computer stays in use even when the local Hub is slow to stop: it stays in remote mode, and
            // the supervisor stops it once its setup returns. Only then may an empty return's new library go.
            let stopped = hub.stop_for_remote().await.is_ok();
            self.restore_remote_after_return(&switching, stopped).await?;
            self.finish_handover();
            return Err(error);
        }
        *self.binding.write().await = local;
        self.finish_handover();
        let _ = remove_if_present(&marker);
        if let Some(projection) = self.projection().await {
            projection.retire(false).await;
            projection.clear_all().await;
        }
        self.stop_remote_runtime(false).await;
        *self.binding_error.write().await = None;
        *self.import_state.write().await = None;
        Ok(())
    }

    async fn apply_remote_withdrawals(&self, session: Arc<DeviceSession>, hub_id: &str) -> Result<(), String> {
        let mut state = self.import_state.read().await.clone().ok_or("backup_unavailable")?;
        if !state.has_sessions() {
            let reply = session.verify_reconnection(Duration::from_secs(25)).await.map_err(|_| "reconcile_offline")?;
            if reply.status != 200 {
                return Err("reconcile_failed".into());
            }
        }
        let result = self.reconcile_before_return(&session, &mut state).await;
        save_import_state(&self.paths.data_dir, hub_id, &state).map_err(|_| "save_import_state_failed")?;
        *self.import_state.write().await = Some(state);
        result
    }

    pub async fn delete_local_backup(&self) -> Result<RemoteBackendSnapshot, String> {
        let _lock = self.switch_lock.lock().await;
        let step = self.import_step_lock.try_lock().map_err(|_| "import_in_progress")?;
        let binding = self.binding.read().await.clone();
        let remote = binding.active_remote().ok_or("cannot_delete_backup")?;
        if binding.phase != BindingPhase::Committed || SwitchCheckpoint::exists(&self.paths.data_dir) {
            return Err("cannot_delete_backup".into());
        }
        let mut state = self.import_state.read().await.clone().ok_or("cannot_delete_backup")?;
        if !state.can_delete() && !state.backup_deleting && !state.backup_deleted {
            return Err("import_in_progress".into());
        }
        backup_files(&self.paths.data_dir)?;
        state.backup_deleting = !state.backup_deleted;
        save_import_state(&self.paths.data_dir, &remote.hub_id, &state).map_err(|_| "save_import_state_failed")?;
        *self.import_state.write().await = Some(state.clone());
        self.complete_backup_deletion(&remote.hub_id, &mut state)?;
        *self.import_state.write().await = Some(state);
        drop(step);
        self.notify_change().await;
        Ok(self.snapshot().await)
    }

    /// Enroll remote AI agent identity using Hub CLI's DPAPI-backed `agent-key-prepare`
    /// so the private key stays inside `secrets.enc` and `agent-cli` reads it natively.
    pub async fn enroll_remote_agent(&self, session: &DeviceSession) -> Result<(), String> {
        let hub_id = session.hub_id().await;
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
        if reply.body["hub_id"] != hub_id || !agent_device_id.starts_with("agent-")
            || !crate::device::envelope::is_valid_device_id(agent_device_id)
        {
            return Err("agent_enroll_failed".into());
        }
        session.save_enrolled_agent(agent_device_id).await
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::binding::{save_device_key, RemoteDeviceLink};
    use crate::device::envelope::derive_hub_id;

    const HUB_READY: &str = "POST /v1/audio/sync/ack ";

    fn linked(dir: &std::path::Path, frozen: bool) -> (AppPaths, HubBinding) {
        let hub_key = DeviceKeyPair::generate();
        let hub_id = derive_hub_id(&hub_key.public_key_bytes());
        let hub_pk = hub_key.public_key_base64url();
        write_remote_link(dir, &RemoteDeviceLink {
            hub_id: hub_id.clone(), hub_pk: hub_pk.clone(), device_id: "win-dddd5555".into(),
            hub_name: Some("Fixture hub".into()), role: "admin".into(), addrs: vec![],
            manual_addr: None, last_direct_addr: None, relay: None, frozen,
        }).unwrap();
        save_device_key(dir, &hub_id, &DeviceKeyPair::generate()).unwrap();
        save_import_state(dir, &hub_id, &HistoryImportState::deleted_backup()).unwrap();
        fs::write(dir.join("token"), "synthetic-fixture-token").unwrap();
        let paths = AppPaths { data_dir: dir.into(), runtime_dir: dir.into(), bun_exe: "bun".into() };
        (paths, HubBinding::remote_committed(4, hub_id, hub_pk))
    }

    fn admin_invite(binding: &HubBinding) -> String {
        use crate::device::envelope::encode_base64url;
        let remote = binding.active_remote().unwrap();
        let payload = json!({
            "v": 1, "hub_id": remote.hub_id, "name": "Fixture hub", "pk": remote.hub_pk,
            "code": encode_base64url(&[0x42; 16]), "addrs": ["http://127.0.0.1:1"],
            "expires_at": (Utc::now() + chrono::Duration::seconds(60)).to_rfc3339(), "role": "admin",
        });
        format!("tacit://pair?d={}", encode_base64url(payload.to_string().as_bytes()))
    }

    #[tokio::test]
    async fn the_return_preview_reports_a_switch_in_progress() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, binding) = linked(dir.path(), false);
        write_hub_binding(dir.path(), &binding).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        let coordinator = RemoteCoordinator::new(paths);
        coordinator.exclusively(async {
            let preview = tokio::time::timeout(Duration::from_millis(500), coordinator.return_is_empty(&hub)).await.unwrap();
            assert_eq!(preview.unwrap_err(), "switch_write_paused");
            Ok(())
        }).await.unwrap();
        assert!(coordinator.return_is_empty(&hub).await.unwrap());
    }

    #[tokio::test]
    async fn re_pairing_reports_live_credentials_and_unfinished_recovery_separately() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, binding) = linked(dir.path(), false);
        write_hub_binding(dir.path(), &binding).unwrap();
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        let invite = admin_invite(&binding);
        assert_eq!(coordinator.check_connection(&invite, None, true).await.err().as_deref(), Some("not_frozen"));

        let remote = binding.active_remote().unwrap();
        let link = read_remote_link(dir.path(), &remote.hub_id).unwrap();
        let key = load_device_key(dir.path(), &remote.hub_id).unwrap().private_key_bytes();
        let next = HubBinding::remote_committed(binding.generation + 1, remote.hub_id.clone(), remote.hub_pk.clone());
        let pairing = PreparedPairing { link, key, channel: PairedChannel::Relay, token: None, repairing: true, retained: false, expires_at: None };
        SwitchCheckpoint { previous: binding, next, pairing: Some(pairing), installing: true }.save(dir.path()).unwrap();
        assert_eq!(coordinator.check_connection(&invite, None, true).await.err().as_deref(), Some("repair_recovery_required"));
        assert_eq!(coordinator.cancel_pending().await.unwrap_err(), "repair_recovery_required");

        let hub = Arc::new(HubSupervisor::new(coordinator.paths.clone(), crate::locale::Lang::En));
        fs::write(dir.path().join("hub-binding.json"), "{").unwrap();
        assert_eq!(coordinator.recover_switch(&hub).await.unwrap_err(), "repair_recovery_required");
        assert!(SwitchCheckpoint::exists(dir.path()));
    }

    #[tokio::test]
    async fn pending_credentials_are_retained_until_the_user_cancels_and_cleanup_failure_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, binding) = linked(dir.path(), false);
        let remote = binding.active_remote().unwrap();
        let link = read_remote_link(dir.path(), &remote.hub_id).unwrap();
        let key = load_device_key(dir.path(), &remote.hub_id).unwrap().private_key_bytes();
        PreparedPairing { link, key, channel: PairedChannel::Relay, token: None, repairing: false, retained: false, expires_at: None }
            .save(dir.path()).unwrap();
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        assert_eq!(coordinator.reconnect_retained(&remote.hub_id, None).await.err().as_deref(), Some("preparation_exists"));
        assert_eq!(coordinator.cancel_pending().await.unwrap_err(), "remote_cleanup_required");
        assert!(coordinator.snapshot().await.unfinished_pairing);
        assert!(PreparedPairing::load(dir.path()).unwrap().is_none());
    }

    // Review finding R-01 (2026-12-18): a first connection that failed while preparing left the local backend
    // stopped, with nothing to go back to.
    #[tokio::test]
    async fn a_first_connection_that_fails_before_publishing_goes_back_to_this_pc() {
        let dir = tempfile::tempdir().unwrap();
        let (mut paths, remote) = linked(dir.path(), false);
        // The library cannot be read for the history import.
        paths.bun_exe = dir.path().join("missing-bun");
        fs::write(dir.path().join("history.db"), b"fixture library").unwrap();
        // An earlier return left its marker behind; the library made since then is in use.
        fs::write(dir.path().join(EMPTY_RETURN_FILE), b"").unwrap();
        let local = HubBinding::local(0);
        write_hub_binding(dir.path(), &local).unwrap();
        let hub_id = remote.active_remote().unwrap().hub_id.clone();
        let link = read_remote_link(dir.path(), &hub_id).unwrap();
        let key = load_device_key(dir.path(), &hub_id).unwrap().private_key_bytes();
        PreparedPairing { link, key, channel: PairedChannel::Relay, token: None, repairing: false, retained: false, expires_at: None }
            .save(dir.path()).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        hub.assume_local_stopped();
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        assert_eq!(coordinator.commit_switch(&hub).await.unwrap_err(), "history_export_failed");
        assert!(!SwitchCheckpoint::exists(dir.path()));
        assert_eq!(read_hub_binding(dir.path()).unwrap(), local);
        assert!(hub.runs_locally() && !coordinator.is_remote().await);
        assert!(PreparedPairing::load(dir.path()).unwrap().is_some(), "connecting can be tried again or cancelled");
        assert!(!dir.path().join(EMPTY_RETURN_FILE).exists() && dir.path().join("history.db").exists());
    }

    // Same root cause as R-01: a re-pairing that failed before its pairing was installed stayed blocked, while the Mac
    // keeps the previous remote in use and lets the user try again or cancel.
    #[tokio::test]
    async fn a_re_pairing_that_fails_before_installing_keeps_the_previous_identity() {
        let dir = tempfile::tempdir().unwrap();
        let (mut paths, committed) = linked(dir.path(), true);
        paths.bun_exe = dir.path().join("missing-bun");
        fs::write(dir.path().join("history.db"), b"fixture library").unwrap();
        write_hub_binding(dir.path(), &committed).unwrap();
        let hub_id = committed.active_remote().unwrap().hub_id.clone();
        let previous_key = load_device_key(dir.path(), &hub_id).unwrap().private_key_bytes();
        let mut link = read_remote_link(dir.path(), &hub_id).unwrap();
        link.device_id = "win-eeee6666".into();
        link.frozen = false;
        PreparedPairing {
            link, key: DeviceKeyPair::generate().private_key_bytes(), channel: PairedChannel::Relay, token: None,
            repairing: true, retained: false, expires_at: Some(Utc::now() + chrono::Duration::minutes(5)),
        }.save(dir.path()).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        assert_eq!(coordinator.commit_switch(&hub).await.unwrap_err(), "history_export_failed");
        assert!(!SwitchCheckpoint::exists(dir.path()));
        assert_eq!(read_hub_binding(dir.path()).unwrap(), committed);
        assert_eq!(read_remote_link(dir.path(), &hub_id).unwrap().device_id, "win-dddd5555");
        assert_eq!(load_device_key(dir.path(), &hub_id).unwrap().private_key_bytes(), previous_key);
        assert!(!hub.runs_locally());
        assert!(PreparedPairing::load(dir.path()).unwrap().is_some(), "re-pairing can be tried again or cancelled");
        coordinator.shutdown().await;
    }

    // Review finding D3-01 (2026-12-18): a switch cut off after its checkpoint, before the binding named the new
    // backend, was finished on its own at the next start. The Mac goes back and lets the user confirm again; only a
    // re-pairing that may already have replaced the identity in use is finished.
    #[tokio::test]
    async fn a_switch_cut_off_before_its_binding_changed_goes_back_at_the_next_start() {
        for (repairing, installing) in [(false, false), (false, true), (true, false)] {
            let dir = tempfile::tempdir().unwrap();
            let (paths, remote) = linked(dir.path(), repairing);
            let previous = if repairing { remote.clone() } else { HubBinding::local(0) };
            write_hub_binding(dir.path(), &previous).unwrap();
            let target = remote.active_remote().unwrap().clone();
            let mut link = read_remote_link(dir.path(), &target.hub_id).unwrap();
            link.device_id = "win-eeee6666".into();
            link.frozen = false;
            let pairing = PreparedPairing {
                link, key: DeviceKeyPair::generate().private_key_bytes(), channel: PairedChannel::Relay, token: None,
                repairing, retained: false, expires_at: Some(Utc::now() + chrono::Duration::minutes(5)),
            };
            pairing.save(dir.path()).unwrap();
            let next = HubBinding::remote_committed(previous.generation + 1, target.hub_id.clone(), target.hub_pk.clone());
            SwitchCheckpoint { previous: previous.clone(), next, pairing: Some(pairing.clone()), installing }.save(dir.path()).unwrap();
            if installing {
                pairing.install(dir.path()).unwrap();
            }
            let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
            hub.assume_local_stopped();
            let coordinator = Arc::new(RemoteCoordinator::new(paths));
            coordinator.start(&hub).await;
            let case = format!("repairing {repairing}, installing {installing}");
            assert!(!SwitchCheckpoint::exists(dir.path()), "{case}");
            assert_eq!(read_hub_binding(dir.path()).unwrap(), previous, "{case}");
            assert_eq!(hub.runs_locally(), !repairing, "{case}");
            assert_eq!(coordinator.is_remote().await, repairing, "{case}");
            assert!(PreparedPairing::load(dir.path()).unwrap().is_some(), "{case}: it can be confirmed again or cancelled");
            coordinator.shutdown().await;
        }
    }

    // Review finding R-03 (2026-12-18): a failed return whose local Hub was slow to stop left the remote paused.
    #[tokio::test]
    async fn a_failed_return_keeps_the_remote_in_use_while_the_local_hub_is_slow_to_stop() {
        use crate::hub_supervisor::HubState;
        let dir = tempfile::tempdir().unwrap();
        let (paths, committed) = linked(dir.path(), false);
        write_hub_binding(dir.path(), &committed).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        let coordinator = Arc::new(RemoteCoordinator::new(paths.clone()));
        coordinator.start(&hub).await;
        // The local Hub is still inside its setup: it neither answers nor stops.
        hub.pretend(HubState::Failed { message: "fixture".into() }, None).await;
        hub.assume_local_running();
        assert_eq!(coordinator.return_to_local(&hub, true).await.unwrap_err(), "local_backend_unverified");
        assert_eq!(read_hub_binding(dir.path()).unwrap(), committed);
        assert!(!coordinator.session().await.unwrap().is_handing_off());
        assert!(dir.path().join(EMPTY_RETURN_FILE).exists(), "the new library waits until the local Hub stopped");
        // Its setup made the library before it stopped. Once it has stopped, the next try removes it first, without a
        // restart.
        fs::write(dir.path().join("history.db"), b"fixture library").unwrap();
        hub.assume_local_stopped();
        assert!(coordinator.return_is_empty(&hub).await.unwrap(), "the return can be tried again at once");
        assert!(!dir.path().join("history.db").exists() && !dir.path().join(EMPTY_RETURN_FILE).exists());
        // After a restart, the start removes it before anything runs the local Hub.
        fs::write(dir.path().join("history.db"), b"fixture library").unwrap();
        fs::write(dir.path().join(EMPTY_RETURN_FILE), b"").unwrap();
        coordinator.shutdown().await;
        let restarted = Arc::new(RemoteCoordinator::new(paths.clone()));
        let hub = Arc::new(HubSupervisor::new(paths, crate::locale::Lang::En));
        restarted.start(&hub).await;
        assert!(!dir.path().join("history.db").exists() && !dir.path().join(EMPTY_RETURN_FILE).exists());
        assert!(restarted.return_is_empty(&hub).await.unwrap(), "the next return can start again");
        restarted.shutdown().await;
    }

    pub(super) async fn serve_device(
        count: usize, hub: DeviceKeyPair, device_public: [u8; 32],
        mut respond: impl FnMut(&str, Value) -> (u16, Value) + Send + 'static,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use crate::device::envelope::{open_request_bytes, seal_response_bytes, RequestPlaintext};
        let (port, server) = crate::operation_trace::test_support::serve(count, move |headers, body| {
            assert!(headers.starts_with("POST /v1/device "));
            let envelope = serde_json::from_value(body).unwrap();
            let payload = open_request_bytes(&envelope, &hub, Some(&device_public)).unwrap();
            let request: RequestPlaintext = serde_json::from_slice(&payload).unwrap();
            let (status, body) = if request.op == "relay" {
                (200, json!({ "role": "admin", "relay": null }))
            } else {
                respond(&request.op, request.body)
            };
            let reply = json!({ "status": status, "body": body });
            let sealed = seal_response_bytes(&hub, &device_public, &request.nonce, &serde_json::to_vec(&reply).unwrap(), None).unwrap();
            (200, serde_json::to_value(sealed).unwrap())
        }).await;
        (format!("http://127.0.0.1:{port}"), server)
    }

    #[tokio::test]
    async fn changing_backend_waits_for_audio_jobs_before_publishing_the_binding() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, remote) = linked(dir.path(), false);
        let link = read_remote_link(dir.path(), &remote.active_remote().unwrap().hub_id).unwrap();
        let key = load_device_key(dir.path(), &link.hub_id).unwrap().private_key_bytes();
        PreparedPairing {
            link, key, channel: PairedChannel::Relay, token: None, repairing: false, retained: true, expires_at: None,
        }.save(dir.path()).unwrap();
        // Stand in for a supervisor that has already stopped its local process.
        write_hub_binding(dir.path(), &remote).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        write_hub_binding(dir.path(), &HubBinding::local(0)).unwrap();
        let coordinator = Arc::new(RemoteCoordinator::new(paths.clone()));
        let audio = crate::audio::AudioService::start(&paths, false, Arc::new(AtomicBool::new(false)), Arc::new(|| {}));
        coordinator.attach_audio(&audio);
        let audio_job = coordinator.try_audio_job().unwrap();
        let commit = coordinator.commit_switch(&hub);
        tokio::pin!(commit);
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut commit).await.is_err());
        assert_eq!(read_hub_binding(dir.path()).unwrap(), HubBinding::local(0));
        drop(audio_job);
        let switched = tokio::time::timeout(Duration::from_secs(5), commit).await.unwrap().unwrap();
        assert_eq!(switched.mode, "remote");
        assert_eq!(switched.generation, 1);
        audio.shutdown();
        coordinator.shutdown().await;
    }

    #[tokio::test]
    async fn pausing_persists_while_another_import_step_holds_the_journal_lock() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, binding) = linked(dir.path(), false);
        write_hub_binding(dir.path(), &binding).unwrap();
        let coordinator = RemoteCoordinator::new(paths);
        let old_state = HistoryImportState::default();
        *coordinator.import_state.write().await = Some(old_state.clone());
        let step = coordinator.import_step_lock.lock().await;
        let snapshot = tokio::time::timeout(Duration::from_millis(500), coordinator.set_import_paused(true)).await.unwrap().unwrap();
        assert!(snapshot.import.unwrap().paused);

        let hub = &binding.active_remote().unwrap().hub_id;
        save_import_state(dir.path(), hub, &old_state).unwrap();
        *coordinator.import_state.write().await = Some(old_state);
        drop(step);
        assert!(coordinator.snapshot().await.import.unwrap().paused);
        assert_eq!(import_pause(dir.path(), hub, binding.generation + 1), None);
    }

    #[tokio::test]
    async fn ai_link_needs_an_authenticated_direct_address_and_tracks_address_changes() {
        let dir = tempfile::tempdir().unwrap();
        let hub = DeviceKeyPair::generate();
        let hub_id = hub.hub_id();
        let hub_pk = hub.public_key_base64url();
        let device = DeviceKeyPair::generate();
        let (first, server) = serve_device(2, DeviceKeyPair::from_raw_bytes(hub.private_key_bytes()), device.public_key_bytes(), |op, _| {
            assert_eq!(op, "status.get");
            (200, json!({}))
        }).await;
        let (second, moved) = serve_device(2, hub, device.public_key_bytes(), |op, _| {
            assert_eq!(op, "status.get");
            (200, json!({}))
        }).await;
        let agent = "agent-dddd5555";
        let link = RemoteDeviceLink {
            hub_id: hub_id.clone(), hub_pk: hub_pk.clone(), device_id: "win-dddd5555".into(),
            hub_name: None, role: "admin".into(), addrs: vec![first.clone()], manual_addr: None,
            last_direct_addr: None, relay: None, frozen: false,
        };
        write_hub_binding(dir.path(), &HubBinding::remote_committed(4, hub_id.clone(), hub_pk.clone())).unwrap();
        let coordinator = RemoteCoordinator::new(AppPaths { data_dir: dir.path().into(), runtime_dir: dir.path().into(), bun_exe: "bun".into() });
        let session = Arc::new(DeviceSession::new(dir.path().into(), 4, link, device, None).unwrap());
        *coordinator.session.write().await = Some(session.clone());
        let saved = || crate::device::session::read_enrolled_agent(dir.path(), &hub_id, &hub_pk);
        session.save_enrolled_agent(agent).await.unwrap();
        assert!(saved().is_none(), "the invitation address alone cannot enroll AI tools");
        assert!(!coordinator.snapshot().await.agent_needs_direct);
        assert!(session.find_direct(Duration::ZERO).await);
        assert!(coordinator.snapshot().await.agent_needs_direct);
        session.save_enrolled_agent(agent).await.unwrap();
        assert_eq!(saved().unwrap().address, first);
        assert!(!coordinator.snapshot().await.agent_needs_direct);
        coordinator.reauthenticate(Some(second.clone())).await.unwrap();
        let saved = saved().unwrap();
        assert_eq!((saved.address, saved.device_id.as_str()), (second, agent));
        server.await.unwrap();
        moved.await.unwrap();
    }

    #[tokio::test]
    async fn an_interrupted_return_is_undone_at_the_next_start() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, committed) = linked(dir.path(), false);
        let mut interrupted = committed.clone();
        interrupted.phase = BindingPhase::SwitchingBack;
        write_hub_binding(dir.path(), &interrupted).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        assert!(!hub.runs_locally());

        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        assert_eq!(coordinator.snapshot().await.recovery, Some("return"));
        assert!(coordinator.live_read_binding().await.is_none());
        coordinator.start(&hub).await;
        assert_eq!(read_hub_binding(dir.path()).unwrap(), committed);
        let snapshot = coordinator.snapshot().await;
        assert_eq!((snapshot.recovery, snapshot.switching, snapshot.mode.as_str()), (None, false, "remote"));
        assert!(coordinator.session().await.is_some() && !hub.runs_locally());
        coordinator.shutdown().await;
    }

    #[tokio::test]
    async fn undoing_an_empty_return_removes_only_the_library_it_created() {
        for created in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let (paths, committed) = linked(dir.path(), false);
            let mut interrupted = committed.clone();
            interrupted.phase = BindingPhase::SwitchingBack;
            write_hub_binding(dir.path(), &interrupted).unwrap();
            // The local backend had already created a library when the power went.
            fs::write(dir.path().join("history.db"), b"fixture").unwrap();
            fs::write(dir.path().join("history.db-journal"), b"fixture").unwrap();
            if created {
                fs::write(dir.path().join(EMPTY_RETURN_FILE), b"").unwrap();
            }
            let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
            let coordinator = Arc::new(RemoteCoordinator::new(paths));
            coordinator.start(&hub).await;
            assert_eq!(read_hub_binding(dir.path()).unwrap(), committed);
            // A library that was there before the return is never removed.
            assert_eq!(dir.path().join("history.db").exists(), !created);
            assert!(!dir.path().join(EMPTY_RETURN_FILE).exists());
            if created {
                assert!(!dir.path().join("history.db-journal").exists());
                assert!(coordinator.return_is_empty(&hub).await.unwrap(), "the next return can start again");
            }
            coordinator.shutdown().await;
        }
    }

    #[tokio::test]
    async fn the_remote_computer_stays_in_use_until_the_local_hub_has_proved_that_it_can_write() {
        use crate::hub_supervisor::HubState;
        use crate::operation_trace::test_support::serve;
        let dir = tempfile::tempdir().unwrap();
        let (paths, committed) = linked(dir.path(), false);
        write_hub_binding(dir.path(), &committed).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        coordinator.start(&hub).await;
        assert!(coordinator.return_is_empty(&hub).await.unwrap());
        assert_eq!(coordinator.return_to_local(&hub, false).await.unwrap_err(), "empty_return_confirmation_required");

        let (port, server) = serve(2, {
            let mut replies = [json!({}), json!({ "acknowledged": true })].into_iter();
            let binding = dir.path().to_path_buf();
            move |headers, body| {
                assert!(headers.starts_with(HUB_READY));
                assert!(body["device"].as_str().unwrap().starts_with("switch-probe-") && body["deleted"] == json!([]));
                assert_eq!(read_hub_binding(&binding).unwrap().phase, BindingPhase::SwitchingBack);
                (200, replies.next().unwrap())
            }
        }).await;
        for (state, port) in [(HubState::Failed { message: "fixture".into() }, None), (HubState::Running, Some(port))] {
            hub.pretend(state, port).await;
            assert_eq!(coordinator.return_to_local(&hub, true).await.unwrap_err(), "local_backend_unverified");
            assert_eq!(read_hub_binding(dir.path()).unwrap(), committed);
            assert!(coordinator.session().await.is_some() && !hub.runs_locally());
        }
        hub.pretend(HubState::Running, Some(port)).await;
        let snapshot = coordinator.return_to_local(&hub, true).await.unwrap();
        assert_eq!((snapshot.mode.as_str(), snapshot.switching), ("local", false));
        assert_eq!(read_hub_binding(dir.path()).unwrap(), HubBinding::local(5));
        assert!(hub.runs_locally() && !RemoteCoordinator::is_remote_on_disk(dir.path()));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn waiting_records_go_with_the_backend_as_on_the_mac() {
        use crate::hub_supervisor::HubState;
        use crate::operation_trace::test_support::serve;
        use crate::record::{Capture, Record};
        use crate::uploader::Uploader;
        let dir = tempfile::tempdir().unwrap();
        let (paths, remote) = linked(dir.path(), false);
        let hub_id = remote.active_remote().unwrap().hub_id.clone();
        let link = read_remote_link(dir.path(), &hub_id).unwrap();
        let key = load_device_key(dir.path(), &hub_id).unwrap().private_key_bytes();
        PreparedPairing {
            link, key, channel: PairedChannel::Relay, token: None, repairing: false, retained: true, expires_at: None,
        }.save(dir.path()).unwrap();
        // Stand in for a supervisor that has already stopped its local process.
        write_hub_binding(dir.path(), &remote).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        write_hub_binding(dir.path(), &HubBinding::local(0)).unwrap();
        Uploader::assign_legacy_outbox(dir.path()).unwrap();
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        let (_port, ready) = tokio::sync::watch::channel(None);
        let uploader = Arc::new(Uploader::new(dir.path().into(), ready).with_remote(Arc::clone(&coordinator)));
        coordinator.attach_uploader(&uploader);
        let record = |n: i64, source: &str| Record::new(
            "win-dddd5555".into(), source.into(), "span".into(), 1_794_000_000_000 + n * 1000, None, None,
            format!("Fixture {n}"), String::new(), Capture { method: "api".into(), confidence: None },
        );
        let ids = |hub: Option<&str>| uploader.outbox_for(hub).waiting_batches().unwrap().into_iter()
            .flat_map(|batch| batch.records).map(|record| record.id).collect::<Vec<_>>();
        let earlier = record(0, "windows.screen");
        uploader.enqueue(vec![earlier.clone()]).await;

        coordinator.commit_switch(&hub).await.unwrap();
        assert_eq!((ids(None), ids(Some(&hub_id))), (vec![], vec![earlier.id.clone()]));

        let (unsent, correction) = (record(1, "windows.screen"), record(2, "manual.correction"));
        uploader.enqueue(vec![unsent.clone(), correction.clone()]).await;
        let mailed = coordinator.session().await.unwrap().mailed_files();
        assert_eq!(uploader.return_count(Some(mailed)).await.unwrap(), 2, "what the return preview shows");
        let (port, server) = serve(1, |_, _| (200, json!({ "acknowledged": true }))).await;
        hub.pretend(HubState::Running, Some(port)).await;
        coordinator.return_to_local(&hub, true).await.unwrap();
        server.await.unwrap();
        assert_eq!(ids(None), [earlier.id, unsent.id]);
        assert_eq!(ids(Some(&hub_id)), [correction.id], "a correction may name a record only the remote computer has");
        coordinator.shutdown().await;
    }

    // Review finding D3-14 (2026-12-18): a first connection whose binding was never published went back to this PC
    // but left the new identity in place of the earlier one, which still worked.
    #[tokio::test]
    async fn a_new_pairing_that_is_never_published_gives_back_the_earlier_identity() {
        use crate::uploader::Uploader;
        let dir = tempfile::tempdir().unwrap();
        let (paths, remote) = linked(dir.path(), false);
        let hub_id = remote.active_remote().unwrap().hub_id.clone();
        let earlier = read_remote_link(dir.path(), &hub_id).unwrap();
        let earlier_key = load_device_key(dir.path(), &hub_id).unwrap().private_key_bytes();
        let local = HubBinding::local(0);
        write_hub_binding(dir.path(), &local).unwrap();
        Uploader::assign_legacy_outbox(dir.path()).unwrap();
        PreparedPairing {
            link: RemoteDeviceLink { device_id: "win-eeee6666".into(), ..earlier.clone() }, channel: PairedChannel::Relay,
            key: DeviceKeyPair::generate().private_key_bytes(), token: None, repairing: false, retained: false, expires_at: None,
        }.save(dir.path()).unwrap();
        let hub = Arc::new(HubSupervisor::new(paths.clone(), crate::locale::Lang::En));
        hub.assume_local_stopped();
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        let (_port, ready) = tokio::sync::watch::channel(None);
        let uploader = Arc::new(Uploader::new(dir.path().into(), ready).with_remote(Arc::clone(&coordinator)));
        coordinator.attach_uploader(&uploader);
        // The waiting records cannot be planned to move, so the binding is never published.
        fs::create_dir(dir.path().join("outbox-handover.json")).unwrap();
        assert_eq!(coordinator.commit_switch(&hub).await.unwrap_err(), "outbox_not_persisted");
        assert_eq!(read_hub_binding(dir.path()).unwrap(), local);
        assert_eq!(read_remote_link(dir.path(), &hub_id).unwrap(), earlier);
        assert_eq!(load_device_key(dir.path(), &hub_id).unwrap().private_key_bytes(), earlier_key);
        assert!(PreparedPairing::load(dir.path()).unwrap().is_some(), "connecting can be tried again or cancelled");
    }

    // Review finding D3-14 (2026-12-18): a new invitation for a computer this one had been connected to registered a
    // second device there. The Mac tries the earlier identity first and pairs again only when it is refused.
    #[tokio::test]
    async fn a_new_invitation_for_an_earlier_computer_reuses_its_identity() {
        use crate::device::envelope::encode_base64url;
        let dir = tempfile::tempdir().unwrap();
        let hub = DeviceKeyPair::generate();
        let device = DeviceKeyPair::generate();
        let hub_id = hub.hub_id();
        // The status check, the mailbox details a direct answer refreshes, and the device list.
        let (origin, server) = serve_device(3, DeviceKeyPair::from_raw_bytes(hub.private_key_bytes()), device.public_key_bytes(), |op, _| {
            match op {
                "status.get" => (200, json!({})),
                "devices.list" => (200, json!({ "devices": [] })),
                other => panic!("a new pairing is not needed: {other}"),
            }
        }).await;
        write_remote_link(dir.path(), &RemoteDeviceLink {
            hub_id: hub_id.clone(), hub_pk: hub.public_key_base64url(), device_id: "win-dddd5555".into(),
            hub_name: Some("Fixture hub".into()), role: "admin".into(), addrs: vec![], manual_addr: None,
            last_direct_addr: None, relay: None, frozen: false,
        }).unwrap();
        save_device_key(dir.path(), &hub_id, &device).unwrap();
        write_hub_binding(dir.path(), &HubBinding::local(0)).unwrap();
        let coordinator = RemoteCoordinator::new(AppPaths { data_dir: dir.path().into(), runtime_dir: dir.path().into(), bun_exe: "bun".into() });
        let payload = json!({
            "v": 1, "hub_id": hub_id, "name": "Fixture hub", "pk": hub.public_key_base64url(),
            "code": encode_base64url(&[0x42; 16]), "addrs": [origin],
            "expires_at": (Utc::now() + chrono::Duration::seconds(60)).to_rfc3339(), "role": "admin",
        });
        let invite = format!("tacit://pair?d={}", encode_base64url(payload.to_string().as_bytes()));
        let target = coordinator.check_connection(&invite, None, false).await.unwrap();
        assert_eq!(target.device_id, "win-dddd5555");
        assert!(PreparedPairing::load(dir.path()).unwrap().unwrap().retained);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn reconnecting_is_confirmed_like_a_new_connection_and_cancelling_keeps_the_identity() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, remote) = linked(dir.path(), true);
        let hub_id = remote.active_remote().unwrap().hub_id.clone();
        let coordinator = Arc::new(RemoteCoordinator::new(paths));
        assert_eq!(coordinator.reconnect_retained(&hub_id, None).await.unwrap_err(), "unreachable");
        assert_eq!(coordinator.reconnect_retained(&hub_id, Some("not an address")).await.unwrap_err(), "invalid_manual_address");
        assert_eq!(coordinator.reconnect_retained("unknown", None).await.unwrap_err(), "retained_invalid");
        assert!(coordinator.snapshot().await.prepared.is_none());

        let link = read_remote_link(dir.path(), &hub_id).unwrap();
        let key = load_device_key(dir.path(), &hub_id).unwrap().private_key_bytes();
        let prepared = PreparedPairing {
            link, channel: PairedChannel::Relay, key, token: None, repairing: false, retained: true, expires_at: None,
        };
        prepared.save(dir.path()).unwrap();
        assert_eq!(coordinator.snapshot().await.prepared.unwrap().hub_id, hub_id);
        coordinator.cancel_pending().await.unwrap();
        let snapshot = coordinator.snapshot().await;
        assert!(snapshot.prepared.is_none() && !snapshot.unfinished_pairing);
        assert_eq!(snapshot.retained.len(), 1);

        // Giving up a new pairing that the remote computer cannot be told about asks the user to look there.
        PreparedPairing { retained: false, ..prepared }.save(dir.path()).unwrap();
        assert_eq!(coordinator.cancel_pending().await.unwrap_err(), "remote_cleanup_required");
        assert!(coordinator.snapshot().await.unfinished_pairing);
        assert!(!coordinator.dismiss_unfinished_pairing().await.unwrap().unfinished_pairing);
    }
}
