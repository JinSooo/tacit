import SwiftUI
import CollectorCore

struct DayActivityStrip: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  let intervals: [DateInterval]
  /// 零碎内容和专注块：画在同一条线上，颜色更淡。
  var lightIntervals: [DateInterval] = []
  let day: Date

  var body: some View {
    let all = TimelineActivity.union(intervals + lightIntervals)
    if let first = all.first, let last = all.last {
      let start = first.start, end = last.end
      HStack(spacing: 12) {
        Text(ReviewTime.clock(start, on: day))
        ActivityEngraving(range: start...end, intervals: intervals, lightIntervals: lightIntervals, accent: accent)
          .frame(height: 32)
        Text(ReviewTime.clock(end, on: day))
      }
      .font(.system(size: TextSize.scaled(TextSize.body, readingScale), design: .serif).monospacedDigit())
      .foregroundStyle(Palette.muted)
      .accessibilityElement(children: .ignore)
      .accessibilityAddTraits(.isImage)
      .accessibilityLabel(L10n.confirmedActivityPeriods)
      .accessibilityValue(all.map {
        L10n.activityPeriod(from: ReviewTime.clock($0.start, on: day), to: ReviewTime.clock($0.end, on: day))
      }.joined(separator: L10n.listSeparator))
    }
  }
}
