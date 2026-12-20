use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    App,
    Site,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Rule {
    pub kind: Kind,
    pub value: String,
    pub since: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Closed {
    digest: String,
    since: i64,
    until: i64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Exclusions {
    pub active: Vec<Rule>,
    closed: Vec<Closed>,
}

fn host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let candidate = if trimmed.contains("://") { trimmed.to_owned() } else { format!("https://{trimmed}") };
    let authority = candidate.split_once("://")?.1.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains(['@', '\\']) {
        return None;
    }
    let url = reqwest::Url::parse(&candidate).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.trim_end_matches('.');
    if host.len() > 253 || !host.split('.').all(|label| {
        (1..=63).contains(&label.len()) && !label.starts_with('-') && !label.ends_with('-')
            && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        return None;
    }
    Some(host.to_owned())
}

fn key(kind: Kind, value: &str) -> Option<String> {
    match kind {
        Kind::App => (!value.trim().is_empty() && !value.contains(['/', '\\'])).then(|| value.to_lowercase()),
        Kind::Site => host(value),
    }
}

impl Exclusions {
    pub fn valid(&self) -> bool {
        let time_ok = |time| (0..=9_007_199_254_740_991).contains(&time);
        self.active.iter().all(|rule| time_ok(rule.since) && key(rule.kind, &rule.value).as_ref() == Some(&rule.value))
            && self.closed.iter().all(|rule| time_ok(rule.since) && time_ok(rule.until) && rule.since <= rule.until
                && rule.digest.len() == 64 && rule.digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    }

    pub fn hides_sites(&self) -> bool {
        self.active.iter().any(|rule| rule.kind == Kind::Site)
    }

    pub fn blocks_app(&self, app: &str) -> bool {
        self.active.iter().any(|rule| rule.kind == Kind::App && rule.value == app.to_lowercase())
    }

    pub fn blocks_site(&self, url: Option<&str>) -> bool {
        if !self.hides_sites() {
            return false;
        }
        let Some(domain) = url.and_then(host) else { return true };
        self.active.iter().any(|rule| rule.kind == Kind::Site &&
            (domain == rule.value || domain.strip_suffix(&rule.value).is_some_and(|prefix| prefix.ends_with('.'))))
    }

    pub fn set(&mut self, kind: Kind, value: &str, excluded: bool, now: i64) -> Result<(), &'static str> {
        let value = key(kind, value).ok_or(match kind { Kind::App => "invalid_app", Kind::Site => "invalid_site" })?;
        let existing = self.active.iter().position(|rule| rule.kind == kind && rule.value == value);
        match (excluded, existing) {
            (true, None) => self.active.push(Rule { kind, value, since: now }),
            (false, Some(index)) => {
                let rule = self.active.remove(index);
                let prefix = match kind { Kind::App => "app", Kind::Site => "site" };
                let digest = Sha256::digest(format!("{prefix}:{value}")).iter().map(|byte| format!("{byte:02x}")).collect();
                self.closed.push(Closed { digest, since: rule.since, until: now.max(rule.since) });
            }
            _ => {}
        }
        Ok(())
    }
}

/// Decides for every web page in a window whether its text may be read.
#[cfg(any(windows, test))]
#[derive(Debug, Clone)]
pub(crate) struct PageFilter {
    rules: Exclusions,
    /// Only pages are read, not the titles of other tabs or the suggestions below the address bar.
    pub browser: bool,
}

#[cfg(any(windows, test))]
impl PageFilter {
    pub fn new(rules: &Exclusions, app: &str) -> Option<Self> {
        rules.hides_sites().then(|| Self { rules: rules.clone(), browser: crate::policy::is_browser_app(app) })
    }

    /// `None`: the document has no web address. In a browser that could be any page.
    pub fn allows(&self, address: Option<&str>) -> bool {
        match address {
            Some(_) => !self.rules.blocks_site(address),
            None => !self.browser,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_screen_exclusion_examples() {
        let sample: Value = serde_json::from_str(include_str!("../../../schema/fixtures/screen-exclusions.json")).unwrap();
        let rules: Exclusions = serde_json::from_value(sample.clone()).unwrap();
        assert!(rules.valid());
        for case in sample["cases"].as_array().unwrap() {
            assert_eq!(
                rules.blocks_app(case["app"].as_str().unwrap()) || rules.blocks_site(case["url"].as_str()),
                case["skip"].as_bool().unwrap(), "{case}"
            );
        }
        assert!(rules.blocks_site(None));
        assert!(!Exclusions::default().blocks_site(None));

        assert!(PageFilter::new(&Exclusions::default(), "msedge.exe").is_none());
        let browser = PageFilter::new(&rules, "msedge.exe").unwrap();
        let other = PageFilter::new(&rules, "notepad.exe").unwrap();
        for filter in [&browser, &other] {
            assert!(filter.allows(Some("https://example.net/")));
            assert!(!filter.allows(Some("https://docs.private.example/view")));
        }
        assert!(!browser.allows(None));
        assert!(other.allows(None));
    }
}
