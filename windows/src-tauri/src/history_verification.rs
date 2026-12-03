use crate::config::AppPaths;
use crate::hub_supervisor::configure_no_window;
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, process::Stdio, sync::Arc};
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
