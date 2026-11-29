//! Background downloader for the Windows hybrid OCR model (`PP-OCRv6_small_rec_onnx`).
//!
//! Mirrors `audio::models::BunModels`: delegates to `bun hub/src/cli.ts ocr-models` so files are
//! fetched from the mirrored/pinned sources, verified by sha256, and moved atomically into
//! `<data dir>/models/ocr/`. Runs silently in the background when Screen text or WeChat
//! conversations is enabled; if a download fails, waits at least 6 hours in this process before
//! trying again.

use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const DIR_NAME: &str = "ocr";
pub const MODEL_FILE: &str = "ppocrv6_small_rec.onnx";
pub const DICT_FILE: &str = "ppocrv6_small_rec.yml";
pub const FILES: [&str; 2] = [MODEL_FILE, DICT_FILE];

/// Minimum wait in the same process after a failed download before trying again.
pub const RETRY_COOLDOWN: Duration = Duration::from_secs(6 * 3600);
const LOCK_RETRY: Duration = Duration::from_secs(30);
const LOCK_FILE: &str = ".ocr-download.lock";

pub fn ocr_models_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("models").join(DIR_NAME)
}

pub fn model_path(model_dir: &Path) -> PathBuf {
    model_dir.join(MODEL_FILE)
}

pub fn dict_path(model_dir: &Path) -> PathBuf {
    model_dir.join(DICT_FILE)
}

pub fn models_ready(data_dir: &Path) -> bool {
    models_ready_in_dir(&ocr_models_dir(data_dir))
}

pub fn models_ready_in_dir(model_dir: &Path) -> bool {
    FILES.iter().all(|f| model_dir.join(f).is_file())
}

/// The CLI prints `ocr_models_error:<category>` on stderr when it fails.
pub fn failure_category(stderr: &str) -> String {
    stderr
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("ocr_models_error:"))
        .map(|c| c.trim().to_string())
        .filter(|c| {
            !c.is_empty()
                && c.len() < 32
                && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        })
        .unwrap_or_else(|| "unknown".to_string())
}

type Runner = Arc<dyn Fn(&Mutex<State>) -> Result<(), String> + Send + Sync>;

fn try_download_lock(model_dir: &Path) -> io::Result<Option<File>> {
    std::fs::create_dir_all(model_dir)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // The exclusive share mode lives on the open file object, including an inherited
        // handle. A collector crash therefore leaves the lock with Bun until Bun exits.
        match options.share_mode(0).open(model_dir.join(LOCK_FILE)) {
            Ok(file) => Ok(Some(file)),
            Err(error) if error.raw_os_error() == Some(32) => Ok(None), // ERROR_SHARING_VIOLATION
            Err(error) => Err(error),
        }
    }
    #[cfg(not(windows))]
    {
        let file = options.open(model_dir.join(LOCK_FILE))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(error)) => Err(error),
        }
    }
}

fn run_downloader(
    state: &Mutex<State>,
    data_dir: &Path,
    bun_exe: &Path,
    hub_cli: &Path,
) -> Result<(), String> {
    if !bun_exe.is_file() || !hub_cli.is_file() {
        return Err("missing_install".into());
    }
    let lock = try_download_lock(&ocr_models_dir(data_dir))
        .map_err(|_| "disk".to_string())?
        .ok_or_else(|| "busy".to_string())?;
    let mut command = Command::new(bun_exe);
    command
        .arg(hub_cli)
        .arg("ocr-models")
        .env("RA_DATA_DIR", data_dir)
        // This command never reads stdin. Passing the lock handle lets Bun retain exclusivity
        // even if the app crashes, and the OS releases it when the final handle closes.
        .stdin(Stdio::from(lock))
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut stderr = {
        let mut state = state.lock().unwrap_or_else(|e| e.into_inner());
        if state.stopped {
            return Ok(());
        }
        let mut child = command.spawn().map_err(|_| "missing_install".to_string())?;
        drop(command);
        let stderr = child.stderr.take().expect("piped download stderr");
        state.child = Some(child);
        stderr
    };

    // Drain stderr outside the lock so exit can kill the child even while this thread is reading.
    let mut output = Vec::new();
    let _ = stderr.read_to_end(&mut output);
    loop {
        {
            let mut state = state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(child) = state.child.as_mut() else {
                return Ok(()); // Shutdown already killed and reaped the child.
            };
            match child.try_wait() {
                Ok(Some(status)) => {
                    state.child = None;
                    return if status.success() {
                        Ok(())
                    } else {
                        Err(failure_category(&String::from_utf8_lossy(&output)))
                    };
                }
                Ok(None) => {}
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    state.child = None;
                    return Err("unknown".to_string());
                }
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[derive(Default)]
struct State {
    running: bool,
    verified: bool,
    /// When the files last passed the hub's sha256 check in this process.
    verified_at: Option<Instant>,
    stopped: bool,
    child: Option<Child>,
    last_busy_at: Option<Instant>,
    last_failed_at: Option<Instant>,
    last_failure: Option<String>,
}

pub struct OcrModelDownloader {
    data_dir: PathBuf,
    cooldown: Duration,
    runner: Runner,
    state: Arc<Mutex<State>>,
}

impl OcrModelDownloader {
    pub fn new(data_dir: PathBuf, bun_exe: PathBuf, hub_cli: PathBuf) -> Self {
        let data_for_run = data_dir.clone();
        let runner: Runner = Arc::new(move |state| {
            run_downloader(state, &data_for_run, &bun_exe, &hub_cli)
        });
        Self::with_runner(data_dir, RETRY_COOLDOWN, runner)
    }

    fn with_runner(data_dir: PathBuf, cooldown: Duration, runner: Runner) -> Self {
        Self {
            data_dir,
            cooldown,
            runner,
            state: Arc::default(),
        }
    }

    pub fn ready(&self) -> bool {
        models_ready(&self.data_dir)
    }

    pub fn last_failure(&self) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_failure
            .clone()
    }

    /// Permanently stop new checks and reap the child on app exit.
    pub fn shutdown(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.stopped = true;
        if let Some(mut child) = state.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn verified(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).verified
    }

    /// Check even existing files once per process, then retry missing files or failed checks.
    pub fn ensure_background(&self) -> bool {
        self.start(false)
    }

    /// A failed session load invalidates the verification, even if both files still exist.
    pub fn repair_background(&self) -> bool {
        self.start(true)
    }

    fn start(&self, repair: bool) -> bool {
        let now = Instant::now();
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.running || state.stopped {
                return false;
            }
            // A failed session load asks for a re-check, but files that passed the check within
            // the cooldown are not hashed again (each new reader would otherwise ask again).
            let recently_verified = state
                .verified_at
                .is_some_and(|at| now.saturating_duration_since(at) < self.cooldown);
            if !self.ready() || (repair && !recently_verified) {
                state.verified = false;
            }
            if state.verified || state.last_busy_at.is_some_and(|at| at.elapsed() < LOCK_RETRY) {
                return false;
            }
            if state
                .last_failed_at
                .is_some_and(|at| now.saturating_duration_since(at) < self.cooldown)
            {
                return false;
            }
            state.running = true;
        }

        let runner = Arc::clone(&self.runner);
        let state = Arc::clone(&self.state);
        let spawned = std::thread::Builder::new()
            .name("tacit-ocr-models".into())
            .spawn(move || {
                let outcome = (runner)(&state);
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                guard.running = false;
                if guard.stopped {
                    return;
                }
                match outcome {
                    Ok(()) => {
                        guard.verified = true;
                        guard.verified_at = Some(Instant::now());
                        guard.last_failed_at = None;
                        guard.last_failure = None;
                    }
                    Err(category) if category == "busy" => {
                        guard.last_busy_at = Some(Instant::now());
                    }
                    Err(category) => {
                        if std::env::var_os("TACIT_SCREEN_TEXT_TRACE").is_some() {
                            eprintln!("[screen-text] ocr model download failed: {category}");
                        }
                        guard.last_failed_at = Some(Instant::now());
                        guard.last_failure = Some(category);
                    }
                }
            });
        if spawned.is_err() {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.running = false;
            guard.last_failed_at = Some(Instant::now());
            guard.last_failure = Some("unknown".to_string());
            return false;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    fn wait_until(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(2);
        while !condition() {
            assert!(Instant::now() < deadline, "download state did not settle");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn download_lock_is_exclusive_per_directory_and_reopens_after_release() {
        let first_dir = tempfile::tempdir().unwrap();
        let other_dir = tempfile::tempdir().unwrap();
        let first = try_download_lock(first_dir.path()).unwrap().unwrap();
        assert!(try_download_lock(first_dir.path()).unwrap().is_none());
        assert!(try_download_lock(other_dir.path()).unwrap().is_some());
        drop(first);
        assert!(try_download_lock(first_dir.path()).unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_kills_download_and_releases_child_owned_lock() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bun = dir.path().join("fake-bun");
        let script = dir.path().join("cli.ts");
        std::fs::write(&bun, "#!/bin/sh\nexec /bin/sleep 30\n").unwrap();
        std::fs::set_permissions(&bun, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(&script, "").unwrap();
        let dl = OcrModelDownloader::new(dir.path().to_path_buf(), bun, script);
        assert!(dl.ensure_background());
        wait_until(|| dl.state.lock().unwrap().child.is_some());
        let model_dir = ocr_models_dir(dir.path());
        assert!(try_download_lock(&model_dir).unwrap().is_none());

        dl.shutdown();
        assert!(!dl.ensure_background());
        assert!(try_download_lock(&model_dir).unwrap().is_some());
    }

    #[test]
    fn failure_category_is_taken_from_the_last_ocr_marker_line() {
        assert_eq!(
            failure_category("downloading\nocr_models_error:network\n"),
            "network"
        );
        assert_eq!(failure_category("ocr_models_error:checksum"), "checksum");
        assert_eq!(failure_category("audio_models_error:network"), "unknown");
        assert_eq!(failure_category("ocr_models_error:../../x"), "unknown");
        assert_eq!(failure_category(""), "unknown");
    }

    #[test]
    fn ready_requires_both_onnx_and_yml_files() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!models_ready(dir.path()));
        let ocr_dir = ocr_models_dir(dir.path());
        std::fs::create_dir_all(&ocr_dir).unwrap();
        std::fs::write(ocr_dir.join(MODEL_FILE), b"onnx").unwrap();
        assert!(!models_ready(dir.path()));
        std::fs::write(ocr_dir.join(DICT_FILE), b"yml").unwrap();
        assert!(models_ready(dir.path()));
    }

    #[test]
    fn verifies_existing_models_and_rechecks_after_session_failure() {
        let dir = tempfile::tempdir().unwrap();
        let ocr_dir = ocr_models_dir(dir.path());
        std::fs::create_dir_all(&ocr_dir).unwrap();
        for f in FILES {
            std::fs::write(ocr_dir.join(f), b"ok").unwrap();
        }
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_ref = Arc::clone(&calls);
        let dl = OcrModelDownloader::with_runner(
            dir.path().to_path_buf(),
            Duration::from_millis(60),
            Arc::new(move |_| {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
        );
        assert!(dl.ensure_background());
        wait_until(|| dl.verified());
        assert!(!dl.ensure_background());
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Files that just passed the check are not hashed again for every failing reader.
        assert!(!dl.repair_background());
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        std::thread::sleep(Duration::from_millis(80));
        assert!(dl.repair_background());
        wait_until(|| calls.load(Ordering::SeqCst) == 2 && dl.verified());
    }

    #[test]
    fn deduplicates_concurrent_runs_and_enforces_retry_cooldown_after_failure() {
        let dir = tempfile::tempdir().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let (done_tx, done_rx) = mpsc::channel();
        let (gate_tx, gate_rx) = mpsc::channel();
        let gate_rx = Arc::new(Mutex::new(gate_rx));
        let calls_ref = Arc::clone(&calls);

        let dl = OcrModelDownloader::with_runner(
            dir.path().to_path_buf(),
            Duration::from_millis(60),
            Arc::new(move |_| {
                let n = calls_ref.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    let _ = gate_rx.lock().unwrap().recv();
                }
                let _ = done_tx.send(n);
                Err("network".to_string())
            }),
        );

        assert!(dl.ensure_background());
        // Both entry points share the in-flight gate.
        assert!(!dl.ensure_background());
        assert!(!dl.repair_background());
        gate_tx.send(()).unwrap();
        assert_eq!(done_rx.recv_timeout(Duration::from_secs(2)).unwrap(), 0);
        // Wait briefly for the worker thread to record failure state.
        for _ in 0..50 {
            if dl.last_failure().as_deref() == Some("network") {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(dl.last_failure().as_deref(), Some("network"));

        // Both entry points share the failure cooldown.
        assert!(!dl.ensure_background());
        assert!(!dl.repair_background());
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Once cooldown elapses, a retry is allowed.
        std::thread::sleep(Duration::from_millis(80));
        assert!(dl.ensure_background());
        assert_eq!(done_rx.recv_timeout(Duration::from_secs(2)).unwrap(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn missing_install_reports_failure_without_spawning_bun() {
        let dir = tempfile::tempdir().unwrap();
        let dl = OcrModelDownloader::new(
            dir.path().to_path_buf(),
            dir.path().join("no-bun.exe"),
            dir.path().join("cli.ts"),
        );
        assert!(dl.ensure_background());
        for _ in 0..50 {
            if dl.last_failure().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(dl.last_failure().as_deref(), Some("missing_install"));
        // Cooldown is 6h, so immediate second call is suppressed.
        assert!(!dl.ensure_background());
    }
}
