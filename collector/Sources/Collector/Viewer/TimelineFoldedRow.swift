import SwiftUI
import CollectorCore

/// 同一事项用最新一段作预览。零碎行只报数量，避免暗示连续在场。
struct TimelineFoldedRow: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  let count: Int
  let open: Bool
  var selected = false
  var activity: DayDiary.Item?
  var draft = false
  var times = ReviewTime.Times(start: "")
  var continued = false
  let onToggle: () -> Void
  @State private var hovering = false

  private static let rowPadding: CGFloat = 12

  var body: some View {
    let preview = activity?.listed(isDraft: draft)
    Button { Motion.animate { onToggle() } } label: {
      HStack(alignment: .firstTextBaseline, spacing: 0) {
        TimelineTimeColumn(times: times, nested: activity == nil || continued)
          .padding(.trailing, TimelineReadingLayout.gutter(readingScale))
        VStack(alignment: .leading, spacing: 6) {
          if let preview {
            HStack(alignment: .firstTextBaseline) {
              Text(preview.title)
                .font(.system(size: TextSize.scaled(TextSize.title, readingScale), weight: .medium))
                .lineLimit(continued ? 1 : 2)
              Spacer(minLength: 0)
              Text(continued ? L10n.continuedFromYesterday : L10n.timelineParts(count))
                .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
                .foregroundStyle(Palette.muted).fixedSize()
            }
            if !continued && !open && !preview.description.isEmpty {
              Text(preview.description).readingText().lineLimit(2)
            }
          } else {
            Text(L10n.minorItemsCount(count))
              .font(.system(size: TextSize.scaled(TextSize.reading, readingScale))).monospacedDigit()
          }
        }
        .foregroundStyle(activity == nil || continued ? Palette.muted : Palette.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
        // 箭头只在指着、选中或展开时出现；不出现时仍占位。
        DisclosureChevron(expanded: open)
          .foregroundStyle(open ? accent : Palette.muted)
          .opacity(hovering || open || selected ? 1 : 0)
          .animation(Motion.quick, value: hovering)
          .padding(.leading, 12).accessibilityHidden(true)
      }
      .multilineTextAlignment(.leading)
      .padding(.horizontal, TimelineReadingLayout.edge)
      .padding(.vertical, Self.rowPadding)
      .background(selected ? accent.opacity(0.13) : hovering ? Palette.fill.opacity(0.7) : .clear,
                  in: RoundedRectangle(cornerRadius: Radius.group, style: .continuous))
      .contentShape(Rectangle())
    }
    .buttonStyle(TimelineRowStyle())
    .hoverState($hovering)
    // 不另包一层辅助功能元素：那样会丢掉按钮的“按下”动作，旁白展不开这一行。
    .accessibilityValue(open ? L10n.expanded : L10n.collapsed)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .background(alignment: .leading) {
      Rectangle().fill(Palette.hairline).frame(width: 1)
        .offset(x: TimelineReadingLayout.axis(readingScale))
        .accessibilityHidden(true).allowsHitTesting(false)
    }
    .overlay(alignment: .topLeading) {
      InkDot(isDraft: draft, color: Palette.muted, accent: accent, moment: nil)
        .scaleEffect(readingScale)
        .offset(x: TimelineReadingLayout.axis(readingScale) - (InkDot.diameter - 1) / 2,
                y: Self.rowPadding + TextSize.scaled(9.5, readingScale) - InkDot.diameter / 2)
    }
  }
}
