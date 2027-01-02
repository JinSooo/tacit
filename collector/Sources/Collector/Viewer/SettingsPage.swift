import AppKit
import SwiftUI
import CollectorCore

/// Settings categories are selected in the main window sidebar.
/// 保留原来的分组标识，让已经保存的侧栏选择在改名后仍然有效。
enum SettingsGroup: String, CaseIterable, Identifiable {
  case general, sources, ai, devices, privacy, advanced
  static let preferenceKey = "settings.group"
  var id: String { rawValue }

  /// 旧版存的分组名映射到新的 6 页。
  init(preference: String?) {
    switch preference {
    case "models", "agents": self = .ai
    case "hub": self = .devices
    case "maintenance": self = .advanced
    default: self = preference.flatMap(SettingsGroup.init(rawValue:)) ?? .general
    }
  }

  var title: String {
    switch self {
    case .general: return L10n.Settings.general
    case .sources: return L10n.Settings.sourcesGroup
    case .ai: return L10n.Settings.ai
    case .devices: return L10n.Settings.devices
    case .privacy: return L10n.Settings.privacy
    case .advanced: return L10n.Settings.dataAndMaintenance
    }
  }
  var icon: String {
    switch self {
    case .general: return "sliders-horizontal"
    case .sources: return "database"
    case .ai: return "sparkle"
    case .devices: return "globe"
    case .privacy: return "shield-check"
    case .advanced: return "wrench"
    }
  }
}

/// 设置里点进去的下一级页面。
enum SettingsSubpage: Hashable {
  case models, screenSources, backup, privacyRules, audioRetention, transcription, savedVoices, catchUp, spaceCleanup, fullBackup, backend, audit
  case changeModel, modelTask(String), schedule

  var title: String {
    switch self {
    case .models, .changeModel, .modelTask: return L10n.Settings.summaryModelRow
    case .schedule: return L10n.Settings.scheduleAndUsage
    case .screenSources: return L10n.Settings.screenAndWeb
    case .backup: return L10n.Settings.automaticBackup
    case .privacyRules: return L10n.Settings.passwordsAndPrivateContent
    case .audioRetention: return L10n.Settings.keepOriginalAudio
    case .transcription: return TranscriptionSettingsView.title
    case .savedVoices: return VoiceDirectory.title
    case .catchUp: return L10n.Settings.catchUp
    case .spaceCleanup: return L10n.Settings.spaceCleanup
    case .fullBackup: return L10n.Settings.fullBackupAndVerification
    case .backend: return L10n.Settings.backgroundService
    case .audit: return L10n.Settings.whatAIHasRead
    }
  }
}

struct SettingsPage: View {
  @Environment(ViewerStore.self) private var store
  var body: some View {
    Group {
      switch store.settingsGroup {
      case .general: GeneralSettingsView()
      case .sources: SourcesSettingsView()
      case .ai: AgentSettingsView().id(store.remoteBackend?.context.binding.route)
      case .devices: DevicesSettingsView()
      case .privacy: PrivacySettingsView()
      case .advanced: AdvancedSettingsView()
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Palette.paper)
    .navigationTitle(store.settingsGroup.title)
    .environment(\.readingScale, 1)
    .task(id: store.remoteBackend?.context.binding.route) {
      guard let model = store.remoteBackend, model.isRemote else { return }
      while !Task.isCancelled {
        await model.refreshStatus()
        await WindowVisibility.pause(.seconds(15))
      }
    }
  }
}

struct SettingsSubpageView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  let page: SettingsSubpage

  var body: some View {
    content
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(Palette.paper)
      .navigationTitle(page.title)
      .environment(\.readingScale, 1)
  }

  @ViewBuilder private var content: some View {
    switch page {
    case .models, .changeModel, .modelTask:
      if store.canManageBackend {
        ModelSettingsView(page: page).id(store.remoteBackend?.context.binding.route)
      } else {
        DirectConnectionNotice(message: RemoteBackendSettingsModel.modelsNotice)
      }
    case .schedule:
      if store.canManageBackend {
        SettingsForm { SummaryScheduleSection() }
          .id(store.remoteBackend?.context.binding.route)
          .tint(accent)
      } else {
        DirectConnectionNotice(message: RemoteBackendSettingsModel.modelsNotice)
      }
    case .screenSources: ScreenSourcesSettingsView()
    case .backup: BackupSettingsView()
    case .privacyRules: PrivacyRulesView()
    case .savedVoices: VoiceDirectory(store: store)
    case .audioRetention: SettingsForm { AudioRetentionSettings() }.tint(accent)
    case .transcription:
      if let app = store.controls as? AppDelegate {
        TranscriptionSettingsView(config: app.config)
      }
    case .catchUp: CatchUpSettingsView()
    case .spaceCleanup:
      SettingsForm {
        if let delegate = store.controls as? AppDelegate {
          SpaceCleanupSettings(delegate: delegate, route: store.remoteBackend?.context.binding.route)
        }
      }.tint(accent)
    case .fullBackup: FullBackupSettingsView()
    case .backend: BackendSettingsView()
    case .audit: AuditPage()
    }
  }
}

/// 远端后台只走信箱或没核对上时，模型和 AI 工具改不了。
struct DirectConnectionNotice: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  let message: String
  var body: some View {
    SettingsForm {
      Section {
        SettingsMessage(text: message, warning: false)
        Button(L10n.Settings.openBackendSettings) { store.openBackendSettings() }
      }
    }
    .tint(accent)
  }
}

/// 设置里点进下一级的一行：左边名字，右边当前值和箭头；要处理的问题写在名字下面。
struct SettingsGlyph: View {
  let name: String
  var body: some View {
    PhIcon(name, size: 19).foregroundStyle(Palette.readingBody)
      .frame(width: 24, height: 24).accessibilityHidden(true)
  }
}

struct SettingsExplanation: View {
  let title: String
  let text: String
  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).fontWeight(.medium).foregroundStyle(Palette.ink)
      Text(text).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).lineSpacing(2)
    }
    .fixedSize(horizontal: false, vertical: true)
    .accessibilityElement(children: .combine)
  }
}

struct SettingsLinkRow: View {
  let title: String
  var icon: String? = nil
  var value: String? = nil
  var warning = false
  var message: String? = nil
  var subtitle: String? = nil
  var chevron = true
  let action: () -> Void

  private func valueLabel(_ value: String) -> some View {
    Text(value).foregroundStyle(warning ? Palette.attention : Palette.muted)
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        if let icon { SettingsGlyph(name: icon) }
        VStack(alignment: .leading, spacing: 4) {
          if let value, !value.isEmpty {
            ViewThatFits(in: .horizontal) {
              HStack(spacing: 16) {
                Text(title).fixedSize()
                Spacer(minLength: 0)
                valueLabel(value).fixedSize()
              }
              VStack(alignment: .leading, spacing: 4) {
                Text(title)
                valueLabel(value).font(.system(size: TextSize.caption))
              }
            }
          } else {
            Text(title)
          }
          if let explanation = message ?? subtitle {
            Text(explanation).font(.system(size: TextSize.caption)).lineSpacing(2)
              .foregroundStyle(message == nil ? Palette.muted : Palette.attention)
          }
        }
        .foregroundStyle(Palette.ink)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        if chevron { PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted) }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(SettingsRowButtonStyle())
    .padding(-SettingsRowHighlight.formInset)
    .accessibilityLabel([title, value, message ?? subtitle].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: L10n.Settings.listSeparator))
  }
}

struct SettingsDisclosureStyle: DisclosureGroupStyle {
  func makeBody(configuration: Configuration) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Button {
        Motion.animate { configuration.isExpanded.toggle() }
      } label: {
        HStack(spacing: 8) {
          DisclosureChevron(expanded: configuration.isExpanded, sideways: true)
            .foregroundStyle(Palette.muted)
          configuration.label
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityValue(configuration.isExpanded ? L10n.Settings.expanded : L10n.Settings.collapsed)
      if configuration.isExpanded { configuration.content.transition(.unfold) }
    }
  }
}

/// 设置页里统一的表单外观。
struct SettingsForm<Content: View>: View {
  @ViewBuilder var content: Content
  var body: some View {
    // 滚动区域占满整栏、内容居中限宽：只限制 Form 自身宽度时，标题栏下的滚动边缘效果只盖住中间一段。
    GeometryReader { geo in
      Form { content.listRowBackground(Palette.fill) }
        .formStyle(.grouped)
        // 计数、天数、用量、时刻都用等宽数字，刷新时不抖宽度。阅读页的时刻列各自设了，
        // 不在整个窗口统一加：宋体大日期的“11”换成等宽数字会被撑开。
        .monospacedDigit()
        .scrollContentBackground(.hidden)
        .contentMargins(.horizontal, max(0, (geo.size.width - 760) / 2), for: .scrollContent)
    }
  }
}

/// macOS Form 会把 LabeledContent 的交互内容合并进静态 AX 文本；显式保留子控件。
struct SettingsRow<Label: View, Content: View>: View {
  let label: Label
  let content: Content
  var icon: String? = nil
  var alignment: VerticalAlignment = .center
  /// 右侧内容带一行小字说明时用 .firstTextBaseline，让标签对齐输入框而不是整块的中线。
  init(_ title: String, icon: String? = nil, alignment: VerticalAlignment = .center, @ViewBuilder content: () -> Content) where Label == SwiftUI.Text {
    label = Text(title); self.content = content(); self.alignment = alignment; self.icon = icon
  }
  init(icon: String? = nil, @ViewBuilder content: () -> Content, @ViewBuilder label: () -> Label) {
    self.label = label(); self.content = content(); self.icon = icon
  }
  init(_ title: String, value: String) where Label == SwiftUI.Text, Content == SwiftUI.Text {
    label = Text(title); content = Text(value).foregroundColor(Palette.muted)
  }
  var body: some View {
    HStack(alignment: alignment, spacing: 12) {
      if let icon { SettingsGlyph(name: icon) }
      VStack(alignment: .leading, spacing: 4) { label }.foregroundStyle(Palette.ink)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      // 行尾的按钮都是普通操作：墨色字、浅灰底，不染强调色（docs/ui.md 第 2 节）。
      content.buttonStyle(.neutral)
    }.accessibilityElement(children: .contain)
  }
}

/// 分组下方的说明。macOS 的分组表单默认把它靠右放，这里统一靠左。
struct Note: View {
  let text: String
  init(_ text: String) { self.text = text }
  var body: some View {
    Text(text).foregroundStyle(Palette.muted).multilineTextAlignment(.leading)
      .lineSpacing(2).fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// 加载失败、保存失败时的一行提示。
struct SettingsMessage: View {
  let text: String
  var warning = true
  var body: some View {
    // 错误原文可能较长（例如 key 的格式要求），要能换行显示全，不能截成"…"。
    Text(text).foregroundStyle(warning ? Palette.attention : Palette.muted)
      .fixedSize(horizontal: false, vertical: true)
  }
}

// MARK: 通用

struct GeneralSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @EnvironmentObject private var language: LanguageStore
  @Environment(ViewerStore.self) private var store

  var body: some View {
    SettingsForm {
      if let app = store.controls as? AppDelegate {
        Section {
          if !store.isRemoteBackend { AutoBackupSummaryRow(config: app.config) }
          SettingsLinkRow(title: L10n.Settings.spaceCleanup, icon: "tray") { store.path.append(.settings(.spaceCleanup)) }
        }
      }
      Section {
        LoginStartupRows()
        SettingsRow(icon: "globe") {
          Picker(L10n.Settings.displayLanguage, selection: $language.preference) {
            ForEach(LanguagePreference.allCases, id: \.self) { preference in
              Text(L10n.Settings.languageOption(preference)).tag(preference)
            }
          }
          .pickerStyle(.menu)
          .labelsHidden()
          .fixedSize()
          .valueMenuTint()
        } label: {
          HStack(spacing: 4) {
            Text(L10n.Settings.language)
            SettingsHelp(topic: L10n.Settings.language, text: L10n.Settings.languageNote)
          }
        }
        AppearanceSettingsRow()
      }
      Section {
        SettingsVersionRow(notice: store.update)
      }
    }
    .tint(accent)
  }
}

private struct LoginStartupRows: View {
  @Environment(ViewerStore.self) private var store
  @State private var enabled = false
  @State private var installed = false
  @State private var mixed = false
  @State private var busy = false
  @State private var error: String?
  private var startup: LoginStartup? { store.loginStartup }
  var body: some View {
    Group {
      SettingsRow(icon: "app-window") {
        Toggle(L10n.Settings.startAtLogin, isOn: Binding(get: { enabled }, set: { value in
          busy = true; error = nil
          Task {
            do { try startup?.setEnabled(value) } catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
            refresh(); busy = false
          }
        }))
        .labelsHidden().toggleStyle(.switch).disabled(!installed || busy)
      } label: {
        HStack(spacing: 4) {
          Text(L10n.Settings.startAtLogin)
          SettingsHelp(topic: L10n.Settings.startAtLogin, text: L10n.Settings.startupNote)
        }
      }
      if mixed { SettingsMessage(text: L10n.Settings.mixedStartup) }
      if !installed { SettingsMessage(text: L10n.Settings.startupIncomplete) }
      if let error { SettingsMessage(text: error) }
    }
    .task {
      while !Task.isCancelled { refresh(); await WindowVisibility.pause(.seconds(5)) }
    }
  }
  func refresh() { enabled = startup?.enabled == true; installed = startup?.installed == true; mixed = startup?.mixed == true }
}

// MARK: 后台服务

/// 数据与维护 › 后台服务。设备页接收邀请时也用这里的连接向导。
struct BackendSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @Environment(\.openURL) private var openURL
  @State private var info: HubPortSettings?
  @State private var offline = false
  @State private var baselinePort = ""
  @State private var port = ""
  @State private var busy = false
  @State private var message: String?
  @State private var error: String?

  var body: some View {
    let c = store.capture
    let model = store.remoteBackend
    SettingsForm {
      if let model {
        RemoteBackendSettingsSection(model: model, queue: c.queue, sent: c.sent, openModels: store.openModelSettings) {
          localRows(c)
        }
      } else if !store.isRemoteBackend {
        Section { localRows(c) }
      }
    }
    .tint(accent)
    .task {
      while !Task.isCancelled {
        model?.refreshContext()
        await model?.restoreReplacement()
        if !store.isRemoteBackend, !busy { await load() }
        await WindowVisibility.pause(.seconds(5))
      }
    }
    .sheet(isPresented: Binding(get: { model?.showDetails == true }, set: { model?.showDetails = $0 })) {
      if let model { RemoteBackendDetails(model: model) { model.showDetails = false } }
    }
    .sheet(isPresented: Binding(get: { model?.returnPreview != nil }, set: { if !$0 { model?.returnPreview = nil } })) {
      if let model, let preview = model.returnPreview {
        RemoteBackendConfirmation(action: .switchBack(preview), cancel: { model.returnPreview = nil },
                                  confirm: {
                                    store.noteDiagnosticButton(.disconnect)
                                    Task { await model.switchBack() }
                                  }, busy: model.switchingBack)
      }
    }
    .sheet(isPresented: Binding(get: { model?.confirmDelete == true }, set: { model?.confirmDelete = $0 })) {
      if let model {
        RemoteBackendConfirmation(action: .deleteBackup, cancel: { model.confirmDelete = false },
                                  confirm: { Task { await model.deleteBackup() } }, busy: model.busy)
      }
    }
  }

  @ViewBuilder private func localRows(_ c: CaptureSnapshot) -> some View {
    let config = (store.controls as? AppDelegate)?.config
    let localEditable = config?.allowsLocalHub == true && config?.fixedPort == nil && ProcessInfo.processInfo.environment["RA_PORT"] == nil
    let editable = !store.isRemoteBackend && (info?.locked == false || (offline && localEditable && AppSetup.activity != .running))
    let edited = editable && port != baselinePort
    let validPort = Int(port).flatMap { (1024...65535).contains($0) ? $0 : nil }
    SettingsRow {
      HStack(spacing: 8) {
        TextField(L10n.Settings.port, text: $port).labelsHidden().textFieldStyle(.roundedBorder).frame(width: 90)
          .font(.mono(TextSize.body)).multilineTextAlignment(.trailing).disabled(!editable || busy)
        if edited {
          Button(L10n.Settings.revertChanges) {
            port = baselinePort
            message = nil
            error = nil
          }
          .disabled(busy)
          Button(busy ? L10n.Settings.restarting : offline ? L10n.Settings.prepareAgain : L10n.Settings.saveAndRestart) {
            if let validPort { Task { await apply(validPort) } }
          }
          .disabled(busy || validPort == nil)
        }
      }
    } label: {
      HStack(spacing: 4) {
        Text(L10n.Settings.backendPort)
        SettingsHelp(topic: L10n.Settings.backendPort, text: L10n.Settings.localPortNote)
      }
    }
    if edited && validPort == nil {
      SettingsMessage(text: L10n.Settings.invalidPort)
    }
    SettingsRow(L10n.Settings.webView) {
      Button(L10n.Settings.openInBrowser) {
        if let url = store.api.statusPageURL() { openURL(url) } else { error = L10n.Settings.backendNotReady }
      }
    }
    if c.queue > 0 { SettingsRow(L10n.Settings.waitingToSave, value: L10n.Settings.recordCount(c.queue)) }
    // 连得上就不占一行，只有检查中或出问题时才说。
    if !offline, let problem = store.sharedError ?? c.hubError {
      SettingsRow(L10n.Settings.status) { Text(L10n.Settings.backgroundIssue(problem)).foregroundStyle(Palette.attention) }
    } else if offline, let config {
      switch AppSetup.checklistStep(in: config.dataDir, reachable: false) {
      case .preparing: SettingsRow(L10n.Settings.status, value: L10n.Settings.preparingBackend)
      case .failed(let status): SettingsRow(L10n.Settings.status, value: status)
      case nil: EmptyView()
      }
    } else if info == nil {
      SettingsRow(L10n.Settings.status, value: L10n.Settings.checking)
    }
    if info?.locked == true || (offline && !localEditable) { SettingsMessage(text: L10n.Settings.portLocked, warning: false) }
    if let message { SettingsMessage(text: message, warning: false) }
    if let error { SettingsMessage(text: error) }
  }

  func load() async {
    if !store.isRemoteBackend, let delegate = store.controls as? AppDelegate, delegate.config.allowsLocalHub {
      let config = delegate.config
      let reachable = AppSetup.activity == .running ? false : await AppSetup.isReachable(config.hubURL)
      guard !Task.isCancelled else { return }
      if !reachable {
        offline = true
        info = nil
        updateBaseline(config.hubURL.port.map(String.init) ?? "47823")
        return
      }
    }
    do {
      let h = try await store.api.hubSettings()
      offline = false
      info = h
      updateBaseline(String(h.port))
      error = nil
    } catch is CancellationError {
    } catch {
      self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }

  private func updateBaseline(_ value: String) {
    if port == baselinePort { port = value }
    baselinePort = value
  }

  /// 中枢写入 hub.json 后退出，launchd 用新端口拉起；采集端每次请求都现读 hub.json，跟着换过去。
  func apply(_ p: Int) async {
    busy = true; message = nil; error = nil
    defer { busy = false }
    do {
      if offline, let delegate = store.controls as? AppDelegate {
        try await delegate.prepareBackendAgain(port: p)
        port = String(p)
        await load()
        if info?.port == p { message = L10n.Settings.portUpdated }
        return
      }
      let restarting = try await store.api.setHubPort(p)
      guard restarting else { await load(); return }
      message = L10n.Settings.backendRestarting
      for _ in 0..<30 {
        try? await Task.sleep(for: .seconds(1))
        if let h = try? await store.api.hubSettings(), h.port == p {
          info = h; baselinePort = String(p); port = baselinePort; message = L10n.Settings.portUpdated
          await store.refreshShared()
          return
        }
      }
      message = nil
      error = L10n.Settings.backendRestartTimeout
    } catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

// MARK: 隐私

struct PrivacySettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var deletionRequest: RecentDeletionSheet.Request?

  var body: some View {
    SettingsForm {
      Section(L10n.text(zh: "记录范围", en: "Recording scope")) {
        if store.controls is AppDelegate {
          SettingsLinkRow(title: L10n.text(zh: "排除应用与网站", en: "Exclude apps and websites"), icon: "eye-slash",
                          value: L10n.text(zh: "仅屏幕和网页", en: "Screen and web only")) {
            store.path.append(.settings(.screenSources))
          }
        }
        AudioRetentionLinkRow()
      }
      Section(L10n.text(zh: "访问与保护", en: "Access and protection")) {
        VoiceDirectoryLink()
        SettingsLinkRow(title: L10n.Settings.whatAIHasRead, icon: "list-bullets") { store.path.append(.settings(.audit)) }
        SettingsLinkRow(title: L10n.Settings.passwordsAndPrivateContent, icon: "lock", subtitle: L10n.Settings.privateSearchNote) {
          store.path.append(.settings(.privacyRules))
        }
      }
      // 会删东西的放最后、单独一组，和暂停菜单里的位置一致。
      if let binding = store.recentDeletionBinding {
        Section {
          Button {
            store.noteDiagnosticButton(.openRecentDeletion)
            deletionRequest = .init(binding: binding)
          } label: {
            Text(L10n.Settings.deleteRecentRecords).foregroundStyle(Palette.attention)
              .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }
      }
    }
    .tint(accent)
    .onChange(of: store.recentDeletionBinding) { _, binding in
      if deletionRequest?.binding != binding { deletionRequest = nil }
    }
    .sheet(item: $deletionRequest) { request in RecentDeletionSheet(binding: request.binding) }
  }
}

struct PrivacyRulesView: View {
  var body: some View {
    SettingsForm {
      Section {
        SettingsExplanation(title: L10n.Settings.passwordsAndKeys, text: L10n.Settings.redactionRule)
        SettingsExplanation(title: L10n.Settings.privateContent, text: L10n.Settings.privateDefaultRule)
        SettingsExplanation(title: L10n.Settings.deletedRecords, text: L10n.Settings.deletionRule)
      } footer: {
        Note(L10n.Settings.privateSearchNote + L10n.text(
          zh: "。你仍能在管理设备上搜索和查看原文。", en: ". You can still search and view the originals on an admin device."
        ))
      }
    }
  }
}

// MARK: 数据与维护

struct AdvancedSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store

  var body: some View {
    let remote = store.isRemoteBackend
    SettingsForm {
      Section(L10n.Settings.data) {
        SettingsLinkRow(title: L10n.Settings.fullBackupAndVerification, icon: "database") { store.path.append(.settings(.fullBackup)) }
        if !remote, let app = store.controls as? AppDelegate {
          UserExportSettingsRow(config: app.config)
        }
        SettingsRow(L10n.Settings.dataFolder(onThisMac: remote), icon: "folder") {
          Button(L10n.Settings.showInFinder) { NSWorkspace.shared.activateFileViewerSelecting([Config.load().dataDir]) }
        }
      }
      Section(L10n.text(zh: "服务与诊断", en: "Services and diagnostics")) {
        SettingsLinkRow(title: L10n.Settings.backgroundService, icon: "cpu") { store.path.append(.settings(.backend)) }
        SettingsLinkRow(title: L10n.Settings.runLog, icon: "terminal-window") { store.path.append(.runtime) }
        DiagnosticSettingsRow()
      }
    }
    .tint(accent)
  }
}

/// 记录 › 补录与整理历史：每项写明做什么、读哪些来源、是否去重、是否整理。
struct CatchUpSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var backfillFrom = Calendar.current.date(byAdding: .day, value: -(DistillDateRange.defaultDays - 1), to: Date())!
  @State private var backfillTo = Date()
  @State private var requests: [DistillRequestInfo] = []
  @State private var requestError: String?

  var body: some View {
    let c = store.capture
    SettingsForm {
      Section {
        if !c.pluginsAvailable { SettingsMessage(text: L10n.Settings.missingSources) }
        operation(.syncAll, L10n.text(zh: "重新读取", en: "Read again"), note: L10n.Settings.syncAllNote, summary: latest("round")?.statusText)
        operation(.reimportRecent, L10n.Settings.importRecords, note: L10n.Settings.reimportNote)
        operation(.importAll, L10n.Settings.importRecords, note: L10n.Settings.importAllNote)
        // 日期范围只管这一项，和它的按钮排在同一行，不单独成行让人以为管上面所有操作。
        SettingsRow {
          HStack(spacing: 8) {
            DatePicker(L10n.Settings.from, selection: $backfillFrom, in: ...backfillTo, displayedComponents: .date).labelsHidden()
            Text(L10n.Settings.to).foregroundStyle(Palette.muted)
            DatePicker(L10n.Settings.to, selection: $backfillTo, in: backfillFrom...Date(), displayedComponents: .date).labelsHidden()
          }
          .disabled(!store.canManageBackend)
          .accessibilityElement(children: .contain).accessibilityLabel(L10n.Settings.dateRange)
          Button(L10n.Settings.summarize) { Task { await requestBackfill() } }
            .disabled(!store.canManageBackend || latest("backfill").map { !$0.finished } == true)
        } label: {
          Text(MaintenanceTask.backfill.title)
          caption(L10n.Settings.backfillNote)
        }
        if store.canManageBackend {
          if let r = latest("backfill") { SettingsMessage(text: r.statusText, warning: r.status == "failed") }
          if let requestError { SettingsMessage(text: requestError) }
        } else {
          SettingsMessage(text: L10n.Settings.backfillDirectNotice, warning: false)
        }
      }
    }
    .tint(accent)
    .task(id: store.canManageBackend) {
      guard store.canManageBackend else { return }
      // 有排队或执行中的请求时 3 秒刷新一次，否则 30 秒。
      while !Task.isCancelled {
        await loadRequests()
        await WindowVisibility.pause(.seconds(requests.contains { !$0.finished } ? 3 : 30))
      }
    }
    // 重新读取结束时会提交一次整理，马上读一次，免得下面的“整理”最多晚 30 秒才跟上。
    .onChange(of: store.capture.jobs[.syncAll]?.running) { _, running in
      if running == false { Task { await loadRequests() } }
    }
  }

  private func operation(_ task: MaintenanceTask, _ verb: String, note: String, summary: String? = nil) -> some View {
    let job = store.capture.jobs[task]
    return SettingsRow {
      Button(job?.running == true ? L10n.Settings.inProgress : verb) { store.perform(.maintenance(task)) }.disabled(job?.running == true)
    } label: {
      Text(task.title)
      caption(note)
      if let text = job?.text, !text.isEmpty { Text(L10n.Settings.operationStatus(text)).font(.system(size: TextSize.caption)) }
      if let summary { Text(L10n.Settings.summaryStatus(summary)).font(.system(size: TextSize.caption)) }
    }
  }

  private func caption(_ text: String) -> some View {
    Text(text).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
  }

  func latest(_ kind: String) -> DistillRequestInfo? { requests.first { $0.kind == kind } }
  func loadRequests() async {
    guard store.canManageBackend, !Task.isCancelled else { return }
    do { requests = try await store.api.distillRequests(); requestError = nil }
    catch is CancellationError {}
    catch { requestError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
  func requestBackfill() async {
    guard store.canManageBackend else { return }
    do {
      try await store.api.requestBackfill(start: backfillFrom, end: backfillTo)
      await loadRequests()
    } catch { requestError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

/// 数据与维护 › 数据库备份与验证。连着远端后台时，这台 Mac 的密钥备份也在这里（自动备份只管本机后台）。
struct FullBackupSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store

  var body: some View {
    let remote = store.isRemoteBackend
    let app = store.controls as? AppDelegate
    SettingsForm {
      Section {
        if remote { KeyBackupRow() }
        if !remote, let app { DataBackupSettingsRow(config: app.config) }
        HistoryVerificationSettingsRow(config: app?.config ?? Config.load())
      }
    }
    .tint(accent)
  }
}

/// 复制密钥备份。同其他复制按钮：复制后按钮写“已复制”，1.5 秒后复原（docs/ui.md）。
struct KeyBackupRow: View {
  @Environment(ViewerStore.self) private var store
  @State private var keys: KeyBackup.State = .idle

  var body: some View {
    SettingsRow {
      Button(keys == .running ? L10n.Settings.loading : keys == .copied ? L10n.Settings.copied : L10n.Settings.copy) {
        Task {
          keys = .running
          keys = await KeyBackup.copy()
          if keys == .copied {
            store.backupKeyHint = false
            try? await Task.sleep(for: .seconds(1.5))
            if keys == .copied { keys = .idle }
          }
        }
      }.disabled(keys == .running)
    } label: {
      Text(L10n.Settings.keyBackup(onThisMac: store.isRemoteBackend))
      Text(L10n.Settings.keyBackupStorageNote).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
        .fixedSize(horizontal: false, vertical: true)
    }
    if case .failed(let message) = keys { SettingsMessage(text: message) }
  }
}

/// 密钥备份：调用 `cli.ts keys export`（和命令行同一份格式），拷到剪贴板时标成"隐藏内容"，
/// 本机的剪贴板记录和剪贴板管理器都会跳过它（Policy.swift 的 ConcealedType）。不写文件。
enum KeyBackup {
  enum State: Equatable { case idle, running, copied, failed(String) }

  static func copy() async -> State {
    let config = Config.load()
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else {
      return .failed(L10n.Settings.reinstallTacit)
    }
    let result: (status: Int32, out: String) = await Task.detached {
      let p = Process(), out = Pipe()
      p.executableURL = URL(fileURLWithPath: config.bun)
      p.arguments = ["\(repo)/hub/src/cli.ts", "keys", "export"]
      p.environment = ProcessInfo.processInfo.environment.merging(["RA_DATA_DIR": config.dataDir.path]) { _, current in current }
      p.standardOutput = out; p.standardError = FileHandle.nullDevice
      do { try p.run() } catch { return (-1, "") }
      let data = out.fileHandleForReading.readDataToEndOfFile()
      p.waitUntilExit()
      return (p.terminationStatus, String(decoding: data, as: UTF8.self))
    }.value
    guard result.status == 0, !result.out.isEmpty else {
      return .failed(L10n.Settings.keyBackupFailed)
    }
    let pb = NSPasteboard.general
    pb.declareTypes([.string, .init("org.nspasteboard.ConcealedType"), .init("org.nspasteboard.TransientType")], owner: nil)
    pb.setString(result.out, forType: .string)
    pb.setString("", forType: .init("org.nspasteboard.ConcealedType"))
    pb.setString("", forType: .init("org.nspasteboard.TransientType"))
    return .copied
  }

  @MainActor static func copySecret(_ value: String, to board: NSPasteboard = .general,
                                    options: NSPasteboard.ContentsOptions = .currentHostOnly) -> Bool {
    let item = NSPasteboardItem()
    guard !value.isEmpty, item.setData(Data(), forType: .init("org.nspasteboard.ConcealedType")),
          item.setData(Data(), forType: .init("org.nspasteboard.TransientType")),
          item.setString(value, forType: .string) else { return false }
    board.prepareForNewContents(with: options)
    return board.writeObjects([item])
  }
}
