import CoreFoundation
import CryptoKit
import Foundation

enum IntelligenceLanguage: String {
  case zh, en
  static var current: Self { words("zh", "en") == "zh" ? .zh : .en }
  func text(_ zh: String, _ en: String) -> String { self == .zh ? zh : en }
}

struct IntelligenceOriginal: Codable, Hashable {
  let talk: UUID
  let line: UUID
  let version: String
}

struct IntelligenceSummary: Codable, Equatable {
  struct Point: Codable, Equatable {
    let text: String
    let sources: [IntelligenceOriginal]
  }
  let version: String
  let title: String
  let summary: String
  let points: [Point]
}

extension Conversation {
  var intelligencePublic: Bool { isPrivate != true && excludedFromSummary != true }

  var intelligenceVersion: String {
    struct Row: Encodable {
      let id: UUID
      let text: String?
      let start: Date
      let end: Date
      let speaker: String
    }
    let rows = transcript.map {
      Row(id: $0.id, text: $0.text, start: $0.start, end: $0.end, speaker: self.intelligenceSpeaker($0, .zh))
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    guard let data = try? encoder.encode(rows) else { return "" }
    return Data(SHA256.hash(data: data)).base64EncodedString()
  }
}

extension Conversation {
  func intelligenceSpeaker(_ line: SpokenLine, _ language: IntelligenceLanguage) -> String {
    let speaker = effectiveSpeaker(for: line)
    if let name = speakerName(speaker) { return RecordRedaction.string(name).text }
    switch speaker {
    case .me: return language.text("我", "Me")
    case .numbered(_, let n): return language.text("对方 \(n)", "Speaker \(n)")
    case .other:
      return line.isQuietReply ? language.text("说话人未确认", "Unidentified speaker") : language.text("对方", "Others")
    }
  }
}

func intelligenceFormatter(_ format: String, zone: TimeZone = .current) -> DateFormatter {
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "en_US_POSIX")
  formatter.calendar = Calendar(identifier: .gregorian)
  formatter.timeZone = zone
  formatter.dateFormat = format
  return formatter
}

struct IntelligenceSummaryContract {
  struct Rules: Decodable {
    let gapMs, minSpeechUnits, windowMs, perRound, transcriptChars, maxChunks, maxSentences: Int
    let consecutiveServiceFailures, englishTitleWords, englishSummaryWords, maxPointSources: Int
    let failureBackoffHours, pointLimitThresholds: [Int]
  }

  let data: [String: Any]
  let rules: Rules
  static let shared: Self? = {
    guard let bytes = IntelligenceTemplates.load("IntelligenceSummaryContract"),
          let data = try? IntelligenceTemplates.object(bytes),
          let rules = data["rules"], let raw = try? JSONSerialization.data(withJSONObject: rules),
          let decoded = try? JSONDecoder().decode(Rules.self, from: raw) else { return nil }
    return Self(data: data, rules: decoded)
  }()

  func localized(_ language: IntelligenceLanguage, _ field: String) -> String {
    (data[language.rawValue] as? [String: Any])?[field] as? String ?? ""
  }

  func schema(_ language: IntelligenceLanguage) throws -> [String: Any] {
    guard let schema = (data[language.rawValue] as? [String: Any])?["schema"] as? [String: Any] else {
      throw IntelligenceIssue(.config)
    }
    return schema
  }

  func system(_ language: IntelligenceLanguage) throws -> String {
    guard let lines = (data[language.rawValue] as? [String: Any])?["systemLines"] as? [String] else {
      throw IntelligenceIssue(.config)
    }
    let note = language.text(
      "只输出一个 JSON 对象，必须符合下面的 JSON Schema：键名照抄，必填字段都要有，不加别的字段，枚举只能从给定值里选，遵守长度和条数上限。",
      "Return one JSON object matching this JSON Schema. Include every required field, with no extra fields. Follow all length and item limits."
    )
    return lines.joined(separator: "\n") + "\n\n" + note + "\n" + (try IntelligenceTemplates.json(schema(language)))
  }

  func pointLimit(_ units: Int) -> Int { 2 + rules.pointLimitThresholds.filter { units >= $0 }.count }

  static let speechTokens = try! NSRegularExpression(pattern:
    #"([\p{L}&&[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}〆〱〲〳〴〵〼ーｰﾞﾟ]]|〇)|(?:\p{Latin}\p{M}*|[0-9０-９])+"#)

  static func speechUnits(_ text: String) -> Int {
    speechTokens.matches(in: text, range: NSRange(text.startIndex..., in: text)).reduce(0) {
      $0 + ($1.range(at: 1).location == NSNotFound ? 2 : 1)
    }
  }

  func input(_ talk: Conversation, budget: Int? = nil, zone: TimeZone = .current) -> IntelligenceSummaryInput {
    let version = talk.intelligenceVersion
    let lines = talk.transcript.compactMap { line -> (SpokenLine, String)? in
      let words = RecordRedaction.string(line.text ?? "").text.intelligenceTrimmed
      let compact = words.replacingOccurrences(of: #"[\s\p{P}\p{S}]"#, with: "", options: .regularExpression)
      guard !compact.isEmpty,
            compact.range(of: #"(?i)^(?:嗯|啊|呃|额|噢|哦|uh|um|hmm)+$"#, options: .regularExpression) == nil
      else { return nil }
      return (line, words)
    }
    let units = lines.reduce(0) { $0 + Self.speechUnits($1.1) }
    let capacity = budget ?? rules.transcriptChars
    let digits = Array(data["lineDigits"] as? String ?? "⓪①②③④⑤⑥⑦⑧⑨")
    let markerRoom = String(lines.reduce(0) { $0 + $1.1.utf16.count }).count + 2
    let clock = intelligenceFormatter("HH:mm", zone: zone)
    var chunks: [IntelligenceSummaryInput.Chunk] = []
    var rows: [String] = []
    var size = 0
    var sources: [Int: IntelligenceOriginal] = [:]
    var next = 1

    func flushChunk() {
      guard !rows.isEmpty else { return }
      chunks.append(.init(index: chunks.count + 1, text: rows.joined(separator: "\n"), sources: sources))
      rows.removeAll(keepingCapacity: true)
      sources.removeAll(keepingCapacity: true)
      size = 0
    }

    // Pack consecutive same-speaker lines together and keep numbering across chunks.
    var group: [(SpokenLine, String)] = []
    func flushTurn() {
      guard let first = group.first else { return }
      let speaker = talk.intelligenceSpeaker(first.0, .zh)
      let header = clock.string(from: first.0.start) + speaker
      let label = String(header.unicodeScalars.prefix(capacity / 2))
      let labelSize = label.unicodeScalars.count
      var row = ""
      var rowSize = 0
      var rowSources: [Int: IntelligenceOriginal] = [:]
      var rowStart = next

      func flushRow() {
        guard !row.isEmpty else { return }
        let prefix = rowStart % 10 == 0 ? "" : "#\(rowStart / 10)"
        if !rows.isEmpty && size + rowSize + labelSize + 1 > capacity { flushChunk() }
        let leading = rows.isEmpty ? prefix : ""
        size += labelSize + rowSize + (rows.isEmpty ? prefix.count : 1)
        rows.append(label + leading + row)
        sources.merge(rowSources) { _, new in new }
        row = ""
        rowSize = 0
        rowSources.removeAll(keepingCapacity: true)
        rowStart = next
      }

      for (line, text) in group {
        let safe = text.reduce(into: "") { result, character in
          if let i = digits.firstIndex(of: character) { result += "(\(i))" } else { result.append(character) }
        }.replacingOccurrences(of: #"#(?=[ \u3000]*[0-9])"#, with: "＃", options: .regularExpression)
        for part in Self.split(safe, budget: max(1, capacity - labelSize - markerRoom)) {
          let mark = (next % 10 == 0 ? "#\(next / 10)" : "") + String(digits[next % 10]) + part
          let length = mark.unicodeScalars.count
          let prefixLength = rowStart % 10 == 0 ? 0 : "#\(rowStart / 10)".count
          if !row.isEmpty && labelSize + prefixLength + rowSize + length > capacity { flushRow() }
          row += mark
          rowSize += length
          rowSources[next] = IntelligenceOriginal(talk: talk.id, line: line.id, version: version)
          next += 1
        }
      }
      flushRow()
      group.removeAll(keepingCapacity: true)
    }

    for line in lines {
      if let last = group.last, talk.intelligenceSpeaker(last.0, .zh) != talk.intelligenceSpeaker(line.0, .zh) { flushTurn() }
      group.append(line)
    }
    flushTurn()
    flushChunk()
    let total = chunks.count
    if total > rules.maxChunks {
      chunks = (0..<rules.maxChunks).map { chunks[$0 * (total - 1) / (rules.maxChunks - 1)] }
    }
    return IntelligenceSummaryInput(chunks: chunks, total: total, units: units, pointLimit: pointLimit(units), version: version)
  }

  private static func split(_ text: String, budget: Int) -> [String] {
    guard text.unicodeScalars.count > budget else { return [text] }
    let scalars = Array(text.unicodeScalars)
    let breaks = Set("。！？!?.\n".unicodeScalars)
    var start = 0
    var parts: [String] = []
    while start < scalars.count {
      var end = min(start + budget, scalars.count)
      if end < scalars.count, let split = (start + budget / 2..<end).last(where: { breaks.contains(scalars[$0]) }) {
        end = split + 1
      }
      parts.append(String(String.UnicodeScalarView(scalars[start..<end])))
      start = end
    }
    return parts
  }

  struct Output: Codable, Equatable {
    struct Point: Codable, Equatable {
      let text: String
      var lines: [Int]
    }
    let title: String
    let summary: String
    let points: [Point]
  }

  func parse(_ json: [String: Any], language: IntelligenceLanguage, allowed: Set<Int>, pointLimit: Int) throws -> (Output, String?) {
    let properties = try schema(language)["properties"] as? [String: [String: Any]] ?? [:]
    let titleMax = properties["title"]?["maxLength"] as? Int ?? 0
    let summaryMax = properties["summary"]?["maxLength"] as? Int ?? 0
    let pointSchema = properties["points"]
    let pointMax = ((pointSchema?["items"] as? [String: Any])?["properties"] as? [String: [String: Any]])?["text"]?["maxLength"] as? Int ?? 0
    guard Set(json.keys) == Set(properties.keys),
          let title = (json["title"] as? String)?.intelligenceTrimmed, (1...max(1, titleMax)).contains(title.unicodeScalars.count),
          let summary = (json["summary"] as? String)?.intelligenceTrimmed, (1...max(1, summaryMax)).contains(summary.unicodeScalars.count),
          let points = json["points"] as? [Any], points.count <= (pointSchema?["maxItems"] as? Int ?? 0)
    else { throw IntelligenceIssue(.format) }
    let parsed = try points.map { point -> Output.Point in
      let fields = point as? [String: Any]
      guard let text = ((point as? String) ?? (fields?["text"] as? String))?.intelligenceTrimmed,
            text.unicodeScalars.count <= pointMax else { throw IntelligenceIssue(.format) }
      let lines = (fields?["lines"] as? [Any] ?? []).compactMap(intelligenceNumber).filter(allowed.contains)
      return Output.Point(text: text, lines: Array(lines.intelligenceUnique.prefix(rules.maxPointSources)))
    }
    let sentences = sentences(in: summary)
    guard !sentences.isEmpty else { throw IntelligenceIssue(.format) }
    let kept = sentences.prefix(rules.maxSentences)
    let overflow = sentences.count > rules.maxSentences
    let shortened = overflow ? String(summary[..<kept.last!.end]).intelligenceTrimmed : summary
    if language == .en {
      let word = data["wordPattern"] as? String ?? #"\w+"#
      guard title.intelligenceMatches(word).count <= rules.englishTitleWords,
            shortened.intelligenceMatches(word).count <= rules.englishSummaryWords else { throw IntelligenceIssue(.format) }
    }
    var unique: [Output.Point] = []
    for point in parsed.prefix(pointLimit) where !point.text.isEmpty && !kept.contains(where: { $0.text == point.text }) {
      if let existing = unique.firstIndex(where: { $0.text == point.text }) {
        unique[existing].lines = Array((unique[existing].lines + point.lines).intelligenceUnique.prefix(rules.maxPointSources))
      } else { unique.append(point) }
    }
    let count = sentences.count
    let limit = rules.maxSentences
    let problem = overflow ? language.text("摘要有 \(count) 句，最多 \(limit) 句", "summary has \(count) sentences, at most \(limit) allowed") : nil
    return (Output(title: title, summary: shortened, points: unique), problem)
  }

  private func sentences(in text: String) -> [(text: String, end: String.Index)] {
    let pattern = data["sentenceEndPattern"] as? String ?? #"[。！？.!?]+"#
    // ICU accepts hex escapes as \u0085, whereas the contract uses JS's \x85.
    let ends = text.intelligenceMatches(pattern.replacingOccurrences(of: #"\x85"#, with: #"\u0085"#))
    let abbreviations = Set((data["sentenceAbbreviations"] as? [String] ?? []).map { $0.lowercased() })
    let continuations = Set((data["continuationAbbreviations"] as? [String] ?? []).map { $0.lowercased() })
    let continued = data["abbreviationContinuationPattern"] as? String ?? ""
    var start = text.startIndex
    var result: [(String, String.Index)] = []
    func append(_ end: String.Index) {
      let part = String(text[start..<end]).intelligenceTrimmed
      if part.range(of: #"[\p{L}\p{N}]"#, options: .regularExpression) != nil { result.append((part, end)) }
      start = end
    }
    for boundary in ends {
      let ending = text[boundary]
      if ending.hasPrefix("."), !ending.hasPrefix("..") {
        let dot = text.index(after: boundary.lowerBound)
        let prefix = String(text[start..<dot])
        if let range = prefix.range(of: #"(?<![\p{L}\p{N}_])[A-Za-z]+(?:\.[A-Za-z]+)*\.$"#, options: .regularExpression) {
          let abbreviation = prefix[range].lowercased()
          if abbreviations.contains(abbreviation) ||
            (continuations.contains(abbreviation) && String(text[boundary.upperBound...]).range(of: continued, options: .regularExpression) != nil) {
            continue
          }
        }
      }
      append(boundary.upperBound)
    }
    append(text.endIndex)
    return result
  }

  func summarize(_ talk: Conversation, input: IntelligenceSummaryInput, language: IntelligenceLanguage,
                 client: IntelligenceClient, beforeRequest: () async throws -> Void,
                 onPause: (IntelligenceIssue) -> Void) async throws -> IntelligenceSummary {
    let system = try system(language)
    let clock = intelligenceFormatter("MM-dd HH:mm")
    let time = language.text("时间：", "Time: ") + clock.string(from: talk.start) + "–" + clock.string(from: talk.end)
    let limit = localized(language, "pointLimitInstruction").replacingOccurrences(of: "{limit}", with: String(input.pointLimit))
    func complete(_ body: String, allowed: Set<Int>, finalResult: Bool = true) async throws -> Output {
      let prompt = time + "\n" + limit + "\n<data>\n" + body + "\n</data>"
      func request(_ suffix: String) async throws -> (Output, String?) {
        try await beforeRequest()
        let reply = try await client.chat(system: system, prompt: prompt + suffix, timeout: 120)
        return try parse(IntelligenceClient.object(reply), language: language, allowed: allowed, pointLimit: input.pointLimit)
      }
      var fallback: Output?
      let reason: String
      do {
        let (output, problem) = try await request("")
        guard let problem else { return output }
        fallback = output
        reason = problem
      } catch let issue as IntelligenceIssue where issue.retryableFormat {
        let field = issue.kind == .json ? "invalidJson" : (issue.kind == .truncated ? "truncated" : "invalidFormat")
        reason = localized(language, field)
      }
      let retry = localized(language, "retryInstruction").replacingOccurrences(of: "{reason}", with: reason)
      do {
        return try await request("\n" + retry).0
      } catch let issue as IntelligenceIssue {
        guard let fallback, issue.kind != .changed && issue.kind != .refused else { throw issue }
        if issue.blocksService {
          guard finalResult else { throw issue }
          onPause(issue)
        }
        return fallback
      }
    }
    let output: Output
    if input.total == 1, let chunk = input.chunks.first {
      output = try await complete(chunk.text, allowed: Set(chunk.sources.keys))
    } else {
      let omitted = input.total > input.chunks.count ? "\n" + localized(language, "omissionNotice") : ""
      var candidates: [Output] = []
      for chunk in input.chunks {
        let instruction = localized(language, "chunkInstruction")
          .replacingOccurrences(of: "{index}", with: String(chunk.index))
          .replacingOccurrences(of: "{total}", with: String(input.total))
        candidates.append(try await complete(instruction + omitted + "\n" + chunk.text,
          allowed: Set(chunk.sources.keys), finalResult: false))
      }
      let packed = String(decoding: try JSONEncoder().encode(candidates), as: UTF8.self)
      let allowed = Set(candidates.flatMap { $0.points.flatMap(\.lines) })
      output = try await complete(localized(language, "mergeInstruction") + omitted + "\n" + packed, allowed: allowed)
    }
    let sources = input.chunks.reduce(into: [Int: IntelligenceOriginal]()) { $0.merge($1.sources) { _, new in new } }
    return IntelligenceSummary(version: input.version, title: output.title, summary: output.summary,
      points: output.points.map { IntelligenceSummary.Point(text: $0.text, sources: $0.lines.compactMap { sources[$0] }.intelligenceUnique) })
  }
}

struct IntelligenceSummaryInput {
  struct Chunk {
    let index: Int
    let text: String
    let sources: [Int: IntelligenceOriginal]
  }
  let chunks: [Chunk]
  let total: Int
  let units: Int
  let pointLimit: Int
  let version: String
}

func intelligenceNumber(_ value: Any) -> Int? {
  guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
  return Int(exactly: number.doubleValue)
}

extension String {
  func intelligenceMatches(_ pattern: String) -> [Range<String.Index>] {
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
    return regex.matches(in: self, range: NSRange(startIndex..., in: self)).compactMap { Range($0.range, in: self) }
  }
}

extension Sequence where Element: Hashable {
  var intelligenceUnique: [Element] {
    var seen = Set<Element>()
    return filter { seen.insert($0).inserted }
  }
}
