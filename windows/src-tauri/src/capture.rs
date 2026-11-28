use crate::config::read_device_id;
use crate::policy;
use crate::record::Record;
use crate::redaction::redact_record;
use crate::segmenter::{Observation, Segmenter, SegmenterConfig};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

pub struct CaptureShared {
    pub paused: AtomicBool,
    pub screen_enabled: AtomicBool,
    pub data_dir: PathBuf,
    pub on_records: UnboundedSender<Vec<Record>>,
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

pub(crate) fn process_sample(
    segmenter: &mut Segmenter,
    has_device: &mut bool,
    shared: &CaptureShared,
    now_ms: i64,
    idle_ms: i64,
    idle_limit_ms: i64,
    window: Option<(String, String, String)>,
) {
    if !*has_device {
        if let Some(dev) = read_device_id(&shared.data_dir) {
            segmenter.set_device(dev);
            *has_device = true;
        }
    }

    let paused = shared.paused.load(Ordering::Relaxed);
    let enabled = shared.screen_enabled.load(Ordering::Relaxed);

    let emitted = if paused || !enabled || idle_ms >= idle_limit_ms {
        segmenter.flush()
    } else if let Some((app, app_name, title)) = window {
        if policy::should_skip(&app, &title, &[]) {
            segmenter.flush()
        } else {
            segmenter.observe(Observation {
                time_ms: now_ms,
                app,
                app_name,
                window: title,
                url: None,
            })
        }
    } else {
        segmenter.flush()
    };

    if !emitted.is_empty() && *has_device {
        let redacted: Vec<Record> = emitted.iter().map(redact_record).collect();
        let _ = shared.on_records.send(redacted);
    }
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
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, WPARAM};
    use windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::System::Threading::{
        GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, EnumChildWindows, GetForegroundWindow, GetMessageW,
        GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, KillTimer,
        PostThreadMessageW, SetTimer, TranslateMessage, CHILDID_SELF, EVENT_OBJECT_NAMECHANGE,
        EVENT_SYSTEM_FOREGROUND, MSG, OBJID_WINDOW, WINEVENT_OUTOFCONTEXT, WM_QUIT, WM_TIMER,
    };

    const POLL_INTERVAL_MS: u32 = 2000;
    const IDLE_LIMIT_MS: i64 = 120_000;

    struct LoopState {
        shared: Arc<CaptureShared>,
        stop: Arc<AtomicBool>,
        segmenter: Segmenter,
        has_device: bool,
        friendly_cache: HashMap<String, String>,
    }

    thread_local! {
        static LOOP_STATE: RefCell<Option<LoopState>> = const { RefCell::new(None) };
    }

    pub fn post_quit(tid: u32) {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
        }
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

        LOOP_STATE.with(|cell| {
            *cell.borrow_mut() = Some(LoopState {
                shared: Arc::clone(&shared),
                stop: Arc::clone(&stop),
                segmenter,
                has_device,
                friendly_cache: HashMap::new(),
            });
        });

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

        let timer_id = unsafe { SetTimer(None, 0, POLL_INTERVAL_MS, None) };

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
            if msg.message == WM_TIMER {
                sample_now();
            }
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        if timer_id != 0 {
            unsafe {
                let _ = KillTimer(None, timer_id);
            }
        }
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
                if !emitted.is_empty() && state.has_device {
                    let redacted: Vec<Record> = emitted.iter().map(redact_record).collect();
                    let _ = state.shared.on_records.send(redacted);
                }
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
            let idle_ms = current_idle_ms();
            let window = foreground_window_info(&mut state.friendly_cache);
            process_sample(
                &mut state.segmenter,
                &mut state.has_device,
                &state.shared,
                now_ms,
                idle_ms,
                IDLE_LIMIT_MS,
                window,
            );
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
    ) -> Option<(String, String, String)> {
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
        let mut exe_path = query_process_exe(pid)?;
        let mut exe_name = extract_exe_name(&exe_path)?;

        // For UWP apps hosted inside ApplicationFrameHost.exe, inspect child windows for the real app PID.
        if exe_name == "applicationframehost.exe" {
            if let Some(child_pid) = find_uwp_child_pid(hwnd, pid) {
                if let Some(child_path) = query_process_exe(child_pid) {
                    if let Some(child_name) = extract_exe_name(&child_path) {
                        exe_path = child_path;
                        exe_name = child_name;
                    }
                }
            }
        }

        let app_name = friendly_cache
            .entry(exe_path.clone())
            .or_insert_with(|| resolve_friendly_name(&exe_path, &exe_name))
            .clone();

        Some((exe_name, app_name, title))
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
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn paused_and_private_windows_flush_without_recording() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-cap00001"}"#,
        )
        .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let shared = CaptureShared {
            paused: AtomicBool::new(false),
            screen_enabled: AtomicBool::new(true),
            data_dir: dir.path().to_path_buf(),
            on_records: tx,
        };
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
        assert_eq!(batch[0].context.as_ref().unwrap().app.as_deref(), Some("notepad.exe"));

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

    #[cfg(windows)]
    #[test]
    fn win32_process_exe_and_file_description_work_on_real_binaries() {
        let self_exe = win_impl::query_process_exe(std::process::id()).expect("query self exe");
        assert!(
            self_exe.to_ascii_lowercase().ends_with(".exe"),
            "unexpected exe path: {self_exe}"
        );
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
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn win32_metadata_record_uploads_over_http_ingest() {
        use crate::uploader::Uploader;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-e2e00001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "test-ingest-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(
            dir.path().join("hub.json"),
            format!(r#"{{"port":{port}}}"#),
        )
        .unwrap();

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
        let shared = CaptureShared {
            paused: AtomicBool::new(false),
            screen_enabled: AtomicBool::new(true),
            data_dir: dir.path().to_path_buf(),
            on_records: tx,
        };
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
        let uploader = Uploader::new(dir.path().to_path_buf());
        uploader.enqueue(batch).await;
        uploader.flush().await;

        let raw_req = server.await.unwrap();
        let json_body = raw_req.split("\r\n\r\n").nth(1).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(json_body).unwrap();
        assert_eq!(parsed["device"], "win-e2e00001");
        let rec = &parsed["records"][0];
        println!("INGESTED_RECORD_JSON={}", serde_json::to_string(rec).unwrap());
        assert_eq!(rec["source"], "windows.screen");
        assert_eq!(rec["kind"], "span");
        assert_eq!(rec["body"], "");
        assert_eq!(rec["capture"]["method"], "api");
        assert_eq!(rec["context"]["app"], "notepad.exe");
        assert_eq!(rec["context"]["window"], "notes.txt");
    }
}
