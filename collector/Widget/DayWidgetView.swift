import SwiftUI
import WidgetKit

struct DayWidgetView: View {
  let family: WidgetFamily
  let date: Date
  let snapshot: WidgetSnapshot
  /// 主程序选的主题色，默认群青。
  var accent = Palette.accent

  private var large: Bool { family == .systemLarge }
  private var language: AppLanguage { snapshot.resolvedLanguage }
  private var timeWidth: CGFloat { language == .zh ? 38 : 66 }
  private let columnSpacing: CGFloat = 12

  var body: some View {
    content
      .containerBackground(Palette.paper, for: .widget)
      .widgetURL(snapshot.timelineURL)
  }

  // 文档示意图也用这段布局，圆角与挂件背景由各自的容器负责。
  var content: some View {
    // 大号放不下时先少一段，不压缩间距。
    ViewThatFits(in: .vertical) {
      contents(recentCount: large ? 4 : 3)
      contents(recentCount: large ? 3 : 2)
      contents(recentCount: large ? 2 : 1)
    }
    .monospacedDigit()
    .padding(.horizontal, 16)
    .padding(.vertical, large ? 16 : 12)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }

  /// 大号分三块：日期和概述、活动条、最近几段，块间留白比块内大，读起来不挤。
  private func contents(recentCount: Int) -> some View {
    VStack(alignment: .leading, spacing: large ? 12 : 8) {
      VStack(alignment: .leading, spacing: 4) {
        Text(L10n.dayHeader(date, lang: language))
          .font(language == .zh ? .custom("Songti SC", size: large ? 21 : 18).weight(.semibold)
                                : .system(size: large ? 21 : 18, weight: .medium, design: .serif))
          .foregroundStyle(Palette.ink)
          .lineLimit(1)
          .accessibilityAddTraits(.isHeader)

        if let summary = snapshot.summary {
          Text(summary)
            .font(.system(size: TextSize.body))
            .foregroundStyle(Palette.readingBody)
            .lineSpacing(large ? TextSize.lineSpacing(TextSize.body) : 0)
            .lineLimit(large ? 3 : 2)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if let range = snapshot.activityRange(at: date) {
        activityStrip(range)
        let segments = snapshot.segments.prefix(recentCount)
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(segments.enumerated()), id: \.offset) { index, segment in
            recentRow(segment, latest: index == 0)
          }
        }
      } else if snapshot.summary == nil {
        Text(L10n.text(zh: "今天暂无时间线内容", en: "No timeline activity today", lang: language))
          .font(.system(size: TextSize.body))
          .foregroundStyle(Palette.muted)
          .lineLimit(1)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
  }

  private func activityStrip(_ range: ClosedRange<Date>) -> some View {
    let start = clock(range.lowerBound)
    let crossesMidnight = !Calendar.current.isDate(date, inSameDayAs: range.upperBound)
    let end = crossesMidnight && language == .zh ? "24:00" : clock(range.upperBound)
    return HStack(spacing: 8) {
      Text(start).fixedSize()
      ActivityEngraving(range: range, intervals: snapshot.activityIntervals, accent: accent)
        .frame(height: large ? 24 : 16)
      Text(end).fixedSize()
    }
    .font(.system(size: TextSize.caption, design: .serif).monospacedDigit())
    .foregroundStyle(Palette.muted)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(L10n.text(zh: "当天活动时段", en: "Activity today", lang: language))
    .accessibilityValue(L10n.text(zh: "\(start) 至 \(end)", en: "\(start) to \(end)", lang: language))
  }

  private func recentRow(_ segment: WidgetSnapshot.Segment, latest: Bool) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: columnSpacing) {
      Text(clock(segment.start))
        .font(.system(size: TextSize.caption, weight: latest ? .semibold : .regular, design: .serif).monospacedDigit())
        .foregroundStyle(latest ? accent : Palette.muted)
        .frame(width: timeWidth, alignment: .leading)
      VStack(alignment: .leading, spacing: 4) {
        Text(segment.title)
          .font(.system(size: TextSize.body, weight: .medium))
          .foregroundStyle(Palette.ink)
          .lineLimit(1)
        if large && !segment.description.isEmpty {
          Text(segment.description)
            .font(.system(size: TextSize.caption))
            .foregroundStyle(Palette.muted)
            .lineLimit(1)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.vertical, large ? 4 : 2)
    .accessibilityElement(children: .combine)
  }

  private func clock(_ date: Date) -> String {
    L10n.clock(date, lang: language)
  }
}
