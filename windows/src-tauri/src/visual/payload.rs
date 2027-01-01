use crate::screen_text::logic::ScreenRect;
use ring::{aead, hkdf};
use serde_json::Value;

// Keep in sync with hub/src/secrets/sealed-file.ts. Only the bound account is returned.
pub(super) fn model_value(master: &[u8], mut blob: Vec<u8>, slot: &str) -> Option<String> {
    if master.len() != 32 {
        return None;
    }

    if blob.len() < 32 || &blob[..4] != b"TSE1" {
        return None;
    }
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &[]).extract(master);
    let mut key = [0u8; 32];
    prk.expand(&[b"tacit-hub/secrets.enc/v1"], hkdf::HKDF_SHA256)
        .ok()?
        .fill(&mut key)
        .ok()?;
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, &key).ok()?);
    let nonce = aead::Nonce::try_assume_unique_for_key(&blob[4..16]).ok()?;
    let plain = key
        .open_in_place(nonce, aead::Aad::from(b"TSE1"), &mut blob[16..])
        .ok()?;
    let data: Value = serde_json::from_slice(plain).ok()?;
    if data["v"] != 1 {
        return None;
    }
    data["entries"][slot]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn grey(rgb: &[u8], i: usize) -> u8 {
    ((rgb[i] as u16 + 2 * rgb[i + 1] as u16 + rgb[i + 2] as u16) / 4) as u8
}
pub(super) fn masked_pixels(
    bgra: &[u8],
    size: (i32, i32),
    origin: (i32, i32),
    source: (i32, i32),
    fields: Vec<ScreenRect>,
) -> (Vec<u8>, Vec<u8>) {
    let (w, h) = (size.0 as usize, size.1 as usize);
    let mut pixels = Vec::with_capacity(w * h * 3);
    for p in bgra.chunks_exact(4) {
        pixels.extend_from_slice(&[p[2], p[1], p[0]])
    }
    for (l, t, r, b) in fields {
        let x = |v: i32| {
            ((v as f64 - origin.0 as f64) * w as f64 / source.0 as f64).clamp(0., w as f64)
        };
        let y = |v: i32| {
            ((v as f64 - origin.1 as f64) * h as f64 / source.1 as f64).clamp(0., h as f64)
        };
        for row in y(t) as usize..y(b).ceil() as usize {
            if r > l {
                pixels[(row * w + x(l) as usize) * 3..(row * w + x(r).ceil() as usize) * 3].fill(0)
            }
        }
    }
    let thumb = (0..96 * 64)
        .map(|i| grey(&pixels, ((i / 96 * h / 64) * w + i % 96 * w / 96) * 3))
        .collect();
    (pixels, thumb)
}

pub(super) fn encode(rgb: &[u8], w: usize, h: usize) -> Option<Option<Vec<u8>>> {
    let mut qr =
        rqrr::PreparedImage::prepare_from_greyscale(w, h, |x, y| grey(&rgb, (y * w + x) * 3));
    if !qr.detect_grids().is_empty() {
        return Some(None);
    }
    let bytes = encode_png(rgb, w, h, png::ColorType::Rgb)?;
    if bytes.len() > 5_000_000 {
        return None;
    }

    Some(Some(bytes))
}

fn encode_png(data: &[u8], w: usize, h: usize, color: png::ColorType) -> Option<Vec<u8>> {
    let mut bytes = vec![];
    let mut encoder = png::Encoder::new(&mut bytes, w as u32, h as u32);
    encoder.set_color(color);
    encoder.set_depth(png::BitDepth::Eight);
    if color == png::ColorType::Grayscale {
        encoder.set_filter(png::Filter::NoFilter);
    }
    encoder.write_header().ok()?.write_image_data(data).ok()?;
    Some(bytes)
}

/// Only after masking, QR screening and the original size check. A single
/// non-neutral pixel keeps the RGB representation, including colored text edges.
pub(super) fn smaller_local_png(rgb: &[u8], w: usize, h: usize, original: usize) -> Option<Vec<u8>> {
    if rgb.len() != w.checked_mul(h)?.checked_mul(3)?
        || !rgb.chunks_exact(3).all(|p| p[0] == p[1] && p[1] == p[2])
    {
        return None;
    }
    let gray: Vec<u8> = rgb.chunks_exact(3).map(|p| p[0]).collect();
    let png = encode_png(&gray, w, h, png::ColorType::Grayscale)?;
    (png.len() < original).then_some(png)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};

    #[test]
    fn only_a_smaller_pixel_exact_png_is_used_for_local_storage() {
        let (w, h) = (321, 189);
        let mut rgb = vec![255; w * h * 3];
        for (i, pixel) in rgb.chunks_exact_mut(3).enumerate() {
            if i % w < 218 && i / w % 22 < 12 && (i % w / 4) % 2 == 0 {
                pixel.fill((i.wrapping_mul(373) % 248) as u8);
            }
        }
        let original = encode(&rgb, w, h).unwrap().unwrap();
        assert_eq!(original[25], 2); // model requests still carry the original RGB PNG
        let compact = smaller_local_png(&rgb, w, h, original.len()).unwrap();
        assert!(compact.len() < original.len());
        let mut reader = png::Decoder::new(std::io::Cursor::new(&compact)).read_info().unwrap();
        let mut out = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut out).unwrap();
        assert_eq!(info.color_type, png::ColorType::Grayscale);
        assert_eq!((info.width, info.height), (w as u32, h as u32));
        assert!(out.iter().zip(rgb.chunks_exact(3)).all(|(&v, p)| p == [v, v, v]));
        assert!(smaller_local_png(&rgb, w, h, compact.len()).is_none());
        *rgb.last_mut().unwrap() -= 1;
        assert!(smaller_local_png(&rgb, w, h, original.len()).is_none());
    }
    #[test]
    fn reads_only_bound_entry_of_hub_fixture() {
        // Generated by the hub's sealedFileStore with a synthetic 32-byte root and provider.
        let mut bytes=STANDARD.decode("VFNFMSc5CRqNJ0O1HyX0voAjxvHbi6vTJErt6/zyuUnrrujEy/oSYKPMor1wmQZc/5H18Rc08NSjVWhKdDmL7vZ5oDIrpx6FXO37zv9Ui4lPheO8NlqT75hvYBc6s4xQlc1JzJwz9Do=").unwrap();
        let slot = "provider:openai-compatible";
        assert_eq!(
            model_value(&[17; 32], bytes.clone(), slot).as_deref(),
            Some("synthetic-model-value")
        );
        assert!(model_value(&[17; 32], bytes.clone(), "provider:missing").is_none());
        bytes[20] ^= 1;
        assert!(model_value(&[17; 32], bytes, slot).is_none());
    }
    #[test]
    fn masks_scaled_editable_area_before_encoding() {
        let bgra = vec![255; 192 * 128 * 4];
        let (pixels, thumb) = masked_pixels(
            &bgra,
            (192, 128),
            (-100, 50),
            (384, 256),
            vec![(-100, 50, 91, 178)],
        );
        assert_eq!(thumb[0], 0);
        assert_eq!(thumb[48], 255);
        let image = encode(&pixels, 192, 128).unwrap().unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(image))
            .read_info()
            .unwrap();
        let mut result = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut result).unwrap();
        assert_eq!(&result[95 * 3..97 * 3], &[0, 0, 0, 255, 255, 255]);
    }
}
