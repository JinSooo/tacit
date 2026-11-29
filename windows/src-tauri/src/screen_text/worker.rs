//! The thread that reads window text, so the capture thread (which has to answer window events
//! at once), the uploader and the recorder never wait for UI Automation or for the recognizer.
//!
//! Requests are kept one deep, newest wins: while a read is under way a newer request replaces
//! the one waiting, and a read for a window that is no longer in front is thrown away before and
//! after it runs. Results go to the capture thread through `sink`, which applies them to the
//! segment they belong to.

use super::logic::{WindowText, MIN_UIA_CHARS};
use super::ocr::OcrReader;
use super::uia::{ComScope, Limits, UiaReader};
use super::ScreenTextStats;
use crate::capture::CaptureShared;
use crate::policy;
use crate::segmenter::{METHOD_OCR, METHOD_UIA};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Threading::{
    GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW,
};

#[derive(Debug, Clone)]
pub struct ReadRequest {
    pub hwnd: isize,
    pub app: String,
    pub title: String,
    pub key: String,
    /// The screenshot fallback may run for this window now (it is on, and its own schedule is due).
    pub allow_ocr: bool,
}

#[derive(Debug, Clone)]
pub struct ReadResult {
    pub key: String,
    pub method: &'static str,
    pub text: WindowText,
    /// How long the read took.
    pub ms: u64,
}

type Sink = Arc<dyn Fn(ReadResult) + Send + Sync>;
/// The window that is in front now (0 when none). The collector passes the system's foreground
/// window; a test or tool that reads one known window passes that window.
pub type Foreground = Arc<dyn Fn() -> isize + Send + Sync>;

/// The system's foreground window.
pub fn system_foreground() -> Foreground {
    Arc::new(|| unsafe { GetForegroundWindow() }.0 as isize)
}

struct Mailbox {
    slot: Mutex<Option<ReadRequest>>,
    wake: Condvar,
    closed: AtomicBool,
}

pub struct TextWorker {
    mailbox: Arc<Mailbox>,
}

impl TextWorker {
    pub fn start(shared: Arc<CaptureShared>, sink: Sink, foreground: Foreground) -> Self {
        let mailbox = Arc::new(Mailbox {
            slot: Mutex::new(None),
            wake: Condvar::new(),
            closed: AtomicBool::new(false),
        });
        let inbox = Arc::clone(&mailbox);
        let _ = std::thread::Builder::new()
            .name("tacit-screen-text".to_string())
            .spawn(move || run(shared, inbox, sink, foreground));
        Self { mailbox }
    }

    pub fn submit(&self, request: ReadRequest) {
        if let Ok(mut slot) = self.mailbox.slot.lock() {
            *slot = Some(request);
            self.mailbox.wake.notify_one();
        }
    }

    /// Ask the thread to end. It is not waited for: a window that has stopped answering can hold a read
    /// for a second or so, and quitting must not.
    pub fn close(&self) {
        self.mailbox.closed.store(true, Ordering::SeqCst);
        self.mailbox.wake.notify_all();
    }
}

impl Drop for TextWorker {
    fn drop(&mut self) {
        self.close();
    }
}

impl Mailbox {
    fn take(&self) -> Option<ReadRequest> {
        let mut slot = self.slot.lock().ok()?;
        loop {
            if self.closed.load(Ordering::SeqCst) {
                return None;
            }
            if let Some(request) = slot.take() {
                return Some(request);
            }
            slot = self.wake.wait(slot).ok()?;
        }
    }
}

fn window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let written = GetWindowTextW(hwnd, &mut buf);
        if written <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..written as usize])
    }
}

/// Still the window the request was made for: in front and with the same title.
fn still_current(request: &ReadRequest, foreground: &Foreground) -> bool {
    foreground() == request.hwnd && window_title(HWND(request.hwnd as *mut _)) == request.title
}

fn recording(shared: &CaptureShared) -> bool {
    !shared.paused.load(Ordering::SeqCst) && shared.screen_enabled.load(Ordering::SeqCst)
}

fn trace(message: &str) {
    if std::env::var_os("TACIT_SCREEN_TEXT_TRACE").is_some() {
        eprintln!("[screen-text] {message}");
    }
}

fn run(shared: Arc<CaptureShared>, mailbox: Arc<Mailbox>, sink: Sink, foreground: Foreground) {
    // Reading is never urgent: whatever the user is doing goes first.
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
    let _com = ComScope::multithreaded();
    let uia = UiaReader::new(Limits::default());
    let mut ocr: Option<OcrReader> = None;
    let mut ocr_looked: Option<std::time::Instant> = None;
    let stats: &ScreenTextStats = &shared.text_stats;

    while let Some(request) = mailbox.take() {
        if !recording(&shared) || !still_current(&request, &foreground) {
            continue;
        }
        let blocked = |title: &str| policy::should_skip(&request.app, title, &[]);
        let mut chars = 0;
        let mut has_password = false;
        let mut editable_rects = Vec::new();
        if let Some(reader) = &uia {
            let snapshot = reader.read(request.hwnd, &blocked);
            stats.record_uia(snapshot.ms, snapshot.truncated);
            trace(&format!(
                "uia {} ms, {} elements, {} chars{} ({})",
                snapshot.ms,
                snapshot.elements,
                snapshot.chars,
                if snapshot.truncated { ", cut off" } else { "" },
                request.app
            ));
            chars = snapshot.chars;
            has_password = snapshot.has_password;
            editable_rects = snapshot.editable_rects;
            // The window may have changed while the tree was being read; text from a different
            // page must not land in this one's record.
            if !recording(&shared) || !still_current(&request, &foreground) {
                continue;
            }
            sink(ReadResult {
                key: request.key.clone(),
                method: METHOD_UIA,
                text: snapshot.text,
                ms: snapshot.ms,
            });
        }

        let wanted = request.allow_ocr
            && shared.ocr_enabled.load(Ordering::SeqCst)
            && chars < MIN_UIA_CHARS
            // A visible password field: no picture of this window.
            && !has_password;
        if !wanted {
            continue;
        }
        // Look for a recognizer now and then (every 5 minutes while none reads Chinese).
        let stale = ocr.as_ref().is_some_and(OcrReader::is_stale);
        let missing_and_due =
            ocr.is_none() && ocr_looked.is_none_or(|t| t.elapsed().as_secs() > 300);
        if stale || missing_and_due {
            ocr_looked = Some(std::time::Instant::now());
            if let Some(reader) = OcrReader::new() {
                ocr = Some(reader);
            }
        }
        let Some(reader) = &ocr else { continue };
        match reader.read(request.hwnd, &editable_rects) {
            Some(outcome) => {
                stats.record_ocr(outcome.ms);
                trace(&format!(
                    "ocr {} ms, {}x{} via {:?}, {} lines ({})",
                    outcome.ms,
                    outcome.width,
                    outcome.height,
                    outcome.backend,
                    outcome.lines.len(),
                    request.app
                ));
                if !recording(&shared)
                    || !shared.ocr_enabled.load(Ordering::SeqCst)
                    || !still_current(&request, &foreground)
                {
                    continue;
                }
                sink(ReadResult {
                    key: request.key.clone(),
                    method: METHOD_OCR,
                    text: WindowText {
                        lines: outcome.lines,
                        editable: Default::default(),
                    },
                    ms: outcome.ms,
                });
            }
            None => {
                stats.ocr_failed.fetch_add(1, Ordering::Relaxed);
                trace(&format!("ocr failed ({})", request.app));
            }
        }
    }
}
