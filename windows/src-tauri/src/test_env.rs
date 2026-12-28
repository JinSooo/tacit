//! Test-only installation. The CLI and app must see the same throwaway profile,
//! including when started by the installer with no inherited test environment.
//! This does not isolate OS integration. Run installers only in disposable VMs.
use std::{env, fs, path::Path};

pub fn isolate_test_build() {
    let home = Path::new(env!("TACIT_E2E_HOME", "set TACIT_E2E_HOME to a throwaway folder"));
    assert!(home.is_absolute() && home.parent().is_some(), "Use an absolute test profile directory");
    for name in [
        "CLAUDE_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "DSH_HOME",
        "GEMINI_CLI_HOME", "KIMI_CODE_HOME", "QWEN_HOME", "RA_MASTER_KEY_FILE", "TACIT_RUNTIME_DIR",
        "TACIT_OCR_MODEL_DIR", "TACIT_WECHAT_PROBE_DIR", "TACIT_SHERPA_DIR", "NODE_PATH",
    ] {
        env::remove_var(name);
    }
    for (name, dir) in [
        ("RA_DATA_DIR", home.join("data")),
        ("LOCALAPPDATA", home.join("AppData").join("Local")),
        ("APPDATA", home.join("AppData").join("Roaming")),
        ("USERPROFILE", home.to_path_buf()),
        ("HOME", home.to_path_buf()),
        ("TACIT_E2E_HOME", home.to_path_buf()),
    ] {
        fs::create_dir_all(&dir).expect("Could not prepare isolated test profile");
        env::set_var(name, dir);
    }
    env::set_var("TACIT_NO_AUTOSTART", "1");
    for line in fs::read_to_string(home.join("e2e.env")).unwrap_or_default().lines() {
        if let Some((name, value)) = line.split_once('=') {
            if matches!(name.trim(), "TACIT_UPDATE_BASE" | "TACIT_UPDATE_AUTO_INSTALL") {
                env::set_var(name.trim(), value.trim());
            }
        }
    }
}
