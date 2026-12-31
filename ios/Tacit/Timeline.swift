import AVFoundation
import SwiftUI

enum Paper {
  private static func tone(_ light: UInt32, _ dark: UInt32) -> Color {
    Color(uiColor: UIColor { style in
      let rgb = style.userInterfaceStyle == .dark ? dark : light
      return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                     blue: CGFloat(rgb & 255) / 255, alpha: 1)
    })
  }
  static let canvas = tone(0xfafafa, 0x111114)
  static let raised = tone(0xffffff, 0x1D1D21)
  static let ink = tone(0x121215, 0xf5f5f6)
  static let text = tone(0x38383E, 0xd4d4da)
  static let muted = tone(0x616169, 0xacacb5)
  static let accent = tone(0xb8350b, 0xff8c5d)
  static let onAccent = tone(0xffffff, 0x111114)
  static let searchMark = tone(0xffdaa8, 0x66371e)
  static let playback = tone(0xffece3, 0x41271f)
  static let warning = tone(0xb11b48, 0xff889f)
  static let title = Font.title2.weight(.semibold)
  static let quote = Font.system(.title3, design: .serif)
  static let body = Font.callout

  // iOS's serif falls back to sans for Chinese. The bundled subset is for
  // calendar labels and the fixed empty lines only, never for a transcript.
  static func pageType(_ style: Font.TextStyle, size: CGFloat) -> Font {
    if Bundle.main.preferredLocalizations.first?.hasPrefix("zh") == true {
      return .custom("TacitPage-Regular", size: size, relativeTo: style)
    }
    return .system(style, design: .serif, weight: style == .title ? .semibold : nil)
  }
}

private struct PaperFormStyle: FormStyle {
  func makeBody(configuration: Configuration) -> some View {
    Form {
      configuration.content.listRowBackground(Paper.raised).textCase(nil)
    }
    .formStyle(.grouped)
    .listSectionSpacing(20)
    .scrollDismissesKeyboard(.interactively)
  }
}

extension Date {
  var clock: String { readingTime(seconds: false) }
  var sentenceClock: String { readingTime(seconds: true) }
  func sentenceClock(includingDate: Bool) -> String {
    includingDate ? calendarLabel(month: .abbreviated) + " " + sentenceClock : sentenceClock
  }

  // A day's axis uses minutes. Individual turns often start within the same minute.
  private func readingTime(seconds: Bool) -> String {
    guard Bundle.main.preferredLocalizations.first?.hasPrefix("zh") == true else {
      return formatted(date: .omitted, time: seconds ? .standard : .shortened)
    }
    let parts = Calendar.autoupdatingCurrent.dateComponents([.hour, .minute, .second], from: self)
    let minutes = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    return seconds ? minutes + String(format: ":%02d", parts.second ?? 0) : minutes
  }
  var day: Date { Calendar.current.startOfDay(for: self) }
  var calendarLabel: String { calendarLabel(month: .wide) }
  func calendarLabel(month: Date.FormatStyle.Symbol.Month, through end: Date? = nil) -> String {
    let calendar = Calendar.current
    let today = Date()
    let thisYear = calendar.isDate(self, equalTo: today, toGranularity: .year)
    if let end, end > self, !calendar.isDate(self, inSameDayAs: end) {
      let range = self..<end
      if thisYear, calendar.isDate(end, equalTo: today, toGranularity: .year) {
        return range.formatted(.interval.month(month).day())
      }
      return range.formatted(.interval.year().month(month).day())
    }
    if thisYear {
      return formatted(.dateTime.month(month).day())
    }
    return formatted(.dateTime.year().month(month).day())
  }

  // The same minute on two different dates is still a range. Rows on the
  // day page have no date label, so keep the end date beside the end time.
  func endClock(from start: Date, datesShown: Bool) -> String? {
    guard self > start else { return nil }
    if !Calendar.current.isDate(start, inSameDayAs: self) {
      return datesShown ? clock : calendarLabel(month: .abbreviated) + " " + clock
    }
    return start.clock == clock ? nil : clock
  }
}

struct ActionIcon: View {
  let name: String
  let label: String
  var body: some View {
    Image(systemName: name)
      .font(.body.weight(.medium))
      .dynamicTypeSize(...DynamicTypeSize.accessibility2)
      .frame(width: 48, height: 48)
      .contentShape(Rectangle())
      .accessibilityLabel(label)
  }
}

// Keep navigation and scroll position. Only the background needs a fresh
// identity so it can't interpolate after the rows have already changed color.
private struct PagePaper: View {
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    Paper.canvas.ignoresSafeArea().id(scheme).transition(.identity)
  }
}

struct PageSource: View {
  let name: String
  let symbol: String
  let date: String

  var body: some View {
    ViewThatFits(in: .horizontal) {
      SwiftUI.Text(date + " · " + name).fixedSize()
      HStack(spacing: 6) {
        Image(systemName: symbol)
        SwiftUI.Text(date)
      }.fixedSize()
      SwiftUI.Text(name).fixedSize()
      Image(systemName: symbol)
    }
    .font(.headline)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(name + ", " + date)
    .accessibilityAddTraits(.isHeader)
    .transition(.identity)
  }
}

private struct PageHeader<Actions: View>: View {
  let title: String
  let source: PageSource?
  @ViewBuilder var actions: () -> Actions
  @Environment(\.dismiss) private var dismiss
  private var back: some View {
    Button { dismiss() } label: { ActionIcon(name: "chevron.left", label: words("返回", "Back")) }
  }
  private var heading: some View {
    SwiftUI.Text(title).font(.headline).lineLimit(2).accessibilityAddTraits(.isHeader)
  }
  // Let the original title size the bar. Replacing it while scrolling must
  // never reflow the controls or change the height of the reading area.
  private func titleArea<Title: View>(@ViewBuilder _ content: () -> Title) -> some View {
    content()
      .opacity(source == nil ? 1 : 0).accessibilityHidden(source != nil)
      .frame(maxWidth: .infinity, alignment: .leading)
      .overlay(alignment: .leading) { source }
  }
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 0) {
        back
        titleArea { heading.fixedSize() }.padding(.trailing, 4)
        actions().foregroundStyle(Paper.accent)
      }
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 0) { back; Spacer(); actions().foregroundStyle(Paper.accent) }
        titleArea {
          ViewThatFits(in: .horizontal) {
            heading.fixedSize()
            heading.fontWidth(.condensed).fixedSize()
            heading
          }
        }
        .padding(.horizontal, 16).padding(.bottom, 8)
      }
    }
    .foregroundStyle(Paper.ink)
    .padding(.horizontal, 4)
    .background { PagePaper() }
    .paperEdge()
  }
}

extension View {
  func page(_ title: String) -> some View {
    page(title) { EmptyView() }
  }

  func page(_ title: String, source: PageSource? = nil, @ViewBuilder actions: @escaping () -> some View) -> some View {
    frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .formStyle(PaperFormStyle())
      .safeAreaInset(edge: .top, spacing: 0) { PageHeader(title: title, source: source, actions: actions) }
      .background { PagePaper() }
      .navigationTitle(title)
      .toolbar(.hidden, for: .navigationBar)
  }
}

/// An unpaired phone has no remote data to refresh. Avoid installing an
/// inert refresh control (which also retains the scroll view's environment).
private struct ComputerRefresh: ViewModifier {
  @Environment(Phone.self) private var phone

  func body(content: Content) -> some View {
    if phone.connection.name == nil {
      content
    } else {
      content.refreshable { [weak phone] in
        guard let phone else { return }
        await phone.connection.sync(phone, retry: true)
      }
    }
  }
}

/// The container survives the date change. Give the outgoing text a short
/// head start so two days’ records never compete at full contrast.
private struct DayTurn<Content: View>: View {
  let date: Date
  let reduced: Bool
  @ViewBuilder let content: Content

  var body: some View {
    ZStack {
      content.id(date).transition(reduced ? .identity : .asymmetric(
        insertion: .opacity.animation(.easeInOut(duration: 0.14).delay(0.02)),
        removal: .opacity.animation(.easeOut(duration: 0.12))))
    }
    .animation(reduced ? nil : PaperMotion.quick, value: date)
  }
}

struct Timeline: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.verticalSizeClass) private var height
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var selected: Date?
  @State private var calendarOpen = false
  @State private var calendarHeight: CGFloat = 372
  @State private var today = Date().day
  @State private var expiryTime = Date()
  @State private var review: RecordingExpiry?
  @State private var expanded = false
  @State private var welcome = false
  @State private var openFailed = false
  @State private var sharedDevices = Set<TimelineDevice>()
  @State private var selectedDevice: TimelineDevice?
  private var date: Date { selected ?? today }

  var body: some View {
    // Measure both header layouts against one snapshot. No sorting or rescanning
    // the library inside the narrow layout's nested ViewThatFits candidates.
    let date = self.date
    let book = phone.book
    let recordings = TimelineRecordingDay(book.talks, on: date)
    let allGaps = (book.gaps + book.watchGaps).sorted { $0.start < $1.start }
    let gapDays = allGaps.flatMap { [$0.start.day, $0.lastDay(now: today)] }
    let recorded = recordings.days.union(book.computerDays).union(book.weChatDays)
    let days = recorded.union(gapDays)
    let previous = days.lazy.filter { $0 < date }.max()
    let next = days.lazy.filter { $0 > date }.min()
    let localGaps = allGaps.filter { $0.covers(date, now: today) }
    let hasPhone = recordings.days.contains(date) || book.weChatDays.contains(date) || !localGaps.isEmpty
    let devices = phone.connection.canView ? sharedDevices.union(hasPhone ? [.phone] : []) : []
    let filter = selectedDevice.flatMap { devices.count > 1 && devices.contains($0) ? $0 : nil }
    let local = filter == nil || filter == .phone
    let gaps = local ? localGaps : []
    let visible = local ? recordings.visible : []
    let pending = local ? recordings.pending : []
    let reminders = date == today && local ? book.recordingReminders(at: expiryTime) : RecordingReminders()
    let scrollingHeader = typeSize.isAccessibilitySize || height == .compact
    let header = TimelineHeader(date: date, today: today, previous: previous, next: next,
                                devices: devices, filter: filter, selected: $selected,
                                selectedDevice: $selectedDevice, calendarOpen: $calendarOpen)
    VStack(spacing: 0) {
      if !scrollingHeader { header.paperEdge().zIndex(1) }
      DayTurn(date: date, reduced: reduceMotion) {
        ScrollViewReader { reader in
          ScrollView {
            if scrollingHeader { header }
            LazyVStack(alignment: .leading, spacing: 20) {
              if date == today {
                if phone.ready || phone.canStopRecording {
                  RecordingNotice(welcome: $welcome, hasHistory: !days.isEmpty)
                } else if openFailed {
                  Button(words("重新打开本机记录", "Retry opening records")) {
                    openFailed = false
                    Task { await phone.open() }
                  }.buttonStyle(PaperActionStyle())
                } else {
                  PaperLoading(words("正在打开本机记录…", "Opening records…"))
                }
                if !reminders.due.isEmpty { RecordingExpiryList(items: reminders.due, review: $review) }
                if let voice = phone.book.candidate { ConfirmVoice(voice: voice) }
              }
              if !gaps.isEmpty { RecordingGaps(gaps: gaps) }
              if hasPhone || phone.connection.canView {
                ComputerDaySection(date: date, send: phone.connection.viewerRequest(phone), localDevice: phone.connection.lastDevice,
                                   localRecordIDs: book.localRecordIDs, filter: filter, localTalks: visible,
                                   includeShared: phone.connection.canView, includeMessages: local && book.weChatDays.contains(date)) {
                  sharedDevices = $0
                }
              }
              if !pending.isEmpty {
                DisclosureGroup(isExpanded: $expanded) {
                  LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(pending) { talk in TalkLink(talk: talk) }
                  }
                } label: {
                  SwiftUI.Text(words("\(pending.count) 段录音未转写", "Untranscribed recordings (\(pending.count))"))
                    .font(Paper.body.monospacedDigit()).foregroundStyle(Paper.muted).frame(minHeight: 48)
                }
                .disclosureGroupStyle(PaperDisclosureStyle(itemCount: pending.count))
              }
              if visible.isEmpty && pending.isEmpty && gaps.isEmpty && phone.ready && !phone.book.weChatDays.contains(date) && !phone.book.computerDays.contains(date) {
                if date == today && days.isEmpty {
                  VStack(alignment: .leading, spacing: 0) {
                    if phone.connection.name == nil {
                      NavigationLink { ConnectionPage() } label: {
                        firstStep(words("连接电脑", "Connect a computer"), icon: "desktopcomputer")
                      }
                    }
                    NavigationLink { WeChatImportPage() } label: {
                      firstStep(words("导入微信记录", "Import from WeChat"), icon: "square.and.arrow.down")
                    }
                  }.buttonStyle(.plain).font(Paper.body).padding(.top, 8)
                } else if date != today || (!phone.canStopRecording && phone.status != .saving && phone.relay.offer == nil &&
                  phone.speechSetup != .preparing && phone.speechSetup != .waiting) {
                  SwiftUI.Text(words("这一天没有记录。", "No records for this day."))
                    .font(Paper.pageType(.body, size: 17)).foregroundStyle(Paper.muted)
                    .frame(maxWidth: .infinity).padding(.top, 60)
                }
              }
              if let previous {
                let earlier = Calendar.current.isDateInYesterday(previous)
                  ? words("接着看昨天", "Continue to yesterday")
                  : words("接着看 \(previous.calendarLabel)", "Continue to \(previous.calendarLabel)")
                Button(earlier) { selected = previous }
                  .font(Paper.body).frame(maxWidth: .infinity, minHeight: 48)
              }
            }
            .padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 28)
          }
          .environment(\.timelineReader, reader)
        }
      }
      .modifier(ComputerRefresh())
    }
    .background(Paper.canvas)
    .navigationTitle(words("时间线", "Timeline"))
    .toolbar(.hidden, for: .navigationBar)
    .onChange(of: phone.error, initial: true) {
      if !phone.ready && phone.error != nil { openFailed = true }
    }
    .onChange(of: phone.ready) {
      // Only a fresh, empty launch before the first microphone request. Clearing a
      // day, scrolling, or navigating back must not retrigger the welcome stroke.
      welcome = phone.ready && days.isEmpty && phone.connection.name == nil &&
        phone.status == .off && AVAudioApplication.shared.recordPermission == .undetermined
    }
    .onChange(of: date, initial: true) { oldDate, newDate in
      if oldDate != newDate { welcome = false }
      expanded = false
      selectedDevice = nil
      sharedDevices = []
      phone.connection.showingToday = newDate == today
    }
    .onChange(of: phone.connection.canView) { _, _ in selectedDevice = nil; sharedDevices = [] }
    .onDisappear { phone.connection.showingToday = false; welcome = false }
    .onAppear { phone.connection.showingToday = date == today }
    // Finish reading or listening even if the last warning disappears
    // when transcription completes or the user changes retention.
    .navigationDestination(item: $review) { item in
      if let id = item.conversation {
        ConversationPage(id: id, target: nil, query: "")
      } else {
        RetentionPage(days: phone.book.days)
      }
    }
    .task(id: [expiryTime, reminders.nextChange]) {
      guard let next = reminders.nextChange else { return }
      do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow))) }
      catch { return }
      expiryTime = Date()
    }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in refreshClock() }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in refreshClock() }
    .sheet(isPresented: $calendarOpen) {
      ScrollView {
        TimelineCalendar(selected: date, today: today, recorded: recorded) { day in
          selected = day == today ? nil : day
          calendarOpen = false
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { measured in
          if measured > 0 { calendarHeight = measured }
        }
      }
      .presentationDetents([.height(calendarHeight), .large])
      .presentationDragIndicator(.visible)
      .presentationBackground(Paper.canvas)
      .accessibilityAction(.escape) { calendarOpen = false }
    }
  }

  private func refreshClock() {
    expiryTime = Date()
    today = expiryTime.day
  }

  private func firstStep(_ label: String, icon: String) -> some View {
    HStack(spacing: 12) {
      Image(systemName: icon).dynamicTypeSize(...DynamicTypeSize.xLarge)
        .frame(width: 24).foregroundStyle(Paper.accent).accessibilityHidden(true)
      SwiftUI.Text(label).foregroundStyle(Paper.ink).frame(maxWidth: .infinity, alignment: .leading)
      Image(systemName: "chevron.right").font(.footnote).foregroundStyle(Paper.muted).accessibilityHidden(true)
    }.frame(minHeight: 48).contentShape(Rectangle())
  }

}

extension RecordingExpiry {
  private var deadlineLabel: String {
    let calendar = Calendar.autoupdatingCurrent
    if calendar.isDateInToday(deadline) { return words("今天 ", "today at ") + deadline.clock }
    if calendar.isDateInTomorrow(deadline) { return words("明天 ", "tomorrow at ") + deadline.clock }
    return deadline.calendarLabel(month: .abbreviated) + words(" ", " at ") + deadline.clock
  }

  var warning: String {
    words("未转写的原声最早\(deadlineLabel) 到期", "Untranscribed audio starts expiring \(deadlineLabel)")
  }

  var earliest: String {
    words("最早\(deadlineLabel) 到期", "Audio starts expiring \(deadlineLabel)")
  }
}

struct RecordingExpiryList: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let items: [RecordingExpiry]
  @Binding var review: RecordingExpiry?
  @State var expanded = false

  var body: some View {
    if let first = items.first {
      if items.count == 1 {
        link(first, single: true)
      } else {
        DisclosureGroup(isExpanded: $expanded) {
          LazyVStack(alignment: .leading, spacing: 14) {
            ForEach(items) { item in link(item, single: false) }
          }.padding(.top, 12)
        } label: {
          VStack(alignment: .leading, spacing: 4) {
            let count = items.count
            let heading = items.contains { $0.conversation == nil }
              ? words("有录音还没转写完", "Untranscribed recordings")
              : words("\(count) 场录音还没转写完", "\(count) recordings need transcription")
            SwiftUI.Text(heading).foregroundStyle(Paper.ink)
            if !expanded { SwiftUI.Text(first.earliest).foregroundStyle(Paper.warning) }
          }.font(Paper.body).fixedSize(horizontal: false, vertical: true)
        }.disclosureGroupStyle(PaperDisclosureStyle(itemCount: items.count))
      }
    }
  }

  private func link(_ item: RecordingExpiry, single: Bool) -> some View {
    let captured = item.captured.calendarLabel(month: .abbreviated) + " " + item.captured.clock
    let device = item.watch ? "Apple Watch" : "iPhone"
    return Button {
      review = item
    } label: {
      VStack(alignment: .leading, spacing: 3) {
        if single { SwiftUI.Text(item.warning).foregroundStyle(Paper.warning) }
        if item.conversation == nil {
          SwiftUI.Text(words("调整全部录音的保留期", "Change retention for all recordings"))
            .foregroundStyle(Paper.accent)
        } else {
          ViewThatFits(in: .horizontal) {
            if typeSize < .xxLarge {
              HStack(spacing: 8) { SwiftUI.Text(captured); SwiftUI.Text(device) }.fixedSize()
            }
            VStack(alignment: .leading, spacing: 2) { SwiftUI.Text(captured); SwiftUI.Text(device) }
          }.foregroundStyle(Paper.accent)
        }
        if !single { SwiftUI.Text(item.earliest).font(.footnote).foregroundStyle(Paper.warning) }
      }.font(Paper.body).multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
    }.buttonStyle(.plain)
  }
}

/// Keep the layout and its repeated controls as separate SwiftUI view types.
/// Building all of their nested generic metadata in Timeline.body overflows
/// the main thread stack on iOS 18 when measuring the narrow header.
struct TimelineHeader: View {
  @Environment(Phone.self) private var phone
  let date: Date
  let today: Date
  let previous: Date?
  let next: Date?
  let devices: Set<TimelineDevice>
  let filter: TimelineDevice?
  @Binding var selected: Date?
  @Binding var selectedDevice: TimelineDevice?
  @Binding var calendarOpen: Bool

  private var wantsNavigation: Bool {
    date != today || previous != nil || next != nil || phone.connection.canView
  }

  private var navigation: some View {
    TimelineDayControls(date: date, today: today, previous: previous, next: next,
                        devices: devices, selected: $selected, selectedDevice: $selectedDevice)
      .font(Paper.body)
  }

  private func inline(shortWeekday: Bool, compact: Bool = false) -> some View {
    HStack(alignment: .center, spacing: 0) {
      CalendarHeading(date: date, today: today, calendarOpen: $calendarOpen,
                      compact: compact, shortWeekday: shortWeekday).fixedSize()
      Spacer(minLength: compact ? 4 : 6)
      VStack(alignment: .trailing, spacing: 0) {
        tools
        if wantsNavigation { navigation }
      }.fixedSize()
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ViewThatFits(in: .horizontal) {
        inline(shortWeekday: false)
        // Keep the date and actions in place when only the weekday is long.
        inline(shortWeekday: true)
        inline(shortWeekday: true, compact: true)
        VStack(alignment: .leading, spacing: 0) {
          CalendarHeading(date: date, today: today, calendarOpen: $calendarOpen, compact: true)
          if wantsNavigation {
            ViewThatFits(in: .horizontal) {
              HStack(spacing: 0) { tools; Spacer(minLength: 2); navigation.fixedSize() }
              VStack(alignment: .trailing, spacing: 0) { tools; navigation }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
          } else {
            tools.frame(maxWidth: .infinity, alignment: .trailing)
          }
        }
      }
      if let filter {
        Button { selectedDevice = nil } label: {
          HStack(spacing: 8) {
            SwiftUI.Text(filter.label)
            Image(systemName: "xmark").font(.footnote)
          }.frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityHint(words("清除筛选", "Clear filter"))
      }
    }
    .foregroundStyle(Paper.ink)
    .padding(.leading, 20).padding(.trailing, 6).padding(.vertical, 2)
  }

  private var tools: some View {
    HStack(spacing: 0) {
      NavigationLink { AskRecordsPage() } label: { ActionIcon(name: "text.bubble", label: words("问一问", "Ask")) }
      NavigationLink { SearchPage() } label: { ActionIcon(name: "magnifyingglass", label: words("搜索", "Search")) }
      NavigationLink { SettingsPage() } label: { ActionIcon(name: "gearshape", label: words("设置", "Settings")) }
    }
  }

}

private struct CalendarHeading: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let date: Date
  let today: Date
  @Binding var calendarOpen: Bool
  var compact = false
  var shortWeekday = false

  private func weekday(_ format: Date.FormatStyle.Symbol.Weekday) -> String {
    let offset = date == today ? words("今天", "Today") : Calendar.current.isDateInYesterday(date) ? words("昨天", "Yesterday") : ""
    return [offset, date.formatted(.dateTime.weekday(format))].filter { !$0.isEmpty }.joined(separator: " · ")
  }

  private var heading: AttributedString {
    var text = AttributedString(date.calendarLabel(month: .abbreviated))
    for suffix in ["年", "月", "日"] {
      if let range = text.range(of: suffix) {
        text[range].font = (compact ? Font.subheadline : .title3).weight(.medium)
        text[range].kern = 1
      }
    }
    return text
  }

  var body: some View {
    Button { calendarOpen = true } label: {
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 5) {
          SwiftUI.Text(heading)
            .font(compact ? .title3.weight(.semibold) : .title.weight(.semibold))
            .monospacedDigit()
            .contentTransition(reduceMotion ? .identity : .numericText(value: date.timeIntervalSinceReferenceDate))
            .animation(reduceMotion ? nil : PaperMotion.quick, value: date)
          Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(Paper.muted)
        }
        SwiftUI.Text(weekday(shortWeekday ? .abbreviated : .wide)).font(.subheadline).foregroundStyle(Paper.muted)
      }
      .multilineTextAlignment(.leading)
      .frame(minHeight: 58, alignment: .leading).contentShape(Rectangle())
    }
    .accessibilityLabel(date.calendarLabel + ", " + weekday(.wide)).accessibilityAddTraits(.isHeader)
  }
}

private struct TimelineDayControls: View {
  @Environment(Phone.self) private var phone
  let date: Date
  let today: Date
  let previous: Date?
  let next: Date?
  let devices: Set<TimelineDevice>
  @Binding var selected: Date?
  @Binding var selectedDevice: TimelineDevice?

  var body: some View {
    let filters = filters(devices: devices)
    let dayNavigation = dayNavigation(previous: previous, next: next)
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 0) { filters; dayNavigation }.fixedSize()
      VStack(alignment: .trailing, spacing: 0) { filters; dayNavigation }
    }
  }

  private func filters(devices: Set<TimelineDevice>) -> some View {
    HStack(spacing: 0) {
      if devices.count > 1 {
        Menu {
          Button(words("全部设备", "All devices")) { selectedDevice = nil }
          ForEach(TimelineDevice.allCases.filter { devices.contains($0) }) { kind in
            Button(kind.label) { selectedDevice = kind }
          }
        } label: { ActionIcon(name: "desktopcomputer.and.macbook", label: words("按设备筛选", "Filter by device")) }
      }
      if phone.connection.canView {
        NavigationLink {
          ComputerWeekPage(date: date, send: phone.connection.viewerRequest(phone), localDevice: phone.connection.lastDevice)
        } label: { ActionIcon(name: "calendar", label: words("周回顾", "Weekly review")) }
      }
    }
  }

  private func dayNavigation(previous: Date?, next: Date?) -> some View {
    HStack(spacing: 0) {
      // The previous and next controls stay anchored at the trailing edge.
      if date != today {
        let todayLabel = SwiftUI.Text(words("今天", "Today"))
          .frame(minWidth: 48, minHeight: 48).padding(.horizontal, 4)
        Button { selected = nil } label: { todayLabel.contentShape(Rectangle()) }
      }
      if previous != nil || next != nil {
        Button { if let previous { selected = previous } } label: {
          ActionIcon(name: "chevron.left", label: words("前一天", "Previous day"))
        }.disabled(previous == nil).opacity(previous == nil ? 0.34 : 1)
        Button { if let next { selected = next == today ? nil : next } } label: {
          ActionIcon(name: "chevron.right", label: words("后一天", "Next day"))
        }.disabled(next == nil).opacity(next == nil ? 0.34 : 1)
      }
    }
  }
}

struct ConfirmVoice: View {
  @Environment(Phone.self) private var phone
  let voice: VoiceCandidate

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      SwiftUI.Text(words("这是你的声音吗？", "Is this your voice?")).font(.headline)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 12) { PlayButton(id: voice.id); responses }.fixedSize()
        VStack(alignment: .leading, spacing: 8) { PlayButton(id: voice.id); responses }
      }.buttonStyle(.borderless)
    }
    .onDisappear { if phone.selectedClip == voice.id { phone.stopPlayback() } }
  }

  @ViewBuilder private var responses: some View {
    Button(words("是我", "Yes")) { phone.confirm(voice, mine: true) }.buttonStyle(PaperActionStyle())
    Button(words("不是", "No")) { phone.confirm(voice, mine: false) }.buttonStyle(PaperActionStyle())
  }
}
