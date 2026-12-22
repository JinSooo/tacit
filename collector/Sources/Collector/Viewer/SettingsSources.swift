import AppKit
import SwiftUI
import CollectorCore

/// 设置按添加方式分组。来源本身的角色不变，微信依然是对话，AI 会话和浏览器仍随应用启用。
private struct RecordingSources {
  var standard: [DataSourceStatus] = []
  var activity: [DataSourceStatus] = []
  var plugins: [DataSourceStatus] = []

  init(_ sources: [DataSourceStatus]) {
    for source in sources {
      if source.id == "wechat" || source.category == .extensions { plugins.append(source) }
      else if source.category == .activity { activity.append(source) }
      else { standard.append(source) }
    }
  }

  var availableWeChat: DataSourceDescriptor? {
    plugins.contains { $0.id == "wechat" } ? nil : DataSourceCatalog.descriptor("wechat")
  }
}

private extension CaptureSnapshot {
  var isPaused: Bool {
    if case .paused = state { return true }
    return false
  }
}

/// 数据源列表，点一行进它的设置（docs/rules/settings-ui.md：不平铺）。
/// 屏幕文字、截图识字、浏览器只当时间骨架，合成“屏幕和网页”一行，点进去再分别开关。
struct SourcesSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var sourceHealth: HubAPI.SourceHealthStatus.Health?

  var body: some View {
    let sources = RecordingSources(store.capture.sources)
    SettingsForm {
      Section(L10n.text(zh: "基础记录", en: "Standard sources")) {
        ForEach(sources.standard) { source in
          SourceListRow(source: source, sourceHealth: sourceHealth)
        }
        if !sources.activity.isEmpty { ScreenSourcesRow(sources: sources.activity) }
      }
      if !sources.plugins.isEmpty || store.controls != nil {
        Section(L10n.text(zh: "数据源插件", en: "Source plugins")) {
          ForEach(sources.plugins) { source in
            SourceListRow(source: source, sourceHealth: sourceHealth)
          }
          if store.controls != nil, let wechat = sources.availableWeChat {
            SettingsRow {
              Button(L10n.text(zh: "添加并开启", en: "Add and enable")) {
                store.perform(.setSource(wechat.id, true))
                if store.capture.source(wechat.id) != nil { store.path.append(.source(wechat.id)) }
              }
              .accessibilityLabel(L10n.text(zh: "添加并开启微信对话", en: "Add and enable WeChat conversations"))
            } label: {
              SourceLabel(id: wechat.id, title: wechat.title,
                          status: L10n.text(zh: "只记录微信窗口里打开的聊天，需要录屏权限。",
                                            en: "Records the open chat in WeChat and needs Screen Recording access."))
            }
          }
        }
      }
      Section {
        SettingsLinkRow(title: L10n.Settings.catchUp) { store.path.append(.settings(.catchUp)) }
      }
    }
    .tint(accent)
    .onAppear { store.perform(.refreshExtensions) }
    .task(id: store.remoteBackend?.context.binding.route) {
      sourceHealth = nil
      while !Task.isCancelled {
        let latest = try? await store.api.sourceHealth(localDevice: store.device)
        guard !Task.isCancelled else { return }
        sourceHealth = latest
        try? await Task.sleep(for: .seconds(300))
      }
    }
  }
}

private struct SourceLabel: View {
  let id: String
  let title: String
  var status = ""
  var warning = false
  var hint: String?

  var body: some View {
    HStack(spacing: 12) {
      SourceBadge(id: id)
      VStack(alignment: .leading, spacing: 4) {
        Text(title).foregroundStyle(Palette.ink)
        if !status.isEmpty { Text(status).foregroundStyle(warning ? Palette.attention : Palette.muted).font(.system(size: TextSize.caption)) }
        if let hint { Text(hint).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted) }
      }.fixedSize(horizontal: false, vertical: true)
    }
  }
}

struct SourceBadge: View {
  let id: String
  var size: CGFloat = 28

  var body: some View {
    switch id {
    case "wechat": SourceGlyph(source: "mac.wechat", size: size)
    case "audio": SourceMark(glyph: "wave", size: size)
    case "agent-sessions": SourceMark(glyph: "sparkle", size: size)
    case "screen": SourceMark(glyph: "app-window", size: size)
    case "browser": SourceMark(glyph: "globe", size: size)
    case "ocr": SourceMark(glyph: "file-text", size: size)
    default: SourceMark(glyph: "plugs-connected", size: size)
    }
  }
}

extension HubAPI.SourceHealthStatus.Health {
  func hint(for source: DataSourceStatus, paused: Bool, sessions: SessionCapture = .init(), lang: AppLanguage = .current) -> String? {
    guard source.enabled, !paused else { return nil }
    switch source.id {
    case "agent-sessions":
      let tools = issues.compactMap { issue -> String? in
        guard issue.kind == "quiet_source", let tool = issue.tool, let minutes = issue.foregroundMinutes else { return nil }
        if let key = issue.source, !sessions.enabled(key) || sessions.scan?[key] == "waiting" { return nil }
        return L10n.Settings.quietSourceTool(tool, minutes: minutes, lang: lang)
      }
      return tools.isEmpty ? nil : L10n.Settings.quietSources(tools, lang: lang)
    case "wechat":
      return issues.contains { $0.kind == "wechat_ocr_only" } ? L10n.Settings.wechatOCRFallback(lang: lang) : nil
    default:
      return nil
    }
  }
}

/// 记录 › 屏幕和网页 一行：开着几项，有缺权限的就说要授权。
private struct ScreenSourcesRow: View {
  @Environment(ViewerStore.self) private var store
  let sources: [DataSourceStatus]

  var body: some View {
    let needsPermission = sources.contains(where: \.needsPermission)
    let on = sources.filter(\.enabled).count
    let status = needsPermission ? L10n.Settings.needsPermission : on == 0 ? L10n.Settings.allOff : L10n.Settings.sourcesOn(on)
    Button { store.path.append(.settings(.screenSources)) } label: {
      HStack(spacing: 12) {
        SourceLabel(id: "screen", title: L10n.Settings.screenAndWeb)
        Spacer()
        Text(status).foregroundStyle(needsPermission ? Palette.attention : Palette.muted)
        PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted)
      }
    }.buttonStyle(SettingsRowButtonStyle()).padding(-SettingsRowHighlight.formInset)
      .accessibilityLabel([L10n.Settings.screenAndWeb, status].joined(separator: L10n.Settings.listSeparator))
  }
}

struct ScreenSourcesSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store

  var body: some View {
    SettingsForm {
      Section {
        ForEach(store.capture.sources.filter { $0.category == .activity }) { source in SourceListRow(source: source) }
      }
      if let app = store.controls as? AppDelegate {
        VisualRetentionSettings(root: app.config.dataDir)
        ScreenExclusionSettings(app: app)
      }
    }
    .tint(accent)
  }
}

private struct SourceToggle: View {
  @Environment(ViewerStore.self) private var store
  let source: DataSourceStatus

  var body: some View {
    Toggle(source.title, isOn: Binding(get: { source.enabled }, set: { store.perform(.setSource(source.id, $0)) }))
      .labelsHidden().toggleStyle(.switch).accessibilityLabel(L10n.Settings.enableSource(source.title))
      .disabled(source.category == .extensions && store.extensions.busy)
  }
}

/// macOS 会保留导航栈里的页面，返回时不一定再触发 onAppear。和音频保留期一样，随导航深度刷新。
private extension ViewerStore {
  func audioSettings(for source: DataSourceStatus) -> CloudTranscriptionSettings? {
    guard source.id == "audio", let app = controls as? AppDelegate else { return nil }
    return .load(in: app.config.dataDir)
  }
}

struct SourceListRow: View {
  @Environment(ViewerStore.self) private var store
  @State private var transcription: CloudTranscriptionSettings?
  let source: DataSourceStatus
  var sourceHealth: HubAPI.SourceHealthStatus.Health? = nil
  private var pluginInfo: (origin: String, summary: String)? {
    if source.id == "wechat" {
      return (L10n.text(zh: "内置", en: "Built in"),
              L10n.text(zh: "微信窗口里打开的聊天", en: "The open chat in WeChat"))
    }
    guard let plugin = store.capture.installedExtensions.first(where: { $0.id == source.id }) else { return nil }
    return (plugin.revision == nil ? L10n.text(zh: "本地", en: "Local") : "Git", plugin.manifest.description)
  }

  var body: some View {
    let s = source
    let plugin = pluginInfo
    let paused = store.capture.isPaused
    let download = s.id == "audio" && !s.enabled && store.capture.needsSpeechModel
    let activity = download ? L10n.Settings.firstSpeechModelDownload : s.overviewStatus(paused: paused)
    let overview = [transcription?.mode.summary, activity].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    let sessions = store.capture.sessionCapture
    let hint = (s.id == "agent-sessions" && s.enabled && !paused ? sessions.readFailureHint : nil)
      ?? sourceHealth?.hint(for: s, paused: paused, sessions: sessions)
    let status = overview.isEmpty && hint == nil ? plugin?.summary ?? "" : overview
    // 开关只管开关；点其余地方进详情。箭头和别的下一级行一样排在最右边，整页的箭头落在同一条线上。
    HStack(spacing: 12) {
      Button { store.path.append(.source(s.id)) } label: {
        HStack(spacing: 12) {
          SourceLabel(id: s.id, title: s.title, status: status, warning: s.needsAttention, hint: hint)
            .lineLimit(overview.isEmpty && hint == nil ? 2 : nil)
          Spacer(minLength: 0)
          if let plugin { Text(plugin.origin).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize() }
        }
        .contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel([s.title, plugin?.origin ?? "", status, hint ?? "", L10n.Settings.viewDetails].filter { !$0.isEmpty }.joined(separator: L10n.Settings.listSeparator))
      SourceToggle(source: s)
      Button { store.path.append(.source(s.id)) } label: {
        PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted).frame(height: 24).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityHidden(true)
    }
    .modifier(SettingsRowHighlight())
    .padding(-SettingsRowHighlight.formInset)
    .task(id: store.path.count) { transcription = store.audioSettings(for: source) }
  }
}

struct SourceDetailPage: View {
  let id: String
  @Environment(ViewerStore.self) private var store

  var body: some View {
    let source = store.capture.source(id)
    Group {
      if let source { SourceDetail(source: source) } else { DelayedProgress() }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Palette.paper)
    .navigationTitle(source?.title ?? L10n.Settings.sources)
    // 卸载插件后没有可看的设置，回到列表。
    .onChange(of: source == nil) { _, removed in
      if removed, store.path.last == .source(id) { store.path.removeLast() }
    }
  }
}

struct SourceDetail: View {
  @Environment(ViewerStore.self) private var store
  @State private var transcription: CloudTranscriptionSettings?
  let source: DataSourceStatus

  /// 每个数据源读什么、不读什么。
  static var summaries: [String: String] { [
    "screen": L10n.Settings.screenSourceNote,
    "ocr": L10n.Settings.screenTextSourceNote,
    "wechat": L10n.Settings.wechatSourceNote,
    "agent-sessions": L10n.Settings.aiSessionSourceNote,
    "browser": L10n.Settings.browserSourceNote,
  ] }

  var body: some View {
    let s = source
    let ran = s.running || s.lastRun != nil || s.canRunNow
    let combineScan = s.id == "agent-sessions" && ran && s.ok && !s.detail.isEmpty
    let plugin = store.capture.installedExtensions.first { $0.id == s.id }
    SettingsForm {
      Section {
        let download = s.id == "audio" && !s.enabled && store.capture.needsSpeechModel
        let summary = transcription?.recordingNotice ?? plugin?.manifest.description ?? Self.summaries[s.id] ?? ""
        HStack(spacing: 16) {
          SourceLabel(id: s.id, title: s.title, status: summary, hint: download ? L10n.Settings.firstSpeechModelDownload : nil)
          Spacer(minLength: 0)
          SourceToggle(source: s)
        }
        if s.id == "wechat" {
          Note(L10n.text(zh: "即使关闭自动记录，仍可在微信里多选消息，合并转发给 Tacit。",
                         en: "Even with automatic recording off, you can still select messages in WeChat and forward them together to Tacit."))
        }
      }
      if s.enabled, !s.permission.satisfied || !s.detail.isEmpty || ran {
        Section {
          // 有权限或用不到权限时不占一行。
          if let name = s.permissionName, !s.permission.satisfied {
            SettingsRow(L10n.Settings.permissionLabel(name)) {
              HStack(spacing: 8) {
                Text(L10n.Settings.permissionMissing).foregroundStyle(Palette.attention)
                if s.needsPermission { Button(L10n.Settings.grantPermission) { store.perform(.requestPermission(s.id)) } }
              }
            }
          }
          if !s.detail.isEmpty && !combineScan {
            SettingsRow(L10n.Settings.status) { Text(L10n.Settings.sourceStatus(s.detail, source: s.id, succeeded: s.ok)).foregroundStyle(s.ok ? Palette.muted : Palette.attention) }
          }
          if ran {
            SettingsRow(s.id == "agent-sessions" ? L10n.text(zh: "上次扫描", en: "Last scan") : L10n.Settings.lastRun) {
              HStack(spacing: 8) {
                let paused = s.canRunNow && store.capture.isPaused
                let lastRun = s.lastRun.map(Fmt.dateTime)
                if paused {
                  Text([lastRun, L10n.recordingPaused].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(Palette.muted)
                } else {
                  let result = combineScan ? L10n.Settings.sourceStatus(s.detail, source: s.id, succeeded: s.ok) : nil
                  let info = [lastRun ?? L10n.Settings.neverRun, result].compactMap { $0 }.joined(separator: " · ")
                  Text(s.running ? L10n.Settings.running : info).foregroundStyle(Palette.muted)
                    .multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
                  if s.canRunNow {
                    Button(L10n.Settings.run) { store.perform(.runSource(s.id)) }.disabled(s.running || store.extensions.busy)
                  }
                }
              }
            }
          }
        }
      }
      if s.id == "agent-sessions" {
        SessionToolsSection(source: s, paused: store.capture.isPaused)
          .id(store.remoteBackend?.context.binding.route)
      }
      if let plugin { ExtensionDetailSettings(plugin: plugin) }
      // 先配置、再启用；查看或修改配置不读取来源，也不申请系统权限。
      if s.id == "audio" { AudioSourceSettings(mode: transcription?.mode) }
    }
    .task(id: store.path.count) { transcription = store.audioSettings(for: source) }
  }
}

/// 录音：麦克风、转写、原声保留（链到隐私页同一份设置）、删除全部原声。
private struct AudioSourceSettings: View {
  @Environment(ViewerStore.self) private var store
  let mode: CloudTranscriptionSettings.Mode?
  @State private var error: String?
  @State private var status: String?
  @State private var confirmPurge = false

  var body: some View {
    let c = store.capture
    Section(L10n.Settings.inputDevice) {
      Picker(L10n.Settings.microphone, selection: Binding(get: { c.microphone }, set: { v in
        store.perform(.selectMicrophone(v))
        // 采集端在音频队列上写入设置，下一次快照才读得到；先按选中的显示。
        store.capture.microphone = v
      })) {
        ForEach(c.microphones.filter { $0.group == .mode }, id: \.self) { Text($0.title).tag($0.value) }
        Divider()
        ForEach(c.microphones.filter { $0.group != .mode }, id: \.self) { Text($0.title).tag($0.value).selectionDisabled(!$0.selectable) }
      }
      .valueMenuTint()
      // c.audio：第 0 行今天的计数，第 1 行麦克风，之后是问题。按原始位置拆开，麦克风行可能被 statusLines 去掉。
      if let mic = c.audio.dropFirst().first.flatMap({ MicrophoneChoices.statusLines([$0]).first }) {
        Text(L10n.Settings.recordingStatus(mic)).foregroundStyle(Palette.muted)
      }
      ForEach(Array(c.audio.dropFirst(2).enumerated()), id: \.offset) { _, line in
        SettingsMessage(text: L10n.Settings.recordingStatus(line), warning: !L10n.Settings.isDownloadingSpeechModel(line))
      }
      if let guidance = c.audioGuidance { SettingsMessage(text: guidance, warning: true) }
      ForEach(c.audioCapture.interruptions(), id: \.self) { line in
        Text(line).foregroundStyle(Palette.muted)
      }
    }
    if let mode {
      Section {
        SettingsLinkRow(title: TranscriptionSettingsView.title,
                        value: TranscriptionSettingsView.label(mode)) {
          store.path.append(.settings(.transcription))
        }
      }
    }
    Section {
      AudioRetentionLinkRow()
      // 会丢东西的操作单独放在最下面，只染胭脂色。
      SettingsRow(L10n.Settings.allOriginalAudio) {
        Button(L10n.Settings.deleteEllipsis, role: .destructive) { confirmPurge = true }
          .buttonStyle(.borderless).foregroundStyle(Palette.attention)
      }
      if let status { SettingsMessage(text: status, warning: false) }
      if let error { SettingsMessage(text: error) }
    }
    .confirmationDialog(L10n.Settings.confirmDeleteAudio, isPresented: $confirmPurge) {
      Button(L10n.Settings.delete, role: .destructive) { Task { await purge() } }
      Button(L10n.Settings.cancel, role: .cancel) {}
    } message: {
      Text(L10n.Settings.deleteAudioNote)
    }
  }

  func purge() async {
    do { try await store.api.purgeAudio(); status = L10n.Settings.audioDeletionScheduled; error = nil }
    catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

/// “原声保留”一行：写当前保留几天，点开到隐私 › 原声保留。回到这一页时重读。
struct AudioRetentionLinkRow: View {
  @Environment(ViewerStore.self) private var store
  @State private var days: Int?

  var body: some View {
    SettingsLinkRow(title: L10n.Settings.keepOriginalAudio, value: days.map(L10n.Settings.retentionSummary)) {
      store.path.append(.settings(.audioRetention))
    }
    .task(id: store.path.count) { days = try? await store.api.retentionDays() }
  }
}

/// 原声保留天数：读到当前值才显示编辑器，保存前可撤销。
struct AudioRetentionSettings: View {
  @Environment(ViewerStore.self) private var store
  @State private var settings = Loader<AudioRetentionDraft>()
  @State private var saving = false
  @State private var saveError: String?

  var body: some View {
    @Bindable var settings = settings
    Section {
      if let draft = Binding($settings.value) {
        editor(draft).disabled(saving)
        if draft.wrappedValue.hasChanges {
          HStack {
            Spacer()
            Button(L10n.Settings.revertChanges) { draft.wrappedValue.revert() }
              .disabled(saving)
            Button(saving ? L10n.Settings.saving : L10n.Settings.save) { Task { await save() } }
              .keyboardShortcut(.defaultAction)
              .disabled(saving || draft.wrappedValue.value == nil)
          }
        }
        if let saveError { SettingsMessage(text: saveError) }
      } else if let error = settings.error, !settings.loading {
        SettingsMessage(text: error)
        Button(L10n.Settings.retry) { Task { await load() } }
      } else {
        DelayedProgress(label: L10n.Settings.loading)
      }
    } footer: {
      Note(L10n.Settings.audioRetentionNote)
    }
    .task { await load() }
  }

  @ViewBuilder private func editor(_ draft: Binding<AudioRetentionDraft>) -> some View {
    SettingsRow(L10n.Settings.originalAudioRetention) {
      Picker(L10n.Settings.originalAudioRetention, selection: draft.keepForever) {
        Text(L10n.Settings.clearAfterDays).tag(false)
        Text(L10n.Settings.neverClearAutomatically).tag(true)
      }.labelsHidden().fixedSize().valueMenuTint()
    }
    if !draft.wrappedValue.keepForever {
      SettingsRow(L10n.Settings.retentionDays) {
        HStack(spacing: 8) {
          TextField(L10n.Settings.retentionDays, value: draft.days, format: .number.grouping(.never))
            .labelsHidden().accessibilityLabel(L10n.Settings.retentionDays)
            .textFieldStyle(.roundedBorder).frame(width: 72).multilineTextAlignment(.trailing)
          Text(L10n.Settings.retentionUnit(draft.wrappedValue.days)).foregroundStyle(Palette.muted)
          Stepper(L10n.Settings.retentionDays, value: draft.days, in: 1...365).labelsHidden()
        }
      }
    }
  }

  private func load() async {
    await AudioRetentionDraft.load(into: settings, read: store.api.retentionDays)
  }

  private func save() async {
    guard !saving, let draft = settings.value, draft.hasChanges, let value = draft.value else { return }
    saving = true
    defer { saving = false }
    do { try await store.api.setRetentionDays(value); settings.value?.savedDays = value; saveError = nil }
    catch { saveError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

struct AudioRetentionDraft {
  var days: Int
  var keepForever: Bool
  var savedDays: Int

  init(savedDays: Int) {
    self.savedDays = savedDays
    keepForever = savedDays == 0
    days = keepForever ? 7 : savedDays
  }

  var value: Int? { L10n.Settings.audioRetentionValue(keepForever: keepForever, days: days) }
  var hasChanges: Bool { value != savedDays }

  mutating func revert() { self = AudioRetentionDraft(savedDays: savedDays) }

  @MainActor static func load(into settings: Loader<Self>, read: () async throws -> Int) async {
    guard !settings.loading, settings.value == nil else { return }
    await settings.run {
      let days = try await read()
      try Task.checkCancellation()
      return Self(savedDays: days)
    }
  }
}
