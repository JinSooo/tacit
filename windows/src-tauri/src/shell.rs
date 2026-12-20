//! Hands links, folders and settings pages to whatever Windows opens them with.

use base64::Engine;
use serde_json::json;
use std::ffi::OsStr;
use std::path::Path;
use std::sync::Arc;

/// False when nothing could open it.
#[cfg(windows)]
pub(crate) fn open(target: impl AsRef<OsStr>) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let target: Vec<u16> = target.as_ref().encode_wide().chain([0]).collect();
    let result = unsafe { ShellExecuteW(null_mut(), null(), target.as_ptr(), null(), null(), SW_SHOWNORMAL) };
    result as isize > 32
}

#[cfg(not(windows))]
pub(crate) fn open(_target: impl AsRef<OsStr>) -> bool {
    false
}

pub(crate) fn open_web_link(url: &tauri::Url) -> bool {
    dispatch_web_link(url, |target| open(target))
}

fn dispatch_web_link(url: &tauri::Url, launch: impl FnOnce(&str) -> bool) -> bool {
    matches!(url.scheme(), "http" | "https") && launch(url.as_str())
}

/// Windows answers a link nobody handles with its own "find an app in the Store" window, so look first.
#[cfg(windows)]
fn handles(scheme: &str) -> bool {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CLASSES_ROOT, RRF_RT_REG_SZ};

    let key: Vec<u16> = format!("{scheme}\\shell\\open\\command").encode_utf16().chain([0]).collect();
    let mut bytes = 0;
    let found = unsafe {
        RegGetValueW(HKEY_CLASSES_ROOT, key.as_ptr(), null(), RRF_RT_REG_SZ, null_mut(), null_mut(), &mut bytes)
    };
    found == 0 && bytes > 2
}

#[cfg(not(windows))]
fn handles(_scheme: &str) -> bool {
    false
}

/// Editors that add an MCP server from a link, after asking the user.
#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AgentInstaller {
    Trae,
    Vscode,
}

impl AgentInstaller {
    fn scheme(self) -> &'static str {
        match self {
            Self::Trae => "trae-cn",
            Self::Vscode => "vscode",
        }
    }

    /// Names only this installation's own runtime, with the arguments the manual configuration shows.
    fn link(self, bun: &Path, cli: &Path) -> Option<String> {
        let args = ["--config=NUL", "--no-env-file", cli.to_str()?, "mcp", "--tool", "mcp"];
        let mut entry = json!({ "command": bun.to_str()?, "args": args });
        Some(match self {
            Self::Trae => {
                let config = base64::engine::general_purpose::STANDARD.encode(entry.to_string());
                format!("trae-cn://trae.ai-ide/mcp-import?type=stdio&name=tacit&config={}", escape(&config))
            }
            Self::Vscode => {
                entry["name"] = json!("tacit");
                format!("vscode:mcp/install?{}", escape(&entry.to_string()))
            }
        })
    }
}

fn escape(text: &str) -> String {
    use std::fmt::Write;
    text.bytes().fold(String::with_capacity(text.len() * 2), |mut out, byte| {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            out.push(byte as char);
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
        out
    })
}

/// The page names the editor. It never supplies the command that the editor will run.
#[tauri::command]
pub(crate) fn agent_open_installer(
    state: tauri::State<'_, Arc<crate::AppState>>,
    installer: AgentInstaller,
) -> Result<(), String> {
    let link = installer.link(&state.paths.bun_exe, &state.paths.hub_cli());
    (handles(installer.scheme()) && link.is_some_and(open)).then_some(()).ok_or_else(|| "cannot_open_installer".into())
}

// Windows numbers Monday as 0; JavaScript numbers Sunday as 0.
#[tauri::command]
pub(crate) fn calendar_week_start() -> Option<u8> {
    #[cfg(windows)]
    {
        use windows::{core::PCWSTR, Win32::Globalization::{GetLocaleInfoEx, LOCALE_IFIRSTDAYOFWEEK}};
        let mut number = [0u16; 2];
        if unsafe { GetLocaleInfoEx(PCWSTR::null(), LOCALE_IFIRSTDAYOFWEEK, Some(&mut number)) } == 2 {
            return char::from_u32(u32::from(number[0])).and_then(|digit| digit.to_digit(7)).map(|day| ((day + 1) % 7) as u8);
        }
    }
    None
}

#[tauri::command]
pub(crate) async fn reveal_task_path(path: String) -> bool {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || reveal(&path)).await.unwrap_or(false);
    #[cfg(not(windows))]
    { let _ = path; false }
}

#[cfg(windows)]
fn reveal(text: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, PathBuf, Prefix};
    use windows::{
        core::PCWSTR,
        Win32::{
            Storage::FileSystem::GetDriveTypeW,
            System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
            UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems},
        },
    };

    let path = Path::new(text);
    let Some(path) = (if let Ok(relative) = path.strip_prefix("~") {
        if relative.is_absolute() || relative.has_root() || matches!(relative.components().next(), Some(Component::Prefix(_))) {
            return false;
        }
        std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join(relative))
    } else {
        Some(path.to_path_buf())
    }) else { return false };
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else { return false };
    let Prefix::Disk(drive) = prefix.kind() else { return false };
    if !path.has_root() || parts.any(|part| part.as_os_str().to_string_lossy().contains([':', '\0'])) {
        return false;
    }
    let root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    // DRIVE_FIXED, DRIVE_REMOVABLE, DRIVE_CDROM and DRIVE_RAMDISK are local.
    if !matches!(unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) }, 2 | 3 | 5 | 6) || !path.exists() {
        return false;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    unsafe {
        if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_err() { return false; }
        let item = ILCreateFromPathW(PCWSTR(wide.as_ptr()));
        let shown = if item.is_null() { false } else {
            let shown = SHOpenFolderAndSelectItems(item, None, 0).is_ok();
            ILFree(Some(item));
            shown
        };
        CoUninitialize();
        shown
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn web_links_pass_only_http_and_https_to_the_system_handler() {
        for address in ["https://example.invalid/article?query=one#part", "http://example.invalid/article"] {
            let url = address.parse().unwrap();
            assert!(dispatch_web_link(&url, |target| {
                assert_eq!(target, address);
                true
            }));
        }
        for address in ["file:///tmp/example", "about:blank", "javascript:void(0)", "tacit://record/example"] {
            let url = address.parse().unwrap();
            assert!(!dispatch_web_link(&url, |_| panic!("unexpected shell launch")));
        }
    }

    #[test]
    fn install_links_carry_only_the_bundled_runtime_and_fixed_arguments() {
        let runtime = Path::new("C:\\Users\\Example User\\AppData\\Local\\Tacit\\runtime");
        let (bun, cli) = (runtime.join("bun.exe"), runtime.join("cli.ts"));
        let args = json!(["--config=NUL", "--no-env-file", cli.to_str().unwrap(), "mcp", "--tool", "mcp"]);
        let decoded = |text: &str| {
            let url = reqwest::Url::parse(&format!("http://localhost/?value={text}")).unwrap();
            url.query_pairs().next().unwrap().1.into_owned()
        };

        let trae = AgentInstaller::Trae.link(&bun, &cli).unwrap();
        let config = trae.strip_prefix("trae-cn://trae.ai-ide/mcp-import?type=stdio&name=tacit&config=").unwrap();
        let entry = base64::engine::general_purpose::STANDARD.decode(decoded(config)).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&entry).unwrap(), json!({ "command": bun.to_str().unwrap(), "args": args }));

        let vscode = AgentInstaller::Vscode.link(&bun, &cli).unwrap();
        let entry = decoded(vscode.strip_prefix("vscode:mcp/install?").unwrap());
        assert_eq!(serde_json::from_str::<Value>(&entry).unwrap(),
            json!({ "name": "tacit", "command": bun.to_str().unwrap(), "args": args }));
        for link in [trae, vscode] {
            assert!(link.is_ascii() && link.len() < 2048 && !link.contains([' ', '"', '\\', '<', '>']), "{link}");
        }
    }
}
