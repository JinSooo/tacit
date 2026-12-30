//! Transcription of recorded conversations into `windows.audio` History records (`docs/contracts.md` 5.6).
//!
//! * `logic`    — the Mac worker's pure rules (clustering, "me", echo, transcript cleaning, the record).
//! * `worker`   — one run over the closed conversations, and the listening-sample requests.
//! * `sherpa`   — SenseVoice and the speaker-embedding model through the sherpa-onnx C API.
//! * `launcher` — when the process is started (in the collector).
//!
//! The worker is a sub-command of the collector's own executable: `Tacit.exe audio-worker --data-dir … --device …
//! --hub http://127.0.0.1:<port>`. It loads the models, works, and exits.
//!
//! Why a sub-command and not a second executable like the Mac's `ra-audio-worker`: the installer, the updater and
//! the code-signing step stay at one file; the sherpa-onnx DLLs are already next to Tacit.exe; and a process that
//! branches on its first argument before any Tauri or WebView2 code runs costs nothing the separate file would save.

pub(crate) mod cloud;
pub mod launcher;
pub mod logic;
pub(crate) mod music;
mod playback;
pub(crate) mod quality;
pub(crate) mod relisten;
pub(crate) mod registration;
pub mod sherpa;
pub mod watch;
pub(crate) mod whisper;
pub mod worker;

use crate::audio::store::AudioStore;
use crate::config::read_token;
use std::path::PathBuf;
use std::sync::Arc;
use worker::{HttpHub, Hub, StdioHub, Worker, WorkerError};

pub const SUBCOMMAND: &str = "audio-worker";

enum Transport {
    Http(String),
    Stdio,
}

struct Arguments {
    data_dir: PathBuf,
    device: String,
    transport: Transport,
    retry: Option<String>,
    refinement: Option<String>,
    /// The collector passes the requests on to a backend on another device.
    remote: bool,
}

fn parse_arguments(args: &[String]) -> Result<Arguments, WorkerError> {
    if !args.len().is_multiple_of(2) {
        return Err(WorkerError::Arguments);
    }
    let (mut data_dir, mut device, mut hub, mut transport_flag) = (None, None, None, None);
    let mut retry = None;
    let mut refinement = None;
    let mut delivery = None;
    for pair in args.chunks(2) {
        let slot = match pair[0].as_str() {
            "--data-dir" => &mut data_dir,
            "--device" => &mut device,
            "--hub" => &mut hub,
            "--transport" => &mut transport_flag,
            "--retry" => &mut retry,
            "--refine" => &mut refinement,
            "--remote-delivery" => &mut delivery,
            _ => return Err(WorkerError::Arguments),
        };
        if slot.replace(pair[1].clone()).is_some() {
            return Err(WorkerError::Arguments);
        }
    }
    let device = device.ok_or(WorkerError::Arguments)?;
    if !crate::config::is_valid_device_id(&device) {
        return Err(WorkerError::Arguments);
    }
    let transport = match (hub, transport_flag.as_deref()) {
        (Some(url), None) => Transport::Http(url),
        (None, Some("stdio")) => Transport::Stdio,
        _ => return Err(WorkerError::Arguments),
    };
    if retry.is_some() && refinement.is_some() { return Err(WorkerError::Arguments); }
    let remote = match (delivery.as_deref(), &transport) {
        (None, _) => false,
        (Some("yes"), Transport::Stdio) => true,
        _ => return Err(WorkerError::Arguments),
    };
    Ok(Arguments {
        data_dir: PathBuf::from(data_dir.ok_or(WorkerError::Arguments)?),
        device,
        transport,
        retry,
        refinement,
        remote,
    })
}

/// `Some(exit code)` when the command line is the transcription sub-command (the caller exits with it),
/// `None` for an ordinary start of the collector. Nothing of Tauri is touched before this returns.
pub fn worker_main(args: &[String]) -> Option<i32> {
    if args.get(1).map(String::as_str) != Some(SUBCOMMAND) {
        return None;
    }
    if let [_, _, flag, dir] = args {
        if flag == music::SUBCOMMAND {
            return Some(if music::serve(std::path::Path::new(dir)).is_ok() { 0 } else { 1 });
        }
    }
    if let [_, _, flag, dir, level] = args {
        if flag == quality::PROBE {
            return Some(if quality::Qwen::open(std::path::Path::new(dir), quality::Quality::parse(level)).is_ok() { 0 } else { 1 });
        }
    }
    Some(match run_worker(&args[2..]) {
        Ok(0) => 0,
        Ok(_) => 1,
        Err(WorkerError::RecoveryExpired) => 10,
        Err(WorkerError::RecoveryNoSpeech) => 11,
        Err(WorkerError::RecoveryUnconfirmedSelection) => 14,
        Err(WorkerError::RefinementPartial) => 15,
        Err(_) => {
            // Fixed words only: a lower-level error can carry request content.
            eprintln!("transcription worker failed (arguments, sync or local resources unavailable)");
            1
        }
    })
}

fn run_worker(args: &[String]) -> Result<u32, WorkerError> {
    let arguments = parse_arguments(args)?;
    let store = AudioStore::open(&arguments.data_dir).map_err(WorkerError::from)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| WorkerError::Http(0))?;
    match &arguments.transport {
        Transport::Http(url) => {
            let token = read_token(&arguments.data_dir).ok_or(WorkerError::Arguments)?;
            let hub = HttpHub::new(url, token)?;
            runtime.block_on(run_with_hub(arguments, store, hub))
        }
        Transport::Stdio => runtime.block_on(run_with_hub(arguments, store, StdioHub::new())),
    }
}

async fn run_with_hub(arguments: Arguments, store: AudioStore, hub: impl Hub) -> Result<u32, WorkerError> {
    let mut worker = Worker {
        remote: arguments.remote,
        new_recordings_done: worker::step_back,
        store,
        hub,
        inference: sherpa::SherpaInference::new(&arguments.data_dir.join("models")),
        device: arguments.device,
        report: Box::new(|line| eprintln!("{line}")),
        peak_memory: worker::peak_memory_bytes,
        uploaded: false,
    };
    if let Some(locator) = arguments.retry {
        let mut whisper = whisper::Whisper::new(&arguments.data_dir);
        worker.recover(&locator, &mut |samples| whisper.transcribe(samples)).await?;
        Ok(0)
    } else if let Some(selection) = arguments.refinement {
        let mut fields = selection.split(',');
        let quality = quality::Quality::parse(fields.next().unwrap_or_default());
        let roots: Vec<_> = fields.map(str::to_owned).collect();
        if quality == quality::Quality::Fast || !valid_refinement_roots(&roots) { return Err(WorkerError::Arguments); }
        let mut decoder = quality::Decoder::default();
        let models = arguments.data_dir.join("models");
        let count = worker.refine(&roots, |samples, terms| {
            decoder.get(|| quality::Qwen::open(&models, quality)).ok_or(worker::InferenceError::Models)?.recognize(samples, terms)
        }).await?;
        match count {
            0 => Err(WorkerError::RecoveryNoSpeech),
            count if count == roots.len() => Ok(0),
            _ => Err(WorkerError::RefinementPartial),
        }
    } else {
        worker.run().await
    }
}

pub(crate) fn valid_refinement_roots(roots: &[String]) -> bool {
    !roots.is_empty() && roots.len() <= 200 && roots.iter().all(|id| crate::audio::logic::valid_id(id))
        && roots.iter().collect::<std::collections::BTreeSet<_>>().len() == roots.len()
}

// ---------------------------------------------------------------------- commands

/// A voice sample is audio bytes; the window bridge (`hub_request`) only carries JSON. This command fetches
/// exactly `/v1/audio/samples/<id>` from the verified local service and hands the bytes to the page.
#[derive(Debug, serde::Serialize)]
pub struct VoiceSample {
    pub mime: String,
    /// base64
    pub data: String,
}

const SAMPLE_LIMIT: usize = 2 * 1024 * 1024;

fn valid_sample_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// `GET /v1/audio/samples/<id>` on the verified local service, nothing else; at most 2 MiB of audio.
pub async fn fetch_sample(port: u16, token: &str, id: &str) -> Result<VoiceSample, String> {
    use base64::Engine;
    if !valid_sample_id(id) {
        return Err("invalid_sample".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(2))
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| "background_unavailable")?;
    let response = client.get(format!("http://127.0.0.1:{port}/v1/audio/samples/{id}")).bearer_auth(token).send().await.map_err(|_| "background_unavailable")?;
    if !response.status().is_success() {
        return Err("sample_unavailable".into());
    }
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|m| matches!(*m, "audio/wav" | "audio/mp4" | "audio/mpeg" | "audio/ogg"))
        .map(str::to_string)
        .ok_or("sample_unavailable")?;
    let bytes = response.bytes().await.map_err(|_| "background_unavailable")?;
    if bytes.len() > SAMPLE_LIMIT {
        return Err("sample_unavailable".into());
    }
    Ok(VoiceSample { mime, data: base64::engine::general_purpose::STANDARD.encode(bytes) })
}

#[tauri::command]
pub(crate) async fn audio_voice_sample(state: tauri::State<'_, Arc<crate::AppState>>, id: String) -> Result<VoiceSample, String> {
    if !valid_sample_id(&id) {
        return Err("invalid_sample".into());
    }
    if state.remote.is_remote().await {
        let session = state
            .remote
            .session()
            .await
            .ok_or_else(|| "background_unavailable".to_string())?;
        let reply = session
            .send(
                "audio.sample.get",
                serde_json::json!({ "id": id }),
                std::time::Duration::from_secs(25),
            )
            .await
            .map_err(|_| "sample_unavailable".to_string())?;
        if reply.status != 200 {
            return Err("sample_unavailable".into());
        }
        let mime = reply
            .body
            .get("mime")
            .and_then(|v| v.as_str())
            .filter(|m| matches!(*m, "audio/wav" | "audio/mp4" | "audio/mpeg" | "audio/ogg"))
            .ok_or_else(|| "sample_unavailable".to_string())?
            .to_string();
        let data = reply
            .body
            .get("data_base64")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "sample_unavailable".to_string())?
            .to_string();
        return Ok(VoiceSample { mime, data });
    }
    let port = state.hub.ready_port().ok_or("background_unavailable")?;
    let token = read_token(&state.paths.data_dir).ok_or("background_unavailable")?;
    fetch_sample(port, &token, &id).await
}

/// The user answered a voice question: ask the service again now, so recordings that waited for "me" are
/// transcribed within seconds instead of at the next 5-minute round.
#[tauri::command]
pub(crate) fn audio_voice_resolved(state: tauri::State<'_, Arc<crate::AppState>>) {
    state.audio.wake_sync();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn only_the_subcommand_diverts_the_start() {
        assert_eq!(worker_main(&args(&["Tacit.exe"])), None);
        assert_eq!(worker_main(&args(&["Tacit.exe", "--autostart"])), None);
        // A bad command line is a failure, never a collector start.
        assert_eq!(worker_main(&args(&["Tacit.exe", "audio-worker", "--data-dir"])), Some(1));
    }

    #[test]
    fn arguments_are_strict() {
        let ok = parse_arguments(&args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--hub", "http://127.0.0.1:1"])).unwrap();
        assert_eq!(ok.device, "win-abcd2345");
        assert!(matches!(ok.transport, Transport::Http(_)));
        let stdio = parse_arguments(&args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--transport", "stdio"])).unwrap();
        assert_eq!(stdio.device, "win-abcd2345");
        assert!(matches!(stdio.transport, Transport::Stdio));
        assert!(!stdio.remote);
        let remote = args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--transport", "stdio", "--remote-delivery", "yes"]);
        assert!(parse_arguments(&remote).unwrap().remote);
        for bad in [
            args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--transport", "stdio", "--remote-delivery", "no"]),
            args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--hub", "http://127.0.0.1:1", "--remote-delivery", "yes"]),
            args(&["--data-dir", "C:\\d", "--device", "win-abcd2345"]),
            args(&["--data-dir", "a", "--data-dir", "b", "--device", "win-abcd2345", "--hub", "http://127.0.0.1:1"]),
            args(&["--data-dir", "C:\\d", "--device", "Bad Device", "--hub", "http://127.0.0.1:1"]),
            args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--hub", "http://127.0.0.1:1", "--x", "y"]),
            args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--transport", "other"]),
            args(&["--data-dir", "C:\\d", "--device", "win-abcd2345", "--hub", "http://127.0.0.1:1", "--transport", "stdio"]),
        ] {
            assert!(parse_arguments(&bad).is_err(), "{bad:?}");
        }
    }

    /// A stand-in for the service: answers every request with the given content type and body, and remembers the request line.
    async fn serve(content_type: &'static str, body: Vec<u8>) -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let text = String::from_utf8_lossy(&buf[..n]).to_string();
                assert!(text.to_ascii_lowercase().contains("authorization: bearer tok"));
                log.lock().unwrap().push(text.lines().next().unwrap_or_default().to_string());
                let head = format!("HTTP/1.1 200 OK\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(&body).await;
            }
        });
        (port, seen)
    }

    #[tokio::test]
    async fn a_sample_is_fetched_from_exactly_its_own_path_and_handed_over_as_base64() {
        let (port, seen) = serve("audio/wav", b"RIFFdata".to_vec()).await;
        let sample = fetch_sample(port, "tok", "01J00000000000000000000001").await.unwrap();
        assert_eq!(sample.mime, "audio/wav");
        assert_eq!(sample.data, "UklGRmRhdGE=");
        assert_eq!(seen.lock().unwrap().as_slice(), ["GET /v1/audio/samples/01J00000000000000000000001 HTTP/1.1"]);
        assert_eq!(fetch_sample(port, "tok", "../v1/status").await.unwrap_err(), "invalid_sample");
        assert_eq!(seen.lock().unwrap().len(), 1, "a bad id never leaves the process");
    }

    #[tokio::test]
    async fn only_audio_of_a_sane_size_is_handed_to_the_page() {
        let (json, _) = serve("application/json", b"{}".to_vec()).await;
        assert_eq!(fetch_sample(json, "tok", "abc").await.unwrap_err(), "sample_unavailable");
        let (huge, _) = serve("audio/wav", vec![0u8; SAMPLE_LIMIT + 1]).await;
        assert_eq!(fetch_sample(huge, "tok", "abc").await.unwrap_err(), "sample_unavailable");
        assert_eq!(fetch_sample(1, "tok", "abc").await.unwrap_err(), "background_unavailable");
    }

    #[test]
    fn sample_ids_are_plain_ids() {
        assert!(valid_sample_id("01J00000000000000000000001"));
        for bad in ["", "../status", "a/b", "a?b", "a%2e", &"x".repeat(65)] {
            assert!(!valid_sample_id(bad), "{bad}");
        }
    }
}
