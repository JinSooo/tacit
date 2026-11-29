//! Text of the foreground window for `windows.screen` records: UI Automation first, a screenshot
//! read by the system recognizer when that finds too little. See `docs/design.md` 4.1 for the rules
//! (they are the Mac collector's) and `capture.rs` for how reads are scheduled and applied.

pub mod logic;
pub mod models;
pub mod rec_logic;

#[cfg(windows)]
pub mod ocr;
#[cfg(windows)]
pub mod rec_onnx;
#[cfg(windows)]
pub mod uia;
#[cfg(windows)]
pub mod worker;

use logic::OcrLanguage;
use std::sync::atomic::{AtomicU64, Ordering};

/// Counters for the status page and measurements. Only the capture and worker threads write them.
#[derive(Default)]
pub struct ScreenTextStats {
    pub uia_reads: AtomicU64,
    pub uia_ms_total: AtomicU64,
    pub uia_ms_max: AtomicU64,
    pub uia_truncated: AtomicU64,
    pub ocr_runs: AtomicU64,
    pub ocr_ms_total: AtomicU64,
    pub ocr_ms_max: AtomicU64,
    pub ocr_failed: AtomicU64,
}

impl ScreenTextStats {
    pub fn record_uia(&self, ms: u64, truncated: bool) {
        self.uia_reads.fetch_add(1, Ordering::Relaxed);
        self.uia_ms_total.fetch_add(ms, Ordering::Relaxed);
        self.uia_ms_max.fetch_max(ms, Ordering::Relaxed);
        if truncated {
            self.uia_truncated.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn record_ocr(&self, ms: u64) {
        self.ocr_runs.fetch_add(1, Ordering::Relaxed);
        self.ocr_ms_total.fetch_add(ms, Ordering::Relaxed);
        self.ocr_ms_max.fetch_max(ms, Ordering::Relaxed);
    }
}

/// The recognizer language for the settings page: which language packs the system has. Asked at
/// most every 30 seconds (a pack installed while the app runs shows up without a restart).
pub fn ocr_language() -> OcrLanguage {
    #[cfg(windows)]
    {
        use std::sync::Mutex;
        use std::time::{Duration, Instant};
        static CACHE: Mutex<Option<(Instant, OcrLanguage)>> = Mutex::new(None);
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, language)) = *cache {
            if at.elapsed() < Duration::from_secs(30) {
                return language;
            }
        }
        // The system call wants its own thread with COM set up; this one may be an async worker.
        let language = std::thread::Builder::new()
            .name("tacit-ocr-language".into())
            .spawn(|| {
                let _com = uia::ComScope::multithreaded();
                ocr::installed_language()
            })
            .ok()
            .and_then(|h| h.join().ok())
            .unwrap_or(OcrLanguage::None);
        *cache = Some((Instant::now(), language));
        language
    }
    #[cfg(not(windows))]
    {
        OcrLanguage::Chinese
    }
}

/// Opens Windows "Time & language > Language & region", where a language pack with text recognition
/// (for Chinese) is added.
#[tauri::command]
pub(crate) fn screen_text_open_language_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

        let uri: Vec<u16> = std::ffi::OsStr::new("ms-settings:regionlanguage")
            .encode_wide()
            .chain([0])
            .collect();
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                null(),
                uri.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        (result as isize > 32)
            .then_some(())
            .ok_or_else(|| "cannot_open_settings".into())
    }
    #[cfg(not(windows))]
    {
        Err("cannot_open_settings".into())
    }
}
