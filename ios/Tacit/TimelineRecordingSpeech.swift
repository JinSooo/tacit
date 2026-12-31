import Foundation

/// Read-time evidence only. Never use storage identity, a speaker name,
/// a summary, an unpublished preview, or the silence in a watch file.
struct TimelineRecordingSpeech {
  static let minimumOverlap: TimeInterval = 5
  private var lines: ArraySlice<SpokenLine>
  private let seconds: TimeInterval

  init(_ talk: Conversation) {
    let published = talk.intelligencePublic && !talk.awaitingText &&
      !talk.lines.contains { $0.failed || $0.needsWatchAnalysis } ? talk.transcript : []
    // Keep the original redaction restriction even after a text edit.
    guard published.allSatisfy({ $0.duration.isFinite && $0.duration > 0 &&
      $0.playbackBlocked != true && $0.originalText?.contains("[已脱敏:") != true &&
      $0.textCorrection?.contains("[已脱敏:") != true }),
      zip(published, published.dropFirst()).allSatisfy({
        $1.start.timeIntervalSince($0.end) >= -0.5 / Double(PCM.rate)
      }) else {
      lines = []
      seconds = 0
      return
    }
    lines = published[...]
    seconds = published.reduce(0) { $0 + $1.speechSeconds }
  }

  struct Evidence {
    let left, right: IndexSet
    let excerpt: String
  }

  private struct Passage {
    var left, right: ClosedRange<Int>
    var end: Date
    var seconds: TimeInterval
  }

  /// Seek to the overlapping portion of a long recording once per file.
  private func firstEnding(after time: Date) -> Int {
    var low = lines.startIndex, high = lines.endIndex
    while low < high {
      let mid = (low + high) / 2
      if lines[mid].end <= time { low = mid + 1 } else { high = mid }
    }
    return low
  }

  /// A file can end halfway through a sentence. Only set it aside when
  /// the two edge phrases reconstruct the long original exactly and each
  /// file independently passes the normal test without that sentence.
  func shared(with parts: [Self]) -> [Evidence?] {
    let direct = parts.map { shared(with: $0) }
    guard parts.count > 1, direct.contains(where: { $0 == nil }) else { return direct }
    let cuts = [nil] + zip(parts, parts.dropFirst()).map { boundary($0, $1) } + [nil]
    var result = direct
    for i in parts.indices where cuts[i] != nil || cuts[i + 1] != nil {
      var whole = self, part = parts[i]
      if let head = cuts[i] {
        whole.lines = whole.lines[(head + 1)...]
        part.lines = part.lines.dropFirst()
      }
      if let tail = cuts[i + 1] {
        guard tail >= whole.lines.startIndex else { return direct }
        whole.lines = whole.lines[..<tail]
        part.lines = part.lines.dropLast()
      }
      // Slices retain their original indexes and total duration. The
      // boundary never adds seconds or lowers the required coverage.
      guard let evidence = whole.shared(with: part) else { return direct }
      var right = evidence.right
      if cuts[i] != nil { right.insert(parts[i].lines.startIndex) }
      if cuts[i + 1] != nil { right.insert(parts[i].lines.endIndex - 1) }
      result[i] = Evidence(left: evidence.left, right: right, excerpt: evidence.excerpt)
    }
    return result
  }

  private func boundary(_ earlier: Self, _ later: Self) -> Int? {
    guard let end = earlier.lines.last, let start = later.lines.first,
          abs(start.start.timeIntervalSince(end.end)) <= 0.5 / Double(PCM.rate),
          let lhs = end.effectiveText, let rhs = start.effectiveText else { return nil }
    let i = firstEnding(after: start.start)
    guard i < lines.endIndex, lines[i].start < end.end,
          abs(lines[i].start.timeIntervalSince(end.start)) <= 1,
          abs(lines[i].end.timeIntervalSince(start.end)) <= 1,
          let text = lines[i].effectiveText, Self.agree(text, lhs + " " + rhs) else { return nil }
    return i
  }

  private func shared(with other: Self) -> Evidence? {
    let shorter = min(seconds, other.seconds)
    guard shorter >= Self.minimumOverlap, let a = lines.first, let b = other.lines.first else { return nil }
    var i = firstEnding(after: b.start), j = other.firstEnding(after: a.start)
    var passages: [Passage] = []
    var edges: [(Int, Int)] = []
    while i < lines.endIndex && j < other.lines.endIndex {
      let l = lines[i], r = other.lines[j]
      let from = max(l.start, r.start), to = min(l.end, r.end)
      let common = to.timeIntervalSince(from)
      if common >= 0.5 * min(l.duration, r.duration) {
        // Keep neighbouring sentence breaks together. Don't pool distant
        // short replies or let a later match explain earlier disagreement.
        if let last = passages.last, last.left.upperBound == i || last.right.upperBound == j ||
          (from.timeIntervalSince(last.end) <= 1 && last.left.upperBound + 1 == i && last.right.upperBound + 1 == j) {
          passages[passages.count - 1] = Passage(left: last.left.lowerBound...i, right: last.right.lowerBound...j,
                                                end: to, seconds: last.seconds + common)
        } else {
          passages.append(Passage(left: i...i, right: j...j, end: to, seconds: common))
        }
      } else if common > 0.5 / Double(PCM.rate) {
        edges.append((i, j))
      }
      if l.end <= r.end { i += 1 }
      if r.end <= l.end { j += 1 }
    }
    let required = max(Self.minimumOverlap, 0.6 * shorter)
    guard passages.reduce(0, { $0 + $1.seconds }) >= required else { return nil }
    var overlap = 0.0, substantial = 0.0
    var anchors = [String]()
    var left = IndexSet(), right = IndexSet()
    for passage in passages {
      var x = lines[passage.left], y = other.lines[passage.right]
      // Speech padding is counted once per original line, even if it
      // overlaps several phrases on the other recorder.
      var shared = passage.seconds
      for line in x { shared -= line.duration - line.speechSeconds }
      for line in y { shared -= line.duration - line.speechSeconds }
      overlap += max(0, shared)
      let lhs = Self.text(x), rhs = Self.text(y)
      if !Self.agree(lhs, rhs) {
        // Allow an adjacent short word at a jittered ASR boundary only
        // when adding it restores exact agreement. Never drop a word or
        // credit these extra samples as overlapping speech.
        x = extending(x, to: y)
        y = other.extending(y, to: lines[passage.left])
        guard Self.agree(Self.text(x), Self.text(y)) else { return nil }
      }
      guard x.startIndex > (left.last ?? -1), y.startIndex > (right.last ?? -1) else { return nil }
      left.insert(integersIn: x.indices)
      right.insert(integersIn: y.indices)
      guard shared > 0 else { continue }
      // Credit the better-preserved break once. Short replies never
      // supply time or words for the proof, however many there are.
      let l = Self.anchors(lines[passage.left]), r = Self.anchors(other.lines[passage.right])
      let best = l.seconds > r.seconds || (l.seconds == r.seconds && l.longest >= r.longest) ? l : r
      substantial += min(shared, best.seconds)
      anchors += best.words
    }
    guard overlap >= required, substantial >= Self.minimumOverlap,
          Self.enoughSpeech(anchors), let excerpt = anchors.max(by: { $0.utf8.count < $1.utf8.count }) else { return nil }
    // A little timing spill between two matched sentences is harmless.
    // Two otherwise unmatched fragments disagreeing there are not.
    for (i, j) in edges where !left.contains(i) && !right.contains(j) {
      guard let lhs = lines[i].effectiveText, let rhs = other.lines[j].effectiveText,
            Self.agree(lhs, rhs) else { return nil }
    }
    return Evidence(left: left, right: right, excerpt: excerpt)
  }

  private func extending(_ slice: ArraySlice<SpokenLine>, to other: ArraySlice<SpokenLine>) -> ArraySlice<SpokenLine> {
    var start = slice.startIndex, end = slice.endIndex
    if start > lines.startIndex, abs(lines[start - 1].start.timeIntervalSince(other.first!.start)) <= 1,
       lines[start].start.timeIntervalSince(lines[start - 1].start) <= 1 { start -= 1 }
    if end < lines.endIndex, abs(lines[end].end.timeIntervalSince(other.last!.end)) <= 1,
       lines[end].end.timeIntervalSince(lines[end - 1].end) <= 1 { end += 1 }
    return lines[start..<end]
  }

  private static func text(_ slice: ArraySlice<SpokenLine>) -> String {
    if slice.count == 1 { return slice.first?.effectiveText ?? "" }
    return slice.compactMap(\.effectiveText).joined(separator: " ")
  }

  private static func agree(_ a: String, _ b: String) -> Bool { a == b || wording(a) == wording(b) }

  private static func anchors(_ lines: ArraySlice<SpokenLine>) -> (seconds: Double, longest: Int, words: [String]) {
    var seconds = 0.0, longest = 0
    var words: [String] = []
    for line in lines where line.speechSeconds > 0 {
      guard let text = line.effectiveText, enoughSpeech([text], units: 6, distinct: 3) else { continue }
      seconds += line.speechSeconds
      longest = max(longest, text.utf8.count)
      words.append(text)
    }
    return (seconds, longest, words)
  }

  /// Twelve Han characters or six English words. Repeated acknowledgments
  /// cannot establish a match, even across a long stretch of audio.
  static func enoughSpeech(_ texts: [String], units threshold: Int = 12, distinct: Int = 5) -> Bool {
    var han = Set<Unicode.Scalar>(), words = Set<String>()
    var units = 0, word = ""
    func finishWord() {
      if !word.isEmpty {
        words.insert(word.lowercased())
        word.removeAll(keepingCapacity: true)
        units += 2
      }
    }
    for text in texts {
      for scalar in text.unicodeScalars {
        if scalar.properties.isIdeographic {
          finishWord()
          han.insert(scalar)
          units += 1
        } else if scalar.properties.isAlphabetic {
          word.unicodeScalars.append(scalar)
        } else {
          finishWord()
        }
        if units >= threshold && han.count + words.count >= distinct { return true }
      }
      finishWord()
    }
    return units >= threshold && han.count + words.count >= distinct
  }

  /// Ignore differences in punctuation and ASR line breaks, but retain
  /// word boundaries, signs, numbers and letters from every script.
  private static func wording(_ text: String) -> String {
    var result = String.UnicodeScalarView()
    var separator: Unicode.Scalar?
    let punctuation = CharacterSet.punctuationCharacters
    for scalar in text.precomposedStringWithCompatibilityMapping.lowercased().unicodeScalars {
      if scalar.properties.isWhitespace || (punctuation.contains(scalar) && scalar != "-" && scalar != "%") {
        if let last = result.last, !last.properties.isIdeographic,
           separator == nil || separator?.properties.isWhitespace == true {
          separator = last.properties.numericType != nil ? scalar : " "
        }
        continue
      }
      // Retain punctuation between numbers. Fractions, times and decimal
      // quantities cannot be treated as the same string of digits.
      if let separator, !scalar.properties.isIdeographic {
        result.append(scalar.properties.numericType != nil ? separator : " ")
      }
      result.append(scalar)
      separator = nil
    }
    return String(result)
  }
}
