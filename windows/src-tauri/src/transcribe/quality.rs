//! Per-installation transcription preferences and the optional local Qwen decoder.
use super::worker::{InferenceError as Error, Recognition};
use serde::{Deserialize, Serialize};
use std::ffi::{c_char, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::OnceLock;

pub(crate) const PROBE: &str = "--probe-quality";
pub(crate) const SETTINGS_FILE: &str = "transcription-settings.json";

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Quality {
    #[default]
    Fast,
    Precise,
    High,
}

impl Quality {
    pub(crate) fn parse(value: &str) -> Self {
        match value {
            "precise" => Self::Precise,
            "high" => Self::High,
            _ => Self::Fast,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Precise => "precise",
            Self::High => "high",
        }
    }

    pub(crate) fn model(self) -> Option<&'static Model> {
        static MODELS: OnceLock<Vec<Model>> = OnceLock::new();
        MODELS
            .get_or_init(|| {
                serde_json::from_str(include_str!("../../../../packages/model-settings/local-transcription.json"))
                    .expect("valid bundled transcription catalog")
            })
            .iter()
            .find(|model| model.quality == self)
    }

    pub(crate) fn installed(self, models: &Path) -> Option<PathBuf> {
        let model = self.model()?;
        let dir = models.join(&model.directory);
        model
            .files
            .iter()
            .all(|f| {
                std::fs::metadata(dir.join(&f.file)).is_ok_and(|m| {
                    m.is_file() && f.accepts(m.len())
                })
            })
            .then_some(dir)
    }
}

#[derive(Deserialize)]
pub(crate) struct ModelFile {
    pub file: String,
    pub bytes: u64,
    sha256: String,
    compact: Option<CompactWeights>,
}

#[derive(Deserialize)]
struct CompactWeights {
    bytes: u64,
    sha256: String,
}

impl ModelFile {
    fn accepts(&self, bytes: u64) -> bool {
        self.expected_digest(bytes).is_some()
    }

    pub(crate) fn expected_digest(&self, bytes: u64) -> Option<&str> {
        if bytes == self.bytes {
            return Some(&self.sha256);
        }
        self.compact.as_ref().filter(|c| bytes == c.bytes).map(|c| c.sha256.as_str())
    }
}

#[derive(Deserialize)]
pub(crate) struct Model {
    quality: Quality,
    pub directory: String,
    pub files: Vec<ModelFile>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    #[default]
    Local,
    Cloud,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Settings {
    pub mode: Mode,
    pub preset: String,
    #[serde(rename = "workspaceID")]
    pub workspace_id: String,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            mode: Mode::Local,
            preset: "dashscope".into(),
            workspace_id: String::new(),
            base_url: String::new(),
            model: String::new(),
            quality: None,
        }
    }
}

impl Settings {
    pub(crate) fn load(dir: &Path) -> Self {
        Self::read(dir).unwrap_or_default()
    }

    pub(crate) fn read(dir: &Path) -> std::io::Result<Self> {
        match std::fs::read(dir.join(SETTINGS_FILE)) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    pub(crate) fn save(&self, dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        crate::config::atomic_write(&dir.join(SETTINGS_FILE), &serde_json::to_vec(self)?)
    }

    pub(crate) fn fast_local(&self) -> bool {
        self.mode == Mode::Local && self.local_quality() == Quality::Fast
    }

    pub(crate) fn local_quality(&self) -> Quality {
        if self.mode == Mode::Cloud {
            Quality::Fast
        } else {
            Quality::parse(self.quality.as_deref().unwrap_or_default())
        }
    }
}

fn valid_terms(terms: &[String]) -> Vec<&str> {
    static TERM: OnceLock<fancy_regex::Regex> = OnceLock::new();
    let matcher = TERM.get_or_init(|| fancy_regex::Regex::new(r"\A[\p{L}\p{N}][\p{L}\p{N} ._+\-]{1,31}\z").unwrap());
    let mut seen = std::collections::HashSet::new();
    terms
        .iter()
        .map(|item| item.trim())
        .filter(|term| matcher.is_match(term).unwrap_or(false) && crate::redaction::redact_string(term).1 == 0 && seen.insert(term.to_lowercase()))
        .take(24)
        .collect()
}

fn escape_literal(text: &str) -> String {
    let mut escaped = String::new();
    for ch in text.chars() {
        if matches!(ch, '.' | '+' | '-') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

#[derive(Default)]
pub(super) struct Vocabulary(Vec<Term>);

struct Term {
    word: String,
    literal: fancy_regex::Regex,
    han: Vec<char>,
}

fn is_han(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

fn same_reading(left: char, right: char) -> bool {
    static READINGS: OnceLock<Vec<&'static str>> = OnceLock::new();
    let readings = READINGS.get_or_init(|| include_str!("../../../../hub/src/data/mandarin-readings.tsv").lines().collect());
    let read = |ch: char| readings.get((ch as usize).saturating_sub(0x4e00)).copied().unwrap_or_default();
    left == right || (is_han(left) && is_han(right) && !read(left).is_empty() && read(left) == read(right))
}

impl Vocabulary {
    pub(super) fn new(terms: &[String]) -> Self {
        Self(
            valid_terms(terms)
                .into_iter()
                .filter_map(|word| {
                    let spelling = if (2..=12).contains(&word.len()) && word.bytes().all(|c| c.is_ascii_alphanumeric()) {
                        word.chars().map(|c| c.to_string()).collect::<Vec<_>>().join(r"[ \t]*")
                    } else {
                        escape_literal(word)
                    };
                    let literal = fancy_regex::Regex::new(&format!(r"(?i)(?<![A-Za-z0-9]){spelling}(?![A-Za-z0-9])")).ok()?;
                    let han = if word.chars().all(is_han) { word.chars().collect() } else { Vec::new() };
                    Some(Term {
                        word: word.into(),
                        literal,
                        han,
                    })
                })
                .collect(),
        )
    }

    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn supported(&self, source: &str) -> Vec<String> {
        const PROTECTED: &str = "不没未无别否非勿莫零〇一二三四五六七八九十百千万亿两";
        let speech: Vec<_> = source.chars().collect();
        self.0
            .iter()
            .filter(|term| {
                if term.literal.is_match(source).unwrap_or(false) {
                    return true;
                }
                if term.han.len() < 3 {
                    return false;
                }
                let near = speech.windows(term.han.len()).any(|window| {
                    let mut differences = term.han.iter().copied().zip(window.iter().copied()).filter(|(a, b)| a != b);
                    differences
                        .next()
                        .is_some_and(|(a, b)| !PROTECTED.contains(a) && !PROTECTED.contains(b) && same_reading(a, b) && differences.next().is_none())
                });
                near && !self.0.iter().any(|other| {
                    other.word != term.word && other.han.len() == term.han.len() && term.han.iter().zip(&other.han).all(|(a, b)| same_reading(*a, *b))
                })
            })
            .map(|term| term.word.clone())
            .collect()
    }
}

fn prompt(terms: &[String]) -> String {
    let words = valid_terms(terms);
    if words.is_empty() {
        String::new()
    } else {
        format!("Preserve spelling: {}", words.join(", "))
    }
}

pub(super) fn line(text: &str) -> Option<String> {
    let clean = text
        .split(['\r', '\n', '\x0b', '\x0c', '\u{85}', '\u{2028}', '\u{2029}'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let clean = clean.trim();
    (clean.chars().any(char::is_alphanumeric) && !clean.contains('\0')).then(|| clean.to_owned())
}

pub(crate) fn library_path() -> Option<PathBuf> {
    Some(std::env::current_exe().ok()?.parent()?.join("tacit_qwen.dll"))
}

type Open = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut c_void;
type SetPrompt = unsafe extern "C" fn(*mut c_void, *const c_char) -> i32;
type Decode = unsafe extern "C" fn(*mut c_void, *const f32, i32) -> *mut c_char;
type Close = unsafe extern "C" fn(*mut c_void);
type FreeText = unsafe extern "C" fn(*mut c_char);

struct Api {
    open: Open,
    set_prompt: SetPrompt,
    decode: Decode,
    close: Close,
    free_text: FreeText,
    _library: Option<libloading::Library>,
}

impl Api {
    fn load() -> Result<Self, Error> {
        let library = crate::audio::vad::open_library(&library_path().ok_or(Error::Library)?).map_err(|_| Error::Library)?;
        // The DLL allocates and frees its own strings.
        unsafe {
            Ok(Self {
                open: *library.get(b"tacit_qwen_open\0").map_err(|_| Error::Library)?,
                set_prompt: *library.get(b"tacit_qwen_set_prompt\0").map_err(|_| Error::Library)?,
                decode: *library.get(b"tacit_qwen_decode\0").map_err(|_| Error::Library)?,
                close: *library.get(b"tacit_qwen_close\0").map_err(|_| Error::Library)?,
                free_text: *library.get(b"tacit_qwen_free_text\0").map_err(|_| Error::Library)?,
                _library: Some(library),
            })
        }
    }
}

pub(crate) struct Qwen {
    api: Api,
    handle: NonNull<c_void>,
}

impl Qwen {
    pub(crate) fn open(models: &Path, quality: Quality) -> Result<Self, Error> {
        let dir = quality.installed(models).ok_or(Error::Models)?;
        let weights = quality.model().ok_or(Error::Models)?.files.iter().map(|f| f.bytes).sum::<u64>();
        if !memory_available(weights + 512 * 1024 * 1024) {
            return Err(Error::Models);
        }
        Self::open_with(&dir, Api::load()?)
    }

    fn open_with(dir: &Path, api: Api) -> Result<Self, Error> {
        let path = CString::new(dir.to_str().ok_or(Error::Models)?).map_err(|_| Error::Models)?;
        let handle = NonNull::new(unsafe { (api.open)(path.as_ptr(), c"".as_ptr()) }).ok_or(Error::Models)?;
        Ok(Self { api, handle })
    }

    pub(super) fn recognize(&mut self, samples: &[f32], terms: &[String]) -> Result<Recognition, Error> {
        let hint = CString::new(prompt(terms)).map_err(|_| Error::Transcription)?;
        if unsafe { (self.api.set_prompt)(self.handle.as_ptr(), hint.as_ptr()) } != 0 {
            return Err(Error::Transcription);
        }
        let mut parts = Vec::new();
        for samples in samples.chunks(30 * 16_000) {
            let result = unsafe { (self.api.decode)(self.handle.as_ptr(), samples.as_ptr(), samples.len() as i32) };
            if result.is_null() {
                return Err(Error::Transcription);
            }
            let clean = unsafe {
                let clean = CStr::from_ptr(result).to_str().ok().and_then(line);
                (self.api.free_text)(result);
                clean
            };
            parts.push(clean.ok_or(Error::Transcription)?);
        }
        if parts.is_empty() {
            return Err(Error::Transcription);
        }
        Ok(Recognition {
            text: parts.join(" "),
            confidence: None,
            language: None,
        })
    }
}

impl Drop for Qwen {
    fn drop(&mut self) {
        unsafe { (self.api.close)(self.handle.as_ptr()) }
    }
}

#[cfg(windows)]
fn memory_available(required: u64) -> bool {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    (unsafe { GlobalMemoryStatusEx(&mut status).is_ok() }) && status.ullAvailPhys >= required
}

#[cfg(not(windows))]
fn memory_available(_required: u64) -> bool {
    true
}

#[derive(Default)]
pub(super) enum Decoder {
    #[default]
    Unloaded,
    Unavailable,
    Ready(Qwen),
}

impl Decoder {
    pub(super) fn get(&mut self, load: impl FnOnce() -> Result<Qwen, Error>) -> Option<&mut Qwen> {
        if matches!(self, Self::Unloaded) {
            *self = load().map_or(Self::Unavailable, Self::Ready);
        }
        match self {
            Self::Ready(decoder) => Some(decoder),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn quality_and_sentence_hints_match_the_shared_fixtures() {
        let fixture: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/transcription-quality.json")).unwrap();
        let weights = Quality::Precise.model().unwrap().files.iter().find(|f| f.file == "model.safetensors").unwrap();
        for row in fixture["preciseWeights"].as_array().unwrap() {
            assert_eq!(weights.accepts(row["bytes"].as_u64().unwrap()), row["accepted"].as_bool().unwrap());
        }
        let strings = |value: &Value| serde_json::from_value::<Vec<String>>(value.clone()).unwrap();
        for row in fixture["choices"].as_array().unwrap() {
            let settings = Settings {
                quality: row["quality"].as_str().map(str::to_owned),
                mode: if row["cloud"] == true { Mode::Cloud } else { Mode::Local },
                ..Settings::default()
            };
            assert_eq!(settings.local_quality().name(), row["mac"]);
        }
        for row in fixture["terms"].as_array().unwrap() {
            assert_eq!(prompt(&strings(&row["input"])), row["prompt"]);
        }
        for row in fixture["context"].as_array().unwrap() {
            assert_eq!(
                Vocabulary::new(&strings(&row["input"])).supported(row["source"].as_str().unwrap()),
                strings(&row["output"]),
                "{row}"
            );
        }
        for row in fixture["text"].as_array().unwrap() {
            assert_eq!(line(row["input"].as_str().unwrap()).as_deref(), row["output"].as_str());
        }
    }

    #[test]
    fn failed_model_load_is_not_repeated_in_the_same_worker() {
        let mut decoder = Decoder::default();
        assert!(decoder.get(|| Err(Error::Models)).is_none());
        assert!(decoder.get(|| panic!("a failed load must not repeat")).is_none());
    }

    #[test]
    fn native_interface_clears_the_previous_sentence_hint_and_chunks_long_audio() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static FREED: AtomicUsize = AtomicUsize::new(0);

        #[derive(Default)]
        struct Fixture {
            hint: String,
            prompts: Vec<String>,
            chunks: Vec<i32>,
        }
        unsafe extern "C" fn open(_: *const c_char, _: *const c_char) -> *mut c_void {
            Box::into_raw(Box::new(Fixture::default())).cast()
        }
        unsafe extern "C" fn set(ctx: *mut c_void, hint: *const c_char) -> i32 {
            let state = unsafe { &mut *ctx.cast::<Fixture>() };
            state.hint = unsafe { CStr::from_ptr(hint) }.to_str().unwrap().into();
            state.prompts.push(state.hint.clone());
            0
        }
        unsafe extern "C" fn decode(ctx: *mut c_void, _: *const f32, count: i32) -> *mut c_char {
            unsafe extern "C" {
                fn malloc(size: usize) -> *mut c_void;
            }
            let state = unsafe { &mut *ctx.cast::<Fixture>() };
            state.chunks.push(count);
            let text = if state.hint.is_empty() { c"Plain sentence." } else { c"Check Atlas." };
            let bytes = text.to_bytes_with_nul();
            let ptr = unsafe { malloc(bytes.len()) }.cast::<c_char>();
            unsafe { std::ptr::copy_nonoverlapping(text.as_ptr(), ptr, bytes.len()) };
            ptr
        }
        unsafe extern "C" fn close(ctx: *mut c_void) {
            drop(unsafe { Box::from_raw(ctx.cast::<Fixture>()) });
        }
        unsafe extern "C" fn free_text(text: *mut c_char) {
            unsafe extern "C" {
                fn free(ptr: *mut c_void);
            }
            unsafe { free(text.cast()) };
            FREED.fetch_add(1, Ordering::Relaxed);
        }
        let mut qwen = Qwen::open_with(
            Path::new("fixture"),
            Api {
                open,
                set_prompt: set,
                decode,
                close,
                free_text,
                _library: None,
            },
        )
        .unwrap();
        assert_eq!(
            qwen.recognize(&vec![0.0; 481_000], &["Atlas".into()]).unwrap().text,
            "Check Atlas. Check Atlas."
        );
        assert_eq!(qwen.recognize(&[0.0], &[]).unwrap().text, "Plain sentence.");
        let state = unsafe { &*qwen.handle.as_ptr().cast::<Fixture>() };
        assert_eq!(state.prompts, ["Preserve spelling: Atlas", ""]);
        assert_eq!(state.chunks, [480_000, 1000, 1]);
        assert_eq!(FREED.load(Ordering::Relaxed), 3);
    }
}
