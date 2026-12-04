import SwiftUI
import CollectorCore

/// 时间线的标题栏。换天和“简约 / 详细”一直在原位，滚到哪都够得着；只在部分日子出现的放最左，不挤动它们。
struct TimelineToolbar<Leading: View>: ToolbarContent {
  @Environment(ViewerStore.self) private var store
  @Binding var day: Date
  let today: Date
  @ViewBuilder let leading: Leading

  var body: some ToolbarContent {
    ToolbarItemGroup(placement: .primaryAction) {
      leading
      Button { store.addingNote = true } label: { PhIcon("note-pencil", size: PhIcon.toolbar) }
        .help(L10n.addANote).accessibilityLabel(L10n.addANote)
    }
    if #available(macOS 26.0, *) { ToolbarSpacer(.fixed, placement: .primaryAction) }
    ToolbarItem(placement: .primaryAction) {
      ControlGroup {
        Button { $day.shiftDay(by: -1, through: today) } label: { PhIcon("caret-left", size: PhIcon.toolbar) }
          .help(L10n.previousDay).accessibilityLabel(L10n.previousDay)
        Button(L10n.today) { day = today }.disabled(day >= today)
        Button { $day.shiftDay(by: 1, through: today) } label: { PhIcon("caret-right", size: PhIcon.toolbar) }
          .help(L10n.nextDay).accessibilityLabel(L10n.nextDay).disabled(day >= today)
      }
    }
    if #available(macOS 26.0, *) { ToolbarSpacer(.fixed, placement: .primaryAction) }
    ToolbarItem(placement: .primaryAction) {
      // 两个图标都表达不准“简约 / 详细”，直接用字。
      Picker(L10n.timeline, selection: Binding(get: { store.timelineDensity }, set: { density in
        store.historyFocus = nil
        Motion.animate { store.timelineDensity = density }
      })) {
        Text(L10n.simple).tag(TimelineDensity.compact)
        Text(L10n.detailed).tag(TimelineDensity.detailed)
      }
      .pickerStyle(.segmented).labelsHidden().fixedSize()
    }
  }
}

/// 日期就是日历的入口。页首的大日期和滚动后标题栏里的小日期共用。
struct TimelineDateButton<Label: View>: View {
  @Environment(ViewerStore.self) private var store
  @Binding var day: Date
  let today: Date
  var chevronSize: CGFloat = 11
  @ViewBuilder let label: Label
  @State private var picking = false
  @State private var hovering = false

  var body: some View {
    Button { picking = true } label: {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        label
        DisclosureChevron(expanded: picking, size: chevronSize)
          .foregroundStyle(hovering || picking ? Palette.muted : Palette.faint)
      }
      .padding(.horizontal, 8).padding(.vertical, 4)
      .background(hovering || picking ? Palette.fill : Color.clear,
                  in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
    .help(L10n.jumpToDate)
    .accessibilityLabel(ReviewDateStamp.accessibilityLabel(day, today: today))
    .accessibilityHint(L10n.jumpToDate)
    .popover(isPresented: $picking, arrowEdge: .bottom) {
      TimelineCalendarPopover(
        selectedDay: $day,
        today: today,
        isPresented: $picking,
        dataSource: store.dataSource,
        cache: store.activeDaysCache,
        revision: store.revision
      )
    }
  }
}

extension Binding where Value == Date {
  func shiftDay(by days: Int, through today: Date, calendar: Calendar = .current) {
    guard let shifted = calendar.date(byAdding: .day, value: days, to: wrappedValue) else { return }
    // 跳过午夜的那天从 01:00 开始，翻页时要取目标日期自己的起点。
    let target = calendar.startOfDay(for: shifted)
    if target <= today { wrappedValue = target }
  }
}
