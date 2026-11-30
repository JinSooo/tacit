//! Windows ONNX Runtime line recognizer for `PP-OCRv6_small_rec_onnx`.
//!
//! Uses `ort` with `load-dynamic` pointed at the same `onnxruntime.dll` bundled by sherpa-onnx
//! (preloaded via `audio::vad::open_library` so packaged dependencies resolve from the DLL's own
//! directory first). Runs batch=1 per line with CPU memory arena disabled, memory
//! pattern disabled, and 2 intra-op threads. The session loads lazily on first need and releases
//! after 10 minutes without inference.

use super::logic::ScreenRect;
use super::models::{dict_path, model_path, models_ready_in_dir, OcrModelDownloader};
use super::rec_logic::{
    ctc_decode, line_crop_hash, parse_ctc_vocab, preprocess_line_bgra, valid_reread, validate_ctc_classes, LineRecCache, DEFAULT_CACHE_CAPACITY,
    REC_HEIGHT,
};
use ort::session::Session;
use ort::value::Tensor;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

pub const ONNXRUNTIME_DLL_NAME: &str = "onnxruntime.dll";
pub const DEFAULT_IDLE_RELEASE: Duration = Duration::from_secs(600);

/// Result of attempting to re-read a line with the ONNX recognition model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OnnxLineResult {
    /// Model ran (or hit cache) and returned valid cleaned text.
    Recognized(String),
    /// Model ran (or hit cache) and returned empty/blank/anomalous output: keep pass-1 text.
    Anomalous,
    /// Model files are missing or ORT runtime/session could not initialize: caller may fall back
    /// to the installed Windows en-US recognizer.
    Unavailable,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FrameRereadStats {
    pub inferred: usize,
    pub cache_hits: usize,
    pub infer_ms: u64,
    pub session_loaded: bool,
}

struct OrtRuntime {
    _preloaded: libloading::Library,
    env: ort::environment::Environment,
}

static ORT_RUNTIME: OnceLock<Result<Arc<OrtRuntime>, String>> = OnceLock::new();

/// Finds the bundled DLL or an explicit development override.
fn onnxruntime_dll_path() -> Result<PathBuf, String> {
    let dir = std::env::var_os("TACIT_SHERPA_DIR")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
        })
        .ok_or_else(|| "onnxruntime.dll directory unavailable".to_string())?;
    Ok(dir.join(ONNXRUNTIME_DLL_NAME))
}

fn init_ort_runtime() -> Result<Arc<OrtRuntime>, String> {
    ORT_RUNTIME
        .get_or_init(|| load_ort_runtime(&onnxruntime_dll_path()?))
        .clone()
}

fn checked_runtime_path(path: &Path) -> Result<PathBuf, String> {
    let absolute = path
        .canonicalize()
        .map(super::rec_logic::strip_verbatim_prefix)
        .map_err(|e| format!("resolve onnxruntime.dll at {}: {e}", path.display()))?;
    let meta = std::fs::metadata(&absolute)
        .map_err(|e| format!("read onnxruntime.dll at {}: {e}", absolute.display()))?;
    if !absolute.is_absolute() || !meta.is_file() || meta.len() == 0 {
        return Err(format!("onnxruntime.dll unavailable at {}", absolute.display()));
    }
    Ok(absolute)
}

fn load_ort_runtime(dll_path: &Path) -> Result<Arc<OrtRuntime>, String> {
    let abs_path = checked_runtime_path(dll_path)?;
    // LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR puts bundled dependencies next to this DLL first.
    // LOAD_LIBRARY_SEARCH_DEFAULT_DIRS still includes System32 for system dependencies.
    let preloaded = crate::audio::vad::open_library(&abs_path)?;
    let env = ort::init_from(&abs_path)
        .map_err(|e| format!("ort::init_from failed: {e}"))?
        .with_name("tacit-ocr")
        .build()
        .map_err(|e| format!("ort environment build failed: {e}"))?;
    Ok(Arc::new(OrtRuntime {
        _preloaded: preloaded,
        env,
    }))
}

struct LoadedSession {
    session: Session,
    vocab: Vec<String>,
    input_name: String,
    last_used: Instant,
}

pub struct OnnxLineRecognizer {
    model_dir: PathBuf,
    downloader: Option<Arc<OcrModelDownloader>>,
    repair_requested: bool,
    idle_release: Duration,
    session: Option<LoadedSession>,
    cache: LineRecCache,
    last_error_at: Option<Instant>,
    frame_stats: FrameRereadStats,
}

impl OnnxLineRecognizer {
    pub fn new(model_dir: PathBuf) -> Self {
        Self::with_options(model_dir, DEFAULT_IDLE_RELEASE, DEFAULT_CACHE_CAPACITY)
    }

    pub fn with_options(model_dir: PathBuf, idle_release: Duration, cache_capacity: usize) -> Self {
        Self {
            model_dir,
            downloader: None,
            repair_requested: false,
            idle_release,
            session: None,
            cache: LineRecCache::new(cache_capacity),
            last_error_at: None,
            frame_stats: FrameRereadStats::default(),
        }
    }

    pub(super) fn with_downloader(mut self, downloader: Option<Arc<OcrModelDownloader>>) -> Self {
        self.downloader = downloader;
        self
    }

    pub fn model_dir(&self) -> &Path {
        &self.model_dir
    }

    pub fn models_present(&self) -> bool {
        self.downloader.as_ref().is_none_or(|dl| dl.verified())
            && models_ready_in_dir(&self.model_dir)
    }

    pub fn is_session_loaded(&self) -> bool {
        self.session.is_some()
    }

    pub fn begin_frame(&mut self) {
        self.release_if_idle();
        self.frame_stats = FrameRereadStats {
            inferred: 0,
            cache_hits: 0,
            infer_ms: 0,
            session_loaded: self.session.is_some(),
        };
    }

    pub fn finish_frame(&mut self) -> FrameRereadStats {
        self.frame_stats.session_loaded = self.session.is_some();
        self.frame_stats
    }

    /// Drops the ONNX session if it has not executed inference for at least `idle_release`
    /// (default 10 minutes). Keeps the small bounded line cache so unchanged screens do not
    /// immediately reload the session.
    pub fn release_if_idle(&mut self) -> bool {
        if self
            .session
            .as_ref()
            .is_some_and(|s| s.last_used.elapsed() >= self.idle_release)
        {
            self.session = None;
            if std::env::var_os("TACIT_SCREEN_TEXT_TRACE").is_some() {
                eprintln!("[screen-text] onnx ocr session released after idle");
            }
            return true;
        }
        false
    }

    /// Re-read a single cropped line (batch=1) from a top-down BGRA image.
    pub fn recognize_line(
        &mut self,
        pass1_text: &str,
        src_bgra: &[u8],
        src_w: i32,
        src_h: i32,
        rect: ScreenRect,
    ) -> OnnxLineResult {
        if self.session.is_none() && !self.models_present() {
            return OnnxLineResult::Unavailable;
        }
        self.release_if_idle();

        let box_w = rect.2 - rect.0;
        let box_h = rect.3 - rect.1;
        let Some(crop_hash) = line_crop_hash(src_bgra, src_w, src_h, rect) else {
            return OnnxLineResult::Anomalous;
        };
        if let Some(cached) = self.cache.get(pass1_text, box_w, box_h, crop_hash) {
            self.frame_stats.cache_hits += 1;
            return cached.map_or(OnnxLineResult::Anomalous, OnnxLineResult::Recognized);
        }

        if let Err(err) = self.ensure_session() {
            if std::env::var_os("TACIT_SCREEN_TEXT_TRACE").is_some() {
                eprintln!("[screen-text] onnx ocr unavailable: {err}");
            }
            return OnnxLineResult::Unavailable;
        }

        let Some((tensor_data, target_w, _resized_w)) =
            preprocess_line_bgra(src_bgra, src_w, src_h, rect)
        else {
            return OnnxLineResult::Anomalous;
        };

        let started = Instant::now();
        let decoded = {
            let loaded = self.session.as_mut().expect("session just ensured");
            let result = run_session_once(loaded, tensor_data, target_w);
            loaded.last_used = Instant::now();
            result
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        self.frame_stats.inferred += 1;
        self.frame_stats.infer_ms = self.frame_stats.infer_ms.saturating_add(elapsed_ms);

        match decoded {
            Ok(maybe_text) => {
                let maybe_text = maybe_text.filter(|text| valid_reread(pass1_text, text));
                self.cache
                    .insert(pass1_text.to_string(), box_w, box_h, crop_hash, maybe_text.clone());
                maybe_text.map_or(OnnxLineResult::Anomalous, OnnxLineResult::Recognized)
            }
            Err(err) => {
                if std::env::var_os("TACIT_SCREEN_TEXT_TRACE").is_some() {
                    eprintln!("[screen-text] onnx ocr inference error: {err}");
                }
                OnnxLineResult::Anomalous
            }
        }
    }

    /// Direct inference helper (bypassing the pass-1 cache), primarily for benchmarks and tests.
    pub fn recognize_crop_uncached(
        &mut self,
        src_bgra: &[u8],
        src_w: i32,
        src_h: i32,
        rect: ScreenRect,
    ) -> Result<Option<String>, String> {
        self.ensure_session()?;
        let (tensor_data, target_w, _) = preprocess_line_bgra(src_bgra, src_w, src_h, rect)
            .ok_or_else(|| "invalid crop bounds".to_string())?;
        let loaded = self.session.as_mut().expect("session just ensured");
        let out = run_session_once(loaded, tensor_data, target_w);
        loaded.last_used = Instant::now();
        out
    }

    fn ensure_session(&mut self) -> Result<(), String> {
        if self.session.is_some() {
            return Ok(());
        }
        // Throttle retries briefly if loading failed (e.g. broken model or missing DLL).
        if self
            .last_error_at
            .is_some_and(|at| at.elapsed() < Duration::from_secs(30))
        {
            return Err("in load failure backoff".to_string());
        }
        match self.load_session() {
            Ok(loaded) => {
                self.last_error_at = None;
                self.repair_requested = false;
                self.session = Some(loaded);
                Ok(())
            }
            Err(err) => {
                self.last_error_at = Some(Instant::now());
                self.cache.clear();
                // Re-downloading cannot fix a runtime (DLL) failure, so only model or dictionary
                // problems ask the downloader to verify the files again.
                if !self.repair_requested && init_ort_runtime().is_ok() {
                    if let Some(downloader) = &self.downloader {
                        downloader.repair_background();
                        self.repair_requested = true;
                    }
                }
                Err(err)
            }
        }
    }

    fn load_session(&self) -> Result<LoadedSession, String> {
        let m_path = model_path(&self.model_dir);
        let d_path = dict_path(&self.model_dir);
        if !m_path.is_file() || !d_path.is_file() {
            return Err("ocr model files missing".to_string());
        }
        let yml = std::fs::read_to_string(&d_path)
            .map_err(|e| format!("read {}: {e}", d_path.display()))?;
        let vocab = parse_ctc_vocab(&yml)?;
        let runtime = init_ort_runtime()?;

        let started = Instant::now();
        let session = Session::builder(&runtime.env)
            .map_err(|e| format!("session builder: {e}"))?
            .with_execution_providers([
                ort::ep::CPU::default().with_arena_allocator(false).build()
            ])
            .map_err(|e| format!("cpu ep: {e}"))?
            .with_memory_pattern(false)
            .map_err(|e| format!("memory pattern: {e}"))?
            .with_intra_threads(2)
            .map_err(|e| format!("intra threads: {e}"))?
            .with_inter_threads(1)
            .map_err(|e| format!("inter threads: {e}"))?
            .commit_from_file(&m_path)
            .map_err(|e| format!("commit model {}: {e}", m_path.display()))?;

        let output_shape = session
            .outputs()
            .first()
            .and_then(|output| output.dtype().tensor_shape())
            .ok_or_else(|| "missing CTC tensor output".to_string())?;
        validate_ctc_classes(vocab.len(), output_shape)?;

        let input_name = session
            .inputs()
            .first()
            .map(|o| o.name().to_string())
            .unwrap_or_else(|| "x".to_string());

        if std::env::var_os("TACIT_SCREEN_TEXT_TRACE").is_some() {
            eprintln!(
                "[screen-text] onnx ocr session loaded in {} ms (vocab={})",
                started.elapsed().as_millis(),
                vocab.len()
            );
        }

        Ok(LoadedSession {
            session,
            vocab,
            input_name,
            last_used: Instant::now(),
        })
    }
}

fn run_session_once(
    loaded: &mut LoadedSession,
    tensor_data: Vec<f32>,
    target_w: usize,
) -> Result<Option<String>, String> {
    let input = Tensor::from_array(([1usize, 3, REC_HEIGHT, target_w], tensor_data))
        .map_err(|e| format!("create input tensor: {e}"))?;
    let outputs = loaded
        .session
        .run(ort::inputs![loaded.input_name.as_str() => input])
        .map_err(|e| format!("session run: {e}"))?;
    if outputs.len() == 0 {
        return Ok(None);
    }
    let (shape, data) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| format!("extract output tensor: {e}"))?;
    if shape.len() != 3 || shape[0] != 1 || shape[1] <= 0 || shape[2] <= 0 {
        return Err(format!("unexpected output shape: {shape:?}"));
    }
    let steps = shape[1] as usize;
    let classes = shape[2] as usize;
    Ok(ctc_decode(data, steps, classes, &loaded.vocab))
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_path_has_no_fallback_when_canonicalization_fails() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join(ONNXRUNTIME_DLL_NAME);
        assert!(checked_runtime_path(&missing).is_err());
        std::fs::write(&missing, b"").unwrap();
        assert!(checked_runtime_path(&missing).is_err());
        std::fs::write(&missing, b"fixture").unwrap();
        assert_eq!(
            checked_runtime_path(&missing).unwrap(),
            super::super::rec_logic::strip_verbatim_prefix(missing.canonicalize().unwrap())
        );
    }
}
