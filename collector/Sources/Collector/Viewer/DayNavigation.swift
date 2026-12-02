import SwiftUI
import CollectorCore

struct DayNavigation: ToolbarContent {
  @Environment(ViewerStore.self) private var store
  @Binding var day: Date
  @Binding var picking: Bool
  var today = Calendar.current.startOfDay(for: Date())

  var body: some ToolbarContent {
    ToolbarItemGroup(placement: .navigation) {
      ControlGroup {
        Button { $day.shiftDay(by: -1, through: today) } label: { PhIcon("caret-left", size: PhIcon.toolbar) }
          .help(L10n.previousDay).accessibilityLabel(L10n.previousDay).keyboardShortcut("[", modifiers: .command)
        Button(L10n.today) { day = today }.disabled(day >= today).keyboardShortcut("t", modifiers: .command)
        Button { $day.shiftDay(by: 1, through: today) } label: { PhIcon("caret-right", size: PhIcon.toolbar) }
          .help(L10n.nextDay).accessibilityLabel(L10n.nextDay).keyboardShortcut("]", modifiers: .command).disabled(day >= today)
      }
      Button { picking = true } label: { PhIcon("calendar-blank", size: PhIcon.toolbar) }
        .help(L10n.jumpToDate).accessibilityLabel(L10n.jumpToDate)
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
}

extension Binding where Value == Date {
  func shiftDay(by days: Int, through today: Date, calendar: Calendar = .current) {
    guard let shifted = calendar.date(byAdding: .day, value: days, to: wrappedValue) else { return }
    // 跳过午夜的那天从 01:00 开始，翻页时要取目标日期自己的起点。
    let target = calendar.startOfDay(for: shifted)
    if target <= today { wrappedValue = target }
  }
}
