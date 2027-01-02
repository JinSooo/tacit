//! SenseVoice (offline recognizer) and the 3D-Speaker eres2net embedding extractor, through the
//! sherpa-onnx v2.0.1 C API (`sherpa-onnx/c-api/c-api.h`, sha256 5698f38b…, the header `vad.rs` follows).
//! Loaded in the transcription process only: the resident collector never maps these models.
//!
//! Parameters are the Mac worker's: SenseVoice int8, 4 threads, language auto, ITN on, greedy search;
//! the extractor takes 4 threads and must report 512 dimensions.

use super::quality::{Decoder, Quality, Settings, Vocabulary};
use super::logic::{unit, EMBEDDING_DIM, SAMPLE_RATE};
use super::worker::{Inference, InferenceError, Recognition};
use crate::audio::vad::{library_path, open_library};
use std::ffi::{c_char, c_void, CStr, CString};
use std::path::Path;

pub const SPEAKER_MODEL: &str = "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx";
pub const SENSE_VOICE_MODEL: &str = "sense-voice/model.int8.onnx";
pub const SENSE_VOICE_TOKENS: &str = "sense-voice/tokens.txt";
const THREADS: i32 = 4;

#[repr(C)]
struct FeatureConfig {
    sample_rate: i32,
    feature_dim: i32,
}

#[repr(C)]
struct TransducerConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    joiner: *const c_char,
}

#[repr(C)]
struct OneModel {
    model: *const c_char,
}

#[repr(C)]
struct WhisperConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    language: *const c_char,
    task: *const c_char,
    tail_paddings: i32,
    enable_token_timestamps: i32,
    enable_segment_timestamps: i32,
}

#[repr(C)]
struct FireRedAsrConfig {
    encoder: *const c_char,
    decoder: *const c_char,
}

#[repr(C)]
struct MoonshineConfig {
    preprocessor: *const c_char,
    encoder: *const c_char,
    uncached_decoder: *const c_char,
    cached_decoder: *const c_char,
    merged_decoder: *const c_char,
}

#[repr(C)]
struct LmConfig {
    model: *const c_char,
    scale: f32,
}

#[repr(C)]
struct SenseVoiceConfig {
    model: *const c_char,
    language: *const c_char,
    use_itn: i32,
}

#[repr(C)]
struct CanaryConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    src_lang: *const c_char,
    tgt_lang: *const c_char,
    use_pnc: i32,
}

#[repr(C)]
struct FunAsrNanoConfig {
    encoder_adaptor: *const c_char,
    llm: *const c_char,
    embedding: *const c_char,
    tokenizer: *const c_char,
    system_prompt: *const c_char,
    user_prompt: *const c_char,
    max_new_tokens: i32,
    temperature: f32,
    top_p: f32,
    seed: i32,
    language: *const c_char,
    itn: i32,
    hotwords: *const c_char,
}

#[repr(C)]
struct Qwen3AsrConfig {
    conv_frontend: *const c_char,
    encoder: *const c_char,
    decoder: *const c_char,
    tokenizer: *const c_char,
    max_total_len: i32,
    max_new_tokens: i32,
    temperature: f32,
    top_p: f32,
    seed: i32,
    hotwords: *const c_char,
}

#[repr(C)]
struct CohereConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    language: *const c_char,
    use_punct: i32,
    use_itn: i32,
}

/// `SherpaOnnxOfflineModelConfig`, field for field. Everything but the SenseVoice part stays zero.
#[repr(C)]
struct OfflineModelConfig {
    transducer: TransducerConfig,
    paraformer: OneModel,
    nemo_ctc: OneModel,
    whisper: WhisperConfig,
    tdnn: OneModel,
    tokens: *const c_char,
    num_threads: i32,
    debug: i32,
    provider: *const c_char,
    model_type: *const c_char,
    modeling_unit: *const c_char,
    bpe_vocab: *const c_char,
    telespeech_ctc: *const c_char,
    sense_voice: SenseVoiceConfig,
    moonshine: MoonshineConfig,
    fire_red_asr: FireRedAsrConfig,
    dolphin: OneModel,
    zipformer_ctc: OneModel,
    canary: CanaryConfig,
    wenet_ctc: OneModel,
    omnilingual: OneModel,
    medasr: OneModel,
    funasr_nano: FunAsrNanoConfig,
    fire_red_asr_ctc: OneModel,
    qwen3_asr: Qwen3AsrConfig,
    cohere_transcribe: CohereConfig,
}

#[repr(C)]
struct HomophoneReplacerConfig {
    dict_dir: *const c_char,
    lexicon: *const c_char,
    rule_fsts: *const c_char,
}

#[repr(C)]
struct CtcFstDecoderConfig {
    graph: *const c_char,
    max_active: i32,
}

#[repr(C)]
struct OfflineRecognizerConfig {
    feat_config: FeatureConfig,
    model_config: OfflineModelConfig,
    lm_config: LmConfig,
    decoding_method: *const c_char,
    max_active_paths: i32,
    hotwords_file: *const c_char,
    hotwords_score: f32,
    rule_fsts: *const c_char,
    rule_fars: *const c_char,
    blank_penalty: f32,
    hr: HomophoneReplacerConfig,
    ctc_fst_decoder_config: CtcFstDecoderConfig,
}

/// `SherpaOnnxOfflineRecognizerResult`.
#[repr(C)]
struct OfflineResult {
    text: *const c_char,
    timestamps: *mut f32,
    count: i32,
    tokens: *const c_char,
    tokens_arr: *const *const c_char,
    json: *const c_char,
    lang: *const c_char,
    emotion: *const c_char,
    event: *const c_char,
    durations: *mut f32,
    ys_log_probs: *mut f32,
    segment_timestamps: *const f32,
    segment_durations: *const f32,
    segment_texts: *const c_char,
    segment_texts_arr: *const *const c_char,
    segment_count: i32,
}

#[repr(C)]
struct ExtractorConfig {
    model: *const c_char,
    num_threads: i32,
    debug: i32,
    provider: *const c_char,
}

type CreateRecognizerFn = unsafe extern "C" fn(*const OfflineRecognizerConfig) -> *const c_void;
type DestroyFn = unsafe extern "C" fn(*const c_void);
type CreateOfflineStreamFn = unsafe extern "C" fn(*const c_void) -> *const c_void;
type AcceptOfflineFn = unsafe extern "C" fn(*const c_void, i32, *const f32, i32);
type DecodeFn = unsafe extern "C" fn(*const c_void, *const c_void);
type GetResultFn = unsafe extern "C" fn(*const c_void) -> *const OfflineResult;
type DestroyResultFn = unsafe extern "C" fn(*const OfflineResult);
type CreateExtractorFn = unsafe extern "C" fn(*const ExtractorConfig) -> *const c_void;
type DimFn = unsafe extern "C" fn(*const c_void) -> i32;
type CreateOnlineStreamFn = unsafe extern "C" fn(*const c_void) -> *const c_void;
type AcceptOnlineFn = unsafe extern "C" fn(*const c_void, i32, *const f32, i32);
type FinishedFn = unsafe extern "C" fn(*const c_void);
type ReadyFn = unsafe extern "C" fn(*const c_void, *const c_void) -> i32;
type ComputeFn = unsafe extern "C" fn(*const c_void, *const c_void) -> *const f32;
type DestroyEmbeddingFn = unsafe extern "C" fn(*const f32);

struct Api {
    create_recognizer: CreateRecognizerFn,
    destroy_recognizer: DestroyFn,
    create_offline_stream: CreateOfflineStreamFn,
    destroy_offline_stream: DestroyFn,
    accept_offline: AcceptOfflineFn,
    decode: DecodeFn,
    get_result: GetResultFn,
    destroy_result: DestroyResultFn,
    create_extractor: CreateExtractorFn,
    destroy_extractor: DestroyFn,
    extractor_dim: DimFn,
    create_online_stream: CreateOnlineStreamFn,
    destroy_online_stream: DestroyFn,
    accept_online: AcceptOnlineFn,
    input_finished: FinishedFn,
    ready: ReadyFn,
    compute: ComputeFn,
    destroy_embedding: DestroyEmbeddingFn,
    _library: libloading::Library,
}

impl Api {
    fn load(path: &Path) -> Result<Self, InferenceError> {
        let library = open_library(path).map_err(|_| InferenceError::Library)?;
        macro_rules! sym {
            ($name:literal, $ty:ty) => {
                *unsafe { library.get::<$ty>(concat!($name, "\0").as_bytes()) }.map_err(|_| InferenceError::Library)?
            };
        }
        Ok(Self {
            create_recognizer: sym!("SherpaOnnxCreateOfflineRecognizer", CreateRecognizerFn),
            destroy_recognizer: sym!("SherpaOnnxDestroyOfflineRecognizer", DestroyFn),
            create_offline_stream: sym!("SherpaOnnxCreateOfflineStream", CreateOfflineStreamFn),
            destroy_offline_stream: sym!("SherpaOnnxDestroyOfflineStream", DestroyFn),
            accept_offline: sym!("SherpaOnnxAcceptWaveformOffline", AcceptOfflineFn),
            decode: sym!("SherpaOnnxDecodeOfflineStream", DecodeFn),
            get_result: sym!("SherpaOnnxGetOfflineStreamResult", GetResultFn),
            destroy_result: sym!("SherpaOnnxDestroyOfflineRecognizerResult", DestroyResultFn),
            create_extractor: sym!("SherpaOnnxCreateSpeakerEmbeddingExtractor", CreateExtractorFn),
            destroy_extractor: sym!("SherpaOnnxDestroySpeakerEmbeddingExtractor", DestroyFn),
            extractor_dim: sym!("SherpaOnnxSpeakerEmbeddingExtractorDim", DimFn),
            create_online_stream: sym!("SherpaOnnxSpeakerEmbeddingExtractorCreateStream", CreateOnlineStreamFn),
            destroy_online_stream: sym!("SherpaOnnxDestroyOnlineStream", DestroyFn),
            accept_online: sym!("SherpaOnnxOnlineStreamAcceptWaveform", AcceptOnlineFn),
            input_finished: sym!("SherpaOnnxOnlineStreamInputFinished", FinishedFn),
            ready: sym!("SherpaOnnxSpeakerEmbeddingExtractorIsReady", ReadyFn),
            compute: sym!("SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding", ComputeFn),
            destroy_embedding: sym!("SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding", DestroyEmbeddingFn),
            _library: library,
        })
    }
}

/// Models are loaded on first use, so a run that only needs sync and bookkeeping never pays for them.
pub struct SherpaInference {
    local: LocalModels,
    music: super::music::MusicTagger,
    settings: Settings,
    cloud: super::cloud::Cloud,
    qwen: Decoder,
    vocabulary: Vocabulary,
    relistener: Option<Box<SherpaInference>>,
}

// A missing result or malformed token array is not a punctuation-only read.
pub(super) enum WordTiming {
    Punctuation,
    Word(String, f32),
}

/// Only the two local CPU models. This type cannot read preferences, run
/// cloud transcription or start the normal worker's auxiliary processes.
pub(crate) struct LocalModels {
    models: std::path::PathBuf,
    api: Option<Api>,
    recognizer: *const c_void,
    language: Option<String>,
    extractor: *const c_void,
}

impl SherpaInference {
    pub fn new(models: &Path) -> Self {
        Self {
            local: LocalModels::new(models),
            music: super::music::MusicTagger::new(models),
            settings: models.parent().map(Settings::load).unwrap_or_default(),
            cloud: super::cloud::Cloud::default(), qwen: Decoder::default(), vocabulary: Vocabulary::default(),
            relistener: None,
        }
    }
}

impl LocalModels {
    pub(crate) fn new(models: &Path) -> Self {
        Self {
            models: models.to_path_buf(),
            api: None, recognizer: std::ptr::null(), extractor: std::ptr::null(),
            language: None,
        }
    }

    fn api(&mut self) -> Result<&Api, InferenceError> {
        if self.api.is_none() {
            self.api = Some(Api::load(&library_path())?);
        }
        Ok(self.api.as_ref().unwrap())
    }

    fn model_file(&self, relative: &str) -> Result<CString, InferenceError> {
        let path = self.models.join(relative);
        if !path.is_file() {
            return Err(InferenceError::Models);
        }
        CString::new(path.to_string_lossy().as_bytes()).map_err(|_| InferenceError::Models)
    }

    fn speaker_model(&mut self) -> Result<*const c_void, InferenceError> {
        if !self.extractor.is_null() {
            return Ok(self.extractor);
        }
        let model = self.model_file(SPEAKER_MODEL)?;
        let provider = CString::new("cpu").unwrap();
        let config = ExtractorConfig { model: model.as_ptr(), num_threads: THREADS, debug: 0, provider: provider.as_ptr() };
        let api = self.api()?;
        let (create, destroy, dim) = (api.create_extractor, api.destroy_extractor, api.extractor_dim);
        let extractor = unsafe { create(&config) };
        if extractor.is_null() {
            return Err(InferenceError::Models);
        }
        if unsafe { dim(extractor) } != EMBEDDING_DIM as i32 {
            unsafe { destroy(extractor) };
            return Err(InferenceError::Models);
        }
        self.extractor = extractor;
        Ok(extractor)
    }

    fn transcription_model(&mut self) -> Result<*const c_void, InferenceError> {
        if !self.recognizer.is_null() {
            return Ok(self.recognizer);
        }
        let model = self.model_file(SENSE_VOICE_MODEL)?;
        let tokens = self.model_file(SENSE_VOICE_TOKENS)?;
        let language = CString::new(self.language.as_deref().unwrap_or("auto")).unwrap();
        let provider = CString::new("cpu").unwrap();
        let decoding = CString::new("greedy_search").unwrap();
        // All-zero is the C API's "unset" for every field (null paths, 0 numbers).
        let mut config: OfflineRecognizerConfig = unsafe { std::mem::zeroed() };
        config.feat_config = FeatureConfig { sample_rate: SAMPLE_RATE as i32, feature_dim: 80 };
        config.model_config.sense_voice = SenseVoiceConfig { model: model.as_ptr(), language: language.as_ptr(), use_itn: 1 };
        config.model_config.tokens = tokens.as_ptr();
        config.model_config.num_threads = THREADS;
        config.model_config.provider = provider.as_ptr();
        config.decoding_method = decoding.as_ptr();
        let api = self.api()?;
        let create = api.create_recognizer;
        let recognizer = unsafe { create(&config) };
        if recognizer.is_null() {
            return Err(InferenceError::Models);
        }
        self.recognizer = recognizer;
        Ok(recognizer)
    }

    pub(super) fn release_extractor(&mut self) {
        if let Some(api) = &self.api {
            if !self.extractor.is_null() {
                unsafe { (api.destroy_extractor)(self.extractor) };
                self.extractor = std::ptr::null();
            }
        }
    }
}

impl Drop for LocalModels {
    fn drop(&mut self) {
        if let Some(api) = &self.api {
            if !self.recognizer.is_null() {
                unsafe { (api.destroy_recognizer)(self.recognizer) };
            }
        }
        self.release_extractor();
    }
}

/// The detected language label (`<|zh|>`) reduced to the codes the cleaner knows.
fn language_code(raw: &str) -> Option<String> {
    let code = raw.trim_matches(|c| c == '<' || c == '>' || c == '|').trim().to_lowercase();
    ["zh", "yue", "en", "ja", "ko"].contains(&code.as_str()).then_some(code)
}

/// Mean of exp(log-prob) over the tokens, when every score is a valid log-probability.
fn confidence(scores: &[f32]) -> Option<f64> {
    (!scores.is_empty() && scores.iter().all(|s| s.is_finite() && *s <= 0.0))
        .then(|| scores.iter().map(|s| f64::from(*s).exp()).sum::<f64>() / scores.len() as f64)
}

impl Inference for SherpaInference {
    fn music_available(&mut self) -> bool {
        self.music.ready()
    }

    fn music_scores(&mut self, samples: &[f32]) -> Option<super::music::Scores> {
        self.music.predict(samples)
    }

    fn embedding(&mut self, samples: &[f32]) -> Result<Vec<f32>, InferenceError> {
        self.local.embedding(samples)
    }

    fn fast_local(&self) -> bool {
        self.local.models.parent().is_some_and(|dir| Settings::load(dir).fast_local())
    }

    async fn recognize_clip(&mut self, samples: &[f32], allow_cloud: bool) -> Result<Recognition, InferenceError> {
        if let Some(data_dir) = self.local.models.parent() {
            let settings = Settings::load(data_dir);
            if settings.local_quality() != self.settings.local_quality() { self.qwen = Decoder::default(); }
            self.settings = settings;
            if allow_cloud {
                if let Some(text) = self.cloud.recognize(data_dir, &self.settings, samples).await {
                    return Ok(Recognition { text, confidence: None, language: None });
                }
            }
        }
        self.transcribe(samples)
    }

    fn recognize_echo_reference(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError> {
        self.local.fast(samples)
    }

    fn relisten(&mut self, samples: &[f32], language: &str) -> Result<Recognition, InferenceError> {
        if self.relistener.as_ref().and_then(|engine| engine.local.language.as_deref()) != Some(language) {
            if !matches!(language, "zh" | "yue" | "en" | "ja" | "ko") { return Err(InferenceError::Models); }
            let mut engine = Self::new(&self.local.models);
            engine.local.language = Some(language.into());
            self.relistener = Some(Box::new(engine));
        }
        self.relistener.as_mut().ok_or(InferenceError::Models)?.local.fast(samples)
    }

    fn end_relisten(&mut self) { self.relistener = None; }

    fn wants_terms(&self) -> bool {
        self.settings.local_quality() != Quality::Fast
    }

    fn set_terms(&mut self, terms: &[String]) {
        self.vocabulary = Vocabulary::new(terms);
    }

    fn transcribe(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError> {
        let quality = self.settings.local_quality();
        if quality == Quality::Fast || self.qwen.get(|| super::quality::Qwen::open(&self.local.models, quality)).is_none() {
            return self.local.fast(samples);
        }
        let draft = if self.vocabulary.is_empty() { None } else { self.local.fast(samples).ok() };
        let hints = self.vocabulary.supported(draft.as_ref().map_or("", |draft| draft.text.as_str()));
        if let Decoder::Ready(decoder) = &mut self.qwen {
            if let Ok(result) = decoder.recognize(samples, &hints) { return Ok(result); }
        }
        draft.map_or_else(|| self.local.fast(samples), Ok)
    }
}

impl LocalModels {
    pub(crate) fn embedding(&mut self, samples: &[f32]) -> Result<Vec<f32>, InferenceError> {
        let extractor = self.speaker_model()?;
        let api = self.api()?;
        let (create, destroy, accept, finished, ready, compute, free) =
            (api.create_online_stream, api.destroy_online_stream, api.accept_online, api.input_finished, api.ready, api.compute, api.destroy_embedding);
        if samples.is_empty() || samples.len() > i32::MAX as usize {
            return Err(InferenceError::Embedding);
        }
        unsafe {
            let stream = create(extractor);
            if stream.is_null() {
                return Err(InferenceError::Embedding);
            }
            accept(stream, SAMPLE_RATE as i32, samples.as_ptr(), samples.len() as i32);
            finished(stream);
            let vector = if ready(extractor, stream) != 0 { compute(extractor, stream) } else { std::ptr::null() };
            let result = if vector.is_null() {
                Err(InferenceError::Embedding)
            } else {
                let raw = std::slice::from_raw_parts(vector, EMBEDDING_DIM).to_vec();
                free(vector);
                Ok(raw)
            };
            destroy(stream);
            let normalized = unit(&result?);
            if normalized.len() == EMBEDDING_DIM { Ok(normalized) } else { Err(InferenceError::Embedding) }
        }
    }

    pub(crate) fn fast(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError> {
        self.with_fast_result(samples, |value| unsafe {
            let text = if value.text.is_null() { String::new() } else { CStr::from_ptr(value.text).to_string_lossy().into_owned() };
            let scores = if value.count > 0 && !value.ys_log_probs.is_null() {
                confidence(std::slice::from_raw_parts(value.ys_log_probs, value.count as usize))
            } else {
                None
            };
            let language = if value.lang.is_null() { None } else { language_code(&CStr::from_ptr(value.lang).to_string_lossy()) };
            Recognition { text, confidence: scores, language }
        })
    }

    fn timing(value: &OfflineResult) -> Option<WordTiming> {
        if value.count <= 0 || value.tokens_arr.is_null() || value.timestamps.is_null() || value.text.is_null() {
            return None;
        }
        let mut last: Option<f32> = None;
        // Read the parallel token arrays while the native result is alive.
        for i in 0..value.count as usize {
            let (token, time) = unsafe { (*value.tokens_arr.add(i), *value.timestamps.add(i)) };
            if token.is_null() || !time.is_finite() || time < 0.0 {
                return None;
            }
            let word = unsafe { CStr::from_ptr(token) }.to_str().ok()?;
            if word.is_empty() { return None; }
            if word.chars().any(char::is_alphanumeric) {
                last = Some(last.unwrap_or_default().max(time));
            }
        }
        let text = unsafe { CStr::from_ptr(value.text) }.to_str().ok()?;
        match last {
            Some(time) => Some(WordTiming::Word(text.to_owned(), time)),
            None if matches!(text.trim(), "." | "。") => Some(WordTiming::Punctuation),
            None => None,
        }
    }

    pub(super) fn timed_text(&mut self, samples: &[f32]) -> Result<(String, Option<WordTiming>), InferenceError> {
        // The native decoder can invent a word on a stuck input. Ignore
        // only an exact DC or two-sample loop of at least 20 ms, with
        // no variation anywhere between the first and last sound.
        if let (Some(start), Some(last)) = (samples.iter().position(|&x| x != 0.0),
                                            samples.iter().rposition(|&x| x != 0.0)) {
            let signal = &samples[start..=last];
            if signal.len() >= 320 && signal.windows(3).all(|w| w[0] == w[2]) {
                return Ok((String::new(), None));
            }
        }
        self.with_fast_result(samples, |value| {
            let text = if value.text.is_null() { String::new() } else {
                unsafe { CStr::from_ptr(value.text) }.to_string_lossy().into_owned()
            };
            (text, Self::timing(value))
        })
    }

    pub(super) fn word_timing(&mut self, samples: &[f32]) -> Option<WordTiming> {
        self.with_fast_result(samples, Self::timing).ok().flatten()
    }

    fn with_fast_result<T>(&mut self, samples: &[f32], read: impl FnOnce(&OfflineResult) -> T) -> Result<T, InferenceError> {
        let recognizer = self.transcription_model()?;
        let api = self.api()?;
        let (create, destroy, accept, decode, get, free) =
            (api.create_offline_stream, api.destroy_offline_stream, api.accept_offline, api.decode, api.get_result, api.destroy_result);
        if samples.is_empty() || samples.len() > i32::MAX as usize {
            return Err(InferenceError::Transcription);
        }
        unsafe {
            let stream = create(recognizer);
            if stream.is_null() {
                return Err(InferenceError::Transcription);
            }
            accept(stream, SAMPLE_RATE as i32, samples.as_ptr(), samples.len() as i32);
            decode(recognizer, stream);
            let result = get(stream);
            let out = if result.is_null() {
                Err(InferenceError::Transcription)
            } else {
                let value = read(&*result);
                free(result);
                Ok(value)
            };
            destroy(stream);
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_labels_reduce_to_known_codes() {
        assert_eq!(language_code("<|zh|>").as_deref(), Some("zh"));
        assert_eq!(language_code("<|EN|>").as_deref(), Some("en"));
        assert_eq!(language_code("<|nospeech|>"), None);
        assert_eq!(language_code(""), None);
    }

    #[test]
    fn confidence_is_the_mean_probability_of_valid_scores() {
        assert!((confidence(&[0.0, 0.0]).unwrap() - 1.0).abs() < 1e-9);
        assert!((confidence(&[(0.5f32).ln()]).unwrap() - 0.5).abs() < 1e-6);
        assert_eq!(confidence(&[]), None);
        assert_eq!(confidence(&[-1.0, 0.5]), None);
        assert_eq!(confidence(&[f32::NAN]), None);
    }
}
