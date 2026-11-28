use crate::config::{current_port, read_device_id, AppPaths, CollectorSettings};
use crate::hub_supervisor::{configure_no_window, kill_process_tree};
use crate::locale::Lang;
use crate::record::format_local_iso;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::{watch, Mutex, RwLock};

pub const PLUGIN_INTERVAL_SECS: u64 = 300;
pub const PLUGIN_TIMEOUT_SECS: u64 = 180;
pub const BUILTIN_PLUGINS: [&str; 2] = ["agent-sessions", "browser"];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginSummary {
    pub failure: Option<String>,
    pub warnings: Option<Vec<String>>,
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
    pub summary: Option<PluginSummary>,
    pub error: Option<String>,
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
        Some("permission") => lang.pick(
            "没有权限读取该数据源文件。",
            "Permission denied while reading source files.",
        ),
        Some("missing_file") => lang.pick(
            "找不到运行所需的插件或文件。",
            "Required plugin or data file was not found.",
        ),
        Some("network" | "storage") => lang.pick(
            "暂时连不上后台服务，下次会重试。",
            "Could not reach the background service. Will retry next run.",
        ),
        Some("timeout") => lang.pick(
            "本次同步超时，下次会重试。",
            "Sync timed out. Will retry next run.",
        ),
        _ => lang.pick(
            "本次同步未完成，稍后会自动重试。",
            "Sync did not finish. Will retry automatically.",
        ),
    }
    .to_string()
}

pub struct PluginRunner {
    paths: AppPaths,
    lang: Lang,
    statuses: Arc<RwLock<HashMap<String, PluginRunStatus>>>,
    locks: HashMap<String, Arc<Mutex<()>>>,
}

impl PluginRunner {
    pub fn new(paths: AppPaths, lang: Lang) -> Self {
        let mut statuses = HashMap::new();
        let mut locks = HashMap::new();
        for name in BUILTIN_PLUGINS {
            statuses.insert(name.to_string(), PluginRunStatus::default());
            locks.insert(name.to_string(), Arc::new(Mutex::new(())));
        }
        Self {
            paths,
            lang,
            statuses: Arc::new(RwLock::new(statuses)),
            locks,
        }
    }

    pub async fn status(&self, name: &str) -> PluginRunStatus {
        self.statuses
            .read()
            .await
            .get(name)
            .cloned()
            .unwrap_or_default()
    }

    pub async fn run_one(&self, name: &str, on_change: &Arc<dyn Fn() + Send + Sync>) {
        let Some(lock) = self.locks.get(name) else {
            return;
        };
        let Ok(_guard) = lock.try_lock() else {
            return;
        };

        {
            let mut map = self.statuses.write().await;
            let entry = map.entry(name.to_string()).or_default();
            entry.running = true;
            entry.error = None;
        }
        on_change();

        let (summary, error) = self.exec_plugin(name).await;
        let finished_at = format_local_iso(chrono::Utc::now().timestamp_millis());

        {
            let mut map = self.statuses.write().await;
            let entry = map.entry(name.to_string()).or_default();
            entry.running = false;
            entry.last_run_at = Some(finished_at);
            entry.summary = summary;
            entry.error = error;
        }
        on_change();
    }

    pub async fn sync_enabled(
        self: &Arc<Self>,
        settings: CollectorSettings,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) {
        let mut handles = Vec::new();
        if settings.agent_sessions {
            let runner = Arc::clone(self);
            let cb = Arc::clone(&on_change);
            handles.push(tokio::spawn(async move {
                runner.run_one("agent-sessions", &cb).await;
            }));
        }
        if settings.browser {
            let runner = Arc::clone(self);
            let cb = Arc::clone(&on_change);
            handles.push(tokio::spawn(async move {
                runner.run_one("browser", &cb).await;
            }));
        }
        for h in handles {
            let _ = h.await;
        }
    }

    pub fn spawn_scheduler(
        self: Arc<Self>,
        paused: Arc<AtomicBool>,
        settings: Arc<RwLock<CollectorSettings>>,
        mut shutdown: watch::Receiver<bool>,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        tauri::async_runtime::spawn(async move {
            // Brief initial delay so Hub can finish starting before the first scheduled run.
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(15)) => {}
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        return;
                    }
                }
            }

            let mut ticker = tokio::time::interval(Duration::from_secs(PLUGIN_INTERVAL_SECS));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        if paused.load(Ordering::Relaxed) {
                            continue;
                        }
                        let cfg = settings.read().await.clone();
                        self.sync_enabled(cfg, Arc::clone(&on_change)).await;
                    }
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            break;
                        }
                    }
                }
            }
        })
    }

    async fn exec_plugin(&self, name: &str) -> (Option<PluginSummary>, Option<String>) {
        let bun = &self.paths.bun_exe;
        let cli = self.paths.hub_cli();
        let entry = self.paths.plugin_entry(name);
        if !bun.exists() || !cli.exists() || !entry.exists() {
            return (
                None,
                Some(plugin_failure_message(Some("missing_file"), self.lang)),
            );
        }

        let port = current_port(&self.paths.data_dir);
        let hub_url = format!("http://127.0.0.1:{port}");

        let mut cmd = Command::new(bun);
        cmd.arg(&cli)
            .arg("run-plugin")
            .arg(name)
            .arg("--hub")
            .arg(&hub_url);
        if let Some(device) = read_device_id(&self.paths.data_dir) {
            cmd.arg("--device").arg(device);
        }
        cmd.arg("--")
            .arg(bun)
            .arg(&entry)
            .env("RA_DATA_DIR", &self.paths.data_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_no_window(&mut cmd);

        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => {
                return (
                    None,
                    Some(plugin_failure_message(Some("missing_file"), self.lang)),
                );
            }
        };
        let pid = child.id();

        let output = match tokio::time::timeout(
            Duration::from_secs(PLUGIN_TIMEOUT_SECS),
            child.wait_with_output(),
        )
        .await
        {
            Ok(Ok(out)) => out,
            Ok(Err(_)) => {
                return (None, Some(plugin_failure_message(None, self.lang)));
            }
            Err(_) => {
                if let Some(pid) = pid {
                    kill_process_tree(pid);
                }
                return (
                    None,
                    Some(plugin_failure_message(Some("timeout"), self.lang)),
                );
            }
        };

        let stdout = String::from_utf8_lossy(&output.stdout);
        let summary = parse_plugin_summary(&stdout);
        let error = match &summary {
            Some(s) if s.failure.is_some() => {
                Some(plugin_failure_message(s.failure.as_deref(), self.lang))
            }
            Some(s) if s.exit_code != 0 => Some(plugin_failure_message(None, self.lang)),
            None if !output.status.success() => Some(plugin_failure_message(None, self.lang)),
            _ => None,
        };
        (summary, error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(msg.contains("background service"));
    }
}
