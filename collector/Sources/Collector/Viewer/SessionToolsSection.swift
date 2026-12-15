import AppKit
import SwiftUI
import CollectorCore

extension SessionCapture {
  var readFailureHint: String? {
    let names = AgentTools.sessionSources.compactMap { source -> String? in
      guard enabled(source), let state = scan?[source], ["unrecognized", "unavailable", "no_transcript"].contains(state) else { return nil }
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
  let source: DataSourceStatus
  let paused: Bool

  var body: some View {
    SessionToolRows(sessions: store.capture.sessionCapture, health: health, installed: installed,
                    recording: source.enabled && !paused) { key, on in
      store.perform(.setSessionEnabled(key, on))
    }
    .tint(accent)
    .task(id: source.lastRun) {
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
  let setEnabled: (String, Bool) -> Void
  @State private var expanded = false

  private func quietMinutes(_ key: String) -> Int? {
    health?.issues.first { $0.kind == "quiet_source" && $0.source == key }?.foregroundMinutes
  }

  private func isKnown(_ key: String) -> Bool {
    installed.contains(key) || sessions.scan?[key] != nil || health?.sessionLastReceived?[key] != nil
      || quietMinutes(key) != nil || !sessions.enabled(key)
  }

  var body: some View {
    let known = AgentTools.sessionSources.filter(isKnown)
    let others = AgentTools.sessionSources.filter { !isKnown($0) }
    Section(L10n.text(zh: "这台 Mac 上的工具", en: "Tools on this Mac")) {
      if known.isEmpty {
        Text(sessions.scan == nil ? L10n.text(zh: "尚未扫描", en: "Not scanned yet")
             : L10n.text(zh: "未找到本机会话", en: "No local sessions found")).foregroundStyle(Palette.muted)
      }
      ForEach(known, id: \.self) { row($0) }
    }
    if !others.isEmpty {
      Section {
        DisclosureGroup(isExpanded: $expanded) {
          ForEach(others, id: \.self) { row($0, other: true) }
        } label: {
          Text(L10n.text(zh: "其他支持的工具（\(others.count)）", en: "Other supported tools (\(others.count))"))
        }
      }
    }
  }

  private func warning(_ key: String) -> String? {
    guard recording, sessions.enabled(key) else { return nil }
    switch sessions.scan?[key] {
    case "no_transcript": return L10n.text(zh: "本机没有可读取的对话正文", en: "No readable local transcript")
    case "unrecognized": return L10n.text(zh: "无法识别最近的会话格式", en: "Recent session format not recognized")
    case "unavailable": return L10n.text(zh: "暂时无法读取会话", en: "Sessions temporarily unavailable")
    case "waiting": return nil
    default:
      guard let minutes = quietMinutes(key) else { return nil }
      let time = Fmt.duration(Double(minutes * 60))
      return L10n.text(zh: "近 24 小时内，使用约 \(time) 未记到对话", en: "No chats recorded during \(time) of use in the past 24 hours")
    }
  }

  private func status(_ key: String) -> String {
    let last = Fmt.stamp(health?.sessionLastReceived?[key])
    if let last { return L10n.text(zh: "最近记录 \(last)", en: "Last recorded \(last)") }
    if !sessions.enabled(key) { return L10n.text(zh: "已关闭", en: "Off") }
    if !recording { return L10n.recordingPaused }
    if sessions.scan == nil { return L10n.text(zh: "尚未扫描", en: "Not scanned yet") }
    if sessions.scan?[key] == nil { return L10n.text(zh: "未找到本机会话", en: "No local sessions found") }
    if sessions.scan?[key] == "waiting" { return L10n.text(zh: "等待保存", en: "Pending") }
    if let state = sessions.scan?[key], ["no_transcript", "unavailable", "unrecognized"].contains(state) {
      return L10n.text(zh: "尚无记录", en: "Nothing recorded")
    }
    return health?.sessionLastReceived == nil ? L10n.text(zh: "已找到本机会话", en: "Local sessions found")
      : L10n.text(zh: "已找到会话，尚无记录", en: "Sessions found, none recorded yet")
  }

  @ViewBuilder private func row(_ key: String, other: Bool = false) -> some View {
    if let tool = AgentTools.session(source: key) {
      let notice = warning(key)
      HStack(spacing: 12) {
        SourceGlyph(source: key, size: 22).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
          Text(tool.label)
          if tool.id == "t3-code" {
            Text(L10n.text(zh: "Claude Code 和 Codex 由各自的开关控制", en: "Claude Code and Codex use their own switches"))
              .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
          }
          if let notice {
            Text(notice).font(.system(size: TextSize.caption)).foregroundStyle(Palette.attention)
              .fixedSize(horizontal: false, vertical: true)
          } else if recording, sessions.enabled(key), sessions.scan?[key] == "waiting", health?.sessionLastReceived?[key] != nil {
            Text(L10n.text(zh: "有新对话等待保存", en: "New messages pending"))
              .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
          } else if tool.id == "trae" || tool.id == "doubaowork" {
            Text(tool.id == "trae"
              ? L10n.text(zh: "无法记录加密会话", en: "Encrypted chats are unavailable")
              : L10n.text(zh: "仅记录本机缓存中的对话正文", en: "Only locally cached messages are available"))
              .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
          }
        }
        Spacer(minLength: 0)
        if !other {
          Text(status(key)).foregroundStyle(Palette.muted).multilineTextAlignment(.trailing)
            .fixedSize(horizontal: false, vertical: true)
        }
        Toggle(tool.label, isOn: Binding(get: { sessions.enabled(key) }, set: { setEnabled(key, $0) }))
          .labelsHidden().toggleStyle(.switch).accessibilityLabel(L10n.Settings.enableSource(tool.label))
      }
    }
  }
}
