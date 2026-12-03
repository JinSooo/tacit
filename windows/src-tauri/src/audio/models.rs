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
}

#[derive(Default)]
struct State {
    running: bool,
    failure: Option<String>,
}

impl BunModels {
    pub fn new(data_dir: PathBuf, bun_exe: PathBuf, hub_cli: PathBuf) -> Self {
        Self { data_dir, bun_exe, hub_cli, state: Arc::default() }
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
