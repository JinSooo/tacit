//! Hardware- and hub-free pieces of the transcription end-to-end check, run by hand on the Windows test
//! machine (`cargo test --test transcribe_e2e -- --ignored --nocapture`):
//!
//! * `seed`  — writes conversations from WAV files as encrypted `closed` conversations into a data directory
//!   (`TACIT_E2E_DATA`, spec in `TACIT_E2E_SPEC`), the way the recorder would have, and prints their ids.
//! * `inspect` — prints the status of every conversation in the data directory (no secrets, no text).
//!
//! The test machine has no real microphone and its loopback hears only silence, so synthetic speech
//! (Windows SAPI voices) stands in for both. All content here is fictional.

use serde::Deserialize;
use tacit_lib::audio::codec::encode;
use tacit_lib::audio::logic::{iso, AudioMetadata, AudioSegment, AudioStatus, Track};
use tacit_lib::audio::AudioStore;
use tacit_lib::transcribe::logic::dbfs;

#[derive(Deserialize)]
struct Spec {
    conversations: Vec<Conversation>,
}

#[derive(Deserialize)]
struct Conversation {
    name: String,
    /// Seconds before now the conversation started.
    ago_s: f64,
    #[serde(default)]
    meeting: Vec<String>,
    segments: Vec<Segment>,
}

#[derive(Deserialize)]
struct Segment {
    wav: String,
    track: String,
    /// Seconds after the conversation start.
    at: f64,
}

/// 16 kHz mono 16-bit PCM only (what the SAPI script writes).
fn read_wav(path: &str) -> Vec<f32> {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    assert_eq!(&bytes[..4], b"RIFF");
    let mut pos = 12;
    while pos + 8 <= bytes.len() {
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        if &bytes[pos..pos + 4] == b"data" {
            let body = &bytes[pos + 8..(pos + 8 + size).min(bytes.len())];
            return body.chunks_exact(2).map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0).collect();
        }
        pos += 8 + size + (size & 1);
    }
    panic!("{path}: no data chunk");
}

fn data_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("TACIT_E2E_DATA").expect("TACIT_E2E_DATA"))
}

#[test]
#[ignore]
fn seed() {
    let spec: Spec = serde_json::from_slice(&std::fs::read(std::env::var("TACIT_E2E_SPEC").expect("TACIT_E2E_SPEC")).unwrap()).unwrap();
    let store = AudioStore::open(&data_dir()).unwrap();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64();
    let mut ids = serde_json::Map::new();
    for conversation in spec.conversations {
        let start = now - conversation.ago_s;
        let mut meta = AudioMetadata::new(start);
        meta.meeting_apps = conversation.meeting.clone();
        let (mut counts, mut last_end) = ([0usize; 2], start);
        for segment in &conversation.segments {
            let track = if segment.track == "sys" { Track::Sys } else { Track::Mic };
            let samples = read_wav(&segment.wav);
            let slot = usize::from(track == Track::Sys);
            counts[slot] += 1;
            let file = format!("{}-{:04}.enc", track.prefix(), counts[slot]);
            store.write_segment(&meta, &file, &encode(&samples).unwrap()).unwrap();
            let (from, to) = (start + segment.at, start + segment.at + samples.len() as f64 / 16_000.0);
            last_end = last_end.max(to);
            meta.segments.push(AudioSegment::new(file, track, from, to, dbfs(&samples)));
        }
        meta.t_end = Some(iso(last_end + 0.5));
        meta.transition(AudioStatus::Closed, last_end + 1.0, None).unwrap();
        store.write_metadata(&meta).unwrap();
        ids.insert(conversation.name, serde_json::Value::String(meta.id));
    }
    println!("E2E_IDS: {}", serde_json::Value::Object(ids));
}

#[test]
#[ignore]
fn inspect() {
    let store = AudioStore::open(&data_dir()).unwrap();
    let mut all = store.conversations().unwrap().conversations;
    all.sort_by(|a, b| a.t_start.cmp(&b.t_start));
    for meta in all {
        println!("E2E_CONV {} {:?} segments={} meeting={:?} attempts={:?} error={:?}", meta.id, meta.status, meta.segments.len(), meta.meeting_apps, meta.attempts, meta.error);
    }
}

/// The real SenseVoice and speaker models on the synthetic voices (`TACIT_E2E_WAVS` = the WAV directory,
/// `TACIT_E2E_DATA` holds `models/`, `TACIT_SHERPA_DIR` the DLLs).
#[test]
#[ignore]
fn real_models() {
    use tacit_lib::transcribe::logic::cosine;
    use tacit_lib::transcribe::sherpa::SherpaInference;
    use tacit_lib::transcribe::worker::Inference;
    let wavs = std::env::var("TACIT_E2E_WAVS").expect("TACIT_E2E_WAVS");
    let wav = |name: &str| read_wav(&format!("{wavs}/{name}.wav"));
    let mut inference = SherpaInference::new(&data_dir().join("models"));
    let started = std::time::Instant::now();
    let (me1, me2, other1, other2) = (wav("me-1"), wav("me-2"), wav("other-1"), wav("other-2"));
    let v: Vec<Vec<f32>> = [&me1, &me2, &other1, &other2].iter().map(|s| inference.embedding(s).expect("embedding")).collect();
    println!("E2E embedding dim {} in {:.2}s", v[0].len(), started.elapsed().as_secs_f64());
    println!("E2E cos(me1,me2)={:.3} cos(other1,other2)={:.3} cos(me1,other1)={:.3} cos(me2,other2)={:.3}", cosine(&v[0], &v[1]), cosine(&v[2], &v[3]), cosine(&v[0], &v[2]), cosine(&v[1], &v[3]));
    for (name, samples) in [("me-1", &me1), ("other-1", &other1)] {
        let t = std::time::Instant::now();
        let r = inference.transcribe(samples).expect("transcribe");
        println!("E2E transcribe {name}: {:?} lang={:?} conf={:?} ({:.2}s for {:.1}s audio)", r.text, r.language, r.confidence, t.elapsed().as_secs_f64(), samples.len() as f64 / 16_000.0);
    }
}
