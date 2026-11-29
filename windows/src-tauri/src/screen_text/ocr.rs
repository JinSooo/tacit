//! Screenshot text for windows that UI Automation cannot read (self-drawn interfaces, images):
//! the window is drawn into memory and read by the recognizer that ships with Windows
//! (`Windows.Media.Ocr`). Nothing is written to disk and the picture is dropped as soon as it has
//! been read. The counterpart of `collector/Sources/Collector/OCRReader.swift`.
//!
//! **Capture method.** ONLY `PrintWindow` with `PW_RENDERFULLCONTENT` is used, so the capture
//! contains solely the target window's own composed content and never reads layered or overlapping
//! windows from the desktop. If `PrintWindow` fails or returns a blank frame, the frame is
//! abandoned (never falling back to desktop `BitBlt` / `CAPTUREBLT`). Oversized windows are
//! scaled down in GDI directly into a target-sized DIB before reading pixels into Rust memory, and
//! `GdiFlush` is called before reading the DIB buffer.

use super::logic::{
    choose_ocr_language, clean_ocr_line, in_editable_field, OcrLanguage, ScreenRect,
};
use crate::redaction::{mask_private_key_text, read_has_private_key};
use std::time::Instant;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleBitmap, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush,
    GetDC, ReleaseDC, SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindowVisible};

/// Cap on the long side of the picture handed to the recognizer (a 4K window is scaled down in GDI).
pub const MAX_SIDE: i32 = 3200;
/// `PW_RENDERFULLCONTENT`.
const PW_RENDERFULLCONTENT: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    PrintWindow,
}

#[derive(Debug, Clone)]
pub struct OcrOutcome {
    pub lines: Vec<RecognizedLine>,
    pub ms: u64,
    pub width: i32,
    pub height: i32,
    pub backend: Backend,
}

#[derive(Debug, Clone)]
pub struct RecognizedLine {
    pub text: String,
    /// Union of the word bounds in OCR image pixels, in left/top/right/bottom order.
    /// A recognizer result without usable word geometry can still be used as screen text.
    pub bounds: Option<ScreenRect>,
}

/// An in-memory capture of one window already sized for the recognizer.
#[derive(Debug, Clone)]
pub struct Shot {
    pub bgra: Vec<u8>,
    pub width: i32,
    pub height: i32,
    pub src_width: i32,
    pub src_height: i32,
    pub left: i32,
    pub top: i32,
    pub backend: Backend,
}

/// Compute the target capture dimensions preserving aspect ratio so the long side is at most
/// `max_side`.
pub fn target_size(width: i32, height: i32, max_side: i32) -> (i32, i32) {
    let longest = width.max(height);
    if longest <= max_side || max_side <= 0 {
        return (width, height);
    }
    let scale = max_side as f64 / longest as f64;
    let w = ((width as f64) * scale).round().max(1.0) as i32;
    let h = ((height as f64) * scale).round().max(1.0) as i32;
    (w, h)
}

/// The installed recognizers, preferring Simplified Chinese. Cheap enough to ask now and then.
pub fn installed_language() -> OcrLanguage {
    match installed_tags() {
        Some(tags) => choose_ocr_language(&tags).map_or(OcrLanguage::None, |(_, kind)| kind),
        None => OcrLanguage::None,
    }
}

fn installed_tags() -> Option<Vec<String>> {
    let languages = OcrEngine::AvailableRecognizerLanguages().ok()?;
    Some(
        languages
            .into_iter()
            .filter_map(|language| language.LanguageTag().ok().map(|tag| tag.to_string()))
            .collect(),
    )
}

pub struct OcrReader {
    engine: OcrEngine,
    pub language: OcrLanguage,
    created: Instant,
}

impl OcrReader {
    /// `None` when no recognizer language is installed.
    pub fn new() -> Option<Self> {
        let languages = OcrEngine::AvailableRecognizerLanguages().ok()?;
        let all: Vec<Language> = languages.into_iter().collect();
        let tags: Vec<String> = all
            .iter()
            .filter_map(|l| l.LanguageTag().ok().map(|t| t.to_string()))
            .collect();
        let (index, language) = choose_ocr_language(&tags)?;
        let engine = OcrEngine::TryCreateFromLanguage(&all[index]).ok()?;
        Some(Self {
            engine,
            language,
            created: Instant::now(),
        })
    }

    /// Whether to look again for a better recognizer: one is only worth looking for while the
    /// current one cannot read Chinese (a language pack may have been installed since).
    pub fn is_stale(&self) -> bool {
        !self.language.reads_chinese() && self.created.elapsed().as_secs() > 300
    }

    pub fn max_side(&self) -> i32 {
        MAX_SIDE.min(self.engine_limit())
    }

    /// Recognize the text of one window. Lines inside `skip_rects` (screen coordinates) are left out.
    pub fn read(&self, hwnd: isize, skip_rects: &[ScreenRect]) -> Option<OcrOutcome> {
        let started = Instant::now();
        let shot = capture_window(hwnd, self.max_side())?;
        self.recognize_shot(&shot, skip_rects, started)
    }

    /// Recognize an already captured [`Shot`].
    pub fn recognize_shot(
        &self,
        shot: &Shot,
        skip_rects: &[ScreenRect],
        started: Instant,
    ) -> Option<OcrOutcome> {
        let scale_x = shot.src_width as f32 / shot.width.max(1) as f32;
        let scale_y = shot.src_height as f32 / shot.height.max(1) as f32;
        let lines = self.recognize(&shot.bgra, shot.width, shot.height, |x, y| {
            in_editable_field(
                skip_rects,
                shot.left + (x * scale_x) as i32,
                shot.top + (y * scale_y) as i32,
            )
        })?;
        Some(OcrOutcome {
            lines,
            ms: started.elapsed().as_millis() as u64,
            width: shot.width,
            height: shot.height,
            backend: shot.backend,
        })
    }

    /// Recognize a picture (blue-green-red-alpha rows, top first). `skip(x, y)` is asked about the
    /// centre of each line in picture coordinates.
    pub fn recognize(
        &self,
        bgra: &[u8],
        width: i32,
        height: i32,
        skip: impl Fn(f32, f32) -> bool,
    ) -> Option<Vec<RecognizedLine>> {
        let max = self.engine_limit();
        if width <= 0 || height <= 0 || width > max || height > max {
            return None;
        }
        let writer = DataWriter::new().ok()?;
        writer.WriteBytes(bgra).ok()?;
        let buffer = writer.DetachBuffer().ok()?;
        let bitmap =
            SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, width, height)
                .ok()?;
        let result = self.engine.RecognizeAsync(&bitmap).ok()?.get().ok()?;
        let mut out = Vec::new();
        for line in result.Lines().ok()? {
            let Ok(text) = line.Text() else { continue };
            // Union of the word rectangles, rounded outwards to preserve full bounds.
            let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
            if let Ok(words) = line.Words() {
                for word in words {
                    if let Ok(r) = word.BoundingRect() {
                        x0 = x0.min(r.X);
                        y0 = y0.min(r.Y);
                        x1 = x1.max(r.X + r.Width);
                        y1 = y1.max(r.Y + r.Height);
                    }
                }
            }
            if let Some(clean) = clean_ocr_line(&text.to_string()) {
                let excluded = x0 <= x1 && skip((x0 + x1) / 2.0, (y0 + y1) / 2.0);
                let bounds = (x0 < x1 && y0 < y1)
                    .then(|| (x0.floor() as i32, y0.floor() as i32, x1.ceil() as i32, y1.ceil() as i32));
                out.push((RecognizedLine { text: clean, bounds }, excluded));
            }
        }
        // A boundary can be in a box excluded from the result; it still applies to this read.
        let mask = read_has_private_key(out.iter().map(|(line, _)| line.text.as_str()));
        Some(
            out.into_iter()
                .filter(|&(_, excluded)| !excluded)
                .map(|(mut line, _)| {
                    if mask {
                        line.text = mask_private_key_text(&line.text);
                    }
                    line
                })
                .collect(),
        )
    }

    fn engine_limit(&self) -> i32 {
        OcrEngine::MaxImageDimension()
            .map(|d| d as i32)
            .unwrap_or(10_000)
    }
}

/// Whether the picture is one flat colour (a window that did not draw into the copy).
fn is_blank(bgra: &[u8], width: i32, height: i32) -> bool {
    let pixels = (width as usize) * (height as usize);
    if pixels == 0 || bgra.len() < pixels * 4 {
        return true;
    }
    let step = (pixels / 6000).max(1);
    let first = &bgra[..3];
    (0..pixels)
        .step_by(step)
        .all(|i| &bgra[i * 4..i * 4 + 3] == first)
}

struct ScreenDc(HDC);
impl Drop for ScreenDc {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                ReleaseDC(None, self.0);
            }
        }
    }
}

struct CompatDc(HDC);
impl Drop for CompatDc {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }
}

struct OwnedBitmap(HBITMAP);
impl Drop for OwnedBitmap {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteObject(self.0);
            }
        }
    }
}

struct SelectedObj {
    dc: HDC,
    prev: HGDIOBJ,
}
impl Drop for SelectedObj {
    fn drop(&mut self) {
        if !self.dc.is_invalid() && !self.prev.is_invalid() {
            unsafe {
                SelectObject(self.dc, self.prev);
            }
        }
    }
}

/// Capture ONLY the target window via `PrintWindow(PW_RENDERFULLCONTENT)`, sized to fit `max_side`.
/// Never falls back to copying from the desktop DC; returns `None` if `PrintWindow` fails or yields
/// a blank frame. Always flushes GDI before reading DIB pixels.
pub fn capture_window(hwnd: isize, max_side: i32) -> Option<Shot> {
    let hwnd = HWND(hwnd as *mut _);
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).ok()?;
        let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
        if width < 64 || height < 64 || width > 16_000 || height > 16_000 {
            return None;
        }
        let (target_w, target_h) = target_size(width, height, max_side);
        if target_w <= 0 || target_h <= 0 {
            return None;
        }

        let screen = ScreenDc(GetDC(None));
        if screen.0.is_invalid() {
            return None;
        }
        let dst_dc = CompatDc(CreateCompatibleDC(screen.0));
        if dst_dc.0.is_invalid() {
            return None;
        }

        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: target_w,
                biHeight: -target_h, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let dst_bmp = OwnedBitmap(
            CreateDIBSection(dst_dc.0, &info, DIB_RGB_COLORS, &mut bits, None, 0).ok()?,
        );
        if bits.is_null() {
            return None;
        }
        let prev_dst = SelectObject(dst_dc.0, dst_bmp.0);
        if prev_dst.is_invalid() {
            return None;
        }
        let _dst_sel = SelectedObj {
            dc: dst_dc.0,
            prev: prev_dst,
        };

        if target_w == width && target_h == height {
            if !PrintWindow(hwnd, dst_dc.0, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool() {
                return None;
            }
        } else {
            // PrintWindow draws at the window's native size; draw into a compatible bitmap in GDI
            // and downscale directly into the target-sized DIB with HALFTONE, avoiding a full-size
            // copy and pixel loop in Rust memory.
            let src_dc = CompatDc(CreateCompatibleDC(screen.0));
            if src_dc.0.is_invalid() {
                return None;
            }
            let src_bmp = OwnedBitmap(CreateCompatibleBitmap(screen.0, width, height));
            if src_bmp.0.is_invalid() {
                return None;
            }
            let prev_src = SelectObject(src_dc.0, src_bmp.0);
            if prev_src.is_invalid() {
                return None;
            }
            let _src_sel = SelectedObj {
                dc: src_dc.0,
                prev: prev_src,
            };
            if !PrintWindow(hwnd, src_dc.0, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool() {
                return None;
            }
            let _ = SetStretchBltMode(dst_dc.0, HALFTONE);
            let _ = SetBrushOrgEx(dst_dc.0, 0, 0, None);
            if !StretchBlt(
                dst_dc.0,
                0,
                0,
                target_w,
                target_h,
                src_dc.0,
                0,
                0,
                width,
                height,
                SRCCOPY,
            )
            .as_bool()
            {
                return None;
            }
        }

        // Flush batched GDI writes before reading the DIB section's pixel memory.
        let _ = GdiFlush();

        let len = (target_w as usize) * (target_h as usize) * 4;
        let view = std::slice::from_raw_parts(bits as *const u8, len);
        if is_blank(view, target_w, target_h) {
            return None;
        }
        let mut bgra = view.to_vec();
        for pixel in bgra.chunks_exact_mut(4) {
            pixel[3] = 255;
        }
        Some(Shot {
            bgra,
            width: target_w,
            height: target_h,
            src_width: width,
            src_height: height,
            left: rect.left,
            top: rect.top,
            backend: Backend::PrintWindow,
        })
    }
}

/// Tag list shown in diagnostics and the probe.
pub fn language_tags() -> Vec<String> {
    installed_tags().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_flat_picture_is_blank_and_one_with_content_is_not() {
        let flat = vec![0u8; 100 * 100 * 4];
        assert!(is_blank(&flat, 100, 100));
        let mut drawn = flat.clone();
        for i in 0..2500 {
            drawn[i * 4] = 200;
        }
        assert!(!is_blank(&drawn, 100, 100));
    }

    #[test]
    fn target_size_keeps_small_windows_and_scales_large_ones_proportionally() {
        assert_eq!(target_size(1280, 720, MAX_SIDE), (1280, 720));
        assert_eq!(target_size(3200, 1800, MAX_SIDE), (3200, 1800));
        assert_eq!(target_size(6400, 3200, MAX_SIDE), (3200, 1600));
        assert_eq!(target_size(3840, 2160, 1920), (1920, 1080));
        assert_eq!(target_size(100, 6400, MAX_SIDE), (50, 3200));
    }

    #[test]
    fn invalid_window_handle_returns_none_without_desktop_fallback() {
        assert!(capture_window(0, MAX_SIDE).is_none());
    }

    #[test]
    #[ignore = "needs interactive desktop session with DWM (Session 1)"]
    fn win32_capture_window_scales_to_target_size_and_rejects_flat_without_desktop_copy() {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::sync::mpsc;
        use std::time::Duration;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{COLORREF, LPARAM, LRESULT, WPARAM};
        use windows::Win32::Graphics::Gdi::{
            BeginPaint, CreateSolidBrush, EndPaint, FillRect, PAINTSTRUCT,
        };
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
            PostMessageW, PostQuitMessage, RegisterClassExW, ShowWindow, TranslateMessage,
            UnregisterClassW, MSG, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WM_CLOSE, WM_DESTROY,
            WM_PAINT, WNDCLASSEXW, WS_POPUP, WS_VISIBLE,
        };

        fn wide(s: &str) -> Vec<u16> {
            OsStr::new(s).encode_wide().chain([0]).collect()
        }

        unsafe extern "system" fn striped_proc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            match msg {
                WM_PAINT => {
                    let mut ps = PAINTSTRUCT::default();
                    let hdc = BeginPaint(hwnd, &mut ps);
                    let mut r1 = RECT {
                        left: 0,
                        top: 0,
                        right: 160,
                        bottom: 200,
                    };
                    let mut r2 = RECT {
                        left: 160,
                        top: 0,
                        right: 320,
                        bottom: 200,
                    };
                    let b1 = CreateSolidBrush(COLORREF(0x00_20_40_E0));
                    let b2 = CreateSolidBrush(COLORREF(0x00_E0_E0_20));
                    let _ = FillRect(hdc, &r1, b1);
                    let _ = FillRect(hdc, &r2, b2);
                    let _ = DeleteObject(b1);
                    let _ = DeleteObject(b2);
                    let _ = EndPaint(hwnd, &ps);
                    let _ = (&mut r1, &mut r2);
                    LRESULT(0)
                }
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

        unsafe extern "system" fn flat_proc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            match msg {
                WM_PAINT => {
                    let mut ps = PAINTSTRUCT::default();
                    let hdc = BeginPaint(hwnd, &mut ps);
                    let r = RECT {
                        left: 0,
                        top: 0,
                        right: 320,
                        bottom: 200,
                    };
                    let b = CreateSolidBrush(COLORREF(0x00_11_11_11));
                    let _ = FillRect(hdc, &r, b);
                    let _ = DeleteObject(b);
                    let _ = EndPaint(hwnd, &ps);
                    LRESULT(0)
                }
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

        let spawn = |suffix: &str,
                     proc: unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT| {
            let class_name = format!("TacitOcrTest_{suffix}_{}", std::process::id());
            let (tx, rx) = mpsc::channel::<isize>();
            let join = std::thread::spawn(move || unsafe {
                let hinst = GetModuleHandleW(None).unwrap();
                let cls_w = wide(&class_name);
                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    lpfnWndProc: Some(proc),
                    hInstance: hinst.into(),
                    lpszClassName: PCWSTR(cls_w.as_ptr()),
                    ..Default::default()
                };
                let _ = RegisterClassExW(&wc);
                let title_w = wide(&class_name);
                let hwnd = CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    PCWSTR(cls_w.as_ptr()),
                    PCWSTR(title_w.as_ptr()),
                    WS_POPUP | WS_VISIBLE,
                    60,
                    60,
                    320,
                    200,
                    None,
                    None,
                    hinst,
                    None,
                )
                .unwrap();
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = tx.send(hwnd.0 as isize);
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnregisterClassW(PCWSTR(cls_w.as_ptr()), hinst);
            });
            let hwnd = rx.recv().unwrap();
            std::thread::sleep(Duration::from_millis(80));
            (hwnd, join)
        };

        // 1. Flat (single-colour) window positioned at (60, 60) with a striped window overlaid at
        // the exact same rectangle: PrintWindow returns a flat frame and MUST return None (never
        // fall back to desktop BitBlt which would read the striped window on top).
        let (flat_hwnd, flat_join) = spawn("flat", flat_proc);
        let (striped_hwnd, striped_join) = spawn("striped", striped_proc);

        assert!(
            capture_window(flat_hwnd, MAX_SIDE).is_none(),
            "flat window must be abandoned rather than copying overlaid windows from desktop"
        );

        // 2. Striped window captured at native size and scaled directly to target max_side=160.
        let native = capture_window(striped_hwnd, MAX_SIDE).expect("native PrintWindow capture");
        assert_eq!(native.backend, Backend::PrintWindow);
        assert_eq!((native.width, native.height), (320, 200));
        assert!(native.bgra.chunks_exact(4).all(|p| p[3] == 255));

        let scaled = capture_window(striped_hwnd, 160).expect("scaled PrintWindow capture");
        assert_eq!(scaled.backend, Backend::PrintWindow);
        assert_eq!((scaled.width, scaled.height), (160, 100));
        assert_eq!((scaled.src_width, scaled.src_height), (320, 200));
        assert_eq!(scaled.bgra.len(), (160 * 100 * 4) as usize);

        unsafe {
            let _ = PostMessageW(HWND(striped_hwnd as *mut _), WM_CLOSE, WPARAM(0), LPARAM(0));
            let _ = PostMessageW(HWND(flat_hwnd as *mut _), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        let _ = striped_join.join();
        let _ = flat_join.join();
    }
}
