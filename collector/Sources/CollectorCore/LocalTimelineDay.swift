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

  private struct BoundaryEvidence {
    let possibleDays: Set<DateInterval>

    var exact: DateInterval? { possibleDays.count == 1 ? possibleDays.first : nil }

    func draftExpiry(at now: Date) -> Date? {
      guard let latestStart = possibleDays.map(\.start).max(),
            let earliestEnd = possibleDays.map(\.end).min(),
            now >= latestStart, now < earliestEnd else { return nil }
      return earliestEnd
    }
  }

  private static let knownZones = TimeZone.knownTimeZoneIdentifiers.compactMap(TimeZone.init(identifier:))

  private static func boundaries(of diary: DayDiary) -> BoundaryEvidence {
    let explicitStart = diary.dayStart.flatMap(ViewerTime.parse)
    let explicitEnd = diary.dayEnd.flatMap(ViewerTime.parse)
    if let start = explicitStart, let end = explicitEnd, start < end {
      return BoundaryEvidence(possibleDays: [DateInterval(start: start, end: end)])
    }

    // An offset in a legacy row only tells us the clock at that instant.
    // Check every matching zone, including a fixed offset, because DST can
    // change after the last sample or before the first one.
    let starts = (diary.detail?.items ?? []).map(\.tStart) + (diary.drafts ?? []).map(\.tStart)
    let ends = (diary.detail?.items ?? []).map(\.tEnd) + (diary.drafts ?? []).map(\.tEnd)
    let samples = Set(starts + ends).compactMap { stamp -> (instant: Date, offset: Int)? in
      guard String(stamp.prefix(10)) == diary.date, stamp.count >= 20,
            let instant = ViewerTime.parse(stamp),
            let wallClock = ViewerTime.parse(String(stamp.prefix(19)) + "Z") else { return nil }
      let offset = Int(wallClock.timeIntervalSince1970 - floor(instant.timeIntervalSince1970))
      return (instant, offset)
    }
    guard let first = samples.first else { return BoundaryEvidence(possibleDays: []) }
    let zones = knownZones + (TimeZone(secondsFromGMT: first.offset).map { [$0] } ?? [])
    let possibleDays = zones.compactMap { zone -> DateInterval? in
      guard samples.allSatisfy({ zone.secondsFromGMT(for: $0.instant) == $0.offset }) else { return nil }
      var calendar = utc
      calendar.timeZone = zone
      guard let date = TimelineDay.date(diary.date, calendar: calendar),
            TimelineDay.key(date, calendar: calendar) == diary.date else { return nil }
      let day = ViewerTime.dayBounds(date, calendar: calendar)
      guard explicitStart.map({ $0 == day.start }) ?? true,
            explicitEnd.map({ $0 == day.end }) ?? true else { return nil }
      return DateInterval(start: day.start, end: day.end)
    }
    return BoundaryEvidence(possibleDays: Set(possibleDays))
  }

  public static func canonicalBounds(of diary: DayDiary) -> DateInterval? {
    boundaries(of: diary).exact
  }

  public static func liveDraftExpiry(in diary: DayDiary, at now: Date) -> Date? {
    guard diary.drafts?.contains(where: { !$0.item.isMediaGroup }) == true else { return nil }
    return boundaries(of: diary).draftExpiry(at: now)
  }

  public static func displayKey(start: Date?, canonicalDate: String, calendar: Calendar = .current) -> String {
    start.map { TimelineDay.key($0, calendar: TimelineCalendar.protocolCalendar(from: calendar)) } ?? canonicalDate
  }

  public func project(_ diaries: [DayDiary], now: Date) -> DayDiary? {
    let sameDate = diaries.first { $0.date == key }
    let sources = diaries.sorted { $0.date < $1.date }.map { ($0, Self.boundaries(of: $0)) }
    let matching = sources.filter { $0.1.exact == interval }.map(\.0)
    var items: [DayDiary.Item] = []
    var drafts: [DayDiary.Draft] = []
    var adjacentItems: [DayDiary.Item] = []
    var adjacentDrafts: [DayDiary.Draft] = []
    let previous = calendar.date(byAdding: .day, value: -1, to: interval.start)!
    let following = calendar.date(byAdding: .day, value: 1, to: interval.end)!
    var seenItems = Set<String>()
    var seenDrafts = Set<String>()
    var omitted = Set<String>()
    var live: DayDiary?
    for (diary, evidence) in sources {
      var polished: [DayDiary.Item] = []
      for item in diary.detail?.reviewedItems ?? [] {
        if belongs(item.start, canonicalDate: diary.date) {
          polished.append(item)
        } else if let start = item.start, start >= previous, start < following,
                  seenItems.insert(item.occurrenceKey(on: key)).inserted {
          adjacentItems.append(item.inCanonicalDay(diary.date))
        }
      }
      let overlaps = evidence.possibleDays.contains { $0.start < interval.end && $0.end > interval.start }
      if overlaps || diary.date == key || !polished.isEmpty {
        omitted.formUnion(diary.detail?.omittedRecordIds ?? [])
      }
      items += polished.map { $0.inCanonicalDay(diary.date) }.filter { seenItems.insert($0.occurrenceKey(on: key)).inserted }
    }
    // Complete all polished rows first so a copy stored as a draft in a
    // different canonical day cannot survive the transition to polished.
    for (diary, evidence) in sources {
      let expiry = evidence.draftExpiry(at: now)
      let fresh = (diary.drafts ?? []).compactMap { draft -> DayDiary.Draft? in
        // Imported files use the draft wire shape, but stay on their chosen day indefinitely.
        let imported = draft.item.isMediaGroup
        guard expiry != nil || draft.late == true || imported, let start = draft.item.start,
              start >= previous, start < following else { return nil }
        let occurrence = draft.item.occurrenceKey(on: diary.date)
        guard !seenItems.contains(occurrence), seenDrafts.insert(occurrence).inserted else { return nil }
        let placed = draft.inCanonicalDay(diary.date, expiresAt: imported ? nil : expiry)
        if belongs(start, canonicalDate: diary.date) { return placed }
        adjacentDrafts.append(placed)
        return nil
      }
      if expiry != nil && live == nil && fresh.contains(where: { !$0.item.isMediaGroup }) { live = diary }
      drafts += fresh
    }
    items.sort { ($0.start ?? interval.start, $0.occurrenceKey(on: key)) < ($1.start ?? interval.start, $1.occurrenceKey(on: key)) }
    drafts.sort { ($0.item.start ?? interval.start, $0.id) < ($1.item.start ?? interval.start, $1.id) }

    let contributingDates = Set(items.compactMap(\.canonicalDate) + drafts.compactMap(\.canonicalDate))
    let preserved = matching.count == 1 ? matching.first.flatMap { source -> DayDiary? in
      guard contributingDates.subtracting([source.date]).isEmpty,
            source.detail?.items?.allSatisfy({ belongs($0.start, canonicalDate: source.date) }) ?? true else { return nil }
      return source
    } : nil
    let reviewed = !items.isEmpty || preserved?.detail?.reviewedItems != nil
    let overviewClosed = preserved?.detail?.overviewClosed
    let summary = now < interval.end && overviewClosed != true
      ? nil : preserved == nil ? Self.summary(from: items) : preserved?.detail?.summary
    let cutoff = preserved?.detail?.cutoff
    let detail: DayDiary.Body?
    if reviewed || summary != nil || cutoff != nil || sameDate?.detail != nil || !omitted.isEmpty {
      let referenced = Set(items.flatMap { $0.recordIds ?? [] })
      detail = .init(summary: summary, timeline: reviewed ? chapters(items) : preserved?.detail?.timeline,
                     items: reviewed ? items : nil, omittedRecordIds: omitted.subtracting(referenced).sorted(),
                     cutoff: cutoff, overviewClosed: overviewClosed)
    } else {
      detail = nil
    }
    let crossing = (adjacentItems + adjacentDrafts.map(\.item)).contains {
      ($0.start ?? .distantFuture) < interval.start && ($0.lastActivity ?? .distantPast) > interval.start
    }
    guard detail != nil || !drafts.isEmpty || sameDate != nil || crossing else { return nil }
    var result = DayDiary(date: key, detail: detail, drafts: drafts.isEmpty ? nil : drafts,
                    needsRegen: (preserved ?? live)?.needsRegen,
                    failed: (preserved ?? live)?.failed?.value == true ? FlexBool(true) : nil,
                    isLocalDay: true, catchUpDate: drafts.isEmpty ? nil : live?.date, catchUpCutoff: live?.detail?.cutoff)
    result.adjacentItems = adjacentItems.isEmpty ? nil : adjacentItems
    result.adjacentDrafts = adjacentDrafts.isEmpty ? nil : adjacentDrafts
    return result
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
    var sentences: [String] = []
    var seen = Set<String>()
    for item in items {
      let description = item.description.trimmingCharacters(in: .whitespacesAndNewlines)
      let text = (description.isEmpty ? item.title : description).split(whereSeparator: \.isWhitespace).joined(separator: " ")
      let sentence = text.range(of: #"[。！？!?]|\.(?= |$)"#, options: .regularExpression)
        .map { String(text[..<$0.upperBound]) } ?? text
      let normalized = sentence.trimmingCharacters(in: .punctuationCharacters).lowercased()
      guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
      sentences.append(sentence)
      if sentences.count == 4 { break }
    }
    let hasCJK = sentences.contains { $0.range(of: #"[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}]"#, options: .regularExpression) != nil }
    var remaining = hasCJK ? 160 : 70
    var parts: [String] = []
    for sentence in sentences {
      let units = hasCJK ? sentence.ranges(of: #/[A-Za-z0-9]+(?:[._\/+:-][A-Za-z0-9]+)*|[^\s]/#)
        : sentence.ranges(of: #/[\p{L}\p{N}]+(?:[._\/+:-][\p{L}\p{N}]+)*/#)
      if units.count <= remaining {
        parts.append(sentence)
        remaining -= units.count
      } else {
        if parts.isEmpty { parts.append(String(sentence[..<units[remaining - 2].upperBound]) + "…") }
        break
      }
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
