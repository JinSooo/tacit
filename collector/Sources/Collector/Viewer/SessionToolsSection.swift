import AppKit
import SwiftUI
import CollectorCore

extension SessionCapture {
  func readWarning(for key: String, recording: Bool, lang: AppLanguage = .current) -> String? {
    guard recording, enabled(key) else { return nil }
    switch scan[key] {
    case "no_transcript": return L10n.text(zh: "本机没有可读取的对话正文", en: "No readable local transcript", lang: lang)
    case "unrecognized": return L10n.text(zh: "无法识别最近的会话格式，请检查 Tacit 更新",
                                          en: "Recent session format not recognized. Check for Tacit updates.", lang: lang)
    case "unavailable": return L10n.text(zh: "暂时无法读取会话", en: "Sessions are temporarily unavailable.", lang: lang)
    default: return nil
    }
  }

  var readFailureHint: String? {
    let names = AgentTools.sessionSources.compactMap { source -> String? in
      guard readWarning(for: source, recording: true) != nil else { return nil }
      return AgentTools.session(source: source)?.label
    }
    guard !names.isEmpty else { return nil }
    let tools = names.joined(separator: L10n.listSeparator)
    return L10n.text(zh: "\(tools) 有会话未能读取", en: "Some sessions couldn't be read for \(tools)")
  }
}

struct SessionToolsSection: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var health: HubAPI.SourceHealthStatus.Health?
  @State private var installed: Set<String> = []
  @State private var query = ""
  let source: DataSourceStatus
  let paused: Bool

  var body: some View {
    let keys = AgentTools.sessionSources.filter { AgentTools.session(source: $0)?.matchesSource(query) == true }
    Section {
      SourceFinder(query: $query, label: L10n.text(zh: "查找 AI 工具", en: "Find an AI tool")) {
        if keys.count == 1, let key = keys.first { store.path.append(.source(key)) }
      }
      if keys.isEmpty { Note(L10n.text(zh: "没有匹配的工具", en: "No matching tools")) }
      SessionToolRows(sessions: store.capture.sessionCapture, health: health, installed: installed,
                      recording: source.enabled && !paused, keys: keys, open: { store.path.append(.source($0)) }) { key, on in
        store.perform(.setSessionEnabled(key, on))
      }
    }
    .tint(accent)
    .task(id: [source.lastRun, store.sessionImport?.finished]) {
      installed = Set(AgentTools.sessionSources.filter { key in
        // Claude Desktop is also a standalone chat app. Only a transcript identifies Claude Code.
        guard let tool = AgentTools.session(source: key), let bundle = tool.bundle, tool.id != "claude-code" else { return false }
        return NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) != nil
      })
      let latest = try? await store.api.sourceHealth(localDevice: store.device)
      if !Task.isCancelled { health = latest }
    }
  }
}

struct SessionToolRows: View {
  let sessions: SessionCapture
  let health: HubAPI.SourceHealthStatus.Health?
  let installed: Set<String>
  let recording: Bool
  var keys = AgentTools.sessionSources
  var explainScope = false
  let open: (String) -> Void
  let setEnabled: (String, Bool) -> Void

  private func quietMinutes(_ key: String) -> Int? {
    health?.issues.first { $0.kind == "quiet_source" && $0.source == key }?.foregroundMinutes
  }

  var body: some View {
    ForEach(keys, id: \.self) { row($0) }
  }

  private func warning(_ key: String) -> String? {
    guard recording, sessions.enabled(key) else { return nil }
    if let error = sessions.readWarning(for: key, recording: recording) { return error }
    guard sessions.scan[key] != "waiting", let minutes = quietMinutes(key) else { return nil }
    let time = Fmt.duration(Double(minutes * 60))
    return L10n.text(zh: "近 24 小时内，使用约 \(time) 未记到对话", en: "No chats recorded during \(time) of use in the past 24 hours")
  }

  private func status(_ key: String) -> String? {
    let last = Fmt.stamp(health?.sessionLastReceived?[key])
    if let last { return L10n.text(zh: "最近入库 \(last)", en: "Last saved \(last)") }
    if !sessions.enabled(key) { return L10n.text(zh: "已关闭", en: "Off") }
    guard installed.contains(key) || sessions.scan[key] != nil || quietMinutes(key) != nil || explainScope else { return nil }
    if !recording { return L10n.recordingPaused }
    if !sessions.scanned(key) { return L10n.text(zh: "尚未扫描", en: "Not scanned yet") }
    if sessions.scan[key] == nil { return L10n.text(zh: "未找到本机会话", en: "No local sessions found") }
    if sessions.scan[key] == "waiting" { return L10n.text(zh: "等待保存", en: "Pending") }
    if let state = sessions.scan[key], ["no_transcript", "unavailable", "unrecognized"].contains(state) {
      return nil
    }
    return health?.sessionLastReceived == nil ? L10n.text(zh: "已找到本机会话", en: "Local sessions found")
      : L10n.text(zh: "已找到会话，尚无记录", en: "Sessions found, none recorded yet")
  }

  @ViewBuilder private func row(_ key: String) -> some View {
    if let tool = AgentTools.session(source: key) {
      let notice = warning(key)
      let detail = status(key)
      HStack(spacing: 12) {
        Button { open(key) } label: {
          HStack(spacing: 12) {
            ServiceIcon(id: tool.id, size: 24)
            toolLabel(tool, key: key, notice: notice)
            Spacer(minLength: 0)
            if let detail {
              Text(detail).foregroundStyle(Palette.muted).multilineTextAlignment(.trailing)
                .font(.system(size: TextSize.caption)).fixedSize(horizontal: false, vertical: true)
            }
          }.contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel([tool.label, notice, detail, L10n.Settings.viewDetails].compactMap { $0 }.joined(separator: L10n.Settings.listSeparator))
        .accessibilityHint(explainScope || tool.id == "t3-code" ? tool.recordingScope : "")
        Toggle(tool.label, isOn: Binding(get: { sessions.enabled(key) }, set: { setEnabled(key, $0) }))
          .labelsHidden().toggleStyle(.switch).accessibilityLabel(L10n.Settings.enableSource(tool.label))
        Button { open(key) } label: {
          PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted).frame(height: 24).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityHidden(true)
      }
      .modifier(SettingsRowHighlight())
      .padding(-SettingsRowHighlight.formInset)
    }
  }

  private func toolLabel(_ tool: AgentTools.Tool, key: String, notice: String?) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(tool.label)
      if explainScope || tool.id == "t3-code" {
        Text(explainScope ? tool.recordingScope : L10n.text(zh: "Claude Code 和 Codex 由各自的开关控制", en: "Claude Code and Codex use their own switches"))
          .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      }
      if let notice {
        Text(notice).font(.system(size: TextSize.caption)).foregroundStyle(Palette.attention)
          .fixedSize(horizontal: false, vertical: true)
      } else if recording, sessions.enabled(key), sessions.scan[key] == "waiting", health?.sessionLastReceived?[key] != nil {
        Text(L10n.text(zh: "有新对话等待保存", en: "New messages pending"))
          .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
      } else if !explainScope, tool.id == "trae" || tool.id == "doubaowork" {
        Text(tool.id == "trae"
          ? L10n.text(zh: "无法记录加密会话", en: "Encrypted chats are unavailable")
          : L10n.text(zh: "仅记录本机缓存中的对话正文", en: "Only locally cached messages are available"))
          .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}
