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

pub const PRIVATE_TITLE_MARKERS: &[&str] = &[
    "private browsing",
    "private window",
    "incognito",
    "inprivate",
    "隐私浏览",
    "无痕",
    "私密浏览",
    "隐身",
];

pub fn should_skip(app: &str, window: &str, extra_blocked: &[&str]) -> bool {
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
    let window_lower = window.to_lowercase();
    PRIVATE_TITLE_MARKERS
        .iter()
        .any(|marker| window_lower.contains(marker))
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
    fn blocks_private_and_incognito_browser_windows() {
        assert!(should_skip("msedge.exe", "New tab - InPrivate - Microsoft Edge", &[]));
        assert!(should_skip("chrome.exe", "New Tab - Incognito - Google Chrome", &[]));
        assert!(should_skip("chrome.exe", "新标签页 - 无痕模式", &[]));
        assert!(should_skip("firefox.exe", "Mozilla Firefox (Private Browsing)", &[]));
        assert!(should_skip("firefox.exe", "隐私浏览 - Firefox", &[]));
    }

    #[test]
    fn allows_normal_windows() {
        assert!(!should_skip("notepad.exe", "notes.md - Notepad", &[]));
        assert!(!should_skip("chrome.exe", "Rust Documentation - Google Chrome", &[]));
        assert!(!should_skip("explorer.exe", "Documents", &[]));
    }
}
