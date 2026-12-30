//! CED runs in a child of the worker so a C++ exception in sherpa cannot fail the conversation.
use crate::audio::vad;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CString};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::ptr::{self, NonNull};

pub(super) const SUBCOMMAND: &str = "--tag-music";
const RATE: usize = 16_000;
const LIMIT: usize = RATE * 3;
// The 16 kHz CED model needs 16 feature frames to make a prediction.
const ACCEPTED_SAMPLES: std::ops::RangeInclusive<usize> = 2_480..=LIMIT;
const TOP_K: i32 = 10;
const FILES: [&str; 2] = ["model.int8.onnx", "class_labels_indices.csv"];
pub(super) type Scores = HashMap<i32, f32>;

pub(super) fn tagging_dir(models: &Path) -> PathBuf {
    models.join("audio-tagging")
}

pub(crate) fn installed(models: &Path) -> bool {
    let dir = tagging_dir(models);
    FILES.iter().all(|file| dir.join(file).is_file())
}

pub(super) fn is_music(scores: &Scores) -> bool {
    [137, 27, 266, 254, 216]
        .iter()
        .any(|id| scores.get(id).copied().unwrap_or_default() >= 0.4)
}

pub(super) fn speech_over_music(scores: &Scores) -> bool {
    let speech = scores.get(&0).copied().unwrap_or_default();
    speech >= 0.5 && [27, 266, 254].iter().all(|id| speech > scores.get(id).copied().unwrap_or_default())
}

pub(super) fn center(samples: &[f32]) -> &[f32] {
    let offset = samples.len().saturating_sub(LIMIT) / 2;
    &samples[offset..(offset + LIMIT).min(samples.len())]
}

#[repr(C)]
struct ModelConfig {
    zipformer: *const c_char,
    ced: *const c_char,
    threads: i32,
    debug: i32,
    provider: *const c_char,
}

#[repr(C)]
struct Config {
    model: ModelConfig,
    labels: *const c_char,
    top_k: i32,
}

#[repr(C)]
struct Event {
    name: *const c_char,
    index: i32,
    prob: f32,
}

type Handle = *const c_void;

struct Tagger {
    handle: NonNull<c_void>,
    destroy: unsafe extern "C" fn(Handle),
    stream: unsafe extern "C" fn(Handle) -> Handle,
    destroy_stream: unsafe extern "C" fn(Handle),
    accept: unsafe extern "C" fn(Handle, i32, *const f32, i32),
    compute: unsafe extern "C" fn(Handle, Handle, i32) -> *const *const Event,
    free: unsafe extern "C" fn(*const *const Event),
    _library: libloading::Library,
}

impl Tagger {
    fn open(dir: &Path) -> Option<Self> {
        let model = CString::new(dir.join(FILES[0]).to_str()?).ok()?;
        let labels = CString::new(dir.join(FILES[1]).to_str()?).ok()?;
        let config = Config {
            model: ModelConfig {
                zipformer: ptr::null(),
                ced: model.as_ptr(),
                threads: 1,
                debug: 0,
                provider: c"cpu".as_ptr(),
            },
            labels: labels.as_ptr(),
            top_k: TOP_K,
        };
        let library = vad::open_library(&vad::library_path()).ok()?;
        // Signatures and struct layout are from the bundled sherpa-onnx C API.
        unsafe {
            let create: unsafe extern "C" fn(*const Config) -> *mut c_void = *library.get(b"SherpaOnnxCreateAudioTagging\0").ok()?;
            let destroy = *library.get(b"SherpaOnnxDestroyAudioTagging\0").ok()?;
            let stream = *library.get(b"SherpaOnnxAudioTaggingCreateOfflineStream\0").ok()?;
            let destroy_stream = *library.get(b"SherpaOnnxDestroyOfflineStream\0").ok()?;
            let accept = *library.get(b"SherpaOnnxAcceptWaveformOffline\0").ok()?;
            let compute = *library.get(b"SherpaOnnxAudioTaggingCompute\0").ok()?;
            let free = *library.get(b"SherpaOnnxAudioTaggingFreeResults\0").ok()?;
            let handle = NonNull::new(create(&config))?;
            Some(Self {
                handle,
                destroy,
                stream,
                destroy_stream,
                accept,
                compute,
                free,
                _library: library,
            })
        }
    }

    fn classify(&self, samples: &[f32]) -> Option<Scores> {
        if !ACCEPTED_SAMPLES.contains(&samples.len()) || samples.iter().any(|s| !s.is_finite()) {
            return None;
        }
        // All allocated handles are released before returning, including failed predictions.
        unsafe {
            let stream = (self.stream)(self.handle.as_ptr());
            if stream.is_null() {
                return None;
            }
            (self.accept)(stream, RATE as i32, samples.as_ptr(), samples.len() as i32);
            let events = (self.compute)(self.handle.as_ptr(), stream, TOP_K);
            (self.destroy_stream)(stream);
            if events.is_null() {
                return None;
            }
            let mut scores = Scores::new();
            let mut valid = true;
            for i in 0..TOP_K as usize {
                let Some(event) = (*events.add(i)).as_ref() else { break };
                valid &= event.prob.is_finite();
                scores.insert(event.index, event.prob);
            }
            (self.free)(events);
            (valid && !scores.is_empty()).then_some(scores)
        }
    }
}

impl Drop for Tagger {
    fn drop(&mut self) {
        unsafe { (self.destroy)(self.handle.as_ptr()) }
    }
}

pub(super) fn serve(dir: &Path) -> io::Result<()> {
    let tagger = Tagger::open(dir).ok_or_else(|| io::Error::other("music tagger unavailable"))?;
    let mut input = io::stdin().lock();
    let mut output = BufWriter::new(io::stdout().lock());
    output.write_all(b"ready\n")?;
    output.flush()?;
    loop {
        let mut header = [0u8; 4];
        match input.read_exact(&mut header) {
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            result => result?,
        }
        let count = u32::from_le_bytes(header) as usize;
        if count > LIMIT {
            return Err(io::Error::other("invalid sample count"));
        }
        let mut bytes = vec![0; count * 4];
        input.read_exact(&mut bytes)?;
        let samples: Vec<_> = bytes.chunks_exact(4).map(|part| f32::from_le_bytes(part.try_into().unwrap())).collect();
        serde_json::to_writer(&mut output, &tagger.classify(&samples))?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

struct Session {
    child: Child,
    input: BufWriter<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Session {
    fn open(dir: &Path) -> Option<Self> {
        let mut command = Command::new(std::env::current_exe().ok()?);
        command
            .arg(super::SUBCOMMAND)
            .arg(SUBCOMMAND)
            .arg(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_4000); // CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS
        }
        let mut child = command.spawn().ok()?;
        let input = BufWriter::new(child.stdin.take().expect("piped input"));
        let output = BufReader::new(child.stdout.take().expect("piped output"));
        let mut session = Self { child, input, output };
        (session.reply(64).ok()?.as_slice() == b"ready\n").then_some(session)
    }

    fn reply(&mut self, limit: u64) -> io::Result<Vec<u8>> {
        let mut line = Vec::new();
        (&mut self.output).take(limit).read_until(b'\n', &mut line)?;
        if line.last() != Some(&b'\n') {
            return Err(io::Error::other("missing tagging reply"));
        }
        Ok(line)
    }

    fn predict(&mut self, samples: &[f32]) -> io::Result<Option<Scores>> {
        self.input.write_all(&(samples.len() as u32).to_le_bytes())?;
        for sample in samples {
            self.input.write_all(&sample.to_le_bytes())?;
        }
        self.input.flush()?;
        Ok(serde_json::from_slice(&self.reply(4096)?)?)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub(super) struct MusicTagger {
    dir: PathBuf,
    available: bool,
    session: Option<Session>,
}

impl MusicTagger {
    pub(super) fn new(models: &Path) -> Self {
        Self {
            dir: tagging_dir(models),
            available: installed(models),
            session: None,
        }
    }

    pub(super) fn ready(&mut self) -> bool {
        if self.available && self.session.is_none() {
            self.session = Session::open(&self.dir);
            self.available = self.session.is_some();
        }
        self.available
    }

    pub(super) fn predict(&mut self, samples: &[f32]) -> Option<Scores> {
        if !ACCEPTED_SAMPLES.contains(&samples.len()) || !self.ready() {
            return None;
        }
        match self.session.as_mut()?.predict(samples) {
            Ok(scores) => scores,
            Err(_) => {
                self.session = None;
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_the_shared_music_categories_and_threshold() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../../schema/fixtures/audio-music-policy.json")).unwrap();
        for case in cases {
            if let Some(count) = case["samples"].as_u64() {
                assert_eq!(
                    ACCEPTED_SAMPLES.contains(&(count as usize)),
                    case["canTag"],
                    "{}",
                    case["name"]
                );
            }
            assert_eq!(
                is_music(&serde_json::from_value(case["probabilities"].clone()).unwrap()),
                case["music"],
                "{}",
                case["name"]
            );
        }
    }
}
