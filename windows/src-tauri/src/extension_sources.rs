use crate::{
    emit_status_changed, hub_supervisor::configure_no_window, plugins::plugin_failure_message,
    window::SourceRun, AppState, StatusSnapshot,
};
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
}

#[derive(Deserialize)]
struct ManifestName {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ExtensionSource {
    id: String,
    name: String,
    enabled: bool,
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
                run,
            });
        }
    }
    let available = state.paths.bun_exe.is_file()
        && state.paths.hub_cli().is_file()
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
    state: &AppState,
    mut request: Value,
    delete_port: Option<u16>,
) -> Result<Value, String> {
    if let Some(port) = delete_port {
        request["hub"] = json!(format!("http://127.0.0.1:{port}"));
    }
    let mut command = Command::new(&state.paths.bun_exe);
    command
        .arg(state.paths.hub_cli())
        .arg("plugins")
        .current_dir(&state.paths.runtime_dir)
        .env("RA_DATA_DIR", &state.paths.data_dir)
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
        return Err(plugin_failure_message(
            Some("sandbox"),
            state.current_lang(),
        ));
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
            &state,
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
        delete_guard = Some(state.remote.local_extension_delete_guard().await?);
        Some(state.hub.ready_port().ok_or("background_unavailable")?)
    } else {
        None
    };

    let mut run_guard = None;
    if let Some(id) = id {
        let disable = matches!(
            &request,
            Request::Install { .. } | Request::Uninstall { .. }
        );
        let turn_off = matches!(&request, Request::Enable { enabled: false, .. });
        if disable && installed(&state.paths.data_dir, id).await.is_some() {
            check(
                management(
                    &state,
                    json!({ "action": "enable", "id": id, "enabled": false }),
                    None,
                )
                .await?,
            )?;
            emit_status_changed(&app);
            state.plugins.cancel_plugin(id);
        }
        if disable || matches!(&request, Request::Configure { .. }) {
            run_guard = Some(state.plugins.extension_run_lock(id).lock_owned().await);
        }
        if turn_off {
            let response = check(
                management(
                    &state,
                    serde_json::to_value(&request).map_err(|_| "plugin_unavailable")?,
                    None,
                )
                .await?,
            )?;
            state.plugins.cancel_plugin(id);
            let _stopped = state.plugins.extension_run_lock(id).lock_owned().await;
            emit_status_changed(&app);
            return Ok(response);
        }
    }

    let response = management(
        &state,
        serde_json::to_value(&request).map_err(|_| "plugin_unavailable")?,
        delete_port,
    )
    .await
    .and_then(check);
    if response.is_ok()
        && matches!(
            &request,
            Request::Uninstall { .. } | Request::Install { .. }
        )
    {
        if let Some(id) = id {
            state.plugins.clear_extension_status(id).await;
        }
    }
    drop(run_guard);
    drop(delete_guard);
    emit_status_changed(&app);
    response
}

#[tauri::command]
pub(crate) async fn extension_run(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<StatusSnapshot, String> {
    use crate::plugins::RunResult;
    if !extension_id(&id) {
        return Err("plugin_unavailable".into());
    }
    let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
    match state
        .plugins
        .run_checked(&id, None, false, &on_change)
        .await
    {
        RunResult::Done | RunResult::Failed => Ok(state.snapshot().await),
        _ => Err("source_inactive".into()),
    }
}
