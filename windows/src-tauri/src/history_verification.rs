use crate::config::AppPaths;
use crate::hub_supervisor::configure_no_window;
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::{fs, path::{Path, PathBuf}, process::Stdio, sync::{Arc, atomic::Ordering}};
use tauri::{State, WebviewWindow};
use tokio::{io::AsyncWriteExt, process::Command, time::{timeout, Duration}};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BackupKeyFormat {
    Database,
    Sealed,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct VerificationRequest {
    file: String,
    format: BackupKeyFormat,
    secret: String,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum VerificationResult {
    Ok {
        count: u64,
        first: Option<String>,
        last: Option<String>,
    },
    LiveDatabase,
    Incomplete,
    NotHistory,
    MissingSecrets,
    InvalidKey,
    WrongKey,
    RootOrSecrets,
    Unreadable,
    Unavailable,
}

#[tauri::command]
pub(crate) async fn settings_pick_history_backup(
    #[allow(unused_variables)] window: WebviewWindow,
) -> Result<Option<String>, &'static str> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|_| "unavailable")?.0 as usize;
        tauri::async_runtime::spawn_blocking(move || pick_local_path(owner, false))
            .await
            .map_err(|_| "unavailable")?
    }
    #[cfg(not(windows))]
    Err("unavailable")
}

#[tauri::command]
pub(crate) async fn settings_pick_backup_destination(
    #[allow(unused_variables)] window: WebviewWindow,
) -> Result<Option<String>, &'static str> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|_| "unavailable")?.0 as usize;
        tauri::async_runtime::spawn_blocking(move || pick_local_path(owner, true))
            .await
            .map_err(|_| "unavailable")?
    }
    #[cfg(not(windows))]
    Err("unavailable")
}

const INITIAL_HISTORY_MARKER: &str = ".initial-history-choice";

pub(crate) fn await_initial_history_choice(data: &Path) -> bool {
    use crate::device::binding::{read_hub_binding, BindingPhase};
    if !read_hub_binding(data).is_ok_and(|binding| binding.phase == BindingPhase::Local) {
        return false;
    }
    let marker = data.join(INITIAL_HISTORY_MARKER);
    if marker.is_file() {
        return true;
    }
    if ["history.db", "app-setup.json"].iter().any(|name| data.join(name).exists()) {
        return false;
    }
    crate::config::atomic_write(&marker, b"pending\n").is_ok()
}

#[tauri::command]
pub(crate) async fn settings_finish_initial_history_choice(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<crate::StatusSnapshot, &'static str> {
    if state.initial_history_choice.load(Ordering::SeqCst) {
        match fs::remove_file(state.paths.data_dir.join(INITIAL_HISTORY_MARKER)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("backup_failed"),
        }
        state.recording_pause.observe(|paused| {
            state.paused.store(paused, Ordering::SeqCst);
            state.initial_history_choice.store(false, Ordering::SeqCst);
            crate::notify_collectors_of_pause(&state, paused);
        });
        crate::emit_status_changed(&app);
    }
    Ok(state.snapshot().await)
}

#[tauri::command]
pub(crate) async fn settings_incremental_backup_status(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    backup_command(&state.paths, "status", &[], None).await
}

#[tauri::command]
pub(crate) async fn settings_save_incremental_backup(
    state: State<'_, Arc<AppState>>,
    parent: Option<String>,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    let args = parent.as_ref().map(|path| ["--output", path.as_str()]);
    backup_command(&state.paths, "save", args.as_ref().map_or(&[], |args| args.as_slice()), None).await
}

#[tauri::command]
pub(crate) async fn settings_list_backup_points(
    state: State<'_, Arc<AppState>>,
    folder: String,
) -> Result<serde_json::Value, &'static str> {
    backup_command(&state.paths, "points", &["--bundle", &folder], None).await
}

#[derive(Deserialize)]
pub(crate) struct RestoreRequest {
    folder: String,
    point: Option<String>,
    format: BackupKeyFormat,
    secret: String,
}

#[tauri::command]
pub(crate) async fn settings_restore_local_backup(
    state: State<'_, Arc<AppState>>,
    request: RestoreRequest,
) -> Result<serde_json::Value, &'static str> {
    // Keep the switch and shutdown lifecycle under native control, even if the dialog is closed.
    let state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
        let mut secret = request.secret.into_bytes();
        if secret.is_empty() || secret.len() > 4096 {
            secret.fill(0);
            return Err("backup_key_invalid");
        }
        let kind = match request.format {
            BackupKeyFormat::Database => "database",
            BackupKeyFormat::Sealed => "sealed",
        };
        let mut args = vec!["--bundle", &request.folder, "--format", kind, "--key-stdin"];
        if let Some(point) = &request.point {
            args.extend(["--point", point.as_str()]);
        }
        state.hub.stop_for_remote().await;
        let response = backup_command(&state.paths, "restore-local", &args, Some(secret)).await;
        let mut ready = state.hub.ready_port_rx();
        state.hub.resume_local().await;
        let restarted = timeout(Duration::from_secs(60), ready.wait_for(|port| port.is_some())).await;
        if response.is_ok() && !matches!(restarted, Ok(Ok(_))) {
            return Err("backup_restart_failed");
        }
        response
    })
    .await
    .map_err(|_| "backup_failed")?
}

async fn backup_command(
    paths: &AppPaths,
    action: &str,
    args: &[&str],
    secret: Option<Vec<u8>>,
) -> Result<serde_json::Value, &'static str> {
    let mut input = secret.unwrap_or_default();
    let mut command = Command::new(&paths.bun_exe);
    configure_no_window(&mut command);
    command.arg("--no-install").arg(paths.hub_cli())
        .args(["backup", action, "--data-dir"])
        .arg(&paths.data_dir).args(args)
        .current_dir(&paths.runtime_dir)
        .stdin(if input.is_empty() { Stdio::null() } else { Stdio::piped() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = command.spawn();
    let Ok(mut child) = child else {
        input.fill(0);
        return Err("backup_failed");
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(&input).await;
    }
    input.fill(0);
    let result = child.wait_with_output().await.map_err(|_| "backup_failed")?;
    if !result.status.success() {
        let stderr = String::from_utf8_lossy(&result.stderr);
        for code in [
            "backup_target_not_empty", "backup_key_invalid", "backup_database_in_use",
            "backup_destination_unavailable", "backup_destination_other_library",
            "backup_source_sidecar", "backup_file_changed", "backup_file_missing",
            "backup_bundle_invalid", "backup_database_invalid", "backup_target_is_source",
            "backup_not_configured", "backup_source_unsafe",
        ] {
            if stderr.contains(code) { return Err(code); }
        }
        return Err("backup_failed");
    }
    serde_json::from_slice(&result.stdout).map_err(|_| "backup_failed")
}

#[derive(Serialize)]
pub(crate) struct BackupCreateResult {
    path: String,
    records: u64,
    created_at: String,
}

#[tauri::command]
pub(crate) async fn settings_create_backup(
    state: State<'_, Arc<AppState>>,
    parent: String,
) -> Result<BackupCreateResult, &'static str> {
    let parent = PathBuf::from(parent);
    if !parent.is_absolute() || !parent.is_dir() {
        return Err("backup_output_invalid");
    }
    let output = parent.join(format!("tacit-backup-{}", chrono::Local::now().format("%Y%m%d-%H%M%S")));
    if output.exists() {
        return Err("backup_bundle_exists");
    }
    let paths = &state.paths;
    let mut command = Command::new(&paths.bun_exe);
    configure_no_window(&mut command);
    command
        .arg("--no-install")
        .arg(paths.hub_cli())
        .args(["backup", "create", "--data-dir"])
        .arg(&paths.data_dir)
        .args(["--output"])
        .arg(&output)
        .current_dir(&paths.runtime_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = command.spawn().map_err(|_| "backup_unavailable")?;
    let result = timeout(Duration::from_secs(300), child.wait_with_output())
        .await
        .map_err(|_| "backup_timeout")?
        .map_err(|_| "backup_failed")?;
    if !result.status.success() {
        let stderr = String::from_utf8_lossy(&result.stderr);
        for code in ["backup_output_invalid", "backup_bundle_exists", "backup_file_changed"] {
            if stderr.contains(code) { return Err(code); }
        }
        return Err("backup_failed");
    }
    let manifest: serde_json::Value = serde_json::from_slice(&result.stdout).map_err(|_| "backup_failed")?;
    let database = manifest.get("database").ok_or("backup_failed")?;
    let records = database.get("records").and_then(serde_json::Value::as_u64).ok_or("backup_failed")?;
    let created_at = manifest.get("created_at").and_then(serde_json::Value::as_str).ok_or("backup_failed")?;
    Ok(BackupCreateResult { path: output.to_string_lossy().into_owned(), records, created_at: created_at.to_owned() })
}

#[cfg(windows)]
pub(crate) fn pick_local_path(owner: usize, directory: bool) -> Result<Option<String>, &'static str> {
    use windows::Win32::{
        Foundation::{ERROR_CANCELLED, HWND},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            FileOpenDialog, IFileOpenDialog, FOS_DONTADDTORECENT, FOS_FILEMUSTEXIST,
            FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PICKFOLDERS, FOS_PATHMUSTEXIST, SIGDN_FILESYSPATH,
        },
    };
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|_| "unavailable")?;
        let _apartment = Apartment;
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|_| "unavailable")?;
        dialog
            .SetOptions(
                FOS_FORCEFILESYSTEM
                    | if directory { FOS_PICKFOLDERS } else { FOS_FILEMUSTEXIST }
                    | FOS_PATHMUSTEXIST
                    | FOS_DONTADDTORECENT
                    | FOS_NOCHANGEDIR,
            )
            .map_err(|_| "unavailable")?;
        if let Err(error) = dialog.Show(HWND(owner as *mut _)) {
            return if error.code() == windows_core::HRESULT::from_win32(ERROR_CANCELLED.0) {
                Ok(None)
            } else {
                Err("unavailable")
            };
        }
        let name = dialog
            .GetResult()
            .and_then(|item| item.GetDisplayName(SIGDN_FILESYSPATH))
            .map_err(|_| "unavailable")?;
        let path = name.to_string();
        CoTaskMemFree(Some(name.0.cast()));
        path.map(Some).map_err(|_| "unavailable")
    }
}

#[tauri::command]
pub(crate) async fn settings_verify_history_backup(
    state: State<'_, Arc<AppState>>,
    request: VerificationRequest,
) -> Result<VerificationResult, &'static str> {
    verify(&state.paths, request).await
}

async fn verify(
    paths: &AppPaths,
    request: VerificationRequest,
) -> Result<VerificationResult, &'static str> {
    let mut payload = serde_json::to_vec(&request).map_err(|_| "unavailable")?;
    drop(request);
    if payload.len() > 32_768 {
        payload.fill(0);
        return Ok(VerificationResult::InvalidKey);
    }
    let mut command = Command::new(&paths.bun_exe);
    configure_no_window(&mut command);
    command
        .arg("--no-install")
        .arg(paths.hub_cli())
        .arg("history-verify")
        .current_dir(&paths.runtime_dir)
        .env("RA_DATA_DIR", &paths.data_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = command.spawn() else {
        payload.fill(0);
        return Err("unavailable");
    };
    let mut input = child.stdin.take().expect("stdin was piped");
    let wrote = input.write_all(&payload).await;
    payload.fill(0);
    drop(input);
    // The worker owns its temporary files. Let it finish and clean up even if the sheet closes.
    let output = child.wait_with_output().await.map_err(|_| "unavailable")?;
    if !output.status.success() || wrote.is_err() {
        return Err("unavailable");
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "unavailable")
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{env, fs, path::PathBuf};

    #[test]
    fn first_history_choice_survives_preparation_and_skips_an_upgrade() {
        let root = tempfile::tempdir().unwrap();
        let fresh = root.path().join("fresh");
        assert!(await_initial_history_choice(&fresh));
        fs::write(fresh.join("history.db"), b"").unwrap();
        assert!(await_initial_history_choice(&fresh));
        fs::remove_file(fresh.join(INITIAL_HISTORY_MARKER)).unwrap();
        assert!(!await_initial_history_choice(&fresh));
        let upgraded = root.path().join("upgraded");
        fs::create_dir(&upgraded).unwrap();
        fs::write(upgraded.join("app-setup.json"), b"{}").unwrap();
        assert!(!await_initial_history_choice(&upgraded));
    }

    #[tokio::test]
    async fn history_verification_through_windows_process_bridge() {
        let Some(bun) = env::var_os("TACIT_TEST_BUN") else {
            return;
        };
        let folder = tempfile::tempdir().unwrap();
        let repository = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let paths = AppPaths {
            data_dir: folder.path().join("active"),
            runtime_dir: repository.clone(),
            bun_exe: bun.into(),
        };
        let status = Command::new(&paths.bun_exe)
            .arg(repository.join("hub/test/fixtures/history-verification.ts"))
            .arg(folder.path())
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let offline = folder.path().join("offline");
        let backup = offline.join("history.db");
        let live = paths.data_dir.join("history.db");
        let secrets = offline.join("secrets.enc");
        let current_key_store = paths.data_dir.join("master-key.dpapi");
        let files = [&backup, &live, &secrets, &current_key_store];
        let before = files.map(|file| fs::read(file).unwrap());
        let request = |file: &std::path::Path, root: &str| VerificationRequest {
            file: file.to_str().unwrap().to_owned(),
            format: BackupKeyFormat::Sealed,
            secret: root.repeat(32),
        };
        match verify(&paths, request(&backup, "34")).await.unwrap() {
            VerificationResult::Ok { count, first, last } => {
                assert_eq!(count, 2);
                assert_eq!(first.as_deref(), Some("2026-10-03T03:00:00.000Z"));
                assert_eq!(last.as_deref(), Some("2026-10-05T03:00:00.000Z"));
            }
            _ => panic!("sealed offline backup failed verification"),
        }
        assert!(matches!(
            verify(&paths, request(&backup, "88")).await.unwrap(),
            VerificationResult::RootOrSecrets
        ));
        assert!(matches!(
            verify(&paths, request(&offline.join("truncated.db"), "34"))
                .await
                .unwrap(),
            VerificationResult::Incomplete
        ));
        assert!(matches!(
            verify(&paths, request(&live, "34")).await.unwrap(),
            VerificationResult::LiveDatabase
        ));
        assert_eq!(before, files.map(|file| fs::read(file).unwrap()));
        assert!(!offline.join("master-key.dpapi").exists());
    }
}
