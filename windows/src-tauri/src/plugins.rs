use crate::config::{AppPaths, CollectorSettings};
use crate::extension_sources::{extension_id, installed, installed_ids};
use crate::hub_supervisor::{configure_no_window, terminate_child_tree, wait_for_shutdown};
use crate::locale::Lang;
use crate::operation_trace::{
    self, Attrs, Context, Destination, ErrorCode, Journal, Operation, Outcome, RequestError,
    Status, Trace,
};
use crate::record::format_local_iso;
use crate::recording_pause::RecordingPause;
use crate::session_tools::{import_pauses, SessionImportReceipt, SessionScanHistory, SessionScans};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{watch, Mutex, RwLock};

pub const PLUGIN_INTERVAL_SECS: u64 = 300;
pub const PLUGIN_TIMEOUT_SECS: u64 = 180;
/// 导入可能要读很多年的日志，和 Mac 的 PluginImport.timeout 一样放宽到 30 分钟。
pub const PLUGIN_IMPORT_TIMEOUT_SECS: u64 = 1800;
pub const BUILTIN_PLUGINS: [&str; 2] = ["agent-sessions", "browser"];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginSummary {
    pub failure: Option<String>,
    pub warnings: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_tools: Option<SessionScans>,
    #[serde(default)]
    pub accepted: u64,
    #[serde(default)]
    pub duplicates: u64,
    #[serde(default)]
    pub rejected: u64,
    #[serde(default)]
    pub exit_code: i32,
    #[serde(default)]
    pub filtered: u64,
    #[serde(default)]
    pub state_written: bool,
    #[serde(default)]
    pub protocol_errors: u64,
    #[serde(default)]
    pub released: u64,
    #[serde(default)]
    pub release_errors: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct PluginRunStatus {
    pub running: bool,
    pub last_run_at: Option<String>,
    pub elapsed_seconds: Option<u64>,
    pub summary: Option<PluginSummary>,
    pub error: Option<String>,
}

/// How one run of a source ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RunResult {
    /// The plugin ran and reported no failure.
    Done,
    /// The plugin ran and failed (its message is in the source status).
    Failed,
    /// It did not run: paused, disabled, backend not ready, or a run was in progress and not waited for.
    Skipped,
    /// It was stopped part way (pause, disabling the source, quitting).
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RunSkipReason {
    Inactive,
    BackendUnavailable,
    Busy,
}

type SourceRunResult = Result<(RunResult, u64), RunSkipReason>;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct HistoryImportResult {
    pub accepted: u64,
    pub failed: Vec<String>,
    pub finished_at: String,
}

impl HistoryImportResult {
    pub(crate) fn finished(accepted: u64, failed: Vec<String>) -> Self {
        Self { accepted, failed, finished_at: format_local_iso(chrono::Utc::now().timestamp_millis()) }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PluginExecOutcome {
    Cancelled,
    Finished(Option<PluginSummary>, Option<String>),
}

pub fn parse_plugin_summary(stdout: &str) -> Option<PluginSummary> {
    let last_line = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    serde_json::from_str(last_line).ok()
}

pub fn plugin_failure_message(failure: Option<&str>, lang: Lang) -> String {
    match failure {
        Some("sandbox") => lang.pick(
            "当前系统无法隔离此数据源，未执行",
            "This source couldn't run because Windows couldn't isolate it",
        ),
        Some("disabled") => lang.pick("这个数据源已停用。", "This source is off."),
        Some("permission") => lang.pick(
            "无权读取来源",
            "Permission to read the source is missing",
        ),
        Some("missing_file") => lang.pick(
            "来源文件或程序不存在",
            "The source file or program is missing",
        ),
        Some("network") => lang.pick("连接失败", "Connection failed"),
        Some("storage") => lang.pick("记录保存失败", "Couldn't save records"),
        Some("interrupted") => lang.pick("已中断", "Interrupted"),
        Some("protocol") => lang.pick("读取结果有问题", "Couldn't read the source results"),
        Some("rejected") => lang.pick("部分记录格式不对，没有保存", "Some records had an invalid format and were skipped"),
        Some("cleanup") => lang.pick("清理临时数据失败", "Couldn't clear temporary data"),
        // A run cut off at its time limit reads like any other failed read, as on the Mac.
        _ => lang.pick(
            "读取失败",
            "Couldn't read the source",
        ),
    }
    .to_string()
}

type RunControl = (Arc<Mutex<()>>, watch::Sender<u64>);

pub struct PluginRunner {
    paths: AppPaths,
    /// System language; the preference file wins when it names one.
    lang: Lang,
    paused: Arc<AtomicBool>,
    recording_pause: Arc<RecordingPause>,
    settings: Arc<RwLock<CollectorSettings>>,
    ready_port: watch::Receiver<Option<u16>>,
    remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
    journal: Arc<Journal>,
    shutdown: watch::Receiver<bool>,
    statuses: Arc<RwLock<HashMap<String, PluginRunStatus>>>,
    session_scans: RwLock<SessionScanHistory>,
    locks: HashMap<String, Arc<Mutex<()>>>,
    cancel_txs: HashMap<String, watch::Sender<u64>>,
    extensions: std::sync::Mutex<HashMap<String, RunControl>>,
    pub(crate) extension_management: Mutex<()>,
    manual_tasks: std::sync::Mutex<Vec<tauri::async_runtime::JoinHandle<()>>>,
}

impl PluginRunner {
    pub fn new(
        paths: AppPaths,
        lang: Lang,
        paused: Arc<AtomicBool>,
        settings: Arc<RwLock<CollectorSettings>>,
        ready_port: watch::Receiver<Option<u16>>,
        shutdown: watch::Receiver<bool>,
    ) -> Self {
        let mut statuses = HashMap::new();
        let mut locks = HashMap::new();
        let mut cancel_txs = HashMap::new();
        for name in BUILTIN_PLUGINS {
            statuses.insert(name.to_string(), PluginRunStatus::default());
            locks.insert(name.to_string(), Arc::new(Mutex::new(())));
            let (tx, _) = watch::channel(0u64);
            cancel_txs.insert(name.to_string(), tx);
        }
        Self {
            journal: Journal::new(paths.data_dir.clone()),
            paths,
            lang,
            paused,
            recording_pause: Arc::new(RecordingPause::default()),
            settings,
            ready_port,
            remote: None,
            shutdown,
            statuses: Arc::new(RwLock::new(statuses)),
            session_scans: RwLock::new(SessionScanHistory::default()),
            locks,
            cancel_txs,
            extensions: std::sync::Mutex::new(HashMap::new()),
            extension_management: Mutex::new(()),
            manual_tasks: std::sync::Mutex::new(Vec::new()),
        }
    }

    pub fn with_remote(mut self, remote: Arc<crate::device::switch::RemoteCoordinator>) -> Self {
        self.remote = Some(remote);
        self
    }

    pub(crate) fn with_recording_pause(mut self, recording_pause: Arc<RecordingPause>) -> Self {
        self.recording_pause = recording_pause;
        self
    }

    pub(crate) fn with_journal(mut self, journal: Arc<Journal>) -> Self {
        self.journal = journal;
        self
    }

    fn lang(&self) -> Lang {
        crate::locale::resolve(&self.paths.data_dir, self.lang)
    }

    pub async fn status(&self, name: &str) -> PluginRunStatus {
        self.statuses
            .read()
            .await
            .get(name)
            .cloned()
            .unwrap_or_default()
    }

    pub(crate) async fn session_scans(&self) -> SessionScanHistory {
        self.session_scans.read().await.clone()
    }

    pub(crate) async fn session_setting_changed(
        self: &Arc<Self>,
        source: &str,
        enabled: bool,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) {
        let name = "agent-sessions";
        let was_running = self.locks[name].try_lock().is_err();
        {
            let mut scans = self.session_scans.write().await;
            self.cancel_plugin(name);
            scans.forget(source);
        }
        if enabled || was_running {
            let runner = Arc::clone(self);
            let handle = tauri::async_runtime::spawn(async move {
                runner.run_checked(name, None, true, &on_change).await;
            });
            if let Ok(mut tasks) = self.manual_tasks.lock() {
                tasks.retain(|task| !task.inner().is_finished());
                tasks.push(handle);
            }
        }
    }

    fn extension_control(&self, id: &str) -> RunControl {
        let mut controls = self.extensions.lock().expect("extension controls");
        controls.entry(id.to_owned()).or_insert_with(|| (Arc::new(Mutex::new(())), watch::channel(0).0)).clone()
    }

    pub(crate) fn extension_run_lock(&self, id: &str) -> Arc<Mutex<()>> {
        self.extension_control(id).0
    }

    pub(crate) async fn clear_extension_status(&self, id: &str) {
        self.statuses.write().await.remove(id);
    }

    async fn enabled_plugin_names(&self) -> Vec<String> {
        let cfg = self.settings.read().await.clone();
        let mut names: Vec<_> = [("agent-sessions", cfg.agent_sessions), ("browser", cfg.browser)]
            .into_iter().filter_map(|(name, enabled)| enabled.then(|| name.to_owned())).collect();
        for id in installed_ids(&self.paths.data_dir).await {
            if self.is_source_enabled(&id).await { names.push(id); }
        }
        names
    }

    /// Immediately terminate a running plugin process tree (e.g. when its source is disabled).
    pub fn cancel_plugin(&self, name: &str) {
        if let Some(tx) = self.cancel_txs.get(name) {
            tx.send_modify(|v| *v = v.wrapping_add(1));
        } else if let Some((_, tx)) = self.extensions.lock().expect("extension controls").get(name) {
            tx.send_modify(|v| *v = v.wrapping_add(1));
        }
    }

    /// Immediately terminate all running plugin process trees (e.g. on pause or shutdown).
    pub fn cancel_all(&self) {
        let extensions = self.extensions.lock().expect("extension controls");
        for tx in self.cancel_txs.values().chain(extensions.values().map(|(_, tx)| tx)) {
            tx.send_modify(|v| *v = v.wrapping_add(1));
        }
    }

    async fn is_source_enabled(&self, name: &str) -> bool {
        if extension_id(name) {
            return installed(&self.paths.data_dir, name).await.is_some_and(|plugin| plugin.enabled);
        }
        let cfg = self.settings.read().await;
        match name {
            "agent-sessions" => cfg.agent_sessions,
            "browser" => cfg.browser,
            _ => false,
        }
    }

    async fn has_backend(&self) -> bool {
        if let Some(ref remote) = self.remote {
            if remote.is_remote().await {
                if let Some(session) = remote.session().await {
                    return !session.is_frozen().await;
                }
                return false;
            }
        }
        self.ready_port.borrow().is_some()
    }

    pub async fn run_one(&self, name: &str, on_change: &Arc<dyn Fn() + Send + Sync>) {
        self.run_one_since(name, None, on_change).await;
    }

    /// `since` 是 RFC 3339 时间，用于维护里的“重新导入最近 7 天 / 导入全部历史”；与定时读取共用同一把锁。
    /// A run already in progress is not interrupted: this one is skipped.
    pub async fn run_one_since(
        &self,
        name: &str,
        since: Option<&str>,
        on_change: &Arc<dyn Fn() + Send + Sync>,
    ) {
        let _ = self.run_checked(name, since, false, on_change).await;
    }

    /// Runs one source and says how it went. With `wait`, a run already in progress is waited for
    /// (and then this one runs); without it, this one is skipped.
    pub(crate) async fn run_checked(
        &self,
        name: &str,
        since: Option<&str>,
        wait: bool,
        on_change: &Arc<dyn Fn() + Send + Sync>,
    ) -> RunResult {
        self.run_with_skip_reason(name, since, wait, on_change)
            .await
            .unwrap_or(RunResult::Skipped)
    }

    pub(crate) async fn run_with_skip_reason(
        &self,
        name: &str,
        since: Option<&str>,
        wait: bool,
        on_change: &Arc<dyn Fn() + Send + Sync>,
    ) -> Result<RunResult, RunSkipReason> {
        self.run_with_receipt(name, since, wait, false, on_change).await.map(|(result, _)| result)
    }

    async fn run_with_receipt(
        &self,
        name: &str,
        since: Option<&str>,
        wait: bool,
        allow_paused: bool,
        on_change: &Arc<dyn Fn() + Send + Sync>,
    ) -> SourceRunResult {
        self.run_scoped(name, since, wait, allow_paused, None, on_change)
            .await
            .map(|(result, summary)| (result, summary.map_or(0, |s| s.accepted)))
    }

    pub(crate) async fn import_recent_session(
        &self,
        source: &str,
        on_change: &Arc<dyn Fn() + Send + Sync>,
    ) -> Result<SessionImportReceipt, String> {
        let since = (chrono::Utc::now() - chrono::Duration::days(7))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        match self.run_scoped("agent-sessions", Some(&since), true, false, Some(source), on_change).await {
            Ok((result, Some(summary))) => Ok(SessionImportReceipt {
                accepted: summary.accepted,
                duplicates: summary.duplicates,
                failed: result != RunResult::Done || summary.failure.is_some() || summary.session_tools.is_none(),
                skipped_lines: summary.warnings.is_some_and(|warnings| !warnings.is_empty()),
                scan: summary.session_tools.and_then(|scans| scans.get(source).copied()),
            }),
            Err(RunSkipReason::BackendUnavailable) => Err("background_unavailable".into()),
            Err(RunSkipReason::Inactive) | Ok((RunResult::Cancelled, _)) => Err("source_inactive".into()),
            _ => Err("source_failed".into()),
        }
    }

    async fn run_scoped(
        &self,
        name: &str,
        since: Option<&str>,
        wait: bool,
        allow_paused: bool,
        tool: Option<&str>,
        on_change: &Arc<dyn Fn() + Send + Sync>,
    ) -> Result<(RunResult, Option<PluginSummary>), RunSkipReason> {
        let _write = match &self.remote {
            Some(remote) => Some(remote.try_plugin_job().ok_or(RunSkipReason::BackendUnavailable)?),
            None => None,
        };
        let (lock, cancel_tx) = if let (Some(lock), Some(cancel_tx)) = (self.locks.get(name), self.cancel_txs.get(name)) {
            (Arc::clone(lock), cancel_tx.clone())
        } else if extension_id(name) && self.is_source_enabled(name).await {
            self.extension_control(name)
        } else {
            return Err(RunSkipReason::Inactive);
        };
        let mut shutdown_rx = self.shutdown.clone();
        let _guard = if wait {
            tokio::select! {
                guard = lock.lock() => guard,
                _ = wait_for_shutdown(&mut shutdown_rx) => return Ok((RunResult::Cancelled, None)),
            }
        } else {
            match lock.try_lock() {
                Ok(guard) => guard,
                Err(_) => return Err(RunSkipReason::Busy),
            }
        };
        // Subscribe BEFORE checking paused/enabled/shutdown so no concurrent cancel can be missed.
        let mut cancel_rx = cancel_tx.subscribe();

        if let Some(source) = tool {
            if name != "agent-sessions" || import_pauses(&*self.settings.read().await, source).is_none() {
                return Err(RunSkipReason::Inactive);
            }
        }

        if *self.shutdown.borrow()
            || (!allow_paused && self.paused.load(Ordering::SeqCst))
            || !self.is_source_enabled(name).await
        {
            return Err(RunSkipReason::Inactive);
        }
        let remote_session = match &self.remote {
            Some(remote) if remote.is_remote().await => {
                let session = remote
                    .session()
                    .await
                    .ok_or(RunSkipReason::BackendUnavailable)?;
                if session.is_frozen().await {
                    return Err(RunSkipReason::BackendUnavailable);
                }
                Some(session)
            }
            _ => None,
        };
        let local_port = *self.ready_port.borrow();
        if remote_session.is_none() && local_port.is_none() {
            return Err(RunSkipReason::BackendUnavailable);
        }

        {
            let mut map = self.statuses.write().await;
            let entry = map.entry(name.to_string()).or_default();
            entry.running = true;
            if tool.is_none() {
                entry.error = None;
            }
        }
        on_change();

        let destination = match remote_session {
            Some(session) => Some(Destination::Remote(session)),
            None => local_port.and_then(|port| Destination::local(&self.paths.data_dir, port)),
        };
        let started = std::time::Instant::now();
        let outcome = if let Some(destination) = destination {
            let trace = self.journal.start(
                destination.scope(&self.paths.data_dir).await,
                Operation::Plugin,
            );
            let outcome = self
                .exec_plugin_stdio(
                    name,
                    destination,
                    since,
                    allow_paused,
                    tool,
                    &mut cancel_rx,
                    &mut shutdown_rx,
                    trace.as_ref(),
                )
                .await;
            if let Some(trace) = &trace {
                observe_plugin(trace, &outcome, started);
            }
            outcome
        } else {
            PluginExecOutcome::Finished(None, Some(plugin_failure_message(None, self.lang())))
        };

        if name == "agent-sessions" {
            if let PluginExecOutcome::Finished(Some(summary), None) = &outcome {
                if let Some(scans) = &summary.session_tools {
                    let mut last = self.session_scans.write().await;
                    if !cancel_rx.has_changed().unwrap_or(false) {
                        last.record(scans, tool);
                    }
                }
            }
        }
        let result = match outcome {
            PluginExecOutcome::Cancelled => {
                let mut map = self.statuses.write().await;
                let entry = map.entry(name.to_string()).or_default();
                entry.running = false;
                (RunResult::Cancelled, None)
            }
            PluginExecOutcome::Finished(summary, error) => {
                let finished_at = format_local_iso(chrono::Utc::now().timestamp_millis());
                let mut map = self.statuses.write().await;
                let entry = map.entry(name.to_string()).or_default();
                entry.running = false;
                let failed = error.is_some();
                // The last full scan must not appear to have run just because one tool was retried.
                if tool.is_none() {
                    entry.last_run_at = Some(finished_at);
                    entry.elapsed_seconds = Some(started.elapsed().as_secs());
                    entry.summary = summary.clone();
                    entry.error = error;
                }
                (if failed { RunResult::Failed } else { RunResult::Done }, summary)
            }
        };
        on_change();
        Ok(result)
    }

    pub async fn sync_enabled(self: &Arc<Self>, on_change: Arc<dyn Fn() + Send + Sync>) {
        if *self.shutdown.borrow() || self.paused.load(Ordering::SeqCst) {
            return;
        }
        if !self.has_backend().await {
            return;
        }
        let mut handles = Vec::new();
        for name in self.enabled_plugin_names().await {
            let runner = Arc::clone(self);
            let cb = Arc::clone(&on_change);
            handles.push(tokio::spawn(async move {
                runner.run_one(&name, &cb).await;
            }));
        }
        for h in handles {
            let _ = h.await;
        }
    }

    /// Settings history import reads enabled sources once, including during a global pause.
    /// Returns each import's own counts, including records saved before a source failed.
    pub(crate) async fn import_enabled(
        self: &Arc<Self>,
        since: &str,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<HistoryImportResult, String> {
        self.read_enabled(Some(since), true, on_change).await
    }

    /// Reads every enabled source once. A source that fails is named in the receipt instead of failing the others.
    pub(crate) async fn read_enabled(
        self: &Arc<Self>,
        since: Option<&str>,
        require_any: bool,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<HistoryImportResult, String> {
        let results = self.run_group(since, require_any, on_change).await?;
        let mut accepted = 0;
        let mut failed = Vec::new();
        for (name, result) in results {
            if let Ok((_, count)) = result {
                accepted += count;
            }
            if !matches!(result, Ok((RunResult::Done, _))) {
                failed.push(name);
            }
        }
        Ok(HistoryImportResult::finished(accepted, failed))
    }

    /// A manual read or history import waits its turn and reports what stopped it.
    pub(crate) async fn run_to_completion(
        &self,
        name: &str,
        since: Option<&str>,
        on_change: &Arc<dyn Fn() + Send + Sync>,
    ) -> Result<(), String> {
        Self::completion(self.run_with_receipt(name, since, true, false, on_change).await)
    }

    fn completion(result: SourceRunResult) -> Result<(), String> {
        match result {
            Ok((RunResult::Done, _)) => Ok(()),
            Err(RunSkipReason::BackendUnavailable) => Err("background_unavailable".into()),
            Ok((RunResult::Cancelled | RunResult::Skipped, _)) | Err(RunSkipReason::Inactive) => {
                Err("source_inactive".into())
            }
            Ok((RunResult::Failed, _)) | Err(RunSkipReason::Busy) => Err("source_failed".into()),
        }
    }

    /// Reads every enabled source now, waiting for a run already in progress, and reports whether
    /// all of them finished. `require_any` also fails when no source is enabled (nothing was read).
    async fn run_group(
        self: &Arc<Self>,
        since: Option<&str>,
        require_any: bool,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<Vec<(String, SourceRunResult)>, String> {
        if *self.shutdown.borrow() {
            return Err("source_inactive".into());
        }
        if !self.has_backend().await {
            return Err("background_unavailable".into());
        }
        let mut handles = Vec::new();
        for name in self.enabled_plugin_names().await {
            let runner = Arc::clone(self);
            let cb = Arc::clone(&on_change);
            let since = since.map(str::to_owned);
            let source = name.clone();
            handles.push((name, tokio::spawn(async move {
                runner.run_with_receipt(&source, since.as_deref(), true, true, &cb).await
            })));
        }
        if handles.is_empty() && require_any {
            return Err("source_inactive".into());
        }
        let mut results = Vec::with_capacity(handles.len());
        for (name, handle) in handles {
            results.push((name, handle.await.unwrap_or(Ok((RunResult::Failed, 0)))));
        }
        Ok(results)
    }

    /// Manual sync entry point (tray menu & UI button). Respects pause, source toggles,
    /// Hub readiness, and tracks spawned tasks so quit can cancel and wait for them cleanly.
    pub fn trigger_manual_sync(self: &Arc<Self>, on_change: Arc<dyn Fn() + Send + Sync>) {
        if *self.shutdown.borrow() || self.paused.load(Ordering::SeqCst) {
            return;
        }
        if self.remote.is_none() && self.ready_port.borrow().is_none() {
            return;
        }
        let runner = Arc::clone(self);
        let handle = tauri::async_runtime::spawn(async move {
            runner.sync_enabled(on_change).await;
        });
        if let Ok(mut guard) = self.manual_tasks.lock() {
            guard.retain(|h| !h.inner().is_finished());
            guard.push(handle);
        }
    }

    /// Cancel all active plugins and wait for any manual sync tasks to exit.
    pub async fn stop_all_and_wait(&self) {
        self.cancel_all();
        let tasks: Vec<_> = self
            .manual_tasks
            .lock()
            .map(|mut g| g.drain(..).collect())
            .unwrap_or_default();
        for task in tasks {
            let _ = task.await;
        }
    }

    pub fn spawn_scheduler(
        self: Arc<Self>,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        tauri::async_runtime::spawn(async move {
            let mut shutdown = self.shutdown.clone();
            // Brief initial delay so Hub can finish starting before the first scheduled run.
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(15)) => {}
                _ = wait_for_shutdown(&mut shutdown) => {
                    return;
                }
            }

            let mut ticker = tokio::time::interval(Duration::from_secs(PLUGIN_INTERVAL_SECS));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

            loop {
                if *shutdown.borrow() {
                    break;
                }
                tokio::select! {
                    biased;
                    _ = wait_for_shutdown(&mut shutdown) => {
                        self.cancel_all();
                        break;
                    }
                    _ = ticker.tick() => {
                        if self.paused.load(Ordering::SeqCst) || *shutdown.borrow() {
                            continue;
                        }
                        self.sync_enabled(Arc::clone(&on_change)).await;
                    }
                }
            }
        })
    }

    async fn exec_plugin_stdio(
        &self,
        name: &str,
        destination: Destination,
        since: Option<&str>,
        allow_paused: bool,
        tool: Option<&str>,
        cancel_rx: &mut watch::Receiver<u64>,
        shutdown_rx: &mut watch::Receiver<bool>,
        trace: Option<&Trace>,
    ) -> PluginExecOutcome {
        let bun = &self.paths.bun_exe;
        let cli = self.paths.hub_cli();
        let entry = self.paths.plugin_entry(name);
        let extension = extension_id(name);
        if !bun.exists() || !cli.exists() || (!extension && !entry.exists()) {
            return PluginExecOutcome::Finished(
                None,
                Some(plugin_failure_message(Some("missing_file"), self.lang())),
            );
        }
        if *shutdown_rx.borrow()
            || ((!allow_paused || extension) && self.paused.load(Ordering::SeqCst))
            || cancel_rx.has_changed().unwrap_or(false)
        {
            return PluginExecOutcome::Cancelled;
        }
        let device = destination.device().await;
        let mut cmd = Command::new(bun);
        cmd.arg(&cli)
            .arg(if extension { "plugin-run" } else { "run-plugin" })
            .arg(name)
            .arg("--transport")
            .arg("stdio")
            .arg("--device")
            .arg(&device);
        if extension {
            Self::set_extension_environment(&mut cmd, &self.paths);
        } else {
            cmd.arg("--").arg(bun).arg(&entry);
        }
        if let Some(since) = since {
            cmd.arg("--since").arg(since);
        }
        if name == "agent-sessions" {
            let settings = self.settings.read().await;
            let scoped;
            let intervals = if let Some(source) = tool {
                let Some(mask) = import_pauses(&settings, source) else {
                    return PluginExecOutcome::Cancelled;
                };
                scoped = mask;
                &scoped
            } else {
                &settings.session_pauses
            };
            let pauses = serde_json::to_string(intervals)
                .expect("session pauses contain only source names and integers");
            cmd.env("RA_SESSION_PAUSES", pauses);
        }
        cmd.env("RA_DATA_DIR", &self.paths.data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_no_window(&mut cmd);

        let timeout = Duration::from_secs(if since.is_some() {
            PLUGIN_IMPORT_TIMEOUT_SECS
        } else {
            PLUGIN_TIMEOUT_SECS
        });
        self.run_plugin_process(
            cmd,
            name,
            destination,
            timeout,
            allow_paused,
            cancel_rx,
            shutdown_rx,
            trace,
        )
        .await
    }

    async fn run_plugin_process(
        &self,
        mut cmd: Command,
        name: &str,
        destination: Destination,
        timeout: Duration,
        allow_paused: bool,
        cancel_rx: &mut watch::Receiver<u64>,
        shutdown_rx: &mut watch::Receiver<bool>,
        trace: Option<&Trace>,
    ) -> PluginExecOutcome {
        if *shutdown_rx.borrow()
            || (!allow_paused && self.paused.load(Ordering::SeqCst))
            || cancel_rx.has_changed().unwrap_or(false)
        {
            return PluginExecOutcome::Cancelled;
        }
        let browser_rules = if name == "browser" {
            let Some(rules) = crate::config::load_exclusions(&self.paths.data_dir) else {
                return PluginExecOutcome::Finished(None, Some(self.lang().pick(
                    "排除列表无法读取，已暂停屏幕和网页记录。",
                    "Screen and web recording is paused because exclusions couldn't be read.",
                ).to_owned()));
            };
            Some(rules)
        } else {
            None
        };
        let device_for_proxy = destination.device().await;
        let remote = matches!(destination, Destination::Remote(_));
        if self.set_capture_pauses(&mut cmd, name).is_none() {
            return PluginExecOutcome::Finished(None, Some(self.lang().pick(
                "无法应用暂停时段，已停止读取此来源。",
                "Could not apply the recording pauses. Reading from this source was stopped.",
            ).to_owned()));
        }
        if cancel_rx.has_changed().unwrap_or(true) {
            return PluginExecOutcome::Cancelled;
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(error) => {
                if let Some(trace) = trace {
                    trace.error(Attrs {
                        error_code: Some(if error.kind() == std::io::ErrorKind::PermissionDenied {
                            ErrorCode::Permission
                        } else {
                            ErrorCode::Unknown
                        }),
                        ..Attrs::default()
                    });
                }
                return PluginExecOutcome::Finished(
                    None,
                    Some(plugin_failure_message(Some("missing_file"), self.lang())),
                );
            }
        };
        if let Some(trace) = trace {
            trace.processing();
        }
        let pid = child.id();
        let mut child_stdin = child.stdin.take();
        let child_stdout = child.stdout.take();
        let stderr_task = child.stderr.take().map(|mut err| {
            tokio::spawn(async move {
                let mut sink = Vec::new();
                let _ = err.read_to_end(&mut sink).await;
            })
        });

        let plugin_name = name.to_string();
        let data_dir = self.paths.data_dir.clone();
        let proxy_trace = trace.cloned();
        let plugin_cancel = cancel_rx.clone();
        let stdout_task = child_stdout.map(|out| {
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                let mut last_summary: Option<PluginSummary> = None;
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    if val.get("type").and_then(|v| v.as_str()) == Some("ingest") {
                        if plugin_cancel.has_changed().unwrap_or(true) {
                            break;
                        }
                        let id = val.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                        let reply = if browser_rules.as_ref().is_some_and(|rules| {
                            crate::config::load_exclusions(&data_dir).as_ref() != Some(rules)
                        }) {
                            Err((409, "Screen exclusions changed"))
                        } else {
                            proxy_plugin_ingest(
                                &plugin_name,
                                &device_for_proxy,
                                &destination,
                                val.get("records"),
                                proxy_trace.as_ref(),
                            ).await
                        };
                        let wire = match reply {
                            Ok(result) => serde_json::json!({
                                "type": "ingest_result",
                                "id": id,
                                "ok": true,
                                "result": result,
                            }),
                            Err((status, err)) => serde_json::json!({
                                "type": "ingest_result",
                                "id": id,
                                "ok": false,
                                "status": status,
                                "error": err,
                            }),
                        };
                        if let Some(ref mut stdin) = child_stdin {
                            let line = format!("{wire}\n");
                            if stdin.write_all(line.as_bytes()).await.is_err()
                                || stdin.flush().await.is_err()
                            {
                                break;
                            }
                        }
                    } else if let Ok(summary) = serde_json::from_value::<PluginSummary>(val) {
                        last_summary = Some(summary);
                    }
                }
                last_summary
            })
        });

        let status = tokio::select! {
            biased;
            _ = wait_for_shutdown(shutdown_rx) => {
                terminate_child_tree(&mut child, pid).await;
                if let Some(h) = stdout_task { h.abort(); let _ = h.await; }
                if let Some(h) = stderr_task { let _ = h.await; }
                return PluginExecOutcome::Cancelled;
            }
            _ = cancel_rx.changed() => {
                terminate_child_tree(&mut child, pid).await;
                if let Some(h) = stdout_task { h.abort(); let _ = h.await; }
                if let Some(h) = stderr_task { let _ = h.await; }
                return PluginExecOutcome::Cancelled;
            }
            _ = tokio::time::sleep(timeout) => {
                terminate_child_tree(&mut child, pid).await;
                if let Some(h) = stdout_task { h.abort(); let _ = h.await; }
                if let Some(h) = stderr_task { let _ = h.await; }
                if let Some(trace) = trace {
                    trace.error(Attrs { error_code: Some(ErrorCode::Timeout), ..Attrs::default() });
                }
                return PluginExecOutcome::Finished(
                    None,
                    Some(plugin_failure_message(Some("timeout"), self.lang())),
                );
            }
            res = child.wait() => res,
        };

        let summary = match stdout_task {
            Some(h) => h.await.ok().flatten(),
            None => None,
        };
        if let Some(h) = stderr_task {
            let _ = h.await;
        }
        let ok_exit = status.map(|s| s.success()).unwrap_or(false);
        if ok_exit {
            if let Some(ref s) = summary {
                if s.failure.is_none() && s.exit_code == 0 {
                    return PluginExecOutcome::Finished(summary, None);
                }
            }
        }
        if !remote && ok_exit && summary.is_none() {
            // Preserve the local runner's treatment of an exit-zero process without a summary.
            return PluginExecOutcome::Finished(None, None);
        }
        let err = plugin_failure_message(
            summary.as_ref().and_then(|s| s.failure.as_deref()),
            self.lang(),
        );
        PluginExecOutcome::Finished(summary, Some(err))
    }

    fn set_capture_pauses(&self, cmd: &mut Command, name: &str) -> Option<()> {
        cmd.env_remove("RA_CAPTURE_PAUSES");
        // plugin-run consumes this in the trusted host. Its QuickJS worker has a separate environment.
        if BUILTIN_PLUGINS.contains(&name) || extension_id(name) {
            cmd.env("RA_CAPTURE_PAUSES", self.recording_pause.plugin_environment()?);
        }
        Some(())
    }

    fn set_extension_environment(cmd: &mut Command, paths: &AppPaths) {
        // Per-extension history comes from this installation, never from inherited settings.
        cmd.env_remove("RA_SESSION_PAUSES").env_remove("RA_EXTENSION_PAUSES");
        cmd.env_remove("RA_WINDOWS_PLUGIN_BROKER");
        if let Ok(exe) = std::env::current_exe() {
            cmd.env("RA_WINDOWS_PLUGIN_BROKER", exe);
        }
        cmd.current_dir(&paths.runtime_dir);
    }


}

fn plugin_source_allowed(plugin: &str, source: &str) -> bool {
    if source.starts_with("manual.") {
        return false;
    }
    match plugin {
        "browser" => source == "windows.browser" || source == "mac.browser",
        "agent-sessions" => source.ends_with(".session"),
        id if extension_id(id) => source == format!("plugin.{}", id.replace('-', "_")),
        _ => false,
    }
}

fn observe_plugin(trace: &Trace, result: &PluginExecOutcome, started: std::time::Instant) {
    let mut attrs = Attrs {
        duration_ms: Some(operation_trace::elapsed(started)),
        ..Attrs::default()
    };
    let outcome = match result {
        PluginExecOutcome::Cancelled => {
            attrs.status = Some(Status::Interrupted);
            Outcome::Cancelled
        }
        PluginExecOutcome::Finished(summary, error) => {
            if let Some(summary) = summary {
                attrs.accepted = Some(summary.accepted);
                attrs.duplicates = Some(summary.duplicates);
                attrs.rejected = Some(summary.rejected);
            }
            if error.is_some() {
                attrs.error_code =
                    summary
                        .as_ref()
                        .and_then(|summary| match summary.failure.as_deref() {
                            Some("permission" | "sandbox") => Some(ErrorCode::Permission),
                            Some("storage") => Some(ErrorCode::Storage),
                            Some("protocol") => Some(ErrorCode::InvalidInput),
                            _ => None,
                        });
                Outcome::Failed
            } else if summary.is_some() {
                Outcome::Succeeded
            } else {
                Outcome::Unknown
            }
        }
    };
    trace.finish(outcome, attrs);
}

async fn proxy_plugin_ingest(
    plugin: &str,
    device: &str,
    destination: &Destination,
    records_val: Option<&serde_json::Value>,
    trace: Option<&Trace>,
) -> Result<serde_json::Value, (u16, &'static str)> {
    let Some(records_arr) = records_val.and_then(|v| v.as_array()) else {
        return Err((400, "invalid_records"));
    };
    let mut sanitized = Vec::with_capacity(records_arr.len());
    for item in records_arr {
        let Some(mut obj) = item.as_object().cloned() else {
            if matches!(destination, Destination::Local { .. }) {
                sanitized.push(item.clone());
                continue;
            }
            return Err((400, "invalid_records"));
        };
        let source = obj
            .get("source")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if matches!(destination, Destination::Remote(_)) && !plugin_source_allowed(plugin, source) {
            return Err((403, "source_not_allowed"));
        }
        obj.insert(
            "device".to_string(),
            serde_json::Value::String(device.to_string()),
        );
        sanitized.push(serde_json::Value::Object(obj));
    }
    // Split sub-batches to respect relay 640 KiB cap if currently on relay.
    let max_bytes = match destination {
        Destination::Remote(session) => session.max_batch_bytes().await,
        Destination::Local { .. } => crate::uploader::BATCH_BYTE_LIMIT,
    }
    .saturating_sub(32 * 1024);
    let mut accepted = 0usize;
    let mut duplicates = 0usize;
    let mut rejected: Vec<serde_json::Value> = Vec::new();
    let mut idx = 0usize;
    while idx < sanitized.len() {
        let start = idx;
        let mut chunk = Vec::new();
        let mut bytes = 64usize;
        while idx < sanitized.len() && chunk.len() < 200 {
            let len = serde_json::to_vec(&sanitized[idx]).map(|v| v.len()).unwrap_or(0);
            if !chunk.is_empty() && bytes + len > max_bytes {
                break;
            }
            bytes += len + 2;
            chunk.push(sanitized[idx].clone());
            idx += 1;
        }
        let chunk_len = chunk.len();
        let mut body = serde_json::json!({ "records": chunk });
        Context::attach(
            trace.and_then(|trace| trace.sending(Some(chunk_len))),
            &mut body,
        );
        let (status, reply) = destination
            .send("ingest", "/v1/ingest", body, Duration::from_secs(30))
            .await
            .map_err(|error| {
                if let Some(trace) = trace {
                    trace.error(error.attrs());
                }
                (error.status.unwrap_or(503), "network")
            })?;
        if status != 200 {
            if let Some(trace) = trace {
                trace.error(RequestError::http(status).attrs());
            }
            return Err((status, "storage"));
        }
        let raw_bytes = serde_json::to_vec(&reply).map_err(|_| (502, "protocol"))?;
        let receipt = crate::uploader::DeliveryReceipt::parse(&raw_bytes, chunk_len)
            .ok_or_else(|| {
                if let Some(trace) = trace {
                    trace.error(Attrs {
                        error_code: Some(ErrorCode::Unknown),
                        ..Attrs::default()
                    });
                }
                (502, "protocol")
            })?;
        if let Some(trace) = trace {
            trace.state(Attrs {
                status: Some(Status::Acknowledged),
                accepted: Some(receipt.accepted as u64),
                duplicates: Some(receipt.duplicates as u64),
                rejected: Some(receipt.rejected.len() as u64),
                ..Attrs::default()
            });
        }
        accepted += receipt.accepted;
        duplicates += receipt.duplicates;
        for rej in receipt.rejected {
            rejected.push(serde_json::json!({
                "index": start + rej.index,
                "errors": rej.errors,
            }));
        }
    }
    Ok(serde_json::json!({
        "accepted": accepted,
        "duplicates": duplicates,
        "rejected": rejected,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;
    use tempfile::tempdir;

    #[test]
    fn parses_last_line_plugin_summary() {
        let stdout = "info line\n{\"accepted\":4,\"duplicates\":2,\"rejected\":0,\"exitCode\":0,\"filtered\":1,\"stateWritten\":true,\"protocolErrors\":0,\"released\":0,\"releaseErrors\":0}\n";
        let summary = parse_plugin_summary(stdout).unwrap();
        assert_eq!(summary.accepted, 4);
        assert_eq!(summary.duplicates, 2);
        assert_eq!(summary.filtered, 1);
        assert!(summary.state_written);
        assert!(summary.failure.is_none());
    }

    #[test]
    fn parses_failure_summary() {
        let stdout = "{\"failure\":\"network\",\"accepted\":0,\"duplicates\":0,\"rejected\":0,\"exitCode\":1,\"filtered\":0,\"stateWritten\":false,\"protocolErrors\":0,\"released\":0,\"releaseErrors\":0}\n";
        let summary = parse_plugin_summary(stdout).unwrap();
        assert_eq!(summary.failure.as_deref(), Some("network"));
        let msg = plugin_failure_message(summary.failure.as_deref(), Lang::En);
        assert_eq!(msg, "Connection failed");
        assert_eq!(plugin_failure_message(Some("storage"), Lang::Zh), "记录保存失败");
    }

    fn mk_test_runner(
        dir: &std::path::Path,
        paused: bool,
        settings: CollectorSettings,
        ready_port: Option<u16>,
    ) -> (
        Arc<PluginRunner>,
        Arc<AtomicBool>,
        watch::Sender<Option<u16>>,
        watch::Sender<bool>,
    ) {
        std::fs::write(
            dir.join("windows-device.json"),
            r#"{"device":"win-fixture2"}"#,
        )
        .unwrap();
        std::fs::write(dir.join("token"), "synthetic-fixture-token").unwrap();
        let paths = AppPaths {
            data_dir: dir.to_path_buf(),
            runtime_dir: dir.join("runtime"),
            bun_exe: dir.join("runtime/bun.exe"),
        };
        let paused_flag = Arc::new(AtomicBool::new(paused));
        let settings_lock = Arc::new(RwLock::new(settings));
        let (port_tx, port_rx) = watch::channel(ready_port);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let runner = Arc::new(PluginRunner::new(
            paths,
            Lang::En,
            Arc::clone(&paused_flag),
            settings_lock,
            port_rx,
            shutdown_rx,
        ));
        (runner, paused_flag, port_tx, shutdown_tx)
    }

    #[test]
    fn trusted_runners_receive_the_shared_capture_pause_intervals() {
        use crate::recording_pause::PauseAction;
        use chrono::{TimeZone, Utc};

        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../schema/fixtures/capture-pauses.json"
        )).unwrap();
        let expected: Vec<i64> = serde_json::from_value(fixture["intervals"].clone()).unwrap();
        let at = |ms| Utc.timestamp_millis_opt(ms).unwrap();
        let dir = tempdir().unwrap();
        let (mut runner, paused, _port, _shutdown) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), None);
        let recording_pause = RecordingPause::load(dir.path(), at(expected[0]));
        for (action, ms) in [
            (PauseAction::Hour, expected[0]),
            (PauseAction::CommandHour, expected[0] + 60_000),
            (PauseAction::Resume, expected[1]),
            (PauseAction::Hour, expected[2]),
            (PauseAction::Resume, expected[3]),
        ] {
            recording_pause.apply_to_collector(action, at(ms), &paused, &runner.journal, |_| {});
        }
        Arc::get_mut(&mut runner).unwrap().recording_pause =
            Arc::new(RecordingPause::load(dir.path(), at(expected[3])));
        for name in BUILTIN_PLUGINS.iter().copied().chain(["ext-example"]) {
            let mut cmd = Command::new("fixture");
            cmd.env("RA_CAPTURE_PAUSES", "[1,2]");
            cmd.env("RA_SESSION_PAUSES", r#"{"codex.session":[150]}"#);
            if extension_id(name) {
                cmd.env("RA_EXTENSION_PAUSES", "[3,4]");
                PluginRunner::set_extension_environment(&mut cmd, &runner.paths);
            }
            assert_eq!(runner.set_capture_pauses(&mut cmd, name), Some(()));
            let env: HashMap<_, _> = cmd.as_std().get_envs()
                .map(|(key, value)| (key.to_str().unwrap(), value.and_then(|v| v.to_str())))
                .collect();
            let json = env["RA_CAPTURE_PAUSES"].unwrap();
            let intervals: Vec<i64> = serde_json::from_str(json).unwrap();
            assert_eq!(intervals, expected);
            if extension_id(name) {
                assert_eq!(env["RA_SESSION_PAUSES"], None);
                assert_eq!(env["RA_EXTENSION_PAUSES"], None);
            } else {
                assert_eq!(env["RA_SESSION_PAUSES"], Some(r#"{"codex.session":[150]}"#));
            }
            for sample in fixture["cases"].as_array().unwrap() {
                let at = sample["at"].as_i64().unwrap();
                let paused = intervals.chunks_exact(2).any(|pair| pair[0] <= at && at < pair[1]);
                assert_eq!(paused, sample["paused"].as_bool().unwrap());
            }
        }
        let mut unknown = Command::new("fixture");
        unknown.env("RA_CAPTURE_PAUSES", "[1,2]");
        assert_eq!(runner.set_capture_pauses(&mut unknown, "unknown"), Some(()));
        assert!(unknown.as_std().get_envs().any(|(key, value)| key == "RA_CAPTURE_PAUSES" && value.is_none()));

        std::fs::write(dir.path().join("recording-pause-history.json"), b"invalid JSON").unwrap();
        Arc::get_mut(&mut runner).unwrap().recording_pause =
            Arc::new(RecordingPause::load(dir.path(), at(expected[3])));
        assert_eq!(runner.set_capture_pauses(&mut Command::new("fixture"), "ext-example"), None);
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn explicit_import_passes_the_active_pause_to_both_builtin_processes() {
        use crate::recording_pause::PauseAction;
        use chrono::Utc;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let (mut runner, paused, _port, _shutdown) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), Some(47921));
        let now = Utc::now();
        let history = Arc::new(RecordingPause::load(dir.path(), now));
        history.apply_to_collector(PauseAction::Hour, now, &paused, &runner.journal, |_| {});
        Arc::get_mut(&mut runner).unwrap().recording_pause = Arc::clone(&history);
        for path in [runner.paths.hub_cli(), runner.paths.plugin_entry("browser"), runner.paths.plugin_entry("agent-sessions")] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        std::fs::write(&runner.paths.bun_exe, r#"#!/bin/sh
printf '%s\n' "$RA_CAPTURE_PAUSES" > "$RA_DATA_DIR/$3.capture-pauses"
printf '%s\n' '{"exitCode":0}'
"#).unwrap();
        std::fs::set_permissions(&runner.paths.bun_exe, std::fs::Permissions::from_mode(0o700)).unwrap();

        let result = runner.import_enabled("2026-01-01T00:00:00Z", Arc::new(|| {})).await.unwrap();
        assert!(result.failed.is_empty());
        for name in BUILTIN_PLUGINS {
            let marker = dir.path().join(format!("{name}.capture-pauses"));
            let env = std::fs::read_to_string(&marker).unwrap();
            assert_eq!(env.trim(), history.plugin_environment().unwrap());
            std::fs::remove_file(marker).unwrap();
        }

        std::fs::write(dir.path().join("recording-pause-history.json"), b"invalid JSON").unwrap();
        Arc::get_mut(&mut runner).unwrap().recording_pause = Arc::new(RecordingPause::load(dir.path(), now));
        let blocked = runner.import_enabled("2026-01-01T00:00:00Z", Arc::new(|| {})).await.unwrap();
        assert_eq!(blocked.failed.len(), BUILTIN_PLUGINS.len());
        for name in BUILTIN_PLUGINS {
            assert!(blocked.failed.iter().any(|failed| failed == name));
            assert!(!dir.path().join(format!("{name}.capture-pauses")).exists());
        }
    }

    fn slow_cursor_writer_cmd(cursor_file: &std::path::Path) -> Command {
        #[cfg(windows)]
        {
            let mut cmd = Command::new("cmd.exe");
            let script = format!(
                "ping -n 10 127.0.0.1 >nul & echo committed > \"{}\"",
                cursor_file.display()
            );
            cmd.args(["/C", &script])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_no_window(&mut cmd);
            cmd
        }
        #[cfg(not(windows))]
        {
            let mut cmd = Command::new("sh");
            // A shell killed on macOS leaves its sleep child briefly running. Keep
            // that child off the shell's pipes so the fixture measures shell exit.
            let script = format!(
                "sleep 10 >/dev/null 2>&1; echo committed > '{}'",
                cursor_file.display()
            );
            cmd.args(["-c", &script])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            cmd
        }
    }

    #[tokio::test]
    async fn paused_disabled_or_unready_hub_prevents_plugin_start() {
        let dir = tempdir().unwrap();
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});

        // 1. Paused: even with ready Hub and enabled settings, sync_enabled must not run anything.
        let (runner, _, _ptx, _stx) =
            mk_test_runner(dir.path(), true, CollectorSettings::default(), Some(47921));
        runner.sync_enabled(Arc::clone(&on_change)).await;
        assert!(runner.status("agent-sessions").await.last_run_at.is_none());
        assert!(runner.status("browser").await.last_run_at.is_none());

        // 2. Hub not ready: must not spawn plugins against unverified port.
        let (runner2, _, _ptx2, _stx2) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), None);
        runner2.sync_enabled(Arc::clone(&on_change)).await;
        assert!(runner2.status("agent-sessions").await.last_run_at.is_none());
        assert!(runner2.status("browser").await.last_run_at.is_none());

        // 3. Disabled source: run_one must skip it.
        let disabled = CollectorSettings {
            session_pauses: Default::default(),
            agent_sessions: false,
            browser: false,
            screen: true,
            ocr: true,
            audio: true,
            wechat: false,
            wechat_added: false,
            autostart_initialized: false,
        };
        let (runner3, _, _ptx3, _stx3) =
            mk_test_runner(dir.path(), false, disabled, Some(47921));
        runner3.run_one("agent-sessions", &on_change).await;
        runner3.run_one("browser", &on_change).await;
        assert!(runner3.status("agent-sessions").await.last_run_at.is_none());
        assert!(runner3.status("browser").await.last_run_at.is_none());
    }

    #[tokio::test]
    async fn source_read_reports_a_backend_lost_while_waiting_its_turn() {
        let dir = tempdir().unwrap();
        let (runner, _, port, _shutdown) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), Some(49363));
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let guard = runner.locks["browser"].lock().await;
        let mut read = Box::pin(runner.run_to_completion("browser", None, &on_change));
        assert!(tokio::time::timeout(Duration::from_millis(5), &mut read).await.is_err());
        port.send_replace(None);
        drop(guard);
        assert_eq!(read.await, Err("background_unavailable".into()));
        assert!(runner.status("browser").await.last_run_at.is_none());
    }

    #[tokio::test]
    async fn explicit_history_import_can_run_when_paused_but_needs_a_backend() {
        let dir = tempdir().unwrap();
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let (paused, _, _p1, _s1) =
            mk_test_runner(dir.path(), true, CollectorSettings::default(), Some(47921));
        paused.import_enabled("2026-01-01T00:00:00Z", Arc::clone(&on_change)).await.unwrap();
        let (unready, _, _p2, _s2) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), None);
        assert_eq!(
            unready.import_enabled("2026-01-01T00:00:00Z", Arc::clone(&on_change)).await,
            Err("background_unavailable".to_string())
        );
        assert!(paused.status("browser").await.last_run_at.is_some());
        assert!(unready.status("browser").await.last_run_at.is_none());
    }

    #[tokio::test]
    async fn import_enabled_reports_a_source_that_could_not_run_instead_of_finishing() {
        // The runtime is missing, so the plugin cannot start: that is a failure, not "done".
        let dir = tempdir().unwrap();
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let (runner, _, _p, _s) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), Some(47921));
        let receipt = runner.import_enabled("2026-01-01T00:00:00Z", Arc::clone(&on_change)).await.unwrap();
        assert_eq!(receipt.accepted, 0);
        assert!(receipt.failed.iter().any(|name| name == "browser"));
        assert!(chrono::DateTime::parse_from_rfc3339(&receipt.finished_at).is_ok());
        assert!(runner.status("browser").await.error.is_some());

        // Nothing enabled: nothing was read, which is not a successful import either.
        let none = CollectorSettings {
            agent_sessions: false,
            browser: false,
            audio: false,
            autostart_initialized: true,
            ..CollectorSettings::default()
        };
        let (idle, _, _p2, _s2) = mk_test_runner(dir.path(), false, none, Some(47921));
        assert_eq!(
            idle.import_enabled("2026-01-01T00:00:00Z", Arc::clone(&on_change)).await,
            Err("source_inactive".to_string())
        );
        // A sync that has nothing to read is fine.
        let nothing = idle.read_enabled(None, false, on_change).await.unwrap();
        assert_eq!((nothing.accepted, nothing.failed.len()), (0, 0));
    }

    #[tokio::test]
    async fn import_waits_for_a_run_in_progress_instead_of_skipping_it() {
        let dir = tempdir().unwrap();
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let only_browser = CollectorSettings {
            agent_sessions: false,
            screen: false,
            audio: false,
            autostart_initialized: true,
            ..CollectorSettings::default()
        };
        let (runner, _, _p, _s) = mk_test_runner(dir.path(), false, only_browser, Some(47921));
        let running = runner.locks["browser"].clone().lock_owned().await;
        let import = tokio::spawn({
            let runner = Arc::clone(&runner);
            async move { runner.import_enabled("2026-01-01T00:00:00Z", on_change).await }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!import.is_finished(), "the import must wait for the run that is in progress");
        assert!(runner.status("browser").await.last_run_at.is_none());
        drop(running);
        // After the wait it really runs (and fails here, because there is no runtime).
        assert_eq!(import.await.unwrap().unwrap().failed, ["browser"]);
        assert!(runner.status("browser").await.last_run_at.is_some());

        // A scheduled run still skips when one is in progress.
        let busy = runner.locks["browser"].clone().lock_owned().await;
        let skipped = runner.run_checked("browser", None, false, &(Arc::new(|| {}) as Arc<dyn Fn() + Send + Sync>)).await;
        assert_eq!(skipped, RunResult::Skipped);
        drop(busy);
    }

    /// 维护里的导入要把 --since 跟在插件命令后面传给插件（与 Mac 的 PluginImport 一致）。
    #[cfg(windows)]
    #[tokio::test]
    async fn import_enabled_passes_since_after_the_plugin_command() {
        let dir = tempdir().unwrap();
        let runtime = dir.path().join("runtime");
        std::fs::create_dir_all(runtime.join("hub/src")).unwrap();
        std::fs::create_dir_all(runtime.join("plugins/browser")).unwrap();
        std::fs::write(runtime.join("hub/src/cli.ts"), "").unwrap();
        std::fs::write(runtime.join("plugins/browser/main.ts"), "").unwrap();
        let args_file = dir.path().join("args.txt");
        let fake_bun = runtime.join("fakebun.cmd");
        std::fs::write(&fake_bun, format!("@echo %* > \"{}\"\r\n", args_file.display())).unwrap();
        let only_browser = CollectorSettings {
            session_pauses: Default::default(),
            agent_sessions: false,
            browser: true,
            screen: false,
            ocr: true,
            audio: false,
            wechat: false,
            wechat_added: false,
            autostart_initialized: true,
        };
        let (mut runner, _, _p, _s) = mk_test_runner(dir.path(), false, only_browser, Some(47921));
        Arc::get_mut(&mut runner).unwrap().paths.bun_exe = fake_bun;
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        runner.import_enabled("2026-01-01T00:00:00Z", on_change).await.unwrap();
        let args = std::fs::read_to_string(&args_file).unwrap();
        let plugin = args.find("main.ts").expect("plugin entry passed");
        let since = args.find("--since 2026-01-01T00:00:00Z").expect("--since passed");
        assert!(since > plugin, "--since must follow the plugin command: {args}");
        assert!(runner.status("browser").await.last_run_at.is_some());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn installed_extensions_use_the_sandbox_runner_only_when_enabled() {
        let dir = tempdir().unwrap();
        let addon = dir.path().join("extensions/ext-paper-kite");
        let runtime = dir.path().join("runtime");
        std::fs::create_dir_all(&addon).unwrap();
        std::fs::create_dir_all(runtime.join("hub/src")).unwrap();
        std::fs::write(runtime.join("hub/src/cli.ts"), "").unwrap();
        let args_file = dir.path().join("extension-args.txt");
        let fake_bun = runtime.join("fakebun.cmd");
        std::fs::write(&fake_bun, format!("@echo %* > \"{}\"\r\n", args_file.display())).unwrap();
        let only_extension = CollectorSettings {
            agent_sessions: false,
            browser: false,
            ..CollectorSettings::default()
        };
        let (mut runner, _, _p, _s) = mk_test_runner(dir.path(), false, only_extension, Some(49363));
        Arc::get_mut(&mut runner).unwrap().paths.bun_exe = fake_bun;
        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let write_installed = |enabled: Option<bool>| {
            let mut plugin = serde_json::json!({"manifest":{"id":"ext-paper-kite","name":"Paper Kite"}});
            if let Some(enabled) = enabled { plugin["enabled"] = enabled.into(); }
            std::fs::write(addon.join("installed.json"), plugin.to_string()).unwrap();
        };

        write_installed(None);
        runner.sync_enabled(Arc::clone(&notify)).await;
        assert!(!args_file.exists());
        write_installed(Some(true));
        runner.import_enabled("2026-01-01T00:00:00Z", Arc::clone(&notify)).await.unwrap();
        let args = std::fs::read_to_string(&args_file).unwrap();
        assert!(
            args.contains("plugin-run ext-paper-kite --transport stdio --device win-fixture2"),
            "{args}"
        );
        assert!(args.contains("--since 2026-01-01T00:00:00Z"), "{args}");
        std::fs::remove_file(args_file).unwrap();
        write_installed(Some(false));
        assert_eq!(runner.run_checked("ext-paper-kite", None, false, &notify).await, RunResult::Skipped);
    }

    #[tokio::test]
    async fn manual_extension_run_distinguishes_inactive_backend_unavailable_and_busy() {
        let dir = tempdir().unwrap();
        let id = "ext-paper-kite";
        let installed_file = dir.path().join("extensions").join(id).join("installed.json");
        std::fs::create_dir_all(installed_file.parent().unwrap()).unwrap();
        let set_enabled = |enabled| {
            std::fs::write(
                &installed_file,
                serde_json::json!({"manifest": {"id": id, "name": "Paper Kite"}, "enabled": enabled})
                    .to_string(),
            )
            .unwrap();
        };
        let (runner, paused, port, _shutdown) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), None);
        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(|| panic!("unexpected run"));

        set_enabled(false);
        assert_eq!(
            runner.run_with_skip_reason(id, None, false, &notify).await,
            Err(RunSkipReason::Inactive)
        );
        set_enabled(true);
        paused.store(true, Ordering::SeqCst);
        assert_eq!(
            runner.run_with_skip_reason(id, None, false, &notify).await,
            Err(RunSkipReason::Inactive)
        );
        paused.store(false, Ordering::SeqCst);
        assert_eq!(
            runner.run_with_skip_reason(id, None, false, &notify).await,
            Err(RunSkipReason::BackendUnavailable)
        );
        port.send_replace(Some(49363));
        let _running = runner.extension_run_lock(id).lock_owned().await;
        assert_eq!(
            runner.run_with_skip_reason(id, None, false, &notify).await,
            Err(RunSkipReason::Busy)
        );
        assert!(runner.status(id).await.last_run_at.is_none());
    }

    #[test]
    fn extension_proxy_accepts_only_the_assigned_source() {
        assert!(plugin_source_allowed("ext-paper-kite", "plugin.ext_paper_kite"));
        assert!(!plugin_source_allowed("ext-paper-kite", "windows.screen"));
        assert!(!plugin_source_allowed("ext-paper-kite", "plugin.ext_other"));
    }

    #[tokio::test]
    async fn manual_sync_respects_pause_disable_and_hub_readiness() {
        let dir = tempdir().unwrap();
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let queued = |runner: &PluginRunner| runner.manual_tasks.lock().unwrap().len();

        // Paused: the tray / button entry must not even queue a task.
        let (paused, _, _p1, _s1) =
            mk_test_runner(dir.path(), true, CollectorSettings::default(), Some(47921));
        paused.trigger_manual_sync(Arc::clone(&on_change));
        assert_eq!(queued(&paused), 0);

        // Backend not identified yet: nothing may be started against an unverified port.
        let (unready, _, _p2, _s2) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), None);
        unready.trigger_manual_sync(Arc::clone(&on_change));
        assert_eq!(queued(&unready), 0);

        // Both sources disabled: a manual sync may queue its task but must run no plugin.
        let off = CollectorSettings {
            agent_sessions: false,
            browser: false,
            ..CollectorSettings::default()
        };
        let (disabled, _, _p3, _s3) = mk_test_runner(dir.path(), false, off, Some(47921));
        disabled.trigger_manual_sync(Arc::clone(&on_change));
        disabled.stop_all_and_wait().await;
        assert!(disabled.status("agent-sessions").await.last_run_at.is_none());
        assert!(disabled.status("browser").await.last_run_at.is_none());
        assert!(!disabled.status("browser").await.running);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn history_import_counts_successful_ingest_and_reports_other_failed_sources() {
        use crate::operation_trace::test_support::{assert_local, events, serve};
        use serde_json::json;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let (port, server) = serve(1, |headers, body| {
            assert_local(headers, "POST /v1/ingest ");
            assert_eq!(body["device"], "win-fixture2");
            assert_eq!(body["records"][0]["device"], "win-fixture2");
            assert_eq!(body["operation_context"]["operation"], "plugin.run");
            assert_eq!(body["operation_context"]["seq"], 4);
            (200, json!({"accepted":1,"duplicates":0,"rejected":[]}))
        })
        .await;
        let (runner, _, _ptx, _stx) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), Some(port));
        let entry = runner.paths.plugin_entry("browser");
        let cli = runner.paths.hub_cli();
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(entry, "").unwrap();
        std::fs::write(cli, "").unwrap();
        std::fs::write(&runner.paths.bun_exe, r#"#!/bin/sh
printf '%s\n' '{"type":"ingest","id":1,"records":[{"source":"windows.browser","title":"synthetic title"}]}'
IFS= read -r reply || exit 1
case "$reply" in
  *'"ok":true'*) printf '%s\n' '{"accepted":1,"exitCode":0,"warnings":["synthetic warning"]}' ;;
  *) exit 1 ;;
esac
"#).unwrap();
        std::fs::set_permissions(
            &runner.paths.bun_exe,
            std::fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let receipt = runner.import_enabled("2026-01-01T00:00:00Z", notify).await.unwrap();
        assert_eq!(receipt.accepted, 1);
        assert_eq!(receipt.failed, ["agent-sessions"]);
        server.await.unwrap();
        let events = events(&runner.journal, dir.path());
        let rows = events.as_array().unwrap();
        let result = rows.iter().find(|event| event["attrs"]["accepted"] == 1).unwrap();
        let trace: Vec<_> = rows.iter().filter(|event| event["trace_key"] == result["trace_key"]).collect();
        assert_eq!(trace[2]["attrs"]["status"], "processing");
        assert_eq!(trace[4]["attrs"]["status"], "acknowledged");
        assert_eq!(trace[5]["outcome"], "succeeded");
        assert_eq!(trace[5]["attrs"]["accepted"], 1);
        assert!(!events.to_string().contains("synthetic"));
        assert!(!events.to_string().contains("browser"));
    }

    #[tokio::test]
    async fn pause_or_disable_terminates_running_plugin_without_committing_cursor() {
        let dir = tempdir().unwrap();
        let cursor_file = dir.path().join("state.json");
        let (runner, _, _ptx, _stx) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), Some(47921));
        let mut cancel_rx = runner.cancel_txs["agent-sessions"].subscribe();
        let mut shutdown_rx = runner.shutdown.clone();

        let cmd = slow_cursor_writer_cmd(&cursor_file);
        let runner_cancel = Arc::clone(&runner);
        let killer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            runner_cancel.cancel_plugin("agent-sessions");
        });

        let start = Instant::now();
        let outcome = runner
            .run_plugin_process(
                cmd,
                "agent-sessions",
                Destination::local(dir.path(), 47921).unwrap(),
                Duration::from_secs(30),
                false,
                &mut cancel_rx,
                &mut shutdown_rx,
                None,
            )
            .await;
        killer.await.unwrap();

        assert_eq!(outcome, PluginExecOutcome::Cancelled);
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "plugin was not terminated promptly: {:?}",
            start.elapsed()
        );
        assert!(
            !cursor_file.exists(),
            "terminated plugin must not commit its cursor"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn one_tool_import_only_updates_the_selected_scan_and_returns_its_receipt() {
        use crate::session_tools::SessionScan;
        let dir = tempdir().unwrap();
        let sample: serde_json::Value =
            serde_json::from_str(include_str!("../../../schema/fixtures/session-source.json")).unwrap();
        let source = sample["source"].as_str().unwrap();
        let settings = CollectorSettings {
            session_pauses: serde_json::from_value(sample["pauses"].clone()).unwrap(),
            ..Default::default()
        };
        let expected = import_pauses(&settings, source).unwrap();
        let (mut runner, paused, _port, _shutdown) = mk_test_runner(dir.path(), false, settings, Some(47921));
        for file in [runner.paths.hub_cli(), runner.paths.plugin_entry("agent-sessions")] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "").unwrap();
        }
        let script = dir.path().join("runtime/session-fixture.cmd");
        std::fs::write(&script, concat!(
            "@echo off\r\n",
            "echo %RA_SESSION_PAUSES%> \"%RA_DATA_DIR%\\scoped.json\"\r\n",
            "echo %* > \"%RA_DATA_DIR%\\args.txt\"\r\n",
            "echo {\"sessionTools\":{\"workbuddy.session\":\"found\"},\"accepted\":2,\"duplicates\":1}\r\n",
        )).unwrap();
        Arc::get_mut(&mut runner).unwrap().paths.bun_exe = script;
        runner.session_scans.write().await.record(
            &SessionScans::from([("codex.session".into(), SessionScan::Waiting)]), Some("codex.session"),
        );
        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let scoped = dir.path().join("scoped.json");
        paused.store(true, Ordering::SeqCst);
        assert!(runner.import_recent_session(source, &notify).await.is_err());
        paused.store(false, Ordering::SeqCst);
        assert!(runner.import_recent_session("qwenwork.session", &notify).await.is_err());
        assert!(!scoped.exists());

        let receipt = runner.import_recent_session(source, &notify).await.unwrap();
        assert_eq!((receipt.accepted, receipt.duplicates, receipt.scan), (2, 1, Some(SessionScan::Found)));
        assert!(!receipt.failed && !receipt.skipped_lines);
        let observed: crate::config::SessionPauses =
            serde_json::from_slice(&std::fs::read(scoped).unwrap()).unwrap();
        assert_eq!(observed, expected);
        let args = std::fs::read_to_string(dir.path().join("args.txt")).unwrap();
        let since = args.split("--since ").nth(1).unwrap().trim().trim_matches('"');
        let start = chrono::DateTime::parse_from_rfc3339(since).unwrap().timestamp();
        assert!((chrono::Utc::now().timestamp() - start - 7 * 86_400).abs() < 30);
        let scans = runner.session_scans().await;
        assert_eq!(scans.get(source), Some(SessionScan::Found));
        assert_eq!(scans.get("codex.session"), Some(SessionScan::Waiting));
        let full = runner.status("agent-sessions").await;
        assert!(!full.running && full.last_run_at.is_none() && full.summary.is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn changing_session_tool_cancels_import_and_refreshes_other_tools() {
        let dir = tempdir().unwrap();
        let (mut runner, _, _port, _shutdown) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), Some(47921));
        let runtime = dir.path().join("runtime");
        std::fs::create_dir_all(runtime.join("hub/src")).unwrap();
        std::fs::create_dir_all(runtime.join("plugins/agent-sessions")).unwrap();
        std::fs::write(runtime.join("hub/src/cli.ts"), "").unwrap();
        std::fs::write(runtime.join("plugins/agent-sessions/main.ts"), "").unwrap();
        let started = dir.path().join("started.txt");
        let refreshed = dir.path().join("refreshed.txt");
        let fake_bun = runtime.join("fakebun.cmd");
        std::fs::write(&fake_bun, format!(concat!(
            "@echo off\r\n",
            "if exist \"{started}\" goto refresh\r\n",
            "echo %RA_SESSION_PAUSES%> \"{started}\"\r\n",
            "ping -n 20 127.0.0.1 >nul\r\n",
            "exit /b 1\r\n",
            ":refresh\r\n",
            "echo %RA_SESSION_PAUSES%> \"{refreshed}\"\r\n",
            "echo {{\"sessionTools\":{{\"claude_code.session\":\"waiting\"}}}}\r\n",
        ), started = started.display(), refreshed = refreshed.display())).unwrap();
        Arc::get_mut(&mut runner).unwrap().paths.bun_exe = fake_bun;
        runner.session_scans.write().await.record(&SessionScans::from([
            ("codex.session".into(), crate::session_tools::SessionScan::Found),
            ("claude_code.session".into(), crate::session_tools::SessionScan::Found),
        ]), None);
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
        let first = tokio::spawn({
            let runner = Arc::clone(&runner);
            let on_change = Arc::clone(&on_change);
            async move { runner.run_checked("agent-sessions", Some("2026-01-01T00:00:00Z"), true, &on_change).await }
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while !started.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.unwrap();
        assert_eq!(std::fs::read_to_string(started).unwrap().trim(), "{}");
        runner.settings.write().await.set_session_enabled("codex.session", false, 150);
        runner.session_setting_changed("codex.session", false, on_change).await;
        assert_eq!(tokio::time::timeout(Duration::from_secs(5), first).await.unwrap().unwrap(), RunResult::Cancelled);
        tokio::time::timeout(Duration::from_secs(5), async {
            while runner.session_scans().await.get("claude_code.session") != Some(crate::session_tools::SessionScan::Waiting) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.unwrap();
        assert!(runner.session_scans().await.get("codex.session").is_none());
        assert_eq!(std::fs::read_to_string(refreshed).unwrap().trim(), r#"{"codex.session":[150]}"#);
    }

    #[tokio::test]
    async fn shutdown_terminates_running_plugin_promptly() {
        let dir = tempdir().unwrap();
        let cursor_file = dir.path().join("state-shutdown.json");
        let (runner, _, _ptx, shutdown_tx) =
            mk_test_runner(dir.path(), false, CollectorSettings::default(), Some(47921));
        let mut cancel_rx = runner.cancel_txs["browser"].subscribe();
        let mut shutdown_rx = runner.shutdown.clone();

        let cmd = slow_cursor_writer_cmd(&cursor_file);
        let stopper = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let _ = shutdown_tx.send(true);
        });

        let start = Instant::now();
        let outcome = runner
            .run_plugin_process(
                cmd,
                "browser",
                Destination::local(dir.path(), 47921).unwrap(),
                Duration::from_secs(30),
                false,
                &mut cancel_rx,
                &mut shutdown_rx,
                None,
            )
            .await;
        stopper.await.unwrap();

        assert_eq!(outcome, PluginExecOutcome::Cancelled);
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "plugin did not exit on shutdown: {:?}",
            start.elapsed()
        );
        assert!(!cursor_file.exists());
    }
}
