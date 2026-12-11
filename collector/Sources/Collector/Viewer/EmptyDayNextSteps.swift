import SwiftUI
import CollectorCore

/// 空着的一天，宋体那句下面给两个下一步：去最近有记录的那天（翻到第一条记录之前时是最早那天），
/// 补写这一天（同 ⌘N，补写框默认就是这一天）。日期取日历弹窗同一份按月数据，读到的月份顺手存进它的缓存（2026-12-11 用户确认）。
struct EmptyDayNextSteps: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.readingScale) private var readingScale
  let day: Date
  let today: Date
  let go: (Date) -> Void
  @State private var nearest: (day: Date, direction: TimelineCalendar.NearestDirection)?

  private struct Key: Equatable {
    let day: Date
    let revision: Int
  }

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 16) {
      if let nearest {
        Button(Self.label(nearest.day, direction: nearest.direction)) { go(nearest.day) }
          .buttonStyle(.accentLink)
          .transition(.opacity)
      }
      Button(L10n.addNoteForThisDay) { store.addingNote = true }.buttonStyle(.quiet)
    }
    .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
    .animation(Motion.quick, value: nearest?.day)
    .task(id: Key(day: day, revision: store.revision)) { await find() }
  }

  static func label(_ day: Date, direction: TimelineCalendar.NearestDirection) -> String {
    switch direction {
    case .earlier: L10n.nearestEarlierDay(Fmt.date(day))
    case .later: L10n.earliestRecordDay(Fmt.date(day))
    }
  }

  private func find() async {
    let calendar = TimelineCalendar.protocolCalendar(from: ViewerCalendar.formatting)
    let cache = store.activeDaysCache, revision = store.revision, source = store.dataSource
    let current = TimelineCalendar.Month(containing: today, calendar: calendar).key
    let found = try? await TimelineCalendar.nearestActiveDay(
      to: TimelineDay.key(day, calendar: calendar), today: TimelineDay.key(today, calendar: calendar)
    ) { month in
      if !cache.needsLoad(month: month, revision: revision, isCurrentMonth: month == current) {
        return cache.dates(for: month, fallback: [])
      }
      let result = try await source.activeDays(inMonth: month, bypassCache: false)
      cache.store(month: month, dates: result.dates, revision: revision, authoritative: result.authoritative)
      return result.dates
    }
    guard !Task.isCancelled else { return }
    nearest = found.flatMap { hit in TimelineDay.date(hit.day, calendar: calendar).map { ($0, hit.direction) } }
  }
}
