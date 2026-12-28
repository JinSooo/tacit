//! Login autostart for the current user only (HKCU\...\Run), as docs/rules/windows.md requires.
//!
//! tauri-plugin-autostart 2.7 uses auto-launch's default "Dynamic" mode, which writes the
//! machine-wide HKLM Run key whenever the process can (the built-in Administrator account and
//! any elevated launch can). That starts Tacit for every user, and the uninstaller only cleans
//! up the current user's entry. Versions up to 0.1.x left such an HKLM entry; `normalize` moves
//! it to the current user on the next start.

#[cfg(windows)]
pub const APP_NAME: &str = if cfg!(feature = "test-update-base") { "TacitE2E" } else { "Tacit" };
#[cfg(windows)]
pub const ARG: &str = "--autostart";

#[cfg(windows)]
fn launcher() -> Result<auto_launch::AutoLaunch, String> {
    let exe = std::env::current_exe().map_err(|_| "autostart_unavailable")?;
    Ok(auto_launch::AutoLaunch::new(
        APP_NAME,
        &format!(r#""{}""#, exe.display()),
        auto_launch::WindowsEnableMode::CurrentUser,
        &[ARG],
    ))
}

/// Whether Tacit starts at login (an entry exists and Task Manager has not disabled it).
#[cfg(windows)]
pub fn is_enabled() -> Result<bool, String> {
    launcher()?.is_enabled().map_err(|_| "autostart_unavailable".into())
}

/// Turns autostart on or off. Turning it on first removes any older entry (machine-wide one
/// included, when allowed), then writes the current user's entry with this executable's path.
#[cfg(windows)]
pub fn set(enabled: bool) -> Result<(), String> {
    let launcher = launcher()?;
    let disabled = launcher.disable();
    if !enabled {
        return disabled.map_err(|_| "autostart_failed".into());
    }
    launcher.enable().map_err(|_| "autostart_failed".into())
}

/// On every start: if autostart is on, rewrite it as a current-user entry pointing at this
/// executable, so an old machine-wide entry or a moved install path does not linger.
#[cfg(windows)]
pub fn normalize() {
    if is_enabled().unwrap_or(false) {
        let _ = set(true);
    }
}

#[cfg(not(windows))]
pub fn is_enabled() -> Result<bool, String> {
    Err("autostart_unavailable".into())
}

#[cfg(not(windows))]
pub fn set(_enabled: bool) -> Result<(), String> {
    Err("autostart_unavailable".into())
}

#[cfg(not(windows))]
pub fn normalize() {}

#[tauri::command]
pub fn autostart_is_enabled() -> Result<bool, String> {
    is_enabled()
}

#[tauri::command]
pub fn autostart_set(enabled: bool) -> Result<(), String> {
    set(enabled)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use windows_sys::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
    };

    const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    fn has_value(root: HKEY, name: &str) -> bool {
        let mut size = 0u32;
        let status = unsafe {
            RegGetValueW(root, wide(RUN).as_ptr(), wide(name).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(),
                std::ptr::null_mut(), &mut size)
        };
        status == 0
    }

    /// Uses a throwaway value name so the real "Tacit" entry on the machine is never touched.
    #[test]
    fn enable_writes_only_the_current_user_run_key() {
        let name = format!("TacitTest{}", std::process::id());
        let exe = std::env::current_exe().unwrap().display().to_string();
        let launcher = auto_launch::AutoLaunch::new(&name, &exe, auto_launch::WindowsEnableMode::CurrentUser, &[ARG]);
        launcher.enable().unwrap();
        let in_user = has_value(HKEY_CURRENT_USER, &name);
        let in_machine = has_value(HKEY_LOCAL_MACHINE, &name);
        launcher.disable().unwrap();
        unsafe {
            RegDeleteKeyValueW(HKEY_CURRENT_USER, wide(r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run").as_ptr(), wide(&name).as_ptr());
        }
        assert!(in_user, "current-user Run entry missing");
        assert!(!in_machine, "must not write the machine-wide Run key");
        assert!(!has_value(HKEY_CURRENT_USER, &name));
    }
}
