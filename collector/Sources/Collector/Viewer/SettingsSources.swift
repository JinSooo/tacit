import AppKit
import SwiftUI
import CollectorCore

/// 数据源列表，点一行进它的设置（docs/rules/settings-ui.md：不平铺）。
/// 屏幕文字、截图识字、浏览器只当时间骨架，合成“屏幕和网页”一行，点进去再分别开关。
struct SourcesSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var sourceHealth: HubAPI.SourceHealthStatus.Health?

  var body: some View {
    let sources = store.capture.sources
    let categories = SourceCategory.allCases.filter { category in sources.contains { $0.category == category } }
    SettingsForm {
      // 数据源只有几个，一眼能看完：不放计数和筛选，出问题的行自己标红。
      ForEach(categories, id: \.self) { category in
        Section {
          if category == .activity {
            ScreenSourcesRow(sources: sources.filter { $0.category == .activity })
          } else {
            ForEach(sources.filter { $0.category == category }) { source in
              SourceListRow(source: source, sourceHealth: sourceHealth)
            }
          }
        } header: {
          if category != .activity { Text(category.title) }
        } footer: {
          if category == categories.last { HStack { Spacer(); addSource } }
        }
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

  /// 还没加微信时才有；本地插件从高级里装。
  @ViewBuilder private var addSource: some View {
    if store.capture.source("wechat") == nil, let wechat = DataSourceCatalog.descriptor("wechat") {
      Menu(L10n.Settings.addSource) {
        Button(wechat.title) {
          store.perform(.setSource(wechat.id, true))
          store.path.append(.source(wechat.id))
        }
      }
      .fixedSize()
      .disabled(store.controls == nil || store.extensions.busy)
    }
  }
}

extension HubAPI.SourceHealthStatus.Health {
  func hint(for source: DataSourceStatus, paused: Bool, lang: AppLanguage = .current) -> String? {
    guard source.enabled, !paused else { return nil }
    switch source.id {
    case "agent-sessions":
      let tools = issues.compactMap { issue -> String? in
        guard issue.kind == "quiet_source", let tool = issue.tool, let minutes = issue.foregroundMinutes else { return nil }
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
    SettingsLinkRow(title: L10n.Settings.screenAndWeb,
                    value: needsPermission ? L10n.Settings.needsPermission : on == 0 ? L10n.Settings.allOff : L10n.Settings.sourcesOn(on),
                    warning: needsPermission) {
      store.path.append(.settings(.screenSources))
    }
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
      if let app = store.controls as? AppDelegate { ScreenExclusionSettings(app: app) }
    }
    .tint(accent)
  }
}

struct SourceListRow: View {
  @Environment(ViewerStore.self) private var store
  let source: DataSourceStatus
  var sourceHealth: HubAPI.SourceHealthStatus.Health? = nil
  private var paused: Bool { if case .paused = store.capture.state { return true }; return false }

  var body: some View {
    let s = source
    let download = s.id == "audio" && !s.enabled && store.capture.needsSpeechModel
    let status = download ? L10n.Settings.firstSpeechModelDownload : s.overviewStatus(paused: paused)
    let hint = sourceHealth?.hint(for: s, paused: paused)
    // 开关只管开关；点其余地方进详情。箭头和别的下一级行一样排在最右边，整页的箭头落在同一条线上。
    HStack(spacing: 12) {
      Button { store.path.append(.source(s.id)) } label: {
        VStack(alignment: .leading, spacing: 4) {
          Text(s.title).foregroundStyle(Palette.ink)
          if !status.isEmpty {
            Text(status).font(.system(size: TextSize.caption))
              .foregroundStyle(s.needsAttention ? Palette.attention : Palette.muted)
          }
          if let hint {
            Text(hint).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel([s.title, status, hint ?? "", L10n.Settings.viewDetails].filter { !$0.isEmpty }.joined(separator: L10n.Settings.listSeparator))
      Toggle(s.title, isOn: Binding(get: { s.enabled }, set: { store.perform(.setSource(s.id, $0)) }))
        .labelsHidden().toggleStyle(.switch).accessibilityLabel(L10n.Settings.enableSource(s.title)).disabled(store.extensions.busy)
      Button { store.path.append(.source(s.id)) } label: {
        PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted).frame(height: 24).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityHidden(true)
    }
    .modifier(SettingsRowHighlight())
    .padding(-SettingsRowHighlight.formInset)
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
  let source: DataSourceStatus

  /// 每个数据源读什么、不读什么。
  static var summaries: [String: String] { [
    "screen": L10n.Settings.screenSourceNote,
    "ocr": L10n.Settings.screenTextSourceNote,
    "audio": L10n.Settings.audioSourceNote,
    "wechat": L10n.Settings.wechatSourceNote,
    "agent-sessions": L10n.Settings.aiSessionSourceNote,
    "browser": L10n.Settings.browserSourceNote,
  ] }

  var body: some View {
    let s = source
    let ran = s.running || s.lastRun != nil || s.canRunNow
    SettingsForm {
      Section {
        Toggle(isOn: Binding(get: { s.enabled }, set: { store.perform(.setSource(s.id, $0)) })) {
          Text(s.title).font(.system(size: TextSize.body, weight: .semibold))
          if s.id == "audio", !s.enabled, store.capture.needsSpeechModel {
            Text(L10n.Settings.firstSpeechModelDownload).foregroundStyle(Palette.muted)
          } else if let text = Self.summaries[s.id] { Text(text).foregroundStyle(Palette.muted) }
        }
        .toggleStyle(.switch).disabled(store.extensions.busy)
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
          if !s.detail.isEmpty {
            SettingsRow(L10n.Settings.status) { Text(L10n.Settings.sourceStatus(s.detail, source: s.id, succeeded: s.ok)).foregroundStyle(s.ok ? Palette.muted : Palette.attention) }
          }
          if ran {
            SettingsRow(L10n.Settings.lastRun) {
              HStack(spacing: 8) {
                Text(s.running ? L10n.Settings.running : s.lastRun.map { ViewerFormat.clock($0) } ?? L10n.Settings.neverRun).foregroundStyle(Palette.muted)
                if s.canRunNow { Button(L10n.Settings.run) { store.perform(.runSource(s.id)) }.disabled(s.running) }
              }
            }
          }
        }
      }
      if s.id == "agent-sessions" {
        Section {
          SettingsRow(L10n.Settings.recordableTools) {
            Text(AgentTools.sessionSources.compactMap(AgentTools.session(source:)).map(\.label).joined(separator: L10n.listSeparator))
              .foregroundStyle(Palette.muted).multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
          }
        }
      }
      if let plugin = store.capture.installedExtensions.first(where: { $0.id == s.id }) { ExtensionDetailSettings(plugin: plugin) }
      // 先配置、再启用；查看或修改配置不读取来源，也不申请系统权限。
      if s.id == "audio" { AudioSourceSettings() }
    }
  }
}

/// 录音：麦克风、转写、原声保留（链到隐私页同一份设置）、删除全部原声。
private struct AudioSourceSettings: View {
  @Environment(ViewerStore.self) private var store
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
    }
    if let app = store.controls as? AppDelegate {
      Section {
        SettingsLinkRow(title: TranscriptionSettingsView.title,
                        value: TranscriptionSettingsView.label(CloudTranscriptionSettings.load(in: app.config.dataDir).mode)) {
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
