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
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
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
                  Text(ViewerFormat.dayTitle(entry.id)).font(.system(size: TextSize.scaled(TextSize.meta, scale))).foregroundStyle(Palette.muted)
                  Text(entry.text).fixedSize(horizontal: false, vertical: true)
                    .font(.system(size: TextSize.scaled(TextSize.body, scale))).foregroundStyle(Palette.ink)
                }
                .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
              }.buttonStyle(.plain)
            }
          } else { ProgressView().frame(maxWidth: .infinity) }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .padding(24).frame(width: 520, height: 460).background(Palette.paper)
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
