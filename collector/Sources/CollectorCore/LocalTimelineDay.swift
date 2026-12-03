import Foundation

/// Re-buckets a canonical Hub diary for reading. The source diary remains the
/// authority for segment mutations and for deciding when its drafts expire.
public struct LocalTimelineDay: Sendable {
  public let key: String
  public let interval: DateInterval
  private let calendar: Calendar
  private static let utc = Calendar.gregorianUTC

  public init(_ day: Date, calendar: Calendar = .current) {
    self.calendar = TimelineCalendar.protocolCalendar(from: calendar)
    key = TimelineDay.key(day, calendar: self.calendar)
    let bounds = ViewerTime.dayBounds(day, calendar: self.calendar)
    interval = DateInterval(start: bounds.start, end: bounds.end)
  }

  /// Time zones range from UTC−12 to UTC+14. Using the absolute local bounds
  /// also accounts for a skipped midnight or a 23/25-hour DST day.
  public var candidateKeys: [String] {
    let first = Self.utc.startOfDay(for: interval.start.addingTimeInterval(-12 * 3600))
    let last = interval.end.addingTimeInterval(14 * 3600 - 0.001)
    var candidate = first
    var keys: [String] = []
    while candidate <= last {
      keys.append(TimelineDay.key(candidate, calendar: Self.utc))
      candidate = Self.utc.date(byAdding: .day, value: 1, to: candidate)!
    }
    return keys
  }

  public static func shift(canonicalKey: String, byDays days: Int) -> String? {
    guard let date = TimelineDay.date(canonicalKey, calendar: utc),
          let shifted = utc.date(byAdding: .day, value: days, to: date) else { return nil }
    return TimelineDay.key(shifted, calendar: utc)
  }

  public static func canonicalBounds(of diary: DayDiary) -> DateInterval? {
    let explicitStart = diary.dayStart.flatMap(ViewerTime.parse)
    let explicitEnd = diary.dayEnd.flatMap(ViewerTime.parse)
    if let start = explicitStart, let end = explicitEnd, end > start {
      return DateInterval(start: start, end: end)
    }
    // Legacy starts and ends use the Hub's clock. Offsets on either side of
    // a DST transition can establish different offsets for the two midnights.
    let starts = (diary.detail?.items ?? []).map(\.tStart) + (diary.drafts ?? []).map(\.tStart)
    let ends = (diary.detail?.items ?? []).map(\.tEnd) + (diary.drafts ?? []).map(\.tEnd)
    let samples = (starts + ends).compactMap { stamp -> (instant: Date, offset: TimeInterval)? in
      guard String(stamp.prefix(10)) == diary.date, stamp.count >= 20,
            let instant = ViewerTime.parse(stamp),
            let wallClock = ViewerTime.parse(String(stamp.prefix(19)) + "Z") else { return nil }
      return (instant, wallClock.timeIntervalSince(instant).rounded())
    }
    guard let first = samples.min(by: { $0.instant < $1.instant }),
          let last = samples.max(by: { $0.instant < $1.instant }),
          let midnight = TimelineDay.date(diary.date, calendar: utc),
          let nextMidnight = utc.date(byAdding: .day, value: 1, to: midnight) else { return nil }
    let start = explicitStart ?? midnight.addingTimeInterval(-first.offset)
    let end = explicitEnd ?? nextMidnight.addingTimeInterval(-last.offset)
    return end > start ? DateInterval(start: start, end: end) : nil
  }

  public static func liveDraftExpiry(in diary: DayDiary, at now: Date, calendar: Calendar) -> Date? {
    if let bounds = canonicalBounds(of: diary) {
      return now >= bounds.start && now < bounds.end ? bounds.end : nil
    }
    guard diary.date == TimelineDay.key(now, calendar: calendar) else { return nil }
    return ViewerTime.dayBounds(now, calendar: calendar).end
  }

  public static func displayKey(start: Date?, canonicalDate: String, calendar: Calendar = .current) -> String {
    start.map { TimelineDay.key($0, calendar: TimelineCalendar.protocolCalendar(from: calendar)) } ?? canonicalDate
  }

  public func project(_ diaries: [DayDiary], now: Date) -> DayDiary? {
    let sameDate = diaries.first { $0.date == key }
    let matching = diaries.filter { Self.canonicalBounds(of: $0) == interval }
    let overviewSource = matching.count == 1 ? matching.first
      : matching.isEmpty ? sameDate.flatMap { Self.canonicalBounds(of: $0) == nil ? $0 : nil } : nil
    var items: [DayDiary.Item] = []
    var drafts: [DayDiary.Draft] = []
    var contributingDates = Set<String>()
    var seenItems = Set<String>()
    var seenDrafts = Set<String>()
    var omitted = Set<String>()
    var live: DayDiary?
    for diary in diaries {
      let polished = (diary.detail?.reviewedItems ?? []).filter { belongs($0.start, canonicalDate: diary.date) }
      let expiry = Self.liveDraftExpiry(in: diary, at: now, calendar: calendar)
      let fresh = (diary.drafts ?? []).compactMap { draft -> DayDiary.Draft? in
        guard let expiry, belongs(draft.item.start, canonicalDate: diary.date) else { return nil }
        return draft.inCanonicalDay(diary.date, expiresAt: expiry)
      }
      if !fresh.isEmpty { live = diary }
      let overlaps = Self.canonicalBounds(of: diary).map { $0.start < interval.end && $0.end > interval.start } ?? false
      if overlaps || diary.date == key || !polished.isEmpty || !fresh.isEmpty {
        omitted.formUnion(diary.detail?.omittedRecordIds ?? [])
      }
      if !polished.isEmpty || !fresh.isEmpty { contributingDates.insert(diary.date) }
      items += polished.map { $0.inCanonicalDay(diary.date) }.filter { seenItems.insert($0.key(on: key)).inserted }
      drafts += fresh.filter { seenDrafts.insert($0.item.key(on: key)).inserted }
    }
    drafts.removeAll { seenItems.contains($0.item.key(on: key)) }
    items.sort { ($0.start ?? interval.start, $0.key(on: key)) < ($1.start ?? interval.start, $1.key(on: key)) }
    drafts.sort { ($0.item.start ?? interval.start, $0.item.key(on: key)) < ($1.item.start ?? interval.start, $1.item.key(on: key)) }

    let preserved = overviewSource.flatMap { source -> DayDiary? in
      guard contributingDates.subtracting([source.date]).isEmpty,
            source.detail?.items?.allSatisfy({ belongs($0.start, canonicalDate: source.date) }) ?? true else { return nil }
      return source
    }
    let reviewed = !items.isEmpty || preserved?.detail?.reviewedItems != nil
    let summary = preserved == nil ? Self.summary(from: items) : preserved?.detail?.summary
    let cutoff = preserved?.detail?.cutoff
    let detail: DayDiary.Body?
    if reviewed || summary != nil || cutoff != nil || sameDate?.detail != nil || !omitted.isEmpty {
      let referenced = Set(items.flatMap { $0.recordIds ?? [] })
      detail = .init(summary: summary, timeline: reviewed ? chapters(items) : preserved?.detail?.timeline,
                     items: reviewed ? items : nil, omittedRecordIds: omitted.subtracting(referenced).sorted(), cutoff: cutoff)
    } else {
      detail = nil
    }
    guard detail != nil || !drafts.isEmpty || sameDate != nil else { return nil }
    return DayDiary(date: key, detail: detail, drafts: drafts.isEmpty ? nil : drafts,
                    needsRegen: (preserved ?? live)?.needsRegen,
                    failed: (preserved ?? live)?.failed?.value == true ? FlexBool(true) : nil,
                    isLocalDay: true, catchUpDate: drafts.isEmpty ? nil : live?.date, catchUpCutoff: live?.detail?.cutoff)
  }

  private func belongs(_ start: Date?, canonicalDate: String) -> Bool {
    guard let start else { return canonicalDate == key }
    return start >= interval.start && start < interval.end
  }

  private func chapters(_ items: [DayDiary.Item]) -> [DayDiary.Chapter] {
    items.compactMap { item in
      guard let start = item.start, let end = item.end, start < end, belongs(start, canonicalDate: key) else { return nil }
      let clippedEnd = min(end, interval.end)
      func clock(_ date: Date) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour!, parts.minute!)
      }
      return DayDiary.Chapter(start: clock(start), end: clippedEnd == interval.end ? "24:00" : clock(clippedEnd),
                              text: item.title, startInstant: start, endInstant: clippedEnd)
    }
  }

  private static func summary(from items: [DayDiary.Item]) -> String? {
    var parts: [String] = []
    var seen = Set<String>()
    var remaining = 160
    for item in items {
      let description = item.description.trimmingCharacters(in: .whitespacesAndNewlines)
      let text = (description.isEmpty ? item.title : description).split(whereSeparator: \.isWhitespace).joined(separator: " ")
      let sentence = text.range(of: #"[。！？!?]|\.(?= |$)"#, options: .regularExpression)
        .map { String(text[..<$0.upperBound]) } ?? text
      let normalized = sentence.trimmingCharacters(in: .punctuationCharacters).lowercased()
      guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
      let words = sentence.matches(of: #/[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*|[^\s]/#)
      let limited = words.count > remaining && remaining > 1
        ? String(sentence[..<words[remaining - 2].range.upperBound]) + "…" : sentence
      guard remaining > 1 else { break }
      parts.append(limited)
      remaining -= min(words.count, remaining)
      if parts.count == 4 { break }
    }
    return parts.isEmpty ? nil : parts.joined(separator: " ")
  }
}

private extension Calendar {
  static var gregorianUTC: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 0)!
    return calendar
  }
}
