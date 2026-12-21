//! The thread that reads window text, so the capture thread (which has to answer window events
//! at once), the uploader and the recorder never wait for UI Automation or for the recognizer.
//!
//! Requests are kept one deep, newest wins: while a read is under way a newer request replaces
//! the one waiting, and a read for a window that is no longer in front (or after pause/idle/lock)
//! is thrown away before and after it runs.
//!
//! Blocking OS calls (UIA COM and `PrintWindow`) run on a replaceable executor thread under a
//! hard timeout so one unresponsive window can never stall subsequent windows; abandoned executor
//! threads are bounded by `MAX_ABANDONED`.

use super::logic::{ScreenRect, WindowText, MIN_UIA_CHARS};
use super::ocr::{capture_window, OcrOutcome, OcrReader, Shot};
use super::uia::{ComScope, Limits, Snapshot, UiaReader};
use super::ScreenTextStats;
use crate::capture::CaptureShared;
use crate::config::load_exclusions;
use crate::exclusions::{Exclusions, PageFilter};
use crate::policy;
use crate::segmenter::{METHOD_OCR, METHOD_UIA};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Threading::{
    GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW,
};

const BROWSER_PAGES_BUDGET: Duration = Duration::from_millis(150);
const UIA_HARD_TIMEOUT: Duration = Duration::from_millis(1000);
const OCR_INIT_TIMEOUT: Duration = Duration::from_millis(3000);
const PRINT_WINDOW_TIMEOUT: Duration = Duration::from_millis(1200);
const OCR_RECOGNIZE_TIMEOUT: Duration = Duration::from_millis(10_000);
const EXECUTOR_IDLE_POLL: Duration = Duration::from_secs(30);
const HUNG_WINDOW_COOLDOWN: Duration = Duration::from_secs(60);
const MAX_ABANDONED_EXECUTORS: usize = 4;

#[derive(Debug, Clone)]
pub struct ReadRequest {
    pub hwnd: isize,
    pub generation: u64,
    pub app: String,
    pub title: String,
    pub key: String,
    /// The screenshot fallback may run for this window now (it is on, and its own schedule is due).
    pub allow_ocr: bool,
}

#[derive(Debug, Clone)]
pub struct ReadResult {
    pub key: String,
    pub hwnd: isize,
    pub generation: u64,
    pub method: &'static str,
    pub text: WindowText,
    pub truncated: bool,
    /// How long the read took.
    pub ms: u64,
    /// What was excluded while the window was read.
    pub(crate) rules: Exclusions,
}

/// All preconditions that must hold before taking a screenshot for OCR.
#[derive(Debug, Clone, Copy)]
pub struct OcrGate<'a> {
    pub app: &'a str,
    pub request_allow_ocr: bool,
    pub ocr_enabled: bool,
    pub uia_available: bool,
    pub uia_complete: bool,
    pub web_tree_loaded: bool,
    pub has_password: bool,
    pub chars: usize,
    /// Websites are excluded.
    pub hides_sites: bool,
    pub web_page: bool,
}

/// Screenshot OCR is ONLY allowed when:
/// - OCR is enabled and scheduled for this request,
/// - the app is not a remote desktop / VM viewer,
/// - no websites are excluded or the window shows no web page (a screenshot can show a page that
///   was opened a moment ago, and the titles of other tabs),
/// - UIA initialised and walked the entire window cleanly (no failure, timeout, truncation, or
///   private/blocked window match),
/// - for web browsers, the page's UIA `DOCUMENT` tree has loaded (so an unloaded login page cannot
///   bypass password detection),
/// - UIA confirmed there is no password field, and
/// - UIA found fewer than `MIN_UIA_CHARS` characters.
pub fn may_run_ocr(gate: OcrGate<'_>) -> bool {
    gate.request_allow_ocr && gate.ocr_enabled && gate.chars < MIN_UIA_CHARS && safe_to_capture(gate)
}

fn safe_to_capture(gate: OcrGate<'_>) -> bool {
    let browser_ready = !policy::is_browser_app(gate.app) || gate.web_tree_loaded;
    !policy::is_remote_display_app(gate.app)
        && gate.uia_available
        && gate.uia_complete
        && browser_ready
        && !(gate.hides_sites && (gate.web_page || policy::is_browser_app(gate.app)))
        && !gate.has_password
}

type Sink = Arc<dyn Fn(ReadResult) + Send + Sync>;
/// The window that is in front now (0 when none). The collector passes the system's foreground
/// window; a test or tool that reads one known window passes that window.
pub type Foreground = Arc<dyn Fn() -> isize + Send + Sync>;
/// Returns `true` when the user is present (not idle) and the session is unlocked.
pub type ActiveCheck = Arc<dyn Fn() -> bool + Send + Sync>;

/// The system's foreground window.
pub fn system_foreground() -> Foreground {
    Arc::new(|| unsafe { GetForegroundWindow() }.0 as isize)
}

/// The system's live lock and idle check.
pub fn system_active() -> ActiveCheck {
    Arc::new(|| {
        !crate::capture::is_session_locked()
            && crate::capture::current_idle_ms() < crate::capture::IDLE_LIMIT_MS
    })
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
        Self::start_with_active(shared, sink, foreground, system_active())
    }

    pub fn start_with_active(
        shared: Arc<CaptureShared>,
        sink: Sink,
        foreground: Foreground,
        active: ActiveCheck,
    ) -> Self {
        let mailbox = Arc::new(Mailbox {
            slot: Mutex::new(None),
            wake: Condvar::new(),
            closed: AtomicBool::new(false),
        });
        let inbox = Arc::clone(&mailbox);
        let _ = std::thread::Builder::new()
            .name("tacit-screen-text".to_string())
            .spawn(move || run(shared, inbox, sink, foreground, active));
        Self { mailbox }
    }

    pub fn submit(&self, request: ReadRequest) {
        if let Ok(mut slot) = self.mailbox.slot.lock() {
            *slot = Some(request);
            self.mailbox.wake.notify_one();
        }
    }

    /// Ask the thread to end. It is not waited for: a window that has stopped answering can hold a
    /// read briefly, and quitting must not wait.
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CallError {
    Timeout,
    Busy,
    Disconnected,
}

struct AbandonedGuard {
    counter: Arc<AtomicUsize>,
    abandoned: Arc<AtomicBool>,
}

impl Drop for AbandonedGuard {
    fn drop(&mut self) {
        if self.abandoned.load(Ordering::SeqCst) {
            self.counter.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

type JobItem<J, R> = (J, SyncSender<R>);
type Spawner<J, R> =
    Arc<dyn Fn(mpsc::Receiver<JobItem<J, R>>, AbandonedGuard) + Send + Sync>;

/// Runs blocking OS operations on a dedicated worker thread with a hard per-call timeout.
/// When a call times out, the stuck thread is abandoned (up to `max_abandoned` in flight) and the
/// next call spawns a fresh worker thread so subsequent windows are not stalled.
struct ReplaceableExecutor<J, R> {
    tx: Option<SyncSender<JobItem<J, R>>>,
    current_abandoned: Option<Arc<AtomicBool>>,
    abandoned_count: Arc<AtomicUsize>,
    max_abandoned: usize,
    spawn: Spawner<J, R>,
}

impl<J: Send + 'static, R: Send + 'static> ReplaceableExecutor<J, R> {
    fn new(max_abandoned: usize, spawn: Spawner<J, R>) -> Self {
        Self {
            tx: None,
            current_abandoned: None,
            abandoned_count: Arc::new(AtomicUsize::new(0)),
            max_abandoned,
            spawn,
        }
    }

    fn ensure_started(&mut self) -> Result<(), CallError> {
        if self.tx.is_some() {
            return Ok(());
        }
        if self.abandoned_count.load(Ordering::SeqCst) >= self.max_abandoned {
            return Err(CallError::Busy);
        }
        let (tx, rx) = mpsc::sync_channel::<JobItem<J, R>>(1);
        let abandoned = Arc::new(AtomicBool::new(false));
        let guard = AbandonedGuard {
            counter: Arc::clone(&self.abandoned_count),
            abandoned: Arc::clone(&abandoned),
        };
        (self.spawn)(rx, guard);
        self.tx = Some(tx);
        self.current_abandoned = Some(abandoned);
        Ok(())
    }

    fn call(&mut self, job: J, timeout: Duration) -> Result<R, CallError> {
        self.ensure_started()?;
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let send_ok = self
            .tx
            .as_ref()
            .is_some_and(|tx| tx.send((job, reply_tx)).is_ok());
        if !send_ok {
            self.tx = None;
            self.current_abandoned = None;
            return Err(CallError::Disconnected);
        }
        match reply_rx.recv_timeout(timeout) {
            Ok(reply) => Ok(reply),
            Err(RecvTimeoutError::Timeout) => {
                // Mark the stuck thread abandoned BEFORE dropping the sender so its Drop guard
                // reliably decrements the counter once the blocked OS call eventually unblocks.
                if let Some(flag) = self.current_abandoned.take() {
                    self.abandoned_count.fetch_add(1, Ordering::SeqCst);
                    flag.store(true, Ordering::SeqCst);
                }
                self.tx = None;
                Err(CallError::Timeout)
            }
            Err(RecvTimeoutError::Disconnected) => {
                self.tx = None;
                self.current_abandoned = None;
                Err(CallError::Disconnected)
            }
        }
    }
}

enum ExecJob {
    Uia {
        hwnd: isize,
        app: String,
        filter: Option<PageFilter>,
    },
    EnsureOcr,
    Capture {
        hwnd: isize,
        max_side: i32,
        rules: Exclusions,
    },
    Recognize {
        shot: Shot,
        editable_rects: Vec<ScreenRect>,
    },
}

enum ExecReply {
    Uia(Option<Snapshot>),
    OcrMaxSide(Option<i32>),
    Capture(Option<Shot>),
    Recognize(Option<OcrOutcome>),
}

fn spawn_os_executor(
    data_dir: std::path::PathBuf,
    downloader: Option<Arc<super::models::OcrModelDownloader>>,
    rx: mpsc::Receiver<JobItem<ExecJob, ExecReply>>,
    guard: AbandonedGuard,
) {
    let _ = std::thread::Builder::new()
        .name("tacit-screen-exec".to_string())
        .spawn(move || {
            unsafe {
                let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
            }
            let _com = ComScope::multithreaded();
            let mut uia = UiaReader::new(Limits::default());
            let mut ocr: Option<OcrReader> = None;
            let mut ocr_looked: Option<Instant> = None;

            loop {
                let (job, reply) = match rx.recv_timeout(EXECUTOR_IDLE_POLL) {
                    Ok(item) => item,
                    Err(RecvTimeoutError::Timeout) => {
                        if let Some(reader) = ocr.as_ref() {
                            reader.release_if_idle();
                        }
                        continue;
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                };
                let out = match job {
                    ExecJob::Uia { hwnd, app, filter } => {
                        if let Some(reader) = ocr.as_ref() {
                            reader.release_if_idle();
                        }
                        // A reader that did not start is tried again, so this thread does not stay without one.
                        if uia.is_none() { uia = UiaReader::new(Limits::default()); }
                        let blocked = |title: &str| policy::should_skip(&app, title, &[]);
                        ExecReply::Uia(uia.as_ref().map(|reader| reader.read_pages(hwnd, &blocked, filter.as_ref())))
                    }
                    ExecJob::EnsureOcr => {
                        let stale = ocr.as_ref().is_some_and(OcrReader::is_stale);
                        let missing_and_due = ocr.is_none()
                            && ocr_looked.is_none_or(|t| t.elapsed().as_secs() > 300);
                        if stale || missing_and_due {
                            ocr_looked = Some(Instant::now());
                            if let Some(reader) = OcrReader::with_downloader(&data_dir, downloader.clone()) {
                                ocr = Some(reader);
                            }
                        }
                        ExecReply::OcrMaxSide(ocr.as_ref().map(OcrReader::max_side))
                    }
                    ExecJob::Capture { hwnd, max_side, rules } => {
                        ExecReply::Capture(if load_exclusions(&data_dir).as_ref() == Some(&rules) {
                            capture_window(hwnd, max_side)
                        } else {
                            None
                        })
                    }
                    ExecJob::Recognize {
                        shot,
                        editable_rects,
                    } => {
                        let started = Instant::now();
                        ExecReply::Recognize(
                            ocr.as_ref().and_then(|reader| {
                                reader.recognize_shot_cancelable(
                                    &shot,
                                    &editable_rects,
                                    started,
                                    Some(&guard.abandoned),
                                )
                            }),
                        )
                    }
                };
                let _ = reply.send(out);
            }
        });
}

pub(crate) fn window_title(hwnd: HWND) -> String {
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

/// The addresses of the pages in the browser window in front, or `None` when one is unknown.
pub(crate) fn foreground_browser_urls(hwnd: isize, title: &str) -> Option<Vec<String>> {
    thread_local! {
        static READER: std::cell::RefCell<ReplaceableExecutor<isize, Option<Vec<String>>>> =
            std::cell::RefCell::new(ReplaceableExecutor::new(2, Arc::new(|rx, _guard| {
                let _ = std::thread::Builder::new().name("tacit-browser-address".into()).spawn(move || {
                    let _com = ComScope::multithreaded();
                    let mut reader = None;
                    while let Ok((hwnd, reply)) = rx.recv_timeout(EXECUTOR_IDLE_POLL) {
                        // Started on first use and tried again after a failure.
                        if reader.is_none() { reader = UiaReader::new(Limits { budget: BROWSER_PAGES_BUDGET, ..Limits::default() }); }
                        let _ = reply.send(reader.as_ref().and_then(|reader| reader.page_addresses(hwnd)));
                    }
                });
            })));
    }
    let urls = READER.with(|reader| reader.borrow_mut().call(hwnd, Duration::from_millis(180))).ok()??;
    let window = HWND(hwnd as *mut _);
    (unsafe { GetForegroundWindow() } == window && window_title(window) == title).then_some(urls)
}

fn recording(shared: &CaptureShared, active: &ActiveCheck) -> bool {
    !shared.paused.load(Ordering::SeqCst)
        && shared.screen_enabled.load(Ordering::SeqCst)
        && !shared.session_inactive.load(Ordering::SeqCst)
        && active()
}

fn trace(message: &str) {
    if std::env::var_os("TACIT_SCREEN_TEXT_TRACE").is_some() {
        eprintln!("[screen-text] {message}");
    }
}

fn run(
    shared: Arc<CaptureShared>,
    mailbox: Arc<Mailbox>,
    sink: Sink,
    foreground: Foreground,
    active: ActiveCheck,
) {
    // Reading is never urgent: whatever the user is doing goes first.
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
    let stats: &ScreenTextStats = &shared.text_stats;
    let exec_data_dir = shared.data_dir.clone();
    let downloader = shared.ocr_models.clone();
    let mut executor = ReplaceableExecutor::new(
        MAX_ABANDONED_EXECUTORS,
        Arc::new(move |rx, guard| {
            spawn_os_executor(exec_data_dir.clone(), downloader.clone(), rx, guard);
        }),
    );
    let mut hung_until: HashMap<isize, Instant> = HashMap::new();

    let mut visual = crate::visual::capture::Schedule::default();
    while let Some(request) = mailbox.take() {
        let Some(rules) = load_exclusions(&shared.data_dir).filter(|rules| !rules.blocks_app(&request.app)) else {
            continue;
        };
        let allowed = || load_exclusions(&shared.data_dir).as_ref() == Some(&rules);
        if !recording(&shared, &active) || !still_current(&request, &foreground) {
            continue;
        }
        let now = Instant::now();
        if hung_until.get(&request.hwnd).is_some_and(|&until| until > now) {
            continue;
        }
        if hung_until.len() > 128 {
            hung_until.retain(|_, &mut until| until > now);
        }

        let snapshot = match executor.call(
            ExecJob::Uia {
                hwnd: request.hwnd,
                app: request.app.clone(),
                filter: PageFilter::new(&rules, &request.app),
            },
            UIA_HARD_TIMEOUT,
        ) {
            Ok(ExecReply::Uia(Some(snapshot))) => snapshot,
            Ok(ExecReply::Uia(None)) => {
                // UIA could not initialise: never fall back to OCR.
                trace(&format!("uia unavailable, skipping ocr ({})", request.app));
                continue;
            }
            Err(CallError::Timeout) => {
                stats.record_uia(UIA_HARD_TIMEOUT.as_millis() as u64, true);
                hung_until.insert(request.hwnd, Instant::now() + HUNG_WINDOW_COOLDOWN);
                trace(&format!(
                    "uia timed out after {} ms, abandoning worker ({})",
                    UIA_HARD_TIMEOUT.as_millis(),
                    request.app
                ));
                continue;
            }
            Ok(_) | Err(_) => {
                trace(&format!("uia executor unavailable ({})", request.app));
                continue;
            }
        };

        stats.record_uia(snapshot.ms, snapshot.truncated);
        trace(&format!(
            "uia {} ms, {} elements, {} chars{}{}{} ({})",
            snapshot.ms,
            snapshot.elements,
            snapshot.chars,
            if snapshot.truncated { ", cut off" } else { "" },
            if snapshot.failed { ", failed" } else { "" },
            if snapshot.blocked { ", blocked" } else { "" },
            request.app
        ));

        // A private window or an excluded page: end this round completely (no text, no OCR).
        if snapshot.blocked {
            continue;
        }

        // Re-check recording state (pause/idle/lock) and foreground before applying UIA text.
        if !allowed() || !recording(&shared, &active) || !still_current(&request, &foreground) {
            continue;
        }

        let uia_complete = snapshot.is_complete();
        let web_tree_loaded = snapshot.web_tree_loaded;
        let has_password = snapshot.has_password;
        let chars = snapshot.chars;
        let web_page = snapshot.web_page;
        let gate = OcrGate {
            app: &request.app,
            request_allow_ocr: request.allow_ocr,
            ocr_enabled: shared.ocr_enabled.load(Ordering::SeqCst),
            uia_available: true,
            uia_complete,
            web_tree_loaded,
            has_password,
            chars,
            hides_sites: rules.hides_sites(),
            web_page,
        };
        let wanted = may_run_ocr(gate);
        // A visual read requires every safety check of OCR, even with rich UIA text.
        // Visual-only recognition is used for filtering and never enters the text segment.
        let visual_job = if safe_to_capture(gate)
            && !request.title.is_empty()
            && snapshot.text.editable.values().all(|v| v.iter().all(|s| s.trim().is_empty()))
        {
            visual.consider(&shared, &request, &rules)
                .filter(|_| crate::visual::capture::safe_screen(&request, &snapshot.text.lines))
        } else { None };
        let editable_rects = snapshot.editable_rects;

        sink(ReadResult {
            key: request.key.clone(),
            hwnd: request.hwnd,
            generation: request.generation,
            method: METHOD_UIA,
            text: snapshot.text,
            truncated: snapshot.truncated,
            ms: snapshot.ms,
            rules: rules.clone(),
        });

        if !wanted && visual_job.is_none() {
            continue;
        }
        if wanted {
            if let Some(downloader) = shared.ocr_models.as_ref() {
                downloader.ensure_background();
            }
        }

        let max_side = match executor.call(ExecJob::EnsureOcr, OCR_INIT_TIMEOUT) {
            Ok(ExecReply::OcrMaxSide(Some(max_side))) => max_side,
            _ => continue,
        };

        let still_wanted = || (wanted && shared.ocr_enabled.load(Ordering::SeqCst))
            || visual_job.as_ref().is_some_and(|job| job.current(&shared));
        // Re-check pause, lock, idle, OCR toggle, and foreground AFTER recognizer init and
        // immediately BEFORE taking a screenshot.
        if !allowed() || !recording(&shared, &active)
            || !still_wanted()
            || !still_current(&request, &foreground)
        {
            continue;
        }

        let shot = match executor.call(
            ExecJob::Capture {
                hwnd: request.hwnd,
                max_side,
                rules: rules.clone(),
            },
            PRINT_WINDOW_TIMEOUT,
        ) {
            Ok(ExecReply::Capture(Some(shot))) => shot,
            Err(CallError::Timeout) => {
                stats.ocr_failed.fetch_add(1, Ordering::Relaxed);
                hung_until.insert(request.hwnd, Instant::now() + HUNG_WINDOW_COOLDOWN);
                trace(&format!(
                    "printwindow timed out after {} ms, abandoning worker ({})",
                    PRINT_WINDOW_TIMEOUT.as_millis(),
                    request.app
                ));
                continue;
            }
            _ => {
                stats.ocr_failed.fetch_add(1, Ordering::Relaxed);
                trace(&format!("ocr capture failed ({})", request.app));
                continue;
            }
        };

        if !allowed() || !recording(&shared, &active)
            || !still_wanted()
            || !still_current(&request, &foreground)
        {
            continue;
        }

        let candidate = visual_job.filter(|job| job.current(&shared))
            .map(|job| (job, shot.clone(), editable_rects.clone()));
        match executor.call(
            ExecJob::Recognize {
                shot,
                editable_rects,
            },
            OCR_RECOGNIZE_TIMEOUT,
        ) {
            Ok(ExecReply::Recognize(Some(outcome))) => {
                stats.record_ocr(outcome.ms);
                trace(&format!(
                    "ocr {} ms, {}x{} via {:?}, {} lines, reread={} (infer={}, cache={}, onnx_ms={}, session={}) ({})",
                    outcome.ms,
                    outcome.width,
                    outcome.height,
                    outcome.backend,
                    outcome.lines.len(),
                    outcome.reread.inferred + outcome.reread.cache_hits,
                    outcome.reread.inferred,
                    outcome.reread.cache_hits,
                    outcome.reread.infer_ms,
                    if outcome.reread.session_loaded { "loaded" } else { "idle" },
                    request.app
                ));
                if !allowed() || !recording(&shared, &active)
                    || (candidate.is_none() && !shared.ocr_enabled.load(Ordering::SeqCst))
                    || !still_current(&request, &foreground)
                {
                    continue;
                }
                if let Some((job, image, fields)) = candidate {
                    let lines: Vec<_> = outcome.lines.iter()
                        .flat_map(|l| [l.text.clone(), l.pass1_text.clone()]).collect();
                    if crate::visual::capture::safe_screen(&request, &lines) {
                        visual.submit(job, shared.clone(), active.clone(), image, fields);
                    }
                }
                if !wanted || !shared.ocr_enabled.load(Ordering::SeqCst) { continue; }
                sink(ReadResult {
                    key: request.key.clone(),
                    hwnd: request.hwnd,
                    generation: request.generation,
                    method: METHOD_OCR,
                    text: WindowText {
                        lines: outcome.lines.into_iter().map(|line| line.text).collect(),
                        editable: Default::default(),
                    },
                    truncated: false,
                    ms: outcome.ms,
                    rules: rules.clone(),
                });
            }
            _ => {
                stats.ocr_failed.fetch_add(1, Ordering::Relaxed);
                trace(&format!("ocr failed ({})", request.app));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn ocr_gate_requires_complete_password_free_uia_and_blocks_remote_desktop() {
        let base = OcrGate {
            app: "notepad.exe",
            request_allow_ocr: true,
            ocr_enabled: true,
            uia_available: true,
            uia_complete: true,
            web_tree_loaded: false,
            has_password: false,
            chars: 10,
            hides_sites: false,
            web_page: false,
        };
        assert!(may_run_ocr(base));
        // Browser window whose web accessibility tree has not loaded yet -> NO OCR.
        assert!(!may_run_ocr(OcrGate {
            app: "msedge.exe",
            web_tree_loaded: false,
            ..base
        }));
        assert!(may_run_ocr(OcrGate {
            app: "msedge.exe",
            web_tree_loaded: true,
            ..base
        }));
        // UIA unavailable, incomplete/truncated/failed/blocked, or password visible -> NO OCR.
        assert!(!may_run_ocr(OcrGate {
            uia_available: false,
            ..base
        }));
        assert!(!may_run_ocr(OcrGate {
            uia_complete: false,
            ..base
        }));
        assert!(!may_run_ocr(OcrGate {
            has_password: true,
            ..base
        }));
        // Websites are excluded -> NO OCR of anything that shows a page.
        assert!(may_run_ocr(OcrGate { hides_sites: true, ..base }));
        assert!(!may_run_ocr(OcrGate { hides_sites: true, web_page: true, ..base }));
        assert!(!may_run_ocr(OcrGate { app: "msedge.exe", hides_sites: true, web_tree_loaded: true, ..base }));
        // Enough UIA text -> NO OCR.
        assert!(!may_run_ocr(OcrGate {
            chars: MIN_UIA_CHARS,
            ..base
        }));
        // Remote desktop / VM viewers -> NO OCR.
        for remote in [
            "mstsc.exe",
            "msrdc.exe",
            "vmware.exe",
            "VirtualBoxVM.exe",
            "vmconnect.exe",
            "parsecd.exe",
            "AnyDesk.exe",
            "TeamViewer.exe",
            "SunloginClient.exe",
            "ToDesk.exe",
        ] {
            assert!(
                !may_run_ocr(OcrGate {
                    app: remote,
                    ..base
                }),
                "{remote}"
            );
        }
    }

    #[test]
    fn hung_window_times_out_and_next_window_proceeds_on_replacement_thread() {
        let spawns = Arc::new(AtomicUsize::new(0));
        let spawns_clone = Arc::clone(&spawns);
        let mut exec: ReplaceableExecutor<u64, u64> = ReplaceableExecutor::new(
            2,
            Arc::new(move |rx, guard| {
                spawns_clone.fetch_add(1, Ordering::SeqCst);
                std::thread::spawn(move || {
                    let _guard = guard;
                    while let Ok((sleep_ms, reply)) = rx.recv() {
                        if sleep_ms > 0 {
                            std::thread::sleep(Duration::from_millis(sleep_ms));
                        }
                        let _ = reply.send(sleep_ms);
                    }
                });
            }),
        );

        // First call hangs longer than the 50 ms timeout and is abandoned.
        let started = Instant::now();
        let first = exec.call(400, Duration::from_millis(50));
        assert_eq!(first, Err(CallError::Timeout));
        assert!(started.elapsed() < Duration::from_millis(250));
        assert_eq!(spawns.load(Ordering::SeqCst), 1);

        // Next window immediately spawns a fresh executor and completes quickly.
        let next_start = Instant::now();
        let second = exec.call(0, Duration::from_millis(200));
        assert_eq!(second, Ok(0));
        assert!(next_start.elapsed() < Duration::from_millis(150));
        assert_eq!(spawns.load(Ordering::SeqCst), 2);

        // Wait for the abandoned thread to wake up and verify counter drops back to 0.
        std::thread::sleep(Duration::from_millis(450));
        assert_eq!(exec.abandoned_count.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn abandoned_executor_cap_prevents_unbounded_thread_spawns() {
        let mut exec: ReplaceableExecutor<u64, u64> = ReplaceableExecutor::new(
            1,
            Arc::new(|rx, guard| {
                std::thread::spawn(move || {
                    let _guard = guard;
                    while let Ok((sleep_ms, reply)) = rx.recv() {
                        std::thread::sleep(Duration::from_millis(sleep_ms));
                        let _ = reply.send(sleep_ms);
                    }
                });
            }),
        );
        assert_eq!(exec.call(300, Duration::from_millis(30)), Err(CallError::Timeout));
        // Cap is 1 abandoned thread: while it is still stuck, further calls return Busy instead of
        // spawning unbounded threads.
        assert_eq!(exec.call(0, Duration::from_millis(30)), Err(CallError::Busy));
        std::thread::sleep(Duration::from_millis(350));
        // Once the stuck thread finishes and exits, capacity is recovered.
        assert_eq!(exec.call(0, Duration::from_millis(200)), Ok(0));
    }

    #[test]
    fn win32_worker_skips_inactive_paused_and_private_windows_without_ocr() {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use tempfile::tempdir;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
            PostMessageW, PostQuitMessage, RegisterClassExW, ShowWindow, TranslateMessage,
            UnregisterClassW, MSG, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WM_CLOSE, WM_DESTROY,
            WNDCLASSEXW, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
        };

        fn wide(s: &str) -> Vec<u16> {
            OsStr::new(s).encode_wide().chain([0]).collect()
        }

        unsafe extern "system" fn wnd_proc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            match msg {
                WM_CLOSE => {
                    let _ = DestroyWindow(hwnd);
                    LRESULT(0)
                }
                WM_DESTROY => {
                    PostQuitMessage(0);
                    LRESULT(0)
                }
                _ => DefWindowProcW(hwnd, msg, wparam, lparam),
            }
        }

        let class_name = format!("TacitWorkerTest_{}", std::process::id());
        let title = "Synthetic Private - [InPrivate] - Microsoft\u{200B} Edge".to_string();
        let title_for_thread = title.clone();
        let (htx, hrx) = mpsc::channel::<isize>();
        let win_join = std::thread::spawn(move || unsafe {
            let hinst = GetModuleHandleW(None).unwrap();
            let cls_w = wide(&class_name);
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(wnd_proc),
                hInstance: hinst.into(),
                lpszClassName: PCWSTR(cls_w.as_ptr()),
                ..Default::default()
            };
            let _ = RegisterClassExW(&wc);
            let title_w = wide(&title_for_thread);
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(cls_w.as_ptr()),
                PCWSTR(title_w.as_ptr()),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                80,
                80,
                400,
                240,
                None,
                None,
                hinst,
                None,
            )
            .unwrap();
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = htx.send(hwnd.0 as isize);
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = UnregisterClassW(PCWSTR(cls_w.as_ptr()), hinst);
        });
        let hwnd = hrx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(80));

        let dir = tempdir().unwrap();
        let (rec_tx, _rec_rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = Arc::new(CaptureShared::new(dir.path().to_path_buf(), rec_tx, true, true));
        let active_flag = Arc::new(AtomicBool::new(false));
        let active_clone = Arc::clone(&active_flag);
        let (res_tx, res_rx) = mpsc::channel::<ReadResult>();
        let worker = TextWorker::start_with_active(
            Arc::clone(&shared),
            Arc::new(move |r| {
                let _ = res_tx.send(r);
            }),
            Arc::new(move || hwnd),
            Arc::new(move || active_clone.load(Ordering::SeqCst)),
        );

        let make_req = |app: &str| ReadRequest {
            hwnd,
            generation: 7,
            app: app.to_string(),
            title: title.clone(),
            key: format!("{app}\x1F{title}\x1F\x1F{hwnd}"),
            allow_ocr: true,
        };

        // 1. User idle / locked (active_flag=false): request dropped before UIA or OCR.
        worker.submit(make_req("msedge.exe"));
        assert!(res_rx.recv_timeout(Duration::from_millis(250)).is_err());
        assert_eq!(shared.text_stats.uia_reads.load(Ordering::Relaxed), 0);
        assert_eq!(shared.text_stats.ocr_runs.load(Ordering::Relaxed), 0);

        // 2. Session inactive flag set: still dropped.
        active_flag.store(true, Ordering::SeqCst);
        shared.session_inactive.store(true, Ordering::SeqCst);
        worker.submit(make_req("msedge.exe"));
        assert!(res_rx.recv_timeout(Duration::from_millis(250)).is_err());
        assert_eq!(shared.text_stats.uia_reads.load(Ordering::Relaxed), 0);

        // 3. Active & unlocked, but UIA recognizes InPrivate title -> UIA runs and sees blocked=true,
        // emits NO result and runs NO OCR!
        shared.session_inactive.store(false, Ordering::SeqCst);
        worker.submit(make_req("msedge.exe"));
        assert!(res_rx.recv_timeout(Duration::from_millis(500)).is_err());
        assert!(
            shared.text_stats.uia_reads.load(Ordering::Relaxed) >= 1,
            "UIA should have inspected the window title"
        );
        assert_eq!(
            shared.text_stats.ocr_runs.load(Ordering::Relaxed),
            0,
            "InPrivate window detected by UIA must never trigger OCR"
        );

        worker.close();
        unsafe {
            let _ = PostMessageW(HWND(hwnd as *mut _), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        let _ = win_join.join();
    }
}
