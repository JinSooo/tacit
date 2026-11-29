//! Developer tool: run the screen-text pipeline (the same worker, read schedule, segmenter and
//! secret filter the collector uses) against known windows and report what the records look like
//! and how much processor time it all took. For a machine where the desktop is locked or nobody is
//! there to switch windows: the windows are "brought to the front" by telling the worker which one
//! is in front, on the same 2 s tick the collector uses.
//!
//!   screen_text_load --titles "Tacit Fixture A,Tacit Edge Fixture" --seconds 120 [--no-ocr] [--print]

#[cfg(not(windows))]
fn main() {
    eprintln!("screen_text_load only runs on Windows");
}

#[cfg(windows)]
fn main() {
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::{mpsc, Arc};
    use std::time::{Duration, Instant};
    use tacit_lib::capture::CaptureShared;
    use tacit_lib::redaction::redact_record;
    use tacit_lib::screen_text::logic::ReadPlanner;
    use tacit_lib::screen_text::worker::{ReadRequest, TextWorker};
    use tacit_lib::segmenter::{Observation, Segmenter, SegmenterConfig};
    use windows::Win32::Foundation::{BOOL, FILETIME, HWND, LPARAM};
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowTextW, IsWindowVisible};

    fn title_of(hwnd: HWND) -> String {
        let mut buf = [0u16; 512];
        let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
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
    fn cpu_seconds() -> f64 {
        let (mut creation, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        unsafe {
            let _ = GetProcessTimes(
                GetCurrentProcess(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            );
        }
        let ticks =
            |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) as f64 / 1e7;
        ticks(kernel) + ticks(user)
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    let value = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let flag = |name: &str| args.iter().any(|a| a == name);
    let seconds = value("--seconds")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(60);
    let hold = value("--hold")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(20);
    let app = value("--app").unwrap_or_else(|| "tacitfixture.exe".into());

    let mut all: Vec<(isize, String)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut all as *mut _ as isize));
    }
    let wanted: Vec<String> = value("--titles")
        .unwrap_or_default()
        .split(',')
        .map(|t| t.trim().to_lowercase())
        .collect();
    let windows: Vec<(isize, String)> = wanted
        .iter()
        .filter_map(|w| {
            all.iter()
                .find(|(_, t)| t.to_lowercase().contains(w))
                .cloned()
        })
        .collect();
    if windows.is_empty() {
        eprintln!("none of the windows found (try screen_text_probe --list)");
        std::process::exit(2);
    }
    println!(
        "windows: {:?}",
        windows
            .iter()
            .map(|(h, t)| format!("{h:#x} {t}"))
            .collect::<Vec<_>>()
    );

    let dir = std::env::temp_dir().join(format!("tacit-screen-text-load-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let (rec_tx, _rec_rx) = tokio::sync::mpsc::unbounded_channel();
    let shared = Arc::new(CaptureShared::new(
        dir.clone(),
        rec_tx,
        true,
        !flag("--no-ocr"),
    ));
    let front = Arc::new(AtomicIsize::new(0));
    let (tx, rx) = mpsc::channel();
    let worker_front = Arc::clone(&front);
    let worker = TextWorker::start_with_active(
        Arc::clone(&shared),
        Arc::new(move |result| {
            let _ = tx.send(result);
        }),
        Arc::new(move || worker_front.load(Ordering::SeqCst)),
        // This benchmark runs on a locked/unattended test desktop, so simulate an active user.
        Arc::new(|| true),
    );

    let mut segmenter = Segmenter::new("win-load0001", SegmenterConfig::default());
    let mut planner = ReadPlanner::default();
    let mut records = Vec::new();
    let started = Instant::now();
    let cpu_start = cpu_seconds();
    let now_ms = || chrono::Utc::now().timestamp_millis();
    let mut tick = 0u64;
    while started.elapsed() < Duration::from_secs(seconds) {
        let (hwnd, title) = &windows[((tick * 2) / hold) as usize % windows.len()];
        front.store(*hwnd, Ordering::SeqCst);
        let observation =
            Observation::new(now_ms(), app.clone(), "Fixture".into(), title.clone())
                .with_hwnd(*hwnd);
        let key = observation.key();
        records.extend(segmenter.observe(observation));
        let generation = segmenter.current_generation().unwrap_or(0);
        if let Some(allow_ocr) =
            planner.plan(&key, now_ms(), shared.ocr_enabled.load(Ordering::SeqCst))
        {
            worker.submit(ReadRequest {
                hwnd: *hwnd,
                generation,
                app: app.clone(),
                title: title.clone(),
                key,
                allow_ocr,
            });
        }
        let tick_end = Instant::now() + Duration::from_secs(2);
        while Instant::now() < tick_end {
            if let Ok(result) = rx.recv_timeout(Duration::from_millis(100)) {
                planner.finished(&result.key, result.method == "ocr", &result.text, result.ms);
                records.extend(segmenter.apply_text(
                    &result.key,
                    result.hwnd,
                    result.generation,
                    &result.text.lines,
                    result.text.editable,
                    result.method,
                    now_ms(),
                ));
            }
        }
        tick += 1;
    }
    let wall = started.elapsed().as_secs_f64();
    let cpu = cpu_seconds() - cpu_start;
    records.extend(segmenter.flush());
    worker.close();

    let stats = &shared.text_stats;
    let n = |a: &std::sync::atomic::AtomicU64| a.load(Ordering::Relaxed);
    println!(
        "ran {wall:.0} s, cpu {cpu:.2} s = {:.2}% of one core (this process: worker, schedule, segmenter, filter)",
        cpu / wall * 100.0
    );
    println!(
        "uia: {} reads, avg {} ms, max {} ms, {} cut off; ocr: {} runs, avg {} ms, max {} ms, {} failed",
        n(&stats.uia_reads),
        n(&stats.uia_ms_total) / n(&stats.uia_reads).max(1),
        n(&stats.uia_ms_max),
        n(&stats.uia_truncated),
        n(&stats.ocr_runs),
        n(&stats.ocr_ms_total) / n(&stats.ocr_runs).max(1),
        n(&stats.ocr_ms_max),
        n(&stats.ocr_failed),
    );
    println!("records: {}", records.len());
    for record in &records {
        let record = redact_record(record);
        let body: String = record
            .body
            .chars()
            .take(if flag("--print") { 600 } else { 120 })
            .collect();
        println!(
            "- {} | method={} confidence={:?} | {} chars | redactions={:?}\n  {}",
            record.title,
            record.capture.method,
            record.capture.confidence,
            record.body.chars().count(),
            record.redactions,
            body.replace('\n', " / ")
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}
