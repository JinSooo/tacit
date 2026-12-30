use crate::config::{save_collector_settings, CollectorSettings, SessionPauses};
use crate::{emit_status_changed, AppState};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;

include!("agent_session_tools.generated.rs");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionScan {
    Found,
    Waiting,
    Unrecognized,
    Unavailable,
    NoTranscript,
}
pub type SessionScans = BTreeMap<String, SessionScan>;

/// Missing keys have not been checked. A present key with None means the reader found no sessions.
#[derive(Clone, Default)]
pub(crate) struct SessionScanHistory {
    full_scan: bool,
    tools: BTreeMap<String, Option<SessionScan>>,
}

impl SessionScanHistory {
    pub(crate) fn record(&mut self, scans: &SessionScans, only: Option<&str>) {
        if let Some(source) = only {
            self.tools.insert(source.to_owned(), scans.get(source).copied());
        } else {
            self.full_scan = true;
            self.tools = SOURCES.iter().map(|&source| (source.to_owned(), scans.get(source).copied())).collect();
        }
    }

    pub(crate) fn forget(&mut self, source: &str) {
        self.tools.remove(source);
    }

    pub(crate) fn get(&self, source: &str) -> Option<SessionScan> {
        self.tools.get(source).copied().flatten()
    }
}

/// Only passed to this reader process. Keep the selected tool's actual off periods intact.
pub(crate) fn import_pauses(settings: &CollectorSettings, source: &str) -> Option<SessionPauses> {
    if !settings.agent_sessions || !SOURCES.contains(&source) || !settings.session_enabled(source) {
        return None;
    }
    let mut scoped = settings.session_pauses.clone();
    for &other in SOURCES {
        if other != source {
            scoped.insert(other.to_owned(), vec![0]);
        }
    }
    Some(scoped)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionImportReceipt {
    pub accepted: u64,
    pub duplicates: u64,
    pub failed: bool,
    pub skipped_lines: bool,
    pub scan: Option<SessionScan>,
}

#[tauri::command]
pub(crate) async fn import_recent_session(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    source: String,
) -> Result<SessionImportReceipt, String> {
    if state.quitting.load(std::sync::atomic::Ordering::SeqCst) || !SOURCES.contains(&source.as_str()) {
        return Err("source_inactive".into());
    }
    let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
    state.plugins.import_recent_session(&source, &on_change).await
}

#[derive(Serialize)]
struct SessionTool {
    source: &'static str,
    enabled: bool,
    installed: bool,
    scanned: bool,
    scan: Option<SessionScan>,
}

#[derive(Serialize)]
pub(crate) struct SessionTools {
    scanned: bool,
    tools: Vec<SessionTool>,
}

fn snapshot(settings: &CollectorSettings, scans: &SessionScanHistory, installed: &[&str]) -> SessionTools {
    SessionTools {
        scanned: scans.full_scan,
        tools: SOURCES
            .iter()
            .map(|&source| SessionTool {
                source,
                enabled: settings.session_enabled(source),
                installed: installed.contains(&source),
                scanned: settings.session_enabled(source) && scans.tools.contains_key(source),
                scan: scans.get(source),
            })
            .collect(),
    }
}

async fn installed_tools() -> Vec<&'static str> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(windows_installed_tools).await.unwrap_or_default()
    }
    #[cfg(not(windows))]
    Vec::new()
}

#[cfg(windows)]
fn windows_installed_tools() -> Vec<&'static str> {
    use std::{env, path::PathBuf};
    let path = env::var_os("PATH").unwrap_or_default();
    let paths: Vec<_> = env::split_paths(&path).filter(|path| path.is_absolute()).collect();
    let program_roots: Vec<_> = ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"].into_iter()
        .filter_map(env::var_os).flat_map(|root| {
            let root = PathBuf::from(root);
            [root.join("Programs"), root]
        }).collect();
    let tools: &[(&str, &[&str], &[&str])] = &[
        ("codex.session", &["codex.exe", "codex.cmd"], &[r"Codex\Codex.exe"]),
        ("antigravity.session", &["antigravity.exe", "agy.cmd"], &[r"Antigravity\Antigravity.exe"]),
        ("t3_code.session", &["T3 Code.exe", "T3 Code (Nightly).exe"], &[r"T3 Code\T3 Code.exe", r"T3 Code (Nightly)\T3 Code (Nightly).exe"]),
        ("opencode.session", &["opencode.exe", "opencode.cmd"], &[r"OpenCode\OpenCode.exe"]),
        ("codebuddy.session", &["codebuddy.exe", "codebuddy.cmd"], &[r"CodeBuddy\CodeBuddy.exe"]),
        ("workbuddy.session", &["workbuddy.exe"], &[r"WorkBuddy\WorkBuddy.exe"]),
        ("copilot_cli.session", &["copilot.exe", "copilot.cmd"], &[]),
        ("droid.session", &["droid.exe", "droid.cmd"], &[]),
        ("qwen_code.session", &["qwen.exe", "qwen.cmd"], &[]),
        ("gemini_cli.session", &["gemini.exe", "gemini.cmd"], &[]),
        ("qwenwork.session", &["qwenwork.exe"], &[r"QwenWork\QwenWork.exe"]),
        ("doubaowork.session", &["doubaowork.exe"], &[r"DoubaoWork\DoubaoWork.exe"]),
        ("trae.session", &["trae.exe"], &[r"Trae\Trae.exe", r"Trae CN\Trae CN.exe"]),
        ("cursor.session", &["cursor.exe", "cursor.cmd"], &[r"Cursor\Cursor.exe", r"cursor\Cursor.exe"]),
        ("vscode_copilot.session", &["code.exe", "code.cmd"], &[r"Microsoft VS Code\Code.exe"]),
    ];
    // Claude Desktop shares its executable name with Claude Code. Only the scan identifies Claude Code.
    tools.iter().filter_map(|&(source, commands, installs)| {
        let found = commands.iter().any(|command| paths.iter().any(|dir| dir.join(command).is_file()))
            || installs.iter().any(|exe| program_roots.iter().any(|dir| dir.join(exe).is_file()));
        found.then_some(source)
    }).collect()
}

#[tauri::command]
pub(crate) async fn session_tools(
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<SessionTools, String> {
    let installed = installed_tools().await;
    let _serial = state.settings_write_lock.lock().await;
    let settings = state.settings.read().await;
    Ok(snapshot(
        &settings,
        &state.plugins.session_scans().await,
        &installed,
    ))
}

#[tauri::command]
pub(crate) async fn set_session_tool_enabled(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    source: String,
    enabled: bool,
) -> Result<SessionTools, String> {
    if !SOURCES.contains(&source.as_str()) {
        return Err("unknown session source".to_owned());
    }
    let installed = installed_tools().await;
    let _serial = state.settings_write_lock.lock().await;
    let mut settings = state.settings.write().await;
    let mut updated = settings.clone();
    let now = chrono::Utc::now().timestamp_millis().max(0) as u64;
    if updated.set_session_enabled(&source, enabled, now) {
        save_collector_settings(&state.paths.data_dir, &updated)
            .map_err(|err| format!("failed to save settings: {err}"))?;
        *settings = updated;
        let app_for_refresh = app.clone();
        state
            .plugins
            .session_setting_changed(
                &source,
                enabled,
                Arc::new(move || {
                    emit_status_changed(&app_for_refresh);
                }),
            )
            .await;
        emit_status_changed(&app);
    }
    Ok(snapshot(
        &settings,
        &state.plugins.session_scans().await,
        &installed,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_tool_import_keeps_off_periods_and_does_not_modify_preferences() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../../schema/fixtures/session-source.json")).unwrap();
        let mut settings = CollectorSettings {
            session_pauses: serde_json::from_value(sample["pauses"].clone()).unwrap(),
            ..Default::default()
        };
        let source = sample["source"].as_str().unwrap();
        let scoped = import_pauses(&settings, source).unwrap();
        for &tool in SOURCES {
            if tool == source {
                assert_eq!(scoped[tool], settings.session_pauses[tool]);
            } else {
                assert_eq!(scoped[tool], vec![0]);
            }
        }
        for blocked in sample["blocked"].as_array().unwrap() {
            assert!(import_pauses(&settings, blocked.as_str().unwrap()).is_none());
        }
        assert_eq!(serde_json::to_value(&settings.session_pauses).unwrap(), sample["pauses"]);
        settings.agent_sessions = false;
        assert!(import_pauses(&settings, source).is_none());
    }

    #[test]
    fn state_reports_order_enabled_and_unscanned_sources() {
        let mut settings = CollectorSettings::default();
        settings.set_session_enabled("codex.session", false, 80);
        let mut scans = SessionScanHistory::default();
        assert!(!snapshot(&settings, &scans, &[]).scanned);
        scans.record(&BTreeMap::from([("claude_code.session".into(), SessionScan::Found)]), None);
        let state = snapshot(&settings, &scans, &["cursor.session"]);
        assert!(state.scanned);
        assert_eq!(
            state
                .tools
                .iter()
                .map(|tool| tool.source)
                .collect::<Vec<_>>(),
            SOURCES
        );
        assert_eq!(state.tools[0].scan, Some(SessionScan::Found));
        assert!(!state.tools[1].enabled);
        assert_eq!(state.tools[1].scan, None);
        assert!(state.tools.iter().any(|tool| tool.source == "cursor.session" && tool.installed && tool.scan.is_none()));
        assert!(!state.tools[1].scanned);
    }

    #[test]
    fn scoped_scans_survive_another_import_without_marking_other_tools_checked() {
        let sample: serde_json::Value =
            serde_json::from_str(include_str!("../../../schema/fixtures/session-source.json")).unwrap();
        let source = sample["source"].as_str().unwrap();
        let other = sample["otherSource"].as_str().unwrap();
        let unchecked = sample["uncheckedSource"].as_str().unwrap();
        let settings = CollectorSettings::default();
        let mut history = SessionScanHistory::default();
        for status in [SessionScan::Unavailable, SessionScan::Waiting] {
            history.record(&SessionScans::from([(source.into(), status)]), Some(source));
            history.record(&SessionScans::new(), Some(other));
            let state = snapshot(&settings, &history, &[]);
            assert!(!state.scanned);
            let tool = |name: &str| state.tools.iter().find(|tool| tool.source == name).unwrap();
            assert_eq!(tool(source).scan, Some(status));
            assert!(tool(source).scanned);
            assert!(tool(other).scanned && tool(other).scan.is_none());
            assert!(!tool(unchecked).scanned);
        }
        history.forget(source);
        assert_eq!(history.get(source), None);
        history.record(&SessionScans::new(), None);
        let full = snapshot(&settings, &history, &[]);
        assert!(full.scanned && full.tools.iter().all(|tool| tool.scanned));
    }
}
