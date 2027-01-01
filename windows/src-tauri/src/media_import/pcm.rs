use super::Result;
use crate::audio::resample::{downmix, Resampler, TARGET_RATE};
use crate::audio::vad::{Pipeline, SpeechSegment, VoiceDetector};

/// Times here are positions in the imported media, never wall-clock times.
/// A decoder gap ends both the filter history and the VAD's sample clock.
pub(super) struct Pcm<V: VoiceDetector> {
    channels: usize,
    rate: u32,
    filter: Option<Resampler>,
    vad: Pipeline<V>,
    next_packet: Option<f64>,
    next_sample: f64,
}

impl<V: VoiceDetector> Pcm<V> {
    pub fn new(channels: u32, rate: u32, detector: V) -> Result<Self> {
        if !(1..=32).contains(&channels) {
            return Err(());
        }
        Ok(Self {
            channels: channels as usize,
            rate,
            filter: None,
            vad: Pipeline::new(detector),
            next_packet: None,
            next_sample: 0.0,
        })
    }

    pub fn packet(&mut self, at: f64, bytes: &[u8], emit: &mut impl FnMut(SpeechSegment) -> Result<()>) -> Result<()> {
        let frame = 2 * self.channels;
        if bytes.is_empty() || !bytes.len().is_multiple_of(frame) {
            return Err(());
        }
        if self.next_packet.is_some_and(|next| (at - next).abs() > Pipeline::<V>::MAX_DRIFT) {
            self.finish(emit)?;
            self.vad.restart();
            self.next_packet = None;
        }
        if self.next_packet.is_none() {
            self.next_sample = at;
            if self.rate != TARGET_RATE {
                self.filter = Some(Resampler::new(self.rate).ok_or(())?);
            }
        }
        self.next_packet = Some(at + (bytes.len() / frame) as f64 / f64::from(self.rate));
        for part in bytes.chunks(4096 * frame) {
            let (pairs, _) = part.as_chunks::<2>();
            let samples: Vec<f32> = pairs.iter().map(|&p| f32::from(i16::from_le_bytes(p)) / 32768.0).collect();
            let mono = if self.channels == 1 { samples } else { downmix(&samples, self.channels) };
            let input = match &mut self.filter {
                Some(filter) => filter.process(&mono),
                None => mono,
            };
            for segment in self.vad.accept(&input, self.next_sample) {
                emit(segment)?;
            }
            self.next_sample += input.len() as f64 / f64::from(TARGET_RATE);
        }
        Ok(())
    }

    pub fn finish(&mut self, emit: &mut impl FnMut(SpeechSegment) -> Result<()>) -> Result<u64> {
        let end = self.next_packet.ok_or(())?;
        if let Some(filter) = self.filter.take() {
            for segment in self.vad.accept(&filter.finish(), self.next_sample) {
                emit(segment)?;
            }
        }
        for segment in self.vad.flush() {
            emit(segment)?;
        }
        Ok((end * 1000.0).round() as u64)
    }
}
