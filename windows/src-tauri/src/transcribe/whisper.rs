//! Local recognition for manually selected recovery clips.

use super::logic::MAX_BODY_SCALARS;
use super::worker::{InferenceError, Recognition};
use std::ffi::{c_char, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr::{self, NonNull};

const DLL_NAME: &str = "tacit_whisper.dll";
const MODEL_FILE: &str = "models/whisper/ggml-large-v3-turbo-q5_0.bin";

type Open = unsafe extern "C" fn(*const c_char) -> *mut c_void;
type Transcribe = unsafe extern "C" fn(
    *mut c_void,
    *const f32,
    i32,
    *mut *const c_char,
    *mut *const c_char,
) -> i32;
type Close = unsafe extern "C" fn(*mut c_void);

fn library_name() -> &'static str {
    #[cfg(all(windows, target_arch = "x86_64"))]
    if std::is_x86_feature_detected!("avx2") && std::is_x86_feature_detected!("bmi2")
        && std::is_x86_feature_detected!("fma") && std::is_x86_feature_detected!("f16c")
        && std::is_x86_feature_detected!("sse4.2")
    {
        return "tacit_whisper_avx2.dll";
    }
    DLL_NAME
}

pub(crate) fn library_path() -> Option<PathBuf> {
    let name = library_name();
    let executable = std::env::current_exe().ok()?;
    let bundled = executable.parent()?.join(name);
    #[cfg(all(debug_assertions, windows))]
    if !bundled.is_file() {
        return Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("../vendor/whisper").join(name));
    }
    Some(bundled)
}

pub(crate) fn model_path(data_dir: &Path) -> PathBuf {
    data_dir.join(MODEL_FILE)
}

struct Api {
    _library: libloading::Library,
    open: Open,
    transcribe: Transcribe,
    close: Close,
}

impl Api {
    fn load(path: &Path) -> Result<Self, InferenceError> {
        if !path.is_absolute() {
            return Err(InferenceError::Library);
        }
        let library = crate::audio::vad::open_library(path).map_err(|_| InferenceError::Library)?;
        // The bundled DLL exports these three C functions with the signatures above.
        let (open, transcribe, close) = unsafe {
            (
                *library
                    .get(b"tacit_whisper_open\0")
                    .map_err(|_| InferenceError::Library)?,
                *library
                    .get(b"tacit_whisper_transcribe\0")
                    .map_err(|_| InferenceError::Library)?,
                *library
                    .get(b"tacit_whisper_close\0")
                    .map_err(|_| InferenceError::Library)?,
            )
        };
        Ok(Self {
            _library: library,
            open,
            transcribe,
            close,
        })
    }
}

struct Context {
    api: Api,
    handle: NonNull<c_void>,
}

impl Context {
    fn open(path: &Path) -> Result<Self, InferenceError> {
        if !path.is_file() {
            return Err(InferenceError::Models);
        }
        let path = CString::new(path.to_str().ok_or(InferenceError::Models)?)
            .map_err(|_| InferenceError::Models)?;
        let api = Api::load(&library_path().ok_or(InferenceError::Library)?)?;
        // `open` consumes the path during the call and returns an owned context.
        let handle =
            NonNull::new(unsafe { (api.open)(path.as_ptr()) }).ok_or(InferenceError::Models)?;
        Ok(Self { api, handle })
    }
}

impl Drop for Context {
    fn drop(&mut self) {
        // The context is closed once, while the DLL and its function pointers are still valid.
        unsafe { (self.api.close)(self.handle.as_ptr()) };
    }
}

pub(crate) struct Whisper {
    model: PathBuf,
    context: Option<Context>,
}

impl Whisper {
    pub(crate) fn new(data_dir: &Path) -> Self {
        Self {
            model: model_path(data_dir),
            context: None,
        }
    }

    pub(crate) fn transcribe(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError> {
        if samples.is_empty() {
            return Ok(Recognition {
                text: String::new(),
                confidence: None,
                language: None,
            });
        }
        let count = i32::try_from(samples.len()).map_err(|_| InferenceError::Transcription)?;
        if samples.iter().any(|sample| !sample.is_finite()) {
            return Err(InferenceError::Transcription);
        }
        if self.context.is_none() {
            self.context = Some(Context::open(&self.model)?);
        }
        let context = self.context.as_mut().unwrap();
        let (mut text, mut language) = (ptr::null(), ptr::null());
        // PCM is borrowed for this call. Copy the result before this context is called or closed again.
        let status = unsafe {
            (context.api.transcribe)(
                context.handle.as_ptr(),
                samples.as_ptr(),
                count,
                &mut text,
                &mut language,
            )
        };
        if status != 0 || text.is_null() {
            return Err(InferenceError::Transcription);
        }
        let text = unsafe { copy_string(text, MAX_BODY_SCALARS * 4)? };
        let language = if language.is_null() {
            None
        } else {
            let language = unsafe { copy_string(language, 32)? };
            (!language.is_empty()).then_some(language)
        };
        Ok(Recognition {
            text,
            confidence: None,
            language,
        })
    }
}

/// `value` must point to a live NUL-terminated output from the DLL.
unsafe fn copy_string(value: *const c_char, max_bytes: usize) -> Result<String, InferenceError> {
    let value = unsafe { CStr::from_ptr(value) };
    if value.to_bytes().len() > max_bytes {
        return Err(InferenceError::Transcription);
    }
    Ok(value
        .to_str()
        .map_err(|_| InferenceError::Transcription)?
        .trim()
        .to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(windows, debug_assertions))]
    #[test]
    #[ignore = "requires scripts/build-whisper.ts in this checkout"]
    fn bundled_runtime_opens_a_model_in_a_unicode_directory() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let tiny = root.join("node_modules/.cache/tacit-whisper/win32/_deps/whisper_cpp-src/models/for-tests-ggml-tiny.bin");
        let temp = tempfile::tempdir().unwrap();
        let model = temp.path().join("模型-🎤.bin");
        std::fs::copy(tiny, &model).unwrap();
        assert!(Context::open(&model).is_ok());
    }

    #[test]
    fn handles_empty_and_invalid_audio_without_opening_a_model() {
        let data = tempfile::tempdir().unwrap();
        let mut whisper = Whisper::new(data.path());
        assert_eq!(whisper.transcribe(&[]).unwrap().text, "");
        assert_eq!(
            whisper.transcribe(&[f32::NAN]),
            Err(InferenceError::Transcription)
        );
        assert_eq!(whisper.transcribe(&[0.5]), Err(InferenceError::Models));
        assert!(whisper.context.is_none());
    }

    #[test]
    fn owns_valid_strings_and_rejects_invalid_or_oversize_output() {
        let text = CString::new(" 虚构原文 ").unwrap();
        let output = unsafe { copy_string(text.as_ptr(), 32) }.unwrap();
        assert_eq!(
            unsafe { copy_string(text.as_ptr(), 1) },
            Err(InferenceError::Transcription)
        );
        drop(text);
        assert_eq!(output, "虚构原文");
        let invalid = c"\xff";
        assert_eq!(
            unsafe { copy_string(invalid.as_ptr(), 32) },
            Err(InferenceError::Transcription)
        );
    }
}
