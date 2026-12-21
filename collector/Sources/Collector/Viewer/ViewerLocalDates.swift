import Foundation
import CollectorCore

/// Every candidate is independent: older saved day boundaries may differ
/// from the current Hub clock, even if the selected day matches it exactly.
func readCanonicalDays(covering day: LocalTimelineDay, read: (String) async throws -> DayDiary?) async throws -> [DayDiary] {
  var diaries: [DayDiary] = []
  for key in [day.key] + day.candidateKeys.filter({ $0 != day.key }) {
    if let diary = try await read(key) { diaries.append(diary) }
  }
  return diaries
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
    var confirmed = false
    for diary in diaries {
      if (diary.detail?.reviewedItems ?? []).contains(where: {
        LocalTimelineDay.displayKey(start: $0.start, canonicalDate: diary.date, calendar: calendar) != diary.date
      }) { return true }
      if let bounds = LocalTimelineDay.canonicalBounds(of: diary),
         let date = TimelineDay.date(diary.date, calendar: calendar) {
        if LocalTimelineDay(date, calendar: calendar).interval != bounds { return true }
        confirmed = true
      } else if diary.detail?.summary != nil && diary.detail?.reviewedItems?.isEmpty != false {
        // days.active cannot distinguish an unplaced old overview from a
        // raw record. Ask for record dates if we have one of those diaries.
        return true
      }
    }
    return confirmed ? false : nil
  }

  func activeDates(in diaries: [DayDiary], now: Date) -> Set<String> {
    var keys = Set<String>()
    for diary in diaries {
      let items = diary.detail?.reviewedItems ?? []
      let live = LocalTimelineDay.liveDraftExpiry(in: diary, at: now) != nil
      let drafts = (diary.drafts ?? []).filter { live || $0.late == true }.map(\.item).filter { $0.start != nil }
      for item in items + drafts {
        let key = LocalTimelineDay.displayKey(start: item.start, canonicalDate: diary.date, calendar: calendar)
        if key.hasPrefix(self.key + "-") { keys.insert(key) }
        if let start = item.start, let last = item.lastActivity,
           let next = calendar.dateInterval(of: .day, for: start)?.end, last > next, interval.contains(next) {
          keys.insert(TimelineDay.key(next, calendar: calendar))
        }
      }
      if let summary = diary.detail?.summary, !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        if let date = LocalTimelineDay.canonicalBounds(of: diary)?.start, interval.contains(date),
           let projected = LocalTimelineDay(date, calendar: calendar).project([diary], now: now),
           projected.summary != nil, projected.date.hasPrefix(key + "-") {
          keys.insert(projected.date)
        }
      }
    }
    return keys
  }

  func recordDates(using source: any ViewerDataSource, alreadyActive: Set<String>) async throws -> ActiveDaysResult {
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var query = HubAPI.RecordQuery()
    query.from = format.string(from: interval.start)
    query.limit = 64
    var authoritative = true
    var dates = alreadyActive
    var end = interval.end
    while end > interval.start {
      try Task.checkCancellation()
      let lastMillis = end.addingTimeInterval(-0.001)
      if dates.contains(TimelineDay.key(lastMillis, calendar: calendar)) {
        end = calendar.startOfDay(for: lastMillis)
        continue
      }
      query.to = format.string(from: lastMillis)
      let page = try await source.records(query, cursor: nil)
      if page.offline == true { authoritative = false }
      let starts = page.records.map(\.start).filter { $0 >= interval.start && $0 < end }
      dates.formUnion(starts.map { TimelineDay.key($0, calendar: calendar) })
      guard page.nextCursor != nil, let oldest = starts.min() else { break }
      // The Hub returns newest-first. Once the oldest day in the page has
      // one record, the rest of that day cannot add a marker.
      end = calendar.startOfDay(for: oldest)
    }
    return ActiveDaysResult(dates: dates, authoritative: authoritative)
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
  for group in groups.sorted(by: { $0.date < $1.date }) {
    for raw in group.items {
      let item = raw.inCanonicalDay(group.date)
      guard seen.insert(item.timelineRowKey).inserted else { continue }
      let date = LocalTimelineDay.displayKey(start: item.start, canonicalDate: group.date, calendar: calendar)
      byDate[date, default: []].append(item)
    }
  }
  return byDate.keys.sorted(by: >).map { date in
    let items = byDate[date, default: []].sorted {
      ($0.start ?? .distantPast, $0.timelineRowKey) > ($1.start ?? .distantPast, $1.timelineRowKey)
    }
    return .init(date: date, items: items)
  }
}

extension DayDiary.Item {
  var timelineRowKey: String { occurrenceKey(on: "") }
}
