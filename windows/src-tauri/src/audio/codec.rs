//! Segment payload codec: 16 kHz mono, 16-bit **FLAC** (pure Rust: `flacenc` / `claxon`).
//!
//! The plaintext of every `*.enc` file is a complete FLAC stream (it starts with `fLaC`), so
//! the format can be sniffed and a different codec can be introduced later without renaming files.
//! Samples are quantised from f32 to 16 bit on the way in (error ≤ 1/32768 full scale).

use flacenc::bitsink::ByteSink;
use flacenc::component::BitRepr;
use flacenc::error::Verify;
use flacenc::source::MemSource;

pub const SAMPLE_RATE: usize = 16_000;
const BLOCK_SIZE: usize = 4096;
const MAGIC: &[u8; 4] = b"fLaC";

#[derive(Debug, thiserror::Error)]
pub enum CodecError {
    #[error("unsupported or empty audio")]
    Invalid,
    #[error("encode failed")]
    Encode,
    #[error("decode failed")]
    Decode,
}

/// Shorter than this is not speech (the VAD keeps nothing under 0.25 s) and FLAC cannot hold fewer than 16 samples per block.
pub const MIN_SAMPLES: usize = 16;

/// `flacenc` records the short final block in STREAMINFO's minimum block size, which the FLAC format
/// (and `claxon`) does not allow to be below 16: the last block is exempt from the minimum, so use the maximum.
fn normalize_block_sizes(bytes: &mut [u8]) {
    // "fLaC" + metadata block header (4 bytes), then STREAMINFO: min block size (2 bytes), max block size (2 bytes), ...
    if bytes.len() > 12 {
        let min = u16::from_be_bytes([bytes[8], bytes[9]]);
        let max = u16::from_be_bytes([bytes[10], bytes[11]]);
        if min < max {
            bytes[8..10].copy_from_slice(&max.to_be_bytes());
        }
    }
}

pub fn encode(samples: &[f32]) -> Result<Vec<u8>, CodecError> {
    if samples.len() < MIN_SAMPLES || samples.iter().any(|s| !s.is_finite()) {
        return Err(CodecError::Invalid);
    }
    let pcm: Vec<i32> = samples
        .iter()
        .map(|&s| (f64::from(s).clamp(-1.0, 1.0) * 32767.0).round() as i32)
        .collect();
    encode_pcm(&pcm)
}

/// Re-encode a previously decoded stream without passing through capture quantization.
pub(crate) fn encode_pcm(pcm: &[i32]) -> Result<Vec<u8>, CodecError> {
    if pcm.len() < MIN_SAMPLES || pcm.iter().any(|&sample| i16::try_from(sample).is_err()) {
        return Err(CodecError::Invalid);
    }
    let mut config = flacenc::config::Encoder::default();
    config.multithread = false;
    let config = config.into_verified().map_err(|_| CodecError::Encode)?;
    let source = MemSource::from_samples(pcm, 1, 16, SAMPLE_RATE);
    let stream = flacenc::encode_with_fixed_block_size(&config, source, BLOCK_SIZE).map_err(|_| CodecError::Encode)?;
    let mut sink = ByteSink::new();
    stream.write(&mut sink).map_err(|_| CodecError::Encode)?;
    let mut bytes = sink.as_slice().to_vec();
    normalize_block_sizes(&mut bytes);
    Ok(bytes)
}

pub fn decode(bytes: &[u8]) -> Result<Vec<f32>, CodecError> {
    Ok(decode_pcm(bytes)?.into_iter().map(|sample| sample as f32 / 32768.0).collect())
}

pub(crate) fn decode_pcm(bytes: &[u8]) -> Result<Vec<i32>, CodecError> {
    if !bytes.starts_with(MAGIC) {
        return Err(CodecError::Invalid);
    }
    let mut reader = claxon::FlacReader::new(bytes).map_err(|_| CodecError::Decode)?;
    let info = reader.streaminfo();
    if info.channels != 1 || info.bits_per_sample != 16 || info.sample_rate as usize != SAMPLE_RATE {
        return Err(CodecError::Invalid);
    }
    reader.samples().collect::<Result<_, _>>().map_err(|_| CodecError::Decode)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(n: usize) -> Vec<f32> {
        (0..n).map(|i| 0.4 * (i as f32 * 0.07).sin() + 0.1 * (i as f32 * 0.31).sin()).collect()
    }

    #[test]
    fn roundtrip_keeps_length_and_quantisation_accuracy() {
        for n in [16, 17, 100, 4095, 4096, 4097, 16_000 * 3 + 7] {
            let samples = tone(n);
            let bytes = encode(&samples).unwrap();
            assert!(bytes.starts_with(b"fLaC"));
            let back = decode(&bytes).unwrap();
            assert_eq!(back.len(), n, "length for {n}");
            let worst = samples.iter().zip(&back).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
            assert!(worst <= 1.0 / 32768.0 + 1e-6, "worst error {worst} for {n}");
        }
    }

    #[test]
    fn reencoding_preserves_every_representable_pcm_value() {
        let samples: Vec<i32> = (i16::MIN as i32..=i16::MAX as i32).collect();
        assert_eq!(decode_pcm(&encode_pcm(&samples).unwrap()).unwrap(), samples);
    }

    #[test]
    fn clipping_and_silence_are_handled() {
        let mut loud = vec![0.0f32; 20];
        loud[0] = 2.0;
        loud[1] = -2.0;
        let back = decode(&encode(&loud).unwrap()).unwrap();
        assert_eq!(back.len(), 20);
        assert!(back[0] > 0.999 && back[1] < -0.999 && back[2] == 0.0);
        let silence = decode(&encode(&vec![0.0; 16_000]).unwrap()).unwrap();
        assert_eq!(silence.len(), 16_000);
    }

    #[test]
    fn speech_like_audio_compresses_and_bad_input_is_rejected() {
        let samples = tone(16_000 * 5);
        let bytes = encode(&samples).unwrap();
        assert!(bytes.len() < samples.len() * 2 / 2, "{} bytes", bytes.len());
        assert!(encode(&[]).is_err());
        assert!(encode(&[0.1; 15]).is_err());
        assert!(encode(&[f32::NAN]).is_err());
        assert!(decode(b"not flac").is_err());
        assert!(decode(&bytes[..bytes.len() / 2]).is_err() || decode(&bytes[..bytes.len() / 2]).unwrap().len() < samples.len());
    }
}
