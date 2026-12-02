import SwiftUI
import CollectorCore

struct DayActivityStrip: View {
  @Environment(\.viewerAccent) private var accent
  let intervals: [DateInterval]
  let day: Date

  var body: some View {
    if let first = intervals.first, let last = intervals.last {
      let start = first.start, end = last.end
      HStack(spacing: 10) {
        Text(ReviewTime.clock(start, on: day))
        Canvas { context, size in
          let duration = end.timeIntervalSince(start)
          guard duration > 0 else { return }
          func position(_ date: Date) -> CGFloat {
            size.width * date.timeIntervalSince(start) / duration
          }
          let center = size.height / 2
          context.fill(Path(CGRect(x: 0, y: center, width: size.width, height: 1)), with: .color(Palette.hairline))
          let calendar = Calendar.current
          var tick = calendar.dateInterval(of: .hour, for: start)?.end ?? end
          while tick < end {
            context.fill(Path(CGRect(x: position(tick), y: center - 3, width: 1, height: 7)), with: .color(Palette.hairline))
            tick = tick.addingTimeInterval(3600)
          }
          for interval in intervals {
            let left = position(interval.start), width = position(interval.end) - left
            let inset = min(1, width / 4)
            let bar = CGRect(x: left + inset, y: center - 2.5, width: width - 2 * inset, height: 5)
            context.fill(Capsule().path(in: bar), with: .color(accent))
          }
        }
        .frame(height: 14)
        Text(ReviewTime.clock(end, on: day))
      }
      .font(.system(size: TextSize.caption).monospacedDigit())
      .foregroundStyle(Palette.muted)
      .padding(.vertical, 5).padding(.bottom, 8)
      .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
      .accessibilityElement(children: .ignore)
      .accessibilityAddTraits(.isImage)
      .accessibilityLabel(L10n.confirmedActivityPeriods)
      .accessibilityValue(intervals.map {
        L10n.activityPeriod(from: ReviewTime.clock($0.start, on: day), to: ReviewTime.clock($0.end, on: day))
      }.joined(separator: L10n.listSeparator))
    }
  }
}
