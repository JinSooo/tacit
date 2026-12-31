import SwiftUI

/// Derive each day from the local calendar, including short days, leap
/// months, and locales in which a week starts on Sunday rather than Monday.
struct TimelineMonth {
  let start: Date
  let previous: Date?
  let next: Date?
  let weekdays: [Date]
  let dates: [Date?]

  init(containing date: Date, through today: Date, calendar: Calendar = .current) {
    let current = min(today, date)
    let month = calendar.dateInterval(of: .month, for: current)
    let origin = month?.start ?? calendar.startOfDay(for: current)
    start = origin
    previous = calendar.date(byAdding: .month, value: -1, to: origin)
    next = month.flatMap { $0.end <= today ? $0.end : nil }
    let offset = (calendar.component(.weekday, from: origin) - calendar.firstWeekday + 7) % 7
    weekdays = (0..<7).compactMap { calendar.date(byAdding: .day, value: $0 - offset, to: origin) }
    var grid: [Date?] = (0..<42).map { index in
      guard index >= offset, let day = calendar.date(byAdding: .day, value: index - offset, to: origin),
            calendar.isDate(day, equalTo: origin, toGranularity: .month) else { return nil }
      return calendar.startOfDay(for: day)
    }
    while grid.count > 28, grid.suffix(7).allSatisfy({ $0 == nil }) { grid.removeLast(7) }
    dates = grid
  }
}

struct TimelineCalendar: View {
  let selected: Date
  let today: Date
  let recorded: Set<Date>
  let choose: (Date) -> Void
  @State private var browse: Date?
  @State private var picking = false
  @Environment(\.dynamicTypeSize) private var type
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.layoutDirection) private var direction

  var body: some View {
    let focus = min(browse ?? selected, today)
    let month = TimelineMonth(containing: focus, through: today)
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 0) {
        Button {
          withAnimation(reduceMotion ? nil : PaperMotion.quick) { picking.toggle() }
        } label: {
          HStack(spacing: 6) {
            SwiftUI.Text(focus.formatted(.dateTime.month(.wide).year())).font(.headline)
            Image(systemName: "chevron.down").font(.caption.weight(.semibold))
              .rotationEffect(.degrees(picking ? 180 : 0)).foregroundStyle(Paper.muted)
          }
          .frame(minHeight: 48).contentShape(Rectangle())
          .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        }
        .accessibilityHint(picking ? words("显示月历", "Show calendar") : words("按日期跳转", "Jump to a date"))
        Spacer(minLength: 0)
        if picking {
          Button(words("前往", "Go")) { choose(focus.day) }
            .frame(minWidth: 48, minHeight: 48).foregroundStyle(Paper.accent)
        } else {
          step(month.previous, forward: false)
          step(month.next, forward: true)
        }
      }
      .padding(.leading, 12)
      if picking {
        DatePicker(words("日期", "Date"), selection: Binding(get: { focus }, set: { browse = $0.day }),
                   in: ...today, displayedComponents: .date)
          .datePickerStyle(.wheel).labelsHidden()
          .frame(maxWidth: .infinity)
      } else {
        calendar(month)
          .id(month.start).transition(.identity)
          .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { value in
            let motion = value.translation
            guard abs(motion.width) > max(48, abs(motion.height) * 1.5) else { return }
            let ahead = direction == .rightToLeft ? motion.width > 0 : motion.width < 0
            if let date = ahead ? month.next : month.previous { browse = date }
          })
          .sensoryFeedback(.selection, trigger: month.start)
      }
    }
    .buttonStyle(.plain).foregroundStyle(Paper.ink)
    .padding(.horizontal, 7).padding(.top, 22).padding(.bottom, 12)
  }

  private func step(_ date: Date?, forward: Bool) -> some View {
    Button { if let date { browse = date } } label: {
      ActionIcon(name: forward ? "chevron.forward" : "chevron.backward",
                 label: forward ? words("下个月", "Next month") : words("上个月", "Previous month"))
    }
    .disabled(date == nil)
    .foregroundStyle(date == nil ? Paper.muted.opacity(0.42) : Paper.ink)
  }

  private func calendar(_ month: TimelineMonth) -> some View {
    let columns = Array(repeating: GridItem(.flexible(minimum: 1), spacing: 0), count: 7)
    return LazyVGrid(columns: columns, spacing: 0) {
      ForEach(month.weekdays, id: \.self) { day in
        SwiftUI.Text(day.formatted(.dateTime.weekday(type >= .xxLarge ? .narrow : .abbreviated)))
          .font(.caption.weight(.medium)).foregroundStyle(Paper.muted).lineLimit(1)
          .frame(height: 32).accessibilityHidden(true)
      }
      ForEach(month.dates.indices, id: \.self) { index in
        if let day = month.dates[index] {
          cell(day)
        } else {
          Color.clear.frame(height: 48).accessibilityHidden(true)
        }
      }
    }
    .dynamicTypeSize(...DynamicTypeSize.xxLarge)
  }

  private func cell(_ date: Date) -> some View {
    let chosen = date == selected
    let marked = recorded.contains(date)
    let current = date == today
    let label = date.formatted(.dateTime.year().month(.wide).day().weekday(.wide))
    let value = [current ? words("今天", "Today") : nil, marked ? words("有记录", "Has records") : nil]
      .compactMap { $0 }.joined(separator: ", ")
    return Button { choose(date) } label: {
      ZStack {
        if chosen { Circle().fill(current ? Paper.accent : Paper.ink).frame(width: 34, height: 34) }
        SwiftUI.Text(Calendar.current.component(.day, from: date), format: .number)
          .font(.system(.body, design: .rounded, weight: chosen || current ? .semibold : .regular))
          .monospacedDigit()
          .foregroundStyle(chosen ? (current ? Paper.onAccent : Paper.canvas) : (current ? Paper.accent : Paper.ink))
        if marked { Circle().fill(Paper.accent).frame(width: 4, height: 4).offset(y: 21) }
      }
      .frame(maxWidth: .infinity, minHeight: 48)
      .contentShape(Rectangle())
    }
    .disabled(date > today).opacity(date > today ? 0.32 : 1)
    .accessibilityLabel(label).accessibilityValue(value)
    .accessibilityAddTraits(chosen ? .isSelected : [])
  }
}
