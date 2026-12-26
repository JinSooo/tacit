import SwiftUI

enum Paper {
  private static func tone(_ light: UInt32, _ dark: UInt32) -> Color {
    Color(uiColor: UIColor { style in
      let rgb = style.userInterfaceStyle == .dark ? dark : light
      return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                     blue: CGFloat(rgb & 255) / 255, alpha: 1)
    })
  }
  static let canvas = tone(0xfaf7f0, 0x1b1a19)
  static let raised = tone(0xfffefa, 0x252422)
  static let ink = tone(0x212629, 0xf0ece3)
  static let text = tone(0x3d4143, 0xd5d1c9)
  static let muted = tone(0x615f59, 0xb3aea5)
  static let accent = tone(0x415a68, 0xa4bac3)
  static let searchMark = tone(0xf1dfb1, 0x624d2d)
  static let playback = tone(0xe4eaeb, 0x303b40)
  static let warning = tone(0x9d2933, 0xfa918f)
  static let title = Font.system(.title2, design: .serif, weight: .semibold)
  static let quote = Font.system(.title3, design: .serif)
  static let body = Font.callout
}

private struct PaperFormStyle: FormStyle {
  func makeBody(configuration: Configuration) -> some View {
    Form {
      configuration.content.listRowBackground(Paper.raised)
    }
    .formStyle(.grouped)
  }
}

extension Date {
  var clock: String { formatted(date: .omitted, time: .shortened) }
  var day: Date { Calendar.current.startOfDay(for: self) }
  var calendarLabel: String {
    if Calendar.current.isDate(self, equalTo: Date(), toGranularity: .year) {
      return formatted(.dateTime.month(.wide).day())
    }
    return formatted(.dateTime.year().month(.wide).day())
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
    SwiftUI.Text(title).font(.headline).accessibilityAddTraits(.isHeader)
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
        heading.padding(.horizontal, 16)
      }
    }
    .foregroundStyle(Paper.ink)
    .padding(.horizontal, 4)
    .background(Paper.canvas)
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
  @State private var selected: Date?
  @State private var calendarOpen = false
  @State private var today = Date().day
  @State private var expiryTime = Date()
  @State private var expanded = false
  @State private var sharedDevices = Set<TimelineDevice>()
  @State private var selectedDevice: TimelineDevice?
  private var date: Date { selected ?? today }
  private var dates: [Date] { Set(phone.book.computerDays + phone.book.weChatDays + phone.book.talks.map(\.start.day) + phone.book.gaps.map(\.start.day)).sorted() }
  private var devices: Set<TimelineDevice> {
    guard phone.connection.canView else { return [] }
    var kinds = sharedDevices
    if phone.book.weChatDays.contains(date) || phone.book.talks.contains(where: { $0.start.day == date }) {
      kinds.insert(.phone)
    }
    return kinds
  }
  private var filter: TimelineDevice? {
    guard devices.count > 1, let selectedDevice, devices.contains(selectedDevice) else { return nil }
    return selectedDevice
  }
  private var previous: Date? { dates.last { $0 < date } }
  private var next: Date? { dates.first { $0 > date } }

  var body: some View {
    let local = filter == nil || filter == .phone
    let talks = local ? phone.book.talks.filter { $0.start.day == date } : []
    let gaps = local ? phone.book.gaps.filter { $0.start.day == date } : []
    let visible = talks.filter { !$0.transcript.isEmpty || $0.preview != nil }
    let pending = talks.filter { $0.transcript.isEmpty && $0.preview == nil }
    let expiry = date == today && local ? phone.book.recordingExpiry(at: expiryTime) : nil
    let due = expiry?.isDue(at: expiryTime) == true
    let scrollingHeader = typeSize.isAccessibilitySize || height == .compact
    VStack(spacing: 0) {
      if !scrollingHeader { header }
      ScrollView {
        if scrollingHeader { header }
        LazyVStack(alignment: .leading, spacing: 24) {
          if date == today {
            RecordingNotice()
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
              VStack(spacing: 16) {
                ForEach(pending) { talk in TalkLink(talk: talk) }
              }.padding(.top, 16)
            } label: {
              SwiftUI.Text(words("\(pending.count) 段录音未转写", "Untranscribed recordings (\(pending.count))"))
                .font(Paper.body).foregroundStyle(Paper.muted).frame(minHeight: 48)
            }
          }
          if talks.isEmpty && gaps.isEmpty && phone.ready && !phone.book.weChatDays.contains(date) && !phone.book.computerDays.contains(date) {
            if date == today && dates.isEmpty {
              VStack(alignment: .leading, spacing: 0) {
                if phone.connection.name == nil {
                  NavigationLink { ConnectionPage() } label: {
                    Label(words("连接电脑", "Connect a computer"), systemImage: "desktopcomputer")
                      .frame(minHeight: 48)
                  }
                }
                NavigationLink { WeChatImportPage() } label: {
                  Label(words("导入微信记录", "Import from WeChat"), systemImage: "square.and.arrow.down")
                    .frame(minHeight: 48)
                }
              }.font(Paper.body).padding(.top, 8)
            } else {
              SwiftUI.Text(words("这一天没有记录。", "No records for this day."))
                .font(.system(.body, design: .serif)).foregroundStyle(Paper.muted)
                .frame(maxWidth: .infinity).padding(.top, 60)
            }
          }
          if let previous {
            Button(words("接着看\(previous.calendarLabel)", "Continue to \(previous.calendarLabel)")) { selected = previous }
              .font(Paper.body).frame(maxWidth: .infinity, minHeight: 48)
          }
        }
        .padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 28)
      }
      .id(date)
      .refreshable { await phone.connection.sync(phone, retry: true) }
    }
    .background(Paper.canvas)
    .navigationTitle(words("时间线", "Timeline"))
    .toolbar(.hidden, for: .navigationBar)
    .onChange(of: date, initial: true) { _, newDate in
      expanded = false
      selectedDevice = nil
      sharedDevices = []
      phone.connection.showingToday = newDate == today
    }
    .onChange(of: phone.connection.canView) { _, _ in selectedDevice = nil; sharedDevices = [] }
    .onDisappear { phone.connection.showingToday = false }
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

  private var header: some View {
    VStack(alignment: .leading, spacing: 0) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 0) { dateButton.fixedSize(); Spacer(minLength: 8); tools }
        VStack(alignment: .leading, spacing: 0) { dateButton; tools.frame(maxWidth: .infinity, alignment: .trailing) }
      }.foregroundStyle(Paper.ink)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 0) { dayLabel.fixedSize(); Spacer(minLength: 8); navigation }
        VStack(alignment: .leading, spacing: 0) { dayLabel; navigation.frame(maxWidth: .infinity, alignment: .trailing) }
      }.font(Paper.body)
    }.padding(.leading, 20).padding(.trailing, 8).padding(.top, 12)
  }

  private var dateButton: some View {
    Button { calendarOpen = true } label: {
      HStack(spacing: 8) {
        SwiftUI.Text(date.calendarLabel).font(.system(.title, design: .serif, weight: .semibold)).tracking(0.4)
          .multilineTextAlignment(.leading)
        Image(systemName: "chevron.down").font(.caption).foregroundStyle(Paper.muted)
      }.frame(minHeight: 48)
    }.accessibilityAddTraits(.isHeader)
  }

  private var tools: some View {
    HStack(spacing: 0) {
      NavigationLink { AskRecordsPage() } label: { ActionIcon(name: "text.bubble", label: words("问一问", "Ask")) }
      NavigationLink { SearchPage() } label: { ActionIcon(name: "magnifyingglass", label: words("搜索", "Search")) }
      NavigationLink { SettingsPage() } label: { ActionIcon(name: "gearshape", label: words("设置", "Settings")) }
    }
  }

  @ViewBuilder
  private var dayLabel: some View {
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

  private var navigation: some View {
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
      if date != today { Button(words("今天", "Today")) { selected = nil }.frame(minWidth: 48, minHeight: 48).padding(.horizontal, 4) }
      if let previous {
        Button { selected = previous } label: { ActionIcon(name: "chevron.left", label: words("前一天", "Previous day")) }
      }
      if let next {
        Button { selected = next == today ? nil : next } label: { ActionIcon(name: "chevron.right", label: words("后一天", "Next day")) }
      }
    }
  }
}

struct RecordingNotice: View {
  @Environment(Phone.self) private var phone
  @Environment(\.openURL) private var openURL
  private var stopButton: some View {
    Button(words("停止录音", "Stop recording")) { phone.setRecording(false) }
      .frame(minHeight: 48)
  }

  var body: some View {
    if !phone.ready {
      Button(words("重新打开本机记录", "Retry opening records")) { Task { await phone.open() } }
    } else {
      switch phone.status {
      case .off:
        HStack(spacing: 12) {
          VStack(alignment: .leading, spacing: 6) {
            SwiftUI.Text(phone.restoringAudio ? words("正在恢复原声", "Restoring audio") : words("录音没有开启", "Recording is off"))
              .font(.headline).foregroundStyle(Paper.ink)
            SwiftUI.Text(words("开始录音前，请征得在场人员同意。", "Get everyone’s consent before recording.")).font(Paper.body).foregroundStyle(Paper.muted)
            if let notice = phone.downloadNotice {
              SwiftUI.Text(notice).font(.footnote).foregroundStyle(Paper.muted)
            }
          }
          Spacer()
          Button(words("开启", "Enable")) { phone.setRecording(true) }
            .disabled(phone.restoringAudio)
            .buttonStyle(.borderedProminent).buttonBorderShape(.roundedRectangle(radius: 8))
        }
      case .denied:
        Button(words("请在系统设置中允许使用麦克风", "Allow microphone access in Settings")) {
          if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
        }.foregroundStyle(Paper.warning)
      case .starting: SwiftUI.Text(words("正在开启录音…", "Starting recording…")).foregroundStyle(Paper.muted)
      case .interrupted, .silent, .storage, .failed:
        Button { phone.resume() } label: {
          HStack {
            SwiftUI.Text(phone.status.message).foregroundStyle(Paper.warning)
            Spacer()
            SwiftUI.Text(words("重试", "Retry"))
          }.frame(minHeight: 48)
        }.font(Paper.body)
      case .speaker, .listening: SwiftUI.Text(phone.status.message).font(Paper.body).foregroundStyle(Paper.muted)
      case .recording:
        HStack {
          Label(phone.status.message, systemImage: "waveform")
            .foregroundStyle(Paper.accent)
          Spacer()
          stopButton
        }.font(Paper.body)
      }
      if phone.status != .recording && phone.canStopRecording {
        stopButton
      }
      if phone.speechSetup == .preparing {
        ProgressView(words("正在准备语音模型，完成后会自动处理录音。", "Preparing speech models. Saved audio will be processed automatically."))
          .font(.footnote).foregroundStyle(Paper.muted)
      } else if phone.speechSetup == .waiting {
        Button(words("语音模型下载未完成，重试", "Speech model download incomplete. Retry")) { phone.retrySpeechSetup() }
          .foregroundStyle(Paper.warning)
      }
      if phone.processingError {
        Button(words("录音处理失败，重新处理", "Processing failed. Retry")) { phone.schedule() }
          .foregroundStyle(Paper.warning)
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
      HStack(spacing: 20) {
        PlayButton(id: voice.id)
        Button(words("是我", "Yes")) { phone.confirm(voice, mine: true) }.frame(minHeight: 48)
        Button(words("不是", "No")) { phone.confirm(voice, mine: false) }.frame(minHeight: 48)
      }.buttonStyle(.borderless)
    }
  }
}
