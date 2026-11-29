//! Pre-capture exclusion policy mirroring collector/Sources/CollectorCore/Policy.swift.
//! Matched apps and private browser windows are never recorded; they only close any open segment.

pub const BLOCKED_APPS: &[&str] = &[
    "1password.exe",
    "bitwarden.exe",
    "protonpass.exe",
    "proton pass.exe",
    "keepass.exe",
    "keepassxc.exe",
    "lastpass.exe",
    "dashlane.exe",
    "enpass.exe",
    "roboform.exe",
    "nordpass.exe",
    "credentialuibroker.exe",
    "lockapp.exe",
    "logonui.exe",
];

pub const BROWSER_APPS: &[&str] = &[
    "msedge.exe",
    "chrome.exe",
    "firefox.exe",
    "brave.exe",
    "opera.exe",
    "opera_gx.exe",
    "vivaldi.exe",
    "arc.exe",
    "chromium.exe",
    "waterfox.exe",
    "librewolf.exe",
    "floorp.exe",
    "tor.exe",
    "360chrome.exe",
    "360chromex.exe",
    "360se.exe",
    "qqbrowser.exe",
    "quark.exe",
    "sogouexplorer.exe",
    "yandex.exe",
    "zen.exe",
];

/// Remote desktop clients and virtual machine viewers: their pixels may show password prompts or
/// private sessions that local UI Automation cannot inspect, so they are never OCR'd and keep only
/// app, window title, and duration.
pub const REMOTE_DISPLAY_APPS: &[&str] = &[
    // Windows Remote Desktop / Windows App
    "mstsc.exe",
    "msrdc.exe",
    "windowsapp.exe",
    // VMware
    "vmware.exe",
    "vmplayer.exe",
    "vmware-vmrc.exe",
    "vmware-view.exe",
    // VirtualBox
    "virtualbox.exe",
    "virtualboxvm.exe",
    // Hyper-V
    "vmconnect.exe",
    // QEMU
    "qemu-system-x86_64.exe",
    "qemu-system-aarch64.exe",
    // Parsec / Moonlight / RustDesk / VNC / Citrix
    "parsecd.exe",
    "parsec.exe",
    "moonlight.exe",
    "rustdesk.exe",
    "vncviewer.exe",
    "tvnviewer.exe",
    "wfica32.exe",
    "cdviewer.exe",
    // AnyDesk / TeamViewer / Sunlogin (向日葵) / ToDesk
    "anydesk.exe",
    "teamviewer.exe",
    "sunloginclient.exe",
    "orayremote.exe",
    "todesk.exe",
];

/// Private/incognito browser window title substrings across major Windows browsers
/// (Edge, Chrome, Firefox, Brave, Opera, Vivaldi, Chromium forks) in English, Simplified
/// Chinese, and Traditional Chinese.
pub const PRIVATE_TITLE_MARKERS: &[&str] = &[
    // Edge (both EN and ZH-CN use "InPrivate")
    "inprivate",
    // Chrome / Chromium
    "incognito",
    "无痕模式",
    "无痕",
    "無痕模式",
    "無痕",
    // Firefox
    "private browsing",
    "隐私浏览",
    "隱私瀏覽",
    // Brave / Vivaldi / Opera / others
    "private window",
    "private mode",
    "private with tor",
    "brave (private)",
    "私密窗口",
    "私密視窗",
    "私密浏览",
    "私人窗口",
    "私人模式",
    "隐私窗口",
    "隐私模式",
    "隐身",
    "隱身",
];

const PRIVATE_CMDLINE_FLAGS: &[&str] = &[
    "--incognito",
    "-incognito",
    "-inprivate",
    "--inprivate",
    "/inprivate",
    "-private-window",
    "--private-window",
    "-private",
    "--private",
    "--tor",
];

pub fn is_browser_app(app: &str) -> bool {
    let lower = app.trim().to_ascii_lowercase();
    BROWSER_APPS.contains(&lower.as_str())
}

pub fn is_remote_display_app(app: &str) -> bool {
    let lower = app.trim().to_ascii_lowercase();
    REMOTE_DISPLAY_APPS.contains(&lower.as_str())
}

fn normalize_title(window: &str) -> String {
    // Edge inserts zero-width spaces (e.g. U+200B in "Microsoft\u{200B} Edge"); strip them before matching.
    window
        .chars()
        .filter(|&c| !matches!(c, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}'))
        .collect::<String>()
        .to_lowercase()
}

/// Tokenize a Windows command line (respecting double-quoted segments) into arguments.
fn split_cmdline_args(cmdline: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_token = false;

    for ch in cmdline.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    args.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            c => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        args.push(current);
    }
    args
}

/// Detect browser private-mode launch flags in a process command line.
/// Note: catches browsers launched directly into private mode (jump list, shortcut, CLI),
/// while title matching also catches private windows opened inside an existing normal browser process.
pub fn has_private_cmdline_flag(app: &str, cmdline: &str) -> bool {
    if !is_browser_app(app) || cmdline.trim().is_empty() {
        return false;
    }
    let args = split_cmdline_args(cmdline);
    // Skip argv[0] (the executable path).
    args.iter().skip(1).any(|arg| {
        let lower = arg.trim().to_ascii_lowercase();
        PRIVATE_CMDLINE_FLAGS.contains(&lower.as_str())
            || lower.starts_with("--incognito=")
            || lower.starts_with("--inprivate=")
            || lower.starts_with("-inprivate=")
    })
}

pub fn should_skip(app: &str, window: &str, extra_blocked: &[&str]) -> bool {
    should_skip_with_cmdline(app, window, None, extra_blocked)
}

pub fn should_skip_with_cmdline(
    app: &str,
    window: &str,
    cmdline: Option<&str>,
    extra_blocked: &[&str],
) -> bool {
    let app_lower = app.trim().to_ascii_lowercase();
    if BLOCKED_APPS.contains(&app_lower.as_str()) {
        return true;
    }
    if extra_blocked
        .iter()
        .any(|b| b.trim().to_ascii_lowercase() == app_lower)
    {
        return true;
    }
    if let Some(cmd) = cmdline {
        if has_private_cmdline_flag(&app_lower, cmd) {
            return true;
        }
    }
    let window_lower = normalize_title(window);
    if PRIVATE_TITLE_MARKERS
        .iter()
        .any(|marker| window_lower.contains(marker))
    {
        return true;
    }
    if is_browser_app(&app_lower) {
        let trimmed = window_lower.trim();
        if trimmed.ends_with("(private)")
            || trimmed.ends_with("[private]")
            || trimmed.contains(" - private - ")
            || trimmed.contains(" — private")
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_windows_password_managers_and_credential_ui() {
        assert!(should_skip("1Password.exe", "Vault", &[]));
        assert!(should_skip("bitwarden.exe", "Bitwarden", &[]));
        assert!(should_skip("keepassxc.exe", "Passwords.kdbx", &[]));
        assert!(should_skip("CredentialUIBroker.exe", "Windows Security", &[]));
        assert!(should_skip("LockApp.exe", "", &[]));
        assert!(should_skip("custombank.exe", "Home", &["custombank.exe"]));
    }

    #[test]
    fn blocks_private_and_incognito_browser_windows_across_browsers_and_locales() {
        // Microsoft Edge (EN & ZH-CN, including U+200B zero-width space)
        assert!(should_skip(
            "msedge.exe",
            "New tab - InPrivate - Microsoft\u{200B} Edge",
            &[]
        ));
        assert!(should_skip(
            "msedge.exe",
            "新建标签页 - [InPrivate] - Microsoft Edge",
            &[]
        ));
        // Google Chrome (EN, ZH-CN, ZH-TW)
        assert!(should_skip(
            "chrome.exe",
            "New Tab - Google Chrome (Incognito)",
            &[]
        ));
        assert!(should_skip(
            "chrome.exe",
            "新标签页 - Google Chrome (无痕模式)",
            &[]
        ));
        assert!(should_skip(
            "chrome.exe",
            "新分頁 - Google Chrome (無痕模式)",
            &[]
        ));
        // Mozilla Firefox (EN, ZH-CN, ZH-TW)
        assert!(should_skip(
            "firefox.exe",
            "Mozilla Firefox (Private Browsing)",
            &[]
        ));
        assert!(should_skip(
            "firefox.exe",
            "新标签页 — Mozilla Firefox 隐私浏览",
            &[]
        ));
        assert!(should_skip(
            "firefox.exe",
            "Mozilla Firefox 隱私瀏覽",
            &[]
        ));
        // Brave (EN, ZH-CN, ZH-TW, Tor)
        assert!(should_skip(
            "brave.exe",
            "New Private Tab - Brave (Private)",
            &[]
        ));
        assert!(should_skip(
            "brave.exe",
            "新建标签页 - 私密窗口 - Brave",
            &[]
        ));
        assert!(should_skip(
            "brave.exe",
            "Private Window with Tor - Brave",
            &[]
        ));
        assert!(should_skip("brave.exe", "私密視窗 - Brave", &[]));
        // Opera & Vivaldi
        assert!(should_skip("opera.exe", "Private mode - Opera", &[]));
        assert!(should_skip("opera.exe", "隐私模式 - Opera", &[]));
        assert!(should_skip("vivaldi.exe", "Private Window - Vivaldi", &[]));
        assert!(should_skip("vivaldi.exe", "隐私窗口 - Vivaldi", &[]));
    }

    #[test]
    fn blocks_private_browsers_detected_via_process_command_line() {
        assert!(should_skip_with_cmdline(
            "chrome.exe",
            "Example Page",
            Some(r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --incognito https://example.com"#),
            &[]
        ));
        assert!(should_skip_with_cmdline(
            "msedge.exe",
            "Example Page",
            Some(r#""C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" -inprivate"#),
            &[]
        ));
        assert!(should_skip_with_cmdline(
            "firefox.exe",
            "Example Page",
            Some(r#""C:\Program Files\Mozilla Firefox\firefox.exe" -private-window"#),
            &[]
        ));
        assert!(should_skip_with_cmdline(
            "brave.exe",
            "Example Page",
            Some(r#""C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe" --tor"#),
            &[]
        ));
        // Non-browser apps with --private flag must not be falsely blocked.
        assert!(!should_skip_with_cmdline(
            "notepad.exe",
            "notes.txt - Notepad",
            Some(r#"notepad.exe --private notes.txt"#),
            &[]
        ));
    }

    #[test]
    fn allows_normal_windows() {
        assert!(!should_skip("notepad.exe", "notes.md - Notepad", &[]));
        assert!(!should_skip(
            "chrome.exe",
            "Rust Documentation - Google Chrome",
            &[]
        ));
        assert!(!should_skip("explorer.exe", "Documents", &[]));
    }

    #[test]
    fn identifies_remote_desktop_and_vm_viewer_apps() {
        for app in [
            "mstsc.exe",
            "MSRDC.EXE",
            "vmware.exe",
            "vmplayer.exe",
            "VirtualBoxVM.exe",
            "VirtualBox.exe",
            "vmconnect.exe",
            "parsecd.exe",
            "AnyDesk.exe",
            "TeamViewer.exe",
            "SunloginClient.exe",
            "ToDesk.exe",
        ] {
            assert!(is_remote_display_app(app), "{app}");
            // Remote desktop clients are still recorded for app/title/duration (not fully skipped).
            assert!(!should_skip(app, "Remote Host", &[]), "{app}");
        }
        assert!(!is_remote_display_app("notepad.exe"));
        assert!(!is_remote_display_app("msedge.exe"));
    }
}
