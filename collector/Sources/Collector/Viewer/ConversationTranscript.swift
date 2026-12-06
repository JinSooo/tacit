import Foundation
import CollectorCore

/// The viewer's line numbers refer to the current wire body, before localization or cleanup.
struct ConversationTranscript: Sendable {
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
  let pointLocations: [[Location]]

  static func prepare(_ detail: ConversationDetail) async -> Self {
    await Task.detached(priority: .userInitiated) { Self(detail) }.value
  }

  init(_ detail: ConversationDetail) {
    self.detail = detail
    let sources = detail.pointSources ?? []
    let hasSources = sources.count == detail.points.count && sources.contains { !$0.isEmpty }
    var records: [String: (revision: String?, rows: Range<Int>)] = [:]
    var lines: [String] = []
    var utterances: [Utterance?] = []
    for record in detail.records ?? [] {
      let start = lines.count
      let body = (record.body as NSString).components(separatedBy: "\n")
      lines.append(contentsOf: body)
      records[record.id] = (record.revisionId, start..<lines.count)
      if hasSources { utterances.append(contentsOf: body.map { Self.utterance($0, recordStart: record.tStart) }) }
    }
    rawLines = lines

    guard hasSources else {
      pointLocations = detail.points.map { _ in [] }
      return
    }
    // The server's paragraph text keeps each surviving utterance verbatim, but
    // merges neighbors and drops noise and echoes. Keep a source's exact raw
    // line as the fallback whenever a paragraph match is missing or ambiguous.
    let times = detail.turns.map { ViewerTime.parse($0.at) }
    pointLocations = sources.map { locationSources in
      locationSources.compactMap { source in
        guard let record = records[source.recordId], record.revision == source.revisionId,
              (0..<record.rows.count).contains(source.lineIndex) else { return nil }
        let row = record.rows.lowerBound + source.lineIndex
        guard !lines[row].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return Self.readableLocation(row, utterances: utterances, turns: detail.turns, times: times) ?? .raw(row)
      }
    }
  }

  private struct Utterance {
    let text: String
    let time: Date
  }

  private static let speakerLine = try! NSRegularExpression(
    pattern: #"^(?:\[(\d\d:\d\d:\d\d)\]\s*[^：]+：|(?:我|对方(?:\s*\d+)?)[：:])(.*)$"#
  )
  private static let recordTimestamp = try! NSRegularExpression(
    pattern: #"^(\d{4}-\d\d-\d\dT)\d\d:\d\d:\d\d(?:\.\d+)?(Z|[+-]\d\d:\d\d)$"#
  )

  private static func utterance(_ raw: String, recordStart: String) -> Utterance? {
    let line = raw.trimmingCharacters(in: .whitespacesAndNewlines) as NSString
    guard let match = speakerLine.firstMatch(in: line as String, range: NSRange(location: 0, length: line.length)),
          let start = ViewerTime.parse(recordStart) else { return nil }
    let text = line.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespaces)
    guard !text.isEmpty else { return nil }
    let stamp = recordStart as NSString
    guard match.range(at: 1).location != NSNotFound,
          let date = recordTimestamp.firstMatch(in: recordStart, range: NSRange(location: 0, length: stamp.length)),
          let at = ViewerTime.parse(stamp.substring(with: date.range(at: 1)) + line.substring(with: match.range(at: 1))
                                    + stamp.substring(with: date.range(at: 2))) else { return Utterance(text: text, time: start) }
    // As on the server, a clock that jumped back past the start crossed midnight.
    return Utterance(text: text, time: at < start.addingTimeInterval(-60) ? at.addingTimeInterval(86_400) : at)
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
      let text = turns[index].text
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
