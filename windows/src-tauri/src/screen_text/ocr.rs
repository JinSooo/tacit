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
    assemble_ocr_words, choose_english_ocr_language, choose_ocr_language, clean_ocr_line,
    in_editable_field, is_latin_dominant_line, OcrLanguage, OcrWordBox, ScreenRect,
};
use super::models::{ocr_models_dir, OcrModelDownloader};
use super::rec_logic::{choose_reread_path, LineRereadPath};
use super::rec_onnx::{FrameRereadStats, OnnxLineRecognizer, OnnxLineResult};
use super::rec_logic::{mask_ocr_frame, valid_reread};
pub use super::rec_logic::RecognizedLine;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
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
    pub reread: FrameRereadStats,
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
    /// Optional PP-OCRv6_small ONNX line recognizer (preferred when model files are downloaded).
    onnx: Option<Mutex<OnnxLineRecognizer>>,
    /// Secondary English recognizer used only on Latin-dominant, Han-free lines when the ONNX
    /// model is unavailable, the primary recognizer is not English, and an English pack exists.
    english_engine: Option<OcrEngine>,
    pub language: OcrLanguage,
    created: Instant,
}

impl OcrReader {
    /// `None` when no recognizer language is installed. Does not attach an ONNX model directory
    /// (uses the Windows-only fallback paths).
    pub fn new() -> Option<Self> {
        Self::with_model_dir(None)
    }

    /// Creates a reader configured to use the ONNX recognition model under `<data_dir>/models/ocr`
    /// once downloaded.
    pub fn with_data_dir(data_dir: PathBuf) -> Option<Self> {
        Self::with_model_dir(Some(ocr_models_dir(&data_dir)))
    }

    pub(crate) fn with_downloader(
        data_dir: &std::path::Path,
        downloader: Option<Arc<OcrModelDownloader>>,
    ) -> Option<Self> {
        let onnx = OnnxLineRecognizer::new(ocr_models_dir(data_dir)).with_downloader(downloader);
        Self::with_onnx_recognizer(Some(onnx))
    }

    pub fn with_model_dir(model_dir: Option<PathBuf>) -> Option<Self> {
        Self::with_onnx_recognizer(model_dir.map(OnnxLineRecognizer::new))
    }

    pub fn with_onnx_recognizer(onnx: Option<OnnxLineRecognizer>) -> Option<Self> {
        let languages = OcrEngine::AvailableRecognizerLanguages().ok()?;
        let all: Vec<Language> = languages.into_iter().collect();
        let tags: Vec<String> = all
            .iter()
            .filter_map(|l| l.LanguageTag().ok().map(|t| t.to_string()))
            .collect();
        let (index, language) = choose_ocr_language(&tags)?;
        let engine = OcrEngine::TryCreateFromLanguage(&all[index]).ok()?;
        let english_engine = (language != OcrLanguage::English)
            .then(|| choose_english_ocr_language(&tags))
            .flatten()
            .and_then(|en_idx| OcrEngine::TryCreateFromLanguage(&all[en_idx]).ok());
        Some(Self {
            engine,
            onnx: onnx.map(Mutex::new),
            english_engine,
            language,
            created: Instant::now(),
        })
    }

    /// Whether a secondary English recognizer is installed alongside the primary recognizer.
    pub fn has_english_engine(&self) -> bool {
        self.english_engine.is_some()
    }

    /// Whether the local ONNX recognition model files are currently available on disk.
    pub fn has_onnx_model(&self) -> bool {
        self.onnx.as_ref().is_some_and(|lock| {
            lock.lock()
                .unwrap_or_else(|e| e.into_inner())
                .models_present()
        })
    }

    pub fn is_onnx_session_loaded(&self) -> bool {
        self.onnx.as_ref().is_some_and(|lock| {
            lock.lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_session_loaded()
        })
    }

    /// Releases the ONNX session if it has been idle for its timeout (default 10 minutes).
    pub fn release_if_idle(&self) -> bool {
        self.onnx.as_ref().is_some_and(|lock| {
            lock.lock()
                .unwrap_or_else(|e| e.into_inner())
                .release_if_idle()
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
        let (lines, reread) =
            self.recognize_with_stats(&shot.bgra, shot.width, shot.height, |x, y| {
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
            reread,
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
        self.recognize_with_stats(bgra, width, height, skip)
            .map(|(lines, _)| lines)
    }

    /// Same as [`Self::recognize`], also returning per-frame ONNX re-read statistics.
    pub fn recognize_with_stats(
        &self,
        bgra: &[u8],
        width: i32,
        height: i32,
        skip: impl Fn(f32, f32) -> bool,
    ) -> Option<(Vec<RecognizedLine>, FrameRereadStats)> {
        let max = self.engine_limit();
        if width <= 0 || height <= 0 || width > max || height > max {
            return None;
        }
        if let Some(lock) = self.onnx.as_ref() {
            lock.lock().unwrap_or_else(|e| e.into_inner()).begin_frame();
        }
        let result = recognize_bgra(&self.engine, bgra, width, height)?;
        let model_ready = self.has_onnx_model();
        let has_en = self.english_engine.is_some();
        let mut out = Vec::new();
        for line in result.Lines().ok()? {
            let Ok(text) = line.Text() else { continue };
            // Union of the word rectangles, rounded outwards to preserve full bounds.
            let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
            let mut raw_words: Vec<(String, f32, f32, f32)> = Vec::new();
            if let Ok(words) = line.Words() {
                for word in words {
                    if let Ok(r) = word.BoundingRect() {
                        x0 = x0.min(r.X);
                        y0 = y0.min(r.Y);
                        x1 = x1.max(r.X + r.Width);
                        y1 = y1.max(r.Y + r.Height);
                        if let Ok(word_text) = word.Text() {
                            raw_words.push((word_text.to_string(), r.X, r.X + r.Width, r.Height));
                        }
                    }
                }
            }
            let assembled = if raw_words.is_empty() {
                clean_ocr_line(&text.to_string())
            } else {
                let boxes: Vec<OcrWordBox<'_>> = raw_words
                    .iter()
                    .map(|(word_text, left, right, h)| OcrWordBox {
                        text: word_text.as_str(),
                        left: *left,
                        right: *right,
                        height: *h,
                    })
                    .collect();
                assemble_ocr_words(&boxes)
            };
            if let Some(pass1_text) = assembled {
                let mut clean = pass1_text.clone();
                let excluded = x0 <= x1 && skip((x0 + x1) / 2.0, (y0 + y1) / 2.0);
                let bounds = (x0 < x1 && y0 < y1)
                    .then(|| (x0.floor() as i32, y0.floor() as i32, x1.ceil() as i32, y1.ceil() as i32));
                if !excluded {
                    if let Some(rect) = bounds {
                        // Keep pass-1 `bounds` in original image coordinates so layout never drifts.
                        match choose_reread_path(&clean, model_ready, has_en) {
                            LineRereadPath::OnnxModel => {
                                let reread_res = self.onnx.as_ref().map_or(
                                    OnnxLineResult::Unavailable,
                                    |lock| {
                                        lock.lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .recognize_line(&clean, bgra, width, height, rect)
                                    },
                                );
                                match reread_res {
                                    OnnxLineResult::Recognized(better) => clean = better,
                                    OnnxLineResult::Anomalous => {}
                                    OnnxLineResult::Unavailable => {
                                        if is_latin_dominant_line(&clean) {
                                            if let Some(en_engine) = self.english_engine.as_ref() {
                                                if let Some(better) = re_recognize_english_line(
                                                    en_engine, bgra, width, height, rect, max,
                                                ).filter(|text| valid_reread(&pass1_text, text)) {
                                                    clean = better;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            LineRereadPath::WindowsEnglishFallback => {
                                if let Some(en_engine) = self.english_engine.as_ref() {
                                    if let Some(better) = re_recognize_english_line(
                                        en_engine, bgra, width, height, rect, max,
                                    ).filter(|text| valid_reread(&pass1_text, text)) {
                                        clean = better;
                                    }
                                }
                            }
                            LineRereadPath::KeepPass1 => {}
                        }
                    }
                }
                out.push((RecognizedLine { text: clean, pass1_text, bounds }, excluded));
            }
        }
        let reread = self.onnx.as_ref().map_or_else(FrameRereadStats::default, |lock| {
            lock.lock().unwrap_or_else(|e| e.into_inner()).finish_frame()
        });
        // A boundary in an excluded box still applies to the whole read.
        mask_ocr_frame(out.iter_mut().map(|(line, _)| line));
        let lines = out
            .into_iter()
            .filter_map(|(line, excluded)| (!excluded).then_some(line))
            .collect();
        Some((lines, reread))
    }

    fn engine_limit(&self) -> i32 {
        OcrEngine::MaxImageDimension()
            .map(|d| d as i32)
            .unwrap_or(10_000)
    }
}

fn recognize_bgra(
    engine: &OcrEngine,
    bgra: &[u8],
    width: i32,
    height: i32,
) -> Option<windows::Media::Ocr::OcrResult> {
    let writer = DataWriter::new().ok()?;
    writer.WriteBytes(bgra).ok()?;
    let buffer = writer.DetachBuffer().ok()?;
    let bitmap =
        SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, width, height)
            .ok()?;
    engine.RecognizeAsync(&bitmap).ok()?.get().ok()
}

/// Crop one Latin-dominant line from the original BGRA buffer with border-matched padding and
/// optional 2x bilinear upscale, then re-read it with an installed English recognizer.
fn re_recognize_english_line(
    en_engine: &OcrEngine,
    src_bgra: &[u8],
    src_w: i32,
    src_h: i32,
    rect: ScreenRect,
    max_dim: i32,
) -> Option<String> {
    let (crop_bgra, crop_w, crop_h) =
        crop_and_scale_line(src_bgra, src_w, src_h, rect, max_dim)?;
    let result = recognize_bgra(en_engine, &crop_bgra, crop_w, crop_h)?;
    let mut parts: Vec<(f32, String)> = Vec::new();
    for line in result.Lines().ok()? {
        let Ok(text) = line.Text() else { continue };
        let Some(clean) = clean_ocr_line(&text.to_string()) else {
            continue;
        };
        let mut left = f32::MAX;
        if let Ok(words) = line.Words() {
            for word in words {
                if let Ok(r) = word.BoundingRect() {
                    left = left.min(r.X);
                }
            }
        }
        parts.push((if left.is_finite() { left } else { 0.0 }, clean));
    }
    if parts.is_empty() {
        return None;
    }
    parts.sort_by(|a, b| a.0.total_cmp(&b.0));
    let combined = parts
        .into_iter()
        .map(|(_, text)| text)
        .collect::<Vec<_>>()
        .join(" ");
    clean_ocr_line(&combined)
}

fn crop_and_scale_line(
    src_bgra: &[u8],
    src_w: i32,
    src_h: i32,
    rect: ScreenRect,
    max_dim: i32,
) -> Option<(Vec<u8>, i32, i32)> {
    if src_w <= 0 || src_h <= 0 || src_bgra.len() < (src_w as usize) * (src_h as usize) * 4 {
        return None;
    }
    let line_h = (rect.3 - rect.1).max(1);
    let margin = (line_h / 3).clamp(4, 12);
    let x0 = (rect.0 - margin).clamp(0, src_w - 1);
    let y0 = (rect.1 - margin).clamp(0, src_h - 1);
    let x1 = (rect.2 + margin).clamp(x0 + 1, src_w);
    let y1 = (rect.3 + margin).clamp(y0 + 1, src_h);
    let cw = (x1 - x0) as usize;
    let ch = (y1 - y0) as usize;

    let mut scale = if (y1 - y0) < 48 { 2 } else { 1 };
    let mut pad = ((y1 - y0) * scale / 2).clamp(12, 40);
    if (cw as i32) * scale + pad * 2 > max_dim || (ch as i32) * scale + pad * 2 > max_dim {
        scale = 1;
        pad = 12;
        if (cw as i32) + pad * 2 > max_dim || (ch as i32) + pad * 2 > max_dim {
            return None;
        }
    }

    // Average top and bottom crop edges so padding seamlessly matches the bubble or window colour.
    let (mut sum_b, mut sum_g, mut sum_r, mut count) = (0u64, 0u64, 0u64, 0u64);
    for x in x0..x1 {
        for y in [y0, y1 - 1] {
            let idx = ((y as usize) * (src_w as usize) + (x as usize)) * 4;
            sum_b += u64::from(src_bgra[idx]);
            sum_g += u64::from(src_bgra[idx + 1]);
            sum_r += u64::from(src_bgra[idx + 2]);
            count += 1;
        }
    }
    let bg_b = (sum_b / count.max(1)) as u8;
    let bg_g = (sum_g / count.max(1)) as u8;
    let bg_r = (sum_r / count.max(1)) as u8;

    let sw = cw * (scale as usize);
    let sh = ch * (scale as usize);
    let pad_u = pad as usize;
    let out_w = sw + pad_u * 2;
    let out_h = sh + pad_u * 2;
    let mut bgra = vec![255u8; out_w * out_h * 4];
    for px in bgra.chunks_exact_mut(4) {
        px[0] = bg_b;
        px[1] = bg_g;
        px[2] = bg_r;
        px[3] = 255;
    }

    if scale == 1 {
        for dy in 0..ch {
            let src_row = ((y0 as usize + dy) * (src_w as usize) + (x0 as usize)) * 4;
            let dst_row = ((dy + pad_u) * out_w + pad_u) * 4;
            bgra[dst_row..dst_row + cw * 4].copy_from_slice(&src_bgra[src_row..src_row + cw * 4]);
        }
    } else {
        let sample = |fx: i32, fy: i32| -> [f32; 3] {
            let sx = (x0 + fx.clamp(0, cw as i32 - 1)) as usize;
            let sy = (y0 + fy.clamp(0, ch as i32 - 1)) as usize;
            let idx = (sy * (src_w as usize) + sx) * 4;
            [
                f32::from(src_bgra[idx]),
                f32::from(src_bgra[idx + 1]),
                f32::from(src_bgra[idx + 2]),
            ]
        };
        let inv_s = 1.0 / (scale as f32);
        for dy in 0..sh {
            let sy_f = (dy as f32 + 0.5) * inv_s - 0.5;
            let sy0 = sy_f.floor() as i32;
            let fy = sy_f - sy0 as f32;
            for dx in 0..sw {
                let sx_f = (dx as f32 + 0.5) * inv_s - 0.5;
                let sx0 = sx_f.floor() as i32;
                let fx = sx_f - sx0 as f32;
                let p00 = sample(sx0, sy0);
                let p10 = sample(sx0 + 1, sy0);
                let p01 = sample(sx0, sy0 + 1);
                let p11 = sample(sx0 + 1, sy0 + 1);
                let dst_idx = ((dy + pad_u) * out_w + (dx + pad_u)) * 4;
                for k in 0..3 {
                    let top = p00[k] * (1.0 - fx) + p10[k] * fx;
                    let bot = p01[k] * (1.0 - fx) + p11[k] * fx;
                    bgra[dst_idx + k] = (top * (1.0 - fy) + bot * fy).clamp(0.0, 255.0) as u8;
                }
                bgra[dst_idx + 3] = 255;
            }
        }
    }
    Some((bgra, out_w as i32, out_h as i32))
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

    #[test]
    fn crop_and_scale_line_pads_with_background_and_scales_small_lines() {
        // 100x60 flat WeChat green (#95EC69 -> BGRA 105, 236, 149, 255) image.
        let mut bgra = vec![0u8; 100 * 60 * 4];
        for px in bgra.chunks_exact_mut(4) {
            px[0] = 105;
            px[1] = 236;
            px[2] = 149;
            px[3] = 255;
        }
        let (out, w, h) =
            crop_and_scale_line(&bgra, 100, 60, (20, 20, 80, 40), 4096).expect("crop");
        assert!(w > 120 && h > 40, "small line should be upscaled 2x + padded");
        assert_eq!(out.len(), (w as usize) * (h as usize) * 4);
        assert_eq!(&out[0..4], &[105, 236, 149, 255]);
    }

    #[test]
    #[ignore = "needs installed Windows OCR language pack"]
    fn win32_ocr_reads_english_on_wechat_green_bubble() {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::COLORREF;
        use windows::Win32::Graphics::Gdi::{
            CreateFontW, CreateSolidBrush, FillRect, SetBkMode, SetTextColor, TextOutW,
            CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, FF_DONTCARE,
            FW_NORMAL, OUT_DEFAULT_PRECIS, TRANSPARENT,
        };

        let sample = "The quick brown fox jumps over the lazy dog";
        let width = 800;
        let height = 100;
        let bgra = unsafe {
            let screen = ScreenDc(GetDC(None));
            assert!(!screen.0.is_invalid());
            let dc = CompatDc(CreateCompatibleDC(screen.0));
            assert!(!dc.0.is_invalid());

            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let bmp = OwnedBitmap(
                CreateDIBSection(dc.0, &info, DIB_RGB_COLORS, &mut bits, None, 0).unwrap(),
            );
            let _sel_bmp = SelectedObj {
                dc: dc.0,
                prev: SelectObject(dc.0, bmp.0),
            };

            // WeChat own-bubble green (#95EC69 -> RGB 149, 236, 105).
            let green = CreateSolidBrush(COLORREF(149 | (236 << 8) | (105 << 16)));
            let full = RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            let _ = FillRect(dc.0, &full, green);
            let _ = DeleteObject(green);

            let face_w: Vec<u16> = OsStr::new("Microsoft YaHei")
                .encode_wide()
                .chain([0])
                .collect();
            let hfont = CreateFontW(
                -21,
                0,
                0,
                0,
                FW_NORMAL.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET.0 as u32,
                OUT_DEFAULT_PRECIS.0 as u32,
                CLIP_DEFAULT_PRECIS.0 as u32,
                CLEARTYPE_QUALITY.0 as u32,
                (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
                PCWSTR(face_w.as_ptr()),
            );
            let _sel_font = SelectedObj {
                dc: dc.0,
                prev: SelectObject(dc.0, hfont),
            };
            SetBkMode(dc.0, TRANSPARENT);
            SetTextColor(dc.0, COLORREF(0x00_18_18_18));

            let text_w: Vec<u16> = OsStr::new(sample).encode_wide().collect();
            let _ = TextOutW(dc.0, 32, 36, &text_w);
            let _ = GdiFlush();

            let len = (width as usize) * (height as usize) * 4;
            let mut out = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
            for px in out.chunks_exact_mut(4) {
                px[3] = 255;
            }
            drop(_sel_font);
            let _ = DeleteObject(hfont);
            out
        };

        let reader = OcrReader::new().expect("Windows OCR recognizer must be installed");
        let lines = reader
            .recognize(&bgra, width, height, |_, _| false)
            .expect("recognize green-bubble English line");
        assert_eq!(lines.len(), 1, "expected one recognized line, got {lines:?}");

        // Bounds must stay in original image coordinates (not shifted by any scaled crop).
        let (x0, y0, x1, y1) = lines[0].bounds.expect("line bounds");
        assert!((24..=48).contains(&x0), "unexpected left bound {x0}");
        assert!((30..=48).contains(&y0), "unexpected top bound {y0}");
        assert!(x1 > 300 && x1 < width, "unexpected right bound {x1}");
        assert!(y1 > y0 && y1 < height, "unexpected bottom bound {y1}");

        if reader.language == OcrLanguage::English || reader.has_english_engine() {
            assert_eq!(lines[0].text, sample);
        } else {
            // With only zh-Hans-CN installed (default on Chinese Windows), word-gap assembly
            // repairs the mid-word splits (`b rown` -> `brown`, `ove r` -> `over`), while
            // Windows.Media.Ocr zh-Hans-CN still merges `fox jumps` into one OcrWord (`foxjumps`).
            assert_eq!(
                lines[0].text,
                "The quick brown foxjumps over the lazy dog"
            );
        }
    }

    #[test]
    #[ignore = "needs Windows OCR language pack, onnxruntime.dll (TACIT_SHERPA_DIR), and PP-OCRv6_small model (TACIT_OCR_MODEL_DIR)"]
    fn win32_hybrid_ocr_rereads_english_and_mixed_lines_with_onnx_model() {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::COLORREF;
        use windows::Win32::Graphics::Gdi::{
            CreateFontW, CreateSolidBrush, FillRect, SetBkMode, SetTextColor, TextOutW,
            CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, FF_DONTCARE,
            FW_NORMAL, OUT_DEFAULT_PRECIS, TRANSPARENT,
        };

        let model_dir = std::env::var_os("TACIT_OCR_MODEL_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| ocr_models_dir(&crate::config::AppPaths::resolve().data_dir));
        assert!(
            super::super::models::models_ready_in_dir(&model_dir),
            "OCR model files missing in {}",
            model_dir.display()
        );

        let expected = [
            "git checkout -b t3/windows-ocr-v6 origin/main",
            "step-by-step low-latency cross-platform build",
            "今天把 PP-OCRv6_small 接进 Windows 截图识字了",
            "明天上午十点在会议室讨论下周的排期安排",
        ];
        let width = 960;
        let height = 260;
        let bgra = unsafe {
            let screen = ScreenDc(GetDC(None));
            assert!(!screen.0.is_invalid());
            let dc = CompatDc(CreateCompatibleDC(screen.0));
            assert!(!dc.0.is_invalid());

            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let bmp = OwnedBitmap(
                CreateDIBSection(dc.0, &info, DIB_RGB_COLORS, &mut bits, None, 0).unwrap(),
            );
            let _sel_bmp = SelectedObj {
                dc: dc.0,
                prev: SelectObject(dc.0, bmp.0),
            };

            let white = CreateSolidBrush(COLORREF(0x00_FF_FF_FF));
            let full = RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            let _ = FillRect(dc.0, &full, white);
            let _ = DeleteObject(white);

            let face_w: Vec<u16> = OsStr::new("Microsoft YaHei")
                .encode_wide()
                .chain([0])
                .collect();
            let hfont = CreateFontW(
                -24,
                0,
                0,
                0,
                FW_NORMAL.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET.0 as u32,
                OUT_DEFAULT_PRECIS.0 as u32,
                CLIP_DEFAULT_PRECIS.0 as u32,
                CLEARTYPE_QUALITY.0 as u32,
                (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
                PCWSTR(face_w.as_ptr()),
            );
            let _sel_font = SelectedObj {
                dc: dc.0,
                prev: SelectObject(dc.0, hfont),
            };
            SetBkMode(dc.0, TRANSPARENT);
            SetTextColor(dc.0, COLORREF(0x00_18_18_18));

            for (i, line) in expected.iter().enumerate() {
                let text_w: Vec<u16> = OsStr::new(line).encode_wide().collect();
                let _ = TextOutW(dc.0, 32, 24 + (i as i32) * 56, &text_w);
            }
            let _ = GdiFlush();

            let len = (width as usize) * (height as usize) * 4;
            let mut out = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
            for px in out.chunks_exact_mut(4) {
                px[3] = 255;
            }
            drop(_sel_font);
            let _ = DeleteObject(hfont);
            out
        };

        let reader = OcrReader::with_model_dir(Some(model_dir))
            .expect("Windows OCR recognizer must be installed");
        let (lines, stats1) = reader
            .recognize_with_stats(&bgra, width, height, |_, _| false)
            .expect("hybrid recognize");
        assert_eq!(lines.len(), expected.len(), "got lines: {lines:?}");
        for (idx, (line, exp)) in lines.iter().zip(expected.iter()).enumerate() {
            assert_eq!(line.text, *exp, "line {idx} mismatch");
            let (x0, y0, x1, y1) = line.bounds.expect("bounds preserved");
            assert!(x0 >= 20 && x1 > x0 && x1 < width);
            assert!(y0 >= 10 && y1 > y0 && y1 < height);
        }
        // Only the 3 lines with ASCII letters should invoke ONNX; the pure Chinese line stays pass-1.
        assert_eq!(stats1.inferred, 3, "expected 3 ONNX inferences: {stats1:?}");
        assert_eq!(stats1.cache_hits, 0);
        assert!(stats1.session_loaded);

        // Second identical frame must reuse the line cache with 0 ONNX inferences.
        let (lines2, stats2) = reader
            .recognize_with_stats(&bgra, width, height, |_, _| false)
            .expect("cached recognize");
        assert_eq!(
            lines2.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(),
            expected
        );
        assert_eq!(stats2.inferred, 0, "expected cache hits: {stats2:?}");
        assert_eq!(stats2.cache_hits, 3);
    }
}
