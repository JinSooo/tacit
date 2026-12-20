use crate::config::{save_collector_settings, CollectorSettings};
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

#[derive(Serialize)]
struct SessionTool {
    source: &'static str,
    enabled: bool,
    installed: bool,
    scan: Option<SessionScan>,
}

#[derive(Serialize)]
pub(crate) struct SessionTools {
    scanned: bool,
    tools: Vec<SessionTool>,
}

fn snapshot(settings: &CollectorSettings, scans: Option<&SessionScans>, installed: &[&str]) -> SessionTools {
    SessionTools {
        scanned: scans.is_some(),
        tools: SOURCES
            .iter()
            .map(|&source| SessionTool {
                source,
                enabled: settings.session_enabled(source),
                installed: installed.contains(&source),
                scan: scans.and_then(|scans| scans.get(source).copied()),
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
        state.plugins.session_scans().await.as_ref(),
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
        state.plugins.session_scans().await.as_ref(),
        &installed,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_reports_order_enabled_and_unscanned_sources() {
        let mut settings = CollectorSettings::default();
        settings.set_session_enabled("codex.session", false, 80);
        let scans = BTreeMap::from([("claude_code.session".into(), SessionScan::Found)]);
        let state = snapshot(&settings, Some(&scans), &["cursor.session"]);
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
        assert!(!snapshot(&settings, None, &[]).scanned);
    }
}
