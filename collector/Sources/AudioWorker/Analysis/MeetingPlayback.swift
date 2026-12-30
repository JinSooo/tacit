import CollectorCore
import Foundation

/// Local checks for a timed meeting. Never change the recording, its time
/// span, speaker assignment or the admission rules for ordinary recordings.
enum MeetingPlayback {
  /// Estimate a single delayed copy on a sparse grid, then verify its gain
  /// against every overlapping sample. Ignore weak fits and playback-dominated
  /// audio. The offset is playback start minus microphone start at 16 kHz.
  static func subtract(_ mic: [Float], playback: [Float], offset: Int) -> [Float]? {
    guard min(mic.count, playback.count) >= 48_000, offset >= -playback.count, offset < mic.count,
          mic.allSatisfy(\.isFinite), playback.allSatisfy(\.isFinite) else { return nil }
    let radius = 4_000  // 250 ms either side of the two clip timestamps.
    let start = max(0, offset + radius), end = min(mic.count, offset + playback.count - radius)
    guard end - start >= 24_000 else { return nil }

    // Jitter within each interval so that periodic sounds are not sampled
    // at the same phase. All lags use the same mic samples.
    let width = (end - start) / 384
    let probes = (0..<384).map { i in
      let jitter = (i * 7919 % 1021) * width / 1021
      return start + i * width + jitter
    }
    var best = 0.0, lag = offset
    for delay in (offset - radius)...(offset + radius) {
      var xy = 0.0, yy = 0.0
      for i in probes {
        let y = Double(playback[i - delay])
        xy += Double(mic[i]) * y
        yy += y * y
      }
      guard yy > 1e-8 else { continue }
      let score = xy * xy / yy
      if score > best { best = score; lag = delay }
    }
    let overlap = max(0, lag)..<min(mic.count, lag + playback.count)
    var xx = 0.0, xy = 0.0, yy = 0.0
    for i in overlap {
      let x = Double(mic[i]), y = Double(playback[i - lag])
      xx += x * x
      xy += x * y
      yy += y * y
    }
    guard min(xx, yy) > 1e-8, (0.12...0.55).contains(abs(xy) / sqrt(xx * yy)) else { return nil }
    let gain = xy / yy
    var cleaned = mic
    for i in overlap {
      cleaned[i] = Float(max(-1, min(1, Double(mic[i]) - gain * Double(playback[i - lag]))))
    }
    return cleaned
  }

  static func refine(_ lines: [TranscriptLine], clips: [SpeechClip], read: (SpeechClip) throws -> [Float],
                     local: ([Float]) throws -> Recognition) -> [TranscriptLine] {
    // Reuse the actual decoded duration, not just the capture timestamps.
    // Ineligible short turns never cause a second decrypt or decode.
    let references = Dictionary(lines.filter { $0.segment.track == .sys && ($0.clipSeconds ?? 0) >= 3 }.map { ($0.segment, $0.text) },
                                uniquingKeysWith: { first, _ in first })
    guard !references.isEmpty else { return lines }
    let system = AudioOverlapIndex(clips, track: .sys, segment: \.segment)
    let bySegment = Dictionary(clips.filter { $0.segment.track == .mic }.map { ($0.segment, $0) },
                               uniquingKeysWith: { first, _ in first })
    return lines.map { line in
      guard line.segment.track == .mic, (line.clipSeconds ?? 0) >= 3,
            let language = line.language, ["zh", "yue", "en"].contains(language),
            let mic = bySegment[line.segment], let period = mic.period else { return line }
      let hits = system.overlapping(line.segment)
      guard hits.count == 1, let hit = hits.first, clips[hit].period == period,
            let reference = references[clips[hit].segment], canCheck(line.text, reference: reference),
            let start = AudioPolicy.date(line.segment.t_start),
            let other = AudioPolicy.date(clips[hit].segment.t_start) else { return line }
      let offset = Int((other.timeIntervalSince(start) * 16_000).rounded())
      // Re-read only the approved portions. A disappearing clip or an optional
      // recognition failure must not block an otherwise successful meeting.
      guard let samples = try? read(mic), let playback = try? read(clips[hit]),
            let signal = subtract(samples, playback: playback, offset: offset),
            let second = try? local(signal), second.language == line.language,
            accepts(second.text, over: line.text, reference: reference) else { return line }
      var updated = line
      updated.text = second.text
      updated.confidence = second.confidence
      return updated
    }
  }

  // Keep Latin words intact even inside a Chinese phrase. Two adjacent
  // letters of an unrelated English word are not evidence of playback.
  private static func tokens(_ text: String) -> [String] {
    var result = [String](), word = ""
    for c in text.lowercased() {
      if c.isASCII && (c.isLetter || c.isNumber) {
        word.append(c)
      } else {
        if !word.isEmpty { result.append(word); word = "" }
        if c.isLetter || c.isNumber { result.append(String(c)) }
      }
    }
    if !word.isEmpty { result.append(word) }
    return result
  }

  private static func sharesPhrase(_ words: [String], reference: String) -> Bool {
    let other = tokens(reference)
    let pairs = Set(zip(other, other.dropFirst()).map { [$0, $1] })
    return zip(words, words.dropFirst()).contains { pairs.contains([$0, $1]) }
  }

  /// Two unrelated English sentences can share 60% of their letters in
  /// order. Only override that result with a single, simultaneous reference
  /// and two substantial, clearly distinct English utterances.
  static func distinctEnglish(_ text: String, reference: String) -> Bool {
    guard suitable(text), suitable(reference) else { return false }
    let a = tokens(text), b = tokens(reference)
    guard a.count >= 8, b.count >= 8, Set(a).count >= 6,
          a.allSatisfy({ $0.allSatisfy(\.isASCII) }), b.allSatisfy({ $0.allSatisfy(\.isASCII) }) else { return false }
    let spoken = Set(b)
    return a.filter(spoken.contains).count * 4 <= a.count && !sharesPhrase(a, reference: reference)
  }

  static func keepDistinctEnglish(in lines: [TranscriptLine], periods: [AudioSegment: Int], hidden: inout Set<AudioSegment>) {
    guard !hidden.isEmpty else { return }
    let candidates = lines.filter { $0.language == "en" && hidden.contains($0.segment) && $0.segment.track == .mic }
    guard !candidates.isEmpty else { return }
    let system = AudioOverlapIndex(lines, track: .sys, segment: \.segment)
    for line in candidates {
      guard let period = periods[line.segment] else { continue }
      let matches = system.overlapping(line.segment, margin: 3).filter { periods[lines[$0].segment] == period }
      guard matches.count == 1, let i = matches.first, system.overlapping(line.segment).contains(i),
            lines[i].language == "en", distinctEnglish(line.text, reference: lines[i].text) else { continue }
      hidden.remove(line.segment)
    }
  }

  /// Only re-read if an adjacent pair of words or characters from the
  /// playback also appears on the microphone. A timing overlap alone is common.
  static func canCheck(_ original: String, reference: String) -> Bool {
    guard suitable(original), suitable(reference), !protected(original) else { return false }
    return sharesPhrase(tokens(original), reference: reference)
      && WorkerLogic.coverage(original.lowercased(), in: reference.lowercased()) < 0.5
  }

  static func accepts(_ second: String, over original: String, reference: String) -> Bool {
    guard suitable(second), !protected(second), !second.contains(where: \.isNewline) else { return false }
    let before = original.lowercased().filter { $0.isLetter || $0.isNumber }
    let after = second.lowercased().filter { $0.isLetter || $0.isNumber }
    guard before != after, after.count * 5 >= before.count * 4, after.count <= before.count * 2,
          quantities(before) == quantities(after), WorkerLogic.coverage(before, in: after) >= 0.6 else { return false }
    // Retain a potential name or homophone. Require the suspected playback
    // to have disappeared, without introducing another shared phrase.
    let a = tokens(original), b = tokens(second)
    if a.count == b.count && zip(a, b).filter({ $0 != $1 }).count <= 1 { return false }
    return !sharesPhrase(b, reference: reference) && WorkerLogic.coverage(after, in: reference.lowercased()) < 0.5
  }

  private static func suitable(_ text: String) -> Bool {
    guard text.utf8.count <= 1024, (4...256).contains(text.filter { $0.isLetter || $0.isNumber }.count) else { return false }
    return RecordRedaction.string(text).count == 0
  }

  // Keep explicit digits (including times/decimals) and negations verbatim.
  private static let numerals = "零〇一二两兩三四五六七八九十百千万萬亿億半"
  private static let guardedWords: Set<Substring> = [
    "no", "not", "never", "cannot", "zero", "one", "two", "three", "four", "five", "six", "seven",
    "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
    "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
    "hundred", "thousand", "million", "billion", "half",
  ]
  private static func protected(_ text: String) -> Bool {
    // Swift also calls 京 in 北京 a number. Use the same Unicode number
    // categories as Rust and explicitly protect financial numerals.
    if text.unicodeScalars.contains(where: { c in
      if "幺壹贰貳叁叄參肆伍陆陸柒捌玖拾佰仟兆廿卅卌不没沒无無未否非别別勿唔冇咪".unicodeScalars.contains(c) { return true }
      switch c.properties.generalCategory {
      case .decimalNumber, .letterNumber, .otherNumber: return !numerals.unicodeScalars.contains(c)
      default: return false
      }
    }) { return true }
    let lower = text.lowercased()
    return lower.contains("n't") || lower.contains("n’t")
      || lower.split(whereSeparator: { !$0.isASCII || !$0.isLetter }).contains(where: guardedWords.contains)
  }

  private static func quantities(_ text: String) -> [String] {
    text.indices.compactMap { index in
      let ch = text[index]
      guard numerals.contains(ch) else { return nil }
      return String(text[index...].prefix(2))
    }
  }
}
