import Accelerate
import Foundation

/// Disposable local analysis only. No filtered samples are used for
/// speaker evidence, saved audio, playback, synchronization or cloud ASR.
struct QuietRoom {
  static let quietPeak: Float = 0.0625
  private static let size = 512
  private static let hop = size / 2
  private static let window = (0..<size).map { sin(Float.pi * (Float($0) + 0.5) / Float(size)) }

  let probe: [Float]?
  private let voiced: [Int]

  init?(_ source: ArraySlice<Float>) {
    guard let analysis = Self.analyze(source, purpose: .detection) else { return nil }
    voiced = analysis.voiced
    let peak = vDSP.maximumMagnitude(analysis.filtered)
    probe = voiced.count >= 4 && peak > 0 && peak.isFinite
      ? vDSP.multiply(0.375 / peak, analysis.filtered) : nil
  }

  func supports(_ interval: Range<Int>) -> Bool {
    voiced.lazy.filter { interval.contains($0) }.prefix(4).count == 4
  }

  // A very steady motor or a two-note signal can decode as a short word.
  // Only question a manual *reading*. Keep the original clip for playback.
  private static func onlyTones(_ samples: [Float]) -> Bool {
    let n = 32_768
    guard (PCM.rate / 2...2 * PCM.rate).contains(samples.count),
          let transform = try? vDSP.DiscreteFourierTransform(count: n, direction: .forward,
            transformType: .complexComplex, ofType: Float.self) else { return false }
    let spectrum = transform.transform(real: samples + repeatElement(0, count: n - samples.count),
                                       imaginary: [Float](repeating: 0, count: n))
    var power = vDSP.add(vDSP.square(spectrum.real), vDSP.square(spectrum.imaginary))
    power.removeLast(n / 2)
    let total = vDSP.sum(power)
    guard total > 0 else { return false }
    var peaks = [Int]()
    for _ in 0..<2 {
      let index = Int(vDSP.indexOfMaximum(power).0)
      guard index > 16, index + 16 < power.count else { return false }
      peaks.append(index)
      for i in (index - 16)...(index + 16) { power[i] = 0 }
    }
    // Two narrow bands (about ±8 Hz) must account for 95% of the energy.
    guard vDSP.sum(power) <= 0.05 * total else { return false }

    // A beep can be much louder than the answer. Cancel both frequencies
    // on a disposable copy, using two delays to avoid masking a harmonic.
    // Allow the two switch transients, but protect even a weak syllable
    // elsewhere (above quantization noise or -30 dB relative to the peak).
    let peak = stride(from: 0, through: samples.count - size, by: size).map {
      vDSP.sumOfSquares(samples[$0..<($0 + size)])
    }.max() ?? 0
    let floor = max(peak / 1024, 4 * Float(size) / (32768 * 32768))
    for lag in [8, 16] {
      var residual = samples
      for index in peaks {
        let weight = 2 * cos(2 * Float.pi * Float(index * lag) / Float(n))
        for i in 0..<(residual.count - 2 * lag) {
          residual[i] = residual[i] + residual[i + 2 * lag] - weight * residual[i + lag]
        }
        residual.removeLast(2 * lag)
      }
      var bursts = 0
      for start in stride(from: 0, to: residual.count, by: size) {
        if vDSP.sumOfSquares(residual[start..<min(start + size, residual.count)]) > floor { bursts += 1 }
        if bursts > 2 { return false }
      }
    }
    return true
  }

  // A manually selected reply usually has 750 ms of lead-in but only
  // 200 ms of release. Estimate the floor *inside* that selection. Include
  // every excursion and sufficient context in both independent readings.
  static func review(_ first: String, samples: [Float], decode: ([Float]) throws -> String) -> String {
    if let key = SpeechWindow.revisableKey(first), !key.isEmpty, !first.contains(where: \.isWhitespace),
       onlyTones(samples) { return "" }
    // The full pass sometimes expands a single Mandarin syllable into
    // "Okay". Only this local, two-window check may reconsider it. Keep
    // initials, directions, numbers and negatives locked.
    guard (PCM.rate...4 * PCM.rate).contains(samples.count),
          let word = SpeechWindow.shortKey(first), !word.isEmpty,
          !first.contains(where: \.isWhitespace),
          !word.unicodeScalars.contains(where: { (0x3400...0x9fff).contains($0.value) }) else { return first }
    let quiet = vDSP.maximumMagnitude(samples) <= quietPeak
    guard (quiet && word == "okay") || SpeechWindow.revisableKey(first) != nil else { return first }
    let left: [Float], right: [Float]
    if let analysis = analyze(samples[...], purpose: .review), let band = analysis.foreground {
      guard analysis.voiced.count >= 4 else { return first }
      let wider = (band.lowerBound - 1280)..<min(samples.count, band.upperBound + 640)
      left = Array(analysis.gentle[wider])
      right = Array(analysis.filtered[band])
    } else {
      // No reliable noise reference. Change just the framing and keep
      // every sample. Never manufacture a new onset for a clipped word.
      let opening = vDSP.meanSquare(samples.prefix(3 * size))
      let peak = stride(from: 0, through: samples.count - size, by: hop)
        .map { vDSP.meanSquare(samples[$0..<($0 + size)]) }.max() ?? 0
      guard word.utf8.allSatisfy({ $0 < 128 }), 2 * opening < peak,
            SpeechWindow.hasModulatedVoice(samples[...]) else { return first }
      if let start = samples.firstIndex(where: { $0 != 0 }),
         let end = samples.lastIndex(where: { $0 != 0 }),
         quiet ? (320..<(PCM.rate / 2)).contains(max(start, samples.count - end - 1))
               : min(start, samples.count - end - 1) >= 320,
         (6401...2 * PCM.rate).contains(end - start + 1) {
        // The shared quiet retry already handles long digital margins.
        // A full-level reply gets no such retry. Require real silence on
        // both sides before removing any padding from that selection.
        let margin = [Float](repeating: 0, count: 240)
        right = Array(samples[start...end])
        left = margin + right + margin
      } else {
        guard quiet else { return first }
        left = [Float](repeating: 0, count: hop) + samples + repeatElement(0, count: hop)
        right = [Float](repeating: 0, count: 640) + samples
      }
    }
    guard let candidate = try? decode(left),
          let key = SpeechWindow.shortKey(candidate), SpeechWindow.allHan(key),
          let check = try? decode(right),
          SpeechWindow.shortKey(check) == key else { return first }
    return candidate
  }

  private enum Purpose { case detection, review }
  private struct Analysis {
    var filtered: [Float]
    var gentle: [Float]
    var foreground: Range<Int>?
    var voiced: [Int] = []
  }

  private static func analyze(_ source: ArraySlice<Float>, purpose: Purpose) -> Analysis? {
    let n = Self.size, step = Self.hop
    guard source.count >= (purpose == .review ? PCM.rate : 2 * PCM.rate) else { return nil }
    let count = (source.count + step - 1) / step
    let edges = purpose == .review ? Array(1...20) + Array((count - 8)..<count)
                                   : Array(1...22) + Array((count - 22)..<count)
    // Only estimate a background if both ends have the same steady
    // floor. Exact silence, an onset, a tap or a changing room all veto it.
    let input = [Float](repeating: 0, count: step) + source +
      [Float](repeating: 0, count: (count + 1) * step - source.count)
    let levels = edges.map { i in
      let start = i * step
      return vDSP.sumOfSquares(input[start..<(start + n)])
    }
    let floor = vDSP.mean(levels)
    guard floor > 0, levels.allSatisfy({ $0 >= floor / 4 && $0 <= floor * 3 }),
          let forward = try? vDSP.DiscreteFourierTransform(count: n, direction: .forward,
                                                           transformType: .complexComplex, ofType: Float.self),
          let inverse = try? vDSP.DiscreteFourierTransform(count: n, direction: .inverse,
                                                           transformType: .complexComplex, ofType: Float.self)
    else { return nil }

    struct Spectrum {
      var real, imaginary: [Float]
      let power: [Float]
    }
    let zero = [Float](repeating: 0, count: n)
    func spectrum(_ i: Int) -> Spectrum {
      let start = i * step
      let frame = vDSP.multiply(input[start..<(start + n)], Self.window)
      let bins = forward.transform(real: frame, imaginary: zero)
      let power = vDSP.add(vDSP.square(bins.real), vDSP.square(bins.imaginary))
      return Spectrum(real: bins.real, imaginary: bins.imaginary, power: power)
    }
    var noise = zero
    for index in edges { noise = vDSP.add(noise, spectrum(index).power) }
    noise = vDSP.divide(noise, Float(edges.count))

    let empty = [Float](repeating: 0, count: input.count)
    var result = Analysis(filtered: empty, gentle: purpose == .review ? empty : [])
    if purpose == .review {
      let power = (0...count).map { i in vDSP.sumOfSquares(input[(i * step)..<(i * step + n)]) }
      guard let peak = power.max(), peak > 4 * floor else { return nil }
      let active = power.indices.filter { power[$0] > max(1.8 * floor, 0.0005 * peak) }
      guard active.count >= 4, let first = active.first, let last = active.last,
            (last - first) * step <= 2 * PCM.rate, first * step >= 4480 else { return nil }
      result.foreground = (first * step - 1920)..<min(source.count, last * step + 1920)
    }
    // Keep only three spectra at once. A half-sine window applied on
    // analysis and synthesis sums to one with a 50% overlap.
    var frame = spectrum(0)
    var previous = frame.power
    func addFrame(_ output: inout [Float], at index: Int, ratio: [Float]) {
      // Leave at least 5.5% so transitions do not become hard cuts.
      let gain = vDSP.threshold(vDSP.subtract(zero, ratio), to: -0.945, with: .clampToThreshold)
      let mask = vDSP.add(1, gain)
      let filtered = inverse.transform(real: vDSP.multiply(frame.real, mask),
                                       imaginary: vDSP.multiply(frame.imaginary, mask))
      let part = vDSP.divide(vDSP.multiply(filtered.real, Self.window), Float(n))
      output.withUnsafeMutableBufferPointer { buffer in
        guard let base = buffer.baseAddress else { return }
        let start = base + index * step
        vDSP_vadd(start, 1, part, 1, start, 1, vDSP_Length(n))
      }
    }
    for index in 0...count {
      let next = index == count ? frame : spectrum(index + 1)
      if Self.hasStructure(frame.power, over: noise) { result.voiced.append(index * step) }
      // Four times the smoothed power. The two strengths remove 2.5
      // and 1.6 times the estimated floor, respectively.
      let smoothed = vDSP.add(vDSP.add(previous, next.power), vDSP.multiply(2, frame.power))
      let ratio = vDSP.divide(vDSP.multiply(10, noise), vDSP.add(1e-12, smoothed))
      addFrame(&result.filtered, at: index, ratio: ratio)
      if purpose == .review { addFrame(&result.gentle, at: index, ratio: vDSP.multiply(0.64, ratio)) }
      previous = frame.power
      frame = next
    }
    let span = step..<(step + source.count)
    result.filtered = Array(result.filtered[span])
    if purpose == .review { result.gentle = Array(result.gentle[span]) }
    return result
  }

  // A single strong frequency can just be an alert. Require two separated
  // peaks in the voice band and reject broadband bursts without structure.
  private static func hasStructure(_ power: [Float], over noise: [Float]) -> Bool {
    let band = 3..<106 // 94 Hz through 3.3 kHz
    var strongest = 0, peak: Float = 0, sum: Float = 0
    for bin in band {
      let value = power[bin] / (noise[bin] + 1e-12)
      sum += value
      if value > peak { strongest = bin; peak = value }
    }
    guard peak > max(24, sum * 0.1) else { return false }
    let secondary = max(15, sum * 0.02)
    return band.contains { abs($0 - strongest) >= 3 && power[$0] > secondary * (noise[$0] + 1e-12) }
  }
}

extension QuietRoom {
  // In an entirely quiet recording a single tap can dominate every
  // detector pass. Look for short, separated rises above the local floor.
  // These ranges only nominate audio for the independent speech check.
  // Return offsets relative to the slice, on the same clock as the VAD.
  static func isolatedReplies(_ samples: ArraySlice<Float>, lead: Int, tail: Int, whole: Bool) -> [Range<Int>] {
    if samples.count <= 2 * PCM.rate {
      return whole && SpeechWindow.hasModulatedVoice(samples) ? [0..<samples.count] : []
    }
    return rises(samples, lead: lead, tail: tail, whole: whole, recoverOnset: false).map(\.voice)
  }

  // A tap can set the gain for a much softer answer. A short answer
  // above the tap cutoff may itself have been split. Only reconsider a
  // complete, isolated rise with real quiet on both sides. The clip is
  // on the original clock and the VAD evidence is relative to the clip.
  static func missingReplies(_ samples: ArraySlice<Float>, excluding existing: ArraySlice<Range<Int>>,
                             lead: Int, tail: Int) -> [(clip: Range<Int>, voice: Range<Int>)] {
    guard samples.count >= 2 * tail + 3 * size else { return [] }
    let peak = vDSP.maximumMagnitude(samples)
    guard peak > 0 else { return [] }
    var result = [(clip: Range<Int>, voice: Range<Int>)]()
    for (voice, quietStart) in rises(samples, lead: tail, tail: tail, whole: false, recoverOnset: true) {
      let onset = samples.startIndex + voice.lowerBound
      let release = samples.startIndex + voice.upperBound
      // Shorten only the optional lead. Never take samples from an
      // earlier clip or use a nearby sound to confirm this one.
      let previous = existing.last { $0.lowerBound < release }
      let start = max(onset - lead, samples.startIndex + quietStart, previous?.upperBound ?? 0,
                      result.last?.clip.upperBound ?? 0)
      let end = release + tail
      guard start + tail <= onset, !existing.contains(where: { $0.overlaps(start..<end) }) else { continue }
      let local = vDSP.maximumMagnitude(samples[onset..<release])
      guard local > quietPeak || 4 * local < peak,
            local == vDSP.maximumMagnitude(samples[start..<end]) else { continue }
      result.append((start..<end, (onset - start)..<(release - start)))
    }
    return result
  }

  private static func rises(_ samples: ArraySlice<Float>, lead: Int, tail: Int,
                            whole: Bool, recoverOnset: Bool) -> [(voice: Range<Int>, quietStart: Int)] {
    let energy = stride(from: samples.startIndex, to: samples.endIndex, by: size).map { start in
      vDSP.sumOfSquares(samples[start..<min(samples.endIndex, start + size)])
    }
    let floor = energy.sorted()[energy.count / 4]
    // Ignore quantization noise even when most of the recording is zero.
    let threshold = max(4 * floor, Float(size) / (32768 * 32768))
    let active = energy.indices.filter { energy[$0] > threshold }
    var result = [(voice: Range<Int>, quietStart: Int)]()
    var i = 0
    while i < active.count {
      let first = i
      i += 1
      // Join syllables up to eight 32 ms frames apart. Never treat a
      // fragment of a longer utterance as a separate short answer.
      while i < active.count && active[i] - active[i - 1] <= 8 { i += 1 }
      var start = active[first] * size
      var end = min(samples.count, (active[i - 1] + 1) * size)
      guard i - first >= 3, end - start <= 2 * PCM.rate,
            active[first..<i].contains(where: { energy[$0] > 8 * floor }) else { continue }
      let signal = samples[(samples.startIndex + start)..<(samples.startIndex + end)]
      if !SpeechWindow.hasModulatedVoice(signal) {
        // A weak onset can fall just before the first active frame.
        // Keep successful windows unchanged. Only exact silence on both
        // sides can delimit a missed onset inside the adjacent frame.
        guard recoverOnset, start >= size, end + size <= samples.count else { continue }
        let nearby = samples[(signal.startIndex - size)..<(signal.endIndex + size)]
        guard let left = nearby.firstIndex(where: { $0 != 0 }), left < signal.startIndex,
              let right = nearby.lastIndex(where: { $0 != 0 }),
              min(left - nearby.startIndex, nearby.endIndex - right - 1) >= 320,
              SpeechWindow.hasModulatedVoice(nearby) else { continue }
        start = left - samples.startIndex
        end = right + 1 - samples.startIndex
      }
      let quietStart = first == 0 ? 0 : (active[first - 1] + 1) * size
      // A cut edge next to a voice, music or a tap may itself sound
      // like a syllable. Require both quiet margins inside a gap.
      guard end - start <= 2 * PCM.rate,
            whole || (start >= lead && end + tail <= samples.count),
            first == 0 || start - lead >= quietStart,
            i == active.count || end + tail <= active[i] * size,
            result.last.map({ start - lead >= $0.voice.upperBound + tail }) ?? true else { continue }
      result.append((start..<end, quietStart))
    }
    return result
  }

  // Only a positive, independent speech classification can add one of
  // these replies. A missing tagger or a failed check leaves earlier
  // detections intact. Never use this normalized copy for attribution.
  static func confirmsSpeech(_ source: ArraySlice<Float>, using music: any MusicTagging,
                             whole: Bool = false) -> Bool {
    guard !source.isEmpty else { return false }
    let peak = vDSP.maximumMagnitude(source)
    guard peak > 0, peak.isFinite else { return false }
    let target: Float = 0.375
    let probe = vDSP.multiply(target / peak, source)
    guard let tags = try? music.probabilities(MusicTaggingPolicy.window(probe)),
          !tags.isEmpty, !MusicTaggingPolicy.isMusic(tags) else { return false }
    if MusicTaggingPolicy.isSpeechOverMusic(tags) { return true }

    // Give a short, complete reply a full classifier window.
    // A tap can dominate a whole clip. Require a 32 ms frame with RMS
    // at least a quarter of the peak before adding any detector silence.
    guard whole, MusicTaggingPolicy.acceptedSamples.contains(probe.count), probe.count <= 2 * PCM.rate,
          stride(from: 0, through: probe.count - size, by: hop).contains(where: { i in
            vDSP.meanSquare(probe[i..<(i + size)]) * 16 >= target * target
          }) else { return false }
    let padded = probe + repeatElement(Float.zero, count: MusicTaggingPolicy.windowSamples - probe.count)
    guard let check = try? music.probabilities(padded[...]) else { return false }
    return !MusicTaggingPolicy.isMusic(check) && MusicTaggingPolicy.isSpeechOverMusic(check)
  }

  // A nearby louder voice can set the gain for an entire half minute.
  // Track the local peak in the detector copy, keeping one second of
  // headroom on each side. Preserve the grid and the original duration.
  static func evenLevel(_ samples: ArraySlice<Float>) -> [Float]? {
    guard samples.count > 6 * PCM.rate else { return nil }
    let hop = size
    let peaks = stride(from: samples.startIndex, to: samples.endIndex, by: hop).map {
      vDSP.maximumMagnitude(samples[$0..<min($0 + hop, samples.endIndex)])
    }
    guard let peak = peaks.max(), peak > 0, peak.isFinite else { return nil }
    let levels = peaks.indices.map { i in
      peaks[max(0, i - 32)..<min(i + 33, peaks.count)].max() ?? peak
    }
    guard levels.contains(where: { $0 > 0 && 4 * $0 < peak }) else { return nil }
    let gains = levels.map { 0.375 / max($0, peak / 12) }
    var output = Array(samples)
    for i in gains.indices {
      let a = gains[i]
      let b = gains[min(i + 1, gains.count - 1)]
      let start = i * hop
      for j in start..<min(start + hop, output.count) {
        output[j] *= a + (b - a) * Float(j - start) / Float(hop)
      }
    }
    return output
  }
}
