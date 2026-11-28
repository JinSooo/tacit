use crate::config::{
    current_port, load_setup_state, save_setup_state, AppPaths, SetupState, APP_VERSION,
};
use crate::locale::Lang;
use serde::Serialize;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::{watch, RwLock};

pub const INITIAL_BACKOFF_SECS: u64 = 1;
pub const MAX_BACKOFF_SECS: u64 = 60;
pub const SHUTDOWN_GRACE_SECS: u64 = 5;
const SETUP_TIMEOUT_SECS: u64 = 60;
const HEALTHY_RESET_SECS: u64 = 30;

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
        let _ = std::process::Command::new("taskkill")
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
        Some("db_key_missing") => lang
            .pick(
                "找不到数据库密钥，但已有记录库，请先恢复密钥备份。",
                "An existing database is missing its key. Restore your key backup first.",
            )
            .to_string(),
        Some("db_key_unreadable" | "master_key_unreadable") => lang
            .pick(
                "无法读取或保存本机密钥，请检查数据目录权限。",
                "Could not read or save the local key. Check permissions on the data folder.",
            )
            .to_string(),
        Some("port_in_use") => lang
            .pick(
                "后台服务端口已被占用。",
                "The background service port is already in use.",
            )
            .to_string(),
        Some("runtime_missing" | "bun_missing") => lang
            .pick(
                "缺少后台运行组件，请重新安装 Tacit。",
                "Background service runtime files are missing. Reinstall Tacit.",
            )
            .to_string(),
        Some("db_open_failed" | "db_migration_failed") => lang
            .pick(
                "无法打开或升级记录库，请保留现有数据目录。",
                "Could not open or upgrade the database. Keep the current data folder.",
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

pub fn startup_error_message(data_dir: &std::path::Path, lang: Lang) -> String {
    if let Ok(text) = std::fs::read_to_string(data_dir.join("hub-startup-error.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(code) = val.get("code").and_then(|v| v.as_str()) {
                return match code {
                    "db_key_missing" => lang.pick(
                        "找不到数据库密钥，但已有记录库，请恢复密钥备份。",
                        "An existing database is missing its key. Restore your key backup.",
                    ),
                    "db_key_unreadable" => lang.pick(
                        "无法读取或保存数据库密钥，请检查系统凭据状态。",
                        "Could not read or save the database key.",
                    ),
                    "db_open_failed" => lang.pick(
                        "无法打开记录库，请确认密钥与记录库匹配。",
                        "Could not open the database. Check that the key matches.",
                    ),
                    "db_migration_failed" => lang.pick(
                        "记录库升级失败，请保留现有记录库和迁移备份。",
                        "The database upgrade failed. Keep the current database and backup.",
                    ),
                    "port_in_use" => lang.pick(
                        "后台服务端口已被占用。",
                        "The background service port is already in use.",
                    ),
                    _ => lang.pick(
                        "后台服务没能启动，正在自动重试。",
                        "The background service could not start. Retrying automatically.",
                    ),
                }
                .to_string();
            }
        }
    }
    lang.pick(
        "后台服务没能启动，正在自动重试。",
        "The background service could not start. Retrying automatically.",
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

pub async fn run_setup(paths: &AppPaths, lang: Lang) -> Result<(), String> {
    if !paths.bun_exe.exists() || !paths.hub_cli().exists() {
        return Err(setup_error_message(Some("runtime_missing"), lang));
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

    let child = cmd
        .spawn()
        .map_err(|_| setup_error_message(Some("runtime_missing"), lang))?;
    let pid = child.id();

    let output = match tokio::time::timeout(
        Duration::from_secs(SETUP_TIMEOUT_SECS),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(out)) => out,
        Ok(Err(_)) => return Err(setup_error_message(None, lang)),
        Err(_) => {
            if let Some(pid) = pid {
                kill_process_tree(pid);
            }
            return Err(setup_error_message(None, lang));
        }
    };

    if output.status.success() {
        let state = SetupState {
            version: APP_VERSION.to_string(),
            runtime: paths.runtime_dir.to_string_lossy().into_owned(),
            bun: paths.bun_exe.to_string_lossy().into_owned(),
        };
        let _ = save_setup_state(&paths.data_dir, &state);
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let reason = parse_setup_error(&stderr);
        Err(setup_error_message(reason, lang))
    }
}

pub async fn probe_health(client: &reqwest::Client, data_dir: &std::path::Path) -> bool {
    let port = current_port(data_dir);
    let url = format!("http://127.0.0.1:{port}/v1/health");
    let Ok(resp) = client.get(&url).timeout(Duration::from_secs(2)).send().await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(val) = resp.json::<serde_json::Value>().await else {
        return false;
    };
    val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)
}

pub struct HubSupervisor {
    paths: AppPaths,
    lang: Lang,
    state: Arc<RwLock<HubState>>,
}

impl HubSupervisor {
    pub fn new(paths: AppPaths, lang: Lang) -> Self {
        Self {
            paths,
            lang,
            state: Arc::new(RwLock::new(HubState::Starting)),
        }
    }

    pub async fn state(&self) -> HubState {
        self.state.read().await.clone()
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

            loop {
                if *shutdown.borrow() {
                    break;
                }

                if needs_setup(&self.paths) {
                    self.set_state(HubState::Starting, &on_state_change).await;
                    if let Err(msg) = run_setup(&self.paths, self.lang).await {
                        self.set_state(HubState::Failed { message: msg }, &on_state_change)
                            .await;
                        if sleep_or_shutdown(Duration::from_secs(backoff_secs), &mut shutdown).await
                        {
                            break;
                        }
                        backoff_secs = next_backoff_secs(backoff_secs);
                        continue;
                    }
                }

                if !self.paths.bun_exe.exists() || !self.paths.hub_cli().exists() {
                    self.set_state(
                        HubState::Failed {
                            message: setup_error_message(Some("runtime_missing"), self.lang),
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

                self.set_state(HubState::Starting, &on_state_change).await;
                let mut cmd = Command::new(&self.paths.bun_exe);
                cmd.arg(self.paths.hub_cli())
                    .arg("run")
                    .arg("--watch-stdin")
                    .env("RA_DATA_DIR", &self.paths.data_dir)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                configure_no_window(&mut cmd);

                let mut child = match cmd.spawn() {
                    Ok(c) => c,
                    Err(_) => {
                        self.set_state(
                            HubState::Failed {
                                message: startup_error_message(&self.paths.data_dir, self.lang),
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

                // Keep stdin pipe open until shutdown so Hub knows Tacit.exe is alive.
                let mut stdin_guard = child.stdin.take();
                let pid = child.id();
                let started_at = Instant::now();
                let mut became_healthy = false;
                let mut health_tick = tokio::time::interval(Duration::from_secs(2));
                health_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

                let exited_unexpectedly = loop {
                    tokio::select! {
                        _ = child.wait() => {
                            break true;
                        }
                        _ = health_tick.tick() => {
                            if probe_health(&client, &self.paths.data_dir).await {
                                if !became_healthy {
                                    became_healthy = true;
                                    backoff_secs = INITIAL_BACKOFF_SECS;
                                }
                                self.set_state(HubState::Running, &on_state_change).await;
                            } else if became_healthy {
                                self.set_state(HubState::Starting, &on_state_change).await;
                            }
                        }
                        _ = shutdown.changed() => {
                            if *shutdown.borrow() {
                                // Close stdin pipe first, wait up to 5 seconds, then taskkill /T /F.
                                drop(stdin_guard.take());
                                match tokio::time::timeout(
                                    Duration::from_secs(SHUTDOWN_GRACE_SECS),
                                    child.wait(),
                                ).await {
                                    Ok(_) => {}
                                    Err(_) => {
                                        if let Some(pid) = pid {
                                            kill_process_tree(pid);
                                        }
                                        let _ = child.kill().await;
                                        let _ = child.wait().await;
                                    }
                                }
                                break false;
                            }
                        }
                    }
                };

                drop(stdin_guard);

                if !exited_unexpectedly || *shutdown.borrow() {
                    break;
                }

                if became_healthy && started_at.elapsed() >= Duration::from_secs(HEALTHY_RESET_SECS)
                {
                    backoff_secs = INITIAL_BACKOFF_SECS;
                }

                self.set_state(
                    HubState::Failed {
                        message: startup_error_message(&self.paths.data_dir, self.lang),
                    },
                    &on_state_change,
                )
                .await;

                if sleep_or_shutdown(Duration::from_secs(backoff_secs), &mut shutdown).await {
                    break;
                }
                backoff_secs = next_backoff_secs(backoff_secs);
            }
        })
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
                    if probe_health(client, &self.paths.data_dir).await {
                        self.set_state(HubState::Running, on_state_change).await;
                    } else {
                        self.set_state(
                            HubState::Failed {
                                message: self.lang.pick(
                                    "当前未连接到后台服务。",
                                    "Background service is not reachable.",
                                ).to_string(),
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
    use tempfile::tempdir;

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
}
