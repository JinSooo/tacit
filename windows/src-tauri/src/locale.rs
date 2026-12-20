use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Zh,
    En,
}

impl Lang {
    pub fn detect() -> Self {
        if let Ok(v) = std::env::var("TACIT_LANG") {
            let low = v.trim().to_ascii_lowercase();
            if low.starts_with("zh") {
                return Self::Zh;
            }
            if low.starts_with("en") {
                return Self::En;
            }
        }
        #[cfg(windows)]
        {
            if let Some(locale) = windows_locale() {
                return from_locale_tag(&locale);
            }
        }
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(val) = std::env::var(key) {
                if !val.trim().is_empty() {
                    return from_locale_tag(&val);
                }
            }
        }
        Self::En
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::Zh => "zh",
            Self::En => "en",
        }
    }

    pub fn pick<'a>(self, zh: &'a str, en: &'a str) -> &'a str {
        match self {
            Self::Zh => zh,
            Self::En => en,
        }
    }
}

/// The language the user chose in settings (`ui-language` in the data folder); `None` follows the system.
pub fn preference(data_dir: &Path) -> Option<Lang> {
    match std::fs::read_to_string(data_dir.join("ui-language")) {
        Ok(value) if value == "zh" => Some(Lang::Zh),
        Ok(value) if value == "en" => Some(Lang::En),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !crate::config::uses_new_appearance(data_dir) => Some(Lang::Zh),
        _ => None,
    }
}

/// The language Tacit's own status text should use right now. Read on every use, so a change in
/// settings applies at once.
pub fn resolve(data_dir: &Path, system: Lang) -> Lang {
    resolve_with(data_dir, || if cfg!(windows) { Lang::detect() } else { system })
}

fn resolve_with(data_dir: &Path, system: impl FnOnce() -> Lang) -> Lang {
    preference(data_dir).unwrap_or_else(system)
}

/// Status text that Rust has already produced, with a stable code for each, in both languages.
fn known_messages() -> &'static [(&'static str, String, String)] {
    static TABLE: OnceLock<Vec<(&'static str, String, String)>> = OnceLock::new();
    TABLE.get_or_init(|| {
        use crate::hub_supervisor::{setup_error_message, startup_message_for_code, unreachable_message};
        use crate::plugins::plugin_failure_message;
        let mut table: Vec<(&'static str, String, String)> = Vec::new();
        let mut add = |code: &'static str, zh: String, en: String| table.push((code, zh, en));
        for code in [
            "bundle_incomplete", "bun_too_old", "database", "db_key_missing", "db_key_unreadable",
            "db_open_failed", "disk_full", "port_in_use", "background_blocked", "service_unhealthy",
        ] {
            add(code, setup_error_message(Some(code), Lang::Zh), setup_error_message(Some(code), Lang::En));
        }
        add("db_migration_failed", setup_error_message(Some("db_migration_failed"), Lang::Zh),
            setup_error_message(Some("db_migration_failed"), Lang::En));
        add("setup_failed", setup_error_message(None, Lang::Zh), setup_error_message(None, Lang::En));
        for code in ["db_key_missing", "db_key_unreadable", "db_open_failed", "db_migration_failed", "port_in_use"] {
            add(code, startup_message_for_code(Some(code), Lang::Zh), startup_message_for_code(Some(code), Lang::En));
        }
        add("startup_failed", startup_message_for_code(None, Lang::Zh), startup_message_for_code(None, Lang::En));
        add("unreachable", unreachable_message(Lang::Zh), unreachable_message(Lang::En));
        for (code, failure) in [("plugin_permission", Some("permission")), ("plugin_missing_file", Some("missing_file")),
            ("plugin_network", Some("network")), ("plugin_storage", Some("storage")),
            ("plugin_interrupted", Some("interrupted")), ("plugin_protocol", Some("protocol")),
            ("plugin_rejected", Some("rejected")), ("plugin_cleanup", Some("cleanup")), ("plugin_sandbox", Some("sandbox")), ("plugin_timeout", Some("timeout")), ("plugin_failed", None)] {
            add(code, plugin_failure_message(failure, Lang::Zh), plugin_failure_message(failure, Lang::En));
        }
        table
    })
}

/// Fixed category of a status message Tacit wrote itself (for diagnostics), without the text.
pub fn message_code(message: &str) -> Option<&'static str> {
    known_messages().iter().find(|(_, zh, en)| message == zh || message == en).map(|(code, _, _)| *code)
}

/// A status message written earlier, in the language chosen now. Anything else (for example text
/// from another program) is returned unchanged.
pub fn localize_known(message: &str, lang: Lang) -> String {
    known_messages().iter()
        .find(|(_, zh, en)| message == zh || message == en)
        .map(|(_, zh, en)| lang.pick(zh, en).to_string())
        .unwrap_or_else(|| message.to_string())
}

pub fn from_locale_tag(tag: &str) -> Lang {
    let lower = tag.trim().to_ascii_lowercase();
    if lower.starts_with("zh") {
        Lang::Zh
    } else {
        Lang::En
    }
}

#[cfg(windows)]
fn windows_locale() -> Option<String> {
    use windows::Win32::Globalization::{GetUserDefaultLocaleName, GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
    use windows_core::PWSTR;
    let mut count = 0;
    let mut size = 0;
    if unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, PWSTR::null(), &mut size) }.is_ok()
        && size > 1
    {
        let mut languages = vec![0; size as usize];
        if unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, PWSTR(languages.as_mut_ptr()), &mut size) }.is_ok() {
            if let Some(end) = languages.iter().position(|&unit| unit == 0).filter(|&end| end > 0) {
                return String::from_utf16(&languages[..end]).ok();
            }
        }
    }
    let mut buf = [0u16; 85];
    let len = unsafe { GetUserDefaultLocaleName(&mut buf) };
    if len <= 1 {
        return None;
    }
    String::from_utf16(&buf[..(len as usize - 1)]).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_tag_resolution() {
        assert_eq!(from_locale_tag("zh-CN"), Lang::Zh);
        assert_eq!(from_locale_tag("zh_Hans_CN.UTF-8"), Lang::Zh);
        assert_eq!(from_locale_tag("en-US"), Lang::En);
        assert_eq!(from_locale_tag("ja-JP"), Lang::En);
    }

    #[test]
    fn preference_file_overrides_the_system_language_and_is_read_every_time() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(resolve_with(dir.path(), || Lang::Zh), Lang::Zh);
        std::fs::write(dir.path().join("ui-language"), "en").unwrap();
        assert_eq!(resolve_with(dir.path(), || Lang::Zh), Lang::En);
        std::fs::write(dir.path().join("ui-language"), "zh").unwrap();
        assert_eq!(resolve_with(dir.path(), || Lang::En), Lang::Zh);
        std::fs::write(dir.path().join("ui-language"), "auto").unwrap();
        assert_eq!(resolve_with(dir.path(), || Lang::En), Lang::En);
    }

    #[test]
    fn automatic_language_reads_the_current_system_value() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ui-language");
        std::fs::write(&path, "auto").unwrap();
        assert_eq!(resolve_with(dir.path(), || Lang::En), Lang::En);
        assert_eq!(resolve_with(dir.path(), || Lang::Zh), Lang::Zh);
        std::fs::write(&path, "en").unwrap();
        assert_eq!(resolve_with(dir.path(), || panic!("explicit preference")), Lang::En);
    }

    #[test]
    fn missing_preference_preserves_chinese_on_existing_installations() {
        let fresh = tempfile::tempdir().unwrap();
        assert!(crate::config::claim_first_start(fresh.path()));
        assert_eq!(resolve_with(fresh.path(), || Lang::En), Lang::En);
        let existing = tempfile::tempdir().unwrap();
        std::fs::write(existing.path().join(crate::config::COLLECTOR_FILE), "{}").unwrap();
        assert_eq!(preference(existing.path()), Some(Lang::Zh));
        assert_eq!(resolve_with(existing.path(), || Lang::En), Lang::Zh);
        std::fs::write(existing.path().join("ui-language"), "auto").unwrap();
        assert_eq!(resolve_with(existing.path(), || Lang::En), Lang::En);
    }

    #[test]
    fn earlier_status_text_follows_a_language_change() {
        let zh = crate::hub_supervisor::startup_message_for_code(Some("db_key_missing"), Lang::Zh);
        let en = crate::hub_supervisor::startup_message_for_code(Some("db_key_missing"), Lang::En);
        assert_eq!(localize_known(&zh, Lang::En), en);
        assert_eq!(localize_known(&en, Lang::Zh), zh);
        assert_eq!(message_code(&zh), Some("db_key_missing"));
        assert_eq!(localize_known("outbox save failed: disk", Lang::En), "outbox save failed: disk");
        assert_eq!(message_code("HTTP 500"), None);
        let plugin = crate::plugins::plugin_failure_message(Some("timeout"), Lang::Zh);
        assert_eq!(localize_known(&plugin, Lang::En), crate::plugins::plugin_failure_message(Some("timeout"), Lang::En));
    }

    #[test]
    fn every_known_message_differs_between_languages_and_maps_back_to_its_code() {
        for (code, zh, en) in known_messages() {
            assert_ne!(zh, en, "{code}");
            assert_eq!(localize_known(zh, Lang::En), *en, "{code}");
            assert_eq!(localize_known(en, Lang::Zh), *zh, "{code}");
            assert!(message_code(zh).is_some() && message_code(en).is_some(), "{code}");
        }
    }
}
