#[cfg(windows)]
use crate::{capture::CaptureShared, config::CollectorSettings};
use std::sync::Mutex;
#[cfg(windows)]
use std::sync::{atomic::AtomicBool, Arc};
#[cfg(windows)]
use tokio::sync::RwLock;

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeChatRun {
    last_run_at: Option<String>,
    added: usize,
    /// The chat the new messages came from, shown like the Mac's “<chat>”新增 N 条.
    chat: Option<String>,
    error: Option<ReadError>,
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum ReadError {
    #[cfg(windows)]
    RecognizerUnavailable,
    #[cfg(windows)]
    InputBoundsUnavailable,
    #[cfg(windows)]
    ReadFailed,
    #[cfg(windows)]
    QueueUnavailable,
    #[cfg(windows)]
    WorkerUnavailable,
}

#[derive(Default)]
pub(crate) struct WeChatCollector {
    status: Mutex<WeChatRun>,
}

impl WeChatCollector {
    pub(crate) fn snapshot(&self) -> WeChatRun {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    #[cfg(windows)]
    pub(crate) fn start(
        shared: Arc<CaptureShared>,
        settings: Arc<RwLock<CollectorSettings>>,
        quitting: Arc<AtomicBool>,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Arc<Self> {
        let collector = Arc::new(Self::default());
        let worker = Arc::clone(&collector);
        let wake_target = Arc::clone(&shared);
        match std::thread::Builder::new()
            .name("tacit-wechat".into())
            .spawn(move || {
                win::Worker::run(&worker, shared, settings, quitting, on_change);
            }) {
            Ok(worker) => {
                let _ = wake_target.wechat_thread.set(worker.thread().clone());
            }
            Err(_) => {
                collector
                    .status
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .error = Some(ReadError::WorkerUnavailable);
            }
        }
        collector
    }
}

#[cfg(windows)]
mod win {
    use super::{ReadError, WeChatCollector, WeChatRun};
    use crate::capture::{is_session_locked, process_exe, CaptureShared};
    use crate::config::{read_device_id, CollectorSettings};
    use crate::screen_text::logic::ScreenRect;
    use crate::screen_text::{
        ocr::{capture_window, OcrOutcome, OcrReader, RecognizedLine, Shot},
        uia::ComScope,
        worker::window_title,
    };
    #[cfg(debug_assertions)]
    use crate::wechat::layout::ReadLine;
    use crate::wechat::{
        input_bounds::InputBounds,
        layout::{composer_sidebar_edge, parse_with_sidebar_hint, title_bottom},
        picture::Picture,
        poll::{chat_lines, Look, Poll},
        window_rank,
    };
    use chrono::{Local, Utc};
    use std::path::Path;
    use std::sync::{
        atomic::{AtomicBool, Ordering::SeqCst},
        Arc,
    };
    use std::time::{Duration, Instant};
    use tokio::sync::RwLock;
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
        Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONULL},
    };
    use windows::Win32::UI::{
        HiDpi::GetDpiForWindow,
        WindowsAndMessaging::{
            EnumWindows, GetForegroundWindow, GetWindowLongW, GetWindowRect,
            GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_STYLE, WS_CHILD,
        },
    };

    const TICK: Duration = Duration::from_secs(3);

    pub(super) struct Worker<'a> {
        collector: &'a WeChatCollector,
        shared: Arc<CaptureShared>,
        settings: Arc<RwLock<CollectorSettings>>,
        quitting: Arc<AtomicBool>,
        on_change: Arc<dyn Fn() + Send + Sync>,
        poll: Poll,
        /// `CaptureShared::breaks` when the current look began.
        began: u64,
        reader: Option<OcrReader>,
        input: Option<InputBounds>,
        #[cfg(debug_assertions)]
        probe: Option<(std::path::PathBuf, bool)>,
    }

    impl Worker<'_> {
        pub(super) fn run(
            collector: &WeChatCollector,
            shared: Arc<CaptureShared>,
            settings: Arc<RwLock<CollectorSettings>>,
            quitting: Arc<AtomicBool>,
            on_change: Arc<dyn Fn() + Send + Sync>,
        ) {
            let _com = ComScope::multithreaded();
            let mut worker = Worker {
                collector,
                shared,
                settings,
                quitting,
                on_change,
                poll: Poll::default(),
                began: 0,
                reader: None,
                input: None,
                #[cfg(debug_assertions)]
                probe: std::env::var_os("TACIT_WECHAT_PROBE_DIR")
                    .filter(|path| !path.is_empty())
                    .map(|path| (std::path::PathBuf::from(path), false)),
            };
            let mut next_tick = Instant::now();
            while !worker.quitting.load(SeqCst) {
                let now = Instant::now();
                if now >= next_tick {
                    next_tick = now + TICK;
                }
                worker.tick();
                // The foreground-change hook also wakes this thread, as on Mac.
                std::thread::park_timeout(next_tick.saturating_duration_since(Instant::now()));
            }
        }

        fn enabled(&self) -> bool {
            !self.quitting.load(SeqCst)
                && !self.shared.paused.load(SeqCst)
                && !self.shared.session_inactive.load(SeqCst)
                && self
                    .settings
                    .try_read()
                    .is_ok_and(|settings| settings.wechat)
        }

        /// Whether the look may go on. Pausing, locking or switching the source off in the meantime ends it, even
        /// when recording is on again.
        fn current(&self, target: &Window) -> bool {
            self.enabled()
                && self.shared.breaks.load(SeqCst) == self.began
                && !is_session_locked()
                && on_screen(target.hwnd)
                && window_pid(target.hwnd) == target.pid
                && window_title(target.hwnd) == target.title
        }

        fn tick(&mut self) {
            if let Some(reader) = self.reader.as_ref() {
                reader.release_if_idle();
            }
            #[cfg(debug_assertions)]
            if self.probe.as_ref().is_some_and(|(_, written)| *written) {
                return;
            }
            self.began = self.shared.breaks.load(SeqCst);
            if !self.enabled() {
                return;
            }
            if let Some(downloader) = self.shared.ocr_models.as_ref() {
                downloader.ensure_background();
            }
            let foreground = unsafe { GetForegroundWindow() };
            let front = (!foreground.is_invalid() && on_screen(foreground))
                .then(|| window_pid(foreground))
                .filter(|&pid| process_exe(pid).is_some_and(|exe| is_chat_app(&exe)));
            if is_session_locked() || !self.poll.begin(true, front.is_some(), Instant::now()) {
                return;
            }
            let Some(device) = read_device_id(&self.shared.data_dir) else {
                return;
            };
            // The open chat is also read while another app covers it: only WeChat's own window is captured.
            let Some(target) = best_window(front) else {
                return;
            };
            let result = self.read(&target, &device);
            if !self.current(&target) {
                return;
            }
            let (added, chat, error) = match result {
                Ok(Some((added, chat))) => (added, chat, None),
                // Nothing was due, or WeChat shows something else than a chat behind another app.
                Ok(None) => return,
                Err(_) if front.is_none() => return,
                Err(error) => (0, None, Some(error)),
            };
            *self
                .collector
                .status
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = WeChatRun {
                last_run_at: Some(Utc::now().to_rfc3339()),
                added,
                chat: chat.filter(|_| added > 0),
                error,
            };
            (self.on_change)();
        }

        /// The number of new messages and the chat they came from, or `None` when the chat was not read this time.
        fn read(&mut self, target: &Window, device: &str) -> Result<Option<(usize, Option<String>)>, ReadError> {
            let started = Instant::now();
            if self.reader.as_ref().is_none_or(OcrReader::is_stale) {
                self.reader = OcrReader::with_downloader(
                    &self.shared.data_dir,
                    self.shared.ocr_models.clone(),
                );
            }
            let reader = self
                .reader
                .as_ref()
                .ok_or(ReadError::RecognizerUnavailable)?;
            if self.input.is_none() {
                self.input = InputBounds::new();
            }
            let input = self
                .input
                .as_ref()
                .ok_or(ReadError::InputBoundsUnavailable)?;
            let composer = input
                .composer_bounds(target.hwnd, target.rect)
                .ok_or(ReadError::InputBoundsUnavailable)?;
            if !self.current(target) {
                return Ok(None);
            }
            let dpi = target.dpi;
            let mut shot = capture_window(target.hwnd.0 as isize, reader.max_side())
                .ok_or(ReadError::ReadFailed)?;
            let bounds = (
                shot.left,
                shot.top,
                shot.left + shot.src_width,
                shot.top + shot.src_height,
            );
            let resize_scale = f64::from(shot.width.max(shot.height))
                / f64::from(shot.src_width.max(shot.src_height));
            let pixels_per_point = f64::from(dpi) / 96.0 * resize_scale;
            let input_left = (composer.left - shot.left) * shot.width / shot.src_width;
            let input_top = mask_composer(&mut shot, composer.top);
            let left = composer_sidebar_edge(input_left, pixels_per_point).unwrap_or(0.0) as i32;
            let pane = (left, title_bottom(pixels_per_point).min(input_top), input_top);
            let picture = Picture::new(&shot.bgra, (shot.width, shot.height), pixels_per_point, pane);
            let page = picture.page();
            let view = match self.poll.look(page, started) {
                Look::Wait => return Ok(None),
                Look::Same(view) => view,
                Look::Read => {
                    if !self.current(target) {
                        return Ok(None);
                    }
                    if target.rect != bounds
                        || input.composer_bounds(target.hwnd, bounds) != Some(composer)
                        || dpi != unsafe { GetDpiForWindow(target.hwnd) }
                    {
                        return Err(ReadError::InputBoundsUnavailable);
                    }
                    let outcome = recognize(reader, &shot, &picture, (input_left, input_top), started)
                        .ok_or(ReadError::ReadFailed)?;
                    let lines = chat_lines(
                        outcome.lines.iter().filter_map(|line| {
                            let bounds = line.bounds?;
                            Some((line.pass1_text.as_str(), bounds, line.text.as_str()))
                        }),
                        input_top,
                    );
                    if !self.current(target) {
                        return Ok(None);
                    }
                    #[cfg(debug_assertions)]
                    if let Some((dir, written)) = self.probe.as_mut() {
                        match write_probe(dir, &shot, &outcome, &lines, (dpi, pixels_per_point), (input_left, input_top)) {
                            Ok(()) => *written = true,
                            Err(error) => {
                                eprintln!("WeChat OCR probe could not be saved ({})", error.kind())
                            }
                        }
                        return Ok(None);
                    }
                    let frame = (outcome.width, outcome.height, pixels_per_point);
                    let view = parse_with_sidebar_hint(&lines, frame, Some(input_left), Some(&picture));
                    self.poll.said(page, view.clone());
                    view
                }
            };
            if !self.current(target) {
                return Ok(None);
            }
            let chat = view.as_ref().map(|view| view.chat.clone()).filter(|chat| !chat.is_empty());
            let records = self.poll.records(view, device, &Local::now());
            let added = records.len();
            if added > 0 {
                self.shared
                    .on_records
                    .send(records)
                    .map_err(|_| ReadError::QueueUnavailable)?;
            }
            Ok(Some((added, chat)))
        }
    }

    fn recognize(
        reader: &OcrReader,
        shot: &Shot,
        picture: &Picture<'_>,
        (input_left, input_top): (i32, i32),
        started: Instant,
    ) -> Option<OcrOutcome> {
        let mut outcome = reader.recognize_shot(shot, &[], started)?;
        if let Some((header, height)) =
            isolated_chat_header(shot, input_left, input_top, picture.scale, &outcome.lines)
        {
            outcome.lines.extend(
                reader
                    .recognize(&header, shot.width, height, |_, _| false)
                    .unwrap_or_default(),
            );
        }
        let read: Vec<_> = outcome.lines.iter().filter_map(|line| line.bounds).collect();
        for bubble in picture.missed_bubbles(&read) {
            // The recognizer needs some room around a word or two.
            let margin = (20.0 * picture.scale) as i32;
            let (pixels, width, height) = picture.enlarged(bubble, margin);
            let lines = reader.recognize(&pixels, width, height, |_, _| false).unwrap_or_default();
            let Ok([mut line]) = <[RecognizedLine; 1]>::try_from(lines) else {
                continue;
            };
            let (dx, dy) = (bubble.0 - margin, bubble.1 - margin);
            line.bounds = line.bounds.map(|(left, top, right, bottom)| {
                (left + dx, top + dy, right + dx, bottom + dy)
            });
            outcome.lines.push(line);
        }
        Some(outcome)
    }

    fn mask_composer(shot: &mut Shot, composer: i32) -> i32 {
        // Floor the scale conversion so no row intersecting an editable pixel reaches OCR.
        let input_top = (composer - shot.top) * shot.height / shot.src_height;
        let row_start = (input_top as usize) * (shot.width as usize) * 4;
        shot.bgra[row_start..].fill(255);
        input_top
    }

    fn isolated_chat_header(
        shot: &Shot,
        input_left: i32,
        input_top: i32,
        scale: f64,
        lines: &[RecognizedLine],
    ) -> Option<(Vec<u8>, i32)> {
        // Windows OCR can merge the sidebar's '+' and a short Latin title into one line.
        // Re-read just the title band so the change cannot split lines in message bubbles.
        const SIDEBAR_TOOLBAR_HEIGHT: f64 = 80.0;
        let edge = composer_sidebar_edge(input_left, scale)? as i32;
        let height = ((SIDEBAR_TOOLBAR_HEIGHT * scale) as i32).min(input_top);
        if !lines.iter().any(|line| {
            line.bounds
                .is_some_and(|(left, top, right, _)| top < height && left < edge && right > edge)
        }) {
            return None;
        }
        let stride = shot.width as usize * 4;
        let mut header = shot.bgra[..stride * height as usize].to_vec();
        for row in header.chunks_exact_mut(stride) {
            row[..edge as usize * 4].fill(255);
        }
        Some((header, height))
    }

    #[cfg(test)]
    #[test]
    fn isolates_a_merged_header_without_changing_the_body_frame() {
        use crate::screen_text::ocr::Backend;

        let (width, height) = (1551, 1160);
        let shot = Shot {
            bgra: vec![0; (width * height * 4) as usize],
            width,
            height,
            src_width: width,
            src_height: height,
            left: 0,
            top: 0,
            backend: Backend::PrintWindow,
        };
        let ocr_line = |text: &str, bounds| RecognizedLine {
            text: text.into(),
            pass1_text: text.into(),
            bounds: Some(bounds),
        };
        let clean = ocr_line("Alex", (485, 73, 537, 91));
        assert!(isolated_chat_header(&shot, 491, 947, 1.5, &[clean]).is_none());
        let merged = ocr_line("+ Alex", (409, 71, 537, 97));
        let (header, height) = isolated_chat_header(&shot, 491, 947, 1.5, &[merged]).unwrap();
        let pixel = |x, y| header[((y * width + x) * 4) as usize];
        assert_eq!(height, 120);
        assert_eq!(pixel(409, 71), 255);
        assert_eq!(pixel(434, 96), 255);
        assert_eq!(pixel(485, 71), 0);
        assert_eq!(shot.bgra[((71 * width + 409) * 4) as usize], 0);
    }

    #[cfg(debug_assertions)]
    fn write_probe(
        dir: &Path,
        shot: &Shot,
        outcome: &OcrOutcome,
        lines: &[ReadLine<'_>],
        (dpi, pixels_per_point): (u32, f64),
        (input_left, input_top): (i32, i32),
    ) -> std::io::Result<()> {
        use crate::redaction::redact_string;
        let raw = lines
            .iter()
            .map(|&(_, _, text)| text)
            .collect::<Vec<_>>()
            .join("\n");
        let redacted = lines
            .iter()
            .map(|&(_, _, text)| redact_string(text).0)
            .collect::<Vec<_>>();
        // When a credential spans OCR lines, retain the geometry but omit the frame text.
        let text_safe = redact_string(&raw).0 == redacted.join("\n");
        let frame = serde_json::json!({
            "window_width": shot.src_width, "window_height": shot.src_height,
            "width": outcome.width, "height": outcome.height,
            "dpi": dpi, "pixels_per_point": pixels_per_point,
            "input_left": input_left, "input_top": input_top,
            "read_ms": outcome.ms,
            "lines": lines.iter().zip(&redacted)
                .map(|(&(_, bounds, _), text)| serde_json::json!({
                    "text": if text_safe { text.as_str() } else { "" },
                    "bounds": bounds,
                }))
                .collect::<Vec<_>>(),
        });
        std::fs::create_dir_all(dir)?;
        let path = dir.join(format!(
            "wechat-{}-{}.json",
            std::process::id(),
            Utc::now().timestamp_millis()
        ));
        crate::config::atomic_write(&path, &serde_json::to_vec_pretty(&frame)?)
    }

    struct Window {
        hwnd: HWND,
        pid: u32,
        title: String,
        rect: ScreenRect,
        rank: u8,
        dpi: u32,
    }

    impl Window {
        fn order(&self) -> (u8, std::cmp::Reverse<i64>) {
            let (left, top, right, bottom) = self.rect;
            let width = i64::from(right - left) * 96 / i64::from(self.dpi);
            let height = i64::from(bottom - top) * 96 / i64::from(self.dpi);
            (self.rank, std::cmp::Reverse(width * height))
        }
    }

    fn window_pid(hwnd: HWND) -> u32 {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        pid
    }

    fn on_screen(hwnd: HWND) -> bool {
        unsafe {
            if !IsWindowVisible(hwnd).as_bool()
                || IsIconic(hwnd).as_bool()
                || MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL).is_invalid()
            {
                return false;
            }
            let mut cloaked = 0u32;
            let _ =
                DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4);
            cloaked == 0
        }
    }

    /// A process that shows WeChat chats. Mini programs run in `WeChatAppEx.exe` and have no chat of their own.
    fn is_chat_app(exe: &str) -> bool {
        let name = Path::new(exe).file_name().and_then(|name| name.to_str());
        name.is_some_and(|name| {
            matches!(name.to_ascii_lowercase().as_str(), "weixin.exe" | "wechat.exe")
                && !crate::policy::should_skip(name, "", &[])
        })
    }

    /// The best chat window of the process in front or, behind another app, of any WeChat process.
    fn best_window(front: Option<u32>) -> Option<Window> {
        struct Search {
            front: Option<u32>,
            chat_apps: std::collections::HashMap<u32, bool>,
            best: Option<Window>,
        }
        unsafe extern "system" fn candidate(hwnd: HWND, param: LPARAM) -> BOOL {
            let search = unsafe { &mut *(param.0 as *mut Search) };
            if !on_screen(hwnd) {
                return BOOL(1);
            }
            let pid = window_pid(hwnd);
            let wanted = match search.front {
                Some(front) => pid == front,
                None => *search
                    .chat_apps
                    .entry(pid)
                    .or_insert_with(|| process_exe(pid).is_some_and(|exe| is_chat_app(&exe))),
            };
            if !wanted
                || unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32 & WS_CHILD.0 != 0
            {
                return BOOL(1);
            }
            let title = window_title(hwnd);
            let Some(rank) = window_rank(&title) else {
                return BOOL(1);
            };
            let mut rect = RECT::default();
            let dpi = unsafe { GetDpiForWindow(hwnd) };
            if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err()
                || f64::from(rect.right - rect.left) * 96.0 / f64::from(dpi) <= 80.0
            {
                return BOOL(1);
            }
            let window = Window {
                hwnd,
                pid,
                title,
                rank,
                dpi,
                rect: (rect.left, rect.top, rect.right, rect.bottom),
            };
            if search
                .best
                .as_ref()
                .is_none_or(|best| window.order() < best.order())
            {
                search.best = Some(window);
            }
            BOOL(1)
        }
        let mut search = Search {
            front,
            chat_apps: Default::default(),
            best: None,
        };
        unsafe {
            EnumWindows(
                Some(candidate),
                LPARAM((&mut search as *mut Search) as isize),
            )
        }
        .ok()?;
        search.best
    }
}
