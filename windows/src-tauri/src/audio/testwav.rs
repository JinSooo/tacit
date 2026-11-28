//! Test helper: reads a PCM WAV file (8/16/24/32-bit integer or 32-bit float) as mono f32.

pub struct Wav {
    pub rate: u32,
    pub samples: Vec<f32>,
}

pub fn read(path: &std::path::Path) -> Wav {
    let bytes = std::fs::read(path).expect("read wav");
    assert!(&bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE", "not a WAV file");
    let (mut pos, mut format, mut data) = (12, None, None);
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        let body = &bytes[pos + 8..(pos + 8 + size).min(bytes.len())];
        match id {
            b"fmt " => {
                format = Some((
                    u16::from_le_bytes([body[0], body[1]]),
                    u16::from_le_bytes([body[2], body[3]]) as usize,
                    u32::from_le_bytes(body[4..8].try_into().unwrap()),
                    u16::from_le_bytes([body[14], body[15]]) as usize,
                ))
            }
            b"data" => data = Some(body),
            _ => {}
        }
        pos += 8 + size + (size & 1);
    }
    let (tag, channels, rate, bits) = format.expect("fmt chunk");
    let data = data.expect("data chunk");
    let all: Vec<f32> = match (tag, bits) {
        (1, 8) => data.iter().map(|&b| (f32::from(b) - 128.0) / 128.0).collect(),
        (1, 16) => data.chunks_exact(2).map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0).collect(),
        (1, 24) => data.chunks_exact(3).map(|b| (i32::from_le_bytes([0, b[0], b[1], b[2]]) >> 8) as f32 / 8_388_608.0).collect(),
        (1, 32) => data.chunks_exact(4).map(|b| i32::from_le_bytes(b.try_into().unwrap()) as f32 / 2_147_483_648.0).collect(),
        (3, 32) => data.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect(),
        other => panic!("unsupported WAV format {other:?}"),
    };
    Wav { rate, samples: super::resample::downmix(&all, channels) }
}

/// The WAV used by the hardware-free pipeline tests, if the environment provides one.
pub fn from_env() -> Option<Wav> {
    std::env::var_os("TACIT_TEST_WAV").map(|p| read(std::path::Path::new(&p)))
}

/// Same as `from_env`, resampled to 16 kHz the way the capture thread does.
pub fn from_env_16k() -> Option<Vec<f32>> {
    let wav = from_env()?;
    let mut resampler = super::resample::Resampler::new(wav.rate).expect("rate");
    let mut out: Vec<f32> = wav.samples.chunks(480).flat_map(|c| resampler.process(c)).collect();
    // flush the resampler's held-back tail with silence
    out.extend(resampler.process(&vec![0.0; 2048]));
    Some(out)
}
