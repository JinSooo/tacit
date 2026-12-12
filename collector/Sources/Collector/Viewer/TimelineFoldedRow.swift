import SwiftUI
import CollectorCore

/// 相邻的几段零碎内容折成的一行（共用样例 schema/fixtures/timeline-quiet-focus.json）。
/// 和段行用同一列时间、同一条轴；字用次要色，点开后几段原地接在下面、淡显，再点收起。
struct TimelineFoldedRow: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  let day: Date
  let start: Date
  let end: Date
  let count: Int
  let open: Bool
  var selected = false
  let onToggle: () -> Void
  @State private var hovering = false

  private static let rowPadding: CGFloat = 12

  var body: some View {
    let startText = ReviewTime.clock(start, on: day), endText = ReviewTime.clock(end, on: day)
    Button { Motion.animate { onToggle() } } label: {
      HStack(alignment: .firstTextBaseline, spacing: 0) {
        TimelineTimeColumn(times: ReviewTime.Times(start: startText, end: endText == startText ? nil : endText), nested: true)
          .padding(.trailing, TimelineReadingLayout.gutter(readingScale))
        Text(L10n.minorItemsCount(count))
          .font(.system(size: TextSize.scaled(TextSize.reading, readingScale)))
          .monospacedDigit()
          .foregroundStyle(Palette.muted)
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
    .accessibilityLabel(L10n.minorItems(start: startText, end: endText, count: count))
    .accessibilityValue(open ? L10n.expanded : L10n.collapsed)
    .accessibilityHint(open ? L10n.collapseMinorItems(count) : L10n.expandMinorItems(count))
    .accessibilityAddTraits(selected ? .isSelected : [])
    .background(alignment: .leading) {
      Rectangle().fill(Palette.hairline).frame(width: 1)
        .offset(x: TimelineReadingLayout.axis(readingScale))
        .accessibilityHidden(true).allowsHitTesting(false)
    }
    .overlay(alignment: .topLeading) {
      InkDot(isDraft: false, color: Palette.muted, accent: accent, moment: nil)
        .scaleEffect(readingScale)
        .offset(x: TimelineReadingLayout.axis(readingScale) - (InkDot.diameter - 1) / 2,
                y: Self.rowPadding + TextSize.scaled(9.5, readingScale) - InkDot.diameter / 2)
    }
  }
}
