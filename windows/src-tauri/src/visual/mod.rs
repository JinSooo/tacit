//! Local-only foreground images. Only a filtered event enters the record queue.
use crate::{
    config::{atomic_write, is_redirected},
    device::binding::{read_hub_binding, BindingPhase},
    AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime},
};
use tauri::State;
#[cfg(windows)]
pub(crate) mod capture;
mod models;
#[cfg(any(windows, test))]
mod payload;
#[cfg(any(windows, test))]
mod policy;
use models::{models, Model};
const PREFS: &str = "visual-settings.json";
const ERROR: &str = "visual_unavailable";
static LOCK: Mutex<()> = Mutex::new(());
static FAILED: AtomicBool = AtomicBool::new(false);
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Options {
    save: Option<bool>,
    // Only old MiniMax installations use this flag. New grants pin the exact connection.
    cloud: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selection: Option<[u8; 32]>,
    days: u32,
    revision: u64,
}

fn load(dir: &Path) -> Result<Options, String> {
    match fs::read(dir.join(PREFS)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| ERROR.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Options {
            save: None,
            cloud: false,
            selection: None,
            days: 30,
            revision: 0,
        }),
        _ => Err(ERROR.into()),
    }
}
fn write(dir: &Path, o: Options) -> Result<(), String> {
    atomic_write(
        &dir.join(PREFS),
        &serde_json::to_vec(&o).map_err(|_| ERROR)?,
    )
    .map_err(|_| ERROR.into())
}
pub(crate) fn initialize(dir: &Path, fresh: bool) {
    if fresh && !dir.join(PREFS).exists() {
        if let Ok(mut o) = load(dir) {
            o.save = Some(true);
            if write(dir, o).is_err() {
                FAILED.store(true, Ordering::Relaxed)
            }
        }
    }
    #[cfg(all(windows, not(test)))]
    {
        let dir = dir.to_owned();
        std::thread::spawn(move || loop {
            if let Ok(_guard) = LOCK.lock() {
                if load(&dir).and_then(|o| purge(&dir, o.days, false)).is_err() {
                    FAILED.store(true, Ordering::Relaxed)
                }
            }
            std::thread::sleep(Duration::from_secs(3600));
        });
    }
}
fn local(dir: &Path) -> Option<u64> {
    let b = read_hub_binding(dir).ok()?;
    (b.phase == BindingPhase::Local).then_some(b.generation)
}
fn folder(dir: &Path) -> Result<PathBuf, String> {
    let p = dir.join("visual-frames");
    match fs::symlink_metadata(&p) {
        Ok(m) if is_redirected(&m) || !m.is_dir() => Err(ERROR.into()),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(ERROR.into()),
        _ => Ok(p),
    }
}
fn path(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if id.len() != 26
        || !id
            .bytes()
            .all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b))
    {
        return Err(ERROR.into());
    }
    Ok(folder(dir)?.join(format!("{id}.frame")))
}
fn expired(m: &fs::Metadata, days: u32) -> Result<bool, String> {
    if !m.is_file() || is_redirected(m) {
        return Err(ERROR.into());
    }
    Ok(days > 0
        && SystemTime::now()
            .duration_since(m.modified().map_err(|_| ERROR)?)
            .unwrap_or_default()
            .as_secs()
            >= u64::from(days) * 86400)
}
pub(crate) fn discard(dir: &Path, id: &str) -> Result<(), String> {
    let file = path(dir, id)?;
    match fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(ERROR.into()),
    }
}
fn purge(dir: &Path, days: u32, all: bool) -> Result<(), String> {
    if !all && days == 0 {
        return Ok(());
    }
    let folder = folder(dir)?;
    if !folder.try_exists().map_err(|_| ERROR)? {
        return Ok(());
    }
    let mut result = Ok(());
    for f in fs::read_dir(folder).map_err(|_| ERROR)? {
        let Ok(entry) = f else {
            result = Err(ERROR.into());
            continue;
        };
        let file = entry.path();
        let Some(id) = file
            .file_name()
            .and_then(|v| v.to_str())
            .and_then(|s| s.strip_suffix(".frame"))
        else {
            continue;
        };
        if path(dir, id).is_err() {
            continue;
        }
        let m = match fs::symlink_metadata(&file) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                result = Err(ERROR.into());
                continue;
            }
        };
        match expired(&m, days) {
            Ok(remove) if remove || all => {
                if let Err(e) = discard(dir, id) {
                    result = Err(e);
                }
            }
            Err(e) => result = Err(e),
            _ => {}
        }
    }
    result
}

#[derive(Serialize)]
pub(crate) struct Status {
    #[serde(flatten)]
    options: Options,
    local: bool,
    models: Vec<Model>,
    selected: String,
    failed: bool,
}
fn status(dir: &Path) -> Result<Status, String> {
    let options = load(dir)?;
    let models = models(dir);
    let selected = if options.cloud || options.selection.is_some() {
        models
            .iter()
            .find(|m| m.selected(options))
            .map(|m| m.id.clone())
            .unwrap_or_else(|| "paused".into())
    } else {
        "off".into()
    };
    Ok(Status {
        options,
        local: local(dir).is_some(),
        models,
        selected,
        failed: FAILED.load(Ordering::Relaxed),
    })
}
#[tauri::command]
pub(crate) fn visual_settings(state: State<'_, Arc<AppState>>) -> Result<Status, String> {
    status(&state.paths.data_dir)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Change {
    Save(bool),
    Model(Option<String>),
    Days(u32),
    Clear,
}
#[cfg(windows)]
fn verify_model(dir: &Path, revision: u64, id: &str) -> Result<(u64, Model), String> {
    let generation = local(dir).ok_or(ERROR)?;
    let target = models(dir).into_iter().find(|m| m.id == id).ok_or(ERROR)?;
    let current =
        || local(dir) == Some(generation) && load(dir).is_ok_and(|o| o.revision == revision);
    if !capture::verify(dir, &target, &current) {
        return Err(ERROR.into());
    }
    Ok((generation, target))
}

#[cfg(not(windows))]
fn verify_model(_: &Path, _: u64, _: &str) -> Result<(u64, Model), String> {
    Err(ERROR.into())
}

fn update(dir: &Path, revision: u64, change: Change) -> Result<Status, String> {
    // Never hold the image store lock while testing the new service.
    let verified = match &change {
        Change::Model(Some(id)) => Some(verify_model(dir, revision, id)?),
        _ => None,
    };
    let _lock = LOCK.lock().map_err(|_| ERROR)?;
    let mut o = load(dir)?;
    if revision != o.revision {
        return Err(ERROR.into());
    }
    let mut clean = false;
    let mut all = false;
    match change {
        Change::Save(v) => {
            if v && local(dir).is_none() {
                return Err(ERROR.into());
            }
            o.save = Some(v)
        }
        Change::Model(_) => {
            o.cloud = false;
            o.selection = if let Some((generation, target)) = verified {
                if local(dir) != Some(generation) || !models(dir).contains(&target) {
                    return Err(ERROR.into());
                }
                Some(target.digest)
            } else {
                None
            };
        }
        Change::Days(n) => {
            clean = n != 0 && (o.days == 0 || n < o.days);
            o.days = n
        }
        Change::Clear => {
            clean = true;
            all = true
        }
    }
    o.revision = o.revision.checked_add(1).ok_or(ERROR)?;
    write(dir, o)?;
    if matches!(change, Change::Model(_)) {
        FAILED.store(false, Ordering::Relaxed);
    }
    if clean {
        purge(dir, o.days, all)?
    }
    status(dir)
}
#[tauri::command]
pub(crate) async fn visual_update(
    state: State<'_, Arc<AppState>>,
    revision: u64,
    change: Change,
) -> Result<Status, String> {
    let dir = state.paths.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || update(&dir, revision, change))
        .await
        .map_err(|_| ERROR)?
}
#[tauri::command]
pub(crate) async fn visual_preview(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let dir = state.paths.data_dir.clone();
        tauri::async_runtime::spawn_blocking(move || capture::preview(&dir, &id))
            .await
            .map_err(|_| ERROR.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (state, id);
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn visual_desktop_policy() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../../schema/fixtures/visual-frames.json"
        ))
        .unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        initialize(dir, false);
        assert_eq!(load(dir).unwrap().save, None);
        initialize(dir, true);
        let o = load(dir).unwrap();
        assert_eq!(o.days, cases["days"].as_u64().unwrap() as u32);
        assert!(o.save == Some(true) && !o.cloud);
        for case in cases["probeAnswers"].as_array().unwrap() {
            let expected = ["yellow", "green", "black", "blue", "red"];
            assert_eq!(
                policy::probe_matches(case[0].as_str().unwrap(), &expected),
                case[1].as_bool().unwrap()
            );
        }
        for case in cases["descriptions"].as_array().unwrap() {
            let s = case[0].as_str().unwrap();
            assert_eq!(
                policy::caption(s).is_some(),
                case[1].as_bool().unwrap(),
                "{s}"
            );
        }
    }
    #[test]
    fn visual_expiry_clear_and_revision() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        initialize(dir, true);
        fs::create_dir(folder(dir).unwrap()).unwrap();
        let old = path(dir, &crate::record::make_ulid(1)).unwrap();
        let new = path(dir, &crate::record::make_ulid(2)).unwrap();
        for file in [&old, &new] {
            fs::write(file, b"fixture").unwrap()
        }
        fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(3 * 86400))
            .unwrap();
        update(dir, 0, Change::Days(0)).unwrap();
        assert!(old.exists());
        assert!(update(dir, 0, Change::Clear).is_err());
        update(dir, 1, Change::Days(2)).unwrap();
        assert!(!old.exists() && new.exists());
        assert!(path(dir, "../history").is_err());
        update(dir, 2, Change::Clear).unwrap();
        assert!(!new.exists());
    }
    #[test]
    fn visual_pins_endpoint_and_key_slot() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let config = dir.join("models.json");
        let cases: Value = serde_json::from_str(include_str!(
            "../../../../schema/fixtures/visual-frames.json"
        ))
        .unwrap();
        for sample in cases["models"].as_array().unwrap() {
            fs::write(&config, sample["config"].to_string()).unwrap();
            assert_eq!(
                serde_json::json!(models(dir).iter().map(|m| &m.base).collect::<Vec<_>>()),
                sample["bases"]
            );
        }
        let mut settings = serde_json::json!({"tiers":{"day":{"model":"MiniMax-M3.1-Flash","provider":"openai-compatible","base_url":"https://api.minimax.cn/v1"}}});
        fs::write(&config, settings.to_string()).unwrap();
        fs::write(
            dir.join(PREFS),
            r#"{"save":true,"cloud":true,"days":30,"revision":0}"#,
        )
        .unwrap();
        let first = status(dir).unwrap();
        assert_eq!(first.selected, first.models[0].id);
        let mut grant = first.options;
        grant.selection = Some(first.models[0].digest);
        settings["tiers"]["day"]["base_url"] = "https://example.org/v1".into();
        fs::write(&config, settings.to_string()).unwrap();
        assert_eq!(status(dir).unwrap().selected, "paused");
        assert!(!models(dir)[0].selected(grant));
        assert!(update(dir, 0, Change::Model(Some(first.selected))).is_err());
        assert_eq!(update(dir, 0, Change::Model(None)).unwrap().selected, "off");
    }
}
