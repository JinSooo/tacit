use crate::config::AppPaths;
use crate::hub_supervisor::configure_no_window;
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::{fs, path::{Path, PathBuf}, process::Stdio, sync::{Arc, atomic::Ordering}};
use tauri::{State, Window};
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

/// What the system's dialog says beyond the usual, in the language of the window.
#[derive(Default, Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct PickText {
    confirm: Option<String>,
    note: Option<String>,
    option: Option<String>,
    #[serde(skip)]
    backup_file: bool,
}

#[derive(Serialize)]
pub(crate) struct Picked {
    path: String,
    option: bool,
}

pub(crate) async fn pick(
    #[allow(unused_variables)] window: Window,
    #[allow(unused_variables)] directory: bool,
    #[allow(unused_variables)] text: PickText,
) -> Result<Option<Picked>, &'static str> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|_| "unavailable")?.0 as usize;
        tauri::async_runtime::spawn_blocking(move || show_picker(owner, directory, &text))
            .await
            .map_err(|_| "unavailable")?
    }
    #[cfg(not(windows))]
    Err("unavailable")
}

pub(crate) async fn settings_pick_history_backup(window: Window) -> Result<Option<String>, &'static str> {
    Ok(pick(window, false, PickText::default()).await?.map(|picked| picked.path))
}

pub(crate) async fn settings_pick_backup_destination(window: Window) -> Result<Option<String>, &'static str> {
    Ok(pick(window, true, PickText::default()).await?.map(|picked| picked.path))
}

pub(crate) async fn settings_pick_backup_file(window: Window) -> Result<Option<String>, &'static str> {
    let text = PickText { backup_file: true, ..Default::default() };
    let Some(picked) = pick(window, false, text).await? else { return Ok(None) };
    if !Path::new(&picked.path).extension().is_some_and(|ext| ext.eq_ignore_ascii_case("tacit-backup")) {
        return Err("backup_bundle_invalid");
    }
    Ok(Some(picked.path))
}

const INITIAL_HISTORY_MARKER: &str = ".initial-history-choice";

pub(crate) fn await_initial_history_choice(data: &Path) -> Result<bool, ()> {
    use crate::device::binding::{read_hub_binding, BindingPhase};
    let established = crate::config::established_install(data);
    match read_hub_binding(data) {
        Ok(binding) if binding.phase != BindingPhase::Local => return Ok(false),
        Ok(_) => {}
        Err(_) if established => return Ok(false),
        Err(_) => return Err(()),
    }
    let marker = data.join(INITIAL_HISTORY_MARKER);
    match fs::metadata(&marker) {
        Ok(meta) if meta.is_file() => return Ok(true),
        Ok(_) => return Err(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(()),
    }
    if established {
        return Ok(false);
    }
    crate::config::atomic_write(&marker, b"pending\n").map_err(|_| ())?;
    Ok(true)
}

pub(crate) fn retry_initial_history_preparation(lang: crate::locale::Lang) -> bool {
    #[cfg(windows)]
    {
        use std::ptr::null_mut;
        use windows_core::HSTRING;
        use windows_sys::Win32::UI::Controls::{
            TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
            TDF_ALLOW_DIALOG_CANCELLATION, TD_ERROR_ICON,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDCANCEL, IDRETRY, MB_ICONERROR, MB_RETRYCANCEL};
        let title = HSTRING::from(lang.pick("无法准备本机记录", "Couldn't prepare local records"));
        let detail = HSTRING::from(lang.pick(
            "请确认 Tacit 可以写入数据文件夹，再重试。",
            "Make sure Tacit can write to its data folder, then retry.",
        ));
        let retry = HSTRING::from(lang.pick("重试", "Retry"));
        let quit = HSTRING::from(lang.pick("退出", "Quit"));
        let buttons = [
            TASKDIALOG_BUTTON { nButtonID: IDRETRY, pszButtonText: retry.as_ptr() },
            TASKDIALOG_BUTTON { nButtonID: IDCANCEL, pszButtonText: quit.as_ptr() },
        ];
        let config = TASKDIALOGCONFIG {
            cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
            dwFlags: TDF_ALLOW_DIALOG_CANCELLATION,
            pszMainInstruction: title.as_ptr(),
            pszContent: detail.as_ptr(),
            Anonymous1: TASKDIALOGCONFIG_0 { pszMainIcon: TD_ERROR_ICON },
            nDefaultButton: IDRETRY,
            cButtons: buttons.len() as u32,
            pButtons: buttons.as_ptr(),
            // All unused Win32 options are null pointers or zero flags.
            ..unsafe { std::mem::zeroed() }
        };
        let mut selected = IDCANCEL;
        unsafe {
            if TaskDialogIndirect(&config, &mut selected, null_mut(), null_mut()) < 0 {
                selected = MessageBoxW(null_mut(), detail.as_ptr(), title.as_ptr(), MB_ICONERROR | MB_RETRYCANCEL);
            }
        }
        selected == IDRETRY
    }
    #[cfg(not(windows))]
    {
        let _ = lang;
        false
    }
}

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

pub(crate) async fn settings_incremental_backup_status(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    backup_command(&state.paths, "status", &[], None).await
}

fn valid_backup_plan(plan: &str) -> bool {
    plan.len() == 64 && plan.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn archive_request(command: &str, plan: Option<&str>) -> Result<&'static str, &'static str> {
    match (command, plan) {
        ("settings_archive_status", None) => Ok("archive-status"),
        ("settings_archive_enable", Some(id)) if valid_backup_plan(id) => Ok("archive-enable"),
        ("settings_archive_disable", Some(id)) if valid_backup_plan(id) => Ok("archive-disable"),
        ("settings_archive_check", Some(id)) if valid_backup_plan(id) => Ok("archive-check"),
        _ => Err("backup_plan_changed"),
    }
}

// Only the public receipt goes to NSH, never a storage profile or credentials.
#[derive(Deserialize, Serialize)]
pub(crate) struct ArchiveStatus {
    enabled: bool,
    eligible: bool,
    target: String,
    plan: String,
    recordings: u64,
    frames: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checked_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checked: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    issue: Option<String>,
}

pub(crate) async fn settings_archive(
    state: State<'_, Arc<AppState>>,
    command: &str,
    generation: u64,
    plan: Option<String>,
) -> Result<Option<ArchiveStatus>, &'static str> {
    let action = archive_request(command, plan.as_deref())?;
    let state = state.inner().clone();
    // The switch lock must outlive the reader if it closes during a read-back.
    tauri::async_runtime::spawn(async move {
        let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
        if state.remote.live_read_binding().await != Some((generation, false)) {
            return Err("backup_selection_changed");
        }
        let result = if let Some(plan) = plan {
            backup_command(&state.paths, action, &["--plan", &plan], None).await
        } else {
            backup_command(&state.paths, action, &[], None).await
        }?;
        serde_json::from_value(result).map_err(|_| "backup_failed")
    })
    .await
    .map_err(|_| "backup_failed")?
}

const BACKUP_KEEP_RANGE: std::ops::RangeInclusive<u32> = 1..=100_000;

pub(crate) async fn settings_estimate_backup(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    backup_command(&state.paths, "estimate", &[], None).await
}

pub(crate) async fn settings_backup_space(
    state: State<'_, Arc<AppState>>,
    keep: u32,
) -> Result<serde_json::Value, &'static str> {
    if !BACKUP_KEEP_RANGE.contains(&keep) {
        return Err("backup_cleanup_unsafe");
    }
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    backup_command(&state.paths, "space", &["--keep", &keep.to_string()], None).await
}

fn valid_cleanup_plan(keep: u32, plan: &str) -> bool {
    BACKUP_KEEP_RANGE.contains(&keep) && valid_backup_plan(plan)
}

pub(crate) async fn settings_prune_backup(
    state: State<'_, Arc<AppState>>,
    keep: u32,
    plan: String,
) -> Result<serde_json::Value, &'static str> {
    if !valid_cleanup_plan(keep, &plan) {
        return Err("backup_cleanup_unsafe");
    }
    // Keep the maintenance guard until the worker reports completion.
    let state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
        backup_command(&state.paths, "prune", &["--keep", &keep.to_string(), "--plan", &plan], None).await
    })
    .await
    .map_err(|_| "backup_failed")?
}

#[derive(Serialize, Deserialize)]
pub(crate) struct CloudBackup {
    provider: String,
    endpoint: String,
    username: String,
    password: String,
    bucket: Option<String>,
    region: Option<String>,
}

impl CloudBackup {
    // The account and recovery key must never appear in process arguments.
    fn input(&self, secret: Option<&str>) -> Result<Vec<u8>, &'static str> {
        #[derive(Serialize)]
        struct Input<'a> {
            #[serde(flatten)]
            target: &'a CloudBackup,
            secret: Option<&'a str>,
        }
        let data = serde_json::to_vec(&Input { target: self, secret }).map_err(|_| "backup_cloud_config")?;
        if data.len() > 16_384 { return Err("backup_cloud_config"); }
        Ok(data)
    }
}

pub(crate) async fn settings_disconnect_cloud_backup(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    backup_command(&state.paths, "disconnect-cloud", &[], None).await
}

pub(crate) async fn settings_disconnect_drive_backup(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    backup_command(&state.paths, "disconnect-drive", &[], None).await
}

pub(crate) async fn settings_pack_backup(
    state: State<'_, Arc<AppState>>,
    parent: String,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    let folder = Path::new(&parent);
    if !folder.is_absolute() || !folder.is_dir() {
        return Err("backup_output_invalid");
    }
    backup_command(&state.paths, "pack", &["--output", &parent], None).await
}

fn backup_save_args(parent: Option<&str>, cloud: bool, expand: bool, drive: bool) -> Result<Vec<&str>, &'static str> {
    // Retrying an existing backup uses the same selection as the scheduler.
    Ok(match (parent, cloud, drive) {
        (Some(path), false, true) if !expand && !path.is_empty() => vec!["--media", "include", "--output", path, "--drive"],
        (_, _, true) => return Err("backup_output_invalid"),
        (_, true, false) => vec!["--media", "include", "--cloud-stdin"],
        (Some(path), false, false) => vec!["--media", "include", "--output", path],
        (None, false, false) if expand => vec!["--media", "include"],
        (None, false, false) => vec![],
    })
}

pub(crate) async fn settings_save_incremental_backup(
    state: State<'_, Arc<AppState>>,
    parent: Option<String>,
    cloud: Option<CloudBackup>,
    expand: Option<String>,
    drive: bool,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    if let Some(id) = &expand {
        if parent.is_some() || cloud.is_some() || id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("backup_selection_changed");
        }
    }
    let args = backup_save_args(parent.as_deref(), cloud.is_some(), expand.is_some(), drive)?;
    let input = cloud.map(|target| target.input(None)).transpose()?;
    backup_command_for_selection(&state.paths, "save", &args, input, expand.as_deref()).await
}

pub(crate) async fn settings_list_backup_points(
    state: State<'_, Arc<AppState>>,
    folder: Option<String>,
    cloud: Option<CloudBackup>,
) -> Result<serde_json::Value, &'static str> {
    if let Some(target) = cloud {
        let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
        return backup_command(&state.paths, "points", &["--cloud-stdin"], Some(target.input(None)?)).await;
    }
    let folder = folder.ok_or("backup_destination_unavailable")?;
    backup_command(&state.paths, "points", &["--bundle", &folder], None).await
}

#[derive(Deserialize)]
pub(crate) struct RestoreRequest {
    folder: Option<String>,
    cloud: Option<CloudBackup>,
    point: Option<String>,
    output: Option<String>,
    recording: Option<String>,
    format: BackupKeyFormat,
    secret: String,
}

impl RestoreRequest {
    // Only the media export path may take an output directory. Neither the
    // recovery key nor the cloud account belongs in the process arguments.
    fn command_input(&mut self) -> Result<(Vec<&str>, Vec<u8>), &'static str> {
        if self.output.is_some() || self.recording.is_some() ||
            (self.cloud.is_some() && (self.folder.is_some() || self.point.is_none())) {
            return Err("backup_bundle_invalid");
        }
        let kind = match self.format {
            BackupKeyFormat::Database => "database",
            BackupKeyFormat::Sealed => "sealed",
        };
        let mut args = vec!["--format", kind];
        let mut secret = std::mem::take(&mut self.secret).into_bytes();
        if secret.is_empty() || secret.len() > 4096 {
            secret.fill(0);
            return Err("backup_key_invalid");
        }
        if let Some(target) = &self.cloud {
            let input = target.input(Some(std::str::from_utf8(&secret).map_err(|_| "backup_key_invalid")?));
            secret.fill(0);
            secret = input?;
            args.push("--cloud-stdin");
        } else if let Some(folder) = self.folder.as_deref() {
            args.extend(["--key-stdin", "--bundle", folder]);
        } else {
            secret.fill(0);
            return Err("backup_destination_unavailable");
        }
        if let Some(point) = self.point.as_deref() {
            args.extend(["--point", point]);
        }
        Ok((args, secret))
    }
}

pub(crate) async fn settings_list_backup_recordings(
    state: State<'_, Arc<AppState>>,
    mut request: RestoreRequest,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    if request.point.is_none() { return Err("backup_bundle_invalid"); }
    let (args, input) = request.command_input()?;
    backup_command(&state.paths, "recordings", &args, Some(input)).await
}

pub(crate) async fn settings_verify_backup_recovery(
    state: State<'_, Arc<AppState>>,
    mut request: RestoreRequest,
) -> Result<serde_json::Value, &'static str> {
    let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
    let (args, input) = request.command_input()?;
    backup_command(&state.paths, "verify-recovery", &args, Some(input)).await
}

pub(crate) async fn settings_restore_local_backup(
    state: State<'_, Arc<AppState>>,
    mut request: RestoreRequest,
) -> Result<serde_json::Value, &'static str> {
    // Keep the switch and shutdown lifecycle under native control, even if the dialog is closed.
    let state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let _local = state.remote.local_maintenance_guard().await.map_err(|_| "backup_source_unsafe")?;
        let output = request.output.take();
        let recording = request.recording.take();
        if let Some(id) = recording.as_ref() {
            if output.is_none() || request.point.is_none() || id.len() != 64 ||
                !id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
                return Err("backup_bundle_invalid");
            }
        }
        let (mut args, mut secret) = request.command_input()?;
        // Media extraction writes only to a new folder. Leave capture and the library running.
        if let Some(output) = output.as_deref() {
            args.extend(["--output", output]);
            if let Some(id) = recording.as_deref() { args.extend(["--recording", id]); }
            return backup_command(&state.paths, "export-media", &args, Some(secret)).await;
        }
        let _workers = state.remote.settle_local_workers().await.map_err(|_| "backup_source_unsafe")?;
        let _delivery = state.uploader.settle_for_maintenance().await.map_err(|_| "backup_source_unsafe")?;
        if state.hub.stop_for_remote().await.is_err() {
            secret.fill(0);
            state.hub.resume_local().await;
            return Err("backup_database_in_use");
        }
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
    backup_command_for_selection(paths, action, args, secret, None).await
}

async fn backup_command_for_selection(
    paths: &AppPaths,
    action: &str,
    args: &[&str],
    secret: Option<Vec<u8>>,
    selection: Option<&str>,
) -> Result<serde_json::Value, &'static str> {
    let mut input = secret.unwrap_or_default();
    let mut command = Command::new(&paths.bun_exe);
    if matches!(action, "status" | "save") {
        command.env("RA_BACKUP_SELECTION", selection.unwrap_or("inspect"));
    }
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
            "backup_target_not_empty", "backup_key_invalid", "backup_database_in_use", "backup_revocation_unverified",
            "backup_destination_unavailable", "backup_destination_other_library",
            "backup_output_invalid", "backup_bundle_exists",
            "backup_source_sidecar", "backup_file_changed", "backup_file_missing",
            "backup_bundle_invalid", "backup_database_invalid", "backup_target_is_source",
            "backup_not_configured", "backup_source_unsafe", "backup_cut_unverified",
            "backup_media_missing", "backup_media_unavailable",
            "backup_cloud_config", "backup_cloud_access", "backup_cloud_quota", "backup_cloud_network",
            "backup_cloud_rate_limited",
            "backup_plan_changed", "backup_selection_changed", "backup_cleanup_unsafe",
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
    Ok(show_picker(owner, directory, &PickText::default())?.map(|picked| picked.path))
}

#[cfg(windows)]
fn show_picker(owner: usize, directory: bool, text: &PickText) -> Result<Option<Picked>, &'static str> {
    const OPTION: u32 = 1;
    use windows_core::{Interface, HSTRING};
    use windows::Win32::{
        Foundation::{ERROR_CANCELLED, HWND},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            FileOpenDialog, IFileDialogCustomize, IFileOpenDialog, FOS_DONTADDTORECENT, FOS_FILEMUSTEXIST,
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
        if text.backup_file {
            use windows::{core::w, Win32::UI::Shell::Common::COMDLG_FILTERSPEC};
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                pszName: w!("Tacit (*.tacit-backup)"),
                pszSpec: w!("*.tacit-backup"),
            }]).map_err(|_| "unavailable")?;
        }
        let extras: IFileDialogCustomize = dialog.cast().map_err(|_| "unavailable")?;
        if let Some(confirm) = &text.confirm {
            let _ = dialog.SetOkButtonLabel(&HSTRING::from(confirm));
        }
        if let Some(note) = &text.note {
            let _ = extras.AddText(OPTION + 1, &HSTRING::from(note));
        }
        if let Some(option) = &text.option {
            extras.AddCheckButton(OPTION, &HSTRING::from(option), false).map_err(|_| "unavailable")?;
        }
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
        let option = text.option.is_some() && extras.GetCheckButtonState(OPTION).is_ok_and(|on| on.as_bool());
        path.map(|path| Some(Picked { path, option })).map_err(|_| "unavailable")
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::env;

    #[test]
    fn recovery_forwards_the_selected_point_and_never_accepts_an_output_path() {
        let mut request = RestoreRequest {
            folder: Some(r"C:\Example\Backup".into()),
            cloud: None,
            point: Some("chosen".into()),
            output: Some("unexpected".into()),
            recording: None,
            format: BackupKeyFormat::Database,
            secret: "fixture".into(),
        };
        assert_eq!(request.command_input().unwrap_err(), "backup_bundle_invalid");
        request.output = None;
        request.recording = Some("a".repeat(64));
        assert_eq!(request.command_input().unwrap_err(), "backup_bundle_invalid");
        request.recording = None;
        let (args, input) = request.command_input().unwrap();
        assert_eq!(args, ["--format", "database", "--key-stdin", "--bundle", r"C:\Example\Backup", "--point", "chosen"]);
        assert_eq!(input, b"fixture");
        assert!(request.secret.is_empty());
        let file = r"C:\Example\Cloud Drive\sample.tacit-backup";
        request.folder = Some(file.into());
        request.secret = "fixture".into();
        let (args, input) = request.command_input().unwrap();
        assert_eq!(args, ["--format", "database", "--key-stdin", "--bundle", file, "--point", "chosen"]);
        assert_eq!(input, b"fixture");
        assert!(request.secret.is_empty());
        let mut targets: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../schema/fixtures/cloud-backup.json")).unwrap();
        let mut target = targets.pop().unwrap();
        target["username"] = "fixture".into();
        target["password"] = "synthetic".into();
        request.cloud = Some(serde_json::from_value(target.clone()).unwrap());
        request.format = BackupKeyFormat::Sealed;
        request.secret = "synthetic-backup".into();
        assert_eq!(request.command_input().unwrap_err(), "backup_bundle_invalid");
        request.folder = None;
        let (args, input) = request.command_input().unwrap();
        assert_eq!(args, ["--format", "sealed", "--cloud-stdin", "--point", "chosen"]);
        target["secret"] = "synthetic-backup".into();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&input).unwrap(), target);
    }

    #[test]
    fn only_new_destinations_and_confirmed_expansions_include_all_media() {
        assert!(backup_save_args(None, false, false, false).unwrap().is_empty());
        assert_eq!(backup_save_args(None, false, true, false).unwrap(), ["--media", "include"]);
        assert_eq!(backup_save_args(None, true, false, false).unwrap(), ["--media", "include", "--cloud-stdin"]);
        let parent = r"C:\Example\Backup";
        assert_eq!(backup_save_args(Some(parent), false, false, false).unwrap(), ["--media", "include", "--output", parent]);
        assert_eq!(backup_save_args(Some(parent), false, false, true).unwrap(),
            ["--media", "include", "--output", parent, "--drive"]);
        assert!(backup_save_args(None, false, false, true).is_err());
        assert!(backup_save_args(Some(parent), true, false, true).is_err());
        assert!(backup_save_args(Some(parent), false, true, true).is_err());
    }

    #[test]
    fn archive_commands_require_the_displayed_plan_except_for_status() {
        let fixture: serde_json::Value = serde_json::from_str(
            include_str!("../../../schema/fixtures/desktop-archive-settings.json"),
        ).unwrap();
        let mut plan = None;
        for step in ["status", "enable", "check", "disable"] {
            let command = fixture[step]["command"].as_str().unwrap();
            assert_eq!(archive_request(command, plan).unwrap(), fixture[step]["action"].as_str().unwrap());
            if step != "status" {
                assert!(archive_request(command, None).is_err());
            }
            for invalid in fixture["invalidPlans"].as_array().unwrap() {
                assert!(archive_request(command, invalid.as_str()).is_err());
            }
            plan = fixture[step]["reply"]["plan"].as_str();
            assert!(valid_backup_plan(plan.unwrap()));
            let mut raw = fixture[step]["reply"].clone();
            raw["unexpected"] = "must not cross the bridge".into();
            let receipt: ArchiveStatus = serde_json::from_value(raw).unwrap();
            assert_eq!(serde_json::to_value(receipt).unwrap(), fixture[step]["reply"]);
        }
        assert!(archive_request("settings_archive_status", plan).is_err());
        assert!(archive_request("settings_archive_prune", plan).is_err());
    }

    #[test]
    fn cleanup_requires_a_bounded_keep_count_and_lowercase_plan() {
        let fixture: serde_json::Value = serde_json::from_str(
            include_str!("../../../schema/fixtures/backup-providers.json"),
        )
        .unwrap();
        let retention = &fixture["retention"];
        assert_eq!(u64::from(*BACKUP_KEEP_RANGE.start()), retention["minKeep"].as_u64().unwrap());
        assert_eq!(u64::from(*BACKUP_KEEP_RANGE.end()), retention["maxKeep"].as_u64().unwrap());
        let plan = "07af".repeat(16);
        for keep in [1, 3, 100_000] {
            assert!(valid_cleanup_plan(keep, &plan));
        }
        for keep in [0, 100_001] {
            assert!(!valid_cleanup_plan(keep, &plan));
        }
        for invalid in ["", &plan[..63], &plan.to_uppercase(), &"g".repeat(64)] {
            assert!(!valid_cleanup_plan(3, invalid));
        }
    }

    #[test]
    fn cloud_backup_uses_the_shared_stdin_envelope() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../schema/fixtures/cloud-backup.json")).unwrap();
        for mut config in cases {
            config["username"] = "fixture".into();
            config["password"] = "synthetic".into();
            let target: CloudBackup = serde_json::from_value(config.clone()).unwrap();
            let input = target.input(Some("recovery-test")).unwrap();
            config["secret"] = "recovery-test".into();
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&input).unwrap(), config);
            let setup: serde_json::Value = serde_json::from_slice(&target.input(None).unwrap()).unwrap();
            assert!(setup["secret"].is_null());
        }
    }

    #[test]
    fn first_history_choice_survives_preparation_and_skips_an_upgrade() {
        let root = tempfile::tempdir().unwrap();
        let fresh = root.path().join("fresh");
        assert_eq!(await_initial_history_choice(&fresh), Ok(true));
        fs::write(fresh.join("history.db"), b"").unwrap();
        assert_eq!(await_initial_history_choice(&fresh), Ok(true));
        fs::remove_file(fresh.join(INITIAL_HISTORY_MARKER)).unwrap();
        assert_eq!(await_initial_history_choice(&fresh), Ok(false));
        let upgraded = root.path().join("upgraded");
        fs::create_dir(&upgraded).unwrap();
        fs::write(upgraded.join("app-setup.json"), b"{}").unwrap();
        assert_eq!(await_initial_history_choice(&upgraded), Ok(false));
        fs::write(upgraded.join("hub-binding.json"), b"broken").unwrap();
        assert_eq!(await_initial_history_choice(&upgraded), Ok(false));
        let blocked = root.path().join("blocked");
        fs::write(&blocked, b"").unwrap();
        assert_eq!(await_initial_history_choice(&blocked), Err(()));
    }

    #[cfg(windows)]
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
