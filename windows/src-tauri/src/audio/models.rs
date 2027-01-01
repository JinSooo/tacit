//! Speech models are not part of the installer. The first time recording is switched on, the background
//! service's own downloader fetches them (`bun hub/src/cli.ts audio-models`, the same command the Mac uses):
//! it tries the project's release copies, a ModelScope mirror and the upstream, verifies sha256 and only
//! then moves a file into `<data dir>/models/`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Same list as the Mac collector (`AudioModelDownload.files`): all four are needed by the
/// transcription process, so recording waits for all of them.
pub const FILES: [&str; 4] = [
    "silero_vad.onnx",
    "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
    "sense-voice/model.int8.onnx",
    "sense-voice/tokens.txt",
];

pub fn vad_model(data_dir: &Path) -> PathBuf {
    data_dir.join("models").join("silero_vad.onnx")
}

pub trait Models: Send + Sync {
    fn ready(&self) -> bool;
    /// Starts a download unless one is running; `done(true)` when every file is present.
    fn start(&self, done: Box<dyn FnOnce(bool) + Send>);
    /// Failure category of the last download (`network`, `checksum`, `disk`, `missing_install`, `unknown`).
    fn last_failure(&self) -> Option<String>;
}

pub struct BunModels {
    data_dir: PathBuf,
    bun_exe: PathBuf,
    hub_cli: PathBuf,
    state: Arc<Mutex<State>>,
    music: Arc<Mutex<MusicDownload>>,
}

#[derive(Default)]
struct MusicDownload {
    ready: bool,
    running: bool,
    attempted: Option<std::time::Instant>,
}

#[derive(Default)]
struct State {
    running: bool,
    failure: Option<String>,
}

impl BunModels {
    pub fn new(data_dir: PathBuf, bun_exe: PathBuf, hub_cli: PathBuf) -> Self {
        Self { data_dir, bun_exe, hub_cli, state: Arc::default(), music: Arc::default() }
    }

    pub(crate) fn prepare_music_if_needed(&self) {
        let mut state = self.music.lock().unwrap();
        if state.ready || state.running || state.attempted.is_some_and(|at| at.elapsed().as_secs() < 60) {
            return;
        }
        let models = self.data_dir.join("models");
        if !FILES.iter().all(|file| models.join(file).is_file()) { return; }
        if crate::transcribe::music::installed(&models) {
            state.ready = true;
            return;
        }
        state.attempted = Some(std::time::Instant::now());
        if !self.bun_exe.is_file() || !self.hub_cli.is_file() { return; }
        let mut command = std::process::Command::new(&self.bun_exe);
        command.arg(&self.hub_cli).arg("music-tagging-models").env("RA_DATA_DIR", &self.data_dir)
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_4000);
        }
        let music = Arc::clone(&self.music);
        state.running = std::thread::Builder::new().name("tacit-music-model".into()).spawn(move || {
            let _ = command.status();
            let mut state = music.lock().unwrap();
            state.ready = crate::transcribe::music::installed(&models);
            state.running = false;
        }).is_ok();
    }
}

/// The CLI prints `audio_models_error:<category>` on stderr when it fails.
pub fn failure_category(stderr: &str) -> String {
    stderr
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("audio_models_error:"))
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty() && c.len() < 32 && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        .unwrap_or_else(|| "unknown".to_string())
}

/// Runs only for an explicitly confirmed manual retry. The CLI verifies the exact model even if it exists.
pub(super) async fn prepare_recovery_model(
    paths: &crate::config::AppPaths,
    shutdown: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), &'static str> {
    let cli = paths.hub_cli();
    if !paths.bun_exe.is_file() || !cli.is_file() {
        return Err("recovery_model_missing_install");
    }
    let mut command = tokio::process::Command::new(&paths.bun_exe);
    command
        .arg(cli)
        .arg("recovery-models")
        .env("RA_DATA_DIR", &paths.data_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let output = tokio::select! {
        biased;
        _ = shutdown.wait_for(|quitting| *quitting) => return Err("recovery_unavailable"),
        output = command.output() => output.map_err(|_| "recovery_model_missing_install")?,
    };
    if output.status.success() {
        return if crate::transcribe::whisper::model_path(&paths.data_dir).is_file() {
            Ok(())
        } else {
            Err("recovery_model_failed")
        };
    }
    Err(match failure_category(&String::from_utf8_lossy(&output.stderr)).as_str() {
        "network" => "recovery_model_network",
        "checksum" => "recovery_model_checksum",
        "disk" => "recovery_model_disk",
        _ => "recovery_model_failed",
    })
}

pub(super) const DOWNLOAD_REQUIRED: &str = "transcription_download_required";
const UNAVAILABLE: &str = "transcription_model_unavailable";

fn transcription_command(
    paths: &crate::config::AppPaths,
    quality: crate::transcribe::quality::Quality,
    allow_download: bool,
) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(&paths.bun_exe);
    command
        .arg(paths.hub_cli())
        .arg(format!("{}-models", quality.name()))
        .env("RA_DATA_DIR", &paths.data_dir);
    // "Installed" in the UI is only a size check. Verify the digest without
    // fetching replacements unless this specific action confirmed a download.
    if !allow_download {
        command.arg("--installed-only");
    }
    command
}

fn transcription_exit(code: Option<i32>, installed_only: bool) -> Result<(), &'static str> {
    match code {
        Some(0) => Ok(()),
        Some(20) if installed_only => Err(DOWNLOAD_REQUIRED),
        _ => Err(UNAVAILABLE),
    }
}

async fn run_transcription(
    mut command: tokio::process::Command,
    installed_only: bool,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
    shutdown: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), &'static str> {
    command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_4000); // CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS
    if *cancel.borrow() || *shutdown.borrow() { return Err("transcription_cancelled"); }
    let mut child = command.spawn().map_err(|_| UNAVAILABLE)?;
    tokio::select! {
        biased;
        _ = cancel.wait_for(|value| *value) => {},
        _ = shutdown.wait_for(|value| *value) => {},
        result = child.wait() => return transcription_exit(result.ok().and_then(|status| status.code()), installed_only),
    }
    let _ = child.kill().await;
    Err("transcription_cancelled")
}

// Keep the exact transfer directory alive through kill + wait. On cancellation
// the Bun child cannot run its own cleanup; the parent still owns this stage.
async fn run_transfer(
    mut command: tokio::process::Command,
    root: &std::path::Path,
    quality: crate::transcribe::quality::Quality,
    allow_download: bool,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
    shutdown: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), &'static str> {
    if !allow_download {
        command.env_remove("RA_TRANSCRIPTION_STAGE");
        return run_transcription(command, true, cancel, shutdown).await;
    }
    let stage = super::model_stage::DownloadStage::create(root, quality.model().ok_or(UNAVAILABLE)?)
        .map_err(|_| UNAVAILABLE)?;
    command.env("RA_TRANSCRIPTION_STAGE", &stage.id);
    run_transcription(command, false, cancel, shutdown).await
}

pub(super) async fn prepare_transcription(
    paths: &crate::config::AppPaths,
    quality: crate::transcribe::quality::Quality,
    allow_download: bool,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
    shutdown: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), &'static str> {
    use crate::transcribe::{quality as local, SUBCOMMAND};
    if !local::library_path().is_some_and(|path| path.is_file()) { return Err(UNAVAILABLE); }
    if !paths.runtime_components_available() { return Err(UNAVAILABLE); }
    static PREPARATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _lease = tokio::select! {
        biased;
        _ = cancel.wait_for(|value| *value) => return Err("transcription_cancelled"),
        _ = shutdown.wait_for(|value| *value) => return Err("transcription_cancelled"),
        lease = PREPARATION.lock() => lease,
    };

    let command = transcription_command(paths, quality, allow_download);
    run_transfer(command, &paths.data_dir, quality, allow_download, cancel, shutdown).await?;

    let mut probe = tokio::process::Command::new(std::env::current_exe().map_err(|_| UNAVAILABLE)?);
    probe.arg(SUBCOMMAND).arg(local::PROBE).arg(paths.data_dir.join("models")).arg(quality.name());
    run_transcription(probe, false, cancel, shutdown).await
}

impl Models for BunModels {
    fn ready(&self) -> bool {
        let dir = self.data_dir.join("models");
        FILES.iter().all(|f| dir.join(f).is_file())
    }

    fn start(&self, done: Box<dyn FnOnce(bool) + Send>) {
        {
            let mut state = self.state.lock().unwrap();
            if state.running {
                return;
            }
            if !self.bun_exe.is_file() || !self.hub_cli.is_file() {
                state.failure = Some("missing_install".into());
                drop(state);
                done(false);
                return;
            }
            state.running = true;
            state.failure = None;
        }
        let (data_dir, bun, cli, state) = (self.data_dir.clone(), self.bun_exe.clone(), self.hub_cli.clone(), Arc::clone(&self.state));
        std::thread::Builder::new()
            .name("tacit-audio-models".into())
            .spawn(move || {
                let mut command = std::process::Command::new(bun);
                command
                    .arg(cli)
                    .arg("audio-models")
                    .env("RA_DATA_DIR", &data_dir)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::piped());
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
                }
                let result = command.output();
                let (ok, failure) = match result {
                    Ok(output) if output.status.success() => (true, None),
                    Ok(output) => (false, Some(failure_category(&String::from_utf8_lossy(&output.stderr)))),
                    Err(_) => (false, Some("missing_install".to_string())),
                };
                {
                    let mut state = state.lock().unwrap();
                    state.running = false;
                    state.failure = failure;
                }
                done(ok);
            })
            .ok();
    }

    fn last_failure(&self) -> Option<String> {
        self.state.lock().unwrap().failure.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcribe::quality::Quality;

    #[cfg(windows)]
    #[tokio::test]
    async fn killing_an_active_model_process_removes_only_its_partial_transfer() {
        use tokio::time::{sleep, timeout, Duration};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let model = Quality::High.model().unwrap();
        let preset = root.join("models").join(&model.directory);
        std::fs::create_dir_all(&preset).unwrap();
        let installed = preset.join(&model.files[0].file);
        std::fs::write(&installed, b"verified earlier").unwrap();
        let ready = root.join("ready");
        let mut command = tokio::process::Command::new("powershell.exe");
        command.env("PRESET", &preset).env("PART", &model.files[1].file).env("READY_FILE", &ready)
            .args(["-NoProfile", "-NonInteractive", "-Command", r#"
                $ErrorActionPreference = 'Stop'
                $work = Join-Path $env:PRESET ('.download-' + $env:RA_TRANSCRIPTION_STAGE)
                [IO.File]::WriteAllText((Join-Path $work $env:PART), 'partial')
                [IO.File]::WriteAllText($env:READY_FILE, 'ready')
                Start-Sleep -Seconds 30
            "#]);
        let (stop, mut cancel) = tokio::sync::watch::channel(false);
        let (_close, mut shutdown) = tokio::sync::watch::channel(false);
        let interrupt = async {
            while !ready.exists() { sleep(Duration::from_millis(20)).await; }
            stop.send(true).unwrap();
        };
        let result = timeout(Duration::from_secs(12), async {
            tokio::join!(run_transfer(command, root, Quality::High, true, &mut cancel, &mut shutdown), interrupt).0
        }).await.unwrap();
        assert_eq!(result, Err("transcription_cancelled"));
        assert_eq!(std::fs::read(&installed).unwrap(), b"verified earlier");
        assert_eq!(std::fs::read_dir(preset).unwrap().count(), 1);
    }

    #[test]
    fn only_an_explicit_download_can_launch_the_regular_model_command() {
        let paths = crate::config::AppPaths {
            data_dir: "fictional library".into(),
            runtime_dir: "test runtime".into(),
            bun_exe: "bun".into(),
        };
        for quality in [Quality::Precise, Quality::High] {
            let args = |allow| transcription_command(&paths, quality, allow).as_std()
                .get_args().map(std::ffi::OsStr::to_owned).collect::<Vec<_>>();
            let mut expected = vec![paths.hub_cli().into_os_string(), format!("{}-models", quality.name()).into()];
            assert_eq!(args(true), expected);
            expected.push("--installed-only".into());
            assert_eq!(args(false), expected);
        }
    }

    #[test]
    fn only_a_failed_installed_only_check_requests_consent() {
        for installed_only in [true, false] {
            assert_eq!(transcription_exit(Some(0), installed_only), Ok(()));
            assert_eq!(transcription_exit(Some(1), installed_only), Err("transcription_model_unavailable"));
            assert_eq!(transcription_exit(None, installed_only), Err("transcription_model_unavailable"));
        }
        assert_eq!(transcription_exit(Some(20), false), Err("transcription_model_unavailable"));
        assert_eq!(transcription_exit(Some(20), true), Err("transcription_download_required"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_model_removed_after_preview_never_runs_the_download_branch_without_consent() {
        let temp = tempfile::tempdir().unwrap();
        let paths = crate::config::AppPaths {
            data_dir: temp.path().join("fictional library"),
            runtime_dir: temp.path().join("test runtime"),
            bun_exe: "/bin/sh".into(),
        };
        let cli = paths.hub_cli();
        std::fs::create_dir_all(&paths.data_dir).unwrap();
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, r#"
            set -eu
            [ "$1" = high-models ]
            if [ "${2-}" = --installed-only ]; then
                [ -f "$RA_DATA_DIR/model" ] || exit 20
            else
                echo fixture > "$RA_DATA_DIR/model"
            fi
        "#).unwrap();
        let file = paths.data_dir.join("model");
        std::fs::write(&file, b"present").unwrap();
        let mut pending = transcription_command(&paths, Quality::High, false);
        std::fs::remove_file(&file).unwrap();
        let status = pending.status().await.unwrap();
        assert_eq!(transcription_exit(status.code(), true), Err(DOWNLOAD_REQUIRED));
        assert!(!file.exists());
        assert!(transcription_command(&paths, Quality::High, true).status().await.unwrap().success());
        assert_eq!(std::fs::read(&file).unwrap(), b"fixture\n");
        assert!(transcription_command(&paths, Quality::High, false).status().await.unwrap().success());
    }

    #[test]
    fn failure_category_is_taken_from_the_last_marker_line() {
        assert_eq!(failure_category("downloading\naudio_models_error:network\n"), "network");
        assert_eq!(failure_category("audio_models_error:checksum"), "checksum");
        assert_eq!(failure_category("something else"), "unknown");
        assert_eq!(failure_category("audio_models_error:../../x"), "unknown");
        assert_eq!(failure_category(""), "unknown");
    }

    #[test]
    fn ready_needs_every_model_file() {
        let dir = tempfile::tempdir().unwrap();
        let models = BunModels::new(dir.path().into(), "bun".into(), "cli.ts".into());
        assert!(!models.ready());
        for file in FILES {
            let path = dir.path().join("models").join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"x").unwrap();
        }
        assert!(models.ready());
        std::fs::remove_file(dir.path().join("models/sense-voice/tokens.txt")).unwrap();
        assert!(!models.ready());
    }

    #[test]
    fn a_missing_install_is_reported_without_running_anything() {
        let dir = tempfile::tempdir().unwrap();
        let models = BunModels::new(dir.path().into(), dir.path().join("no-bun.exe"), dir.path().join("cli.ts"));
        let (tx, rx) = std::sync::mpsc::channel();
        models.start(Box::new(move |ok| tx.send(ok).unwrap()));
        assert!(!rx.recv().unwrap());
        assert_eq!(models.last_failure().as_deref(), Some("missing_install"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recovery_cli_uses_the_global_model_path_and_can_retry_after_failure() {
        let temp = tempfile::tempdir().unwrap();
        let paths = crate::config::AppPaths {
            data_dir: temp.path().join("global data"),
            runtime_dir: temp.path().join("runtime"),
            bun_exe: "/bin/sh".into(),
        };
        let cli = paths.hub_cli();
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, "echo audio_models_error:network >&2\nexit 1\n").unwrap();
        let (_keep_running, mut shutdown) = tokio::sync::watch::channel(false);
        assert_eq!(prepare_recovery_model(&paths, &mut shutdown).await, Err("recovery_model_network"));
        assert!(!crate::transcribe::whisper::model_path(&paths.data_dir).exists());

        std::fs::write(&cli, r#"
            set -eu
            [ "$1" = recovery-models ]
            mkdir -p "$RA_DATA_DIR/models/whisper"
            echo fixture > "$RA_DATA_DIR/models/whisper/ggml-large-v3-turbo-q5_0.bin"
        "#).unwrap();
        assert_eq!(prepare_recovery_model(&paths, &mut shutdown).await, Ok(()));
    }
}
