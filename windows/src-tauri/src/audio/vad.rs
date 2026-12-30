//! Voice activity detection: sherpa-onnx (Silero VAD) through its C API, loaded at run time from
//! `sherpa-onnx-c-api.dll` next to Tacit.exe, plus the per-track pipeline that turns a stream of
//! 16 kHz samples into speech segments with wall-clock times (port of `AudioPipeline.swift`).

use super::logic::UnixSeconds;
use std::ffi::{c_char, c_void, CString};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const SAMPLE_RATE: f64 = 16_000.0;
const WINDOW: usize = 512;
const MIN_SPEECH_DURATION: f32 = 0.25;
const MIN_SPEECH_SAMPLES: u64 = (MIN_SPEECH_DURATION as f64 * SAMPLE_RATE) as u64;

/// A speech segment: samples at 16 kHz, `start`/`end` in wall-clock seconds.
#[derive(Debug, Clone, PartialEq)]
pub struct SpeechSegment {
    pub samples: Vec<f32>,
    pub start: UnixSeconds,
    pub end: UnixSeconds,
}

pub trait VoiceDetector: Send {
    /// Feeds one window (up to 512 samples).
    fn accept(&mut self, window: &[f32]);
    fn flush(&mut self);
    fn reset(&mut self);
    fn detected(&self) -> bool;
    /// Completed segments as `(start sample index in the current stream, samples)`.
    fn take_segments(&mut self) -> Vec<(i64, Vec<f32>)>;
}

// ------------------------------------------------------------------ sherpa-onnx FFI

#[repr(C)]
struct SileroConfig {
    model: *const c_char,
    threshold: f32,
    min_silence_duration: f32,
    min_speech_duration: f32,
    window_size: i32,
    max_speech_duration: f32,
}

#[repr(C)]
struct TenConfig {
    model: *const c_char,
    threshold: f32,
    min_silence_duration: f32,
    min_speech_duration: f32,
    window_size: i32,
    max_speech_duration: f32,
}

#[repr(C)]
struct VadConfig {
    silero_vad: SileroConfig,
    sample_rate: i32,
    num_threads: i32,
    provider: *const c_char,
    debug: i32,
    ten_vad: TenConfig,
}

#[repr(C)]
struct RawSegment {
    start: i64,
    samples: *const f32,
    n: i32,
}

type CreateFn = unsafe extern "C" fn(*const VadConfig, f32) -> *mut c_void;
type DestroyFn = unsafe extern "C" fn(*mut c_void);
type AcceptFn = unsafe extern "C" fn(*mut c_void, *const f32, i32);
type IntFn = unsafe extern "C" fn(*mut c_void) -> i32;
type VoidFn = unsafe extern "C" fn(*mut c_void);
type FrontFn = unsafe extern "C" fn(*mut c_void) -> *const RawSegment;
type FreeSegmentFn = unsafe extern "C" fn(*const RawSegment);

pub const DLL_NAME: &str = if cfg!(windows) {
    "sherpa-onnx-c-api.dll"
} else if cfg!(target_os = "macos") {
    "libsherpa-onnx-c-api.dylib"
} else {
    "libsherpa-onnx-c-api.so"
};

/// Where Tacit looks for the library: `TACIT_SHERPA_DIR`, then the directory of the executable.
pub fn library_path() -> PathBuf {
    let dir = std::env::var_os("TACIT_SHERPA_DIR")
        .map(PathBuf::from)
        .filter(|d| !d.as_os_str().is_empty())
        .or_else(|| std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)))
        .unwrap_or_default();
    dir.join(DLL_NAME)
}

pub struct SherpaApi {
    create: CreateFn,
    destroy: DestroyFn,
    accept: AcceptFn,
    empty: IntFn,
    detected: IntFn,
    pop: VoidFn,
    front: FrontFn,
    free_segment: FreeSegmentFn,
    reset: VoidFn,
    flush: VoidFn,
    // Keeps the DLL mapped for as long as any function pointer above is alive.
    _library: libloading::Library,
}

/// Opens the sherpa-onnx DLL. On Windows the dependencies (onnxruntime.dll) are resolved from the DLL's own
/// directory, never from System32, which ships an older copy.
pub fn open_library(path: &Path) -> Result<libloading::Library, String> {
    #[cfg(windows)]
    {
        const LOAD_LIBRARY_SEARCH_DEFAULT_DIRS: u32 = 0x0000_1000;
        const LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR: u32 = 0x0000_0100;
        unsafe {
            libloading::os::windows::Library::load_with_flags(path, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR)
                .map(Into::into)
        }
        .map_err(|e| format!("load: {e}"))
    }
    #[cfg(not(windows))]
    {
        unsafe { libloading::Library::new(path) }.map_err(|e| format!("load: {e}"))
    }
}

impl SherpaApi {
    pub fn load(path: &Path) -> Result<Arc<Self>, String> {
        let library = open_library(path)?;

        macro_rules! sym {
            ($name:literal, $ty:ty) => {
                *unsafe { library.get::<$ty>(concat!($name, "\0").as_bytes()) }.map_err(|e| format!("symbol {}: {e}", $name))?
            };
        }
        Ok(Arc::new(Self {
            create: sym!("SherpaOnnxCreateVoiceActivityDetector", CreateFn),
            destroy: sym!("SherpaOnnxDestroyVoiceActivityDetector", DestroyFn),
            accept: sym!("SherpaOnnxVoiceActivityDetectorAcceptWaveform", AcceptFn),
            empty: sym!("SherpaOnnxVoiceActivityDetectorEmpty", IntFn),
            detected: sym!("SherpaOnnxVoiceActivityDetectorDetected", IntFn),
            pop: sym!("SherpaOnnxVoiceActivityDetectorPop", VoidFn),
            front: sym!("SherpaOnnxVoiceActivityDetectorFront", FrontFn),
            free_segment: sym!("SherpaOnnxDestroySpeechSegment", FreeSegmentFn),
            reset: sym!("SherpaOnnxVoiceActivityDetectorReset", VoidFn),
            flush: sym!("SherpaOnnxVoiceActivityDetectorFlush", VoidFn),
            _library: library,
        }))
    }
}

pub struct SherpaVad {
    api: Arc<SherpaApi>,
    handle: *mut c_void,
}

// The detector is only ever used from one thread at a time (the recorder thread owns it).
unsafe impl Send for SherpaVad {}

impl SherpaVad {
    /// Same parameters as the Mac collector: 16 kHz, Silero threshold 0.5, min silence 0.5 s,
    /// min speech 0.25 s, window 512, max speech 20 s, one CPU thread, 30 s buffer.
    pub fn new(api: Arc<SherpaApi>, model: &Path) -> Result<Self, String> {
        Self::with_minimum(api, model, MIN_SPEECH_DURATION)
    }

    /// Finished watch memos follow the phone's half-second rule.
    pub(crate) fn for_watch(api: Arc<SherpaApi>, model: &Path) -> Result<Self, String> {
        Self::with_minimum(api, model, 0.5)
    }

    fn with_minimum(api: Arc<SherpaApi>, model: &Path, minimum: f32) -> Result<Self, String> {
        let model = CString::new(model.to_string_lossy().as_bytes()).map_err(|_| "model path".to_string())?;
        let provider = CString::new("cpu").unwrap();
        let ten = TenConfig {
            model: std::ptr::null(),
            threshold: 0.0,
            min_silence_duration: 0.0,
            min_speech_duration: 0.0,
            window_size: 0,
            max_speech_duration: 0.0,
        };
        let config = VadConfig {
            silero_vad: SileroConfig {
                model: model.as_ptr(),
                threshold: 0.5,
                min_silence_duration: 0.5,
                min_speech_duration: minimum,
                window_size: WINDOW as i32,
                max_speech_duration: 20.0,
            },
            sample_rate: 16_000,
            num_threads: 1,
            provider: provider.as_ptr(),
            debug: 0,
            ten_vad: ten,
        };
        let handle = unsafe { (api.create)(&config, 30.0) };
        if handle.is_null() {
            return Err("create detector".into());
        }
        Ok(Self { api, handle })
    }
}

impl Drop for SherpaVad {
    fn drop(&mut self) {
        unsafe { (self.api.destroy)(self.handle) }
    }
}

impl VoiceDetector for SherpaVad {
    fn accept(&mut self, window: &[f32]) {
        if !window.is_empty() {
            unsafe { (self.api.accept)(self.handle, window.as_ptr(), window.len() as i32) }
        }
    }

    fn flush(&mut self) {
        unsafe { (self.api.flush)(self.handle) }
    }

    fn reset(&mut self) {
        unsafe { (self.api.reset)(self.handle) }
    }

    fn detected(&self) -> bool {
        unsafe { (self.api.detected)(self.handle) != 0 }
    }

    fn take_segments(&mut self) -> Vec<(i64, Vec<f32>)> {
        let mut out = Vec::new();
        unsafe {
            while (self.api.empty)(self.handle) == 0 {
                let segment = (self.api.front)(self.handle);
                if segment.is_null() {
                    break;
                }
                let raw = &*segment;
                if !raw.samples.is_null() && raw.n > 0 {
                    out.push((raw.start, std::slice::from_raw_parts(raw.samples, raw.n as usize).to_vec()));
                }
                (self.api.free_segment)(segment);
                (self.api.pop)(self.handle);
            }
        }
        out
    }
}

// ------------------------------------------------------------------ per-track pipeline

/// One per track. Input is already 16 kHz mono; `start` is the wall-clock time of the first sample.
pub struct Pipeline<V: VoiceDetector> {
    vad: V,
    pending: Vec<f32>,
    origin: Option<UnixSeconds>,
    processed_samples: u64,
    buffer_head: u64,
    next_time: Option<UnixSeconds>,
    speech_active: bool,
    active_speech_start: Option<UnixSeconds>,
    skipped_silence: bool,
}

impl<V: VoiceDetector> Pipeline<V> {
    pub fn new(vad: V) -> Self {
        Self {
            vad,
            pending: Vec::new(),
            origin: None,
            processed_samples: 0,
            buffer_head: 0,
            next_time: None,
            speech_active: false,
            active_speech_start: None,
            skipped_silence: false,
        }
    }

    pub fn speech_active(&self) -> bool {
        self.speech_active
    }

    /// Wall-clock start of speech currently buffered inside the VAD (before it emits).
    pub fn active_speech_start(&self) -> Option<UnixSeconds> {
        self.active_speech_start
    }

    /// A gap larger than this between consecutive buffers restarts the stream (dropped frames,
    /// device change): VAD times are counted in samples, so a gap would shift every later timestamp.
    pub const MAX_DRIFT: f64 = 0.2;

    pub fn accept(&mut self, samples: &[f32], start: UnixSeconds) -> Vec<SpeechSegment> {
        if samples.is_empty() {
            return Vec::new();
        }
        let end = start + samples.len() as f64 / SAMPLE_RATE;
        let mut out = Vec::new();
        // Digital silence cannot contain speech. Skipping it is the biggest saving while idle.
        // The stream restarts at the next real buffer so later timestamps stay right.
        if !self.speech_active && samples.iter().all(|&s| s == 0.0) {
            self.skipped_silence = true;
            return out;
        }
        if self.skipped_silence || self.next_time.is_some_and(|t| (start - t).abs() > Self::MAX_DRIFT) {
            self.skipped_silence = false;
            out.extend(self.flush());
            self.vad.reset();
            self.origin = None;
            self.processed_samples = 0;
            self.buffer_head = 0;
            self.active_speech_start = None;
            self.pending.clear();
        }
        self.next_time = Some(end);
        let origin = *self.origin.get_or_insert(start);
        self.pending.extend_from_slice(samples);
        let mut offset = 0;
        while self.pending.len() - offset >= WINDOW {
            self.vad.accept(&self.pending[offset..offset + WINDOW]);
            offset += WINDOW;
            self.processed_samples += WINDOW as u64;
            self.drain(&mut out);
            let detected = self.vad.detected();
            if !detected {
                self.active_speech_start = None;
            } else if self.active_speech_start.is_none() {
                // sherpa-onnx v2.0.1 sets start_ from the buffer tail *after* this window.
                // Its lookback cannot reach before the last emitted segment or stream reset.
                let start = self
                    .processed_samples
                    .saturating_sub(2 * WINDOW as u64 + MIN_SPEECH_SAMPLES)
                    .max(self.buffer_head);
                self.active_speech_start = Some(origin + start as f64 / SAMPLE_RATE);
            }
        }
        self.pending.drain(..offset);
        self.speech_active = self.vad.detected();
        if !self.speech_active {
            self.active_speech_start = None;
        }
        out
    }

    /// Ends any speech in progress and returns what was pending.
    pub fn flush(&mut self) -> Vec<SpeechSegment> {
        let mut out = Vec::new();
        if !self.pending.is_empty() {
            self.vad.accept(&self.pending);
            self.processed_samples += self.pending.len() as u64;
            self.pending.clear();
        }
        self.vad.flush();
        self.drain(&mut out);
        self.speech_active = false;
        self.active_speech_start = None;
        out
    }

    fn drain(&mut self, out: &mut Vec<SpeechSegment>) {
        let Some(origin) = self.origin else {
            self.vad.take_segments();
            return;
        };
        for (index, samples) in self.vad.take_segments() {
            let index = index.max(0) as u64;
            self.buffer_head = self.buffer_head.max(index + samples.len() as u64);
            let start = origin + index as f64 / SAMPLE_RATE;
            let end = start + samples.len() as f64 / SAMPLE_RATE;
            out.push(SpeechSegment { samples, start, end });
        }
    }

    /// Drops the stream state (used when the capture source is replaced).
    pub fn restart(&mut self) {
        self.vad.reset();
        self.pending.clear();
        self.origin = None;
        self.processed_samples = 0;
        self.buffer_head = 0;
        self.next_time = None;
        self.speech_active = false;
        self.active_speech_start = None;
        self.skipped_silence = true;
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Energy detector with the same contract as Silero: speech starts when a window is loud and
    /// ends after `hang` quiet windows (15 × 32 ms ≈ 0.5 s); the segment includes the hang.
    pub struct FakeVad {
        stream_pos: i64,
        start: Option<i64>,
        buf: Vec<f32>,
        quiet: usize,
        done: Vec<(i64, Vec<f32>)>,
        pub resets: usize,
    }

    impl Default for FakeVad {
        fn default() -> Self {
            Self::new()
        }
    }

    impl FakeVad {
        pub fn new() -> Self {
            Self { stream_pos: 0, start: None, buf: Vec::new(), quiet: 0, done: Vec::new(), resets: 0 }
        }
        fn close(&mut self) {
            if let Some(s) = self.start.take() {
                self.done.push((s, std::mem::take(&mut self.buf)));
            }
            self.quiet = 0;
        }
    }

    impl VoiceDetector for FakeVad {
        fn accept(&mut self, window: &[f32]) {
            let rms = (window.iter().map(|v| v * v).sum::<f32>() / window.len() as f32).sqrt();
            if rms > 0.02 {
                if self.start.is_none() {
                    self.start = Some(self.stream_pos);
                }
                self.quiet = 0;
            } else if self.start.is_some() {
                self.quiet += 1;
            }
            if self.start.is_some() {
                self.buf.extend_from_slice(window);
                if self.quiet >= 15 {
                    self.close();
                }
            }
            self.stream_pos += window.len() as i64;
        }
        fn flush(&mut self) {
            self.close();
        }
        fn reset(&mut self) {
            self.resets += 1;
            self.stream_pos = 0;
            self.start = None;
            self.buf.clear();
            self.quiet = 0;
            self.done.clear();
        }
        fn detected(&self) -> bool {
            self.start.is_some()
        }
        fn take_segments(&mut self) -> Vec<(i64, Vec<f32>)> {
            std::mem::take(&mut self.done)
        }
    }

    fn voice(seconds: f64) -> Vec<f32> {
        (0..(seconds * SAMPLE_RATE) as usize).map(|i| 0.3 * (i as f32 * 0.2).sin()).collect()
    }

    fn quiet(seconds: f64) -> Vec<f32> {
        (0..(seconds * SAMPLE_RATE) as usize).map(|i| 0.0005 * (i as f32 * 0.3).sin()).collect()
    }

    fn feed(p: &mut Pipeline<FakeVad>, audio: &[f32], mut t: f64) -> (Vec<SpeechSegment>, f64) {
        let mut out = Vec::new();
        for chunk in audio.chunks(1600) {
            out.extend(p.accept(chunk, t));
            t += chunk.len() as f64 / SAMPLE_RATE;
        }
        (out, t)
    }

    #[test]
    fn active_speech_start_uses_sherpa_lookback_and_buffer_head() {
        let mut p = Pipeline::new(FakeVad::new());
        let origin = 100.0;
        let window_seconds = 512.0 / SAMPLE_RATE;
        let quiet = [0.001; WINDOW];
        let speech = [0.3; WINDOW];

        for i in 0..20 {
            p.accept(&quiet, origin + i as f64 * window_seconds);
        }
        p.accept(&speech, origin + 20.0 * window_seconds);
        // Tail = 21 windows, lookback = 2 windows + 4000 samples.
        let expected = origin + 5728.0 / SAMPLE_RATE;
        assert_eq!(p.active_speech_start(), Some(expected));

        let mut completed = Vec::new();
        for i in 21..36 {
            completed.extend(p.accept(&quiet, origin + i as f64 * window_seconds));
        }
        assert_eq!(p.active_speech_start(), None);
        let [previous] = completed.as_slice() else { panic!("expected one segment") };
        p.accept(&speech, origin + 36.0 * window_seconds);
        assert_eq!(p.active_speech_start(), Some(previous.end));

        p.restart();
        p.accept(&quiet, 200.0);
        p.accept(&speech, 200.0 + window_seconds);
        assert_eq!(p.active_speech_start(), Some(200.0));
    }

    #[test]
    fn a_spoken_phrase_becomes_one_segment_with_wall_clock_times() {
        let mut p = Pipeline::new(FakeVad::new());
        let t0 = 1_000_000.0;
        let mut audio = quiet(2.0);
        audio.extend(voice(3.0));
        audio.extend(quiet(2.0));
        let (segments, _) = feed(&mut p, &audio, t0);
        assert_eq!(segments.len(), 1, "{segments:?}");
        let s = &segments[0];
        assert!((s.start - (t0 + 2.0)).abs() < 0.04, "start {}", s.start - t0);
        assert!(s.samples.len() as f64 / SAMPLE_RATE >= 3.0);
        assert!((s.end - s.start - s.samples.len() as f64 / SAMPLE_RATE).abs() < 1e-9);
    }

    #[test]
    fn flush_ends_speech_in_progress() {
        let mut p = Pipeline::new(FakeVad::new());
        let (segments, _) = feed(&mut p, &voice(2.0), 50.0);
        assert!(segments.is_empty());
        assert!(p.speech_active());
        let rest = p.flush();
        assert_eq!(rest.len(), 1);
        assert!((rest[0].samples.len() as f64 / SAMPLE_RATE - 2.0).abs() < 0.05);
        assert!(!p.speech_active());
    }

    #[test]
    fn digital_silence_is_skipped_and_the_next_audio_restarts_the_clock() {
        let mut p = Pipeline::new(FakeVad::new());
        let t0 = 2_000.0;
        // ten minutes of digital silence in 100 ms buffers: no VAD work at all
        let silence = vec![0.0f32; 1600];
        for i in 0..6000 {
            assert!(p.accept(&silence, t0 + i as f64 * 0.1).is_empty());
        }
        assert_eq!(p.vad.stream_pos, 0);
        // speech arrives 600 s later: its segment must carry the real time, not "0 s after start"
        let (mut segments, t) = feed(&mut p, &voice(2.0), t0 + 600.0);
        let (more, _) = feed(&mut p, &quiet(1.0), t);
        segments.extend(more);
        assert_eq!(segments.len(), 1);
        assert!((segments[0].start - (t0 + 600.0)).abs() < 0.04, "start {}", segments[0].start - t0);
        assert!(p.vad.resets >= 1);
    }

    #[test]
    fn a_timestamp_gap_restarts_the_stream_and_finishes_the_open_segment() {
        let mut p = Pipeline::new(FakeVad::new());
        let (a, t) = feed(&mut p, &voice(1.0), 100.0);
        assert!(a.is_empty());
        // 5 s of lost audio, then more speech
        let (b, t2) = feed(&mut p, &voice(1.0), t + 5.0);
        assert_eq!(b.len(), 1, "the segment in progress is closed at the gap");
        assert!((b[0].start - 100.0).abs() < 0.04);
        let rest = p.flush();
        assert_eq!(rest.len(), 1);
        assert!((rest[0].start - (t + 5.0)).abs() < 0.04);
        let _ = t2;
    }

    #[test]
    fn small_timestamp_jitter_does_not_restart_the_stream() {
        let mut p = Pipeline::new(FakeVad::new());
        let mut t = 10.0;
        for _ in 0..20 {
            p.accept(&voice(0.1), t);
            t += 0.1 + 0.01; // 10 ms jitter, below MAX_DRIFT
        }
        assert_eq!(p.vad.resets, 0);
    }

    #[test]
    fn restart_forgets_state() {
        let mut p = Pipeline::new(FakeVad::new());
        let _ = feed(&mut p, &voice(1.0), 10.0);
        p.restart();
        assert!(!p.speech_active());
        let (s, t) = feed(&mut p, &voice(1.0), 500.0);
        let mut s = s;
        s.extend(feed(&mut p, &quiet(1.0), t).0);
        assert_eq!(s.len(), 1);
        assert!((s[0].start - 500.0).abs() < 0.04);
    }

    /// Runs only where the sherpa-onnx library, the Silero model and a speech WAV are available:
    /// `TACIT_SHERPA_DIR` (DLL directory), `TACIT_VAD_MODEL` (silero_vad.onnx), `TACIT_TEST_WAV`.
    fn real_vad() -> Option<Pipeline<SherpaVad>> {
        let (Some(dir), Some(model)) = (std::env::var_os("TACIT_SHERPA_DIR"), std::env::var_os("TACIT_VAD_MODEL")) else {
            eprintln!("skipped: sherpa-onnx library or model not configured");
            return None;
        };
        let api = SherpaApi::load(&Path::new(&dir).join(DLL_NAME)).expect("load sherpa-onnx");
        Some(Pipeline::new(SherpaVad::new(api, Path::new(&model)).expect("create vad")))
    }

    #[test]
    fn real_silero_ignores_quiet_noise_and_keeps_speech_with_the_right_times() {
        let Some(mut p) = real_vad() else { return };
        // 5 s of quiet noise: nothing
        let (segments, t) = feed_real(&mut p, &quiet(5.0), 1000.0);
        assert!(segments.is_empty());
        assert!(p.flush().is_empty());
        let Some(speech) = crate::audio::testwav::from_env_16k() else { return };
        let speech_seconds = speech.len() as f64 / SAMPLE_RATE;
        // noise, speech, then 3 s of silence so the detector can close the last segment
        let mut audio = quiet(2.0);
        audio.extend(&speech);
        audio.extend(quiet(3.0));
        let (mut segments, _) = feed_real(&mut p, &audio, t + 100.0);
        segments.extend(p.flush());
        assert!(!segments.is_empty(), "speech must be found");
        let kept: f64 = segments.iter().map(|s| s.samples.len() as f64 / SAMPLE_RATE).sum();
        assert!(kept > speech_seconds * 0.6 && kept < speech_seconds + 1.0, "kept {kept:.1} s of {speech_seconds:.1} s of speech");
        let first = &segments[0];
        assert!((first.start - (t + 100.0 + 2.0)).abs() < 1.5, "first segment starts at {:.2} s", first.start - (t + 100.0));
        for pair in segments.windows(2) {
            assert!(pair[1].start >= pair[0].end - 0.05, "segments must not overlap");
        }
        eprintln!("real VAD: {} segments, {kept:.1} s kept of {speech_seconds:.1} s", segments.len());
    }

    fn feed_real(p: &mut Pipeline<SherpaVad>, audio: &[f32], mut t: f64) -> (Vec<SpeechSegment>, f64) {
        let mut out = Vec::new();
        for chunk in audio.chunks(1600) {
            let active_start = p.active_speech_start();
            let segments = p.accept(chunk, t);
            if let (Some(active_start), Some(segment)) = (active_start, segments.first()) {
                assert!(
                    (active_start - segment.start).abs() < 0.5 / SAMPLE_RATE,
                    "active start {active_start} differs from emitted start {}",
                    segment.start
                );
            }
            out.extend(segments);
            t += chunk.len() as f64 / SAMPLE_RATE;
        }
        (out, t)
    }
}
