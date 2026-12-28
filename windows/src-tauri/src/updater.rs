//! In-app updates.
//!
//! Two separate jobs share this file:
//! * the notice: once a day read `latest.json` from the website and, if its `windows` entry is
//!   newer than this build and not skipped, show one line at the top of the timeline;
//! * the install: hand off to `tauri-plugin-updater`, which downloads `windows-update.json`'s
//!   installer from the fastest source, verifies its signature with the public key in
//!   `tauri.conf.json`, runs it and reopens the app.
//!
//! Requests carry no cookies and nothing about this machine (just a fixed `User-Agent`).
//! Release builds read feeds from [`UPDATE_BASE`]; the `TACIT_UPDATE_BASE` override exists only in
//! builds made with the `test-update-base` cargo feature, which the release script never enables.

use crate::config::{atomic_write, APP_VERSION};
use reqwest::{header, Client, RequestBuilder, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::UpdaterExt;

pub const UPDATE_BASE: &str = "https://tacit.jinso.top";
const LATEST_PATH: &str = "/latest.json";
const MANIFEST_PATH: &str = "/windows-update.json";
const STATE_FILE: &str = "windows-update.json";
const CHECK_INTERVAL_SECS: i64 = 24 * 3600;
const MAX_BODY: usize = 16 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(600);
const MIRROR_FEED_TIMEOUT: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const PROBE_BYTES: usize = 256 * 1024;

#[cfg(any(test, feature = "test-update-base"))]
fn fixture_base(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
        || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some()
    {
        return None;
    }
    Some(url.as_str().trim_end_matches('/').to_owned())
}

#[cfg(any(test, feature = "test-update-base"))]
fn fixture_asset(base: &str, version: &str, asset: &Url) -> bool {
    fixture_base(base).is_some()
        && semver::Version::parse(version).is_ok()
        && asset.as_str() == format!("{base}/Tacit-{version}-e2e-setup.exe")
}

/// Test builds have a different app name and a private profile. Never let an
/// absent or malformed fixture feed install the public app into that profile.
pub fn update_base() -> String {
    #[cfg(feature = "test-update-base")]
    return std::env::var("TACIT_UPDATE_BASE").ok().and_then(|s| fixture_base(&s)).unwrap_or_default();
    #[cfg(not(feature = "test-update-base"))]
    UPDATE_BASE.to_string()
}

fn test_base_active() -> bool {
    cfg!(feature = "test-update-base")
}

fn update_client(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    let builder = builder.user_agent("Tacit").connect_timeout(CONNECT_TIMEOUT);
    if test_base_active() {
        builder.no_proxy().redirect(reqwest::redirect::Policy::none())
    } else {
        builder.https_only(true)
    }
}

#[derive(Deserialize)]
struct WindowsRelease {
    version: String,
    #[serde(default)]
    mirrors: serde_json::Value,
}

fn windows_release(body: &[u8]) -> Option<WindowsRelease> {
    if body.len() > MAX_BODY {
        return None;
    }
    #[derive(Deserialize)]
    struct Latest {
        windows: Option<WindowsRelease>,
    }
    serde_json::from_slice::<Latest>(body).ok()?.windows
}

/// Newest version in the `windows` entry of `latest.json`, if it is newer than `current`.
pub fn newer_windows_version(body: &[u8], current: &str) -> Option<String> {
    let version = windows_release(body)?.version;
    let latest_version = semver::Version::parse(&version).ok()?;
    let current_version = semver::Version::parse(current).ok()?;
    (latest_version > current_version).then_some(version)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
struct Persisted {
    /// Unix seconds of the last successful read of `latest.json`.
    checked_at: i64,
    /// Newest version found then (only if newer than the build that found it).
    latest: Option<String>,
    skipped: Option<String>,
}

pub struct UpdateState {
    data_dir: PathBuf,
    inner: Mutex<Persisted>,
    installing: std::sync::atomic::AtomicBool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct UpdateNotice {
    pub version: String,
}

/// Answer for the settings page's “check for updates”.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    /// False when this build has no update key or feed, so there is nothing to check.
    pub configured: bool,
    pub current_version: String,
    pub available: bool,
    pub version: Option<String>,
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

impl UpdateState {
    pub fn load(data_dir: &Path) -> Self {
        let persisted = std::fs::read_to_string(data_dir.join(STATE_FILE))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Self {
            data_dir: data_dir.to_path_buf(),
            inner: Mutex::new(persisted),
            installing: Default::default(),
        }
    }

    fn save(&self, persisted: &Persisted) {
        if let Ok(json) = serde_json::to_vec_pretty(persisted) {
            let _ = atomic_write(&self.data_dir.join(STATE_FILE), &json);
        }
    }

    fn notice(&self, current: &str) -> Option<UpdateNotice> {
        self.available(current, false)
    }

    fn available(&self, current: &str, include_skipped: bool) -> Option<UpdateNotice> {
        let state = self.inner.lock().ok()?;
        let latest = state.latest.as_ref()?;
        // The cached version may be older than this build after an update.
        let newer = semver::Version::parse(latest).ok()? > semver::Version::parse(current).ok()?;
        (newer && (include_skipped || state.skipped.as_ref() != Some(latest))).then(|| UpdateNotice {
            version: latest.clone(),
        })
    }

    fn due(&self, now: i64) -> bool {
        self.inner
            .lock()
            .map(|state| now - state.checked_at >= CHECK_INTERVAL_SECS || state.checked_at > now)
            .unwrap_or(false)
    }

    fn record_check(&self, latest: Option<String>, now: i64) {
        if let Ok(mut state) = self.inner.lock() {
            state.checked_at = now;
            state.latest = latest;
            self.save(&state);
        }
    }

    fn skip(&self, current: &str) {
        let Some(version) = self.notice(current).map(|n| n.version) else { return };
        if let Ok(mut state) = self.inner.lock() {
            state.skipped = Some(version);
            self.save(&state);
        }
    }
}

fn client() -> Result<Client, reqwest::Error> {
    // No cookie store, no default headers beyond the fixed User-Agent.
    update_client(Client::builder()).timeout(Duration::from_secs(15)).build()
}

async fn read_latest(request: RequestBuilder) -> Result<Vec<u8>, String> {
    let mut response = request.send().await.map_err(|_| "update_check_failed")?;
    if !response.status().is_success() {
        return Err("update_check_failed".into());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "update_check_failed")? {
        if body.len() + chunk.len() > MAX_BODY {
            return Err("update_check_failed".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Reads `latest.json` and returns the newer Windows version, if any.
async fn fetch_latest(base: &str) -> Result<Option<String>, String> {
    let request = client().map_err(|_| "update_check_failed")?.get(format!("{base}{LATEST_PATH}"));
    let body = read_latest(request).await?;
    Ok(newer_windows_version(&body, APP_VERSION))
}

fn update_sources(primary: Url, version: &str, body: &[u8]) -> Vec<Url> {
    let mut sources = vec![primary];
    let Some(release) = windows_release(body).filter(|release| release.version == version) else {
        return sources;
    };
    let Some(mirrors) = release.mirrors.as_array() else { return sources };
    for mirror in mirrors {
        let Some(url) = mirror.as_str().and_then(|value| Url::parse(value).ok()) else { continue };
        if url.scheme() == "https" && url.host_str().is_some() && url.username().is_empty()
            && url.password().is_none() && !sources.contains(&url)
        {
            sources.push(url);
        }
    }
    sources
}

async fn sample_source(client: &Client, source: Url) -> (Url, Option<Duration>) {
    let start = Instant::now();
    let measured = async {
        let mut response = client.get(source.clone())
            .header(header::ACCEPT, "application/octet-stream")
            .header(header::RANGE, format!("bytes=0-{}", PROBE_BYTES - 1))
            .header(header::ACCEPT_ENCODING, "identity")
            .timeout(PROBE_TIMEOUT)
            .send().await.ok()?;
        if !matches!(response.status(), StatusCode::OK | StatusCode::PARTIAL_CONTENT) {
            return None;
        }
        let mut count = 0;
        while let Some(chunk) = response.chunk().await.ok()? {
            count += chunk.len();
            if count >= PROBE_BYTES {
                return Some(start.elapsed());
            }
        }
        None
    }.await;
    (source, measured)
}

fn rank_sources(mut samples: Vec<(Url, Option<Duration>)>) -> Vec<Url> {
    // A source that could not be timed can still work when asked for the whole file.
    samples.sort_by_key(|(_, elapsed)| elapsed.unwrap_or(Duration::MAX));
    samples.into_iter().map(|(source, _)| source).collect()
}

async fn download_from_sources<F: Future<Output = Option<Vec<u8>>>>(
    sources: Vec<Url>,
    mut download: impl FnMut(Url) -> F,
) -> Option<Vec<u8>> {
    for source in sources {
        if let Some(bytes) = download(source).await {
            return Some(bytes);
        }
    }
    None
}

async fn check_and_record(state: &UpdateState) -> Result<Option<String>, String> {
    let latest = fetch_latest(&update_base()).await?;
    state.record_check(latest.clone(), now_secs());
    Ok(latest)
}

pub(crate) fn updater_configured(app: &AppHandle) -> bool {
    if update_base().is_empty() { return false; }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|cfg| cfg.get("pubkey"))
        .and_then(|key| key.as_str())
        .is_some_and(|key| !key.trim().is_empty())
}

/// Background loop: first look a minute after start (so the hub gets the network first), then hourly
/// check whether a day has passed since the last successful read.
pub fn start(app: &AppHandle, data_dir: &Path) {
    let state = Arc::new(UpdateState::load(data_dir));
    app.manage(Arc::clone(&state));
    if !updater_configured(app) {
        return;
    }
    let handle = app.clone();
    let log_dir = data_dir.to_path_buf();
    tauri::async_runtime::spawn(async move {
        let first_wait = if test_base_active() { 2 } else { 60 };
        tokio::time::sleep(Duration::from_secs(first_wait)).await;
        loop {
            if test_base_active() || state.due(now_secs()) {
                let _ = check_and_record(&state).await;
            }
            e2e::auto_install(&handle, &state, &log_dir).await;
            tokio::time::sleep(Duration::from_secs(if test_base_active() { 5 } else { 3600 })).await;
        }
    });
}

/// End-to-end test hook, compiled only into `test-update-base` builds: with
/// `TACIT_UPDATE_AUTO_INSTALL=1` install a found update without a click, and write what happened to
/// `<data dir>/update-e2e.log` (the real error, which the app itself never shows).
mod e2e {
    use super::*;

    #[cfg(not(feature = "test-update-base"))]
    pub fn log(_: &Path, _: &str) {}

    #[cfg(feature = "test-update-base")]
    pub fn log(dir: &Path, text: &str) {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("update-e2e.log")) {
            let _ = writeln!(file, "{} {text}", chrono::Utc::now().to_rfc3339());
        }
    }

    #[cfg(feature = "test-update-base")]
    pub async fn auto_install(app: &AppHandle, state: &UpdateState, dir: &Path) {
        if std::env::var("TACIT_UPDATE_AUTO_INSTALL").as_deref() != Ok("1") || state.notice(APP_VERSION).is_none() {
            return;
        }
        log(dir, &format!("auto install from {}", update_base()));
        match super::install(app, state).await {
            Ok(()) => log(dir, "install returned"),
            Err(error) => log(dir, &format!("install failed: {error}")),
        }
    }

    #[cfg(not(feature = "test-update-base"))]
    pub async fn auto_install(_: &AppHandle, _: &UpdateState, _: &Path) {}
}

#[tauri::command]
pub async fn update_notice(state: State<'_, Arc<UpdateState>>, include_skipped: Option<bool>) -> Result<Option<UpdateNotice>, String> {
    Ok(state.available(APP_VERSION, include_skipped.unwrap_or(false)))
}

#[tauri::command]
pub async fn skip_update(state: State<'_, Arc<UpdateState>>) -> Result<(), String> {
    state.skip(APP_VERSION);
    Ok(())
}

/// Checks now, whatever the last check or a skipped version says.
#[tauri::command]
pub async fn check_update(app: AppHandle, state: State<'_, Arc<UpdateState>>) -> Result<UpdateCheck, String> {
    if !updater_configured(&app) {
        return Ok(UpdateCheck {
            configured: false,
            current_version: APP_VERSION.to_string(),
            available: false,
            version: None,
        });
    }
    let latest = check_and_record(&state).await?;
    Ok(UpdateCheck {
        configured: true,
        current_version: APP_VERSION.to_string(),
        available: latest.is_some(),
        version: latest,
    })
}

/// Downloads the installer, verifies its signature, runs it and reopens the app. On Windows the
/// updater exits this process once the installer has started; the installer closes the background
/// service, replaces the files and starts the new version.
#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, Arc<UpdateState>>) -> Result<(), String> {
    if !updater_configured(&app) {
        return Err("update_unavailable".into());
    }
    if state.installing.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Err("update_in_progress".into());
    }
    let result = install(&app, &state).await;
    state.installing.store(false, std::sync::atomic::Ordering::SeqCst);
    result
}

async fn install(app: &AppHandle, state: &UpdateState) -> Result<(), String> {
    // The app only ever shows a generic failure; test builds also record the real reason.
    let fail = |code: &'static str| move |error: &dyn std::fmt::Display| {
        e2e::log(&state.data_dir, &format!("{code}: {error}"));
        code.to_string()
    };
    let base = update_base();
    if base.is_empty() { return Err("update_unavailable".into()); }
    let manifest = format!("{base}{MANIFEST_PATH}")
        .parse()
        .map_err(|e| fail("update_failed")(&e))?;
    let updater = app
        .updater_builder()
        .endpoints(vec![manifest])
        .map_err(|e| fail("update_failed")(&e))?
        .timeout(INSTALL_TIMEOUT)
        .configure_client(|builder| {
            let builder = builder.user_agent("Tacit").connect_timeout(CONNECT_TIMEOUT);
            #[cfg(feature = "test-update-base")]
            return builder.no_proxy().redirect(updater_http::redirect::Policy::none());
            #[cfg(not(feature = "test-update-base"))]
            builder.https_only(true)
        })
        .build()
        .map_err(|e| fail("update_failed")(&e))?;
    let update = updater
        .check()
        .await
        .map_err(|e| fail("update_failed")(&e))?
        .ok_or("no_update")?;
    #[cfg(feature = "test-update-base")]
    if !fixture_asset(&base, &update.version, &update.download_url) {
        return Err("update_failed".into());
    }
    let mut sources = vec![update.download_url.clone()];
    // Only a public build may use the release mirrors.
    if let Ok(client) = update_client(Client::builder()).timeout(INSTALL_TIMEOUT).build() {
        let request = client.get(format!("{base}{LATEST_PATH}")).timeout(MIRROR_FEED_TIMEOUT);
        if let Ok(body) = read_latest(request).await {
            if !test_base_active() {
                sources = update_sources(update.download_url.clone(), &update.version, &body);
            }
        }
        if sources.len() > 1 {
            let samples = futures_util::future::join_all(sources.into_iter().map(|url| sample_source(&client, url))).await;
            sources = rank_sources(samples);
        }
    }
    let bytes = download_from_sources(sources, |source| {
        let mut candidate = update.clone();
        candidate.download_url = source;
        let report = fail("update_failed");
        async move {
            // `download` verifies every source against the same signature and public key.
            candidate.download(|_, _| {}, || {}).await.map_err(|e| report(&e)).ok()
        }
    }).await.ok_or("update_failed")?;
    // Flush recordings and close the database before the installer starts.
    if !crate::stop_services(app).await {
        return Err("update_in_progress".into());
    }
    if let Err(error) = update.install(bytes) {
        fail("update_failed")(&error);
        // Everything is stopped already; start again on the old version rather than sit idle.
        app.restart();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const LATEST: &str = r#"{
        "mac": { "version": "9.9.9", "url": "x" },
        "windows": { "version": "0.2.0", "url": "https://github.com/JinSooo/tacit/releases/tag/windows-v0.2.0" }
    }"#;

    #[test]
    fn newer_windows_version_reads_only_the_windows_entry() {
        assert_eq!(newer_windows_version(LATEST.as_bytes(), "0.1.0").as_deref(), Some("0.2.0"));
        assert_eq!(newer_windows_version(LATEST.as_bytes(), "0.2.0"), None);
        assert_eq!(newer_windows_version(LATEST.as_bytes(), "0.10.0"), None);
        assert_eq!(newer_windows_version(br#"{"mac":{"version":"9.9.9"}}"#, "0.1.0"), None);
        assert_eq!(newer_windows_version(b"not json", "0.1.0"), None);
        assert_eq!(newer_windows_version(br#"{"windows":{"version":"abc"}}"#, "0.1.0"), None);
        assert_eq!(newer_windows_version(&vec![b' '; MAX_BODY + 1], "0.1.0"), None);
    }

    #[test]
    fn sources_keep_the_manifest_url_then_unique_https_mirrors_for_that_version() {
        let primary = Url::parse("https://example.org/installer.exe").unwrap();
        let mirror = Url::parse("https://mirror.example.org/installer.exe").unwrap();
        let second = Url::parse("https://other.example.org/installer.exe").unwrap();
        let feed = serde_json::json!({
            "mac": { "version": "1.2.3", "mirrors": ["https://example.org/other.dmg"] },
            "windows": { "version": "1.2.3", "mirrors": [
                "http://example.org/plain.exe", 42, "invalid URL", "https://user@example.org/installer.exe",
                primary.as_str(), mirror.as_str(), mirror.as_str(), second.as_str(),
            ] },
        }).to_string();
        assert_eq!(update_sources(primary.clone(), "1.2.3", feed.as_bytes()), [primary.clone(), mirror, second]);
        assert_eq!(update_sources(primary.clone(), "1.2.4", feed.as_bytes()), [primary.clone()]);
        assert_eq!(update_sources(primary.clone(), "0.2.0", LATEST.as_bytes()), [primary]);
    }

    #[test]
    fn ranking_prefers_faster_samples_and_preserves_feed_order_on_ties() {
        let url = |host| Url::parse(&format!("https://{host}.example.org/installer.exe")).unwrap();
        let (primary, unavailable, fast, tied) = (url("primary"), url("unavailable"), url("fast"), url("tied"));
        let slow = Some(Duration::from_millis(800));
        let quick = Some(Duration::from_millis(100));
        assert_eq!(rank_sources(vec![
            (primary.clone(), slow), (unavailable.clone(), None), (fast.clone(), quick), (tied.clone(), quick),
        ]), [fast, tied, primary, unavailable]);
    }

    #[tokio::test]
    async fn download_skips_failed_sources_and_stops_after_the_first_verified_installer() {
        let sources: Vec<_> = ["offline", "bad-signature", "valid", "unused"].map(|host| {
            Url::parse(&format!("https://{host}.example.org/installer.exe")).unwrap()
        }).into();
        let mut attempted = Vec::new();
        let bytes = download_from_sources(sources.clone(), |source| {
            let host = source.host_str().unwrap().to_string();
            let verified = (host == "valid.example.org").then(|| b"example installer".to_vec());
            attempted.push(host);
            std::future::ready(verified)
        }).await;
        assert_eq!(bytes.as_deref(), Some(b"example installer".as_slice()));
        assert_eq!(attempted, ["offline.example.org", "bad-signature.example.org", "valid.example.org"]);

        let mut attempted = Vec::new();
        let bytes = download_from_sources(sources.clone(), |source| {
            attempted.push(source);
            std::future::ready(None)
        }).await;
        assert!(bytes.is_none());
        assert_eq!(attempted, sources);
    }

    #[test]
    fn test_feeds_and_downloads_must_stay_on_the_same_local_fixture() {
        let base = fixture_base(" http://127.0.0.1:9432/releases/ ").unwrap();
        assert_eq!(base, "http://127.0.0.1:9432/releases");
        for unknown in ["", UPDATE_BASE, "http://localhost.invalid", "http://127.0.0.1@remote.invalid",
                        "http://other@localhost", "file:///tmp", "http://127.0.0.1/?override"] {
            assert_eq!(fixture_base(unknown), None);
        }
        let url = format!("{base}/Tacit-1.0.0-e2e-setup.exe");
        assert!(fixture_asset(&base, "1.0.0", &url.parse().unwrap()));
        for other in [url.replace("9432", "9431"), url.replace("-e2e", ""), url.replace("1.0.0", "2.0.0"),
                      url.replace("127.0.0.1", "example.org")] {
            assert!(!fixture_asset(&base, "1.0.0", &other.parse().unwrap()));
        }
    }

    #[cfg(not(feature = "test-update-base"))]
    #[test]
    fn release_builds_ignore_the_base_override() {
        std::env::set_var("TACIT_UPDATE_BASE", "http://127.0.0.1:9999");
        assert_eq!(update_base(), "https://tacit.jinso.top");
        assert!(!test_base_active());
    }

    #[test]
    fn notice_skips_a_skipped_version_and_survives_restart() {
        let dir = tempdir().unwrap();
        let state = UpdateState::load(dir.path());
        assert!(state.due(1_000_000));
        state.record_check(Some("0.2.0".into()), 1_000_000);
        assert!(!state.due(1_000_000 + 3600));
        assert!(state.due(1_000_000 + CHECK_INTERVAL_SECS));
        assert_eq!(state.notice("0.1.0"), Some(UpdateNotice { version: "0.2.0".into() }));
        state.skip("0.1.0");
        assert_eq!(state.notice("0.1.0"), None);

        let reloaded = UpdateState::load(dir.path());
        assert_eq!(reloaded.notice("0.1.0"), None);
        assert_eq!(reloaded.available("0.1.0", true), Some(UpdateNotice { version: "0.2.0".into() }));
        // A later release shows up again; the skipped one stays skipped.
        reloaded.record_check(Some("0.3.0".into()), 2_000_000);
        assert_eq!(reloaded.notice("0.1.0"), Some(UpdateNotice { version: "0.3.0".into() }));
        // Once this build is that new, the cached notice is gone.
        assert_eq!(reloaded.notice("0.3.0"), None);
    }
}
