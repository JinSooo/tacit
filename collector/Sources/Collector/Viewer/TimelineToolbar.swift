import SwiftUI
import CollectorCore

/// 换天时标题栏先换日期，正文稍后才到。昨天的草稿不能让今天的整理按钮提前出现。
enum TimelineOrganizePlacement {
  case hidden, menu, toolbar

  init(selectedDay: Date, loadedDay: Date, today: Date, canManage: Bool, hasDrafts: Bool) {
    guard selectedDay == today, canManage else { self = .hidden; return }
    self = loadedDay == today && hasDrafts ? .toolbar : .menu
  }
}

/// 筛选靠左，整理在换天控件之前，换天和“…”始终靠右。
struct TimelineToolbar<Filters: View, Organize: View, More: View>: ToolbarContent {
  @Environment(ViewerStore.self) private var store
  @Binding var day: Date
  let today: Date
  @ViewBuilder let filters: Filters
  @ViewBuilder let organize: Organize
  @ViewBuilder let more: More

  var body: some ToolbarContent {
    ToolbarItem(placement: .navigation) {
      if store.timelineDensity == .detailed {
        Button { Motion.animate { store.timelineDensity = .compact } } label: { PhIcon("caret-left", size: PhIcon.toolbar) }
          .help(L10n.backToSimple).accessibilityLabel(L10n.backToSimple).keyboardShortcut("[", modifiers: .command)
      }
    }
    // Keep the controls for changing days and opening the menu out of overflow on
    // small windows, even with both a source and a long device name selected.
    ToolbarItemGroup(placement: .navigation) { filters }
    ToolbarItem(placement: .primaryAction) { organize.preGlassButtonStyle(ToolbarChipStyle()) }
    ToolbarItem(placement: .primaryAction) {
      // 旧系统的 ControlGroup 把文字段画成带框、图标段不带框，图标还高出 4pt：换成三个并排的同款块。
      if SystemLook.hasGlass {
        ControlGroup { dayButtons }
      } else {
        HStack(spacing: 4) { dayButtons }.buttonStyle(ToolbarChipStyle())
      }
    }
    if #available(macOS 26.0, *) { ToolbarSpacer(.fixed, placement: .primaryAction) }
    ToolbarItem(placement: .primaryAction) {
      Menu { more } label: { PhIcon("dots-three", size: PhIcon.toolbar, label: L10n.more) }
        .menuIndicator(.hidden)
        .preGlassMenuChip()
        .help(L10n.more)
    }
  }

  @ViewBuilder private var dayButtons: some View {
    Button { $day.shiftDay(by: -1, through: today) } label: { PhIcon("caret-left", size: PhIcon.toolbar) }
      .help(L10n.previousDay).accessibilityLabel(L10n.previousDay)
    Button { day = today } label: { Text(L10n.today).fixedSize() }.disabled(day >= today)
    Button { $day.shiftDay(by: 1, through: today) } label: { PhIcon("caret-right", size: PhIcon.toolbar) }
      .help(L10n.nextDay).accessibilityLabel(L10n.nextDay).disabled(day >= today)
  }
}

extension View {
  /// 旧系统上让菜单按钮和工具栏的其他按钮同款；新系统沿用系统的玻璃胶囊。
  @ViewBuilder func preGlassMenuChip() -> some View {
    if SystemLook.hasGlass { self } else { menuStyle(.button).buttonStyle(ToolbarChipStyle()) }
  }
}

/// 未筛选时只放图标，选中后显示当前值。菜单可直接换一项，清除只影响这一项。
struct TimelineFilterMenu<Value: Hashable>: View {
  @Environment(\.viewerAccent) private var accent
  let icon: String
  let title: String
  let all: String
  let options: [Value]
  var labelWidth: CGFloat = 112
  @Binding var selection: Value?
  let name: (Value) -> String
  let clear: () -> Void

  var body: some View {
    let label = selection.map(name) ?? title
    HStack(spacing: 0) {
      if options.count > 1 {
        Menu {
          Picker(title, selection: $selection) {
            Text(all).tag(Value?.none)
            ForEach(options, id: \.self) { value in Text(name(value)).tag(Value?.some(value)) }
          }
          .pickerStyle(.inline).labelsHidden()
        } label: {
          filterLabel
        }
        .menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain)
        .accessibilityLabel(title).accessibilityValue(selection == nil ? all : label)
        .help(selection == nil ? title : L10n.onlyShowing(label))
      } else if selection != nil {
        filterLabel
      }
      if selection != nil {
        Button { Motion.animate { clear() } } label: {
          PhIcon("x", size: 12).frame(width: 24, height: 28).contentShape(Rectangle())
        }
        .buttonStyle(.quiet)
        .help(L10n.onlyShowing(label) + "\n" + L10n.clearThisFilter)
        .accessibilityLabel(L10n.clearThisFilter + " " + label)
      }
    }
    .foregroundStyle(selection == nil ? Palette.ink : accent)
    .padding(.horizontal, 3)
  }

  private var filterLabel: some View {
    HStack(spacing: 4) {
      PhIcon(icon, size: PhIcon.toolbar, label: selection == nil ? title : nil)
      if let selection {
        Text(name(selection)).lineLimit(1).truncationMode(.middle).frame(maxWidth: labelWidth)
      }
    }
    .frame(minWidth: 30, minHeight: 30)
    .contentShape(Rectangle())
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
      HStack(alignment: .firstTextBaseline, spacing: 8) {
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
