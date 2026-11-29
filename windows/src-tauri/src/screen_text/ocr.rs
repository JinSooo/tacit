//! Screenshot text for windows that UI Automation cannot read (self-drawn interfaces, images):
//! the window is drawn into memory and read by the recognizer that ships with Windows
//! (`Windows.Media.Ocr`). Nothing is written to disk and the picture is dropped as soon as it has
//! been read. The counterpart of `collector/Sources/Collector/OCRReader.swift`.
//!
//! **Capture method.** `PrintWindow` with `PW_RENDERFULLCONTENT` asks the window manager for the
//! window's own composed content: it works while other windows overlap, needs no permission and
//! shows no capture border, and it covers Win32, WPF, Chromium and Electron windows. When a window
//! comes back uniformly blank (some UWP and GPU-drawn windows do), the same rectangle is copied from
//! the screen instead; that one shows whatever is on top of the window, which for the foreground
//! window is the window itself. `Windows.Graphics.Capture` was not used: it draws a yellow frame
//! around the window on every capture (Windows 10 and early 11), needs a Direct3D device and a
//! frame pool, and costs more per capture than the two copies above.

use super::logic::{
    choose_ocr_language, clean_ocr_line, in_editable_field, OcrLanguage, ScreenRect,
};
use std::time::Instant;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, ROP_CODE,
    SRCCOPY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindowVisible};

/// Cap on the long side of the picture handed to the recognizer (a 4K window is read at half size).
const MAX_SIDE: i32 = 3200;
/// `PW_RENDERFULLCONTENT`.
const PW_RENDERFULLCONTENT: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    PrintWindow,
    Screen,
}

#[derive(Debug, Clone)]
pub struct OcrOutcome {
    pub lines: Vec<String>,
    pub ms: u64,
    pub width: i32,
    pub height: i32,
    pub backend: Backend,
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

    /// Recognize the text of one window. Lines inside `skip_rects` (screen coordinates) are left out.
    pub fn read(&self, hwnd: isize, skip_rects: &[ScreenRect]) -> Option<OcrOutcome> {
        let started = Instant::now();
        let shot = capture_window(HWND(hwnd as *mut _))?;
        let (bgra, width, height, scale) = fit(shot.bgra, shot.width, shot.height);
        let lines = self.recognize(&bgra, width, height, |x, y| {
            in_editable_field(
                skip_rects,
                shot.left + (x * scale as f32) as i32,
                shot.top + (y * scale as f32) as i32,
            )
        })?;
        Some(OcrOutcome {
            lines,
            ms: started.elapsed().as_millis() as u64,
            width,
            height,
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
    ) -> Option<Vec<String>> {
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
            // Centre of the line from its words.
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
            if x0 <= x1 && skip((x0 + x1) / 2.0, (y0 + y1) / 2.0) {
                continue;
            }
            if let Some(clean) = clean_ocr_line(&text.to_string()) {
                out.push(clean);
            }
        }
        Some(out)
    }

    fn engine_limit(&self) -> i32 {
        OcrEngine::MaxImageDimension()
            .map(|d| d as i32)
            .unwrap_or(10_000)
    }
}

struct Shot {
    bgra: Vec<u8>,
    width: i32,
    height: i32,
    left: i32,
    top: i32,
    backend: Backend,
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

fn capture_window(hwnd: HWND) -> Option<Shot> {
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
        let screen = GetDC(None);
        let memory = CreateCompatibleDC(screen);
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let section = CreateDIBSection(memory, &info, DIB_RGB_COLORS, &mut bits, None, 0);
        let result = match section {
            Ok(bitmap) if !bits.is_null() => {
                let previous = SelectObject(memory, bitmap);
                let len = (width as usize) * (height as usize) * 4;
                let view = std::slice::from_raw_parts(bits as *const u8, len);
                let mut backend = Backend::PrintWindow;
                let printed =
                    PrintWindow(hwnd, memory, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool();
                if !printed || is_blank(view, width, height) {
                    backend = Backend::Screen;
                    let _ = BitBlt(
                        memory,
                        0,
                        0,
                        width,
                        height,
                        screen,
                        rect.left,
                        rect.top,
                        ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0),
                    );
                }
                let copy = (!is_blank(view, width, height)).then(|| view.to_vec());
                SelectObject(memory, previous);
                let _ = DeleteObject(bitmap);
                copy.map(|bgra| Shot {
                    bgra,
                    width,
                    height,
                    left: rect.left,
                    top: rect.top,
                    backend,
                })
            }
            Ok(bitmap) => {
                let _ = DeleteObject(bitmap);
                None
            }
            Err(_) => None,
        };
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        result
    }
}

/// Make the picture opaque (the copy leaves the alpha bytes at zero) and, when it is large, halve
/// (or quarter) it so recognition stays quick. Returns the picture and the factor it was reduced by.
fn fit(mut bgra: Vec<u8>, width: i32, height: i32) -> (Vec<u8>, i32, i32, i32) {
    for pixel in bgra.chunks_exact_mut(4) {
        pixel[3] = 255;
    }
    let factor = ((width.max(height) as u32).div_ceil(MAX_SIDE as u32) as i32).max(1);
    if factor == 1 {
        return (bgra, width, height, 1);
    }
    let (w, h) = (width / factor, height / factor);
    let mut out = vec![255u8; (w as usize) * (h as usize) * 4];
    let area = (factor * factor) as u32;
    for y in 0..h {
        for x in 0..w {
            let mut sum = [0u32; 3];
            for dy in 0..factor {
                for dx in 0..factor {
                    let i = (((y * factor + dy) * width + x * factor + dx) as usize) * 4;
                    for (c, total) in sum.iter_mut().enumerate() {
                        *total += bgra[i + c] as u32;
                    }
                }
            }
            let o = ((y * w + x) as usize) * 4;
            for (c, total) in sum.iter().enumerate() {
                out[o + c] = (total / area) as u8;
            }
        }
    }
    (out, w, h, factor)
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
    fn large_pictures_are_reduced_and_made_opaque() {
        let (small, w, h, factor) = fit(vec![0u8; 4 * 4 * 4], 4, 4);
        assert_eq!((w, h, factor), (4, 4, 1));
        assert!(small.chunks_exact(4).all(|p| p[3] == 255));
        let big = vec![10u8; 6400 * 100 * 4];
        let (out, w, h, factor) = fit(big, 6400, 100);
        assert_eq!((w, h, factor), (3200, 50, 2));
        assert_eq!(out.len(), 3200 * 50 * 4);
        assert_eq!(out[0], 10);
    }
}
