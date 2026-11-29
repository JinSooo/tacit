//! Developer tool: read the text of one window the way the collector does and print what came out
//! and how long it took. Works on any window, so it can be run on a locked or remote desktop for a
//! window that exists. Always skips password fields and redacts secrets before printing.
//!
//!   cargo run --example screen_text_probe -- --list
//!   cargo run --example screen_text_probe -- --title Notepad --runs 5
//!   cargo run --example screen_text_probe -- --title Settings --ocr
//!   cargo run --example screen_text_probe -- --foreground --wait 5
//!   cargo run --example screen_text_probe -- --hwnd 0x1a2b3c --dump

#[cfg(not(windows))]
fn main() {
    eprintln!("screen_text_probe only runs on Windows");
}

#[cfg(windows)]
fn main() {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::Path;
    use tacit_lib::policy;
    use tacit_lib::redaction::redact_string;
    use tacit_lib::screen_text::ocr::{language_tags, OcrReader};
    use tacit_lib::screen_text::uia::{ComScope, Limits, UiaReader};
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM};
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    };

    fn redact(s: &str) -> String {
        redact_string(s).0
    }

    fn title_of(hwnd: HWND) -> String {
        let mut buf = [0u16; 512];
        let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    fn exe_of(hwnd: HWND) -> String {
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return String::new();
        }
        let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
        else {
            return String::new();
        };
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
            return String::new();
        }
        let os = OsString::from_wide(&buf[..size as usize]);
        Path::new(&os)
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default()
    }

    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let list = &mut *(lparam.0 as *mut Vec<(isize, String)>);
        if IsWindowVisible(hwnd).as_bool() {
            let title = title_of(hwnd);
            if !title.is_empty() {
                list.push((hwnd.0 as isize, title));
            }
        }
        BOOL(1)
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    let value = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let flag = |name: &str| args.iter().any(|a| a == name);

    let mut windows: Vec<(isize, String)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut windows as *mut _ as isize));
    }
    if flag("--list") {
        for (hwnd, title) in &windows {
            println!("{hwnd:#x}  {}", redact(title));
        }
        return;
    }
    if let Some(seconds) = value("--wait").and_then(|v| v.parse::<u64>().ok()) {
        std::thread::sleep(std::time::Duration::from_secs(seconds));
    }
    let target = if let Some(handle) = value("--hwnd") {
        let hwnd = isize::from_str_radix(handle.trim_start_matches("0x"), 16).unwrap_or(0);
        Some((hwnd, title_of(HWND(hwnd as *mut _))))
    } else if flag("--foreground") {
        let hwnd = unsafe { GetForegroundWindow() };
        Some((hwnd.0 as isize, title_of(hwnd)))
    } else {
        let wanted = value("--title").unwrap_or_default().to_lowercase();
        windows
            .iter()
            .find(|(_, title)| title.to_lowercase().contains(&wanted))
            .cloned()
    };
    let Some((hwnd, title)) = target else {
        eprintln!("no such window (try --list)");
        std::process::exit(2);
    };
    let app = exe_of(HWND(hwnd as *mut _));
    let runs = value("--runs")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(3);
    let show = value("--lines")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(40);
    println!("window {hwnd:#x} ({app}): {}", redact(&title));

    let _com = ComScope::multithreaded();
    let Some(reader) = UiaReader::new(Limits::default()) else {
        eprintln!("UI Automation is not available");
        std::process::exit(3);
    };
    let blocked = |win_title: &str| policy::should_skip(&app, win_title, &[]);
    if blocked(&title) {
        println!("skipped: blocked or private window");
        return;
    }

    // Even with --ocr-only, verify UIA completes cleanly without password fields or private-window
    // markers before taking any screenshot.
    let uia_runs = if flag("--ocr-only") { 1 } else { runs };
    if !flag("--ocr-only") && flag("--dump") {
        for line in reader.dump(hwnd, 400) {
            println!("{}", redact(&line));
        }
    }
    let mut last = None;
    for i in 0..uia_runs {
        let snapshot = reader.read(hwnd, &blocked);
        if !flag("--ocr-only") {
            println!(
                "uia run {}: {} ms, {} elements, {} chars, {} lines, {} fields{}{}{}",
                i + 1,
                snapshot.ms,
                snapshot.elements,
                snapshot.chars,
                snapshot.text.lines.len(),
                snapshot.text.editable.len(),
                if snapshot.truncated { ", cut off" } else { "" },
                if snapshot.blocked { ", blocked" } else { "" },
                if snapshot.has_password {
                    ", password field seen"
                } else {
                    ""
                },
            );
        }
        last = Some(snapshot);
    }
    if !flag("--ocr-only") {
        if let Some(snapshot) = &last {
            for line in snapshot.text.lines.iter().take(show) {
                println!("  | {}", redact(line));
            }
            for (path, lines) in &snapshot.text.editable {
                println!("  field {path:?}:");
                for line in lines.iter().take(show) {
                    println!("  # {}", redact(line));
                }
            }
        }
    }
    if flag("--ocr") || flag("--ocr-only") {
        if policy::is_remote_display_app(&app) {
            println!("ocr skipped: remote desktop or VM viewer ({app})");
            return;
        }
        let Some(snapshot) = &last else {
            println!("ocr skipped: UIA check did not run");
            return;
        };
        if snapshot.blocked {
            println!("ocr skipped: blocked or private window");
            return;
        }
        if snapshot.has_password {
            println!("ocr skipped: password field seen");
            return;
        }
        if !snapshot.is_complete() {
            println!("ocr skipped: UIA did not complete cleanly");
            return;
        }
        if policy::is_browser_app(&app) && !snapshot.web_tree_loaded {
            println!("ocr skipped: browser web accessibility tree not loaded yet");
            return;
        }
        println!("recognizer languages: {:?}", language_tags());
        match OcrReader::new() {
            None => println!("no recognizer installed"),
            Some(ocr_reader) => {
                println!("recognizer: {:?}", ocr_reader.language);
                for i in 0..runs {
                    match ocr_reader.read(hwnd, &snapshot.editable_rects) {
                        Some(out) => {
                            println!(
                                "ocr run {}: {} ms, {}x{}, via {:?}, {} lines",
                                i + 1,
                                out.ms,
                                out.width,
                                out.height,
                                out.backend,
                                out.lines.len()
                            );
                            if i + 1 == runs {
                                for line in out.lines.iter().take(show) {
                                    println!("  | {}", redact(&line.text));
                                }
                            }
                        }
                        None => println!("ocr run {}: no picture", i + 1),
                    }
                }
            }
        }
    }
}
