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
  func calendarLabel(month: Date.FormatStyle.Symbol.Month) -> String {
    if Calendar.current.isDate(self, equalTo: Date(), toGranularity: .year) {
      return formatted(.dateTime.month(month).day())
    }
    return formatted(.dateTime.year().month(month).day())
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

private struct PageHeader<Actions: View>: View {
  let title: String
  @ViewBuilder var actions: () -> Actions
  @Environment(\.dismiss) private var dismiss
  private var back: some View {
    Button { dismiss() } label: { ActionIcon(name: "chevron.left", label: words("返回", "Back")) }
  }
  private var heading: some View {
    SwiftUI.Text(title).font(.headline).lineLimit(2).accessibilityAddTraits(.isHeader)
  }
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 0) {
        back
        heading.fixedSize()
        Spacer(minLength: 4)
        actions().foregroundStyle(Paper.accent)
      }
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 0) { back; Spacer(); actions().foregroundStyle(Paper.accent) }
        heading.padding(.horizontal, 16).padding(.bottom, 8)
      }
    }
    .foregroundStyle(Paper.ink)
    .padding(.horizontal, 4)
    .background(Paper.canvas)
    .paperEdge()
  }
}

extension View {
  func page(_ title: String) -> some View {
    page(title) { EmptyView() }
  }

  func page(_ title: String, @ViewBuilder actions: @escaping () -> some View) -> some View {
    frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .formStyle(PaperFormStyle())
      .safeAreaInset(edge: .top, spacing: 0) { PageHeader(title: title, actions: actions) }
      .background(Paper.canvas)
      .navigationTitle(title)
      .toolbar(.hidden, for: .navigationBar)
  }
}

struct Timeline: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.verticalSizeClass) private var height
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var selected: Date?
  @State private var calendarOpen = false
  @State private var today = Date().day
  @State private var expiryTime = Date()
  @State private var expanded = false
  @State private var welcome = false
  @State private var openFailed = false
  @State private var sharedDevices = Set<TimelineDevice>()
  @State private var selectedDevice: TimelineDevice?
  private var date: Date { selected ?? today }

  var body: some View {
    // Measure both header layouts against one snapshot. No sorting or rescanning
    // the library inside the narrow layout's nested ViewThatFits candidates.
    let book = phone.book
    let talkDays = book.talks.map(\.start.day)
    let days = Set(book.computerDays + book.weChatDays + talkDays + book.gaps.map(\.start.day))
    let previous = days.lazy.filter { $0 < date }.max()
    let next = days.lazy.filter { $0 > date }.min()
    let hasPhone = talkDays.contains(date) || book.weChatDays.contains(date)
    let devices = phone.connection.canView ? sharedDevices.union(hasPhone ? [.phone] : []) : []
    let filter = selectedDevice.flatMap { devices.count > 1 && devices.contains($0) ? $0 : nil }
    let local = filter == nil || filter == .phone
    let talks = local ? book.talks.filter { $0.start.day == date } : []
    let gaps = local ? book.gaps.filter { $0.start.day == date } : []
    let visible = talks.filter { !$0.transcript.isEmpty || $0.preview != nil }
    let pending = talks.filter { $0.transcript.isEmpty && $0.preview == nil }
    let expiry = date == today && local ? phone.book.recordingExpiry(at: expiryTime) : nil
    let due = expiry?.isDue(at: expiryTime) == true
    let scrollingHeader = typeSize.isAccessibilitySize || height == .compact
    let header = header(devices: devices, filter: filter, previous: previous, next: next)
    VStack(spacing: 0) {
      if !scrollingHeader { header.paperEdge().zIndex(1) }
      ScrollView {
        if scrollingHeader { header }
        LazyVStack(alignment: .leading, spacing: 24) {
          if date == today {
            if phone.ready {
              RecordingNotice(welcome: $welcome, hasHistory: !days.isEmpty)
            } else if openFailed {
              Button(words("重新打开本机记录", "Retry opening records")) {
                openFailed = false
                Task { await phone.open() }
              }.buttonStyle(PaperActionStyle())
            } else {
              PaperLoading(words("正在打开本机记录…", "Opening records…"))
            }
            if let expiry, due { expiryLink(expiry) }
            if let voice = phone.book.candidate { ConfirmVoice(voice: voice) }
          }
          if phone.connection.canView {
            ComputerDaySection(date: date, send: phone.connection.viewerRequest(phone), localDevice: phone.connection.lastDevice,
                               localRecordIDs: phone.book.localRecordIDs, filter: filter, localTalks: visible) { sharedDevices = $0 }
          } else {
            TimelineImprint(date: date, talks: visible)
          }
          ForEach(gaps) { gap in
            let end = gap.end.map { " – " + $0.clock } ?? ""
            Label(gap.start.clock + end + "  " + words("这段时间没有录音", "Recording gap"),
                  systemImage: "exclamationmark.circle")
              .font(.footnote).foregroundStyle(Paper.warning)
          }
          ForEach(visible) { talk in
            TalkLink(talk: talk)
          }
          if local && phone.book.weChatDays.contains(date) { WeChatDaySection(date: date) }
          if !pending.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
              LazyVStack(alignment: .leading, spacing: 20) {
                ForEach(pending) { talk in TalkLink(talk: talk) }
              }.padding(.top, 16)
            } label: {
              SwiftUI.Text(words("\(pending.count) 段录音未转写", "Untranscribed recordings (\(pending.count))"))
                .font(Paper.body.monospacedDigit()).foregroundStyle(Paper.muted).frame(minHeight: 48)
            }
            .disclosureGroupStyle(PaperDisclosureStyle(itemCount: pending.count))
          }
          if talks.isEmpty && gaps.isEmpty && phone.ready && !phone.book.weChatDays.contains(date) && !phone.book.computerDays.contains(date) {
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
              if phone.status == .off && phone.connection.name == nil {
                VStack(spacing: 6) {
                  if !scrollingHeader {
                    Image(decorative: "FirstDay").resizable().aspectRatio(3, contentMode: .fit).frame(maxWidth: 324)
                  }
                  SwiftUI.Text(words("记得一句话，就能搜回那段录音。", "Find a recording by a phrase you remember."))
                    .font(.body).foregroundStyle(Paper.muted)
                    .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, scrollingHeader ? 0 : 32)
              }
            } else {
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
      .id(date)
      .transition(.opacity)
      .animation(reduceMotion ? nil : PaperMotion.turn, value: date)
      .refreshable { await phone.connection.sync(phone, retry: true) }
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
    .task(id: [expiryTime, due ? expiry?.deadline : expiry?.warnAt]) {
      guard let expiry else { return }
      let next = due ? expiry.deadline : expiry.warnAt
      do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow))) }
      catch { return }
      expiryTime = Date()
    }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in refreshClock() }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in refreshClock() }
    .sheet(isPresented: $calendarOpen) {
      DatePicker(words("日期", "Date"), selection: Binding(get: { date }, set: {
        selected = $0.day == today ? nil : $0.day
        calendarOpen = false
      }), in: ...Date(), displayedComponents: .date)
      .datePickerStyle(.graphical).padding().presentationDetents([.medium, .large])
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

  private func expiryLink(_ item: RecordingExpiry) -> some View {
    let captured = item.captured.formatted(date: .abbreviated, time: .shortened)
    let deadline = item.deadline.formatted(date: .abbreviated, time: .shortened)
    return NavigationLink {
      if let id = item.conversation {
        ConversationPage(id: id, target: nil, query: "")
      } else {
        RetentionPage(days: phone.book.days)
      }
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        SwiftUI.Text(words("\(captured) 的录音还没转写完，原声将于 \(deadline) 开始到期。",
                           "Audio from \(captured) is still awaiting transcription. It starts expiring on \(deadline)."))
          .foregroundStyle(Paper.warning)
        SwiftUI.Text(item.conversation == nil ? words("调整原声保留期", "Change audio retention")
                                              : words("查看这场对话", "Review conversation"))
          .foregroundStyle(Paper.accent)
      }.font(Paper.body).frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    }.buttonStyle(.plain)
  }

  private func header(devices: Set<TimelineDevice>, filter: TimelineDevice?, previous: Date?, next: Date?) -> some View {
    let dayLabel = dayLabel(filter: filter).font(Paper.body)
    let navigation = navigation(devices: devices, previous: previous, next: next)
      .font(Paper.body)
    return ViewThatFits(in: .horizontal) {
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 0) { dateButton.fixedSize(); Spacer(minLength: 8); tools }
        HStack(spacing: 0) { dayLabel.fixedSize(); Spacer(minLength: 8); navigation }
      }
      VStack(alignment: .leading, spacing: 0) {
        dateButton
        ViewThatFits(in: .horizontal) {
          VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) { dayLabel.fixedSize(); Spacer(minLength: 8); tools }
            navigation.frame(maxWidth: .infinity, alignment: .trailing)
          }
          // At larger reading sizes the weekday gets its own line. Keep the
          // controls together whenever their full touch targets still fit.
          VStack(alignment: .leading, spacing: 4) {
            dayLabel
            HStack(spacing: 0) { tools; Spacer(minLength: 8); navigation.fixedSize() }
          }
          VStack(alignment: .leading, spacing: 4) {
            dayLabel
            tools
            navigation.frame(maxWidth: .infinity, alignment: .trailing)
          }
        }
      }
    }
    .foregroundStyle(Paper.ink)
    .padding(.leading, 20).padding(.trailing, 8).padding(.top, 12)
  }

  private var dateButton: some View {
    Button { calendarOpen = true } label: {
      HStack(spacing: 8) {
        ViewThatFits(in: .horizontal) {
          SwiftUI.Text(date.calendarLabel).fixedSize()
          SwiftUI.Text(date.calendarLabel(month: .abbreviated))
        }
        .font(.title.weight(.semibold)).monospacedDigit()
        .contentTransition(reduceMotion ? .identity : .numericText(value: date.timeIntervalSinceReferenceDate))
        .animation(reduceMotion ? nil : PaperMotion.quick, value: date)
        .multilineTextAlignment(.leading)
        .accessibilityHidden(true)
        Image(systemName: "chevron.down").font(.caption).foregroundStyle(Paper.muted)
      }.frame(minHeight: 48)
    }.accessibilityLabel(date.calendarLabel).accessibilityAddTraits(.isHeader)
  }

  private var tools: some View {
    HStack(spacing: 0) {
      NavigationLink { AskRecordsPage() } label: { ActionIcon(name: "text.bubble", label: words("问一问", "Ask")) }
      NavigationLink { SearchPage() } label: { ActionIcon(name: "magnifyingglass", label: words("搜索", "Search")) }
      NavigationLink { SettingsPage() } label: { ActionIcon(name: "gearshape", label: words("设置", "Settings")) }
    }
  }

  @ViewBuilder
  private func dayLabel(filter: TimelineDevice?) -> some View {
    if let filter {
      Button { selectedDevice = nil } label: {
        HStack { SwiftUI.Text(filter.label); Image(systemName: "xmark").font(.footnote) }.frame(minHeight: 48)
      }
      .accessibilityHint(words("清除筛选", "Clear filter"))
    } else {
      let prefix = date == today ? words("今天，", "Today, ") : Calendar.current.isDateInYesterday(date) ? words("昨天，", "Yesterday, ") : ""
      SwiftUI.Text(prefix + date.formatted(.dateTime.weekday(.wide))).foregroundStyle(Paper.muted)
    }
  }

  private func navigation(devices: Set<TimelineDevice>, previous: Date?, next: Date?) -> some View {
    let filters = filters(devices: devices)
    let dayNavigation = dayNavigation(previous: previous, next: next)
    return ViewThatFits(in: .horizontal) {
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
      // Keep repeated taps on the same side of the day. The header measures
      // the same controls on the last day even when “Today” isn't visible.
      if date != today || previous != nil || next != nil {
        let todayLabel = SwiftUI.Text(words("今天", "Today"))
          .frame(minWidth: 48, minHeight: 48).padding(.horizontal, 4)
        if date == today {
          todayLabel.hidden()
        } else {
          Button { selected = nil } label: { todayLabel.contentShape(Rectangle()) }
        }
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

extension MicrophoneStatus {
  var message: String {
    switch self {
    case .off: return words("未开启", "Off")
    case .starting: return words("正在开启", "Starting")
    case .recording: return words("正在录音", "Recording")
    case .denied: return words("麦克风未授权", "Microphone permission required")
    case .speaker: return words("手机正在外放声音，暂不录音。", "Paused while the phone speaker is playing.")
    case .listening: return words("正在回听，暂停录音。", "Recording paused for playback.")
    case .interrupted: return words("麦克风被占用，录音已暂停。", "Microphone busy. Recording paused.")
    case .failed: return words("录音中断了。", "Recording interrupted.")
    case .storage: return words("无法保存录音，请检查剩余空间。", "Can’t save audio. Check free space.")
    case .silent: return words("未收到有效声音。", "No audio input detected.")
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
  }

  @ViewBuilder private var responses: some View {
    Button(words("是我", "Yes")) { phone.confirm(voice, mine: true) }.buttonStyle(PaperActionStyle())
    Button(words("不是", "No")) { phone.confirm(voice, mine: false) }.buttonStyle(PaperActionStyle())
  }
}
