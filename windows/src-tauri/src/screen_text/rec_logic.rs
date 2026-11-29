//! Pure-Rust logic for the PP-OCRv6_small hybrid line recognizer:
//! - routing (which Windows OCR lines get re-read by the ONNX model vs en-US fallback vs pass-1)
//! - YAML `character_dict` parsing (without an extra YAML crate) + CTC vocabulary assembly
//! - line cropping, BGR separable bilinear resize (height 48, right-padded to width <= 3200), and
//!   `[-1, 1]` CHW normalization
//! - CTC greedy decoding and anomaly filtering
//! - bounded LRU line cache keyed by `(pass1_text, bounds_width, bounds_height, crop_hash)`

use super::logic::{is_han, is_latin_dominant_line, ScreenRect};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

pub const REC_HEIGHT: usize = 48;
pub const REC_BASE_WIDTH: usize = 320;
pub const REC_MAX_WIDTH: usize = 3200;
pub const DEFAULT_CACHE_CAPACITY: usize = 256;

#[derive(Debug, Clone)]
pub struct RecognizedLine {
    pub text: String,
    pub pass1_text: String,
    /// Union of the word bounds in OCR image pixels, in left/top/right/bottom order.
    /// A recognizer result without usable word geometry can still be used as screen text.
    pub bounds: Option<ScreenRect>,
}

/// Redact both versions before either can be passed to layout or record production.
#[cfg(any(windows, test))]
pub(crate) fn mask_ocr_frame<'a>(lines: impl Iterator<Item = &'a mut RecognizedLine>) {
    use crate::redaction::read_has_private_key;
    let lines: Vec<_> = lines.collect();
    if read_has_private_key(lines.iter().flat_map(|line| {
        [line.pass1_text.as_str(), line.text.as_str()]
    })) {
        for line in lines {
            (line.pass1_text, line.text) = mask_ocr_versions(&line.pass1_text, &line.text);
        }
    }
}

pub(crate) fn mask_ocr_versions(pass1: &str, best: &str) -> (String, String) {
    use crate::redaction::{mask_private_key_text, PRIVATE_KEY_PLACEHOLDER};
    let pass1 = mask_private_key_text(pass1);
    let best = if pass1 == PRIVATE_KEY_PLACEHOLDER {
        pass1.clone()
    } else {
        mask_private_key_text(best)
    };
    (pass1, best)
}

/// Bound the second pass independently of Windows OCR. A call already inside an OCR engine
/// may run past the deadline, but the remaining lines keep their first-pass text.
#[cfg(windows)]
pub(super) const REREAD_BUDGET: std::time::Duration = std::time::Duration::from_secs(3);

#[cfg(any(windows, test))]
pub(super) fn reread_lines<'a>(
    lines: impl Iterator<Item = &'a mut RecognizedLine>,
    deadline: std::time::Instant,
    cancelled: Option<&std::sync::atomic::AtomicBool>,
    mut recognize: impl FnMut(&RecognizedLine) -> Option<String>,
) {
    use std::sync::atomic::Ordering;
    for line in lines {
        if cancelled.is_some_and(|flag| flag.load(Ordering::Relaxed))
            || std::time::Instant::now() >= deadline
        {
            break;
        }
        if let Some(text) = recognize(line) {
            line.text = text;
        }
    }
}

/// Any line containing at least one ASCII letter is routed to the PP-OCRv6_small recognition model
/// when available. Unlike `is_latin_dominant_line`, this catches mixed Chinese-English lines as
/// well as English lines where Windows `zh-Hans-CN` OCR misread `-` as `一` or `l` as `丨`.
pub fn should_reread_with_model(text: &str) -> bool {
    text.bytes().any(|b| b.is_ascii_alphabetic())
}

/// Priority path selected for a single non-excluded pass-1 OCR line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineRereadPath {
    /// PP-OCRv6_small ONNX model is available and the line contains an ASCII letter.
    OnnxModel,
    /// ONNX model is unavailable, an installed Windows `en-US` recognizer is present, and the line
    /// is Latin-dominant (existing 35f4d24e fallback).
    WindowsEnglishFallback,
    /// Keep the pass-1 word-gap assembled text (pure Chinese line, or neither model nor en-US).
    KeepPass1,
}

pub fn choose_reread_path(
    pass1_text: &str,
    model_available: bool,
    english_engine_available: bool,
) -> LineRereadPath {
    if model_available {
        if should_reread_with_model(pass1_text) {
            LineRereadPath::OnnxModel
        } else {
            LineRereadPath::KeepPass1
        }
    } else if english_engine_available && is_latin_dominant_line(pass1_text) {
        LineRereadPath::WindowsEnglishFallback
    } else {
        LineRereadPath::KeepPass1
    }
}

/// Parse `PostProcess.character_dict` from a PaddleX `inference.yml` file.
///
/// Handles unquoted entries (preserving non-ASCII whitespace such as U+3000 ideographic space),
/// single-quoted YAML scalars (`''` -> `'`), and double-quoted YAML scalars with standard escape
/// sequences (`\\`, `\"`, `\t`, `\n`, `\uHHHH`, `\xHH`, etc.).
pub fn parse_character_dict(yml: &str) -> Result<Vec<String>, String> {
    let mut lines = yml.lines();
    let is_block_key = |text: &str, name: &str| {
        text.strip_prefix(name)
            .map(|tail| tail.trim_matches([' ', '\t']))
            .is_some_and(|tail| tail.is_empty() || tail.starts_with('#'))
    };
    let is_ignorable = |text: &str| {
        let text = text.trim_matches([' ', '\t']);
        text.is_empty() || text.starts_with('#')
    };

    let mut key_indent = None;
    if lines.by_ref().any(|line| is_block_key(line, "PostProcess:")) {
        let mut child_indent = None;
        for line in lines.by_ref().filter(|line| !is_ignorable(line)) {
            let indent = leading_ascii_spaces(line);
            if indent == 0 {
                break;
            }
            let child_indent = child_indent.get_or_insert(indent);
            if indent == *child_indent && is_block_key(&line[indent..], "character_dict:") {
                key_indent = Some(indent);
                break;
            }
        }
    }

    let Some(key_indent) = key_indent else {
        return Err("missing PostProcess.character_dict in inference.yml".to_string());
    };

    let mut chars = Vec::new();
    for (offset, raw_line) in lines.enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let indent = leading_ascii_spaces(line);
        let rest = &line[indent..];
        if is_ignorable(rest) {
            continue;
        }
        if indent < key_indent {
            break;
        }
        let item = if let Some(after) = rest.strip_prefix("- ") {
            after
        } else if rest == "-" {
            ""
        } else if indent == key_indent {
            break;
        } else {
            return Err(format!(
                "unexpected line inside character_dict (offset {offset}): {rest}"
            ));
        };
        if is_ignorable(item) {
            return Err(format!("missing character_dict value at offset {offset}"));
        }
        let parsed = parse_yaml_scalar(item)
            .map_err(|e| format!("invalid character_dict entry at offset {offset}: {e}"))?;
        chars.push(parsed);
    }

    if chars.is_empty() {
        return Err("character_dict in inference.yml is empty".to_string());
    }
    Ok(chars)
}

/// Build the PaddleX `CTCLabelDecode(use_space_char=True)` vocabulary:
/// `["blank"] + character_dict + [" "]`.
pub fn build_ctc_vocab(character_dict: Vec<String>) -> Vec<String> {
    let mut vocab = Vec::with_capacity(character_dict.len() + 2);
    vocab.push("blank".to_string());
    vocab.extend(character_dict);
    vocab.push(" ".to_string());
    vocab
}

pub fn parse_ctc_vocab(yml: &str) -> Result<Vec<String>, String> {
    Ok(build_ctc_vocab(parse_character_dict(yml)?))
}

#[cfg(any(windows, test))]
pub(super) fn validate_ctc_classes(vocab_len: usize, output_shape: &[i64]) -> Result<(), String> {
    // The vocabulary already includes the blank and the appended space.
    let [_, _, classes] = output_shape else {
        return Err(format!("unexpected CTC output shape: {output_shape:?}"));
    };
    // A dynamic class axis (-1) is checked per inference by `ctc_decode` instead.
    if *classes >= 0 && usize::try_from(*classes).ok() != Some(vocab_len) {
        return Err(format!("CTC output has {classes} classes, expected {vocab_len}"));
    }
    Ok(())
}

/// `canonicalize` on Windows returns a verbatim `\\?\C:\...` path; `LoadLibraryExW` with
/// `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR` is not documented to accept it, so a plain drive path is
/// passed instead. UNC (`\\?\UNC\...`) and other verbatim forms are left unchanged.
#[cfg(any(windows, test))]
pub(super) fn strip_verbatim_prefix(path: std::path::PathBuf) -> std::path::PathBuf {
    let Some(text) = path.to_str() else { return path };
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => std::path::PathBuf::from(rest),
        _ => path,
    }
}

fn leading_ascii_spaces(s: &str) -> usize {
    s.bytes().take_while(|&b| b == b' ').count()
}

fn parse_yaml_scalar(raw: &str) -> Result<String, String> {
    let s = raw.trim_start_matches([' ', '\t']);
    if let Some(after_quote) = s.strip_prefix('\'') {
        let mut out = String::new();
        let mut chars = after_quote.chars().peekable();
        let mut closed = false;
        while let Some(c) = chars.next() {
            if c == '\'' {
                if chars.peek() == Some(&'\'') {
                    chars.next();
                    out.push('\'');
                } else {
                    closed = true;
                    break;
                }
            } else {
                out.push(c);
            }
        }
        if !closed {
            return Err("unterminated single-quoted scalar".to_string());
        }
        let remainder: String = chars.collect();
        let rem = remainder.trim_matches([' ', '\t']);
        if !rem.is_empty() && !rem.starts_with('#') {
            return Err(format!("trailing characters after single-quoted scalar: {rem}"));
        }
        return Ok(out);
    }

    if let Some(after_quote) = s.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = after_quote.chars();
        let mut closed = false;
        while let Some(c) = chars.next() {
            if c == '"' {
                closed = true;
                break;
            }
            if c == '\\' {
                let esc = chars
                    .next()
                    .ok_or_else(|| "unterminated escape in double-quoted scalar".to_string())?;
                match esc {
                    '\\' => out.push('\\'),
                    '"' => out.push('"'),
                    '/' => out.push('/'),
                    '0' => out.push('\0'),
                    'a' => out.push('\u{0007}'),
                    'b' => out.push('\u{0008}'),
                    't' | '\t' => out.push('\t'),
                    'n' => out.push('\n'),
                    'v' => out.push('\u{000B}'),
                    'f' => out.push('\u{000C}'),
                    'r' => out.push('\r'),
                    'e' => out.push('\u{001B}'),
                    ' ' => out.push(' '),
                    'N' => out.push('\u{0085}'),
                    '_' => out.push('\u{00A0}'),
                    'L' => out.push('\u{2028}'),
                    'P' => out.push('\u{2029}'),
                    'x' => out.push(parse_hex_escape(&mut chars, 2)?),
                    'u' => out.push(parse_hex_escape(&mut chars, 4)?),
                    'U' => out.push(parse_hex_escape(&mut chars, 8)?),
                    other => return Err(format!("unknown escape \\{other}")),
                }
            } else {
                out.push(c);
            }
        }
        if !closed {
            return Err("unterminated double-quoted scalar".to_string());
        }
        let remainder: String = chars.collect();
        let rem = remainder.trim_matches([' ', '\t']);
        if !rem.is_empty() && !rem.starts_with('#') {
            return Err(format!("trailing characters after double-quoted scalar: {rem}"));
        }
        return Ok(out);
    }

    // Unquoted scalar: strip an inline comment only when preceded by ASCII whitespace, and trim
    // only ASCII spaces/tabs so Unicode whitespace tokens such as U+3000 remain intact.
    let without_comment = strip_inline_comment(s);
    let trimmed = without_comment.trim_end_matches([' ', '\t']);
    Ok(trimmed.to_string())
}

fn parse_hex_escape(chars: &mut std::str::Chars<'_>, digits: usize) -> Result<char, String> {
    let mut hex = String::with_capacity(digits);
    for _ in 0..digits {
        let ch = chars
            .next()
            .ok_or_else(|| format!("incomplete \\x/\\u/\\U escape (expected {digits} hex digits)"))?;
        hex.push(ch);
    }
    let code = u32::from_str_radix(&hex, 16)
        .map_err(|_| format!("invalid hex escape sequence: {hex}"))?;
    char::from_u32(code).ok_or_else(|| format!("invalid Unicode scalar value: U+{code:X}"))
}

fn strip_inline_comment(s: &str) -> &str {
    let bytes = s.as_bytes();
    for i in 1..bytes.len() {
        if bytes[i] == b'#' && (bytes[i - 1] == b' ' || bytes[i - 1] == b'\t') {
            return &s[..i];
        }
    }
    s
}

/// Crop rectangle matching the benchmark and `ocr.rs::crop_and_scale_line`:
/// `margin = clamp(line_h / 3, 4, 12)`.
pub fn line_crop_bounds(src_w: i32, src_h: i32, rect: ScreenRect) -> Option<(usize, usize, usize, usize)> {
    if src_w <= 0 || src_h <= 0 || rect.2 <= rect.0 || rect.3 <= rect.1 {
        return None;
    }
    let line_h = (rect.3 - rect.1).max(1);
    let margin = (line_h / 3).clamp(4, 12);
    let x0 = (rect.0 - margin).clamp(0, src_w - 1);
    let y0 = (rect.1 - margin).clamp(0, src_h - 1);
    let x1 = (rect.2 + margin).clamp(x0 + 1, src_w);
    let y1 = (rect.3 + margin).clamp(y0 + 1, src_h);
    Some((x0 as usize, y0 as usize, x1 as usize, y1 as usize))
}

/// Compute `(resized_w, target_w)` matching PaddleX `RecResizeImg` / `OCRReisizeNormImg`:
/// height = 48, `target_w = min(3200, int(48 * max(320/48, w/h)))`, right-padded with 0.
pub fn compute_rec_widths(crop_w: usize, crop_h: usize) -> Option<(usize, usize)> {
    if crop_w == 0 || crop_h == 0 {
        return None;
    }
    let ratio = crop_w as f64 / crop_h as f64;
    let max_wh_ratio = (REC_BASE_WIDTH as f64 / REC_HEIGHT as f64).max(ratio);
    let raw_target_w = (REC_HEIGHT as f64 * max_wh_ratio) as usize;
    if raw_target_w > REC_MAX_WIDTH {
        Some((REC_MAX_WIDTH, REC_MAX_WIDTH))
    } else {
        let target_w = raw_target_w.max(REC_BASE_WIDTH);
        let resized_w = ((REC_HEIGHT as f64 * ratio).ceil() as usize)
            .min(target_w)
            .max(1);
        Some((resized_w, target_w))
    }
}

struct ResampleCoeffs {
    start: usize,
    weights: Vec<f32>,
}

/// Precompute 1D triangle (PIL `Resampling.BILINEAR`) resampling weights.
fn triangle_coeffs(src_len: usize, dst_len: usize) -> Vec<ResampleCoeffs> {
    let scale = src_len as f64 / dst_len as f64;
    let filter_scale = scale.max(1.0);
    let support = filter_scale;
    let mut out = Vec::with_capacity(dst_len);
    for dst in 0..dst_len {
        let center = (dst as f64 + 0.5) * scale;
        let xmin = (center - support).floor().max(0.0) as usize;
        let xmax = (center + support).ceil().min(src_len as f64) as usize;
        let mut weights = Vec::with_capacity(xmax.saturating_sub(xmin).max(1));
        let mut sum = 0.0_f64;
        for src in xmin..xmax {
            let d = ((src as f64 + 0.5) - center).abs() / filter_scale;
            let w = (1.0 - d).max(0.0);
            weights.push(w as f32);
            sum += w;
        }
        if sum > 0.0 {
            let inv = (1.0 / sum) as f32;
            for w in &mut weights {
                *w *= inv;
            }
            out.push(ResampleCoeffs {
                start: xmin,
                weights,
            });
        } else {
            let nearest = (center as usize).min(src_len - 1);
            out.push(ResampleCoeffs {
                start: nearest,
                weights: vec![1.0],
            });
        }
    }
    out
}

/// Hash the same padded crop used by preprocessing, excluding pixels outside the crop.
pub fn line_crop_hash(bgra: &[u8], width: i32, height: i32, rect: ScreenRect) -> Option<u64> {
    let (x0, y0, x1, y1) = line_crop_bounds(width, height, rect)?;
    let stride = (width as usize).checked_mul(4)?;
    let mut hasher = DefaultHasher::new();
    (x1 - x0, y1 - y0).hash(&mut hasher);
    for y in y0..y1 {
        let row = y.checked_mul(stride)?;
        hasher.write(bgra.get(row + x0 * 4..row + x1 * 4)?);
    }
    Some(hasher.finish())
}

/// Crop a single line from a top-down BGRA image and produce a `[1, 3, 48, target_w]` CHW `f32`
/// tensor in **BGR** channel order, normalized to `[-1.0, 1.0]` and right-padded with `0.0`.
///
/// Returns `(chw_tensor, target_w, resized_w)`.
pub fn preprocess_line_bgra(
    src_bgra: &[u8],
    src_w: i32,
    src_h: i32,
    rect: ScreenRect,
) -> Option<(Vec<f32>, usize, usize)> {
    let (x0, y0, x1, y1) = line_crop_bounds(src_w, src_h, rect)?;
    let expected_len = (src_w as usize).checked_mul(src_h as usize)?.checked_mul(4)?;
    if src_bgra.len() < expected_len {
        return None;
    }
    let cw = x1 - x0;
    let ch = y1 - y0;
    let (resized_w, target_w) = compute_rec_widths(cw, ch)?;

    // Horizontal pass: BGRA crop (cw x ch) -> BGR f32 (resized_w x ch).
    let x_coeffs = triangle_coeffs(cw, resized_w);
    let mut horiz = vec![0.0_f32; ch * resized_w * 3];
    let stride = src_w as usize;
    for sy in 0..ch {
        let src_row_base = (y0 + sy) * stride + x0;
        let dst_row_base = sy * resized_w * 3;
        for (dx, coeff) in x_coeffs.iter().enumerate() {
            let (mut b, mut g, mut r) = (0.0_f32, 0.0_f32, 0.0_f32);
            for (k, &w) in coeff.weights.iter().enumerate() {
                if w == 0.0 {
                    continue;
                }
                let px = (src_row_base + coeff.start + k) * 4;
                b += f32::from(src_bgra[px]) * w;
                g += f32::from(src_bgra[px + 1]) * w;
                r += f32::from(src_bgra[px + 2]) * w;
            }
            let out_idx = dst_row_base + dx * 3;
            horiz[out_idx] = b;
            horiz[out_idx + 1] = g;
            horiz[out_idx + 2] = r;
        }
    }

    // Vertical pass: (resized_w x ch) -> CHW [3, 48, target_w], normalized to [-1, 1], right pad 0.
    let y_coeffs = triangle_coeffs(ch, REC_HEIGHT);
    let plane = REC_HEIGHT * target_w;
    let mut tensor = vec![0.0_f32; 3 * plane];
    let scale_norm = 2.0_f32 / 255.0_f32;
    for (dy, coeff) in y_coeffs.iter().enumerate() {
        let row_offset = dy * target_w;
        for dx in 0..resized_w {
            let (mut b, mut g, mut r) = (0.0_f32, 0.0_f32, 0.0_f32);
            for (k, &w) in coeff.weights.iter().enumerate() {
                if w == 0.0 {
                    continue;
                }
                let src_idx = ((coeff.start + k) * resized_w + dx) * 3;
                b += horiz[src_idx] * w;
                g += horiz[src_idx + 1] * w;
                r += horiz[src_idx + 2] * w;
            }
            let pos = row_offset + dx;
            tensor[pos] = b * scale_norm - 1.0;
            tensor[plane + pos] = g * scale_norm - 1.0;
            tensor[2 * plane + pos] = r * scale_norm - 1.0;
        }
    }

    Some((tensor, target_w, resized_w))
}

/// Greedy CTC decoder over `[1, steps, classes]` logits with index 0 as blank.
///
/// Returns `None` when logits are malformed/non-finite, all blank, empty, or contain no
/// alphanumeric characters (so the caller preserves the pass-1 Windows OCR text).
pub fn ctc_decode(logits: &[f32], steps: usize, classes: usize, vocab: &[String]) -> Option<String> {
    if steps == 0 || classes == 0 || classes != vocab.len() {
        return None;
    }
    let needed = steps.checked_mul(classes)?;
    if logits.len() < needed {
        return None;
    }

    let mut raw = String::new();
    let mut prev_idx: Option<usize> = None;
    for t in 0..steps {
        let row = &logits[t * classes..(t + 1) * classes];
        let mut best_idx = 0usize;
        let mut best_val = f32::NEG_INFINITY;
        for (i, &v) in row.iter().enumerate() {
            if !v.is_finite() {
                return None;
            }
            if v > best_val {
                best_val = v;
                best_idx = i;
            }
        }
        if best_idx != 0 && prev_idx != Some(best_idx) {
            if let Some(tok) = vocab.get(best_idx) {
                raw.push_str(tok);
            }
        }
        prev_idx = Some(best_idx);
    }

    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string();
    if cleaned.is_empty() || !cleaned.chars().any(char::is_alphanumeric) {
        return None;
    }
    Some(cleaned)
}

type LineCacheKey = (String, i32, i32, u64);

const SHORT_PASS1_LIMIT: usize = 3;
/// A re-read shorter than half of pass 1 is treated as truncated.
const MIN_LENGTH_RATIO_FACTOR: usize = 2;
/// Pass 1 often drops whole words, so a longer re-read is normal. The model only sees pass 1's
/// line crop, so its output is bounded by the pixels; 4x or more is treated as garbage.
const MAX_LENGTH_RATIO_FACTOR: usize = 4;
const MIN_HAN_FOR_COMPARISON: usize = 2;
const HAN_RETENTION_FACTOR: usize = 2;
/// Han characters the Chinese recognizer produces for Latin glyphs (`-` → 一, `|`/`l` → 丨, ...).
/// They are not evidence of real Chinese text, so they are not counted when checking that a
/// re-read kept the line's Chinese.
const LATIN_LOOKALIKE_HAN: &[char] = &['一', '丨', '丿', '乙', '二', '十', '口', '工', '人', '八'];

fn counts_as_han(c: char) -> bool {
    is_han(c) && !LATIN_LOOKALIKE_HAN.contains(&c)
}

pub fn valid_reread(pass1: &str, reread: &str) -> bool {
    if reread.contains(char::REPLACEMENT_CHARACTER) {
        return false;
    }
    let non_space_len = |text: &str| text.chars().filter(|c| !c.is_whitespace()).count();
    let original_len = non_space_len(pass1);
    let new_len = non_space_len(reread);
    if original_len > SHORT_PASS1_LIMIT
        && (new_len * MIN_LENGTH_RATIO_FACTOR < original_len
            || new_len >= original_len * MAX_LENGTH_RATIO_FACTOR)
    {
        return false;
    }
    let original_han = pass1.chars().filter(|&c| counts_as_han(c)).count();
    original_han < MIN_HAN_FOR_COMPARISON
        || reread.chars().filter(|&c| counts_as_han(c)).count() * HAN_RETENTION_FACTOR >= original_han
}

/// Bounded LRU cache reusing model recognition results for identical lines within the same frame
/// or across unchanged frames. Keyed by `(pass1_text, bounds_width, bounds_height, crop_hash)`.
#[derive(Debug, Clone)]
pub struct LineRecCache {
    capacity: usize,
    tick: u64,
    entries: HashMap<LineCacheKey, (Option<String>, u64)>,
}

impl Default for LineRecCache {
    fn default() -> Self {
        Self::new(DEFAULT_CACHE_CAPACITY)
    }
}

impl LineRecCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            tick: 0,
            entries: HashMap::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.tick = 0;
    }

    pub fn get(&mut self, pass1_text: &str, width: i32, height: i32, crop_hash: u64) -> Option<Option<String>> {
        if self.capacity == 0 {
            return None;
        }
        let key = (pass1_text.to_string(), width, height, crop_hash);
        let entry = self.entries.get_mut(&key)?;
        self.tick = self.tick.saturating_add(1);
        entry.1 = self.tick;
        Some(entry.0.clone())
    }

    pub fn insert(&mut self, pass1_text: String, width: i32, height: i32, crop_hash: u64, value: Option<String>) {
        if self.capacity == 0 {
            return;
        }
        let key = (pass1_text, width, height, crop_hash);
        if !self.entries.contains_key(&key) && self.entries.len() >= self.capacity {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (_, last_used))| *last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }
        self.tick = self.tick.saturating_add(1);
        self.entries.insert(key, (value, self.tick));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_reread_returns_first_pass_for_remaining_lines() {
        use std::time::{Duration, Instant};
        let first_pass = RecognizedLine {
            text: "Build AO".into(),
            pass1_text: "Build AO".into(),
            bounds: None,
        };
        let mut lines = vec![first_pass; 3];
        let mut calls = 0;
        reread_lines(
            lines.iter_mut(),
            Instant::now() + Duration::from_millis(50),
            None,
            |_| {
                calls += 1;
                std::thread::sleep(Duration::from_millis(60));
                Some("Build A0".into())
            },
        );
        assert_eq!(calls, 1);
        assert_eq!(lines[0].text, "Build A0");
        assert_eq!(lines[1].text, "Build AO");
        assert_eq!(lines[2].text, "Build AO");
    }

    #[test]
    fn cancelling_reread_keeps_the_rest_of_the_frame() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::{Duration, Instant};
        let mut lines = vec![RecognizedLine {
            text: "Build AO".into(),
            pass1_text: "Build AO".into(),
            bounds: None,
        }; 2];
        let cancelled = AtomicBool::new(false);
        reread_lines(
            lines.iter_mut(),
            Instant::now() + Duration::from_secs(2),
            Some(&cancelled),
            |_| {
                cancelled.store(true, Ordering::Release);
                Some("Build A0".into())
            },
        );
        assert_eq!(lines[0].text, "Build A0");
        assert_eq!(lines[1].text, "Build AO");
    }

    #[test]
    fn ctc_output_classes_must_match_dictionary_plus_blank_and_space() {
        let vocab = parse_ctc_vocab("PostProcess:\n  character_dict:\n  - a\n  - b\n").unwrap();
        assert!(validate_ctc_classes(vocab.len(), &[1, -1, 4]).is_ok());
        assert!(validate_ctc_classes(vocab.len(), &[1, -1, 2]).is_err());
        assert!(validate_ctc_classes(vocab.len(), &[1, -1, -1]).is_ok());
        assert!(validate_ctc_classes(vocab.len(), &[1, 4]).is_err());
    }

    #[test]
    fn verbatim_drive_paths_lose_their_prefix_and_others_are_kept() {
        use std::path::PathBuf;
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\C:\Program Files\Tacit\onnxruntime.dll")),
            PathBuf::from(r"C:\Program Files\Tacit\onnxruntime.dll")
        );
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\onnxruntime.dll")),
            PathBuf::from(r"\\?\UNC\server\share\onnxruntime.dll")
        );
        assert_eq!(strip_verbatim_prefix(PathBuf::from("/opt/tacit/x.dll")), PathBuf::from("/opt/tacit/x.dll"));
    }

    #[test]
    fn reread_rejects_replacement_characters_truncation_expansion_and_han_loss() {
        assert!(!valid_reread("Build AO", "Build A�"));
        assert!(!valid_reread("Build AO", "x y z"));
        assert!(!valid_reread("A B C D", "1234567890123456"));
        assert!(valid_reread("A B C D", "1 2"));
        assert!(valid_reread("A B C D", "123456789012345"));
        // Pass 1 dropped words in the middle: the longer re-read is the better one.
        assert!(valid_reread("Build x", "Build failed for target x"));
        // Latin read as 一 / 丨 by the Chinese recognizer is not Chinese to keep.
        assert!(valid_reread("git push 一一force", "git push --force"));
        assert!(valid_reread("cargo test 一一offline", "cargo test --offline"));
        assert!(valid_reread("ls 一la 丨 grep foo", "ls -la | grep foo"));
        assert!(valid_reread("A B C", "123456789"));
        assert!(!valid_reread("中文 A", "ABC"));
        assert!(valid_reread("中文 A", "中 B"));
        assert!(!valid_reread("𠀀中文 A", "中 ABC"));
    }

    #[test]
    fn same_text_and_bounds_with_different_cropped_pixels_miss_cache() {
        let pixels = vec![255; 32 * 32 * 4];
        let mut changed = pixels.clone();
        changed[(10 * 32 + 10) * 4] = 0;
        let rect = (5, 5, 25, 25);
        let a = line_crop_hash(&pixels, 32, 32, rect).unwrap();
        let b = line_crop_hash(&changed, 32, 32, rect).unwrap();

        let mut cache = LineRecCache::default();
        cache.insert("Build AO".into(), 20, 20, a, Some("Build A0".into()));
        assert_eq!(cache.get("Build AO", 20, 20, b), None);
        assert_eq!(cache.get("Build AO", 20, 20, a), Some(Some("Build A0".into())));
    }

    #[test]
    fn masks_whole_frame_when_reread_damages_first_pass_pem_boundary() {
        use crate::redaction::PRIVATE_KEY_PLACEHOLDER;

        let mut lines = [
            RecognizedLine {
                text: "-----BEGIN PRIVATE KEY----".into(),
                pass1_text: "-----BEGIN PRIVATE KEY-----".into(),
                bounds: None,
            },
            RecognizedLine {
                text: "SyntheticFixtureOnly01234".into(),
                pass1_text: "SyntheticFixtureOnly01234".into(),
                bounds: None,
            },
        ];
        mask_ocr_frame(lines.iter_mut());
        assert_eq!(lines[0].pass1_text, PRIVATE_KEY_PLACEHOLDER);
        assert_eq!(lines[0].text, PRIVATE_KEY_PLACEHOLDER);
        assert_eq!(lines[1].text, PRIVATE_KEY_PLACEHOLDER);
        assert_eq!(lines[1].pass1_text, PRIVATE_KEY_PLACEHOLDER);
    }

    #[test]
    fn routing_triggers_on_any_ascii_letter_and_skips_pure_chinese() {
        assert!(should_reread_with_model("git checkout 一b feature"));
        assert!(should_reread_with_model("今天改了 Cargo.toml 的配置"));
        assert!(should_reread_with_model("A"));
        assert!(!should_reread_with_model("纯中文句子，没有英文字母。"));
        assert!(!should_reread_with_model("2026-11-29 18:30"));
        assert!(!should_reread_with_model(""));
    }

    #[test]
    fn three_tier_priority_routes_onnx_then_en_us_then_pass1() {
        // 1. Model available -> ASCII-letter lines (EN + mixed + hyphen-corrupted EN) go to ONNX; pure ZH stays pass-1.
        assert_eq!(
            choose_reread_path("git checkout 一b feat", true, true),
            LineRereadPath::OnnxModel
        );
        assert_eq!(
            choose_reread_path("中文混排 Rust 测试", true, true),
            LineRereadPath::OnnxModel
        );
        assert_eq!(
            choose_reread_path("纯中文段落", true, true),
            LineRereadPath::KeepPass1
        );

        // 2. Model unavailable + en-US installed -> existing is_latin_dominant_line fallback.
        assert_eq!(
            choose_reread_path("The quick brown fox", false, true),
            LineRereadPath::WindowsEnglishFallback
        );
        assert_eq!(
            choose_reread_path("中文混排 Rust 测试", false, true),
            LineRereadPath::KeepPass1
        );

        // 3. Neither available -> keep pass-1 word-gap assembly.
        assert_eq!(
            choose_reread_path("The quick brown fox", false, false),
            LineRereadPath::KeepPass1
        );
    }

    #[test]
    fn yaml_character_dict_parses_quotes_escapes_and_space_entries() {
        let yml = concat!(
            "Global:\r\n",
            "  model_name: PP-OCRv6_small_rec\r\n",
            "PostProcess:\r\n",
            "  name: CTCLabelDecode\r\n",
            "  character_dict:\r\n",
            "  - '!'\r\n",
            "  - '\"'\r\n",
            "  - '#'\r\n",
            "  - ''''\r\n",
            "  - ' '\r\n",
            "  - \"\\\\\"\r\n",
            "  - \"\\\"\"\r\n",
            "  - \"\\t\"\r\n",
            "  - \"\\u0020\"\r\n",
            "  - \"\\x41\"\r\n",
            "  - -\r\n",
            "  - :\r\n",
            "  - \u{3000}\r\n",
            "  - 中 # inline comment\r\n",
            "  - 🚩\r\n",
            "OtherSection:\r\n",
            "  key: value\r\n",
        );

        let dict = parse_character_dict(yml).expect("parse character_dict");
        assert_eq!(
            dict,
            vec![
                "!", "\"", "#", "'", " ", "\\", "\"", "\t", " ", "A", "-", ":", "\u{3000}", "中",
                "🚩"
            ]
        );
        let vocab = build_ctc_vocab(dict);
        assert_eq!(vocab.first().map(String::as_str), Some("blank"));
        assert_eq!(vocab.last().map(String::as_str), Some(" "));
        assert_eq!(vocab.len(), 17);
    }

    #[test]
    fn yaml_character_dict_uses_only_the_direct_postprocess_dictionary() {
        let yml = "Global:\n  character_dict:\n  - decoy\nPostProcess: # CTC\n  nested:\n    character_dict:\n    - decoy\n  character_dict:\n  - '#'\nOther:\n  character_dict:\n  - decoy\n";
        assert_eq!(parse_character_dict(yml).unwrap(), ["#"]);
        assert!(parse_character_dict("PostProcess:\n  name: CTC\nOther:\n  character_dict:\n  - decoy\n").is_err());
        assert!(parse_character_dict("PostProcess:\n  character_dict:\n  - valid\n  - # comment\n").is_err());
    }

    #[test]
    fn yaml_character_dict_rejects_missing_or_malformed_sections() {
        assert!(parse_character_dict("Global:\n  model_name: x\n").is_err());
        assert!(parse_character_dict("PostProcess:\n  character_dict:\n").is_err());
        assert!(parse_character_dict("PostProcess:\n  character_dict:\n  - 'unterminated\n").is_err());
        assert!(parse_character_dict("PostProcess:\n  character_dict:\n  - \"\\z\"\n").is_err());
    }

    #[test]
    fn preprocess_line_bgra_matches_bgr_height_48_norm_and_right_pad() {
        // 40x20 uniform color: B=0, G=127.5(~128), R=255 -> normalized B=-1.0, G≈0.0039, R=+1.0.
        let (w, h) = (40, 20);
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        for px in bgra.chunks_exact_mut(4) {
            px[0] = 0; // B
            px[1] = 128; // G
            px[2] = 255; // R
            px[3] = 255; // A
        }
        // rect=(4, 4, 36, 16), line_h=12, margin=4 -> crop is full 40x20, ratio=2.0 -> resized_w=96, target_w=320.
        let (tensor, target_w, resized_w) =
            preprocess_line_bgra(&bgra, w, h, (4, 4, 36, 16)).expect("preprocess");
        assert_eq!(resized_w, 96);
        assert_eq!(target_w, 320);
        assert_eq!(tensor.len(), 3 * REC_HEIGHT * target_w);

        let plane = REC_HEIGHT * target_w;
        // Inside resized region (x=0, y=0): B=-1, G≈0.0039, R=+1.
        assert!((tensor[0] - (-1.0)).abs() < 1e-4);
        assert!((tensor[plane] - (128.0 / 255.0 * 2.0 - 1.0)).abs() < 1e-4);
        assert!((tensor[2 * plane] - 1.0).abs() < 1e-4);

        // Right-padded region (x=96..320) must be exact 0.0 across all 3 channels.
        for c in 0..3 {
            assert_eq!(tensor[c * plane + 96], 0.0);
            assert_eq!(tensor[c * plane + target_w - 1], 0.0);
        }
    }

    #[test]
    fn compute_rec_widths_clamps_ultra_wide_lines_to_3200() {
        assert_eq!(compute_rec_widths(100, 20), Some((240, 320)));
        assert_eq!(compute_rec_widths(400, 20), Some((960, 960)));
        assert_eq!(compute_rec_widths(5000, 20), Some((3200, 3200)));
    }

    #[test]
    fn ctc_decode_collapses_repeats_skips_blanks_and_rejects_anomalies() {
        let vocab: Vec<String> = vec!["blank", "g", "i", "t", " "]
            .into_iter()
            .map(String::from)
            .collect();
        let classes = vocab.len();
        // Sequence: [0, 1, 1, 0, 2, 3, 4, 1, 0] -> "git g"
        let seq = [0, 1, 1, 0, 2, 3, 4, 1, 0];
        let mut logits = vec![-10.0_f32; seq.len() * classes];
        for (t, &idx) in seq.iter().enumerate() {
            logits[t * classes + idx] = 10.0;
        }
        assert_eq!(ctc_decode(&logits, seq.len(), classes, &vocab).as_deref(), Some("git g"));

        // All-blank output -> None (preserve pass-1).
        let mut all_blank = vec![-10.0_f32; 4 * classes];
        for t in 0..4 {
            all_blank[t * classes] = 10.0;
        }
        assert_eq!(ctc_decode(&all_blank, 4, classes, &vocab), None);

        // Non-finite logits -> None.
        let mut nan_logits = logits.clone();
        nan_logits[3] = f32::NAN;
        assert_eq!(ctc_decode(&nan_logits, seq.len(), classes, &vocab), None);

        // Spaces only -> None.
        let mut spaces = vec![-10.0_f32; 2 * classes];
        spaces[4] = 10.0;
        spaces[classes + 4] = 10.0;
        assert_eq!(ctc_decode(&spaces, 2, classes, &vocab), None);
    }

    #[test]
    fn line_cache_reuses_identical_lines_and_evicts_lru_at_capacity() {
        let mut cache = LineRecCache::new(2);
        cache.insert("a".into(), 100, 20, 0, Some("A".into()));
        cache.insert("b".into(), 120, 20, 0, Some("B".into()));
        assert_eq!(cache.len(), 2);

        // Different width misses cache.
        assert_eq!(cache.get("a", 101, 20, 0), None);
        // Same text + dims hits and refreshes "a" as most-recently-used.
        assert_eq!(cache.get("a", 100, 20, 0), Some(Some("A".into())));

        // Inserting "c" evicts "b" (least recently used), keeping "a" and "c".
        cache.insert("c".into(), 140, 20, 0, None);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get("b", 120, 20, 0), None);
        assert_eq!(cache.get("a", 100, 20, 0), Some(Some("A".into())));
        assert_eq!(cache.get("c", 140, 20, 0), Some(None));
    }
}
