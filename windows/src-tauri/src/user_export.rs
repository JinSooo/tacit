//! All text records as plain files, and back again (`bun hub/src/cli.ts export | import`, as on the Mac).

use crate::history_verification::{pick, PickText, Picked};
use crate::hub_supervisor::configure_no_window;
use crate::AppState;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{process::Stdio, sync::Arc};
use tauri::{State, WebviewWindow};
use tokio::process::Command;

#[derive(Deserialize)]
struct ExportReceipt {
    path: String,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct ImportReceipt {
    imported: u64,
    skipped: u64,
    rejected: u64,
}

/// Choosing the folder is the confirmation, so the dialog itself explains what happens and carries the only option.
#[tauri::command]
pub(crate) async fn settings_pick_folder(window: WebviewWindow, text: PickText) -> Result<Option<Picked>, &'static str> {
    pick(window, true, text).await
}

#[tauri::command]
pub(crate) async fn settings_export_records(
    state: State<'_, Arc<AppState>>,
    folder: String,
    include_private: bool,
) -> Result<(), &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "export_failed")?;
    let mut args = vec!["export", "--out", &folder];
    if include_private {
        args.push("--include-private");
    }
    let receipt: ExportReceipt = receipt(run(&state, &args).await?, export_error)?;
    // The records are saved even when the folder cannot be shown.
    let _ = crate::hub_api::open_folder(std::path::Path::new(&receipt.path));
    Ok(())
}

/// Records that exist already or were deleted are skipped by the command itself.
#[tauri::command]
pub(crate) async fn settings_import_records(
    state: State<'_, Arc<AppState>>,
    folder: String,
) -> Result<ImportReceipt, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "import_failed")?;
    receipt(run(&state, &["import", &folder]).await?, import_error)
}

async fn run(state: &AppState, args: &[&str]) -> Result<std::process::Output, &'static str> {
    let paths = &state.paths;
    let mut command = Command::new(&paths.bun_exe);
    configure_no_window(&mut command);
    command
        .arg("--no-install")
        .arg(paths.hub_cli())
        .args(args)
        .arg("--data-dir")
        .arg(&paths.data_dir)
        .current_dir(&paths.runtime_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Days in the files match this computer's timeline, even when the background service has a fixed zone.
    if let Some(zone) = crate::system_timezone::current() {
        command.env("TZ", zone);
    }
    command.output().await.map_err(|_| "unavailable")
}

/// Warnings may share the output with the receipt, which is always the last JSON line.
fn receipt<T: DeserializeOwned>(
    output: std::process::Output,
    reason: fn(&str) -> &'static str,
) -> Result<T, &'static str> {
    if output.status.success() {
        let lines = String::from_utf8_lossy(&output.stdout);
        if let Some(receipt) = lines.lines().rev().find_map(|line| serde_json::from_str(line.trim()).ok()) {
            return Ok(receipt);
        }
    }
    Err(reason(&String::from_utf8_lossy(&output.stderr)))
}

fn export_error(stderr: &str) -> &'static str {
    ["export_records_changed", "export_folder_exists"].into_iter().find(|code| stderr.contains(code)).unwrap_or("export_failed")
}

/// Every problem with the format, a checksum or the manifest has an `import_` code.
fn import_error(stderr: &str) -> &'static str {
    if stderr.contains("(import_") { "import_invalid" } else { "import_failed" }
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;

    fn output(code: i32, stdout: &str, stderr: &str) -> std::process::Output {
        std::process::Output { status: ExitStatusExt::from_raw(code << 8), stdout: stdout.into(), stderr: stderr.into() }
    }

    #[test]
    fn the_receipt_is_the_last_json_line() {
        let done = output(0, "{\"imported\":1}\nnote\n{\"imported\":5,\"skipped\":2,\"rejected\":0}\n", "");
        assert_eq!(receipt::<ImportReceipt>(done, import_error), Ok(ImportReceipt { imported: 5, skipped: 2, rejected: 0 }));
    }

    #[test]
    fn a_failure_says_which_kind_it_was() {
        let failed = |stderr: &str, reason| receipt::<ImportReceipt>(output(1, "", stderr), reason);
        assert_eq!(failed("Records changed (export_records_changed)", export_error), Err("export_records_changed"));
        assert_eq!(failed("Already there (export_folder_exists)", export_error), Err("export_folder_exists"));
        assert_eq!(failed("disk full", export_error), Err("export_failed"));
        assert_eq!(failed("Damaged (import_checksum_mismatch)", import_error), Err("import_invalid"));
        assert_eq!(failed("locked", import_error), Err("import_failed"));
        assert_eq!(receipt::<ImportReceipt>(output(0, "done", ""), import_error), Err("import_failed"));
    }
}
