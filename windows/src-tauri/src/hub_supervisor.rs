use crate::config::{
    current_configured_port, load_setup_state, read_token, save_setup_state, AppPaths,
    ConfiguredPort, SetupState, APP_VERSION,
};
use crate::locale::Lang;
use serde::Serialize;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{watch, RwLock};

pub const INITIAL_BACKOFF_SECS: u64 = 1;
pub const MAX_BACKOFF_SECS: u64 = 60;
pub const SHUTDOWN_GRACE_SECS: u64 = 5;
const SETUP_TIMEOUT_SECS: u64 = 60;
const HEALTHY_RESET_SECS: u64 = 30;
pub const DEFAULT_UNHEALTHY_TIMEOUT_SECS: u64 = 30;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn configure_no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

pub fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let taskkill = std::env::var_os("SystemRoot")
            .map(|r| {
                std::path::PathBuf::from(r)
                    .join("System32")
                    .join("taskkill.exe")
            })
            .filter(|p| p.exists())
            .unwrap_or_else(|| std::path::PathBuf::from("taskkill.exe"));
        let _ = std::process::Command::new(taskkill)
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
}

pub async fn terminate_child_tree(child: &mut Child, pid: Option<u32>) {
    if let Some(pid) = pid {
        let _ = tokio::task::spawn_blocking(move || kill_process_tree(pid)).await;
    }
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
}

pub async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if *shutdown.borrow() {
        return;
    }
    while shutdown.changed().await.is_ok() {
        if *shutdown.borrow() {
            return;
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum HubState {
    Starting,
    Running,
    Failed { message: String },
}

pub fn next_backoff_secs(current: u64) -> u64 {
    let base = if current == 0 {
        INITIAL_BACKOFF_SECS
    } else {
        current
    };
    base.saturating_mul(2).min(MAX_BACKOFF_SECS)
}

pub fn parse_setup_error(stderr: &str) -> Option<&str> {
    let last_line = stderr
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    last_line
        .strip_prefix("setup_error:")
        .map(str::trim)
        .filter(|r| !r.is_empty())
}

pub fn setup_error_message(reason: Option<&str>, lang: Lang) -> String {
    match reason {
        Some("bundle_incomplete" | "runtime_missing" | "bun_missing") => lang
            .pick(
                "安装包不完整，缺少后台运行组件，请重新安装 Tacit。",
                "The Tacit installation is incomplete. Reinstall Tacit.",
            )
            .to_string(),
        Some("bun_too_old") => lang
            .pick(
                "内置运行组件版本过旧，请重新安装新版 Tacit。",
                "The bundled runtime version is too old. Reinstall the latest Tacit.",
            )
            .to_string(),
        Some("database") => lang
            .pick(
                "无法打开加密记录库，请检查记录库和密钥备份。",
                "Could not open the encrypted database. Check the database and your key backup.",
            )
            .to_string(),
        Some("db_key_missing") => lang
            .pick(
                "找不到数据库密钥，但已有记录库，请先恢复密钥备份。",
                "An existing database is missing its key. Restore your key backup first.",
            )
            .to_string(),
        Some("db_key_unreadable" | "master_key_unreadable") => lang
            .pick(
                "无法读取或保存本机密钥，请检查数据目录权限或系统凭据状态。",
                "Could not read or save the local key. Check data folder permissions or account credentials.",
            )
            .to_string(),
        Some("db_open_failed" | "db_migration_failed") => lang
            .pick(
                "无法打开或升级记录库，请保留现有数据目录。",
                "Could not open or upgrade the database. Keep the current data folder.",
            )
            .to_string(),
        Some("port_in_use") => lang
            .pick(
                "后台服务端口已被占用，请关闭占用该端口的程序或更换端口。",
                "The background service port is already in use. Close the app using it or change the port.",
            )
            .to_string(),
        Some("background_blocked") => lang
            .pick(
                "后台服务启动被系统阻止，请检查安全软件或系统权限。",
                "Background service startup was blocked by the system. Check security software or permissions.",
            )
            .to_string(),
        Some("service_unhealthy") => lang
            .pick(
                "后台服务启动后没有正常响应，稍后会自动重试。",
                "The background service started but did not respond. Retrying automatically.",
            )
            .to_string(),
        _ => lang
            .pick(
                "后台服务初始化失败，稍后会自动重试。",
                "Background service setup failed. Retrying automatically.",
            )
            .to_string(),
    }
}

/// The code the backend wrote to `hub-startup-error.json`, if any.
fn startup_error_code(data_dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(data_dir.join("hub-startup-error.json")).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    value.get("code")?.as_str().map(str::to_owned)
}

pub fn startup_error_message(data_dir: &Path, lang: Lang) -> String {
    startup_message_for_code(startup_error_code(data_dir).as_deref(), lang)
}

pub fn startup_message_for_code(code: Option<&str>, lang: Lang) -> String {
    match code {
        Some("db_key_missing") => lang.pick(
            "找不到数据库密钥，但已有记录库，请恢复密钥备份。",
            "An existing database is missing its key. Restore your key backup.",
        ),
        Some("db_key_unreadable" | "master_key_unreadable") => lang.pick(
            "无法读取或保存数据库密钥，请检查系统凭据状态。",
            "Could not read or save the database key.",
        ),
        Some("db_open_failed") => lang.pick(
            "无法打开记录库，请确认密钥与记录库匹配。",
            "Could not open the database. Check that the key matches.",
        ),
        Some("db_migration_failed") => lang.pick(
            "记录库升级失败，请保留现有记录库和迁移备份。",
            "The database upgrade failed. Keep the current database and backup.",
        ),
        Some("port_in_use") => lang.pick(
            "后台服务端口已被占用。",
            "The background service port is already in use.",
        ),
        _ => lang.pick(
            "后台服务没能启动，正在自动重试。",
            "The background service could not start. Retrying automatically.",
        ),
    }
    .to_string()
}

/// Shown when Tacit is only probing a backend it does not manage.
pub fn unreachable_message(lang: Lang) -> String {
    lang.pick(
        "当前未连接到后台服务。",
        "Background service is not reachable.",
    )
    .to_string()
}

pub fn needs_setup(paths: &AppPaths) -> bool {
    if !paths.device_file().exists() {
        return true;
    }
    let Some(state) = load_setup_state(&paths.data_dir) else {
        return true;
    };
    state.version != APP_VERSION
        || state.runtime != paths.runtime_dir.to_string_lossy()
        || state.bun != paths.bun_exe.to_string_lossy()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SetupOutcome {
    Completed,
    Shutdown,
    Failed(String),
}

pub async fn run_setup(
    paths: &AppPaths,
    lang: Lang,
    shutdown: &mut watch::Receiver<bool>,
) -> SetupOutcome {
    if *shutdown.borrow() {
        return SetupOutcome::Shutdown;
    }
    if !paths.bun_exe.exists() || !paths.hub_cli().exists() {
        return SetupOutcome::Failed(setup_error_message(Some("bundle_incomplete"), lang));
    }
    let mut cmd = Command::new(&paths.bun_exe);
    cmd.arg(paths.hub_cli())
        .arg("setup")
        .arg("--windows-runtime")
        .arg(&paths.runtime_dir)
        .arg("--bun")
        .arg(&paths.bun_exe)
        .arg("--version")
        .arg(APP_VERSION)
        .env("RA_DATA_DIR", &paths.data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_no_window(&mut cmd);

    match run_setup_command(cmd, Duration::from_secs(SETUP_TIMEOUT_SECS), lang, shutdown).await {
        SetupOutcome::Completed => {
            let state = SetupState {
                version: APP_VERSION.to_string(),
                runtime: paths.runtime_dir.to_string_lossy().into_owned(),
                bun: paths.bun_exe.to_string_lossy().into_owned(),
            };
            let _ = save_setup_state(&paths.data_dir, &state);
            SetupOutcome::Completed
        }
        other => other,
    }
}

pub(crate) async fn run_setup_command(
    mut cmd: Command,
    timeout: Duration,
    lang: Lang,
    shutdown: &mut watch::Receiver<bool>,
) -> SetupOutcome {
    if *shutdown.borrow() {
        return SetupOutcome::Shutdown;
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            return SetupOutcome::Failed(setup_error_message(Some("bundle_incomplete"), lang));
        }
    };
    let pid = child.id();

    let stdout_drain = child.stdout.take().map(|mut out| {
        tokio::spawn(async move {
            let mut sink = Vec::new();
            let _ = out.read_to_end(&mut sink).await;
        })
    });
    let stderr_reader = child.stderr.take().map(|mut err| {
        tokio::spawn(async move {
            let mut buf = Vec::new();
            let _ = err.read_to_end(&mut buf).await;
            String::from_utf8_lossy(&buf).into_owned()
        })
    });

    let status = tokio::select! {
        biased;
        _ = wait_for_shutdown(shutdown) => {
            terminate_child_tree(&mut child, pid).await;
            if let Some(h) = stdout_drain { let _ = h.await; }
            if let Some(h) = stderr_reader { let _ = h.await; }
            return SetupOutcome::Shutdown;
        }
        _ = tokio::time::sleep(timeout) => {
            terminate_child_tree(&mut child, pid).await;
            if let Some(h) = stdout_drain { let _ = h.await; }
            if let Some(h) = stderr_reader { let _ = h.await; }
            return SetupOutcome::Failed(setup_error_message(None, lang));
        }
        res = child.wait() => res,
    };

    if let Some(h) = stdout_drain {
        let _ = h.await;
    }
    let stderr = match stderr_reader {
        Some(h) => h.await.unwrap_or_default(),
        None => String::new(),
    };

    match status {
        Ok(st) if st.success() => SetupOutcome::Completed,
        Ok(_) => {
            let reason = parse_setup_error(&stderr);
            SetupOutcome::Failed(setup_error_message(reason, lang))
        }
        Err(_) => SetupOutcome::Failed(setup_error_message(None, lang)),
    }
}

/// Parse the actual listening port announced by `hub/src/cli.ts` (`serve`) on stdout.
pub fn parse_hub_started_port(line: &str) -> Option<u16> {
    let rest = line
        .find("Hub 已启动：http://127.0.0.1:")
        .map(|idx| &line[idx + "Hub 已启动：http://127.0.0.1:".len()..])
        .or_else(|| {
            line.find("Tacit background service started at http://127.0.0.1:")
                .map(|idx| {
                    &line[idx + "Tacit background service started at http://127.0.0.1:".len()..]
                })
        })?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    let port = digits.parse::<u16>().ok()?;
    (port >= 1).then_some(port)
}

pub fn is_serve_exit_line(line: &str) -> bool {
    line.contains("[run] 子进程 serve 异常退出")
        || line.contains("端口已改，中枢退出")
        || line.contains("The port changed.")
}

fn normalize_path_for_compare(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    if let Some(stripped) = s.strip_prefix("//?/") {
        s = stripped.to_string();
    }
    while s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    #[cfg(windows)]
    {
        s.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s
    }
}

pub fn database_paths_match(actual_db_file: &str, expected_data_dir: &Path) -> bool {
    let expected = expected_data_dir.join("history.db");
    if let (Ok(a), Ok(b)) = (
        std::fs::canonicalize(actual_db_file),
        std::fs::canonicalize(&expected),
    ) {
        return a == b;
    }
    let expected_str = expected.to_string_lossy();
    normalize_path_for_compare(actual_db_file) == normalize_path_for_compare(&expected_str)
}

/// Verify that the HTTP server on `127.0.0.1:<port>` is genuinely the Tacit Hub
/// for `data_dir` without leaking the admin token to arbitrary services.
///
/// 1. Unauthenticated `GET /v1/health` must return `200 {"ok": true}`.
/// 2. Unauthenticated `GET /v1/status` must return `401` (rejects generic `{ok:true}` impostors
///    before any token is ever sent).
/// 3. Authenticated `GET /v1/status` with `Bearer <token>` must return `200`, matching
///    `listen.port == port`, a positive `hub.pid`, and `database.file == <data_dir>/history.db`.
pub async fn verify_hub_identity(
    client: &reqwest::Client,
    data_dir: &Path,
    port: u16,
) -> bool {
    if port == 0 {
        return false;
    }
    let health_url = format!("http://127.0.0.1:{port}/v1/health");
    let Ok(health_resp) = client
        .get(&health_url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
    else {
        return false;
    };
    if !health_resp.status().is_success() {
        return false;
    }
    let Ok(health_val) = health_resp.json::<serde_json::Value>().await else {
        return false;
    };
    if !health_val
        .get("ok")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return false;
    }

    // Unauthenticated preflight: a genuine Tacit Hub MUST reject /v1/status with 401.
    // A fake server that returns 200 {"ok":true} to all routes is rejected here without receiving the token.
    let status_url = format!("http://127.0.0.1:{port}/v1/status");
    let Ok(unauth_resp) = client
        .get(&status_url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
    else {
        return false;
    };
    if unauth_resp.status() != reqwest::StatusCode::UNAUTHORIZED {
        return false;
    }

    let Some(token) = read_token(data_dir) else {
        return false;
    };
    let Ok(auth_resp) = client
        .get(&status_url)
        .header("Authorization", format!("Bearer {token}"))
        .timeout(Duration::from_secs(2))
        .send()
        .await
    else {
        return false;
    };
    if !auth_resp.status().is_success() {
        return false;
    }
    let Ok(status_val) = auth_resp.json::<serde_json::Value>().await else {
        return false;
    };

    let listen_port = status_val
        .get("listen")
        .and_then(|v| v.get("port"))
        .and_then(|v| v.as_u64());
    if listen_port != Some(port as u64) {
        return false;
    }
    let hub_pid = status_val
        .get("hub")
        .and_then(|v| v.get("pid"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if hub_pid == 0 {
        return false;
    }
    let Some(db_file) = status_val
        .get("database")
        .and_then(|v| v.get("file"))
        .and_then(|v| v.as_str())
    else {
        return false;
    };
    database_paths_match(db_file, data_dir)
}

pub struct HubSupervisor {
    paths: AppPaths,
    /// System language; the preference file wins when it names one.
    lang: Lang,
    state: Arc<RwLock<HubState>>,
    ready_port_tx: watch::Sender<Option<u16>>,
    remote_mode_tx: watch::Sender<bool>,
    local_stopped_tx: watch::Sender<bool>,
    unhealthy_timeout: Duration,
    health_poll_interval: Duration,
}

impl HubSupervisor {
    pub fn new(paths: AppPaths, lang: Lang) -> Self {
        let initial_remote = crate::device::switch::RemoteCoordinator::is_remote_on_disk(&paths.data_dir);
        let (ready_port_tx, _) = watch::channel(None);
        let (remote_mode_tx, _) = watch::channel(initial_remote);
        let (local_stopped_tx, _) = watch::channel(initial_remote);
        Self {
            paths,
            lang,
            state: Arc::new(RwLock::new(if initial_remote {
                HubState::Running
            } else {
                HubState::Starting
            })),
            ready_port_tx,
            remote_mode_tx,
            local_stopped_tx,
            unhealthy_timeout: Duration::from_secs(DEFAULT_UNHEALTHY_TIMEOUT_SECS),
            health_poll_interval: Duration::from_secs(2),
        }
    }

    /// Stop the managed local Hub and wait until its process tree has exited so `history.db` is frozen.
    pub async fn stop_for_remote(&self) {
        let _ = self.remote_mode_tx.send(true);
        let mut stopped = self.local_stopped_tx.subscribe();
        let _ = tokio::time::timeout(
            Duration::from_secs(SHUTDOWN_GRACE_SECS + 4),
            stopped.wait_for(|v| *v),
        )
        .await;
        self.publish_ready_port(None);
    }

    /// Resume supervising the local Hub after switching back from a remote backend.
    pub async fn resume_local(&self) {
        let _ = self.remote_mode_tx.send(false);
    }

    #[cfg(test)]
    pub(crate) fn with_timings(
        mut self,
        unhealthy_timeout: Duration,
        health_poll_interval: Duration,
    ) -> Self {
        self.unhealthy_timeout = unhealthy_timeout;
        self.health_poll_interval = health_poll_interval;
        self
    }

    fn lang(&self) -> Lang {
        crate::locale::resolve(&self.paths.data_dir, self.lang)
    }

    pub async fn state(&self) -> HubState {
        self.state.read().await.clone()
    }

    pub fn ready_port_rx(&self) -> watch::Receiver<Option<u16>> {
        self.ready_port_tx.subscribe()
    }

    pub fn ready_port(&self) -> Option<u16> {
        *self.ready_port_tx.borrow()
    }

    fn publish_ready_port(&self, port: Option<u16>) {
        if *self.ready_port_tx.borrow() != port {
            let _ = self.ready_port_tx.send(port);
        }
    }

    pub fn spawn(
        self: Arc<Self>,
        mut shutdown: watch::Receiver<bool>,
        on_state_change: Arc<dyn Fn() + Send + Sync>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        tauri::async_runtime::spawn(async move {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(2))
                .no_proxy()
                .build()
                .expect("health probe client");

            let skip_hub = std::env::var("TACIT_SKIP_HUB")
                .ok()
                .as_deref()
                .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

            if skip_hub {
                self.run_probe_only(&client, &mut shutdown, &on_state_change)
                    .await;
                return;
            }

            let mut backoff_secs = INITIAL_BACKOFF_SECS;
            let mut remote_rx = self.remote_mode_tx.subscribe();

            loop {
                if *shutdown.borrow() {
                    break;
                }

                // While bound to a remote backend, keep the local Hub stopped so the frozen
                // local database is never opened or written concurrently.
                if *remote_rx.borrow() {
                    self.publish_ready_port(None);
                    let _ = self.local_stopped_tx.send(true);
                    self.set_state(HubState::Running, &on_state_change).await;
                    tokio::select! {
                        changed = remote_rx.changed() => {
                            if changed.is_err() { break; }
                        }
                        changed = shutdown.changed() => {
                            if changed.is_err() || *shutdown.borrow() { break; }
                        }
                    }
                    continue;
                }
                let _ = self.local_stopped_tx.send(false);

                if needs_setup(&self.paths) {
                    self.publish_ready_port(None);
                    self.set_state(HubState::Starting, &on_state_change).await;
                    match run_setup(&self.paths, self.lang(), &mut shutdown).await {
                        SetupOutcome::Completed => {}
                        SetupOutcome::Shutdown => break,
                        SetupOutcome::Failed(msg) => {
                            self.set_state(HubState::Failed { message: msg }, &on_state_change)
                                .await;
                            if sleep_or_shutdown(Duration::from_secs(backoff_secs), &mut shutdown)
                                .await
                            {
                                break;
                            }
                            backoff_secs = next_backoff_secs(backoff_secs);
                            continue;
                        }
                    }
                }

                if !self.paths.bun_exe.exists() || !self.paths.hub_cli().exists() {
                    self.publish_ready_port(None);
                    self.set_state(
                        HubState::Failed {
                            message: setup_error_message(Some("bundle_incomplete"), self.lang()),
                        },
                        &on_state_change,
                    )
                    .await;
                    if sleep_or_shutdown(Duration::from_secs(backoff_secs), &mut shutdown).await {
                        break;
                    }
                    backoff_secs = next_backoff_secs(backoff_secs);
                    continue;
                }

                self.publish_ready_port(None);
                self.set_state(HubState::Starting, &on_state_change).await;
                let mut cmd = Command::new(&self.paths.bun_exe);
                cmd.arg(self.paths.hub_cli())
                    .arg("run")
                    .arg("--watch-stdin")
                    .env("RA_DATA_DIR", &self.paths.data_dir)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                configure_no_window(&mut cmd);

                let child = match cmd.spawn() {
                    Ok(c) => c,
                    Err(_) => {
                        self.set_state(
                            HubState::Failed {
                                message: startup_error_message(&self.paths.data_dir, self.lang()),
                            },
                            &on_state_change,
                        )
                        .await;
                        if sleep_or_shutdown(Duration::from_secs(backoff_secs), &mut shutdown).await
                        {
                            break;
                        }
                        backoff_secs = next_backoff_secs(backoff_secs);
                        continue;
                    }
                };

                let (exited_unexpectedly, became_healthy, lived) = self
                    .supervise_child(child, &client, &mut shutdown, &on_state_change)
                    .await;

                self.publish_ready_port(None);

                if *remote_rx.borrow() {
                    let _ = self.local_stopped_tx.send(true);
                    backoff_secs = INITIAL_BACKOFF_SECS;
                    continue;
                }

                if !exited_unexpectedly || *shutdown.borrow() {
                    break;
                }

                if became_healthy && lived >= Duration::from_secs(HEALTHY_RESET_SECS) {
                    backoff_secs = INITIAL_BACKOFF_SECS;
                }

                self.set_state(
                    HubState::Failed {
                        message: startup_error_message(&self.paths.data_dir, self.lang()),
                    },
                    &on_state_change,
                )
                .await;

                if sleep_or_shutdown(Duration::from_secs(backoff_secs), &mut shutdown).await {
                    break;
                }
                backoff_secs = next_backoff_secs(backoff_secs);
            }
            self.publish_ready_port(None);
        })
    }

    pub(crate) async fn supervise_child(
        &self,
        mut child: Child,
        client: &reqwest::Client,
        shutdown: &mut watch::Receiver<bool>,
        on_state_change: &Arc<dyn Fn() + Send + Sync>,
    ) -> (bool, bool, Duration) {
        // Keep stdin pipe open until shutdown so Hub knows Tacit.exe is alive.
        let mut stdin_guard = child.stdin.take();
        let pid = child.id();

        let (announced_tx, mut announced_rx) = watch::channel::<Option<u16>>(None);
        let stdout_task = child.stdout.take().map(|out| {
            let tx = announced_tx.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(port) = parse_hub_started_port(&line) {
                        let _ = tx.send(Some(port));
                    } else if is_serve_exit_line(&line) {
                        let _ = tx.send(None);
                    }
                }
            })
        });
        let stderr_task = child.stderr.take().map(|err| {
            let tx = announced_tx;
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if is_serve_exit_line(&line) {
                        let _ = tx.send(None);
                    }
                }
            })
        });

        let started_at = Instant::now();
        let mut unhealthy_since = Some(Instant::now());
        let mut became_healthy = false;
        let mut health_tick = tokio::time::interval(self.health_poll_interval);
        health_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut remote_rx = self.remote_mode_tx.subscribe();

        let exited_unexpectedly = loop {
            tokio::select! {
                _ = child.wait() => {
                    break true;
                }
                changed = announced_rx.changed() => {
                    if changed.is_ok() {
                        let announced = *announced_rx.borrow();
                        self.evaluate_health_tick(
                            client,
                            announced,
                            &mut became_healthy,
                            &mut unhealthy_since,
                            on_state_change,
                        ).await;
                    }
                }
                _ = health_tick.tick() => {
                    let announced = *announced_rx.borrow();
                    self.evaluate_health_tick(
                        client,
                        announced,
                        &mut became_healthy,
                        &mut unhealthy_since,
                        on_state_change,
                    ).await;
                }
                _ = remote_rx.changed() => {
                    if *remote_rx.borrow() {
                        drop(stdin_guard.take());
                        match tokio::time::timeout(
                            Duration::from_secs(SHUTDOWN_GRACE_SECS),
                            child.wait(),
                        ).await {
                            Ok(_) => {}
                            Err(_) => {
                                terminate_child_tree(&mut child, pid).await;
                            }
                        }
                        break false;
                    }
                }
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        // Close stdin pipe first, wait up to 5 seconds, then kill the process tree.
                        drop(stdin_guard.take());
                        match tokio::time::timeout(
                            Duration::from_secs(SHUTDOWN_GRACE_SECS),
                            child.wait(),
                        ).await {
                            Ok(_) => {}
                            Err(_) => {
                                terminate_child_tree(&mut child, pid).await;
                            }
                        }
                        break false;
                    }
                }
            }
        };

        drop(stdin_guard);
        if let Some(h) = stdout_task {
            let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
        }
        if let Some(h) = stderr_task {
            let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
        }
        (exited_unexpectedly, became_healthy, started_at.elapsed())
    }

    async fn evaluate_health_tick(
        &self,
        client: &reqwest::Client,
        announced_port: Option<u16>,
        became_healthy: &mut bool,
        unhealthy_since: &mut Option<Instant>,
        on_state_change: &Arc<dyn Fn() + Send + Sync>,
    ) {
        // Only probe ports that our own managed `serve` process announced on stdout.
        // If another service occupies the configured port, `serve` fails with EADDRINUSE
        // and never prints a startup line, so we never send requests or tokens to that service.
        let healthy_port = match announced_port {
            Some(port) if verify_hub_identity(client, &self.paths.data_dir, port).await => {
                Some(port)
            }
            _ => None,
        };

        if let Some(port) = healthy_port {
            *became_healthy = true;
            *unhealthy_since = None;
            self.publish_ready_port(Some(port));
            self.set_state(HubState::Running, on_state_change).await;
        } else {
            self.publish_ready_port(None);
            let since = *unhealthy_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= self.unhealthy_timeout {
                let message = startup_error_message(&self.paths.data_dir, self.lang());
                self.set_state(HubState::Failed { message }, on_state_change)
                    .await;
            } else if *became_healthy {
                self.set_state(HubState::Starting, on_state_change).await;
            }
        }
    }

    async fn run_probe_only(
        &self,
        client: &reqwest::Client,
        shutdown: &mut watch::Receiver<bool>,
        on_state_change: &Arc<dyn Fn() + Send + Sync>,
    ) {
        let mut tick = tokio::time::interval(Duration::from_secs(3));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    let verified_port = match current_configured_port(&self.paths.data_dir) {
                        ConfiguredPort::Fixed(port)
                            if verify_hub_identity(client, &self.paths.data_dir, port).await =>
                        {
                            Some(port)
                        }
                        _ => None,
                    };
                    if let Some(port) = verified_port {
                        self.publish_ready_port(Some(port));
                        self.set_state(HubState::Running, on_state_change).await;
                    } else {
                        self.publish_ready_port(None);
                        self.set_state(
                            HubState::Failed {
                                message: unreachable_message(self.lang()),
                            },
                            on_state_change,
                        ).await;
                    }
                }
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
            }
        }
        self.publish_ready_port(None);
    }

    async fn set_state(&self, next: HubState, on_change: &Arc<dyn Fn() + Send + Sync>) {
        let mut guard = self.state.write().await;
        if *guard != next {
            *guard = next;
            drop(guard);
            on_change();
        }
    }
}

async fn sleep_or_shutdown(dur: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(dur) => *shutdown.borrow(),
        _ = shutdown.changed() => *shutdown.borrow(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn backoff_doubles_and_caps_at_60s() {
        let mut b = INITIAL_BACKOFF_SECS;
        let mut seq = vec![b];
        for _ in 0..8 {
            b = next_backoff_secs(b);
            seq.push(b);
        }
        assert_eq!(seq, vec![1, 2, 4, 8, 16, 32, 60, 60, 60]);
    }

    #[test]
    fn parses_setup_error_from_last_non_empty_line() {
        let stderr = "some detail\nsetup_error:port_in_use\n\n";
        assert_eq!(parse_setup_error(stderr), Some("port_in_use"));
        let msg = setup_error_message(parse_setup_error(stderr), Lang::Zh);
        assert!(msg.contains("端口"));
        assert!(!msg.contains("port_in_use"));

        assert_eq!(parse_setup_error("random error\n"), None);
    }

    #[test]
    fn setup_error_mapping_covers_all_hub_setup_reasons_in_zh_and_en() {
        let reasons = [
            "bundle_incomplete",
            "database",
            "background_blocked",
            "service_unhealthy",
            "port_in_use",
            "bun_too_old",
        ];
        let fallback_zh = setup_error_message(Some("unknown"), Lang::Zh);
        let fallback_en = setup_error_message(Some("unknown"), Lang::En);

        for reason in reasons {
            let zh = setup_error_message(Some(reason), Lang::Zh);
            let en = setup_error_message(Some(reason), Lang::En);
            assert_ne!(zh, fallback_zh, "missing zh mapping for {reason}");
            assert_ne!(en, fallback_en, "missing en mapping for {reason}");
            // Machine codes such as `bun_too_old` must never reach the user; plain words
            // that happen to equal a code (for example `database`) are fine in a sentence.
            for text in [&zh, &en] {
                assert!(!text.contains("setup_error"), "raw prefix leaked: {text}");
                if reason.contains('_') {
                    assert!(!text.contains(reason), "raw code leaked: {text}");
                }
            }
        }
    }

    #[test]
    fn parses_hub_started_port_lines_in_zh_and_en() {
        assert_eq!(
            parse_hub_started_port("2026-11-29T01:04:30+08:00 Hub 已启动：http://127.0.0.1:54321"),
            Some(54321)
        );
        assert_eq!(
            parse_hub_started_port(
                "2026-11-29T01:04:30+08:00 Tacit background service started at http://127.0.0.1:49999"
            ),
            Some(49999)
        );
        assert_eq!(parse_hub_started_port("Hub 已启动：http://127.0.0.1:0"), None);
        assert_eq!(parse_hub_started_port("unrelated log line"), None);
        assert!(is_serve_exit_line(
            "[run] 子进程 serve 异常退出（退出码 1），1000ms 后重启"
        ));
    }

    #[test]
    fn detects_when_setup_is_needed() {
        let dir = tempdir().unwrap();
        let paths = AppPaths {
            data_dir: dir.path().to_path_buf(),
            runtime_dir: dir.path().join("runtime"),
            bun_exe: dir.path().join("runtime/bun.exe"),
        };
        assert!(needs_setup(&paths));
        std::fs::write(paths.device_file(), r#"{"device":"win-abc12345"}"#).unwrap();
        assert!(needs_setup(&paths));
        save_setup_state(
            &paths.data_dir,
            &SetupState {
                version: APP_VERSION.to_string(),
                runtime: paths.runtime_dir.to_string_lossy().into_owned(),
                bun: paths.bun_exe.to_string_lossy().into_owned(),
            },
        )
        .unwrap();
        assert!(!needs_setup(&paths));

        // Version change triggers setup again.
        save_setup_state(
            &paths.data_dir,
            &SetupState {
                version: "0.0.1".to_string(),
                runtime: paths.runtime_dir.to_string_lossy().into_owned(),
                bun: paths.bun_exe.to_string_lossy().into_owned(),
            },
        )
        .unwrap();
        assert!(needs_setup(&paths));
    }

    #[tokio::test]
    async fn verify_hub_identity_rejects_generic_ok_server_without_sending_token() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("token"), "super-secret-admin-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let token_seen = Arc::new(AtomicUsize::new(0));
        let token_seen_srv = Arc::clone(&token_seen);

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.contains("Authorization:")
                    || req.contains("authorization:")
                    || req.contains("super-secret-admin-token")
                {
                    token_seen_srv.fetch_add(1, Ordering::SeqCst);
                }
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let ok = verify_hub_identity(&client, dir.path(), port).await;
        assert!(!ok, "fake {{ok:true}} server must not pass identity check");
        assert_eq!(
            token_seen.load(Ordering::SeqCst),
            0,
            "admin token must never be sent to an impostor server"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn verify_hub_identity_accepts_matching_data_dir_and_rejects_other_data_dir() {
        let dir = tempdir().unwrap();
        let other_dir = tempdir().unwrap();
        let db_path = dir.path().join("history.db");
        std::fs::write(&db_path, b"").unwrap();
        std::fs::write(dir.path().join("token"), "valid-admin-token\n").unwrap();
        std::fs::write(other_dir.path().join("token"), "valid-admin-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let db_file_str = db_path.to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            // Serve 2 full verification sequences (6 HTTP requests total).
            for _ in 0..6 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let first_line = req.lines().next().unwrap_or("");
                let (status_line, body) = if first_line.starts_with("GET /v1/health ") {
                    ("HTTP/1.1 200 OK", r#"{"ok":true}"#.to_string())
                } else if first_line.starts_with("GET /v1/status ") {
                    if req.contains("Bearer valid-admin-token") {
                        let status_json = serde_json::json!({
                            "hub": { "pid": 4242, "schema_version": 12 },
                            "listen": { "host": "127.0.0.1", "port": port },
                            "database": { "file": db_file_str, "bytes": 0 }
                        });
                        ("HTTP/1.1 200 OK", status_json.to_string())
                    } else {
                        (
                            "HTTP/1.1 401 Unauthorized",
                            r#"{"error":"unauthorized"}"#.to_string(),
                        )
                    }
                } else {
                    ("HTTP/1.1 404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        assert!(verify_hub_identity(&client, dir.path(), port).await);
        assert!(
            !verify_hub_identity(&client, other_dir.path(), port).await,
            "Hub serving a different data_dir must be rejected"
        );
        server.await.unwrap();
    }

    fn spawn_long_lived_cmd() -> Command {
        #[cfg(windows)]
        {
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/C", "ping -n 30 127.0.0.1 >nul"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_no_window(&mut cmd);
            cmd
        }
        #[cfg(not(windows))]
        {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "sleep 30"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            cmd
        }
    }

    #[tokio::test]
    async fn setup_command_terminates_on_shutdown_signal() {
        let (tx, mut rx) = watch::channel(false);
        let cmd = spawn_long_lived_cmd();
        let start = Instant::now();
        let trigger = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let _ = tx.send(true);
        });
        let outcome =
            run_setup_command(cmd, Duration::from_secs(30), Lang::Zh, &mut rx).await;
        trigger.await.unwrap();
        assert_eq!(outcome, SetupOutcome::Shutdown);
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "setup took too long to stop on shutdown: {:?}",
            start.elapsed()
        );
    }

    #[tokio::test]
    async fn alive_but_unhealthy_hub_transitions_to_failed_with_startup_error() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("hub-startup-error.json"),
            r#"{"code":"port_in_use","message":"occupied"}"#,
        )
        .unwrap();

        let paths = AppPaths {
            data_dir: dir.path().to_path_buf(),
            runtime_dir: dir.path().join("runtime"),
            bun_exe: dir.path().join("runtime/bun.exe"),
        };
        let supervisor = Arc::new(
            HubSupervisor::new(paths, Lang::Zh)
                .with_timings(Duration::from_millis(250), Duration::from_millis(80)),
        );
        let child = spawn_long_lived_cmd().spawn().unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = watch::channel(false);
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});

        let sup_clone = Arc::clone(&supervisor);
        let handle = tokio::spawn(async move {
            sup_clone
                .supervise_child(child, &client, &mut rx, &on_change)
                .await
        });

        let mut saw_failed = false;
        for _ in 0..30 {
            if let HubState::Failed { message } = supervisor.state().await {
                assert!(message.contains("端口"), "unexpected message: {message}");
                saw_failed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(saw_failed, "expected Failed state while run stays unhealthy");
        assert_eq!(supervisor.ready_port(), None);

        let _ = tx.send(true);
        let (exited_unexpectedly, _, _) = tokio::time::timeout(Duration::from_secs(8), handle)
            .await
            .unwrap()
            .unwrap();
        assert!(!exited_unexpectedly);
    }

    #[tokio::test]
    async fn supervisor_discovers_ephemeral_port_from_stdout_and_follows_port_change() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("history.db");
        std::fs::write(&db_path, b"").unwrap();
        std::fs::write(dir.path().join("token"), "ephem-token\n").unwrap();

        async fn start_mock_hub(db_file: String) -> (u16, tokio::task::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let handle = tokio::spawn(async move {
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let mut buf = vec![0u8; 4096];
                    let Ok(n) = sock.read(&mut buf).await else {
                        continue;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let first = req.lines().next().unwrap_or("");
                    let (status, body) = if first.starts_with("GET /v1/health ") {
                        ("HTTP/1.1 200 OK", r#"{"ok":true}"#.to_string())
                    } else if first.starts_with("GET /v1/status ") {
                        if req.contains("Bearer ephem-token") {
                            let val = serde_json::json!({
                                "hub": { "pid": 9001, "schema_version": 12 },
                                "listen": { "host": "127.0.0.1", "port": port },
                                "database": { "file": db_file, "bytes": 0 }
                            });
                            ("HTTP/1.1 200 OK", val.to_string())
                        } else {
                            (
                                "HTTP/1.1 401 Unauthorized",
                                r#"{"error":"unauthorized"}"#.to_string(),
                            )
                        }
                    } else {
                        ("HTTP/1.1 404 Not Found", "{}".to_string())
                    };
                    let resp = format!(
                        "{status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            });
            (port, handle)
        }

        let db_str = db_path.to_string_lossy().into_owned();
        let (port1, srv1) = start_mock_hub(db_str.clone()).await;
        let (port2, srv2) = start_mock_hub(db_str).await;

        let mut cmd = {
            #[cfg(windows)]
            {
                let mut c = Command::new("cmd.exe");
                c.args([
                    "/C",
                    &format!(
                        "echo Tacit background service started at http://127.0.0.1:{port1} & ping -n 2 127.0.0.1 >nul & echo Tacit background service started at http://127.0.0.1:{port2} & ping -n 30 127.0.0.1 >nul"
                    ),
                ]);
                configure_no_window(&mut c);
                c
            }
            #[cfg(not(windows))]
            {
                let mut c = Command::new("sh");
                c.args([
                    "-c",
                    &format!(
                        "echo 'Tacit background service started at http://127.0.0.1:{port1}'; sleep 0.4; echo 'Tacit background service started at http://127.0.0.1:{port2}'; sleep 30"
                    ),
                ]);
                c
            }
        };
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = cmd.spawn().unwrap();

        let paths = AppPaths {
            data_dir: dir.path().to_path_buf(),
            runtime_dir: dir.path().join("runtime"),
            bun_exe: dir.path().join("runtime/bun.exe"),
        };
        let supervisor = Arc::new(
            HubSupervisor::new(paths, Lang::En)
                .with_timings(Duration::from_secs(10), Duration::from_millis(100)),
        );
        let mut ready_rx = supervisor.ready_port_rx();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = watch::channel(false);
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});

        let sup_clone = Arc::clone(&supervisor);
        let handle = tokio::spawn(async move {
            sup_clone
                .supervise_child(child, &client, &mut rx, &on_change)
                .await
        });

        let mut saw_port1 = false;
        let mut saw_port2 = false;
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline && !saw_port2 {
            if *ready_rx.borrow() == Some(port1) {
                saw_port1 = true;
            }
            if *ready_rx.borrow() == Some(port2) {
                saw_port2 = true;
                break;
            }
            let _ = tokio::time::timeout(Duration::from_millis(100), ready_rx.changed()).await;
        }
        assert!(saw_port1, "expected supervisor to discover initial port {port1}");
        assert!(saw_port2, "expected supervisor to follow new port {port2}");
        assert_eq!(supervisor.state().await, HubState::Running);

        let _ = tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(8), handle).await;
        srv1.abort();
        srv2.abort();
    }
}
