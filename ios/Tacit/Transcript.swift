import Foundation

/// A display attribution. The participant identifier is independent of the
/// current display number and never replaces the speech worker's cluster.
enum TranscriptSpeaker: Codable, Hashable {
  case me
  case other
  case numbered(participant: String, number: Int)

  var participant: String? {
    guard case .numbered(let participant, _) = self else { return nil }
    return participant
  }

  var sortOrder: Int {
    switch self {
    case .me: return 0
    case .other: return .max
    case .numbered(_, let number): return number
    }
  }

  func isSameParticipant(as other: Self) -> Bool {
    if let participant { return participant == other.participant }
    return self == other
  }

  var label: String {
    switch self {
    case .me: return words("我", "Me")
    case .other: return words("对方", "Others")
    case .numbered(_, let number): return words("对方 \(number)", "Speaker \(number)")
    }
  }
}

extension Conversation {
  func originalSpeaker(for line: SpokenLine) -> TranscriptSpeaker {
    if line.me { return .me }
    guard let number = line.number else { return .other }
    return .numbered(participant: line.speakerGroup ?? "legacy:\(number)", number: number)
  }

  func effectiveSpeaker(for line: SpokenLine) -> TranscriptSpeaker {
    guard let correction = line.speakerCorrection else { return originalSpeaker(for: line) }
    if let participant = correction.participant,
       let current = lines.first(where: { originalSpeaker(for: $0).participant == participant }) {
      return originalSpeaker(for: current)
    }
    return correction
  }

  func speakerName(_ speaker: TranscriptSpeaker) -> String? {
    speaker.participant.flatMap { speakerNames?[$0] }
  }

  func speakerLabel(_ speaker: TranscriptSpeaker, for line: SpokenLine? = nil) -> String {
    if line?.isQuietReply == true && speaker == .other {
      return words("说话人未确认", "Unidentified speaker")
    }
    return speakerName(speaker) ?? speaker.label
  }

  func canEditTranscript(_ line: SpokenLine) -> Bool {
    // This library's conversations are recorded on this iPhone. A future remote
    // reader must also require ownership here before exposing edit actions.
    line.hasPublishedText(admitted: admitted) && line.originalText?.isEmpty == false
  }

  func speakerChoices(for line: SpokenLine) -> [TranscriptSpeaker] {
    let original = originalSpeaker(for: line)
    let effective = effectiveSpeaker(for: line)
    var choices: [TranscriptSpeaker] = [.me]
    for item in transcript {
      let speaker = originalSpeaker(for: item)
      if !choices.contains(where: { $0.isSameParticipant(as: speaker) }) { choices.append(speaker) }
    }
    return choices.filter { !$0.isSameParticipant(as: effective) && !$0.isSameParticipant(as: original) }
      .sorted { $0.sortOrder < $1.sortOrder }
  }

  func matchingLines(in transcript: [SpokenLine], query: String) -> [SpokenLine] {
    var result: [SpokenLine] = []
    forEachMatch(in: transcript, query: query) { result.append($0) }
    return result
  }

  /// Search results need the first line and a count, while Find needs IDs.
  /// Do both without allocating every matching SpokenLine along the way.
  func forEachMatch(in published: [SpokenLine]? = nil, query: String, visit: (SpokenLine) -> Void) {
    guard !query.isEmpty else { return }
    // A correction resolves the participant's current number, whereas an
    // original label keeps its own number. Cache only for this talk and query.
    enum Attribution: Hashable {
      case original(TranscriptSpeaker)
      case corrected(TranscriptSpeaker)
      case unidentified
    }
    var matches: [Attribution: Bool] = [:]
    let options: String.CompareOptions = [.literal, .caseInsensitive]
    func contains(_ line: SpokenLine) -> Bool {
      if line.effectiveText?.range(of: query, options: options) != nil { return true }
      let speaker = effectiveSpeaker(for: line)
      let key: Attribution = line.isQuietReply && speaker == .other ? .unidentified :
        line.speakerCorrection.map(Attribution.corrected) ?? .original(speaker)
      if let hit = matches[key] { return hit }
      let hit = speakerLabel(speaker, for: line).range(of: query, options: options) != nil
      matches[key] = hit
      return hit
    }
    // In a search across the library, filter in place instead of creating
    // a new transcript array even for talks with no matching lines.
    for line in published ?? lines {
      guard published != nil || line.hasPublishedText(admitted: admitted) else { continue }
      if contains(line) { visit(line) }
    }
  }

  var transcriptParagraphs: [TranscriptParagraph] {
    transcriptParagraphs(published: transcript)
  }

  func transcriptParagraphs(published: [SpokenLine]) -> [TranscriptParagraph] {
    // A retained answer can separate two turns even before it has words.
    // Never join across it or discard either neighbour as a filler.
    let source = published.count == lines.count ? published :
      lines.filter { $0.hasPublishedText(admitted: admitted) || ($0.isQuietReply && $0.canPlay) }
    // Each paragraph has one timestamp. A new local date needs its own
    // byline even when the same speaker continues across midnight.
    let calendar = Calendar.current
    let spansDays = source.count > 1 && !calendar.isDate(start, inSameDayAs: end)
    func sameDay(_ a: SpokenLine, _ b: SpokenLine) -> Bool {
      !spansDays || calendar.isDate(a.start, inSameDayAs: b.start)
    }
    let allPublished = source.count == published.count
    var paragraphs: [TranscriptParagraph] = []
    for (index, line) in source.enumerated() {
      guard allPublished || line.hasPublishedText(admitted: admitted) else { continue }
      let text = readingText(for: line)
      guard !text.isEmpty else { continue }
      let speaker = effectiveSpeaker(for: line)
      // This matches the Android reading view's filler vocabulary. Only hide a
      // filler inside a turn. A standalone response can carry meaning.
      if line.textCorrection == nil, line.speakerCorrection == nil,
         index > 0, index + 1 < source.count, speaker != .other,
         sameDay(source[index - 1], line), sameDay(line, source[index + 1]),
         effectiveSpeaker(for: source[index - 1]).isSameParticipant(as: speaker),
         effectiveSpeaker(for: source[index + 1]).isSameParticipant(as: speaker),
         TranscriptParagraph.isFiller(text) { continue }
      if let last = paragraphs.last, speaker != .other, last.speaker.isSameParticipant(as: speaker),
         index > 0, allPublished || source[index - 1].hasPublishedText(admitted: admitted),
         sameDay(last.lines[0], line), last.text.count + text.count <= 280 {
        paragraphs[paragraphs.count - 1].append(line, text: text)
      } else {
        paragraphs.append(TranscriptParagraph(speaker: speaker, lines: [line], text: text))
      }
    }
    return paragraphs
  }
}

extension SpokenLine {
  private static let falseStart = try! NSRegularExpression(
    pattern: #"(理论上就是|实际上就是|也就是说|我们|你们|他们|这个|那个|然后|就是|所以|其实|因为|如果|比如)\1+(?=[\p{Han}A-Za-z0-9])|([我你他她])(?:\2{2,}(?=[\p{Han}A-Za-z0-9])|\2(?=觉得|认为|打算|刚才|已经|需要|准备|先|想|要|把|们))|(?:^|(?<=[。！？；]))(?:呃+[，,、 ]*|嗯+[，, ]+(?![不没未无]))(?=[\p{Han}A-Za-z0-9]{4})|(?<=[\p{Han}])呃+(?!逆)(?=[\p{Han}]{4})"#
  )

  var readableTranscriptText: String {
    let words = effectiveText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard textCorrection == nil, speakerCorrection == nil else { return words }
    // The Android and Mac reading rules remove false starts only within one
    // unchanged utterance. The underlying text and its offsets stay intact.
    let cleaned = NSMutableString(string: words)
    for match in Self.falseStart.matches(in: words, range: NSRange(words.startIndex..., in: words)).reversed() {
      let keep = max(match.range(at: 1).length, match.range(at: 2).length)
      cleaned.deleteCharacters(in: NSRange(location: match.range.location, length: match.range.length - keep))
    }
    return String(cleaned)
  }
}

/// Keep an excerpt near its first match, even when the original has many lines.
/// String indices preserve emoji and combining marks. The original stays untouched.
func searchPreview(_ value: String, matching query: String, leading: Int) -> String {
  guard !query.isEmpty, let hit = value.range(of: query, options: [.literal, .caseInsensitive]) else { return value }
  // If only a few characters would fall off, the whole sentence reads better.
  let prefix = value[..<hit.lowerBound].suffix(leading * 2 + 1)
  var start = prefix.lastIndex(where: \.isNewline).map { value.index(after: $0) } ?? prefix.startIndex
  if value.distance(from: start, to: hit.lowerBound) > leading * 2 {
    start = value.index(hit.lowerBound, offsetBy: -leading)
    if start < hit.lowerBound, let space = value[start..<hit.lowerBound].firstIndex(where: \.isWhitespace),
       value[start].isASCII, value[start].isLetter, value[value.index(before: start)].isLetter {
      start = value.index(after: space)
    }
  }
  let end = value.index(hit.upperBound, offsetBy: 90, limitedBy: value.endIndex) ?? value.endIndex
  return (start == value.startIndex ? "" : "…") + value[start..<end] + (end == value.endIndex ? "" : "…")
}

extension Conversation {
  func firstHit(matching needle: String) -> SearchHit? {
    var first: SpokenLine?
    var count = 0
    forEachMatch(query: needle) { line in
      if count == 0 { first = line }
      count += 1
    }
    guard let first else { return nil }
    return SearchHit(id: id, line: first, count: count)
  }
}

extension Daybook {
  func search(_ query: String) -> [SearchHit] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty else { return [] }
    return talks.compactMap { $0.firstHit(matching: needle) }
  }
}

struct TranscriptParagraph: Identifiable {
  let speaker: TranscriptSpeaker
  private(set) var lines: [SpokenLine]
  private(set) var text: String
  var id: UUID { lines[0].id }

  mutating func append(_ line: SpokenLine, text newText: String) {
    let left = text.unicodeScalars.last(where: CharacterSet.alphanumerics.contains)
    let right = newText.unicodeScalars.first(where: CharacterSet.alphanumerics.contains)
    if let left, let right, Self.isCJK(left), Self.isCJK(right) {
      if let last = text.last, !"。！？、，；：!?….,;:".contains(last) { text += "，" }
    } else {
      text += " "
    }
    text += newText
    lines.append(line)
  }

  static func isFiller(_ text: String) -> Bool {
    let noise = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters).union(.symbols)
    let compact = text.unicodeScalars.filter { !noise.contains($0) }
    return String(String.UnicodeScalarView(compact)).range(
      of: #"^(?:嗯|啊|呃|额|噢|哦|uh|um|hmm)+$"#, options: [.regularExpression, .caseInsensitive]
    ) != nil
  }

  private static func isCJK(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x3040...0x30FF, 0x3400...0x9FFF, 0xAC00...0xD7AF, 0x20000...0x323AF: return true
    default: return false
    }
  }
}

extension IntelligenceSummary {
  static func compactPreview(_ summary: String) -> String {
    guard summary.count > 38 else { return summary }
    let head = summary.prefix(52)
    if let stop = head.firstIndex(where: { "。！？!?\n".contains($0) }) {
      return String(head[...stop]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let stop = head.range(of: ". ") { return String(head[...stop.lowerBound]) }
    if head.endIndex == summary.endIndex { return summary }
    // Do not fold away just one or two short words, or cut a word in half.
    if let space = head.lastIndex(of: " ") {
      let word = summary[summary.index(after: space)...]
      if word.utf8.count <= 24, word.wholeMatch(of: #/[A-Za-z][A-Za-z'’-]*(?: [A-Za-z][A-Za-z'’-]*)?[.!?]?/#) != nil {
        return summary
      }
      if head[space...].wholeMatch(of: #/ [A-Za-z'’-]{1,20}/#) != nil, summary[head.endIndex].isLetter {
        return String(head[..<space]) + "…"
      }
    }
    return String(head).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
  }
}

struct TranscriptPreview {
  let first: String
  let fromSummary: Bool
  let whole: String
  let turns: [(speaker: String, text: String)]

  init?(_ talk: Conversation, summary: String? = nil) {
    self.init(summary: summary, paragraphs: talk.transcriptParagraphs.map {
      (talk.speakerLabel($0.speaker, for: $0.lines.first), $0.text)
    })
  }

  init?(summary: String?, paragraphs: [(speaker: String, text: String)]) {
    let blocks = paragraphs.compactMap { paragraph -> (speaker: String, text: String)? in
      let text = paragraph.text.trimmingCharacters(in: .whitespacesAndNewlines)
      return text.isEmpty ? nil : (paragraph.speaker, text)
    }
    let brief = summary?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let brief, !brief.isEmpty {
      first = brief
      fromSummary = true
    } else if let lead = blocks.first?.text {
      first = lead
      fromSummary = false
    } else { return nil }
    turns = blocks
    whole = blocks.map { $0.speaker.isEmpty ? $0.text : $0.speaker + "\n" + $0.text }.joined(separator: "\n\n")
  }
}

struct TranscriptLineVersion {
  let line: SpokenLine

  func matches(_ current: SpokenLine) -> Bool {
    guard line.id == current.id, line.me == current.me, line.number == current.number,
          line.speakerGroup == current.speakerGroup, line.speakerCorrection == current.speakerCorrection else { return false }
    return Self.exact(line.originalText, current.originalText) && Self.exact(line.textCorrection, current.textCorrection)
  }

  static func exact(_ left: String?, _ right: String?) -> Bool {
    switch (left, right) {
    case (nil, nil): return true
    case (let left?, let right?): return left.utf8.elementsEqual(right.utf8)
    default: return false
    }
  }
}

enum TranscriptEditError: Error {
  case invalidText
  case invalidName
}

enum TranscriptEdit {
  case text(String?)
  case speaker(TranscriptSpeaker?)
  case name(TranscriptSpeaker, before: String?, input: String)

  static func validText(_ input: String) -> String? {
    let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, value.unicodeScalars.count <= 1_000, !containsLineBreakOrControl(input) else { return nil }
    return value
  }

  static func validName(_ input: String) -> String? {
    let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard value.unicodeScalars.count <= 32, !containsLineBreakOrControl(input),
          value.range(of: #"[：:\[\]]|^(?:我|对方(?:\s*[0-9]+)?|me|others|speaker\s*[0-9]+)$"#,
                      options: [.regularExpression, .caseInsensitive]) == nil,
          RecordRedaction.string(value).count == 0 else { return nil }
    return value
  }

  private static func containsLineBreakOrControl(_ value: String) -> Bool {
    value.unicodeScalars.contains {
      $0.properties.generalCategory == .control || $0.value == 0x2028 || $0.value == 0x2029
    }
  }
}

extension Library {
  func currentTranscriptTalk(_ id: UUID) -> Conversation? {
    (try? unlockedTalks())?.first(where: { $0.id == id })?.renderable()
  }

  func currentTranscriptText(talk id: UUID, line lineID: UUID) -> String? {
    (try? unlockedTalks())?.first(where: { $0.id == id })?.transcript.first(where: { $0.id == lineID })?.effectiveText
  }

  // One isolated write updates the sealed row before publishing it to search and
  // reading. Removing a whole line also removes its edits from this row.
  func editTranscript(talk id: UUID, version: TranscriptLineVersion, change: TranscriptEdit,
                      remembering example: VoiceExample? = nil) throws {
    guard let i = talks.firstIndex(where: { $0.id == id }) else { throw LocalError.changed }
    var talk = talks[i]
    try SegmentLedger.requireUnlocked(Set(talk.lines.map(\.id)), vault: vault)
    guard let j = talk.lines.firstIndex(where: { $0.id == version.line.id }),
          version.matches(talk.lines[j]), talk.canEditTranscript(talk.lines[j]) else { throw LocalError.changed }
    var line = talk.lines[j]
    switch change {
    case .text(let input):
      line.speechReading = nil
      if let input {
        guard let value = TranscriptEdit.validText(input), !TranscriptLineVersion.exact(
          value, line.effectiveText?.trimmingCharacters(in: .whitespacesAndNewlines)
        ) else { throw TranscriptEditError.invalidText }
        let safe = RecordRedaction.string(value)
        if safe.count > 0 || safe.text.contains("[已脱敏:") { line.playbackBlocked = true }
        line.textCorrection = TranscriptLineVersion.exact(safe.text, line.originalText) ? nil : safe.text
      } else {
        line.textCorrection = nil
      }
    case .speaker(let speaker):
      line.speechReading = nil
      if let speaker, !talk.speakerChoices(for: line).contains(where: { $0.isSameParticipant(as: speaker) }) {
        throw LocalError.changed
      }
      line.speakerCorrection = speaker
    case .name(let speaker, let before, let input):
      guard let participant = speaker.participant,
            talk.effectiveSpeaker(for: line).isSameParticipant(as: speaker),
            TranscriptLineVersion.exact(talk.speakerNames?[participant], before) else { throw LocalError.changed }
      guard let name = TranscriptEdit.validName(input) else { throw TranscriptEditError.invalidName }
      if let example {
        try remember(example, name: name, talk: &talk, line: line)
        if name == before {
          // Teaching a previously named voice must not invalidate the summary.
          try vault.put(talk, talk.key)
          talks[i] = talk
          return
        }
      }
      var names = talk.speakerNames ?? [:]
      names[participant] = name.isEmpty ? nil : name
      talk.speakerNames = names.isEmpty ? nil : names
      var revisions = talk.localAliasRevisions ?? [:]
      revisions[participant] = ULID.make(Date())
      talk.localAliasRevisions = revisions
    }
    talk.lines[j] = line
    try vault.transaction {
      try vault.intelligenceErase([id])
      try vault.put(talk, talk.key)
    }
    talks[i] = talk
  }
}
