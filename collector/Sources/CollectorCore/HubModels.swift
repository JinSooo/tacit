import Foundation

/// 客户端从 hub 读到的数据。字段名与 hub 的 JSON 一致（snake_case 由解码器转换）。

public enum JSONValue: Decodable, Hashable, Sendable {
  case string(String), number(Double), bool(Bool), array([JSONValue]), object([String: JSONValue]), null

  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() { self = .null }
    else if let v = try? c.decode(Bool.self) { self = .bool(v) }
    else if let v = try? c.decode(Double.self) { self = .number(v) }
    else if let v = try? c.decode(String.self) { self = .string(v) }
    else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
    else { self = .object(try c.decode([String: JSONValue].self)) }
  }

  /// 标量转成一行文字，数组用顿号连接；对象和 null 没有文字。
  public var text: String? {
    switch self {
    case .string(let s): return s.isEmpty ? nil : s
    case .number(let n): return n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
    case .bool(let b): return b ? L10n.text(zh: "是", en: "Yes") : L10n.text(zh: "否", en: "No")
    case .array(let a): let parts = a.compactMap(\.text); return parts.isEmpty ? nil : parts.joined(separator: L10n.listSeparator)
    case .object, .null: return nil
    }
  }
  public var strings: [String] {
    if case .array(let a) = self { return a.compactMap(\.text) }
    return text.map { [$0] } ?? []
  }
}

/// hub 有的字段返回 0/1，有的返回 true/false。
public struct FlexBool: Decodable, Hashable, Sendable {
  public let value: Bool
  public init(_ value: Bool) { self.value = value }
  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if let b = try? c.decode(Bool.self) { value = b } else { value = ((try? c.decode(Double.self)) ?? 0) != 0 }
  }
}

public struct HistoryRecord: Decodable, Identifiable, Hashable, Sendable {
  public struct Capture: Decodable, Hashable, Sendable { public let method: String; public let confidence: Double? }
  public let id: String
  /// A compact offline row keeps the original ID but can display a newer text.
  public let versionId: String?
  public let syncPreview: Bool
  public var displayedVersion: String { versionId ?? id }
  public let device: String
  public let source: String
  public let sourceRef: String?
  public let kind: String
  public let tStart: String
  public let tEnd: String?
  public let title: String
  public let searchSnippet: SearchSnippet?
  public let participantMatch: ParticipantSearchMatch?
  public internal(set) var body: String?
  public internal(set) var bodyExpired: Bool
  public let context: [String: JSONValue]?
  public let capture: Capture?
  public let sensitivity: String?
  public let redactions: Int?
  public let corrects: String?
  public let people: [String]?
  public let start: Date
  public let end: Date?

  enum CodingKeys: String, CodingKey { case id, versionId, syncPreview, device, source, sourceRef, kind, tStart, tEnd, title, body, bodyExpired, searchSnippet, participantMatch, context, capture, sensitivity, redactions, corrects, people }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    versionId = try c.decodeIfPresent(String.self, forKey: .versionId)
    syncPreview = try c.decodeIfPresent(Bool.self, forKey: .syncPreview) ?? false
    device = try c.decodeIfPresent(String.self, forKey: .device) ?? ""
    source = try c.decode(String.self, forKey: .source)
    sourceRef = try c.decodeIfPresent(String.self, forKey: .sourceRef)
    kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "event"
    tStart = try c.decode(String.self, forKey: .tStart)
    tEnd = try c.decodeIfPresent(String.self, forKey: .tEnd)
    title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
    searchSnippet = try c.decodeIfPresent(SearchSnippet.self, forKey: .searchSnippet)
    participantMatch = try c.decodeIfPresent(ParticipantSearchMatch.self, forKey: .participantMatch)
    body = try c.decodeIfPresent(String.self, forKey: .body)
    bodyExpired = try c.decodeIfPresent(Bool.self, forKey: .bodyExpired) ?? false
    context = try c.decodeIfPresent([String: JSONValue].self, forKey: .context)
    capture = try c.decodeIfPresent(Capture.self, forKey: .capture)
    sensitivity = try c.decodeIfPresent(String.self, forKey: .sensitivity)
    redactions = try c.decodeIfPresent(Int.self, forKey: .redactions)
    corrects = try c.decodeIfPresent(String.self, forKey: .corrects)
    people = try c.decodeIfPresent([String].self, forKey: .people)
    guard let s = ViewerTime.parse(tStart) else {
      throw DecodingError.dataCorruptedError(forKey: .tStart, in: c, debugDescription: "t_start 无效")
    }
    start = s
    end = tEnd.flatMap { ViewerTime.parse($0) }
  }

  public func contextText(_ key: String) -> String? { context?[key]?.text }
  public var isSpan: Bool { kind == "span" && end != nil }
  public var seconds: TimeInterval { end.map { max(0, $0.timeIntervalSince(start)) } ?? 0 }
}

public struct RecordDetail: Decodable, Equatable, Sendable {
  public let record: HistoryRecord
  public let corrections: [HistoryRecord]
  enum CodingKeys: String, CodingKey { case corrections }
  public init(from decoder: Decoder) throws {
    record = try HistoryRecord(from: decoder)
    corrections = try decoder.container(keyedBy: CodingKeys.self).decodeIfPresent([HistoryRecord].self, forKey: .corrections) ?? []
  }
  /// 显示以最新的修正为准。
  public var current: HistoryRecord {
    corrections.max { ($0.start, $0.id) < ($1.start, $1.id) } ?? record
  }
  /// 列在时间线和聊天里的样子：时间和来源是原来那条的，文字是改过的。
  public var listed: HistoryRecord {
    var row = record
    row.body = current.body
    row.bodyExpired = current.bodyExpired
    return row
  }
}

public struct RecordPage: Decodable, Sendable {
  public let offline: Bool?
  public let records: [HistoryRecord]
  public let nextCursor: String?
  public init(records: [HistoryRecord], nextCursor: String?) {
    self.init(records: records, nextCursor: nextCursor, offline: nil)
  }
  package init(records: [HistoryRecord], nextCursor: String?, offline: Bool?) {
    self.records = records; self.nextCursor = nextCursor; self.offline = offline
  }
}

public struct Fact: Decodable, Identifiable, Hashable, Sendable {
  public let id: String
  public let threadId: String?
  public let projectId: String?
  public let kind: String
  public let text: String
  public let reason: String?
  public let evidence: [String]
  public let confidence: Double?
  public let origin: String?
  public let invalidAt: String?
  public let supersededBy: String?
  /// 没作废，也没被后来的取代。
  public var isLive: Bool { invalidAt == nil && supersededBy == nil }
}

public struct Evidence: Decodable, Identifiable, Hashable, Sendable {
  public let id: String
  public let title: String
  public let tStart: String
  public let source: String?
  public let sensitivity: String?
  public let syncPreview: Bool?
  public var start: Date? { ViewerTime.parse(tStart) }
}

public struct HubThread: Decodable, Identifiable, Hashable, Sendable {
  public let id: String
  public let projectId: String?
  public let status: String
  public let title: String
  public let brief: String?
  public let lastMs: Double?
  public let firstMs: Double?
  public let activeMinutes: Int?
  public let sessions: Int?
  public let domain: String?
  public let needsRegen: FlexBool?
  public let open: [String]?
  public var last: Date? { lastMs.map { Date(timeIntervalSince1970: $0 / 1000) } }
  public var first: Date? { firstMs.map { Date(timeIntervalSince1970: $0 / 1000) } }
  public var cardSummary: String? {
    let text = brief?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return text.isEmpty ? nil : text
  }
}

public struct Project: Decodable, Identifiable, Hashable, Sendable {
  public let id: String
  public let name: String
  public let brief: String?
  public let confirmed: FlexBool
  public let lastMs: Double?
  public let threadCount: Int?
  public var last: Date? { lastMs.map { Date(timeIntervalSince1970: $0 / 1000) } }

  /// 侧栏把一周没有活动的项目收进“更早”（2026-11-23 用户确认）。没有活动时间的新项目算近期。
  public static let recentWindow: TimeInterval = 7 * 24 * 3600
  public static func byRecency(_ projects: [Project], now: Date) -> (recent: [Project], older: [Project]) {
    let cutoff = now.addingTimeInterval(-recentWindow)
    let older = projects.filter { ($0.last ?? now) < cutoff }
    return (projects.filter { ($0.last ?? now) >= cutoff }, older)
  }
}

/// 线程和项目的详细版共用：线程有 progress，项目有 status 和 people。
public struct EntityDetail: Decodable, Equatable, Sendable {
  public struct Body: Decodable, Equatable, Sendable {
    public let goal: String?
    public let progress: String?
    public let status: String?
    public let people: [String]?
    public let artifacts: [String: JSONValue]?
  }
  public let id: String
  public let title: String?
  public let name: String?
  public let brief: String?
  public let status: String?
  public let projectId: String?
  public let detail: Body?
  public let facts: [Fact]?
  public let records: [Evidence]?
}

public struct PendingItem: Decodable, Identifiable, Hashable, Sendable {
  public struct Sample: Decodable, Hashable, Sendable { public let id: String; public let mime: String; public let at: String?; public let said: String? }
  public struct ThreadRef: Decodable, Hashable, Sendable { public let id: String; public let title: String; public let brief: String? }
  public struct Keys: Decodable, Hashable, Sendable { public let repos: [String]?; public let hosts: [String]?; public let chats: [String]? }
  public struct Payload: Decodable, Hashable, Sendable {
    public let speakerId: String?
    public let label: String?
    public let conversations: Int?
    public let seconds: Double?
    public let samples: [Sample]?
    public let samplesPending: Bool?
    public let projectId: String?
    public let name: String?
    public let keys: Keys?
    public let threads: [ThreadRef]?
    public let threadId: String?
    public let title: String?
    public let brief: String?
    public let a: String?
    public let b: String?
    public let aName: String?
    public let bName: String?
    public let reason: String?
  }
  public let id: String
  public let kind: String
  public let payload: Payload
  public let createdAt: String?
}

public struct Speaker: Decodable, Identifiable, Hashable, Sendable {
  public let id: String
  public let label: String
  public let name: String?
  public let isMe: FlexBool
  public let confirmed: FlexBool
  public let conversations: Int
  public let seconds: Double
  public var display: String { name?.isEmpty == false ? name! : label }
}

public struct AuditRead: Decodable, Identifiable, Hashable, Sendable {
  public let id: String
  public let at: String
  public let tool: String
  public let kind: String
  public let args: [String: JSONValue]
  public let resultIds: [String]
  public let bytes: Int
  public let ok: FlexBool
  public var date: Date? { ViewerTime.parse(at) }
}

public struct DayDiary: Decodable, Equatable, Sendable {
  public struct Chapter: Decodable, Hashable, Sendable {
    public let start: String
    public let end: String
    public let text: String
    public let startInstant: Date?
    public let endInstant: Date?
    public init(start: String, end: String, text: String, startInstant: Date? = nil, endInstant: Date? = nil) {
      self.start = start; self.end = end; self.text = text
      self.startInstant = startInstant; self.endInstant = endInstant
    }
  }
  public struct Reference: Decodable, Identifiable, Hashable, Sendable {
    public let id: String; public let at: String; public let source: String; public let title: String
  }
  struct ActiveIntervals: Decodable, Hashable, Sendable {
    let values: [DateInterval]

    init(from decoder: Decoder) throws {
      // A supplied value remains authoritative even if none of its entries are usable.
      let entries = (try? decoder.singleValueContainer().decode([Entry].self)) ?? []
      values = entries.compactMap(\.interval)
    }

    private struct Entry: Decodable {
      let interval: DateInterval?
      private enum CodingKeys: CodingKey { case start, end }

      init(from decoder: Decoder) {
        guard let fields = try? decoder.container(keyedBy: CodingKeys.self),
              let rawStart = try? fields.decode(String.self, forKey: .start),
              let rawEnd = try? fields.decode(String.self, forKey: .end),
              let start = Self.parse(rawStart), let end = Self.parse(rawEnd), end > start else {
          interval = nil
          return
        }
        interval = DateInterval(start: start, end: end)
      }

      private static let instant = #/([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt](?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?)/#
      private static let utc: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
      }()

      private static func parse(_ value: String) -> Date? {
        // Validate the written date before Foundation can normalize an invalid one.
        guard let match = value.wholeMatch(of: instant),
              let year = Int(match.1), let month = Int(match.2), let day = Int(match.3),
              DateComponents(calendar: utc, year: year, month: month, day: day).isValidDate else { return nil }
        // Parse fractions independently of the formatter's supported digit count.
        var wholeSeconds = value
        if let fraction = match.4 { wholeSeconds.removeSubrange(fraction.startIndex..<fraction.endIndex) }
        guard let whole = try? Date.ISO8601FormatStyle().parse(wholeSeconds.uppercased()) else { return nil }
        return whole.addingTimeInterval(match.4.flatMap { Double($0) } ?? 0)
      }
    }
  }
  public struct Item: Decodable, Identifiable, Hashable, Sendable {
    public struct App: Decodable, Hashable, Sendable {
      public let source: String
      public let app: String?
      public let name: String?
      public init(source: String, app: String?, name: String? = nil) {
        self.source = source; self.app = app; self.name = name
      }
    }

    public let id: String
    public let title: String
    public let description: String
    public let tStart: String
    public let tEnd: String
    public let activeSeconds: TimeInterval
    let activeIntervals: ActiveIntervals?
    public let sources: [String]
    public let evidence: [Reference]
    public let apps: [App]?
    public let recordIds: [String]?
    public let devices: [String]?
    public let projectId: String?
    public var readingGroup: String? = nil
    public let threadId: String?
    /// 模型说这段没有具体行动、结果或决定（共用样例 schema/fixtures/timeline-quiet-focus.json）。缺省按普通段。
    public let quiet: Bool?
    /// "focus"：规则生成的专注块，没经过模型；缺省是普通段。
    public let kind: String?
    public private(set) var canonicalDate: String?

    public var isQuiet: Bool { quiet == true }
    public var isFocus: Bool { kind == "focus" }

    public func inCanonicalDay(_ date: String) -> Self {
      var item = self
      item.canonicalDate = date
      return item
    }

    public func key(on date: String) -> String { "\(canonicalDate ?? date)/\(id)" }

    /// Display identity is independent of which canonical day stored the segment.
    public func occurrenceKey(on date: String) -> String {
      if let start { return "\(id)/\(start.timeIntervalSinceReferenceDate)" }
      return "\(key(on: date))/\(tStart)"
    }

    public var start: Date? { ViewerTime.parse(tStart) }
    public var end: Date? { ViewerTime.parse(tEnd) }

    public func intersects(_ range: ClosedRange<Date>) -> Bool {
      guard let start, let end else { return false }
      return start <= range.upperBound && (end > range.lowerBound || (end == start && start == range.lowerBound))
    }
  }
  public struct Draft: Decodable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let excerpt: String
    public let tStart: String
    public let tEnd: String
    public let activeSeconds: TimeInterval
    let activeIntervals: ActiveIntervals?
    public let sources: [String]
    public let apps: [Item.App]
    public let recordIds: [String]
    public let devices: [String]?
    public let projectId: String?
    public var readingGroup: String? = nil
    public let threadId: String?
    /// Added after its day ended; stays a draft until that day is organized again.
    public let late: Bool?
    public let quiet: Bool?
    public let kind: String?
    public private(set) var canonicalDate: String?

    public private(set) var expiresAt: Date?

    public func inCanonicalDay(_ date: String, expiresAt: Date?) -> Self {
      var draft = self
      draft.canonicalDate = date
      draft.expiresAt = expiresAt
      return draft
    }

    public var item: Item {
      Item(id: id, title: title, description: excerpt, tStart: tStart, tEnd: tEnd,
           activeSeconds: activeSeconds, activeIntervals: activeIntervals, sources: sources, evidence: [], apps: apps,
           recordIds: recordIds, devices: devices, projectId: projectId, readingGroup: readingGroup, threadId: threadId, quiet: quiet, kind: kind,
           canonicalDate: canonicalDate)
    }
  }
  public struct Body: Decodable, Equatable, Sendable {
    public let summary: String?
    public let overviewClosed: Bool?
    public let timeline: [Chapter]?
    public let items: [Item]?
    public let omittedRecordIds: [String]?
    public let cutoff: String?
    public init(summary: String?, timeline: [Chapter]?, items: [Item]?, omittedRecordIds: [String]?, cutoff: String?, overviewClosed: Bool? = nil) {
      self.summary = summary; self.timeline = timeline; self.items = items; self.overviewClosed = overviewClosed
      self.omittedRecordIds = omittedRecordIds; self.cutoff = cutoff
    }
  }
  public let date: String
  public let detail: Body?
  public let drafts: [Draft]?
  public let needsRegen: FlexBool?
  public let failed: FlexBool?
  public let dayStart: String?
  public let dayEnd: String?
  /// Set only after the viewer has checked draft expiry against the canonical day.
  public private(set) var isLocalDay: Bool?
  public private(set) var catchUpDate: String?
  public private(set) var catchUpCutoff: String?
  // Read-only neighbours for compact lists. Never included in the day's summary or catch-up.
  public internal(set) var adjacentItems: [Item]?
  public internal(set) var adjacentDrafts: [Draft]?

  public init(date: String, detail: Body?, drafts: [Draft]?, needsRegen: FlexBool?, failed: FlexBool?,
              dayStart: String? = nil, dayEnd: String? = nil, isLocalDay: Bool? = nil,
              catchUpDate: String? = nil, catchUpCutoff: String? = nil) {
    self.date = date; self.detail = detail; self.drafts = drafts; self.needsRegen = needsRegen; self.failed = failed
    self.dayStart = dayStart; self.dayEnd = dayEnd; self.isLocalDay = isLocalDay; self.catchUpDate = catchUpDate
    self.catchUpCutoff = catchUpCutoff
  }

  public var summary: String? {
    guard (detail?.items != nil || isLocalDay == true),
          let text = detail?.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
          !text.isEmpty else { return nil }
    return text
  }
}

public enum HubJSON {
  public static func decoder() -> JSONDecoder {
    let d = JSONDecoder()
    d.keyDecodingStrategy = .convertFromSnakeCase
    return d
  }
}

/// 一场对话（hub 的 /v1/history/segments 里的 conversations）：被静音切开的几条 mac.audio 记录合成一场。
public struct ConversationRef: Decodable, Hashable, Sendable {
  public let id: String
  public let recordIds: [String]
  public let startMs: Double
  public let endMs: Double
  public let app: String?
  /// 总结里的标题；还没总结时为 nil。
  public let title: String?
  public init(id: String, recordIds: [String], startMs: Double, endMs: Double, app: String? = nil, title: String? = nil) {
    self.id = id; self.recordIds = recordIds; self.startMs = startMs; self.endMs = endMs; self.app = app; self.title = title
  }
}

/// 一场对话的整理结果（hub 的 /v1/conversations/:id）：整理过的原文和总结。
public struct ConversationDetail: Decodable, Equatable, Sendable {
  public struct ReadingSource: Decodable, Hashable, Sendable {
    public let recordId: String
    public let revisionId: String
    public let lineIndex: Int
    public let start: Int
    public let end: Int
  }
  public struct ReadingSpelling: Decodable, Hashable, Sendable {
    public let start: Int
    public let end: Int
    public let original: String
  }
  public struct Turn: Decodable, Hashable, Sendable {
    public let at: String
    public let speaker: String
    public let text: String
    public let sources: [ReadingSource]?
    public let spellings: [ReadingSpelling]?
    public let namedParticipant: Bool?
  }
  public struct PointSource: Decodable, Equatable, Sendable {
    public let recordId: String
    public let revisionId: String
    public let lineIndex: Int
  }
  public let id: String
  public let recordIds: [String]
  public let start: String
  public let end: String
  public let app: String?
  /// ready：有总结；waiting：稍后生成；short：太短；private：私密；excluded：已退出整理。
  public let state: String
  public let title: String?
  public let summary: String?
  public let points: [String]
  public let pointSources: [[PointSource]]?
  public let turns: [Turn]
  /// 每条记录现在的正文（有修正时用修正）。
  public struct Raw: Decodable, Hashable, Sendable {
    public struct LineCorrection: Decodable, Hashable, Sendable {
      public let lineIndex: Int
      public let originalText: String
    }
    public let id: String
    public let revisionId: String?
    public let tStart: String
    public let body: String
    public struct SpeakerCorrection: Decodable, Hashable, Sendable {
      public let lineIndex: Int
      public let originalSpeaker: String
    }
    public let segmentCut: Bool?
    public let lineCorrections: [LineCorrection]?
    /// Lines whose speaker label differs from the earliest one in the checked edit chain.
    public let speakerCorrections: [SpeakerCorrection]?
    public let participantAliases: [ConversationParticipantAlias]?
  }
  public let records: [Raw]?
}

/// History 列表的一段活动（hub 的 /v1/history/segments）：同一线程接得上的记录合成一段，未提炼的按应用临时分组。
public struct HistorySegment: Decodable, Identifiable, Hashable, Sendable {
  public struct App: Decodable, Hashable, Sendable {
    public let app: String?
    public let name: String?
    public let source: String
    public let records: Int
    public let seconds: Double
    public init(app: String?, name: String? = nil, source: String, records: Int, seconds: Double) {
      self.app = app; self.name = name; self.source = source; self.records = records; self.seconds = seconds
    }
  }
  public struct ThreadRef: Decodable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let brief: String?
    public let status: String?
    public let domain: String?
    public let projectId: String?
    public let projectName: String?
  }
  public let id: String
  /// "thread"，或 "app"（还没提炼，按应用临时分组）。
  public let kind: String
  public let startMs: Double
  public let endMs: Double
  public let thread: ThreadRef?
  public let apps: [App]
  public let activeSeconds: Double
  /// 从早到晚。
  public let recordIds: [String]
  public let privateCount: Int

  enum CodingKeys: String, CodingKey { case id, kind, startMs, endMs, thread, apps, activeSeconds, recordIds, privateCount = "private" }

  public init(id: String, kind: String, startMs: Double, endMs: Double, thread: ThreadRef?, apps: [App], activeSeconds: Double,
              recordIds: [String], privateCount: Int) {
    self.id = id; self.kind = kind; self.startMs = startMs; self.endMs = endMs; self.thread = thread
    self.apps = apps; self.activeSeconds = activeSeconds; self.recordIds = recordIds; self.privateCount = privateCount
  }

  public var start: Date { Date(timeIntervalSince1970: startMs / 1000) }
  public var end: Date { Date(timeIntervalSince1970: endMs / 1000) }
}
