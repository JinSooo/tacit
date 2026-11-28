use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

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
    pub autostart_initialized: bool,
}

impl Default for CollectorSettings {
    fn default() -> Self {
        Self {
            agent_sessions: true,
            browser: true,
            screen: true,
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
    if let Some(base) = local_app_data {
        if !base.as_os_str().is_empty() {
            return base.join("record-anything");
        }
    }
    home.unwrap_or_else(|| PathBuf::from("."))
        .join("record-anything")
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

/// Port resolution priority: RA_PORT env > <data_dir>/hub.json "port" > 47823.
pub fn resolve_port(data_dir: &Path, env_port: Option<&str>) -> u16 {
    if let Some(raw) = env_port {
        let trimmed = raw.trim();
        if let Ok(port) = trimmed.parse::<u16>() {
            if port >= 1 {
                return port;
            }
        }
    }
    if let Ok(text) = fs::read_to_string(data_dir.join("hub.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(port) = val.get("port").and_then(|v| v.as_u64()) {
                if (PORT_MIN as u64..=PORT_MAX as u64).contains(&port) {
                    return port as u16;
                }
            }
        }
    }
    DEFAULT_PORT
}

pub fn current_port(data_dir: &Path) -> u16 {
    let env_port = std::env::var("RA_PORT").ok();
    resolve_port(data_dir, env_port.as_deref())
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
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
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
    fs::write(&tmp, data)?;
    // On Windows, fs::rename replaces existing files in modern Rust/NTFS,
    // but if an older/locked edge occurs, remove and retry once.
    if let Err(err) = fs::rename(&tmp, path) {
        if path.exists() {
            let _ = fs::remove_file(path);
            if let Err(err2) = fs::rename(&tmp, path) {
                let _ = fs::remove_file(&tmp);
                return Err(err2);
            }
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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
    fn collector_settings_roundtrip() {
        let dir = tempdir().unwrap();
        let def = load_collector_settings(dir.path());
        assert_eq!(def, CollectorSettings::default());
        let updated = CollectorSettings {
            agent_sessions: false,
            browser: true,
            screen: false,
            autostart_initialized: true,
        };
        save_collector_settings(dir.path(), &updated).unwrap();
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
}
