import Foundation
import CollectorCore

/// The viewer's line numbers refer to the current wire body, before localization or cleanup.
struct ConversationTranscript: Sendable {
  struct RawLine: Sendable {
    let record: ConversationDetail.Raw
    let index: Int
    let text: String
    let before: String?
    /// The speaker this line had before the user changed it, in stored form.
    var speakerBefore: String? = nil
  }
  enum Anchor: Hashable, Sendable {
    case turn(Int)
    case raw(Int)
  }

  enum Location: Equatable, Sendable {
    case turn(Int, NSRange)
    case raw(Int)

    var anchor: Anchor {
      switch self {
      case .turn(let index, _): return .turn(index)
      case .raw(let index): return .raw(index)
      }
    }
  }

  let detail: ConversationDetail
  let rawLines: [String]
  let rawRows: [RawLine]
  let pointLocations: [[Location]]
  private let sourceLocations: [Int: Location]
  let pointRawRows: [[Int]]
  let turnRawRows: [[Int]]
  let playbackParts: [Int: Range<Date>]
  private struct Cue: Sendable {
    let offset: TimeInterval
    let range: NSRange
  }
  private let playbackCues: [Int: [Cue]]
  let chapters: [Int]

  /// Ten-minute intervals, measured from speech rather than midnight. Keep the
  /// first turn in each occupied interval even when the summary is collapsed.
  static func chapterStarts(_ starts: [Int64]) -> [Int] {
    guard let start = starts.first, let end = starts.last, end - start >= 1_200_000 else { return [] }
    var last: Int64 = -1
    return starts.indices.filter { index in
      let bucket = (starts[index] - start) / 600_000
      guard bucket > last else { return false }
      last = bucket
      return true
    }
  }

  static func prepare(_ detail: ConversationDetail) async -> Self {
    await Task.detached(priority: .userInitiated) { Self(detail) }.value
  }

  init(_ detail: ConversationDetail) {
    self.detail = detail
    let sources = detail.pointSources ?? []
    let hasSources = sources.count == detail.points.count && sources.contains { !$0.isEmpty }
    var records: [String: (revision: String?, rows: Range<Int>)] = [:]
    var lines: [String] = []
    var rows: [RawLine] = []
    var utterances: [Utterance?] = []
    let times = detail.turns.map { ViewerTime.parse($0.at) }
    if times.allSatisfy({ $0 != nil }) {
      chapters = Self.chapterStarts(times.compactMap { $0.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) } })
    } else {
      chapters = []
    }
    for record in detail.records ?? [] {
      let start = lines.count
      let body = (record.body as NSString).components(separatedBy: "\n")
      lines.append(contentsOf: body)
      let corrections = (record.lineCorrections ?? []).reduce(into: [Int: String]()) {
        $0[$1.lineIndex] = $1.originalText
      }
      let speakers = (record.speakerCorrections ?? []).reduce(into: [Int: String]()) {
        $0[$1.lineIndex] = $1.originalSpeaker
      }
      rows += body.enumerated().map {
        RawLine(record: record, index: $0.offset, text: $0.element, before: corrections[$0.offset],
                speakerBefore: speakers[$0.offset])
      }
      records[record.id] = (record.revisionId, start..<lines.count)
      let startDate = ViewerTime.parse(record.tStart)
      utterances.append(contentsOf: body.map { Self.utterance($0, recordStart: record.tStart, start: startDate) })
    }
    rawLines = lines
    rawRows = rows
    playbackParts = Self.playbackParts(detail, times: times, utterances: utterances.compactMap { $0 })

    func rawRow(_ recordID: String, _ revisionID: String, _ index: Int) -> Int? {
      guard let record = records[recordID], record.revision == revisionID,
            (0..<record.rows.count).contains(index) else { return nil }
      let row = record.rows.lowerBound + index
      return lines[row].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : row
    }
    var mapped: [Int: Location] = [:]
    turnRawRows = detail.turns.enumerated().map { index, turn in
      guard let sources = turn.sources else { return [] }
      return sources.compactMap { source in
        guard let row = rawRow(source.recordId, source.revisionId, source.lineIndex),
              0 <= source.start, source.start < source.end, source.end <= turn.text.utf16.count else { return nil }
        let range = NSRange(location: source.start, length: source.end - source.start)
        guard Range(range, in: turn.text) != nil else { return nil }
        mapped[row] = .turn(index, range)
        return row
      }
    }
    sourceLocations = mapped
    // A paragraph may contain multiple original clocks. Never guess a per-line
    // position from word count, or from two sentences with the same timestamp.
    var cues: [Int: [Cue]] = [:]
    for (index, part) in playbackParts {
      let turn = detail.turns[index]
      let originals = turnRawRows[index]
      guard let anchors = turn.sources, anchors.count > 1, anchors.count == originals.count else { continue }
      let words = turn.unspelledText as NSString
      var sequence: [Cue] = []
      for (anchor, row) in zip(anchors, originals) {
        let range = NSRange(location: anchor.start, length: anchor.end - anchor.start)
        guard let line = utterances[row], line.timed, line.time < part.upperBound,
              words.substring(with: range) == line.text else { break }
        let offset = max(0, line.time.timeIntervalSince(part.lowerBound))
        if let previous = sequence.last {
          guard offset > previous.offset, NSMaxRange(previous.range) <= range.location else { break }
        } else if line.time != times[index] { break }
        sequence.append(Cue(offset: offset, range: range))
      }
      if sequence.count == originals.count { cues[index] = sequence }
    }
    playbackCues = cues
    pointRawRows = hasSources ? sources.map { point in
      point.compactMap { rawRow($0.recordId, $0.revisionId, $0.lineIndex) }
    } : detail.points.map { _ in [] }

    let legacy = detail.turns.allSatisfy { $0.sources == nil }
    pointLocations = pointRawRows.map { rows in
      rows.map { row in
        if let location = mapped[row] { return location }
        if legacy, let location = Self.readableLocation(row, utterances: utterances, turns: detail.turns, times: times) {
          return location
        }
        return .raw(row)
      }
    }
  }

  func playingRange(turn: Int, elapsed: TimeInterval) -> NSRange? {
    playbackCues[turn]?.last(where: { $0.offset <= elapsed })?.range
  }

  /// Keep all supporting words together. Fall back if any cited line was filtered out.
  func supportingLocations(_ index: Int, original: Bool) -> [Location] {
    guard pointLocations.indices.contains(index) else { return [] }
    let locations = pointLocations[index]
    if !original, locations.allSatisfy({ if case .turn = $0 { true } else { false } }) { return locations }
    return pointRawRows[index].map(Location.raw)
  }

  /// Resolve only within the version we actually searched. Prefer the paragraph with a
  /// playback button. If a source was omitted in the readable view, use the raw rows together.
  func searchLocations(recordID: String, focus: RecordSearchFocus) -> [Location] {
    guard let first = rawRows.firstIndex(where: {
      $0.record.id == recordID && ($0.record.revisionId ?? $0.record.id) == focus.version
    }) else { return [] }
    if let index = focus.participantLine {
      guard let row = rawRows.indices.dropFirst(first).first(where: {
        rawRows[$0].record.id == recordID && rawRows[$0].index == index
      }) else { return [] }
      return [.raw(row)]
    }
    guard let match = focus.matchRange(in: rawRows[first].record.body) else { return [] }
    var indices: [Int] = [], offset = 0
    for i in first..<rawRows.count {
      guard rawRows[i].record.id == recordID, offset < NSMaxRange(match) else { break }
      let length = rawRows[i].text.utf16.count
      if NSIntersectionRange(NSRange(location: offset, length: length), match).length > 0 { indices.append(i) }
      offset += length + 1
    }
    let readable = indices.compactMap { sourceLocations[$0] }
    return readable.count == indices.count ? readable : indices.map(Location.raw)
  }

  private struct Utterance {
    let text: String
    let time: Date
    let timed: Bool
  }

  private static let speakerLine = try! NSRegularExpression(
    pattern: #"^(?:\[(\d\d:\d\d:\d\d)\]\s*[^：]+：|(?:我|对方(?:\s*\d+)?)[：:])(.*)$"#
  )
  private static let recordTimestamp = try! NSRegularExpression(
    pattern: #"^(\d{4}-\d\d-\d\dT)\d\d:\d\d:\d\d(?:\.\d+)?(Z|[+-]\d\d:\d\d)$"#
  )

  private static func utterance(_ raw: String, recordStart: String, start: Date?) -> Utterance? {
    let line = raw.trimmingCharacters(in: .whitespacesAndNewlines) as NSString
    guard let match = speakerLine.firstMatch(in: line as String, range: NSRange(location: 0, length: line.length)),
          let start else { return nil }
    let text = line.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespaces)
    guard !text.isEmpty else { return nil }
    let stamp = recordStart as NSString
    guard match.range(at: 1).location != NSNotFound,
          let date = recordTimestamp.firstMatch(in: recordStart, range: NSRange(location: 0, length: stamp.length)),
          let at = ViewerTime.parse(stamp.substring(with: date.range(at: 1)) + line.substring(with: match.range(at: 1))
                                    + stamp.substring(with: date.range(at: 2))) else { return Utterance(text: text, time: start, timed: false) }
    // As on the server, a clock that jumped back past the start crossed midnight.
    return Utterance(text: text, time: at < start.addingTimeInterval(-60) ? at.addingTimeInterval(86_400) : at, timed: true)
  }

  private static func playbackParts(_ detail: ConversationDetail, times: [Date?],
                                    utterances: [Utterance]) -> [Int: Range<Date>] {
    guard let start = ViewerTime.parse(detail.start), let end = ViewerTime.parse(detail.end) else { return [:] }
    let earliestClock = Date(timeIntervalSince1970: floor(start.timeIntervalSince1970))
    let timed = Dictionary(grouping: utterances.filter(\.timed), by: \.time)
    let untimed = utterances.filter { !$0.timed }
    let maskedTimes = timed.compactMap { time, lines in
      lines.contains { RecordRedaction.screenMarkerCount($0.text) > 0 } ? time : nil
    }.sorted()

    let originalTexts = detail.turns.map(\.unspelledText)
    func hasStart(_ index: Int) -> Bool {
      guard let time = times[index], time >= earliestClock, time < end else { return false }
      let text = originalTexts[index]
      return timed[time]?.contains { exactRanges(of: $0.text, in: text).first?.location == 0 } == true
    }
    let anchored = detail.turns.indices.map(hasStart)
    return Dictionary(uniqueKeysWithValues: detail.turns.indices.compactMap { index in
      let next = index + 1
      guard anchored[index], let clock = times[index], index == 0 || times[index - 1].map({ $0 < clock }) == true,
            next == times.count || anchored[next],
            let boundary = next == times.count ? end : times[next],
            max(start, clock) < boundary,
            RecordRedaction.screenMarkerCount(originalTexts[index]) == 0,
            !maskedTimes.contains(where: { clock <= $0 && $0 < boundary }),
            !untimed.contains(where: { !exactRanges(of: $0.text, in: originalTexts[index]).isEmpty })
      else { return nil }
      return (index, max(start, clock)..<boundary)
    })
  }

  /// Use the original version too: a correction can remove a marker from the displayed text.
  /// A marker without a usable clock prevents locating its original sound safely.
  static func redactedClocks(in record: HistoryRecord, body: String) -> [Date]? {
    var clocks: [Date] = []
    for line in (body as NSString).components(separatedBy: "\n")
      where line.contains("[已脱敏") || line.range(of: "[redacted", options: .caseInsensitive) != nil {
      guard let spoken = utterance(line, recordStart: record.tStart, start: record.start), spoken.timed else { return nil }
      clocks.append(spoken.time)
    }
    return clocks
  }

  private static func readableLocation(_ row: Int, utterances: [Utterance?],
                                       turns: [ConversationDetail.Turn], times: [Date?]) -> Location? {
    guard let source = utterances[row] else { return nil }
    var direct: Location?
    var indirect: Location?
    var ambiguous = false
    for index in turns.indices {
      guard let start = times[index] else { continue }
      let end = index + 1 < times.count ? times[index + 1] : nil
      func withinTurn(_ time: Date) -> Bool { time >= start && (end.map { time <= $0 } ?? true) }
      guard withinTurn(source.time) else { continue }
      let text = turns[index].unspelledText
      let matches = exactRanges(of: source.text, in: text)
      guard let range = matches.first else { continue }
      // If the paragraph begins with this text at exactly its source time, later
      // echoes cannot be its first utterance. In all other cases an overlapping
      // original (including text inside a longer utterance) makes the match unsafe.
      let startsAtSource = range.location == 0 && source.time == start
      let overlapsOtherUtterance = utterances.enumerated().contains { otherRow, other in
        guard otherRow != row, let other, withinTurn(other.time),
              !startsAtSource || other.time == start else { return false }
        return other.text.contains(source.text) && exactRanges(of: other.text, in: text).contains {
          NSIntersectionRange($0, range).length > 0
        }
      }
      if startsAtSource {
        guard matches.count == 1, !overlapsOtherUtterance, direct == nil else { return nil }
        direct = .turn(index, range)
      } else if matches.count == 1, !overlapsOtherUtterance, indirect == nil {
        indirect = .turn(index, range)
      } else {
        ambiguous = true
      }
    }
    return direct ?? (ambiguous ? nil : indirect)
  }

  private static func exactRanges(of utterance: String, in paragraph: String) -> [NSRange] {
    var matches: [NSRange] = []
    var search = paragraph.startIndex..<paragraph.endIndex
    func separator(_ c: Character) -> Bool { c.isWhitespace || c.isPunctuation }
    while let range = paragraph.range(of: utterance, options: .literal, range: search) {
      let left = range.lowerBound == paragraph.startIndex || separator(paragraph[paragraph.index(before: range.lowerBound)])
      let right = range.upperBound == paragraph.endIndex || separator(paragraph[range.upperBound])
        || utterance.last.map(separator) == true
      if left && right { matches.append(NSRange(range, in: paragraph)) }
      search = paragraph.index(after: range.lowerBound)..<paragraph.endIndex
    }
    return matches
  }
}


extension ConversationDetail.Turn {
  /// The Hub can return either the stored speaker token or its localized label.
  /// A name assigned to a participant is literal, even when it happens to be “Me”.
  func displaySpeaker(lang: AppLanguage = .current) -> (name: String, me: Bool) {
    guard namedParticipant != true else { return (speaker, false) }
    let name = L10n.speaker(speaker, lang: lang)
    return (name, name == L10n.speaker("我", lang: lang))
  }

  var validSpellings: [ConversationDetail.ReadingSpelling] {
    var end = 0
    return (spellings ?? []).sorted { $0.start < $1.start }.filter { spelling in
      guard spelling.start >= end, spelling.end > spelling.start, spelling.end <= text.utf16.count,
            spelling.end - spelling.start == spelling.original.utf16.count,
            Range(NSRange(location: spelling.start, length: spelling.end - spelling.start), in: text) != nil
      else { return false }
      end = spelling.end
      return true
    }
  }

  var unspelledText: String {
    let text = NSMutableString(string: text)
    for spelling in validSpellings.reversed() {
      text.replaceCharacters(in: NSRange(location: spelling.start, length: spelling.end - spelling.start), with: spelling.original)
    }
    return text as String
  }
}
