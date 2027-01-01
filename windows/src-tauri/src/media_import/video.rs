use super::Result;

pub(super) const MAX_FRAMES: u64 = 600;

/// Align the cadence with macOS. Spread the budget across the whole movie.
pub(super) fn interval(duration_ms: Option<u64>) -> u64 {
    if duration_ms.is_some_and(|d| d <= 10_000) {
        return 1000;
    }
    duration_ms.unwrap_or(0).div_ceil(MAX_FRAMES).max(2000)
}

/// Media Foundation's RGB32 is B,G,R,X. The default stride can be negative
/// (bottom-up bitmap), and phone videos often store portrait as a rotation.
pub(super) struct Frame {
    pub width: usize,
    pub height: usize,
    pub stride: i32,
    pub rotation: u32,
}

impl Frame {
    pub fn bgra(&self, src: &[u8], w: usize, h: usize) -> Result<Vec<u8>> {
        let pitch = self.stride.unsigned_abs() as usize;
        if self.width == 0
            || self.height == 0
            || self.width > 8192
            || self.height > 8192
            || pitch < self.width * 4
            || pitch > src.len() / self.height
            || w == 0
            || h == 0
            || w > 3200
            || h > 3200
        {
            return Err(());
        }
        let (ow, oh) = match self.rotation {
            0 | 180 => (self.width, self.height),
            90 | 270 => (self.height, self.width),
            _ => return Err(()),
        };
        let mut out = vec![255; 4 * w * h];
        for (row, dest) in out.chunks_exact_mut(4 * w).enumerate() {
            let y = row * oh / h;
            if self.rotation == 0 && w == self.width {
                let line = if self.stride < 0 { self.height - 1 - y } else { y };
                let start = line * pitch;
                dest.copy_from_slice(&src[start..start + w * 4]);
                for alpha in dest.iter_mut().skip(3).step_by(4) {
                    *alpha = 255;
                }
                continue;
            }
            for (col, pixel) in dest.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let x = col * ow / w;
                let (sx, sy) = match self.rotation {
                    90 => (y, self.height - 1 - x),
                    180 => (self.width - 1 - x, self.height - 1 - y),
                    270 => (self.width - 1 - y, x),
                    _ => (x, y),
                };
                let line = if self.stride < 0 { self.height - 1 - sy } else { sy };
                let offset = line * pitch + sx * 4;
                pixel[..3].copy_from_slice(&src[offset..offset + 3]);
            }
        }
        Ok(out)
    }
}
