//! In-app updates.
//!
//! Two separate jobs share this file:
//! * the notice: once a day read `latest.json` from the website and, if its `windows` entry is
//!   newer than this build and not skipped, show one line at the top of the timeline;
//! * the install: hand off to `tauri-plugin-updater`, which downloads `windows-update.json`'s
//!   installer, verifies its signature with the public key in `tauri.conf.json`, runs it and
//!   reopens the app.
//!
//! Requests carry no cookies and nothing about this machine (just a fixed `User-Agent`).
//! Release builds only ever talk to [`UPDATE_BASE`]; the `TACIT_UPDATE_BASE` override exists only
//! in builds made with the `test-update-base` cargo feature, which the release script never enables.

use crate::config::{atomic_write, APP_VERSION};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::UpdaterExt;

pub const UPDATE_BASE: &str = "https://tacit.jinso.top";
const LATEST_PATH: &str = "/latest.json";
const MANIFEST_PATH: &str = "/windows-update.json";
const STATE_FILE: &str = "windows-update.json";
const CHECK_INTERVAL_SECS: i64 = 24 * 3600;
const MAX_BODY: usize = 16 * 1024;

/// Where `latest.json` and `windows-update.json` come from.
pub fn update_base() -> String {
    #[cfg(feature = "test-update-base")]
    if let Ok(value) = std::env::var("TACIT_UPDATE_BASE") {
        let trimmed = value.trim().trim_end_matches('/');
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            return trimmed.to_string();
        }
    }
    UPDATE_BASE.to_string()
}

fn test_base_active() -> bool {
    cfg!(feature = "test-update-base") && update_base() != UPDATE_BASE
}

/// Newest version in the `windows` entry of `latest.json`, if it is newer than `current`.
pub fn newer_windows_version(body: &[u8], current: &str) -> Option<String> {
    if body.len() > MAX_BODY {
        return None;
    }
    #[derive(Deserialize)]
    struct Entry {
        version: String,
    }
    #[derive(Deserialize)]
    struct Latest {
        windows: Option<Entry>,
    }
    let latest: Latest = serde_json::from_slice(body).ok()?;
    let version = latest.windows?.version;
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
        let state = self.inner.lock().ok()?;
        let latest = state.latest.as_ref()?;
        // The cached version may be older than this build after an update.
        let newer = semver::Version::parse(latest).ok()? > semver::Version::parse(current).ok()?;
        (newer && state.skipped.as_ref() != Some(latest)).then(|| UpdateNotice {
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
    Client::builder()
        .user_agent("Tacit")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .build()
}

/// Reads `latest.json` and returns the newer Windows version, if any.
async fn fetch_latest(base: &str) -> Result<Option<String>, String> {
    let response = client()
        .map_err(|_| "update_check_failed")?
        .get(format!("{base}{LATEST_PATH}"))
        .send()
        .await
        .map_err(|_| "update_check_failed")?;
    if !response.status().is_success() {
        return Err("update_check_failed".into());
    }
    let body = response.bytes().await.map_err(|_| "update_check_failed")?;
    if body.len() > MAX_BODY {
        return Err("update_check_failed".into());
    }
    Ok(newer_windows_version(&body, APP_VERSION))
}

async fn check_and_record(state: &UpdateState) -> Result<Option<String>, String> {
    let latest = fetch_latest(&update_base()).await?;
    state.record_check(latest.clone(), now_secs());
    Ok(latest)
}

fn updater_configured(app: &AppHandle) -> bool {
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
pub async fn update_notice(state: State<'_, Arc<UpdateState>>) -> Result<Option<UpdateNotice>, String> {
    Ok(state.notice(APP_VERSION))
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
    let manifest = format!("{}{MANIFEST_PATH}", update_base())
        .parse()
        .map_err(|e| fail("update_failed")(&e))?;
    let updater = app
        .updater_builder()
        .endpoints(vec![manifest])
        .map_err(|e| fail("update_failed")(&e))?
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| fail("update_failed")(&e))?;
    let update = updater
        .check()
        .await
        .map_err(|e| fail("update_failed")(&e))?
        .ok_or("no_update")?;
    // `download` verifies the signature against the public key in tauri.conf.json before returning.
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| fail("update_failed")(&e))?;
    // Close the background service and its database before the installer force-stops what is left.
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
        // A later release shows up again; the skipped one stays skipped.
        reloaded.record_check(Some("0.3.0".into()), 2_000_000);
        assert_eq!(reloaded.notice("0.1.0"), Some(UpdateNotice { version: "0.3.0".into() }));
        // Once this build is that new, the cached notice is gone.
        assert_eq!(reloaded.notice("0.3.0"), None);
    }
}
