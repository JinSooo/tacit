import Foundation

struct DesktopAskOriginal {
  let title: String
  let source: String
  let start: Date
  let body: String
  let highlight: NSRange?

  private struct Page: Decodable {
    let records: [Record]
    let missing: [String]?
    let cursor: String?

    enum CodingKeys: String, CodingKey { case records, missing; case cursor = "next_cursor" }
  }

  private struct Record: Decodable {
    struct Span: Decodable { let start: Int; let end: Int; let total: Int }

    let id: String
    let title: String?
    let source: String?
    let start: ComputerTime?
    let body: String?
    let range: Span?
    let expired: Bool?
    let omitted: Bool?
    let truncated: Bool?
    let redacted: Bool?
    let sensitivity: String?
    let corrections: [Record]?

    var isPrivate: Bool { redacted == true || sensitivity == "private" }

    enum CodingKeys: String, CodingKey {
      case id, title, source, body, sensitivity, corrections
      case start = "t_start", range = "body_range", expired = "body_expired", omitted = "body_omitted"
      case truncated = "body_truncated", redacted = "redacted_private"
    }
  }

  // Read under the current viewer grant. Collect only the cited version, even when a newer correction exists.
  static func read(_ citation: DesktopAsk.Evidence, using send: HubRequest) async throws -> Self? {
    var retries = 0
    while true {
      do { return try await readPages(citation, using: send) }
      catch DeviceClientError.operationError(_, 409, _) where retries < 2 { retries += 1 }
    }
  }

  private static func readPages(_ citation: DesktopAsk.Evidence, using send: HubRequest) async throws -> Self? {
    var args: [String: Any] = ["ids": [citation.record], "include_corrections": true]
    var root: Record?
    var version: Record?
    var body = ""
    var length = 0
    var total: Int?
    var cursors = Set<String>()
    repeat {
      let page: Page = try await ComputerTimeline.request("records.get", args, using: send)
      if page.missing?.contains(citation.record) == true { return nil }
      for row in page.records {
        guard row.id == citation.record else { throw ComputerTimeline.SyncError.invalidPage }
        if row.corrections == nil {
          guard !row.isPrivate else { return nil }
          root = row
        }
        for part in row.corrections ?? [row] where part.id == citation.version {
          guard !part.isPrivate, part.expired != true, part.omitted != true, part.truncated != true else { return nil }
          guard let text = part.body else { throw ComputerTimeline.SyncError.invalidPage }
          let next = length + text.unicodeScalars.count
          if let range = part.range {
            guard range.start == length, range.end == next, next <= range.total,
                  text.isEmpty == false || next == range.total,
                  total == nil || range.total == total else { throw ComputerTimeline.SyncError.invalidPage }
            total = range.total
          } else {
            guard total == nil else { throw ComputerTimeline.SyncError.invalidPage }
            total = next
          }
          version = part
          body += text
          length = next
        }
      }
      if let cursor = page.cursor, !cursors.insert(cursor).inserted { throw ComputerTimeline.SyncError.invalidPage }
      args["cursor"] = page.cursor
    } while args["cursor"] != nil

    guard let root, let version, let source = root.source, let start = root.start?.date else { return nil }
    guard length == total else { throw ComputerTimeline.SyncError.invalidPage }
    return Self(title: version.title ?? root.title ?? "", source: source, start: start, body: body,
                highlight: DesktopAskQuote.range(of: citation.quote, in: body))
  }
}

enum DesktopAskQuote {
  struct Passage {
    let speaker: String?
    let text: String
  }

  struct Segment: Identifiable {
    let speaker: String?
    let content: NSRange
    var id: Int { content.location }
  }

  struct Turn: Identifiable {
    let id: Int
    let speaker: String?
    let time: String?
    let text: String
  }

  /// The reader can lay out complete turns. Keep the source intact when a match needs the marker itself.
  static func readingTurns(_ text: String, source: String, matching query: String) -> [Turn]? {
    guard source.hasSuffix(".audio") || source.hasSuffix(".session") else { return nil }
    let parts = segments(text, source: source)
    guard parts.contains(where: { $0.speaker != nil }) else { return nil }
    let raw = text as NSString
    var previous = 0
    var turns: [Turn] = []
    for part in parts {
      let marker = raw.substring(with: NSRange(location: previous, length: part.content.location - previous))
      // A quoted “我：” inside a sentence isn't the start of a new turn.
      guard previous == 0 || marker.first?.isNewline == true else { return nil }
      let line = raw.substring(with: part.content).trimmingCharacters(in: .newlines)
      guard !line.isEmpty else { return nil }
      let time = source.hasSuffix(".audio") ? marker.firstIndex(of: "[").flatMap { start in
        marker.firstIndex(of: "]").map { String(marker[marker.index(after: start)..<$0]) }
      } : nil
      turns.append(Turn(id: previous, speaker: part.speaker, time: time, text: line))
      previous = NSMaxRange(part.content)
    }
    guard previous == raw.length else { return nil }
    if !query.isEmpty, text.range(of: query, options: [.literal, .caseInsensitive]) != nil,
       !turns.contains(where: { $0.text.range(of: query, options: [.literal, .caseInsensitive]) != nil }) { return nil }
    return turns
  }

  private static let session = try! NSRegularExpression(pattern: #"(?:^|\s)\[(我|AI)] "#)
  private static let recording = try! NSRegularExpression(
    pattern: #"(?:^|\s)(?:\[\d\d:\d\d(?::\d\d)?] *)?(对方(?: *\d+)?|其他人|我|Speaker(?: *\d+)?|Me) *[：:] *"#
  )

  static func range(of quote: String, in body: String) -> NSRange? {
    var phrase = quote[...]
    if phrase.hasPrefix("…") { phrase = phrase.dropFirst() }
    if phrase.hasSuffix("…") { phrase = phrase.dropLast() }
    let words = DesktopAsk.oneLine(String(phrase)).split(separator: " ")
    guard !words.isEmpty else { return nil }
    let pattern = words.map { NSRegularExpression.escapedPattern(for: String($0)) }.joined(separator: DesktopAsk.whitespace)
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
    let span = NSRange(location: 0, length: body.utf16.count)
    guard let first = regex.firstMatch(in: body, range: span)?.range else { return nil }
    let next = first.location + 1
    let rest = NSRange(location: next, length: span.length - next)
    return regex.firstMatch(in: body, range: rest) == nil ? first : nil
  }

  static func lead(sentence: String, quote: String) -> String? {
    guard !quote.isEmpty, let quoteRange = sentence.range(of: quote, options: .literal),
          sentence[quoteRange.upperBound...].allSatisfy({ "”\"」。. ".contains($0) }) else { return nil }
    return String(sentence[..<quoteRange.lowerBound]).replacingOccurrences(of: #"[“\"「\s]+$"#, with: "", options: .regularExpression)
  }

  static func passages(_ quote: String, source: String) -> [Passage] {
    let text = quote.replacingOccurrences(of: #"^…[^\[\]\s]{0,8}](?=\s)"#, with: "…", options: .regularExpression)
      .replacingOccurrences(of: #"\[[^\[\]\s]{0,8}…$"#, with: "…", options: .regularExpression)
    let pieces = segments(text, source: source)
    guard pieces.contains(where: { $0.speaker != nil }) else { return [] }
    let raw = text as NSString
    return pieces.reduce(into: []) { passages, piece in
      let words = raw.substring(with: piece.content).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !words.isEmpty, words != "…" else { return }
      if let last = passages.last, last.speaker == piece.speaker {
        passages[passages.count - 1] = Passage(speaker: last.speaker, text: last.text + " " + words)
      } else {
        passages.append(Passage(speaker: piece.speaker, text: words))
      }
    }
  }

  static func segments(_ text: String, source: String) -> [Segment] {
    let raw = text as NSString
    let span = NSRange(location: 0, length: raw.length)
    let marker: NSRegularExpression?
    if source.hasSuffix(".session") { marker = session }
    else if source.hasSuffix(".audio") { marker = recording }
    else { marker = nil }

    if let marks = marker?.matches(in: text, range: span), let first = marks.first {
      var result: [Segment] = []
      if first.range.location > 0 {
        result.append(Segment(speaker: nil, content: NSRange(location: 0, length: first.range.location)))
      }
      for (index, mark) in marks.enumerated() {
        let start = NSMaxRange(mark.range)
        let end = index + 1 < marks.count ? marks[index + 1].range.location : raw.length
        if start < end {
          result.append(Segment(speaker: raw.substring(with: mark.range(at: 1)),
                                content: NSRange(location: start, length: end - start)))
        }
      }
      return result
    }
    var result: [Segment] = []
    text.enumerateSubstrings(in: text.startIndex..<text.endIndex, options: [.byLines, .substringNotRequired]) { _, range, _, _ in
      result.append(Segment(speaker: nil, content: NSRange(range, in: text)))
    }
    return result
  }
}
