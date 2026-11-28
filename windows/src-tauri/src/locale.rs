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
    use windows::Win32::Globalization::GetUserDefaultLocaleName;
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
}
