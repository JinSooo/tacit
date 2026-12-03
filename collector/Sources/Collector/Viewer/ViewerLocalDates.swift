import Foundation
import CollectorCore

/// Load the canonical dates that can contribute to a local day. A normal
/// same-zone request finishes after the first read.
func readCanonicalDays(covering day: LocalTimelineDay, read: (String) async throws -> DayDiary?) async throws -> [DayDiary] {
  let center = try await read(day.key)
  let bounds = center.flatMap(LocalTimelineDay.canonicalBounds)
  var result = center.map { [$0] } ?? []
  let keys = day.candidateKeys
  if bounds.map({ $0.start > day.interval.start }) ?? true {
    for key in keys.filter({ $0 < day.key }).reversed() {
      if let diary = try await read(key) {
        result.insert(diary, at: 0)
        if let bounds = LocalTimelineDay.canonicalBounds(of: diary), bounds.start <= day.interval.start { break }
      }
    }
  }
  if bounds.map({ $0.end < day.interval.end }) ?? true {
    for key in keys where key > day.key {
      if let diary = try await read(key) {
        result.append(diary)
        if let bounds = LocalTimelineDay.canonicalBounds(of: diary), bounds.end >= day.interval.end { break }
      }
    }
  }
  return result
}

struct ViewerLocalMonth {
  let key: String
  let interval: DateInterval
  let calendar: Calendar

  init?(_ key: String, calendar: Calendar) {
    let calendar = TimelineCalendar.protocolCalendar(from: calendar)
    guard let first = TimelineDay.date(key + "-01", calendar: calendar),
          let interval = calendar.dateInterval(of: .month, for: first),
          TimelineCalendar.Month(containing: first, calendar: calendar).key == key else { return nil }
    self.key = key
    self.interval = interval
    self.calendar = calendar
  }

  var canonicalRange: ClosedRange<String> {
    let first = LocalTimelineDay(interval.start, calendar: calendar).candidateKeys.first!
    let last = LocalTimelineDay(interval.end.addingTimeInterval(-0.001), calendar: calendar).candidateKeys.last!
    return first...last
  }

  func hasShiftedDays(_ diaries: [DayDiary]) -> Bool? {
    let inMonth = diaries.filter { $0.date.hasPrefix(key + "-") }
    let sample = inMonth.compactMap { diary in
      LocalTimelineDay.canonicalBounds(of: diary).map { (diary.date, $0) }
    }
    if !sample.isEmpty {
      return sample.contains { date, bounds in
        TimelineDay.date(date, calendar: calendar).map { LocalTimelineDay($0, calendar: calendar).interval != bounds } ?? true
      }
    }
    // When this month has no cached diary, a known foreign offset still
    // requires an absolute-time record query for its calendar markers.
    return diaries.compactMap { diary in
      LocalTimelineDay.canonicalBounds(of: diary).flatMap { bounds in
        TimelineDay.date(diary.date, calendar: calendar).map { LocalTimelineDay($0, calendar: calendar).interval != bounds }
      }
    }.first
  }

  func activeDates(in diaries: [DayDiary], now: Date) -> Set<String> {
    var keys = Set<String>()
    for diary in diaries {
      let items = diary.detail?.reviewedItems ?? []
      let drafts = LocalTimelineDay.liveDraftExpiry(in: diary, at: now, calendar: calendar) != nil ? (diary.drafts ?? []).map(\.item) : []
      for item in items + drafts {
        let key = LocalTimelineDay.displayKey(start: item.start, canonicalDate: diary.date, calendar: calendar)
        if key.hasPrefix(self.key + "-") { keys.insert(key) }
      }
      if let summary = diary.detail?.summary, !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        let date = LocalTimelineDay.canonicalBounds(of: diary)?.start ?? TimelineDay.date(diary.date, calendar: calendar)
        if let date, interval.contains(date),
           let projected = LocalTimelineDay(date, calendar: calendar).project([diary], now: now),
           projected.summary != nil, projected.date.hasPrefix(key + "-") {
          keys.insert(projected.date)
        }
      }
    }
    return keys
  }

  func recordDates(using source: any ViewerDataSource) async throws -> Set<String> {
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var query = HubAPI.RecordQuery()
    query.from = format.string(from: interval.start)
    query.to = format.string(from: interval.end.addingTimeInterval(-0.001))
    query.limit = 500
    var dates = Set<String>()
    var cursor: String?
    repeat {
      try Task.checkCancellation()
      let page = try await source.records(query, cursor: cursor)
      for record in page.records where record.start >= interval.start && record.start < interval.end {
        dates.insert(TimelineDay.key(record.start, calendar: calendar))
      }
      cursor = page.nextCursor
    } while cursor != nil
    return dates
  }
}

func timelineDayForRecord(
  _ record: HistoryRecord,
  calendar: Calendar,
  locate: () async throws -> HubAPI.TimelineLocation,
  canonicalDiary: (String) async throws -> DayDiary?,
  original: (String) async throws -> RecordDetail
) async throws -> Date {
  let location = try await locate()
  if location.segmentId != nil,
     let start = location.segment(in: try await canonicalDiary(location.date))?.start {
    return calendar.startOfDay(for: start)
  }
  let start: Date
  if let id = record.corrects {
    start = try await original(id).record.start
  } else {
    start = record.start
  }
  return calendar.startOfDay(for: start)
}

/// Keep hub pagination in canonical dates and group only the visible rows by
/// local day. The same local day can receive items from successive pages.
func localTimelineGroups(_ groups: [HubAPI.TimelineResult.Day], calendar: Calendar = .current) -> [HubAPI.TimelineResult.Day] {
  var byDate: [String: [DayDiary.Item]] = [:]
  var seen = Set<String>()
  for group in groups {
    for raw in group.items {
      let item = raw.inCanonicalDay(group.date)
      guard seen.insert(item.canonicalKey).inserted else { continue }
      let date = LocalTimelineDay.displayKey(start: item.start, canonicalDate: group.date, calendar: calendar)
      byDate[date, default: []].append(item)
    }
  }
  return byDate.keys.sorted(by: >).map { date in
    let items = byDate[date, default: []].sorted {
      ($0.start ?? .distantPast, $0.canonicalKey) > ($1.start ?? .distantPast, $1.canonicalKey)
    }
    return .init(date: date, items: items)
  }
}

extension DayDiary.Item {
  var canonicalKey: String { key(on: "") }
}
