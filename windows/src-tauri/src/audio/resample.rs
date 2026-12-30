//! Streaming rational polyphase resampler (windowed sinc) to 16 kHz mono, plus channel downmix.

pub const TARGET_RATE: u32 = 16_000;

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 { a } else { gcd(b, a % b) }
}

fn blackman(x: f64) -> f64 {
    // x in [-1, 1]
    if x.abs() >= 1.0 {
        return 0.0;
    }
    let t = (x + 1.0) * 0.5; // 0..1
    0.42 - 0.5 * (2.0 * std::f64::consts::PI * t).cos() + 0.08 * (4.0 * std::f64::consts::PI * t).cos()
}

fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-12 { 1.0 } else { (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x) }
}

pub struct Resampler {
    /// Input samples advanced per output sample, as the reduced fraction `p / q`.
    p: u64,
    q: u64,
    half: usize,
    /// `q` phases × `2 * half` taps.
    table: Vec<f32>,
    /// Buffered input; `buf[0]` has absolute index `base`.
    buf: Vec<f32>,
    base: u64,
    /// Next output index.
    next_out: u64,
}

impl Resampler {
    pub fn new(rate: u32) -> Option<Self> {
        if !(8_000..=384_000).contains(&rate) {
            return None;
        }
        let g = gcd(u64::from(rate), u64::from(TARGET_RATE));
        let (p, q) = (u64::from(rate) / g, u64::from(TARGET_RATE) / g);
        if q > 4_000 {
            return None; // not a sane device rate
        }
        // Cutoff relative to the input Nyquist: pass up to ~0.9 of the output Nyquist.
        let ratio = f64::from(TARGET_RATE) / f64::from(rate);
        let fc = ratio.min(1.0) * 0.92;
        // Eight sinc lobes on each side at the cutoff.
        let half = ((8.0 / fc).ceil() as usize).max(8);
        let taps = 2 * half;
        let mut table = vec![0.0f32; q as usize * taps];
        for phase in 0..q as usize {
            let frac = phase as f64 / q as f64;
            let row = &mut table[phase * taps..(phase + 1) * taps];
            let mut sum = 0.0;
            for (j, tap) in row.iter_mut().enumerate() {
                // Input index offset relative to floor(center): j - half + 1; centre sits at `frac`.
                let d = j as f64 - (half as f64 - 1.0) - frac;
                let v = fc * sinc(fc * d) * blackman(d / half as f64);
                *tap = v as f32;
                sum += v;
            }
            for tap in row.iter_mut() {
                *tap = (f64::from(*tap) / sum) as f32; // unity gain at DC
            }
        }
        Some(Self { p, q, half, table, buf: Vec::new(), base: 0, next_out: 0 })
    }

    /// Feeds input at the original rate and returns the 16 kHz samples that are now complete.
    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        let mut out = Vec::new();
        self.process_into(input, &mut out);
        out
    }

    /// Append directly to the recorder's batch, without allocating a staging vector per packet.
    pub fn process_into(&mut self, input: &[f32], out: &mut Vec<f32>) {
        self.buf.extend_from_slice(input);
        let have_end = self.base + self.buf.len() as u64; // exclusive absolute index
        if self.buf.iter().all(|&sample| sample == 0.0) {
            // With no signal in the filter history, advance the clock without convolution.
            let limit = have_end.saturating_sub(self.half as u64);
            let next = (limit * self.q).div_ceil(self.p);
            out.resize(out.len() + next.saturating_sub(self.next_out) as usize, 0.0);
            self.next_out = self.next_out.max(next);
        } else {
            out.reserve(input.len() * self.q as usize / self.p as usize + 1);
            let taps = 2 * self.half;
            loop {
                let center = self.next_out * self.p; // in 1/q input samples
                let n0 = center / self.q;
                let phase = (center % self.q) as usize;
                // Needs inputs n0 - half + 1 ..= n0 + half
                if n0 + self.half as u64 + 1 > have_end {
                    break;
                }
                // Missing samples before the first packet are zero. Clip the
                // left edge once per window, keeping the accumulation order.
                let left = (n0 - self.base) as usize + 1;
                let skip = self.half.saturating_sub(left);
                let first = left.saturating_sub(self.half);
                let row = &self.table[phase * taps..(phase + 1) * taps];
                let mut acc = 0.0f32;
                for (&h, &sample) in row[skip..].iter().zip(&self.buf[first..]) {
                    acc += h * sample;
                }
                out.push(acc);
                self.next_out += 1;
            }
        }
        // Drop input no longer needed.
        let next_center = self.next_out * self.p / self.q;
        let keep_from = (next_center as i64 - self.half as i64 + 1).max(self.base as i64) as u64;
        let drop = (keep_from - self.base) as usize;
        if drop > 0 {
            self.buf.drain(..drop);
            self.base = keep_from;
        }
    }

    /// Drain only when retiring a stream. Exactly half a filter of lookahead
    /// releases all output centers before the input end, with no extra time.
    pub fn finish(mut self) -> Vec<f32> {
        self.process(&vec![0.0; self.half])
    }
}

/// Averages interleaved channels into mono.
pub fn downmix(interleaved: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return interleaved.to_vec();
    }
    let scale = 1.0 / channels as f32;
    interleaved.chunks_exact(channels).map(|frame| frame.iter().sum::<f32>() * scale).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: u32, freq: f64, seconds: f64, amp: f32) -> Vec<f32> {
        (0..(rate as f64 * seconds) as usize)
            .map(|i| amp * (2.0 * std::f64::consts::PI * freq * i as f64 / f64::from(rate)).sin() as f32)
            .collect()
    }

    fn rms(x: &[f32]) -> f64 {
        (x.iter().map(|&v| f64::from(v) * f64::from(v)).sum::<f64>() / x.len() as f64).sqrt()
    }

    fn run(rate: u32, input: &[f32], chunk: usize) -> Vec<f32> {
        let mut r = Resampler::new(rate).unwrap();
        let mut out: Vec<_> = input.chunks(chunk).flat_map(|c| r.process(c)).collect();
        out.extend(r.finish());
        out
    }

    #[test]
    fn output_length_follows_the_ratio_for_common_device_rates() {
        for rate in [48_000u32, 44_100, 32_000, 16_000, 22_050, 96_000, 8_000, 11_025] {
            let input = sine(rate, 440.0, 2.0, 0.5);
            let out = run(rate, &input, 480);
            assert_eq!(out.len(), 32_000, "rate {rate}");
        }
    }

    #[test]
    fn finishing_a_stream_keeps_the_last_window_without_extending_it() {
        for rate in [8_000, 16_000, 22_050, 44_100, 48_000, 96_000, 384_000] {
            let boundary = (rate * 8 / 5) as usize; // 50 complete 512-sample VAD windows
            for len in [0, 1, 11, boundary - 1, boundary, boundary + 1] {
                let expected = (len * TARGET_RATE as usize).div_ceil(rate as usize);
                let mut input = vec![0.0; len];
                if let Some(last) = input.last_mut() {
                    *last = 0.75;
                }
                let out = run(rate, &input, 481);
                let mut padded = input;
                padded.resize(len + 512, 0.0);
                let reference = Resampler::new(rate).unwrap().process(&padded);
                assert_eq!(out.len(), expected, "rate {rate}, {len} frames");
                assert_eq!(out, reference[..expected], "rate {rate}, {len} frames");
                assert_eq!(run(rate, &vec![0.0; len], 481), vec![0.0; expected]);
            }
        }
    }

    #[test]
    fn in_band_tone_keeps_its_level_and_out_of_band_tone_is_rejected() {
        let tone = run(48_000, &sine(48_000, 1_000.0, 1.0, 0.5), 480);
        let level = rms(&tone[4000..12_000]);
        assert!((level - 0.5 / 2f64.sqrt()).abs() < 0.01, "level {level}");
        // 12 kHz at 48 kHz would alias to 4 kHz; the filter must remove it
        let alias = run(48_000, &sine(48_000, 12_000.0, 1.0, 0.5), 480);
        assert!(rms(&alias[4000..12_000]) < 0.01, "alias level {}", rms(&alias[4000..12_000]));
        // 44.1 kHz (non-integer ratio)
        let t441 = run(44_100, &sine(44_100, 1_000.0, 1.0, 0.5), 441);
        assert!((rms(&t441[4000..12_000]) - 0.5 / 2f64.sqrt()).abs() < 0.01);
    }

    #[test]
    fn zero_packets_leave_the_next_sound_on_the_same_clock() {
        let rate = 44_100;
        let mut signal = vec![0.0; 105_337];
        signal.extend(sine(rate, 800.0, 0.25, 0.8));
        let single_packet = run(rate, &signal, signal.len());
        let small_packets = run(rate, &signal, 441);
        assert_eq!(single_packet, small_packets);
        assert!(small_packets[..38_200].iter().all(|&sample| sample == 0.0));
        assert!(small_packets[38_200..].iter().any(|&sample| sample > 0.5));
    }

    #[test]
    fn chunking_does_not_change_the_result() {
        let input = sine(44_100, 700.0, 1.0, 0.4);
        let a = run(44_100, &input, 441);
        let b = run(44_100, &input, 1_000_003);
        let c = run(44_100, &input, 7);
        let n = a.len().min(b.len()).min(c.len());
        for i in 0..n {
            assert!((a[i] - b[i]).abs() < 1e-5 && (a[i] - c[i]).abs() < 1e-5, "sample {i}");
        }
    }

    #[test]
    fn same_rate_is_a_near_identity_after_the_start() {
        let input = sine(16_000, 500.0, 0.5, 0.5);
        let out = run(16_000, &input, 160);
        for i in 200..out.len() - 10 {
            assert!((out[i] - input[i]).abs() < 0.02, "{i}: {} vs {}", out[i], input[i]);
        }
    }

    #[test]
    fn insane_rates_are_refused() {
        assert!(Resampler::new(100).is_none());
        assert!(Resampler::new(1_000_000).is_none());
        assert!(Resampler::new(44_101).is_none());
    }

    #[test]
    fn downmix_averages_channels() {
        assert_eq!(downmix(&[1.0, 0.0, 0.5, 0.5], 2), vec![0.5, 0.5]);
        assert_eq!(downmix(&[1.0, 2.0], 1), vec![1.0, 2.0]);
        assert_eq!(downmix(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], 3), vec![2.0, 5.0]);
    }
}
