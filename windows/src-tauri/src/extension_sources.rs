use crate::{
    capture_state::Observation,
    config::AppPaths,
    emit_status_changed,
    hub_supervisor::configure_no_window,
    locale::Lang,
    operation_trace::{Journal, Scope},
    plugins::{plugin_failure_message, PluginRunner},
    window::SourceRun,
    AppState, StatusSnapshot,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, sync::Arc, time::Duration};
use tauri::{AppHandle, State, WebviewWindow};
use tokio::{io::AsyncWriteExt, process::Command};

#[derive(Deserialize)]
pub(crate) struct InstalledExtension {
    manifest: ManifestName,
    #[serde(default)]
    pub enabled: bool,
    revision: Option<String>,
}

#[derive(Deserialize)]
struct ManifestName {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ExtensionSource {
    id: String,
    name: String,
    enabled: bool,
    description: String,
    origin: &'static str,
    #[serde(flatten)]
    run: SourceRun,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ExtensionSources {
    available: bool,
    items: Vec<ExtensionSource>,
}

pub(crate) fn extension_id(id: &str) -> bool {
    id.strip_prefix("ext-").is_some_and(|base| {
        let mut chars = base.bytes();
        (1..=49).contains(&base.len())
            && chars
                .next()
                .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && chars.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

pub(crate) async fn installed(data: &Path, id: &str) -> Option<InstalledExtension> {
    if !extension_id(id) {
        return None;
    }
    let file = data.join("extensions").join(id).join("installed.json");
    let plugin: InstalledExtension =
        serde_json::from_slice(&tokio::fs::read(file).await.ok()?).ok()?;
    (plugin.manifest.id == id).then_some(plugin)
}

pub(crate) async fn installed_ids(data: &Path) -> Vec<String> {
    let mut ids = Vec::new();
    if let Ok(mut dir) = tokio::fs::read_dir(data.join("extensions")).await {
        while let Ok(Some(entry)) = dir.next_entry().await {
            if let Ok(id) = entry.file_name().into_string() {
                if extension_id(&id) {
                    ids.push(id);
                }
            }
        }
    }
    ids.sort();
    ids
}

async fn observe_saved_source(paths: &AppPaths, journal: &Journal, id: &str, previous: Option<bool>) {
    let Some(scope) = Scope::current(&paths.data_dir) else {
        return;
    };
    if let Some(plugin) = installed(&paths.data_dir, id).await {
        if previous != Some(plugin.enabled) {
            let at_ms = Utc::now().timestamp_millis();
            journal.observe_capture(
                &scope,
                [
                    (at_ms, Observation::ExtensionSource(id, plugin.enabled)),
                    (at_ms, Observation::ExtensionPermission(id)),
                ],
            );
        }
    }
}

pub(crate) async fn snapshot(state: &AppState) -> ExtensionSources {
    let mut items = Vec::new();
    for id in installed_ids(&state.paths.data_dir).await {
        if let Some(plugin) = installed(&state.paths.data_dir, &id).await {
            let mut run = SourceRun::from(state.plugins.status(&id).await);
            run.localize(state.current_lang());
            items.push(ExtensionSource {
                id,
                name: plugin.manifest.name,
                enabled: plugin.enabled,
                description: plugin.manifest.description,
                origin: if plugin.revision.is_some() { "git" } else { "local" },
                run,
            });
        }
    }
    let available = state.paths.runtime_components_available()
        && state
            .paths
            .runtime_dir
            .join("hub/src/windows-plugin-vm.ts")
            .is_file();
    ExtensionSources { available, items }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(crate) enum Request {
    Get {
        id: String,
    },
    Prepare {
        source: String,
        id: Option<String>,
    },
    Install {
        id: String,
        ticket: String,
        values: Value,
    },
    Configure {
        id: String,
        values: Value,
    },
    Enable {
        id: String,
        enabled: bool,
    },
    Uninstall {
        id: String,
        #[serde(rename = "deleteRecords")]
        delete_records: bool,
    },
    Discard {
        ticket: String,
    },
}

async fn management(
    paths: &AppPaths,
    lang: Lang,
    mut request: Value,
    delete_port: Option<u16>,
) -> Result<Value, String> {
    if !paths.runtime_components_available() {
        return Err("install_folder_missing".into());
    }
    if let Some(port) = delete_port {
        request["hub"] = json!(format!("http://127.0.0.1:{port}"));
    }
    let mut command = Command::new(&paths.bun_exe);
    command
        .arg(paths.hub_cli())
        .arg("plugins")
        .current_dir(&paths.runtime_dir)
        .env("RA_DATA_DIR", &paths.data_dir)
        .env(
            "RA_WINDOWS_PLUGIN_BROKER",
            std::env::current_exe().map_err(|_| "plugin_unavailable")?,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    configure_no_window(&mut command);
    let mut child = command.spawn().map_err(|_| "plugin_unavailable")?;
    let mut stdin = child.stdin.take().ok_or("plugin_unavailable")?;
    stdin
        .write_all(request.to_string().as_bytes())
        .await
        .map_err(|_| "plugin_unavailable")?;
    drop(stdin);
    let result = tokio::time::timeout(Duration::from_secs(300), child.wait_with_output())
        .await
        .map_err(|_| "plugin_unavailable")?
        .map_err(|_| "plugin_unavailable")?;
    let response: Value =
        serde_json::from_slice(&result.stdout).map_err(|_| "plugin_unavailable")?;
    if response.get("code").and_then(Value::as_str) == Some("sandbox") {
        return Err(plugin_failure_message(Some("sandbox"), lang));
    }
    if !result.status.success() && response.get("error").is_none() {
        return Err("plugin_unavailable".into());
    }
    Ok(response)
}

fn check(response: Value) -> Result<Value, String> {
    if let Some(error) = response.get("error").and_then(Value::as_str) {
        return Err(error.to_string());
    }
    Ok(response)
}

#[tauri::command]
pub(crate) async fn extension_pick_path(
    state: State<'_, Arc<AppState>>,
    #[allow(unused_variables)] window: WebviewWindow,
    directory: bool,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    let selected = {
        let owner = window.hwnd().map_err(|_| "plugin_unavailable")?.0 as usize;
        tauri::async_runtime::spawn_blocking(move || {
            crate::history_verification::pick_local_path(owner, directory)
        })
        .await
        .map_err(|_| "plugin_unavailable")??
    };
    #[cfg(not(windows))]
    let selected: Option<String> = None;
    let Some(source) = selected else {
        return Ok(None);
    };
    let result = check(
        management(
            &state.paths,
            state.current_lang(),
            json!({"action": "inspect", "source": source, "directory": directory}),
            None,
        )
        .await?,
    )?;
    Ok(Some(
        result
            .get("path")
            .and_then(Value::as_str)
            .ok_or("plugin_unavailable")?
            .into(),
    ))
}

#[tauri::command]
pub(crate) async fn extension_manage(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: Request,
) -> Result<Value, String> {
    if let Request::Prepare { source, id: None } = &request {
        if !Path::new(source).is_absolute() {
            return Err("plugin_unavailable".into());
        }
    }
    let _management = state.plugins.extension_management.lock().await;
    let id = match &request {
        Request::Get { id }
        | Request::Install { id, .. }
        | Request::Configure { id, .. }
        | Request::Enable { id, .. }
        | Request::Uninstall { id, .. } => Some(id.as_str()),
        Request::Prepare { id, .. } => id.as_deref(),
        Request::Discard { .. } => None,
    };
    if id.is_some_and(|id| !extension_id(id)) {
        return Err("plugin_unavailable".into());
    }

    // The binding cannot switch away from the local database during a permanent deletion.
    let mut delete_guard = None;
    let delete_port = if matches!(
        &request,
        Request::Uninstall {
            delete_records: true,
            ..
        }
    ) {
        delete_guard = Some(state.remote.local_maintenance_guard().await?);
        Some(state.hub.ready_port().ok_or("background_unavailable")?)
    } else {
        None
    };

    let response = manage_source(
        &state.plugins,
        &state.paths,
        &state.uploader.journal,
        state.current_lang(),
        &request,
        id,
        delete_port,
        || emit_status_changed(&app),
    )
    .await;
    drop(delete_guard);
    emit_status_changed(&app);
    response
}

async fn manage_source(
    plugins: &PluginRunner,
    paths: &AppPaths,
    journal: &Journal,
    lang: Lang,
    request: &Request,
    id: Option<&str>,
    delete_port: Option<u16>,
    on_change: impl Fn(),
) -> Result<Value, String> {
    let mut run_guard = None;
    let mut previous = None;
    let changes_source = matches!(
        request,
        Request::Enable { .. } | Request::Install { .. } | Request::Configure { .. }
    );
    if let Some(id) = id {
        let uninstall = matches!(request, Request::Uninstall { .. });
        if uninstall || changes_source {
            previous = installed(&paths.data_dir, id).await.map(|plugin| plugin.enabled);
        }
        if uninstall && previous.is_some() {
            check(
                management(
                    paths,
                    lang,
                    json!({ "action": "enable", "id": id, "enabled": false }),
                    None,
                )
                .await?,
            )?;
            observe_saved_source(paths, journal, id, previous).await;
            on_change();
            plugins.cancel_plugin(id);
        }
        // Wait for the old run to finish before replacing its snapshot. The installer
        // commits the new disabled version only after validation; a failed update
        // leaves the old version enabled and its checkpoint intact.
        if uninstall || matches!(request, Request::Install { .. } | Request::Configure { .. }) {
            run_guard = Some(plugins.extension_run_lock(id).lock_owned().await);
        }
    }

    let response = management(
        paths,
        lang,
        serde_json::to_value(request).map_err(|_| "plugin_unavailable")?,
        delete_port,
    )
    .await
    .and_then(check);
    if let (Ok(_), Some(id)) = (&response, id) {
        if changes_source {
            observe_saved_source(paths, journal, id, previous).await;
        }
        match request {
            Request::Enable { enabled: false, .. } => {
                plugins.cancel_plugin(id);
                let _stopped = plugins.extension_run_lock(id).lock_owned().await;
            }
            Request::Uninstall { .. } | Request::Install { .. } => {
                plugins.clear_extension_status(id).await;
            }
            _ => {}
        }
    }
    drop(run_guard);
    response
}

#[tauri::command]
pub(crate) async fn extension_run(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<StatusSnapshot, String> {
    use crate::plugins::{RunResult, RunSkipReason};
    if !extension_id(&id) {
        return Err("plugin_unavailable".into());
    }
    let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
    match state
        .plugins
        .run_with_skip_reason(&id, None, false, &on_change)
        .await
    {
        Ok(RunResult::Done | RunResult::Failed) | Err(RunSkipReason::Busy) => {
            Ok(state.snapshot().await)
        }
        Err(RunSkipReason::BackendUnavailable) => Err("background_unavailable".into()),
        Ok(RunResult::Cancelled | RunResult::Skipped) | Err(RunSkipReason::Inactive) => {
            Err("source_inactive".into())
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::config::CollectorSettings;
    use crate::operation_trace::test_support::{events, local_files};
    use std::{fs, sync::atomic::AtomicBool};
    use tokio::sync::{watch, RwLock};

    #[tokio::test]
    async fn rejected_update_waits_for_active_run_and_preserves_enabled_plugin() {
        let data = tempfile::tempdir().unwrap();
        local_files(data.path());
        let id = "ext-paper-kite";
        let paths = AppPaths {
            data_dir: data.path().into(),
            runtime_dir: data.path().join("runtime"),
            bun_exe: data.path().join("runtime/fakebun.cmd"),
        };
        let installed_file = data
            .path()
            .join("extensions")
            .join(id)
            .join("installed.json");
        let cursor = data.path().join("plugins").join(id).join("state.json");
        fs::create_dir_all(installed_file.parent().unwrap()).unwrap();
        fs::create_dir_all(cursor.parent().unwrap()).unwrap();
        // A complete installation: plugin management needs the backend's command line next to Bun.
        fs::create_dir_all(paths.hub_cli().parent().unwrap()).unwrap();
        fs::write(paths.hub_cli(), "").unwrap();
        let old = json!({ "manifest": { "id": id, "name": "Paper Kite", "version": "1" }, "enabled": true });
        fs::write(&installed_file, old.to_string()).unwrap();
        fs::write(&cursor, r#"{"position":42}"#).unwrap();
        fs::write(
            &paths.bun_exe,
            "@powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"%~dp0fake-manager.ps1\"\r\n",
        )
        .unwrap();
        fs::write(
            paths.runtime_dir.join("fake-manager.ps1"),
            r#"
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($request.action -eq 'enable') {
    $file = Join-Path $env:RA_DATA_DIR 'extensions/ext-paper-kite/installed.json'
    $old = Get-Content -Raw $file | ConvertFrom-Json
    $old.enabled = $request.enabled
    $old | ConvertTo-Json -Compress | Set-Content $file
    [Console]::Write('{}')
} else {
    [Console]::Write('{"error":"Preview expired"}')
    exit 1
}
"#,
        )
        .unwrap();
        let (_port, port_rx) = watch::channel(Some(49363));
        let (_shutdown, shutdown_rx) = watch::channel(false);
        let plugins = PluginRunner::new(
            paths.clone(),
            Lang::En,
            Arc::new(AtomicBool::new(false)),
            Arc::new(RwLock::new(CollectorSettings::default())),
            port_rx,
            shutdown_rx,
        );
        let running = plugins.extension_run_lock(id).lock_owned().await;
        let request = Request::Install {
            id: id.to_owned(),
            ticket: "expired".into(),
            values: json!({}),
        };
        let journal = Journal::new(paths.data_dir.clone());
        let update = manage_source(
            &plugins, &paths, &journal, Lang::En, &request, Some(id), None, || {},
        );
        tokio::pin!(update);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), &mut update)
                .await
                .is_err()
        );
        assert!(installed(data.path(), id).await.unwrap().enabled);
        fs::write(&cursor, r#"{"position":43}"#).unwrap();
        drop(running);

        assert_eq!(update.await, Err("Preview expired".into()));
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&installed_file).unwrap()).unwrap(),
            old
        );
        assert_eq!(fs::read_to_string(cursor).unwrap(), r#"{"position":43}"#);

        for enabled in [false, true, true] {
            let request = Request::Enable {
                id: id.into(),
                enabled,
            };
            manage_source(&plugins, &paths, &journal, Lang::En, &request, Some(id), None, || {})
                .await
                .unwrap();
        }
        let uninstall = Request::Uninstall {
            id: id.into(),
            delete_records: false,
        };
        let response = manage_source(
            &plugins, &paths, &journal, Lang::En, &uninstall, Some(id), None, || {},
        )
        .await;
        assert_eq!(response, Err("Preview expired".into()));
        assert!(!installed(data.path(), id).await.unwrap().enabled);
        let recorded = events(&journal, data.path());
        let recorded = recorded.as_array().unwrap();
        assert_eq!(recorded.len(), 4);
        let source_ref = &recorded[0]["attrs"]["source_ref"];
        for (event, (control, value)) in recorded.iter().zip([
            ("source", "disabled"),
            ("permission", "unknown"),
            ("source", "enabled"),
            ("source", "disabled"),
        ]) {
            assert_eq!(event["attrs"], json!({
                "control": control, "target": "extension", "value": value, "source_ref": source_ref,
            }));
        }
    }
}
