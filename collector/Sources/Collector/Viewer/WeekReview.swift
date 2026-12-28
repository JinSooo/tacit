import SwiftUI
import CollectorCore

enum WeekReview {
  static func dates(containing selected: Date, through today: Date, calendar: Calendar = .current) -> [Date] {
    let day = calendar.startOfDay(for: selected)
    let offset = (calendar.component(.weekday, from: day) + 5) % 7
    return (0..<7).compactMap { calendar.date(byAdding: .day, value: $0 - offset, to: day) }
      .filter { $0 <= today }
  }

  static func line(summary: String?, titles: [String]) -> String {
    if let text = summary?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { return text }
    var seen = Set<String>()
    return titles.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(3).joined(separator: " · ")
  }

  static func line(_ diary: DayDiary) -> String {
    let items = (diary.detail?.items ?? []).filter { !$0.isFocus && !$0.isQuiet }
    return line(summary: diary.summary, titles: items.map(\.title))
  }
}

struct WeekReviewSheet: View {
  let day: Date
  let today: Date
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.readingScale) private var scale
  @Environment(\.viewerAccent) private var accent
  @State private var hoveredDay: Date?
  private struct Entry: Identifiable {
    let id: Date
    let text: String
  }
  @State private var result: (revision: Int, days: [Entry], partial: Bool)?

  var body: some View {
    VStack(spacing: 16) {
      HStack {
        Text(L10n.text(zh: "这一周", en: "Week in review"))
          .font(.system(size: TextSize.scaled(TextSize.heading, scale), weight: .semibold))
        Spacer()
        Button(L10n.text(zh: "完成", en: "Done")) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
      }.padding(.horizontal, 10)
      ScrollView {
        VStack(alignment: .leading, spacing: 6) {
          if let result, result.revision == store.revision {
            if result.partial {
              Text(L10n.text(zh: "部分日期暂时读不到", en: "Some days are unavailable")).foregroundStyle(Palette.muted)
            } else if result.days.isEmpty {
              Text(L10n.text(zh: "这一周还没有整理好的记录", en: "No reviewed entries this week")).foregroundStyle(Palette.muted)
            }
            ForEach(result.days) { entry in
              Button {
                dismiss()
                store.showReview(entry.id)
              } label: {
                VStack(alignment: .leading, spacing: 5) {
                  HStack(alignment: .firstTextBaseline) {
                    Text(ReviewDateStamp.short(entry.id, today: today))
                      .font(.system(size: TextSize.scaled(TextSize.meta, scale), weight: .semibold)).monospacedDigit()
                      .foregroundStyle(Calendar.current.isDate(day, inSameDayAs: entry.id) ? accent : Palette.muted)
                      .accessibilityLabel(ReviewDateStamp.accessibilityLabel(entry.id, today: today))
                    Spacer()
                    DisclosureChevron(expanded: false).foregroundStyle(Palette.muted)
                      .opacity(hoveredDay == entry.id ? 1 : 0).accessibilityHidden(true)
                  }
                  Text(entry.text).readingText().fixedSize(horizontal: false, vertical: true)
                }
                .padding(10).contentShape(Rectangle())
                .background { ReadingRowBackground(selected: false, hovering: hoveredDay == entry.id) }
              }
              .buttonStyle(TimelineRowStyle())
              .hoverState(Binding(get: { hoveredDay == entry.id }, set: { entered in
                if entered { hoveredDay = entry.id } else if hoveredDay == entry.id { hoveredDay = nil }
              }))
            }
          } else { DelayedProgress().frame(maxWidth: .infinity) }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .padding(.horizontal, 14).padding(.top, 24).padding(.bottom, 14).frame(width: 520, height: 460).background(Palette.paper)
    .task(id: store.contentKey) {
      let revision = store.revision
      while !Task.isCancelled {
        var days: [Entry] = [], partial = false
        for date in WeekReview.dates(containing: day, through: today) {
          guard !Task.isCancelled, revision == store.revision else { return }
          do {
            if let diary = try await store.dataSource.diary(date) {
              let text = WeekReview.line(diary)
              if !text.isEmpty { days.append(.init(id: date, text: text)) }
            }
          } catch is CancellationError { return }
          catch { partial = true }
        }
        guard !Task.isCancelled, revision == store.revision else { return }
        result = (revision, days, partial)
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }
}
