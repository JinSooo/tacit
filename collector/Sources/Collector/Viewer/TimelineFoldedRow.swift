import SwiftUI
import CollectorCore

/// A folded group has up to three leaves. They slide back under the first
/// when the real records are exposed. The count next to them stays exact.
struct StackedPages: View {
  let count: Int
  let expanded: Bool
  @Environment(\.viewerAccent) private var accent
  @Environment(\.readingScale) private var scale
  @Environment(\.accessibilityReduceMotion) private var reduced

  var body: some View {
    if count > 1 {
      ZStack {
        ForEach((0..<min(count, 3)).reversed(), id: \.self) { index in
          let shift = expanded ? 0 : CGFloat(index)
          RoundedRectangle(cornerRadius: 2.5 * scale, style: .continuous)
            .fill(index == 0 ? Palette.paperRaised : Palette.fill)
            .overlay {
              RoundedRectangle(cornerRadius: 2.5 * scale, style: .continuous)
                .strokeBorder(accent.opacity(index == 0 ? 0.88 : 0.56), lineWidth: scale)
            }
            .frame(width: 14 * scale, height: 11 * scale)
            .overlay {
              if index == 0 {
                VStack(alignment: .leading, spacing: 1.5 * scale) {
                  Capsule().frame(width: 8 * scale, height: scale)
                  Capsule().frame(width: 5 * scale, height: scale)
                }.foregroundStyle(accent)
              }
            }
            .rotationEffect(.degrees(-5 * shift))
            .offset(x: -2.25 * shift * scale, y: -2.25 * shift * scale)
        }
      }
      .offset(x: expanded ? 0 : 2 * scale, y: expanded ? 0 : 2 * scale)
      .frame(width: 22 * scale, height: 18 * scale)
      .animation(reduced || Motion.keyboardInput ? nil : Motion.standard, value: expanded)
      .accessibilityHidden(true).allowsHitTesting(false)
    }
  }
}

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
              HStack(spacing: 6) {
                StackedPages(count: count, expanded: open)
                Text(continued ? L10n.continuedFromYesterday : L10n.timelineParts(count))
                  .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
                  .foregroundStyle(Palette.muted)
              }.fixedSize()
            }
            if !continued && !open && !preview.description.isEmpty {
              Text(preview.description).readingText().lineLimit(1)
            }
          } else {
            HStack(spacing: 8) {
              StackedPages(count: count, expanded: open)
              Text(L10n.minorItemsCount(count))
                .font(.system(size: TextSize.scaled(TextSize.reading, readingScale))).monospacedDigit()
            }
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
      .background { ReadingRowBackground(selected: selected, hovering: hovering) }
      .contentShape(Rectangle())
    }
    .buttonStyle(TimelineRowStyle())
    .hoverState($hovering)
    // 不另包一层辅助功能元素：那样会丢掉按钮的“按下”动作，旁白展不开这一行。
    .accessibilityValue(TimelineRowStyle.status(draft: draft, expanded: open))
    .accessibilityAddTraits(selected ? .isSelected : [])
    .overlay(alignment: .topLeading) {
      if draft {
        InkDot(accent: accent, moment: nil)
          .scaleEffect(readingScale)
          .offset(x: TimelineReadingLayout.markerCenter(readingScale) - InkDot.diameter / 2,
                  y: Self.rowPadding + TextSize.scaled(9.5, readingScale) - InkDot.diameter / 2)
      }
    }
  }
}
