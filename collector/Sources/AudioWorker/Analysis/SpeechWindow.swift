import Foundation

/// One authorized 16 kHz recognition window. Never use these copies for VAD,
/// speaker evidence, playback, sample positions, or deciding what to keep.
package enum SpeechWindow {
  private static let rate = 16_000
  private static let quietPeak: Float = 2048 / 32768

  // A gap has no speaker identity to inherit. A short VAD hit inside
  // the gap still protects it from the noise-only timing check.
  package static func reply(_ samples: [Float], models: any Inference, unconfirmed: Bool = true) throws -> String {
    guard let start = samples.firstIndex(where: { $0 != 0 }),
          let last = samples.lastIndex(where: { $0 != 0 }) else { return "" }
    let first = try models.timedText(padded(samples))
    let text = recover(first.text, samples: samples, start: start, last: last) { try models.transcribe($0).text }
    if case .word(let raw, let time) = first.timing,
       supportsOriginalWord(first.text, raw: raw, time: time, samples: samples, signal: start...last) {
      if text == first.text { return text }
      // Two tight crops can agree on a different script. Keep a complete
      // answer only if moving the entire recording by 300 ms also moves
      // that same word by 300 ms, within one 60 ms token step.
      if min(start, samples.count - last - 1) >= rate / 5,
         let other = shortKey(text), allHan(other),
         case .word(let word, let shifted) = try? models.wordTiming([Float](repeating: 0, count: 4800) + samples),
         wholeWord(word) == wholeWord(first.text), abs(shifted - time - 0.3) < 0.061 {
        return first.text
      }
    }
    if unconfirmed && unsupportedReply(text, samples: samples, original: first.timing, probe: models.wordTiming) {
      return ""
    }
    return text
  }

  // Timing describes the last token. "A way" cannot corroborate "Away"
  // even though both readings have the same punctuation-free key.
  private static func wholeWord(_ text: String) -> String? {
    guard let key = shortKey(text), key.utf8.count >= 2, key.utf8.allSatisfy({ $0 < 128 }),
          text.lowercased().contains(key) else { return nil }
    return key
  }

  // A shifted decode can put a real word in the artificial silence. Trust
  // the original position only near a sustained rise above the earlier
  // room level. This can defend an existing word, never add one.
  private static func supportsOriginalWord(_ text: String, raw: String, time: Float,
                                           samples: [Float], signal: ClosedRange<Int>) -> Bool {
    guard samples.count <= 2 * rate, signal.count > 6400, (0.5...2).contains(time),
          let key = wholeWord(text), wholeWord(raw) == key else { return false }
    let center = Int((time * Float(rate)).rounded())
    guard signal.contains(center) else { return false }
    let baseline = samples.prefix(center - 4800)
    let floor = baseline.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(baseline.count)
    let size = 512, end = min(center + 3840, samples.count)
    var run = 0
    for i in stride(from: center - 3840, through: end - size, by: size) {
      let frame = samples[i..<(i + size)]
      let energy = frame.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(size)
      let peak = Double(frame.reduce(Float.zero) { max($0, abs($1)) })
      // A burst of noise can sustain the same level. Require the same
      // short-lag correlation used for voiced frames before skipping
      // the independent timestamp checks.
      let sustained = energy > 8 * floor && energy * 64 >= peak * peak && correlation(frame, lag: 1) > 0.85
      run = sustained ? run + 1 : 0
      // A separate syllable in the same window is not evidence. The run
      // must reach the word time, within one 60 ms token step.
      if run >= 3 && i - 2 * size <= center + 960 && i + size >= center - 960 { return true }
    }
    return false
  }

  // A device may hold its last sample or repeat a sample pair at the
  // edges. Ignore only exact runs lasting 20 ms or more, and only in
  // the optional retry. An interior interruption keeps its full length.
  private static func retrySignal(_ input: ArraySlice<Float>) -> ArraySlice<Float> {
    guard input.count >= 320 else { return input }
    var lo = input.startIndex, hi = input.endIndex
    var i = lo + 2
    while i < hi && input[i] == input[i - 2] { i += 1 }
    if i - lo >= 320 {
      lo = i
      while lo < hi && input[lo] == 0 { lo += 1 }
    }
    if hi - lo >= 320 {
      i = hi - 2
      while i > lo && input[i - 1] == input[i + 1] { i -= 1 }
      if hi - i >= 320 {
        hi = i
        while hi > lo && input[hi - 1] == 0 { hi -= 1 }
      }
    }
    return input[lo..<hi]
  }

  private static func recover(_ original: String, samples: [Float], start: Int, last: Int,
                              decode: ([Float]) throws -> String) -> String {
    // Keep the full-window result unless there is independent evidence
    // for a short reply. In particular, never trim the first pass.
    guard let key = revisableKey(original) else { return original }
    let full = samples[start...last]
    guard full.allSatisfy({ abs($0) <= quietPeak }) else { return original }
    let signal = retrySignal(full)
    guard !signal.isEmpty else { return original }
    let peak = signal.reduce(Float.zero) { max($0, abs($1)) }
    let silence = max(signal.startIndex, samples.count - signal.endIndex)
    let retry: (Int) -> [Float]
    let isolated = (1280...2 * rate).contains(signal.count) && silence >= 320
    if isolated {
      // Digital padding is a frequent cause of language flips on terse
      // answers. Do not rewrite a complete Chinese response on that basis.
      guard !allHan(key), signal.contains(where: { $0 < 0 }), signal.contains(where: { $0 > 0 }),
            signal.lazy.filter({ $0 != 0 }).prefix(800).count == 800 else { return original }
      if signal.count <= 6400 {
        retry = { margin in paddedReply(signal, peak: peak, margin: margin) }
      } else if silence >= rate / 2 {
        retry = { margin in
          padded([Float](repeating: 0, count: margin) + signal + [Float](repeating: 0, count: margin))
        }
      } else { return original }
      // A pair of key clicks can fill a short dithered window. Never
      // use the more permissive long-phrase check for that retry.
      guard hasVoicing(signal, minimumFrames: 3) || (signal.count > 6400 && hasModulatedVoice(signal)) else { return original }
    } else if let range = foreground(samples) {
      // In room noise the loud centre may be just one vowel. Cutting
      // away the quieter consonants can make both retries agree on a
      // different word. Require a longer voiced signal before cropping.
      let voice = samples[range]
      if key.isEmpty {
        guard changesDirection(voice), hasVoicing(voice, minimumFrames: 6),
              hasModulatedVoice(voice) else { return original }
      } else if !hasVoicing(voice, minimumFrames: 6) && !hasModulatedVoice(voice) {
        return original
      }
      retry = { context in
        return padded(Array(samples[(range.lowerBound - context)..<(range.upperBound + context)]))
      }
    } else {
      return original
    }
    // Keep a verbatim result. Two distinct windows must agree, even when
    // speech starts at sample zero. An optional retry may fail independently.
    let first = retry(isolated ? 240 : 640)
    guard first != samples, let candidate = try? decode(first),
          let other = shortKey(candidate), !other.isEmpty, key != other,
          !allHan(key) || other.contains(key) else { return original }
    // Do not turn a single reply into a stutter or extend a word
    // solely by repeating its last letter.
    if let last = key.last, other.hasPrefix(key), other.dropFirst(key.count).allSatisfy({ $0 == last }) {
      return original
    }
    // Two short windows can agree on an unrelated English reply.
    // Only complete an existing spelling when the silence is exact.
    guard allHan(other) || (isolated && !key.isEmpty && other.utf8.allSatisfy({ $0 < 128 }) &&
                            other.hasPrefix(key)) else { return original }
    let second = retry(isolated ? 0 : 1280)
    guard second != first, second != samples,
          let check = try? decode(second), shortKey(check) == other else { return original }
    // After an empty full pass, two tight crops can both call a pulsing
    // alarm a word. Give 160 ms of the original room on each side a veto.
    if !isolated && key.isEmpty {
      let wide = retry(2560)
      guard wide != first, wide != second, wide != samples,
            let check = try? decode(wide), shortKey(check) == other else { return original }
    }
    return candidate
  }

  package static func padded(_ input: [Float]) -> [Float] {
    guard input.count < rate / 2 else { return input }
    return input + repeatElement(0, count: rate / 2 - input.count)
  }

  // Only for unconfirmed gaps. A real word should move with the recording.
  // A failed probe or missing timestamps never justify dropping a word.
  private static func unsupportedReply(_ text: String, samples: [Float], original: WordTiming?,
                                       probe: ([Float]) throws -> WordTiming?) -> Bool {
    guard (rate / 4...20 * rate).contains(samples.count), let key = shortKey(text),
          !key.isEmpty, key.unicodeScalars.count == 1 || (key.utf8.allSatisfy { $0 < 128 } && !text.contains(where: \.isWhitespace)),
          samples.allSatisfy({ abs($0) <= quietPeak }) else { return false }
    func shifted(_ lead: Int, _ tail: Int) -> WordTiming? {
      let input = [Float](repeating: 0, count: lead) + samples + repeatElement(Float(0), count: tail)
      return try? probe(input)
    }
    // Some noises produce a different word at the start of each decode,
    // even with 720 ms and 1320 ms of exact silence before the audio.
    // Treat an explicit stop separately from an unavailable measurement.
    func stationaryKey(_ reading: WordTiming) -> String? {
      switch reading {
      case .punctuation: return ""
      case .word(let word, let time):
        guard (0...0.30).contains(time), let value = shortKey(word),
              !value.isEmpty, value != key else { return nil }
        return value
      }
    }

    guard let first = shifted(11520, 3200) else { return false }
    // With no pitch movement, two reads that put every word at least
    // four 60 ms steps before the source already contradict the audio.
    let beforeAudio: Bool
    if case .word(_, let time) = first {
      guard (0...0.48).contains(time) else { return false }
      beforeAudio = !hasModulatedVoice(samples[...], protecting: true)
    } else { beforeAudio = false }

    var second: WordTiming?
    if beforeAudio {
      guard let reading = shifted(21120, 3840) else { return false }
      if case .word(_, let time) = reading { return (0...1.08).contains(time) }
      second = reading
    }

    // A fluctuating signal could still be a real soft reply. Only question
    // the unmodified first word, with a full second of input for context.
    guard samples.count >= rate, case .word(let raw, let time) = original,
          (0...0.30).contains(time), shortKey(raw) == key,
          let firstKey = stationaryKey(first) else { return false }
    let onset = samples.prefix(rate / 2)
    guard !hasVoicing(onset, minimumFrames: 3, protecting: true) else { return false }
    let silentOnset = time <= 0.24 && !hasModulatedVoice(onset, protecting: true)
    let longBed = firstKey.isEmpty && silentOnset && samples.count >= 2 * rate &&
      !changesDirection(samples[...])
    let unstable = !decisions.contains(key) && (!firstKey.isEmpty || silentOnset) &&
      !hasVoicing(samples[...], minimumFrames: 3, protecting: true)
    guard longBed || unstable, let reading = second ?? shifted(21120, 3840),
          let secondKey = stationaryKey(reading) else { return false }
    if firstKey.isEmpty && secondKey.isEmpty {
      // Long blank prefixes can erase a real one-syllable reply. On a
      // changing onset, try a smaller shift before discarding it. Keep
      // the original only, never a new word from this check.
      guard key.unicodeScalars.count == 1, samples.count <= 2 * rate,
            changesDirection(onset), hasModulatedVoice(samples[...], protecting: true) else { return true }
      guard let check = shifted(4800, 0) else { return false }
      guard case .word(let token, let moved) = check else { return true }
      return shortKey(token) != key || abs(moved - time - 0.3) >= 0.061
    }
    if firstKey.isEmpty || secondKey.isEmpty { return unstable && silentOnset }
    guard !changesDirection(samples[...]) else { return false }
    if firstKey != secondKey { return true }
    // A rattling input can lock the replacement word to exactly the
    // same silent frame while the audio moves by ten token steps.
    guard key.unicodeScalars.count == 1, time <= 0.24,
          case .word(_, let a) = first, case .word(_, let b) = reading else { return false }
    return a == b
  }

  // Look for changing periodicity within the active part of the signal.
  // Allow 96 ms of strong pitch or twice as much weaker, masked periodicity.
  // Digital padding and a steady motor must not supply the modulation.
  static func hasModulatedVoice(_ samples: ArraySlice<Float>, protecting: Bool = false) -> Bool {
    guard let first = samples.firstIndex(where: { $0 != 0 }),
          let last = samples.lastIndex(where: { $0 != 0 }) else { return false }
    let frames = frames(samples[first...last])
    let peak = referencePower(frames, protecting: protecting)
    var strong = 0, weak = 0
    var low = 1.0, high = 0.0
    for (frame, energy) in frames where energy * 16 > peak {
      let adjacent = correlation(frame, lag: 1)
      var pitch = 0.0
      if adjacent > 0.4 {
        for delay in stride(from: 40, through: 244, by: 4) {
          pitch = max(pitch, correlation(frame, lag: delay))
        }
        if pitch > 0.35 { weak += 1 }
        if adjacent > 0.85 && pitch > 0.6 { strong += 1 }
      }
      low = min(low, pitch)
      high = max(high, pitch)
      if high - low >= 0.2 && (strong >= 6 || weak >= 12) { return true }
    }
    return false
  }

  private static func correlation(_ frame: ArraySlice<Float>, lag: Int) -> Double {
    var cross = 0.0, norm = 0.0
    for j in (frame.startIndex + lag)..<frame.endIndex {
      let x = Double(frame[j]), y = Double(frame[j - lag])
      cross += x * y
      norm += x * x + y * y
    }
    return norm > 0 ? 2 * cross / norm : 0
  }

  private static func frames(_ samples: ArraySlice<Float>) -> [(ArraySlice<Float>, Double)] {
    let size = 512
    let starts = stride(from: samples.startIndex, through: samples.endIndex - size, by: size / 2)
    return starts.map { start in
      let frame = samples[start..<(start + size)]
      return (frame, frame.reduce(0) { $0 + Double($1) * Double($1) })
    }
  }

  // A single click can dominate two adjacent half-overlapping frames.
  // When protecting an existing word, a sample louder than the rest of
  // its frame combined must not set the reference for the whole clip.
  private static func referencePower(_ frames: [(ArraySlice<Float>, Double)], protecting: Bool) -> Double {
    var peak = 0.0
    for (frame, power) in frames where power > peak {
      if protecting && frame.contains(where: { 2 * Double($0) * Double($0) > power }) { continue }
      peak = power
    }
    return peak
  }

  // A steady tone or a single frequency step can pass pitch checks. In
  // strong frames require both a rise and a fall of the 2 ms correlation,
  // plus a local change at 1 ms. Never bridge quiet gaps for the latter.
  private static func changesDirection(_ samples: ArraySlice<Float>) -> Bool {
    let frames = frames(samples)
    guard let peak = frames.map(\.1).max(), peak > 0 else { return false }
    var low = 1.0, high = -1.0, previous: Double?
    var rise = false, fall = false, local = false
    for (frame, energy) in frames {
      guard energy * 4 > peak else { previous = nil; continue }
      let value = correlation(frame, lag: 32)
      low = min(low, value)
      high = max(high, value)
      if value - low >= 0.6 { rise = true }
      if high - value >= 0.6 { fall = true }
      let fast = correlation(frame, lag: 16)
      if let previous, abs(fast - previous) >= 0.1 { local = true }
      if rise && fall && local { return true }
      previous = fast
    }
    return false
  }

  // Changing the frame grid can make several decodes of a transient
  // agree on a fictitious reply. One tap can occupy two overlapping
  // frames. Require three pitched frames within 112 ms before retrying.
  private static func hasVoicing(_ samples: ArraySlice<Float>, minimumFrames: Int, protecting: Bool = false) -> Bool {
    let frames = frames(samples)
    let peak = referencePower(frames, protecting: protecting)
    var recent = [Int](), total = 0
    for (frame, energy) in frames where energy * 16 > peak && correlation(frame, lag: 1) > 0.85 {
      if stride(from: 40, through: 244, by: 4).contains(where: { correlation(frame, lag: $0) > 0.6 }) {
        total += 1
        recent.removeAll { frame.startIndex - $0 > 5 * 256 }
        if total >= minimumFrames && recent.count >= 2 { return true }
        recent.append(frame.startIndex)
      }
    }
    return false
  }

  // Only a newly recovered, manually requested iPhone clip touching
  // another sentence is eligible. A chopped syllable can produce an
  // unrelated word in another language. Keep the full first pass unless
  // two differently framed copies agree, including on the lack of words.
  package static func checkPhoneEdge(_ original: String, samples: [Float], decode: ([Float]) throws -> String) -> String {
    guard (rate / 2...2 * rate).contains(samples.count),
          let key = revisableKey(original), !key.isEmpty, !allHan(key),
          samples.allSatisfy({ abs($0) <= quietPeak }),
          samples.prefix(320).contains(where: { $0 != 0 }),
          samples.suffix(320).contains(where: { $0 != 0 }) else { return original }
    func framed(_ lead: Int, _ tail: Int) -> String? {
      try? decode([Float](repeating: 0, count: lead) + samples + [Float](repeating: 0, count: tail))
    }
    guard let one = framed(512, 1024), let other = shortKey(one), key != other,
          other.isEmpty || other.contains(key) || allHan(other),
          let two = framed(1920, 1408), shortKey(two) == other else { return original }
    return other.isEmpty ? "" : one
  }

  static func allHan(_ key: String) -> Bool {
    !key.isEmpty && key.unicodeScalars.allSatisfy { (0x3400...0x9fff).contains($0.value) }
  }

  // A complete answer or direction can change meaning across scripts.
  // Preserve an existing reading without giving it any extra acoustic
  // credibility. An incomplete spelling may still be completed.
  private static let decisions: Set<String> = [
    "yes", "ok", "okay", "go", "stop", "wait", "start", "pause", "play", "on", "off",
    "up", "down", "left", "right", "next", "back", "open", "close", "save", "cancel",
  ]

  static func revisableKey(_ text: String) -> String? {
    guard let key = shortKey(text), !decisions.contains(key) else { return nil }
    return key
  }

  // Restrict *changes*, not what the original decoder may return. Treat
  // Chinese numerals and short negatives alike on Swift and Rust, where
  // Unicode's numeric property is not exposed by the same predicates.
  private static let preserve: Set<String> = [
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "no", "nope", "not", "none", "never", "nothing",
    "dont", "cant", "cannot", "wont", "isnt", "arent", "didnt", "doesnt", "wasnt",
    "twenty", "thirty", "forty", "fifty", "sixty", "eighty", "ninety",
  ]

  static func shortKey(_ text: String) -> String? {
    var key = "", word = ""
    let locked = "不没沒别別未无無勿否非甭莫零〇幺一二两兩三四五六七八九十百千万萬亿億兆壹贰貳叁參肆伍陆陸柒捌玖拾佰仟廿卅俩倆"
    for scalar in text.lowercased().unicodeScalars {
      // Don't split a negative contraction before its final letter.
      if scalar == "'" || scalar == "’" { return nil }
      switch scalar.properties.generalCategory {
      case .decimalNumber, .letterNumber, .otherNumber: return nil
      default: break
      }
      if scalar.properties.isAlphabetic {
        guard key.unicodeScalars.count < 6, !locked.unicodeScalars.contains(scalar) else { return nil }
        key.unicodeScalars.append(scalar)
        word.unicodeScalars.append(scalar)
      } else {
        guard !preserve.contains(word) else { return nil }
        word = ""
      }
    }
    return preserve.contains(word) || preserve.contains(key) ? nil : key
  }

  // For an isolated reply only. Inject deterministic dither 66 dB below
  // peak. Vary the actual onset even if the source starts at frame zero.
  private static func paddedReply(_ samples: ArraySlice<Float>, peak: Float, margin: Int) -> [Float] {
    let target: Float = 0.375, gain = target / peak
    var seed: UInt32 = 1
    var padded = [Float](repeating: 0, count: max(rate / 2, 800 + samples.count + 2560 + 2 * margin))
    for i in padded.indices {
      seed = seed &* 1_664_525 &+ 1_013_904_223
      padded[i] = Float(Int(seed >> 16) - 32768) * (target / (2048 * 32768))
    }
    for (i, value) in samples.enumerated() { padded[800 + margin + i] += value * gain }
    return padded
  }

  // A complete window needs matching half seconds of background on
  // both sides. At a cut just before stop, only the lead is available.
  // Never manufacture a silent tail or read across a consent boundary.
  private static func foreground(_ samples: [Float], atBoundary: Bool = false) -> Range<Int>? {
    let size = 320, edge = 25  // 20 ms per measurement
    let shortTail = samples.count < 2 * rate
    guard !shortTail || (atBoundary && samples.count > rate) else { return nil }
    let count = (samples.count + (shortTail ? size - 1 : 0)) / size
    let stop = shortTail ? count : count - edge
    func power(_ i: Int) -> Double {
      let end = i == count - 1 ? samples.count : (i + 1) * size
      let frame = samples[(i * size)..<end]
      return frame.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(frame.count)
    }
    let ends = (0..<edge).map(power) + (stop..<count).map(power)
    let floor = ends.reduce(0, +) / Double(ends.count)
    guard floor > 0 || atBoundary, ends.allSatisfy({ $0 >= floor / 3 && $0 <= 2.5 * floor }) else { return nil }
    var low = count, high = 0, active = 0, peak = 0.0
    for i in edge..<stop {
      let energy = power(i)
      if energy > 1.8 * floor {
        // With no trailing reference, require a sustained rise through
        // the cut. Leave a sound after 200 ms of quiet in its own clip.
        if shortTail && i >= high + 10 {
          if high > rate / size { break }
          low = i
          active = 0
          peak = 0
        }
        active += 1
        low = min(i, low)
        high = i + 1
        peak = max(peak, energy)
        if high - low > 100 { return nil }
      }
    }
    if shortTail && active < 5 { return nil }
    // The decode boundary stays strict. A second reading can include
    // a quiet syllable with four active 20 ms frames and pitch evidence.
    guard high - low >= 5, atBoundary ? peak >= 12 * floor : (active >= 4 && peak >= 4 * floor)
    else { return nil }
    return (low * size)..<min(high * size, samples.count)
  }

  // The 20 ms energy grid can round a pause down by almost two frames.
  // Check digital silence at sample precision, including playback padding.
  private static func crossing(_ samples: [Float]) -> Range<Int>? {
    guard let voice = foreground(samples, atBoundary: true),
          voice.lowerBound < rate, voice.upperBound > rate else { return nil }
    let pad = rate / 5
    let clip = (voice.lowerBound - pad)..<min(samples.count, voice.upperBound + pad)
    guard let exact = clipAtPause(samples, in: clip, peak: 0, power: 0) else { return nil }
    let lead = samples.prefix(rate / 2)
    let peak = lead.reduce(Float.zero) { max($0, abs($1)) }
    guard peak > 0 else { return exact }
    let power = lead.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(lead.count)
    return clipAtPause(samples, in: exact, peak: peak * 1.5, power: power * 24)
  }

  // In a room, a low consonant can resemble a pause. Only split when
  // both adjoining 20 ms of audio rise well above the stable lead.
  private static func clipAtPause(_ samples: [Float], in clip: Range<Int>,
                                   peak: Float, power: Double) -> Range<Int>? {
    let pad = rate / 5
    func strong(_ span: Range<Int>) -> Bool {
      if power == 0 { return true }
      let frame = samples[span.clamped(to: samples.indices)]
      return frame.reduce(0.0) { $0 + Double($1) * Double($1) } > power * Double(frame.count)
    }
    var lower = clip.lowerBound, upper = clip.upperBound
    var previous: Int?
    for i in clip where abs(samples[i]) > peak {
      if let last = previous, i - last > pad,
         strong((last - 319)..<(last + 1)), strong(i..<(i + 320)) {
        if i < rate { lower = i - pad }
        else if last < rate { return nil }
        else { upper = last + 1 + pad; break }
      }
      previous = i
    }
    return lower..<upper
  }

  // A fixed decode boundary may divide a word that VAD missed. Only
  // isolate an excursion straddling the cut. Partition, never overlap,
  // and keep every sample in order.
  package static func preservedRanges(_ span: Range<Int>, limit: Int,
                                      samples: (Range<Int>) -> [Float]) -> [Range<Int>] {
    precondition(limit >= 2 * rate)
    var result = [Range<Int>]()
    var start = span.lowerBound
    for cut in stride(from: start + limit, to: span.upperBound, by: limit) {
      let window = (cut - rate)..<min(cut + rate, span.upperBound)
      if let clip = crossing(samples(window)) {
        let lower = window.lowerBound + clip.lowerBound
        let upper = window.lowerBound + clip.upperBound
        result.append(start..<lower)
        result.append(lower..<upper)
        start = upper
      } else {
        result.append(start..<cut)
        start = cut
      }
    }
    if start < span.upperBound { result.append(start..<span.upperBound) }
    return result
  }

  // Each ~32 ms window must have the same character. A change anywhere
  // keeps the entire gap, regardless of its absolute volume.
  private static func steadyPower(_ samples: [Float], hum: Bool, spread: Double) -> (low: Double, high: Double)? {
    let count = samples.count / 512
    guard count >= 6 else { return nil }
    var low = Double.infinity, high = 0.0
    for i in 0..<count {
      let start = i * samples.count / count
      let end = (i + 1) * samples.count / count
      let first = Double(samples[start])
      var previous = first, power = first * first, cross = 0.0
      for j in (start + 1)..<end {
        let sample = Double(samples[j])
        power += sample * sample
        cross += previous * sample
        previous = sample
      }
      let pairPower = 2 * power - first * first - previous * previous
      guard power > 0, hum ? 2 * cross >= 0.85 * pairPower : abs(2 * cross) <= 0.18 * pairPower else { return nil }
      let mean = power / Double(end - start)
      low = min(low, mean)
      high = max(high, mean)
      if high > spread * low { return nil }
    }
    return (low, high)
  }

  // Only probe unpadded gaps missed by VAD. Fit a single mains frequency
  // over 100 ms (exactly 5 or 6 periods). Its residual must be stable,
  // near-white and at least 10 dB below the original in every window.
  // Never feed a filtered signal to ASR, recognition or playback.
  package static func backgroundOnly(_ input: [Float]) -> Bool {
    guard let start = input.firstIndex(where: { $0 != 0 }),
          let last = input.lastIndex(where: { $0 != 0 }) else { return true }
    // Only ignore exact zeros at the ends of an unclassified gap. A short
    // stationary hiss inside long digital silence shouldn't become a word.
    let samples = max(start, input.count - last - 1) >= 320 ? Array(input[start...last]) : input
    if steadyPower(samples, hum: false, spread: 1.5) != nil || background(samples) {
      return !hasPeriodicSignal(samples)
    }
    guard samples.count >= rate / 2, let original = steadyPower(samples, hum: true, spread: 1.5) else { return false }
    if isPureTone(samples) { return true }
    let block = rate / 10
    for hz in [50.0, 60.0] {
      let step = 2 * Double.pi * hz / Double(rate)
      let basis = (0..<block).map { (sin(step * Double($0)), cos(step * Double($0))) }
      var residual = [Float](repeating: 0, count: samples.count)
      for offset in stride(from: 0, to: samples.count, by: block) {
        // Fit the last partial block against a full period, keeping its tail.
        let start = min(offset, samples.count - block)
        var a = 0.0, b = 0.0
        for i in 0..<block {
          let x = Double(samples[start + i])
          a += x * basis[i].0
          b += x * basis[i].1
        }
        a *= 2 / Double(block)
        b *= 2 / Double(block)
        for i in (offset - start)..<block {
          residual[start + i] = Float(Double(samples[start + i]) - a * basis[i].0 - b * basis[i].1)
        }
      }
      if let rest = steadyPower(residual, hum: false, spread: 1.3), rest.high <= original.low * 0.1 { return true }
    }
    return false
  }

  // For a single sine, x[n-1] + x[n+1] = 2 cos(w) x[n]. Every sample
  // must fit to within PCM16 rounding error, including the tail. This is
  // deliberately stricter than a dominant pitch, which could be a vowel.
  private static func isPureTone(_ samples: [Float]) -> Bool {
    var energy = 0.0, product = 0.0
    for i in 1..<(samples.count - 1) {
      let x = Double(samples[i])
      energy += x * x
      product += x * (Double(samples[i - 1]) + Double(samples[i + 1]))
    }
    guard energy > Double(samples.count) / (2048 * 2048) else { return false }
    let coefficient = product / energy
    guard coefficient > 1.79 && coefficient < 1.999 else { return false }
    return (1..<(samples.count - 1)).allSatisfy { i in
      abs(coefficient * Double(samples[i]) - Double(samples[i - 1]) - Double(samples[i + 1])) <= 2.1 / 32768
    }
  }

  // A stable energy floor can still conceal a soft vowel. Look for local
  // correlations over 128 ms, at a delay and its double, before discarding
  // a noise-only hypothesis. A match keeps the whole original gap for ASR.
  private static func hasPeriodicSignal(_ samples: [Float]) -> Bool {
    let size = 2048
    guard samples.count >= size else { return false }
    for offset in stride(from: 0, to: samples.count - size / 2, by: size / 2) {
      let start = min(offset, samples.count - size)
      for lag in [40, 80] {
        var cross = 0.0, power = 0.0
        for i in (start + lag)..<(start + size) {
          let x = Double(samples[i]), y = Double(samples[i - lag])
          cross += x * y
          power += x * x + y * y
        }
        if abs(2 * cross) > 0.15 * power { return true }
      }
    }
    return false
  }

  // A wider check for gaps missed by VAD. A smooth, low-pass floor can
  // correlate at lag 1 but not over a period of speech. A pulsing fan may
  // change level, but must stay decorrelated *throughout*, not just on average.
  private static func background(_ samples: [Float]) -> Bool {
    guard samples.count >= rate else { return false }
    let count = samples.count / 512
    var low = Double.infinity, high = 0.0
    var lower = Double.infinity, upper = -Double.infinity
    var levels = [Double]()
    var recent = [Double](repeating: 0, count: 8)
    var sum = 0.0, diffuse = true
    for i in 0..<count {
      let frame = samples[(i * samples.count / count)..<((i + 1) * samples.count / count)]
      let power = frame.reduce(0.0) { $0 + Double($1) * Double($1) }
      guard power > 0 else { return false }
      let r = correlation(frame, lag: 1)
      lower = min(lower, r)
      upper = max(upper, r)
      sum += r - recent[i % 8]
      recent[i % 8] = r
      if abs(r) > 0.22 || (i >= 7 && abs(sum) > 8 * 0.06) { diffuse = false }
      let lowPass = lower >= 0.4 && upper <= 0.85 && upper - lower <= 0.2
      let highPass = lower >= -0.7 && upper <= -0.3 && upper - lower <= 0.2
      guard diffuse || lowPass || highPass, abs(correlation(frame, lag: 8)) <= 0.3,
            abs(correlation(frame, lag: 64)) <= 0.3 else { return false }
      let level = power / Double(frame.count)
      if let last = levels.last, max(level, last) > 5 * min(level, last) { return false }
      levels.append(level)
      low = min(low, level)
      high = max(high, level)
    }
    if !diffuse { return high <= 2 * low }
    if high <= 1.5 * low { return true }
    // Preserve isolated changes. Require two complete swings with hysteresis.
    guard 4 * low <= high, high <= 64 * low else { return false }
    let middle = sqrt(low * high)
    var state: Bool?, changes = 0
    var last = 0, shortest = count, longest = 0
    for (index, level) in levels.enumerated() {
      guard level >= middle * 1.5 || level <= middle / 1.5 else { continue }
      let up = level > middle
      if let state, state != up {
        if changes > 0 {
          shortest = min(shortest, index - last)
          longest = max(longest, index - last)
        }
        last = index
        changes += 1
      }
      state = up
    }
    return changes >= 4 && longest <= 3 * shortest
  }
}
