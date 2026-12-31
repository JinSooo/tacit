import Foundation

struct ComputerTime: Codable, Sendable {
  let raw: String
  let date: Date

  init(from decoder: Decoder) throws {
    raw = try decoder.singleValueContainer().decode(String.self)
    guard let parsed = Self.parse(raw) else { throw LocalError.damaged }
    date = parsed
  }

  func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    try value.encode(raw)
  }

  static func parse(_ value: String) -> Date? {
    (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
      ?? (try? Date.ISO8601FormatStyle().parse(value))
  }

  var offset: Int? {
    if raw.hasSuffix("Z") { return 0 }
    let parts = Array(raw.suffix(6))
    guard parts.count == 6, parts[3] == ":", let h = Int(String(parts[1...2])),
          let m = Int(String(parts[4...5])), parts[0] == "+" || parts[0] == "-" else { return nil }
    return (h * 3600 + m * 60) * (parts[0] == "-" ? -1 : 1)
  }
}

struct ComputerSegment: Codable, Sendable {
  struct ActiveInterval: Codable, Sendable { let start: ComputerTime?; let end: ComputerTime? }
  struct Evidence: Codable, Sendable { let source: String?; let at: ComputerTime? }

  let id: String
  let title: String
  let tStart: ComputerTime
  let tEnd: ComputerTime?
  let description: String?
  let excerpt: String?
  let recordIds: [String]?
  let devices: [String]?
  let sources: [String]?
  let late: Bool?
  let quiet: Bool?
  let kind: String?
  let activeSeconds: Double?
  let activeIntervals: [ActiveInterval]?
  let evidence: [Evidence]?
  let threadID: String?
  let readingGroup: String?

  enum CodingKeys: String, CodingKey {
    case id, title, description, excerpt, devices, sources, late, quiet, kind
    case tStart = "t_start", tEnd = "t_end", recordIds = "record_ids"
    case activeSeconds = "active_seconds", activeIntervals = "active_intervals", evidence
    case threadID = "thread_id", readingGroup = "reading_group"
  }

  var text: String { description ?? excerpt ?? "" }
  var focus: Bool { kind == "focus" }
  var sessionThread: String? {
    guard quiet != true, !focus, let threadID, sources?.contains(where: { $0.hasSuffix(".session") }) == true else { return nil }
    return threadID
  }
  var lastPresence: Date {
    let start = tStart.date
    if let activeIntervals {
      return max(start, activeIntervals.compactMap { interval -> Date? in
        guard let from = interval.start?.date, let end = interval.end?.date, end > from else { return nil }
        return end
      }.max() ?? start)
    }
    return max(start, (activeSeconds ?? 0) > 0 ? tEnd?.date ?? start : start)
  }
  var lastActivity: Date {
    max(lastPresence, (evidence ?? []).filter { $0.source?.hasSuffix(".session") == true }.compactMap { $0.at?.date }.max() ?? tStart.date)
  }
}

struct ComputerDay: Codable, Sendable {
  struct Detail: Codable, Sendable {
    var summary: String?
    let cutoff: ComputerTime?
    var items: [ComputerSegment]?
    var omittedRecordIds: [String]?
    let overviewClosed: Bool?

    enum CodingKeys: String, CodingKey {
      case summary, cutoff, items
      case omittedRecordIds = "omitted_record_ids", overviewClosed = "overview_closed"
    }
  }

  let date: String
  let dayStart: ComputerTime?
  let dayEnd: ComputerTime?
  var brief: String?
  var detail: Detail?
  var drafts: [ComputerSegment]?

  enum CodingKeys: String, CodingKey {
    case date, brief, detail, drafts
    case dayStart = "day_start", dayEnd = "day_end"
  }

  var items: [ComputerSegment] { detail?.items ?? [] }
  var all: [ComputerSegment] { items + (drafts ?? []) }
  var references: Set<String> { Set(all.flatMap { $0.recordIds ?? [] } + (detail?.omittedRecordIds ?? [])) }
  var summary: String? { detail?.summary ?? brief }

  mutating func withdraw(_ ids: Set<String>) {
    brief = nil
    detail?.summary = nil
    detail?.items?.removeAll { !ids.isDisjoint(with: $0.recordIds ?? []) }
    detail?.omittedRecordIds?.removeAll { ids.contains($0) }
    drafts?.removeAll { !ids.isDisjoint(with: $0.recordIds ?? []) }
  }

  func ranges() -> (day: DateInterval?, live: DateInterval?) {
    if let start = dayStart?.date, let end = dayEnd?.date, start < end {
      let range = DateInterval(start: start, end: end)
      return (range, range)
    }
    let samples = all.flatMap { [$0.tStart, $0.tEnd].compactMap { $0 } }.filter { $0.raw.hasPrefix(date) }
    guard let offset = samples.first?.offset, let fixed = TimeZone(secondsFromGMT: offset) else { return (nil, nil) }
    let zones = Self.zones.filter { zone in samples.allSatisfy { zone.secondsFromGMT(for: $0.date) == $0.offset } } + [fixed]
    let possible = Set(zones.compactMap { zone -> DateInterval? in
      var calendar = Calendar(identifier: .gregorian)
      calendar.timeZone = zone
      guard let midnight = ComputerCalendar.date(date, in: calendar) else { return nil }
      return calendar.dateInterval(of: .day, for: midnight)
    })
    if possible.count == 1 { return (possible.first, possible.first) }
    guard let start = possible.map(\.start).max(), let end = possible.map(\.end).min(), start < end else { return (nil, nil) }
    return (nil, DateInterval(start: start, end: end))
  }

  private static let zones = TimeZone.knownTimeZoneIdentifiers.compactMap(TimeZone.init(identifier:))
}

struct ComputerEntry: Identifiable, Sendable {
  let canonicalDate: String
  let segment: ComputerSegment
  let draft: Bool

  var id: String { "\(canonicalDate)/\(segment.id)" }
  var hasQuotedTitle: Bool { draft && segment.title == "一场对话" && !segment.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  var title: String { hasQuotedTitle ? segment.text : segment.title }
}

struct ComputerReadingDay: Sendable {
  let date: Date
  let overview: String?
  let entries: [ComputerEntry]
  var groups: [ComputerReadingGroup] = []
}

enum ComputerCalendar {
  static func date(_ day: String, in calendar: Calendar) -> Date? {
    let parts = day.split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3,
          let date = calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])),
          key(date, in: calendar) == day else { return nil }
    return date
  }

  static func key(_ date: Date, in calendar: Calendar) -> String {
    let parts = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
  }

  static var gregorian: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    return calendar
  }

  static func week(_ selected: Date, through today: Date, calendar: Calendar = gregorian) -> [Date] {
    let mondayOffset = (calendar.component(.weekday, from: selected) + 5) % 7
    guard let monday = calendar.date(byAdding: .day, value: -mondayOffset, to: calendar.startOfDay(for: selected)) else { return [] }
    return (0..<7).compactMap { calendar.date(byAdding: .day, value: $0, to: monday) }
      .filter { $0 <= calendar.startOfDay(for: today) }
  }

  static func weekLine(_ summary: String?, titles: [String]) -> String {
    if let summary = summary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty { return summary }
    var seen = Set<String>()
    return titles.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(3).joined(separator: " · ")
  }

  static func localDay(_ date: Date, rows: [ComputerDay], now: Date, calendar: Calendar = gregorian) -> ComputerReadingDay {
    let local = calendar.dateInterval(of: .day, for: date)!
    var overviews: [(ComputerDay, DateInterval)] = []
    var entries: [ComputerEntry] = []
    for row in rows {
      let ranges = row.ranges()
      if let range = ranges.day, range == local, let summary = row.summary,
         !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { overviews.append((row, range)) }
      let live = ranges.live.map { now >= $0.start && now < $0.end } == true
      var seen = Set<String>()
      for (item, draft) in row.items.map({ ($0, false) }) + (row.drafts ?? []).filter({ live || $0.late == true }).map({ ($0, true) }) {
        guard seen.insert(item.id).inserted, item.tStart.date >= local.start, item.tStart.date < local.end else { continue }
        entries.append(ComputerEntry(canonicalDate: row.date, segment: item, draft: draft))
      }
    }
    struct Identity: Hashable { let id: String; let start: Date }
    var seen = Set<Identity>()
    entries = entries.sorted { ($0.draft ? 1 : 0, $0.id) < ($1.draft ? 1 : 0, $1.id) }
      .filter { seen.insert(Identity(id: $0.segment.id, start: $0.segment.tStart.date)).inserted }
      .sorted { ($0.segment.tStart.date, $0.id) < ($1.segment.tStart.date, $1.id) }
    let ended = now >= local.end
    var overview: String?
    if overviews.count == 1, let owner = overviews.first?.0, ended || owner.detail?.overviewClosed == true,
       entries.allSatisfy({ $0.canonicalDate == owner.date }),
       owner.items.allSatisfy({ $0.tStart.date >= local.start && $0.tStart.date < local.end }) {
      overview = owner.summary
    } else if ended {
      overview = stitchedOverview(entries)
    }
    return ComputerReadingDay(date: local.start, overview: overview, entries: entries)
  }

  private static func stitchedOverview(_ entries: [ComputerEntry]) -> String? {
    var sentences: [String] = []
    var seen = Set<String>()
    for entry in entries where !entry.draft && entry.segment.quiet != true && !entry.segment.focus {
      let text = entry.segment.text.trimmingCharacters(in: .whitespacesAndNewlines)
      let first = (text.isEmpty ? entry.title : text).split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
      guard first.contains(where: { $0.isLetter || $0.isNumber }) else { continue }
      let cjk = first.unicodeScalars.contains { (0x2e80...0x9fff).contains($0.value) || (0xac00...0xd7af).contains($0.value) }
      let boundary = first.range(of: #"[。！？!?…]+|\.(?=\s|$)"#, options: .regularExpression)
      let line = boundary.map { String(first[..<$0.upperBound]) } ?? first
      let key = line.trimmingCharacters(in: .punctuationCharacters).lowercased()
      guard seen.insert(key).inserted else { continue }
      let limit = cjk ? 48 : 112
      if line.count > limit { sentences.append(String(line.prefix(limit)).trimmingCharacters(in: .whitespaces) + "…") }
      else { sentences.append(line.last?.isPunctuation == true ? line : line + (cjk ? "。" : ".")) }
      if sentences.count == 4 { break }
    }
    return sentences.isEmpty ? nil : sentences.joined(separator: " ")
  }
}

enum TimelineDevice: String, CaseIterable, Identifiable {
  case phone, watch, mac, windows, other
  var id: String { rawValue }
  var label: String {
    switch self {
    case .phone: words("手机", "Phone")
    case .watch: "Apple Watch"
    case .mac: "Mac"
    case .windows: "Windows"
    case .other: words("其他设备", "Other devices")
    }
  }

  init(device: String) {
    switch device.split(separator: "-").first {
    case "android", "ios": self = .phone
    case "watch": self = .watch
    case "mac": self = .mac
    case "win", "windows": self = .windows
    default: self = .other
    }
  }

  func matches(_ devices: [String]?) -> Bool {
    guard let devices, !devices.isEmpty else { return true }
    return devices.contains { Self(device: $0) == self }
  }
}
