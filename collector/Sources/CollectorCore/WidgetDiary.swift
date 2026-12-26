import Foundation

extension WidgetSnapshot {
  /// Both the day review and its live drafts exclude private originals and corrections at the hub.
  public init(diary: DayDiary?, now: Date, calendar: Calendar = .current,
              language: AppLanguage? = nil, iconFor: (DayDiary.Item.App) -> String? = { _ in nil }) {
    let day = TimelineDay.key(now, calendar: calendar)
    guard let diary, diary.date == day,
          let midnight = calendar.dateInterval(of: .day, for: now)?.end else {
      self.init(day: day, language: language)
      return
    }
    let selection = TimelineDaySelection(diary: diary, isToday: true, now: now)
    let items = (selection.reviewedItems ?? []) + selection.drafts
    let draftExpiry = Dictionary((diary.drafts ?? []).compactMap { draft in
      draft.expiresAt.map { (draft.item.occurrenceKey(on: day), $0) }
    }, uniquingKeysWith: min)
    let draftKeys = Set(selection.drafts.map { $0.occurrenceKey(on: day) })
    let segments = items.compactMap { item -> (id: String, segment: Segment)? in
      let key = item.occurrenceKey(on: day)
      let listed = item.listed(isDraft: draftKeys.contains(key), lang: language ?? .current)
      let title = listed.title.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let start = item.start, TimelineDay.key(start, calendar: calendar) == day, !title.isEmpty else { return nil }
      let end = min(item.end ?? start, midnight)
      let first = item.apps?.first ?? item.sources.first.map { DayDiary.Item.App(source: $0, app: nil) }
      return (key, Segment(
        start: start, end: TimelinePresence.hasDuration(activeSeconds: item.activeSeconds, start: start, end: end) ? end : start,
        title: title, description: listed.description, source: first?.source, icon: first.flatMap(iconFor),
        expiresAt: draftKeys.contains(key) ? draftExpiry[key] : nil,
        activeIntervals: TimelineActivity.confirmedIntervals(for: [item], on: now, calendar: calendar)
      ))
    }.sorted { ($0.segment.start, $0.id) > ($1.segment.start, $1.id) }
    self.init(day: day, summary: selection.reviewedItems == nil ? nil : diary.summary,
              segments: segments.map(\.segment), language: language)
  }
}
