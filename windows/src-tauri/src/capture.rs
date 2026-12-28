#[cfg(any(windows, test))]
use crate::config::read_device_id;
#[cfg(any(windows, test))]
use crate::policy;
use crate::record::Record;
#[cfg(any(windows, test))]
use crate::redaction::redact_record;
#[cfg(any(windows, test))]
use crate::screen_text::logic::keeps_text;
use crate::screen_text::models::OcrModelDownloader;
use crate::screen_text::ScreenTextStats;
#[cfg(any(windows, test))]
use crate::segmenter::{Observation, Segmenter};
#[cfg(any(windows, test))]
use crate::segmenter::SegmenterConfig;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(windows)]
use std::sync::atomic::AtomicU32;
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

pub struct CaptureShared {
    pub paused: Arc<AtomicBool>,
    pub screen_enabled: AtomicBool,
    /// "Screen text" is on: windows UI Automation cannot read may be read from a screenshot.
    pub ocr_enabled: AtomicBool,
    /// Session is locked or suspended; mirrored from `SessionState` so the text worker can check
    /// it before taking a screenshot or returning a result.
    pub session_inactive: AtomicBool,
    /// Counts every pause, lock, sleep and WeChat switch-off. A WeChat read that began before one is dropped, even
    /// when recording is on again by the time it ends.
    pub(crate) breaks: AtomicU64,
    pub data_dir: PathBuf,
    pub on_records: UnboundedSender<Vec<Record>>,
    pub text_stats: ScreenTextStats,
    recent_apps: std::sync::Mutex<std::collections::VecDeque<String>>,
    pub ocr_models: Option<Arc<OcrModelDownloader>>,
    #[cfg(windows)]
    pub(crate) wechat_thread: std::sync::OnceLock<std::thread::Thread>,
}

impl CaptureShared {
    pub fn new(
        data_dir: PathBuf,
        on_records: UnboundedSender<Vec<Record>>,
        screen_enabled: bool,
        ocr_enabled: bool,
    ) -> Self {
        Self {
            paused: Arc::new(AtomicBool::new(false)),
            screen_enabled: AtomicBool::new(screen_enabled),
            ocr_enabled: AtomicBool::new(ocr_enabled),
            session_inactive: AtomicBool::new(false),
            breaks: AtomicU64::new(0),
            data_dir,
            on_records,
            text_stats: ScreenTextStats::default(),
            recent_apps: Default::default(),
            ocr_models: None,
            #[cfg(windows)]
            wechat_thread: std::sync::OnceLock::new(),
        }
    }

    pub(crate) fn recent_apps(&self) -> Vec<String> {
        self.recent_apps.lock().map(|apps| apps.iter().cloned().collect()).unwrap_or_default()
    }

    #[cfg(any(windows, test))]
    fn remember_app(&self, app: &str) {
        if let Ok(mut apps) = self.recent_apps.lock() {
            if apps.front().is_some_and(|previous| previous == app) {
                return;
            }
            apps.retain(|previous| previous != app);
            apps.push_front(app.to_owned());
            apps.truncate(24);
        }
    }

    pub fn with_ocr_models(mut self, downloader: Arc<OcrModelDownloader>) -> Self {
        self.ocr_models = Some(downloader);
        self
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionState {
    pub locked: bool,
    pub suspended: bool,
}

impl SessionState {
    pub fn is_inactive(&self) -> bool {
        self.locked || self.suspended
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionEvent {
    Locked,
    Unlocked,
    Suspended,
    Resumed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowSample {
    pub app: String,
    pub app_name: String,
    pub title: String,
    pub cmdline: Option<String>,
    /// The window handle and its process, for reading the window's text (0 when unknown).
    pub hwnd: isize,
    pub pid: u32,
}

/// A window that was just recorded and whose text may be read: not blocked, not a remote desktop
/// / VM viewer, and not an app with its own source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadTarget {
    pub hwnd: isize,
    pub generation: u64,
    pub pid: u32,
    pub app: String,
    pub title: String,
    /// The segment key, so a late result only joins the window it was read from.
    pub key: String,
}

#[cfg(windows)]
pub(crate) const IDLE_LIMIT_MS: i64 = 120_000;

#[cfg(windows)]
pub(crate) fn current_idle_ms() -> i64 {
    win_impl::current_idle_ms()
}

#[cfg(windows)]
pub(crate) fn is_session_locked() -> bool {
    win_impl::is_current_session_locked()
}

#[cfg(windows)]
pub(crate) fn process_exe(pid: u32) -> Option<String> {
    win_impl::query_process_exe(pid)
}

pub struct CaptureHandle {
    stop: Arc<AtomicBool>,
    #[cfg(windows)]
    thread_id: Arc<AtomicU32>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl CaptureHandle {
    pub fn start(shared: Arc<CaptureShared>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        #[cfg(windows)]
        let thread_id = Arc::new(AtomicU32::new(0));

        let stop_clone = Arc::clone(&stop);
        #[cfg(windows)]
        let tid_clone = Arc::clone(&thread_id);

        let join = std::thread::Builder::new()
            .name("tacit-screen-capture".to_string())
            .spawn(move || {
                #[cfg(windows)]
                win_impl::run_loop(shared, stop_clone, tid_clone);
                #[cfg(not(windows))]
                {
                    let _ = (shared, stop_clone);
                }
            })
            .ok();

        Self {
            stop,
            #[cfg(windows)]
            thread_id,
            join,
        }
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        {
            let tid = self.thread_id.load(Ordering::SeqCst);
            if tid != 0 {
                win_impl::post_quit(tid);
            }
        }
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for CaptureHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(any(windows, test))]
fn emit_records(emitted: Vec<Record>, has_device: bool, shared: &CaptureShared) {
    if !emitted.is_empty() && has_device {
        let redacted: Vec<Record> = emitted.iter().map(redact_record).collect();
        for app in redacted.iter().filter_map(|record| record.context.as_ref()?.app.as_deref()) {
            shared.remember_app(app);
        }
        let _ = shared.on_records.send(redacted);
    }
}

#[cfg(any(windows, test))]
fn ensure_device(segmenter: &mut Segmenter, has_device: &mut bool, shared: &CaptureShared) {
    if !*has_device {
        if let Some(dev) = read_device_id(&shared.data_dir) {
            segmenter.set_device(dev);
            *has_device = true;
        }
    }
}

/// Handle Windows lock/unlock and sleep/resume notifications, immediately flushing
/// any open foreground segment on lock or suspend.
#[cfg(any(windows, test))]
pub(crate) fn apply_session_event(
    session: &mut SessionState,
    segmenter: &mut Segmenter,
    has_device: &mut bool,
    shared: &CaptureShared,
    event: SessionEvent,
) {
    ensure_device(segmenter, has_device, shared);
    match event {
        SessionEvent::Locked => {
            session.locked = true;
            shared.breaks.fetch_add(1, Ordering::SeqCst);
            shared
                .session_inactive
                .store(session.is_inactive(), Ordering::SeqCst);
            let emitted = segmenter.flush();
            emit_records(emitted, *has_device, shared);
        }
        SessionEvent::Unlocked => {
            session.locked = false;
            shared
                .session_inactive
                .store(session.is_inactive(), Ordering::SeqCst);
        }
        SessionEvent::Suspended => {
            session.suspended = true;
            shared.breaks.fetch_add(1, Ordering::SeqCst);
            shared
                .session_inactive
                .store(session.is_inactive(), Ordering::SeqCst);
            let emitted = segmenter.flush();
            emit_records(emitted, *has_device, shared);
        }
        SessionEvent::Resumed => {
            session.suspended = false;
            shared
                .session_inactive
                .store(session.is_inactive(), Ordering::SeqCst);
        }
    }
}

/// Sample foreground activity only when recording is active (not paused, screen enabled,
/// session unlocked/awake, and user not idle). Never invokes `read_window` when paused,
/// disabled, locked, suspended, or idle. Returns the window to read text from when there is one.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn sample_tick<FI, FW>(
    segmenter: &mut Segmenter,
    has_device: &mut bool,
    shared: &CaptureShared,
    session: &SessionState,
    now_ms: i64,
    idle_limit_ms: i64,
    read_idle: FI,
    read_window: FW,
) -> Option<ReadTarget>
where
    FI: FnOnce() -> i64,
    FW: FnOnce() -> Option<WindowSample>,
{
    sample_with_urls(segmenter, has_device, shared, session, now_ms, idle_limit_ms, read_idle, read_window, |_, _| None)
}

/// The addresses of the pages in the browser in front. Looking them up keeps the browser and the capture thread busy,
/// so while the title stays the same they are only looked up again now and then.
#[cfg(any(windows, test))]
#[derive(Default)]
struct PageAddresses {
    window: (isize, String),
    urls: Option<Vec<String>>,
    failures: i64,
    looked_ms: i64,
}

#[cfg(any(windows, test))]
impl PageAddresses {
    const KEEP_MS: i64 = 10_000;

    fn get(
        &mut self,
        window: &WindowSample,
        fresh: bool,
        now_ms: i64,
        look: impl FnOnce() -> Option<Vec<String>>,
    ) -> Option<Vec<String>> {
        let window = (window.hwnd, window.title.clone());
        if window != self.window {
            *self = Self { window, ..Self::default() };
        } else if !fresh {
            // A page that is still opening has no address yet. Some browsers never tell it.
            let keep = if self.urls.is_some() { Self::KEEP_MS } else { (1_500 * self.failures).min(30_000) };
            if (0..keep).contains(&(now_ms - self.looked_ms)) {
                return self.urls.clone();
            }
        }
        self.urls = look();
        self.failures = if self.urls.is_some() { 0 } else { self.failures + 1 };
        self.looked_ms = now_ms;
        self.urls.clone()
    }
}

/// `browser_urls` is told whether the addresses must be looked up now: an excluded website is never recorded on the
/// word of an earlier look.
#[cfg(any(windows, test))]
#[allow(clippy::too_many_arguments)]
fn sample_with_urls(
    segmenter: &mut Segmenter,
    has_device: &mut bool,
    shared: &CaptureShared,
    session: &SessionState,
    now_ms: i64,
    idle_limit_ms: i64,
    read_idle: impl FnOnce() -> i64,
    read_window: impl FnOnce() -> Option<WindowSample>,
    browser_urls: impl FnOnce(&WindowSample, bool) -> Option<Vec<String>>,
) -> Option<ReadTarget> {
    ensure_device(segmenter, has_device, shared);

    let paused = shared.paused.load(Ordering::SeqCst);
    let enabled = shared.screen_enabled.load(Ordering::SeqCst);

    if paused || !enabled || session.is_inactive() || read_idle() >= idle_limit_ms {
        let emitted = segmenter.flush();
        emit_records(emitted, *has_device, shared);
        return None;
    }

    // Do not read settings on inactive ticks. Active samples still check the rules
    // before reading the window and again before accepting the result.
    let Some(rules) = crate::config::load_exclusions(&shared.data_dir) else {
        let emitted = segmenter.flush();
        emit_records(emitted, *has_device, shared);
        return None;
    };

    let mut target = None;
    let emitted = if let Some(window) = read_window() {
        // Leaving Tacit should resume the same activity without treating its window as a switch.
        if window.pid == std::process::id() {
            return None;
        }
        let skipped = rules.blocks_app(&window.app) || policy::should_skip_with_cmdline(
            &window.app,
            &window.title,
            window.cmdline.as_deref(),
            &[],
        );
        let browser = !skipped && policy::is_browser_app(&window.app);
        let urls = browser.then(|| browser_urls(&window, rules.hides_sites())).flatten();
        if skipped || (browser && rules.hides_sites() && urls.as_ref().is_none_or(|urls| {
            urls.is_empty() || urls.iter().any(|url| rules.blocks_site(Some(url)))
        })) || crate::config::load_exclusions(&shared.data_dir).as_ref() != Some(&rules) {
            segmenter.flush()
        } else {
            let observation = Observation::new(
                now_ms,
                window.app.clone(),
                window.app_name,
                window.title.clone(),
            )
            .with_hwnd(window.hwnd)
            .with_url(urls.and_then(|urls| urls.into_iter().next()));
            let emitted = segmenter.observe(observation);
            if keeps_text(&window.app) && !policy::is_remote_display_app(&window.app) {
                if let Some(generation) = segmenter.current_generation() {
                    target = Some(ReadTarget {
                        hwnd: window.hwnd,
                        generation,
                        pid: window.pid,
                        app: window.app,
                        title: window.title,
                        key: segmenter.current_key().unwrap_or_default().to_owned(),
                    });
                }
            }
            emitted
        }
    } else {
        segmenter.flush()
    };

    emit_records(emitted, *has_device, shared);
    target
}

#[cfg(test)]
pub(crate) fn process_sample(
    segmenter: &mut Segmenter,
    has_device: &mut bool,
    shared: &CaptureShared,
    now_ms: i64,
    idle_ms: i64,
    idle_limit_ms: i64,
    window: Option<(String, String, String)>,
) {
    let session = SessionState::default();
    sample_tick(
        segmenter,
        has_device,
        shared,
        &session,
        now_ms,
        idle_limit_ms,
        || idle_ms,
        || {
            window.map(|(app, app_name, title)| WindowSample {
                app,
                app_name,
                title,
                cmdline: None,
                hwnd: 0,
                pid: 0,
            })
        },
    );
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::ffi::OsString;
    use std::mem::size_of;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::Path;
    use std::sync::Mutex;
    use crate::screen_text::logic::ReadPlanner;
    use crate::screen_text::worker::{system_foreground, ReadRequest, ReadResult, TextWorker};
    use crate::segmenter::METHOD_OCR;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, BOOL, HANDLE, HWND, LPARAM, LRESULT, WPARAM,
    };
    use windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Power::{
        RegisterSuspendResumeNotification, UnregisterSuspendResumeNotification,
        HPOWERNOTIFY,
    };
    use windows::Win32::System::RemoteDesktop::{
        WTSFreeMemory, WTSQuerySessionInformationW, WTSRegisterSessionNotification,
        WTSUnRegisterSessionNotification, WTSSessionInfoEx, NOTIFY_FOR_THIS_SESSION,
        WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
        WTS_SESSIONSTATE_UNLOCK,
    };
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_ACCESS_FLAGS,
        DESKTOP_CONTROL_FLAGS, UOI_NAME,
    };
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::System::Threading::{
        GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumChildWindows,
        GetForegroundWindow, GetMessageW, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, KillTimer, PostThreadMessageW, RegisterClassExW, SetTimer,
        TranslateMessage, UnregisterClassW, CHILDID_SELF, EVENT_OBJECT_NAMECHANGE,
        EVENT_SYSTEM_FOREGROUND, MSG, OBJID_WINDOW, PBT_APMRESUMEAUTOMATIC,
        PBT_APMRESUMESUSPEND, PBT_APMSUSPEND, REGISTER_NOTIFICATION_FLAGS, WINDOW_EX_STYLE,
        WINEVENT_OUTOFCONTEXT, WM_POWERBROADCAST, WM_QUIT, WM_TIMER, WM_WTSSESSION_CHANGE,
        WNDCLASSEXW, WM_APP, WS_OVERLAPPED, WTS_CONSOLE_CONNECT, WTS_CONSOLE_DISCONNECT,
        WTS_REMOTE_CONNECT, WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
    };

    const POLL_INTERVAL_MS: u32 = 2000;
    const TIMER_ID: usize = 1;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const DEVICE_NOTIFY_WINDOW_HANDLE_FLAG: u32 = 0;

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            process_handle: HANDLE,
            process_information_class: u32,
            process_information: *mut std::ffi::c_void,
            process_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    /// Posted to the capture thread by the text worker when results are waiting.
    const WM_TEXT_READY: u32 = WM_APP + 1;

    /// Reading window text: the worker thread, how often each window is read again, and the results
    /// waiting for the capture thread to apply them to the segment they belong to.
    struct TextReader {
        worker: TextWorker,
        planner: ReadPlanner,
        inbox: Arc<Mutex<Vec<ReadResult>>>,
    }

    struct LoopState {
        shared: Arc<CaptureShared>,
        stop: Arc<AtomicBool>,
        session: SessionState,
        segmenter: Segmenter,
        has_device: bool,
        friendly_cache: HashMap<String, String>,
        pages: PageAddresses,
        text: TextReader,
    }

    impl LoopState {
        /// Ask the worker to read the text of the window that was just recorded, when its schedule says so.
        fn request_text(&mut self, target: ReadTarget, now_ms: i64) {
            if target.pid == std::process::id() || policy::is_remote_display_app(&target.app) {
                return;
            }
            let ocr_enabled = self.shared.ocr_enabled.load(Ordering::SeqCst);
            let Some(allow_ocr) = self.text.planner.plan(&target.key, now_ms, ocr_enabled) else {
                return;
            };
            self.text.worker.submit(ReadRequest {
                hwnd: target.hwnd,
                generation: target.generation,
                app: target.app,
                title: target.title,
                key: target.key,
                allow_ocr,
            });
        }

        /// Apply what the worker read to the open segment. Nothing is applied while recording is
        /// paused, off, locked, asleep or idle, however late the result arrives.
        fn apply_text_results(&mut self) {
            self.apply_text_results_with(current_idle_ms(), is_current_session_locked());
        }

        fn apply_text_results_with(&mut self, idle_ms: i64, locked_now: bool) {
            let results = std::mem::take(&mut *self.text.inbox.lock().unwrap_or_else(|e| e.into_inner()));
            let now_ms = chrono::Utc::now().timestamp_millis();
            for result in results {
                let recording = !self.shared.paused.load(Ordering::SeqCst)
                    && self.shared.screen_enabled.load(Ordering::SeqCst)
                    && !self.session.is_inactive()
                    && !self.shared.session_inactive.load(Ordering::SeqCst)
                    && !locked_now
                    && idle_ms < IDLE_LIMIT_MS;
                // Nothing that was read before a rule changed is kept.
                if !recording || crate::config::load_exclusions(&self.shared.data_dir).as_ref() != Some(&result.rules) {
                    continue;
                }
                self.text
                    .planner
                    .finished(&result.key, result.method == METHOD_OCR, &result.text, result.ms);
                let emitted = self.segmenter.apply_text(
                    &result.key,
                    result.hwnd,
                    result.generation,
                    &result.text.lines,
                    result.text.editable,
                    result.method,
                    now_ms,
                );
                emit_records(emitted, self.has_device, &self.shared);
            }
        }
    }

    thread_local! {
        static LOOP_STATE: RefCell<Option<LoopState>> = const { RefCell::new(None) };
    }

    pub fn post_quit(tid: u32) {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }

    /// Detect whether the current Windows session is currently locked (including when
    /// Tacit.exe launches while the workstation is already on the lock screen).
    pub(super) fn is_current_session_locked() -> bool {
        let mut buf: PWSTR = PWSTR::null();
        let mut bytes: u32 = 0;
        let ok = unsafe {
            WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                WTS_CURRENT_SESSION,
                WTSSessionInfoEx,
                &mut buf,
                &mut bytes,
            )
        };
        if ok.is_ok() && !buf.is_null() {
            let result = if (bytes as usize) >= size_of::<WTSINFOEXW>() {
                let info = unsafe { &*(buf.0 as *const WTSINFOEXW) };
                if info.Level == 1 {
                    let flags = unsafe { info.Data.WTSInfoExLevel1.SessionFlags };
                    if flags == WTS_SESSIONSTATE_LOCK as i32 {
                        Some(true)
                    } else if flags == WTS_SESSIONSTATE_UNLOCK as i32 {
                        Some(false)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };
            unsafe {
                WTSFreeMemory(buf.0 as *mut _);
            }
            if let Some(locked) = result {
                return locked;
            }
        }

        // Fallback: inspect active input desktop name (Winlogon / Screen-saver means locked).
        if let Ok(hdesk) = unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_ACCESS_FLAGS(0x0001)) } {
            let mut name_buf = [0u16; 128];
            let mut needed = 0u32;
            let got = unsafe {
                GetUserObjectInformationW(
                    HANDLE(hdesk.0),
                    UOI_NAME,
                    Some(name_buf.as_mut_ptr() as *mut _),
                    (name_buf.len() * 2) as u32,
                    Some(&mut needed),
                )
            };
            unsafe {
                let _ = CloseDesktop(hdesk);
            }
            if got.is_ok() {
                let end = name_buf
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(name_buf.len());
                let name = String::from_utf16_lossy(&name_buf[..end]).to_ascii_lowercase();
                return name == "winlogon" || name == "screen-saver";
            }
        }
        false
    }

    pub(super) struct NotificationWindow {
        pub hwnd: HWND,
        class_name: Vec<u16>,
        wts_registered: bool,
        power_notify: Option<HPOWERNOTIFY>,
    }

    impl NotificationWindow {
        pub fn create(suffix: &str) -> Option<Self> {
            let class_str = format!("TacitCaptureNotify_{suffix}");
            let class_name = to_wide_null(&class_str);
            let hinstance = unsafe { GetModuleHandleW(None).ok() }?;
            let wc = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(notify_wnd_proc),
                hInstance: hinstance.into(),
                lpszClassName: PCWSTR(class_name.as_ptr()),
                ..Default::default()
            };
            let atom = unsafe { RegisterClassExW(&wc) };
            if atom == 0 {
                return None;
            }
            // Top-level hidden window (not HWND_MESSAGE) so it receives both
            // WTSRegisterSessionNotification and WM_POWERBROADCAST messages.
            let title = to_wide_null("TacitCaptureNotify");
            let hwnd = unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    PCWSTR(class_name.as_ptr()),
                    PCWSTR(title.as_ptr()),
                    WS_OVERLAPPED,
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    hinstance,
                    None,
                )
            };
            let Ok(hwnd) = hwnd else {
                unsafe {
                    let _ = UnregisterClassW(PCWSTR(class_name.as_ptr()), hinstance);
                }
                return None;
            };
            let wts_registered =
                unsafe { WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) }.is_ok();
            let power_notify = unsafe {
                RegisterSuspendResumeNotification(
                    HANDLE(hwnd.0),
                    REGISTER_NOTIFICATION_FLAGS(DEVICE_NOTIFY_WINDOW_HANDLE_FLAG),
                )
            }
            .ok();

            Some(Self {
                hwnd,
                class_name,
                wts_registered,
                power_notify,
            })
        }
    }

    impl Drop for NotificationWindow {
        fn drop(&mut self) {
            if let Some(handle) = self.power_notify.take() {
                unsafe {
                    let _ = UnregisterSuspendResumeNotification(handle);
                }
            }
            if self.wts_registered {
                unsafe {
                    let _ = WTSUnRegisterSessionNotification(self.hwnd);
                }
            }
            unsafe {
                let _ = DestroyWindow(self.hwnd);
                if let Ok(hinstance) = GetModuleHandleW(None) {
                    let _ = UnregisterClassW(PCWSTR(self.class_name.as_ptr()), hinstance);
                }
            }
        }
    }

    unsafe extern "system" fn notify_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_WTSSESSION_CHANGE => {
                let code = wparam.0 as u32;
                match code {
                    WTS_SESSION_LOCK | WTS_CONSOLE_DISCONNECT | WTS_REMOTE_DISCONNECT => {
                        handle_session_event_in_loop(SessionEvent::Locked);
                    }
                    WTS_SESSION_UNLOCK => {
                        handle_session_event_in_loop(SessionEvent::Unlocked);
                    }
                    WTS_CONSOLE_CONNECT | WTS_REMOTE_CONNECT => {
                        if is_current_session_locked() {
                            handle_session_event_in_loop(SessionEvent::Locked);
                        } else {
                            handle_session_event_in_loop(SessionEvent::Unlocked);
                        }
                    }
                    _ => {}
                }
                LRESULT(0)
            }
            WM_POWERBROADCAST => {
                let code = wparam.0 as u32;
                match code {
                    PBT_APMSUSPEND => {
                        handle_session_event_in_loop(SessionEvent::Suspended);
                    }
                    PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND => {
                        handle_session_event_in_loop(SessionEvent::Resumed);
                        if is_current_session_locked() {
                            handle_session_event_in_loop(SessionEvent::Locked);
                        }
                    }
                    _ => {}
                }
                LRESULT(1)
            }
            WM_TIMER => {
                sample_now();
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn handle_session_event_in_loop(event: SessionEvent) {
        LOOP_STATE.with(|cell| {
            let mut borrow = cell.borrow_mut();
            let Some(state) = borrow.as_mut() else {
                return;
            };
            apply_session_event(
                &mut state.session,
                &mut state.segmenter,
                &mut state.has_device,
                &state.shared,
                event,
            );
        });
    }

    pub fn run_loop(
        shared: Arc<CaptureShared>,
        stop: Arc<AtomicBool>,
        thread_id: Arc<AtomicU32>,
    ) {
        let tid = unsafe { GetCurrentThreadId() };
        thread_id.store(tid, Ordering::SeqCst);

        let initial_device = read_device_id(&shared.data_dir);
        let has_device = initial_device.is_some();
        let segmenter = Segmenter::new(
            initial_device.unwrap_or_default(),
            SegmenterConfig::default(),
        );
        let initial_session = SessionState {
            locked: is_current_session_locked(),
            suspended: false,
        };
        shared
            .session_inactive
            .store(initial_session.is_inactive(), Ordering::SeqCst);

        let inbox: Arc<Mutex<Vec<ReadResult>>> = Arc::new(Mutex::new(Vec::new()));
        let sink_inbox = Arc::clone(&inbox);
        let worker = TextWorker::start(
            Arc::clone(&shared),
            Arc::new(move |result| {
                sink_inbox.lock().unwrap_or_else(|e| e.into_inner()).push(result);
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_TEXT_READY, WPARAM(0), LPARAM(0));
                }
            }),
            system_foreground(),
        );

        LOOP_STATE.with(|cell| {
            *cell.borrow_mut() = Some(LoopState {
                shared: Arc::clone(&shared),
                stop: Arc::clone(&stop),
                session: initial_session,
                segmenter,
                has_device,
                friendly_cache: HashMap::new(),
                pages: PageAddresses::default(),
                text: TextReader {
                    worker,
                    planner: ReadPlanner::default(),
                    inbox,
                },
            });
        });

        let notify_win = NotificationWindow::create(&format!("{tid}"));
        let hook_fg = unsafe {
            SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                None,
                Some(win_event_proc),
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            )
        };
        let hook_name = unsafe {
            SetWinEventHook(
                EVENT_OBJECT_NAMECHANGE,
                EVENT_OBJECT_NAMECHANGE,
                None,
                Some(win_event_proc),
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            )
        };

        let timer_hwnd = notify_win.as_ref().map(|w| w.hwnd);
        let timer_id = unsafe { SetTimer(timer_hwnd.unwrap_or_default(), TIMER_ID, POLL_INTERVAL_MS, None) };

        // Initial sample immediately on start.
        sample_now();

        let mut msg = MSG::default();
        loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let ret = unsafe { GetMessageW(&mut msg, None, 0, 0) };
            if ret.0 <= 0 {
                break;
            }
            if msg.message == WM_TEXT_READY {
                LOOP_STATE.with(|cell| {
                    if let Some(state) = cell.borrow_mut().as_mut() {
                        state.apply_text_results();
                    }
                });
                continue;
            }
            if msg.message == WM_TIMER && timer_hwnd.is_none() {
                sample_now();
            }
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        if timer_id != 0 {
            unsafe {
                let _ = KillTimer(timer_hwnd.unwrap_or_default(), timer_id);
            }
        }
        drop(notify_win);
        if !hook_fg.is_invalid() {
            unsafe {
                let _ = UnhookWinEvent(hook_fg);
            }
        }
        if !hook_name.is_invalid() {
            unsafe {
                let _ = UnhookWinEvent(hook_name);
            }
        }

        // Flush any open segment on shutdown.
        LOOP_STATE.with(|cell| {
            if let Some(mut state) = cell.borrow_mut().take() {
                let emitted = state.segmenter.flush();
                emit_records(emitted, state.has_device, &state.shared);
            }
        });
    }

    unsafe extern "system" fn win_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _event_thread: u32,
        _event_time: u32,
    ) {
        if event == EVENT_SYSTEM_FOREGROUND {
            LOOP_STATE.with(|cell| {
                if let Some(thread) = cell
                    .borrow()
                    .as_ref()
                    .and_then(|state| state.shared.wechat_thread.get())
                {
                    thread.unpark();
                }
            });
        }
        if event == EVENT_SYSTEM_FOREGROUND
            || (event == EVENT_OBJECT_NAMECHANGE
                && id_object == OBJID_WINDOW.0
                && id_child == CHILDID_SELF as i32
                && !hwnd.is_invalid()
                && hwnd == GetForegroundWindow())
        {
            sample_now();
        }
    }

    fn sample_now() {
        LOOP_STATE.with(|cell| {
            let mut borrow = cell.borrow_mut();
            let Some(state) = borrow.as_mut() else {
                return;
            };
            if state.stop.load(Ordering::Relaxed) {
                return;
            }
            let now_ms = chrono::Utc::now().timestamp_millis();
            let cache = &mut state.friendly_cache;
            let pages = &mut state.pages;
            let target = sample_with_urls(
                &mut state.segmenter,
                &mut state.has_device,
                &state.shared,
                &state.session,
                now_ms,
                IDLE_LIMIT_MS,
                current_idle_ms,
                || foreground_window_info(cache),
                |window, fresh| pages.get(window, fresh, now_ms, || {
                    crate::screen_text::worker::foreground_browser_urls(window.hwnd, &window.title)
                }),
            );
            if let Some(target) = target {
                state.request_text(target, now_ms);
            }
        });
    }

    pub(super) fn current_idle_ms() -> i64 {
        let mut lii = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        let ok = unsafe { GetLastInputInfo(&mut lii) };
        if !ok.as_bool() {
            return 0;
        }
        let now = unsafe { GetTickCount() };
        now.wrapping_sub(lii.dwTime) as i64
    }

    fn foreground_window_info(
        friendly_cache: &mut HashMap<String, String>,
    ) -> Option<WindowSample> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_invalid() {
            return None;
        }
        let title = get_window_text(hwnd);
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return None;
        }
        let mut actual_pid = pid;
        let mut exe_path = query_process_exe(pid)?;
        let mut exe_name = extract_exe_name(&exe_path)?;

        // For UWP apps hosted inside ApplicationFrameHost.exe, inspect child windows for the real app PID.
        if exe_name == "applicationframehost.exe" {
            if let Some(child_pid) = find_uwp_child_pid(hwnd, pid) {
                if let Some(child_path) = query_process_exe(child_pid) {
                    if let Some(child_name) = extract_exe_name(&child_path) {
                        actual_pid = child_pid;
                        exe_path = child_path;
                        exe_name = child_name;
                    }
                }
            }
        }

        let cmdline = if policy::is_browser_app(&exe_name) {
            query_process_cmdline(actual_pid)
        } else {
            None
        };

        let app_name = friendly_cache
            .entry(exe_path.clone())
            .or_insert_with(|| resolve_friendly_name(&exe_path, &exe_name))
            .clone();

        Some(WindowSample {
            app: exe_name,
            app_name,
            title,
            cmdline,
            hwnd: hwnd.0 as isize,
            pid,
        })
    }

    /// Read a process's command line via `NtQueryInformationProcess(ProcessCommandLineInformation)`,
    /// which requires only `PROCESS_QUERY_LIMITED_INFORMATION` on Windows 8.1+.
    pub(super) fn query_process_cmdline(pid: u32) -> Option<String> {
        let handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut buf = vec![0u8; 2048];
        let mut needed: u32 = 0;
        let mut status = unsafe {
            NtQueryInformationProcess(
                handle,
                PROCESS_COMMAND_LINE_INFORMATION,
                buf.as_mut_ptr() as *mut _,
                buf.len() as u32,
                &mut needed,
            )
        };
        if status < 0 && needed as usize > buf.len() && needed <= 65_536 {
            buf.resize(needed as usize, 0);
            status = unsafe {
                NtQueryInformationProcess(
                    handle,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    buf.as_mut_ptr() as *mut _,
                    buf.len() as u32,
                    &mut needed,
                )
            };
        }
        unsafe {
            let _ = CloseHandle(handle);
        }
        if status < 0 || buf.len() < size_of::<UnicodeString>() {
            return None;
        }
        let us = unsafe { &*(buf.as_ptr() as *const UnicodeString) };
        if us.buffer.is_null() || us.length == 0 {
            return None;
        }
        let u16_len = (us.length / 2) as usize;
        let start_addr = buf.as_ptr() as usize;
        let end_addr = start_addr + buf.len();
        let str_addr = us.buffer as usize;
        if str_addr < start_addr || str_addr + (u16_len * 2) > end_addr {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(us.buffer, u16_len) };
        Some(String::from_utf16_lossy(slice))
    }

    struct ChildPidSearch {
        host_pid: u32,
        found_pid: u32,
    }

    fn find_uwp_child_pid(hwnd: HWND, host_pid: u32) -> Option<u32> {
        let mut search = ChildPidSearch {
            host_pid,
            found_pid: 0,
        };
        unsafe {
            let _ = EnumChildWindows(
                hwnd,
                Some(enum_child_proc),
                LPARAM(&mut search as *mut ChildPidSearch as isize),
            );
        }
        if search.found_pid != 0 {
            Some(search.found_pid)
        } else {
            None
        }
    }

    unsafe extern "system" fn enum_child_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let search = &mut *(lparam.0 as *mut ChildPidSearch);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != 0 && pid != search.host_pid {
            search.found_pid = pid;
            return BOOL(0);
        }
        BOOL(1)
    }

    fn get_window_text(hwnd: HWND) -> String {
        let len = unsafe { GetWindowTextLengthW(hwnd) };
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let written = unsafe { GetWindowTextW(hwnd, &mut buf) };
        if written <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..written as usize])
    }

    pub(super) fn query_process_exe(pid: u32) -> Option<String> {
        let handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut size,
            )
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        if ok.is_err() || size == 0 {
            return None;
        }
        let os = OsString::from_wide(&buf[..size as usize]);
        Some(os.to_string_lossy().into_owned())
    }

    fn extract_exe_name(exe_path: &str) -> Option<String> {
        Path::new(exe_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsString::from(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub(super) fn resolve_friendly_name(exe_path: &str, fallback_exe: &str) -> String {
        if let Some(desc) = read_file_description(exe_path) {
            let trimmed = desc.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        Path::new(exe_path)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| fallback_exe.to_string())
    }

    fn read_file_description(exe_path: &str) -> Option<String> {
        let wide_path = to_wide_null(exe_path);
        let mut handle = 0u32;
        let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(wide_path.as_ptr()), Some(&mut handle)) };
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        unsafe {
            GetFileVersionInfoW(
                PCWSTR(wide_path.as_ptr()),
                0,
                size,
                data.as_mut_ptr() as *mut _,
            )
        }
        .ok()?;

        // Try translation table first.
        let mut sub_blocks: Vec<String> = Vec::new();
        let trans_query = to_wide_null(r"\VarFileInfo\Translation");
        let mut ptr: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut len: u32 = 0;
        let has_trans = unsafe {
            VerQueryValueW(
                data.as_ptr() as *const _,
                PCWSTR(trans_query.as_ptr()),
                &mut ptr,
                &mut len,
            )
        };
        if has_trans.as_bool() && !ptr.is_null() && len >= 4 {
            let count = (len as usize) / 4;
            let pairs = unsafe { std::slice::from_raw_parts(ptr as *const u16, count * 2) };
            for pair in pairs.chunks_exact(2) {
                sub_blocks.push(format!(
                    r"\StringFileInfo\{:04x}{:04x}\FileDescription",
                    pair[0], pair[1]
                ));
            }
        }

        for fallback in [
            r"\StringFileInfo\040904B0\FileDescription",
            r"\StringFileInfo\040904E4\FileDescription",
            r"\StringFileInfo\080404B0\FileDescription",
            r"\StringFileInfo\000004B0\FileDescription",
        ] {
            sub_blocks.push(fallback.to_string());
        }

        for query in sub_blocks {
            let wide_query = to_wide_null(&query);
            let mut val_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
            let mut val_len: u32 = 0;
            let ok = unsafe {
                VerQueryValueW(
                    data.as_ptr() as *const _,
                    PCWSTR(wide_query.as_ptr()),
                    &mut val_ptr,
                    &mut val_len,
                )
            };
            if ok.as_bool() && !val_ptr.is_null() && val_len > 0 {
                let slice =
                    unsafe { std::slice::from_raw_parts(val_ptr as *const u16, val_len as usize) };
                let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
                let text = String::from_utf16_lossy(&slice[..end]);
                if !text.trim().is_empty() {
                    return Some(text);
                }
            }
        }

        None
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::segmenter::{Observation, METHOD_UIA};
        use crate::screen_text::logic::WindowText;
        use tempfile::tempdir;

        const T0: i64 = 1_794_000_000_000;

        fn state(shared: &Arc<CaptureShared>) -> LoopState {
            let inbox = Arc::new(Mutex::new(Vec::new()));
            LoopState {
                shared: Arc::clone(shared),
                stop: Arc::new(AtomicBool::new(false)),
                session: SessionState::default(),
                segmenter: Segmenter::new("win-text0002", SegmenterConfig::default()),
                has_device: true,
                friendly_cache: HashMap::new(),
                pages: PageAddresses::default(),
                text: TextReader {
                    // The system foreground is never the test's fixed window, so requests are dropped.
                    worker: TextWorker::start(Arc::clone(shared), Arc::new(|_| {}), Arc::new(|| 0)),
                    planner: ReadPlanner::default(),
                    inbox,
                },
            }
        }

        fn result(key: &str, hwnd: isize, generation: u64, line: &str) -> ReadResult {
            ReadResult {
                key: key.to_string(),
                hwnd,
                generation,
                method: METHOD_UIA,
                text: WindowText {
                    lines: vec![line.to_string()],
                    editable: Default::default(),
                },
                truncated: false,
                ms: 5,
                rules: Default::default(),
            }
        }

        #[test]
        fn a_late_result_is_applied_only_while_recording() {
            let dir = tempdir().unwrap();
            let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
            let shared = Arc::new(CaptureShared::new(dir.path().to_path_buf(), tx, true, true));
            let mut state = state(&shared);
            let first = Observation::new(T0, "notepad.exe".into(), "Notepad".into(), "plan.md".into())
                .with_hwnd(0x101);
            let key = first.key();
            state.segmenter.observe(first);
            let gen = state.segmenter.current_generation().unwrap();
            state.segmenter.observe(
                Observation::new(T0 + 20_000, "notepad.exe".into(), "Notepad".into(), "plan.md".into())
                    .with_hwnd(0x101),
            );

            // Paused, locked (session state or live lock), idle, or screen off: thrown away.
            shared.paused.store(true, Ordering::SeqCst);
            state.text.inbox.lock().unwrap().push(result(&key, 0x101, gen, "暂停时读到的文字"));
            state.apply_text_results_with(0, false);
            shared.paused.store(false, Ordering::SeqCst);

            state.session.locked = true;
            state.text.inbox.lock().unwrap().push(result(&key, 0x101, gen, "锁屏时读到的文字"));
            state.apply_text_results_with(0, false);
            state.session.locked = false;

            state.text.inbox.lock().unwrap().push(result(&key, 0x101, gen, "实时锁屏读到的文字"));
            state.apply_text_results_with(0, true);

            state.text.inbox.lock().unwrap().push(result(&key, 0x101, gen, "空闲时读到的文字"));
            state.apply_text_results_with(IDLE_LIMIT_MS, false);

            shared.screen_enabled.store(false, Ordering::SeqCst);
            state.text.inbox.lock().unwrap().push(result(&key, 0x101, gen, "关闭记录后读到的文字"));
            state.apply_text_results_with(0, false);
            shared.screen_enabled.store(true, Ordering::SeqCst);

            // Mismatched hwnd or stale generation: dropped even when key matches.
            state.text.inbox.lock().unwrap().push(result(&key, 0x202, gen, "不同句柄的文字"));
            state.text.inbox.lock().unwrap().push(result(&key, 0x101, gen + 99, "旧代次的文字"));
            state.text.inbox.lock().unwrap().push(result("别的窗口", 0x101, gen, "别的窗口的文字"));
            // Matching key + hwnd + generation while active: applied.
            state.text.inbox.lock().unwrap().push(result(&key, 0x101, gen, "虚构正文"));
            state.apply_text_results_with(0, false);
            let records = state.segmenter.flush();
            assert_eq!(records.len(), 1);
            assert_eq!(records[0].body, "虚构正文");
            assert_eq!(records[0].capture.method, "ax");
        }

        #[test]
        fn reading_is_scheduled_per_window_and_never_for_tacit_itself() {
            let dir = tempdir().unwrap();
            let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
            let shared = Arc::new(CaptureShared::new(dir.path().to_path_buf(), tx, true, true));
            let mut state = state(&shared);
            let target = |pid: u32, app: &str, key: &str| ReadTarget {
                hwnd: 0x10,
                generation: 1,
                pid,
                app: app.into(),
                title: "plan.md".into(),
                key: key.into(),
            };
            // Tacit's own window (its timeline shows the records themselves) is never read.
            state.request_text(target(std::process::id(), "notepad.exe", "self-plan"), T0);
            assert_eq!(
                state.text.planner.plan("self-plan", T0, true),
                Some(true),
                "not used up by the skip"
            );
            // Remote desktop / VM viewers are never read.
            state.request_text(target(4321, "mstsc.exe", "remote-plan"), T0 + 50);
            assert_eq!(
                state.text.planner.plan("remote-plan", T0 + 50, true),
                Some(true),
                "not used up by remote desktop skip"
            );
            // Another window is requested once, then waits for its schedule.
            state.request_text(target(4321, "notepad.exe", "plan"), T0 + 100);
            assert_eq!(state.text.planner.plan("plan", T0 + 200, true), None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tempfile::tempdir;

    #[test]
    fn tacits_own_window_does_not_record_or_interrupt_current_activity() {
        let dir = tempdir().unwrap();
        let data = dir.path();
        std::fs::write(data.join("windows-device.json"), r#"{"device":"win-cap00001"}"#).unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(data.into(), tx, true, true);
        let mut has_device = false;
        let mut segmenter = Segmenter::new("win-cap00001", SegmenterConfig::default());
        let session = SessionState::default();
        let own_pid = std::process::id();
        let mut tick = |now, app: &str, hwnd, pid| sample_with_urls(
            &mut segmenter, &mut has_device, &shared, &session, now, 120_000, || 0,
            || Some(WindowSample {
                app: app.into(), app_name: app.into(), title: "Fictional example".into(),
                cmdline: None, hwnd, pid,
            }),
            |_, _| None,
        );
        assert!(tick(1_000, "tacit.exe", 2, own_pid).is_none());
        let first = tick(2_000, "notepad.exe", 1, own_pid + 1).unwrap();
        assert!(tick(12_000, "tacit.exe", 2, own_pid).is_none());
        assert!(tick(28_000, "tacit.exe", 2, own_pid).is_none());
        let resumed = tick(32_000, "notepad.exe", 1, own_pid + 1).unwrap();

        assert_eq!(first.generation, resumed.generation);
        emit_records(segmenter.flush(), has_device, &shared);
        let records = rx.try_recv().unwrap();
        assert_eq!(records.len(), 1);
        assert!(rx.try_recv().is_err());
        assert_eq!(shared.recent_apps(), ["notepad.exe"]);
    }

    #[test]
    fn excluded_windows_never_open_segments_or_request_text_even_after_restart() {
        use crate::config::{load_exclusions, save_exclusions};
        use crate::exclusions::Kind;
        let dir = tempdir().unwrap();
        let data = dir.path();
        std::fs::write(data.join("windows-device.json"), r#"{"device":"win-cap00001"}"#).unwrap();
        let mut rules = load_exclusions(data).unwrap();
        rules.set(Kind::App, "Drafts.exe", true, 1).unwrap();
        rules.set(Kind::Site, "https://private.example/path", true, 1).unwrap();
        save_exclusions(data, &rules).unwrap();

        for broken in [false, true] {
            if broken {
                std::fs::write(data.join(crate::config::COLLECTOR_FILE), "{invalid").unwrap();
            }
            for (app, url) in [("drafts.exe", None), ("msedge.exe", Some("https://sub.private.example/")), ("msedge.exe", None)] {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                let shared = CaptureShared::new(data.into(), tx, true, true);
                let mut has_device = false;
                let mut segmenter = Segmenter::new("win-cap00001", SegmenterConfig::default());
                let session = SessionState::default();
                let window = || Some(WindowSample {
                    app: app.into(), app_name: app.into(), title: "Confidential example".into(),
                    cmdline: None, hwnd: 1, pid: 2,
                });
                for now in [1_000, 20_000] {
                    let target = sample_with_urls(&mut segmenter, &mut has_device, &shared, &session, now, 120_000,
                        || 0, window, |_, fresh| url.filter(|_| fresh).map(|url| vec![url.to_owned()]));
                    assert!(target.is_none());
                }
                assert!(segmenter.flush().is_empty());
                assert!(rx.try_recv().is_err());
                assert!(shared.recent_apps().is_empty());
            }
        }
    }

    #[test]
    fn page_addresses_are_looked_up_again_only_when_needed() {
        let sample = |title: &str| WindowSample {
            app: "msedge.exe".into(), app_name: "Microsoft Edge".into(), title: title.into(),
            cmdline: None, hwnd: 1, pid: 2,
        };
        let mut pages = PageAddresses::default();
        let mut looks = Vec::new();
        let mut get = |title: &str, fresh: bool, now: i64, found: Option<&str>| {
            pages.get(&sample(title), fresh, now, || {
                looks.push(now);
                found.map(|url| vec![url.to_owned()])
            })
        };
        let (page, other) = ("https://example.net/a", "https://example.net/b");
        assert_eq!(get("A", false, 0, Some(page)), Some(vec![page.to_owned()]));
        assert_eq!(get("A", false, 9_000, Some(other)), Some(vec![page.to_owned()]));
        // While a website is excluded, only what the window shows now counts.
        assert_eq!(get("A", true, 9_500, None), None);
        assert_eq!(get("A", false, 10_000, Some(page)), None);
        assert_eq!(get("A", false, 12_000, Some(page)), Some(vec![page.to_owned()]));
        assert_eq!(get("A", false, 23_000, Some(other)), Some(vec![other.to_owned()]));
        assert_eq!(get("B", false, 24_000, None), None);
        for now in (26_000..=90_000).step_by(2_000) {
            assert_eq!(get("B", false, now, None), None);
        }
        assert_eq!(looks[..6], [0, 9_500, 12_000, 23_000, 24_000, 26_000]);
        assert!(looks.len() <= 14, "{looks:?}");
    }

    #[test]
    fn other_pages_keep_their_text_while_a_website_is_excluded() {
        use crate::config::{load_exclusions, save_exclusions};
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-cap00002"}"#).unwrap();
        let mut rules = load_exclusions(dir.path()).unwrap();
        rules.set(crate::exclusions::Kind::Site, "private.example", true, 1).unwrap();
        save_exclusions(dir.path(), &rules).unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(dir.path().into(), tx, true, true);
        let mut segmenter = Segmenter::new("win-cap00002", SegmenterConfig::default());
        let mut read = |urls: &[&str]| sample_with_urls(
            &mut segmenter, &mut false, &shared, &SessionState::default(), 1_000, 120_000, || 0,
            || Some(WindowSample {
                app: "msedge.exe".into(), app_name: "Microsoft Edge".into(), title: "Example page".into(),
                cmdline: None, hwnd: 1, pid: 2,
            }),
            |_, _| Some(urls.iter().map(|url| url.to_string()).collect()),
        );
        assert!(read(&["https://example.net/"]).is_some());
        // Two pages side by side: the window title may belong to either.
        assert!(read(&["https://example.net/", "https://private.example/"]).is_none());
    }

    #[test]
    fn paused_and_private_windows_flush_without_recording() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-cap00001"}"#,
        )
        .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(dir.path().to_path_buf(), tx, true, true);
        let mut seg = Segmenter::new("", SegmenterConfig::default());
        let mut has_dev = false;
        let t0 = 1_794_000_000_000i64;

        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0,
            0,
            120_000,
            Some(("notepad.exe".into(), "Notepad".into(), "notes.txt".into())),
        );
        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0 + 20_000,
            0,
            120_000,
            Some(("notepad.exe".into(), "Notepad".into(), "notes.txt".into())),
        );
        // Switching to a private browser window flushes notepad and records nothing for InPrivate.
        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0 + 21_000,
            0,
            120_000,
            Some((
                "msedge.exe".into(),
                "Microsoft Edge".into(),
                "Secret - InPrivate".into(),
            )),
        );
        let batch = rx.try_recv().unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(
            batch[0].context.as_ref().unwrap().app.as_deref(),
            Some("notepad.exe")
        );

        // Pause prevents recording.
        shared.paused.store(true, Ordering::SeqCst);
        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0 + 40_000,
            0,
            120_000,
            Some(("notepad.exe".into(), "Notepad".into(), "notes.txt".into())),
        );
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn idle_flushes_once_and_the_next_window_uses_current_exclusions() {
        let dir = tempdir().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(dir.path().into(), tx, true, true);
        let mut seg = Segmenter::new("win-example", SegmenterConfig::default());
        let mut has_device = true;
        let mut tick = |at, idle| sample_tick(
            &mut seg, &mut has_device, &shared, &SessionState::default(), at, 120_000,
            || idle,
            || {
                assert!(idle < 120_000);
                Some(window("notepad.exe", "exhibit"))
            },
        );
        assert!(tick(0, 0).is_some());
        assert!(tick(20_000, 0).is_some());
        assert!(tick(140_000, 120_000).is_none());
        assert_eq!(rx.try_recv().unwrap().len(), 1);
        let mut rules = crate::config::load_exclusions(dir.path()).unwrap();
        rules.set(crate::exclusions::Kind::App, "notepad.exe", true, 150_000).unwrap();
        crate::config::save_exclusions(dir.path(), &rules).unwrap();
        assert!(tick(160_000, 140_000).is_none());
        assert!(tick(170_000, 0).is_none());
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn paused_or_screen_disabled_never_reads_foreground_window() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-cap00002"}"#,
        )
        .unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(dir.path().to_path_buf(), tx, true, true);
        shared.paused.store(true, Ordering::SeqCst);
        let mut seg = Segmenter::new("", SegmenterConfig::default());
        let mut has_dev = false;
        let session = SessionState::default();
        let reads = AtomicUsize::new(0);

        // Paused: must not call read_window.
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            1_794_000_000_000,
            120_000,
            || 0,
            || {
                reads.fetch_add(1, Ordering::SeqCst);
                None
            },
        );
        assert_eq!(reads.load(Ordering::SeqCst), 0);

        // Unpaused but screen disabled: must not call read_window.
        shared.paused.store(false, Ordering::SeqCst);
        shared.screen_enabled.store(false, Ordering::SeqCst);
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            1_794_000_005_000,
            120_000,
            || 0,
            || {
                reads.fetch_add(1, Ordering::SeqCst);
                None
            },
        );
        assert_eq!(reads.load(Ordering::SeqCst), 0);
    }

    fn window(app: &str, title: &str) -> WindowSample {
        WindowSample {
            app: app.into(),
            app_name: "App".into(),
            title: title.into(),
            cmdline: None,
            hwnd: 0x1234,
            pid: 4321,
        }
    }

    fn target_for(
        paused: bool,
        idle_ms: i64,
        sample: WindowSample,
    ) -> (Option<ReadTarget>, Segmenter) {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-text0001"}"#,
        )
        .unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(dir.path().to_path_buf(), tx, true, true);
        shared.paused.store(paused, Ordering::SeqCst);
        let mut seg = Segmenter::new("", SegmenterConfig::default());
        let mut has_dev = false;
        let target = sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &SessionState::default(),
            1_794_000_000_000,
            120_000,
            || idle_ms,
            || Some(sample),
        );
        (target, seg)
    }

    #[test]
    fn only_windows_whose_text_may_be_kept_are_offered_for_reading() {
        let (target, seg) = target_for(false, 0, window("notepad.exe", "notes.txt"));
        let target = target.expect("an ordinary window is read");
        assert_eq!((target.hwnd, target.pid), (0x1234, 4321));
        assert_eq!(target.app, "notepad.exe");
        assert_eq!(Some(target.key.as_str()), seg.current_key());

        // Claude, ChatGPT / Codex and WeChat have their own source: app, title and time only.
        for app in ["claude.exe", "chatgpt.exe", "codex.exe", "Weixin.exe", "WeChat.exe"] {
            let (target, seg) = target_for(false, 0, window(app, "对话"));
            assert!(target.is_none(), "{app}");
            assert!(seg.current_key().is_some(), "{app} still gets its time recorded");
        }
        // Remote desktop and VM viewer windows: app, title and time only (never OCR'd).
        for app in [
            "mstsc.exe",
            "msrdc.exe",
            "vmware.exe",
            "VirtualBoxVM.exe",
            "vmconnect.exe",
            "AnyDesk.exe",
            "TeamViewer.exe",
            "SunloginClient.exe",
            "ToDesk.exe",
        ] {
            let (target, seg) = target_for(false, 0, window(app, "Remote Session"));
            assert!(target.is_none(), "{app}");
            assert!(seg.current_key().is_some(), "{app} still gets its time recorded");
        }
        // Blocked apps and private browser windows: nothing is read and nothing is recorded.
        for (app, title) in [
            ("1Password.exe", "Vault"),
            ("keepassxc.exe", "Passwords"),
            ("msedge.exe", "新标签页 - InPrivate - Microsoft Edge"),
            ("chrome.exe", "新标签页 - Google Chrome (无痕模式)"),
        ] {
            let (target, seg) = target_for(false, 0, window(app, title));
            assert!(target.is_none(), "{app} {title}");
            assert!(seg.current_key().is_none(), "{app} {title}");
        }
        // Paused, or nobody at the keyboard: nothing is read.
        assert!(target_for(true, 0, window("notepad.exe", "notes.txt")).0.is_none());
        assert!(target_for(false, 120_000, window("notepad.exe", "notes.txt")).0.is_none());
    }

    #[test]
    fn lock_and_suspend_events_flush_immediately_and_suppress_activity() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-lock0001"}"#,
        )
        .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(dir.path().to_path_buf(), tx, true, true);
        let mut seg = Segmenter::new("", SegmenterConfig::default());
        let mut has_dev = false;
        let mut session = SessionState::default();
        let t0 = 1_794_000_000_000i64;

        let mk_win = || {
            Some(WindowSample {
                app: "notepad.exe".into(),
                app_name: "Notepad".into(),
                title: "plan.md".into(),
                cmdline: None,
                hwnd: 0,
                pid: 0,
            })
        };

        sample_tick(&mut seg, &mut has_dev, &shared, &session, t0, 120_000, || 0, mk_win);
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            t0 + 20_000,
            120_000,
            || 0,
            mk_win,
        );
        assert!(rx.try_recv().is_err());

        // Brief lock immediately flushes the open segment!
        apply_session_event(&mut session, &mut seg, &mut has_dev, &shared, SessionEvent::Locked);
        let flushed_on_lock = rx.try_recv().expect("lock must flush open segment");
        assert_eq!(flushed_on_lock.len(), 1);
        assert_eq!(flushed_on_lock[0].title, "Notepad · plan.md");

        // Sampling while locked must neither read window nor record any activity.
        let locked_reads = AtomicUsize::new(0);
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            t0 + 25_000,
            120_000,
            || 0,
            || {
                locked_reads.fetch_add(1, Ordering::SeqCst);
                mk_win()
            },
        );
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            t0 + 45_000,
            120_000,
            || 0,
            || {
                locked_reads.fetch_add(1, Ordering::SeqCst);
                mk_win()
            },
        );
        assert_eq!(locked_reads.load(Ordering::SeqCst), 0);
        assert!(rx.try_recv().is_err());

        // Unlock resumes recording; suspend then flushes immediately again.
        apply_session_event(&mut session, &mut seg, &mut has_dev, &shared, SessionEvent::Unlocked);
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            t0 + 50_000,
            120_000,
            || 0,
            mk_win,
        );
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            t0 + 70_000,
            120_000,
            || 0,
            mk_win,
        );
        apply_session_event(
            &mut session,
            &mut seg,
            &mut has_dev,
            &shared,
            SessionEvent::Suspended,
        );
        let flushed_on_suspend = rx.try_recv().expect("suspend must flush open segment");
        assert_eq!(flushed_on_suspend.len(), 1);

        // Sampling while suspended produces nothing.
        sample_tick(
            &mut seg,
            &mut has_dev,
            &shared,
            &session,
            t0 + 90_000,
            120_000,
            || 0,
            mk_win,
        );
        assert!(rx.try_recv().is_err());

        apply_session_event(&mut session, &mut seg, &mut has_dev, &shared, SessionEvent::Resumed);
        assert!(!session.is_inactive());
    }

    #[cfg(windows)]
    #[test]
    fn win32_process_exe_cmdline_and_notification_window_work() {
        let self_exe = win_impl::query_process_exe(std::process::id()).expect("query self exe");
        assert!(
            self_exe.to_ascii_lowercase().ends_with(".exe"),
            "unexpected exe path: {self_exe}"
        );
        let self_cmd =
            win_impl::query_process_cmdline(std::process::id()).expect("query self cmdline");
        assert!(!self_cmd.is_empty(), "expected non-empty command line");

        let explorer_name =
            win_impl::resolve_friendly_name(r"C:\Windows\explorer.exe", "explorer.exe");
        assert!(
            !explorer_name.is_empty() && explorer_name != "explorer.exe",
            "expected FileDescription for explorer.exe, got: {explorer_name}"
        );
        let notepad_name =
            win_impl::resolve_friendly_name(r"C:\Windows\System32\notepad.exe", "notepad.exe");
        assert!(
            !notepad_name.is_empty() && notepad_name != "notepad.exe",
            "expected FileDescription for notepad.exe, got: {notepad_name}"
        );
        assert!(win_impl::current_idle_ms() >= 0);

        // Verify hidden top-level notification window creates and registers WTS/power handlers cleanly.
        let win = win_impl::NotificationWindow::create("unit_test")
            .expect("create hidden notification window");
        assert!(!win.hwnd.is_invalid());
        drop(win);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn win32_metadata_record_uploads_over_http_ingest() {
        use crate::uploader::Uploader;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio::sync::watch;

        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-e2e00001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "test-ingest-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (_ptx, prx) = watch::channel(Some(port));

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 16384];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let body = r#"{"accepted":1,"duplicates":0,"rejected":[]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            req
        });

        let notepad_friendly =
            win_impl::resolve_friendly_name(r"C:\Windows\System32\notepad.exe", "notepad.exe");
        let explorer_friendly =
            win_impl::resolve_friendly_name(r"C:\Windows\explorer.exe", "explorer.exe");

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared::new(dir.path().to_path_buf(), tx, true, true);
        let mut seg = Segmenter::new("", SegmenterConfig::default());
        let mut has_dev = false;
        let t0 = chrono::Utc::now().timestamp_millis() - 40_000;

        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0,
            0,
            120_000,
            Some(("notepad.exe".into(), notepad_friendly, "notes.txt".into())),
        );
        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0 + 18_000,
            0,
            120_000,
            Some((
                "notepad.exe".into(),
                win_impl::resolve_friendly_name(r"C:\Windows\System32\notepad.exe", "notepad.exe"),
                "notes.txt".into(),
            )),
        );
        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0 + 19_000,
            0,
            120_000,
            Some((
                "explorer.exe".into(),
                explorer_friendly.clone(),
                "tacit-dev".into(),
            )),
        );
        process_sample(
            &mut seg,
            &mut has_dev,
            &shared,
            t0 + 35_000,
            0,
            120_000,
            Some(("explorer.exe".into(), explorer_friendly, "tacit-dev".into())),
        );

        let batch = rx.try_recv().expect("notepad segment emitted");
        let uploader = Uploader::new(dir.path().to_path_buf(), prx);
        uploader.enqueue(batch).await;
        uploader.flush().await;

        let raw_req = server.await.unwrap();
        let json_body = raw_req.split("\r\n\r\n").nth(1).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(json_body).unwrap();
        assert_eq!(parsed["device"], "win-e2e00001");
        let rec = &parsed["records"][0];
        println!(
            "INGESTED_RECORD_JSON={}",
            serde_json::to_string(rec).unwrap()
        );
        assert_eq!(rec["source"], "windows.screen");
        assert_eq!(rec["kind"], "span");
        assert_eq!(rec["body"], "");
        assert_eq!(rec["capture"]["method"], "api");
        assert_eq!(rec["context"]["app"], "notepad.exe");
        assert_eq!(rec["context"]["window"], "notes.txt");
    }
}
