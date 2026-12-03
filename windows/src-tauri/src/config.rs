use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::{Mutex as AsyncMutex, RwLock};

pub const DEFAULT_PORT: u16 = 47823;
pub const PORT_MIN: u16 = 1024;
pub const PORT_MAX: u16 = 65535;
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct CollectorSettings {
    pub agent_sessions: bool,
    pub browser: bool,
    pub screen: bool,
    /// Screenshot text: read windows UI Automation cannot read from a screenshot. Needs `screen`.
    pub ocr: bool,
    pub audio: bool,
    pub wechat: bool,
    /// Keep the source in Settings after the user turns it off.
    pub wechat_added: bool,
    pub autostart_initialized: bool,
}

impl Default for CollectorSettings {
    fn default() -> Self {
        Self {
            agent_sessions: true,
            browser: true,
            screen: true,
            ocr: true,
            audio: true,
            wechat: false,
            wechat_added: false,
            autostart_initialized: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SetupState {
    pub version: String,
    pub runtime: String,
    pub bun: String,
}

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub data_dir: PathBuf,
    pub runtime_dir: PathBuf,
    pub bun_exe: PathBuf,
}

impl AppPaths {
    pub fn resolve() -> Self {
        let data_dir = resolve_data_dir(
            std::env::var_os("RA_DATA_DIR").map(PathBuf::from),
            std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
            std::env::var_os("HOME").map(PathBuf::from),
        );
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."));
        let runtime_dir = resolve_runtime_dir(
            std::env::var_os("TACIT_RUNTIME_DIR").map(PathBuf::from),
            &exe_dir,
        );
        let bun_exe = resolve_bun_exe(
            std::env::var_os("TACIT_BUN").map(PathBuf::from),
            &runtime_dir,
            &exe_dir,
        );
        Self {
            data_dir,
            runtime_dir,
            bun_exe,
        }
    }

    pub fn hub_cli(&self) -> PathBuf {
        self.runtime_dir.join("hub").join("src").join("cli.ts")
    }

    pub fn plugin_entry(&self, name: &str) -> PathBuf {
        self.runtime_dir.join("plugins").join(name).join("main.ts")
    }

    pub fn hub_json(&self) -> PathBuf {
        self.data_dir.join("hub.json")
    }

    pub fn token_file(&self) -> PathBuf {
        self.data_dir.join("token")
    }

    pub fn device_file(&self) -> PathBuf {
        self.data_dir.join("windows-device.json")
    }

    pub fn collector_settings_file(&self) -> PathBuf {
        self.data_dir.join("windows-collector.json")
    }

    pub fn setup_state_file(&self) -> PathBuf {
        self.data_dir.join("windows-setup-state.json")
    }

    pub fn startup_error_file(&self) -> PathBuf {
        self.data_dir.join("hub-startup-error.json")
    }

    pub fn outbox_dir(&self) -> PathBuf {
        self.data_dir.join("outbox-windows")
    }
}

// The default installer uses LocalAppData/Tacit. Windows treats that name case-insensitively.
pub const DATA_DIR_NAME: &str = "tacit-data";
pub const LEGACY_DATA_DIR_NAME: &str = "record-anything";

fn resolve_named_data_dir(
    name: &str,
    local_app_data: Option<PathBuf>,
    home: Option<PathBuf>,
) -> PathBuf {
    if let Some(base) = local_app_data {
        if !base.as_os_str().is_empty() {
            return base.join(name);
        }
    }
    home.unwrap_or_else(|| PathBuf::from(".")).join(name)
}

pub fn resolve_data_dir(
    ra_data_dir: Option<PathBuf>,
    local_app_data: Option<PathBuf>,
    home: Option<PathBuf>,
) -> PathBuf {
    if let Some(dir) = ra_data_dir {
        if !dir.as_os_str().is_empty() {
            return dir;
        }
    }
    resolve_named_data_dir(DATA_DIR_NAME, local_app_data, home)
}

pub fn resolve_legacy_data_dir(
    ra_data_dir: Option<PathBuf>,
    local_app_data: Option<PathBuf>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(dir) = ra_data_dir {
        if !dir.as_os_str().is_empty() {
            return None;
        }
    }
    Some(resolve_named_data_dir(LEGACY_DATA_DIR_NAME, local_app_data, home))
}

/// Migrates `%LOCALAPPDATA%\record-anything` to `%LOCALAPPDATA%\tacit-data` before creating
/// any files in the new directory, when `RA_DATA_DIR` is not explicitly overridden.
pub fn migrate_legacy_data_dir(
    ra_data_dir: Option<PathBuf>,
    local_app_data: Option<PathBuf>,
    home: Option<PathBuf>,
) -> std::io::Result<bool> {
    let target = resolve_data_dir(ra_data_dir.clone(), local_app_data.clone(), home.clone());
    let Some(legacy) = resolve_legacy_data_dir(ra_data_dir, local_app_data, home) else {
        return Ok(false);
    };
    if target.exists() || !legacy.exists() {
        return Ok(false);
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&legacy, &target)?;
    Ok(true)
}

pub fn resolve_runtime_dir(env_override: Option<PathBuf>, exe_dir: &Path) -> PathBuf {
    if let Some(dir) = env_override {
        if !dir.as_os_str().is_empty() {
            return dir;
        }
    }
    exe_dir.join("runtime")
}

pub fn resolve_bun_exe(
    env_override: Option<PathBuf>,
    runtime_dir: &Path,
    exe_dir: &Path,
) -> PathBuf {
    if let Some(bun) = env_override {
        if !bun.as_os_str().is_empty() {
            return bun;
        }
    }
    let candidate = runtime_dir.join("bun.exe");
    if candidate.exists() {
        return candidate;
    }
    exe_dir.join("runtime").join("bun.exe")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfiguredPort {
    Fixed(u16),
    Ephemeral,
}

/// Port resolution priority: RA_PORT env > <data_dir>/hub.json "port" > 47823.
/// Preserves RA_PORT=0 as `ConfiguredPort::Ephemeral` so the shell does not
/// mistakenly fall back to hub.json or 47823 when Hub binds a random port.
pub fn resolve_configured_port(data_dir: &Path, env_port: Option<&str>) -> ConfiguredPort {
    if let Some(raw) = env_port {
        let trimmed = raw.trim();
        if let Ok(port) = trimmed.parse::<u16>() {
            if port == 0 {
                return ConfiguredPort::Ephemeral;
            }
            return ConfiguredPort::Fixed(port);
        }
    }
    if let Ok(text) = fs::read_to_string(data_dir.join("hub.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(port) = val.get("port").and_then(|v| v.as_u64()) {
                if (PORT_MIN as u64..=PORT_MAX as u64).contains(&port) {
                    return ConfiguredPort::Fixed(port as u16);
                }
            }
        }
    }
    ConfiguredPort::Fixed(DEFAULT_PORT)
}

pub fn current_configured_port(data_dir: &Path) -> ConfiguredPort {
    let env_port = std::env::var("RA_PORT").ok();
    resolve_configured_port(data_dir, env_port.as_deref())
}

/// Port resolution priority: RA_PORT env > <data_dir>/hub.json "port" > 47823.
/// Returns 0 when `RA_PORT=0` (ephemeral port chosen by Hub at runtime).
pub fn resolve_port(data_dir: &Path, env_port: Option<&str>) -> u16 {
    match resolve_configured_port(data_dir, env_port) {
        ConfiguredPort::Fixed(port) => port,
        ConfiguredPort::Ephemeral => 0,
    }
}

pub fn read_token(data_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(data_dir.join("token")).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn is_valid_device_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub fn read_device_id(data_dir: &Path) -> Option<String> {
    if let Ok(text) = fs::read_to_string(data_dir.join("windows-device.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(dev) = val.get("device").and_then(|v| v.as_str()) {
                if is_valid_device_id(dev) {
                    return Some(dev.to_string());
                }
            }
        }
    }
    if let Ok(dev) = std::env::var("TACIT_DEVICE") {
        let trimmed = dev.trim();
        if is_valid_device_id(trimmed) {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub fn load_collector_settings(data_dir: &Path) -> CollectorSettings {
    let path = data_dir.join("windows-collector.json");
    let mut settings: CollectorSettings = fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    // An enabled source was already opted in before the add flow existed.
    settings.wechat_added |= settings.wechat;
    settings
}

pub fn save_collector_settings(data_dir: &Path, settings: &CollectorSettings) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    atomic_write(&data_dir.join("windows-collector.json"), json.as_bytes())
}

pub fn load_setup_state(data_dir: &Path) -> Option<SetupState> {
    let text = fs::read_to_string(data_dir.join("windows-setup-state.json")).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save_setup_state(data_dir: &Path, state: &SetupState) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(state)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    atomic_write(&data_dir.join("windows-setup-state.json"), json.as_bytes())
}

/// Serialize source toggle updates and publish them after an atomic save.
pub async fn update_source_enabled_serialized(
    data_dir: &Path,
    settings: &RwLock<CollectorSettings>,
    write_lock: &AsyncMutex<()>,
    screen_enabled: &AtomicBool,
    ocr_enabled: &AtomicBool,
    source: &str,
    enabled: bool,
    on_saved: impl FnOnce(&CollectorSettings, bool),
) -> Result<CollectorSettings, String> {
    let _serial = write_lock.lock().await;
    let mut updated = settings.read().await.clone();
    let flag = match source {
        "agent-sessions" => &mut updated.agent_sessions,
        "browser" => &mut updated.browser,
        "screen" => &mut updated.screen,
        "ocr" => &mut updated.ocr,
        "audio" => &mut updated.audio,
        "wechat" => {
            updated.wechat_added |= enabled;
            &mut updated.wechat
        }
        _ => return Err("unknown source".to_string()),
    };
    let changed = std::mem::replace(flag, enabled) != enabled;
    // Publish only after the change is saved, so a failed opt-in never starts capture.
    save_collector_settings(data_dir, &updated)
        .map_err(|err| format!("failed to save settings: {err}"))?;
    *settings.write().await = updated.clone();
    screen_enabled.store(updated.screen, Ordering::SeqCst);
    ocr_enabled.store(updated.ocr, Ordering::SeqCst);
    on_saved(&updated, changed);

    Ok(updated)
}

#[cfg(windows)]
fn replace_file_atomic(tmp: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let src_wide: Vec<u16> = tmp
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_wide: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let flags = MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH;
    let mut last_err = None;
    for attempt in 0..5u64 {
        let res = unsafe {
            MoveFileExW(
                PCWSTR(src_wide.as_ptr()),
                PCWSTR(dst_wide.as_ptr()),
                flags,
            )
        };
        match res {
            Ok(()) => return Ok(()),
            Err(_) => {
                let io_err = std::io::Error::last_os_error();
                let raw = io_err.raw_os_error().unwrap_or(0);
                // Retry briefly only on transient antivirus/indexer sharing violations.
                if (raw == 5 || raw == 32) && attempt < 4 {
                    last_err = Some(io_err);
                    std::thread::sleep(std::time::Duration::from_millis(10 * (attempt + 1)));
                    continue;
                }
                return Err(io_err);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("MoveFileExW failed")))
}

#[cfg(not(windows))]
fn replace_file_atomic(tmp: &Path, dst: &Path) -> std::io::Result<()> {
    fs::rename(tmp, dst)
}

pub fn atomic_write(path: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let suffix: u64 = rand::random();
    let tmp = path.with_file_name(format!(".{file_name}.{suffix:016x}.tmp"));
    let write_res = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = replace_file_atomic(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// The metadata must come from `symlink_metadata`, so inspection does not follow the entry.
pub(crate) fn is_redirected(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    meta.file_type().is_symlink()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tempfile::tempdir;

    #[test]
    fn port_priority_env_then_hub_json_then_default() {
        let dir = tempdir().unwrap();
        assert_eq!(resolve_port(dir.path(), None), DEFAULT_PORT);
        fs::write(dir.path().join("hub.json"), r#"{"port": 47999}"#).unwrap();
        assert_eq!(resolve_port(dir.path(), None), 47999);
        assert_eq!(resolve_port(dir.path(), Some("47901")), 47901);
        // Invalid env falls back to hub.json
        assert_eq!(resolve_port(dir.path(), Some("bad")), 47999);
        // Invalid port in hub.json (< 1024) falls back to default
        fs::write(dir.path().join("hub.json"), r#"{"port": 80}"#).unwrap();
        assert_eq!(resolve_port(dir.path(), None), DEFAULT_PORT);
    }

    #[test]
    fn ra_port_zero_resolves_as_ephemeral_without_falling_back() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("hub.json"), r#"{"port": 47999}"#).unwrap();
        assert_eq!(
            resolve_configured_port(dir.path(), Some("0")),
            ConfiguredPort::Ephemeral
        );
        assert_eq!(resolve_port(dir.path(), Some("0")), 0);
        assert_eq!(
            resolve_configured_port(dir.path(), Some(" 0 ")),
            ConfiguredPort::Ephemeral
        );
    }

    #[test]
    fn collector_settings_roundtrip() {
        let dir = tempdir().unwrap();
        let def = load_collector_settings(dir.path());
        assert_eq!(def, CollectorSettings::default());
        let updated = CollectorSettings {
            agent_sessions: false,
            browser: true,
            screen: false,
            ocr: false,
            audio: false,
            wechat: true,
            wechat_added: true,
            autostart_initialized: true,
        };
        save_collector_settings(dir.path(), &updated).unwrap();
        assert_eq!(load_collector_settings(dir.path()), updated);
    }

    #[tokio::test]
    async fn serialized_source_toggles_persist_and_rollback_on_write_failure() {
        use crate::capture_state::{Observation, Target};
        use crate::operation_trace::{
            test_support::{events, local_files},
            Journal,
        };
        use serde_json::json;

        let dir = tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        let settings = Arc::new(RwLock::new(CollectorSettings::default()));
        let write_lock = Arc::new(AsyncMutex::new(()));
        let screen_enabled = Arc::new(AtomicBool::new(true));
        let ocr_enabled = Arc::new(AtomicBool::new(true));

        // Run concurrent toggles on distinct sources; all changes must survive on disk.
        let (r1, r2, r3) = tokio::join!(
            update_source_enabled_serialized(
                dir.path(),
                &settings,
                &write_lock,
                &screen_enabled,
                &ocr_enabled,
                "agent-sessions",
                false,
                |updated, changed| {
                    assert!(changed);
                    journal.observe_current_capture(Observation::Source(
                        Target::AgentSessions,
                        updated.agent_sessions,
                    ));
                }
            ),
            update_source_enabled_serialized(
                dir.path(),
                &settings,
                &write_lock,
                &screen_enabled,
                &ocr_enabled,
                "browser",
                false,
                |updated, changed| {
                    assert!(changed);
                    journal.observe_current_capture(Observation::Source(
                        Target::Browser,
                        updated.browser,
                    ));
                }
            ),
            update_source_enabled_serialized(
                dir.path(),
                &settings,
                &write_lock,
                &screen_enabled,
                &ocr_enabled,
                "screen",
                false,
                |updated, changed| {
                    assert!(changed);
                    journal.observe_current_capture(Observation::Source(
                        Target::Screen,
                        updated.screen,
                    ));
                }
            ),
        );
        assert!(r1.is_ok() && r2.is_ok() && r3.is_ok());

        let expected = CollectorSettings {
            agent_sessions: false,
            browser: false,
            screen: false,
            ocr: true,
            audio: true,
            wechat: false,
            wechat_added: false,
            autostart_initialized: false,
        };
        assert_eq!(settings.read().await.clone(), expected);
        assert_eq!(load_collector_settings(dir.path()), expected);
        assert!(!screen_enabled.load(Ordering::SeqCst));
        let recorded = events(&journal, dir.path());
        let recorded = recorded.as_array().unwrap();
        assert_eq!(recorded.len(), 3);
        for target in ["agent-sessions", "browser", "screen"] {
            assert!(recorded.iter().any(|event| event["attrs"] == json!({
                "control": "source", "target": target, "value": "disabled",
            })));
        }
        update_source_enabled_serialized(
            dir.path(),
            &settings,
            &write_lock,
            &screen_enabled,
            &ocr_enabled,
            "screen",
            false,
            |_, changed| assert!(!changed, "saving the same value is not a state change"),
        )
        .await
        .unwrap();

        // Force write failure by placing a directory at the target file path.
        let bad_dir = tempdir().unwrap();
        fs::create_dir(bad_dir.path().join("windows-collector.json")).unwrap();
        let err = update_source_enabled_serialized(
            bad_dir.path(),
            &settings,
            &write_lock,
            &screen_enabled,
                &ocr_enabled,
            "screen",
            true,
            |_, _| panic!("an unsuccessful write reported its new state"),
        )
        .await;
        assert!(err.is_err(), "expected write failure error");
        // In-memory settings and screen_enabled must roll back to previous values.
        assert_eq!(settings.read().await.clone(), expected);
        assert!(!screen_enabled.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn screen_text_toggle_persists_and_defaults_on_for_existing_settings() {
        let dir = tempdir().unwrap();
        // A settings file written before the option existed keeps everything on.
        fs::write(
            dir.path().join("windows-collector.json"),
            r#"{"agent_sessions":true,"browser":true,"screen":true,"audio":true,"autostart_initialized":true}"#,
        )
        .unwrap();
        let loaded = load_collector_settings(dir.path());
        assert!(loaded.ocr && loaded.screen);
        assert!(!loaded.wechat);

        let settings = RwLock::new(loaded);
        let write_lock = AsyncMutex::new(());
        let screen = AtomicBool::new(true);
        let ocr = AtomicBool::new(true);
        update_source_enabled_serialized(
            dir.path(), &settings, &write_lock, &screen, &ocr, "ocr", false, |_, _| {},
        )
        .await
        .unwrap();
        assert!(!ocr.load(Ordering::SeqCst));
        assert!(screen.load(Ordering::SeqCst));
        let saved = load_collector_settings(dir.path());
        assert!(!saved.ocr && saved.screen);
    }

    #[tokio::test]
    async fn wechat_stays_added_after_disabling_and_reloading() {
        let dir = tempdir().unwrap();
        let fresh = load_collector_settings(dir.path());
        assert!(!fresh.wechat && !fresh.wechat_added);
        let settings = RwLock::new(fresh);
        let write_lock = AsyncMutex::new(());
        let screen = AtomicBool::new(true);
        let ocr = AtomicBool::new(true);
        for enabled in [true, false, true] {
            let updated = update_source_enabled_serialized(
                dir.path(),
                &settings,
                &write_lock,
                &screen,
                &ocr,
                "wechat",
                enabled,
                |_, _| {},
            )
            .await
            .unwrap();
            assert_eq!(updated.wechat, enabled);
            assert!(updated.wechat_added && updated.screen && updated.ocr);
            assert_eq!(*settings.read().await, updated);
            let reloaded = load_collector_settings(dir.path());
            assert_eq!(reloaded, updated);
            *settings.write().await = reloaded;
        }
    }

    #[tokio::test]
    async fn only_enabled_legacy_wechat_is_already_added() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("windows-collector.json");
        fs::write(&path, r#"{"wechat":false}"#).unwrap();
        let disabled = load_collector_settings(dir.path());
        assert!(!disabled.wechat && !disabled.wechat_added);

        fs::write(&path, r#"{"wechat":true}"#).unwrap();
        let enabled = load_collector_settings(dir.path());
        assert!(enabled.wechat && enabled.wechat_added);
        // Turning off the migrated source must remember it was added.
        let settings = RwLock::new(enabled);
        let write_lock = AsyncMutex::new(());
        let screen = AtomicBool::new(true);
        let ocr = AtomicBool::new(true);
        let updated = update_source_enabled_serialized(
            dir.path(),
            &settings,
            &write_lock,
            &screen,
            &ocr,
            "wechat",
            false,
            |_, _| {},
        )
        .await
        .unwrap();
        assert!(!updated.wechat && updated.wechat_added);
        assert_eq!(load_collector_settings(dir.path()), updated);
    }

    #[test]
    fn reads_valid_device_id() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-abc12345"}"#,
        )
        .unwrap();
        assert_eq!(read_device_id(dir.path()).as_deref(), Some("win-abc12345"));
    }

    #[test]
    fn migrates_legacy_record_anything_data_dir_to_tacit_data() {
        let dir = tempdir().unwrap();
        let legacy = dir.path().join("record-anything");
        let target = dir.path().join("tacit-data");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("history.db"), b"synthetic").unwrap();

        let moved = migrate_legacy_data_dir(None, Some(dir.path().to_path_buf()), None).unwrap();
        assert!(moved);
        assert!(!legacy.exists());
        assert_eq!(fs::read(target.join("history.db")).unwrap(), b"synthetic");

        // Idempotent when already migrated or when RA_DATA_DIR is set.
        assert!(!migrate_legacy_data_dir(None, Some(dir.path().to_path_buf()), None).unwrap());
        assert!(
            !migrate_legacy_data_dir(
                Some(dir.path().join("override")),
                Some(dir.path().to_path_buf()),
                None
            )
            .unwrap()
        );
    }

    #[test]
    fn migrates_legacy_data_next_to_existing_windows_install() {
        let dir = tempdir().unwrap();
        let local_app_data = dir.path();
        let install = local_app_data.join("TaCiT");
        let executable = install.join("Tacit.exe");
        let legacy = local_app_data.join("record-anything");
        fs::create_dir_all(&install).unwrap();
        fs::write(&executable, b"installed program").unwrap();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("history.db"), b"synthetic history").unwrap();

        let migrate = |override_dir| {
            migrate_legacy_data_dir(override_dir, Some(local_app_data.to_path_buf()), None).unwrap()
        };
        assert!(!migrate(Some(local_app_data.join("override"))));
        assert!(legacy.join("history.db").is_file());
        assert!(
            migrate(None),
            "the install directory must not block data migration"
        );
        let data = resolve_data_dir(None, Some(local_app_data.to_path_buf()), None);
        assert_eq!(data, local_app_data.join("tacit-data"));
        assert!(!legacy.exists());
        assert!(!migrate(None));
        assert_eq!(
            fs::read(data.join("history.db")).unwrap(),
            b"synthetic history"
        );
        assert_eq!(fs::read(&executable).unwrap(), b"installed program");
        assert!(!install.join("history.db").exists());
    }
}
