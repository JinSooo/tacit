import AppKit
import SwiftUI
import Observation
import enum CollectorCore.BackupReminder
import enum CollectorCore.L10n
import enum CollectorCore.TimelineSetup
import enum CollectorCore.UserFacingError
import enum CollectorCore.ViewerTime
import struct CollectorCore.DataSourceStatus
import struct CollectorCore.DistillHealth
import struct CollectorCore.ModelUsageSummary

// 新用户不靠命令行也能走完主链路：设置里接入 AI 工具，今天的回顾在没准备好时给出清单。

struct AgentToolState: Decodable, Identifiable, Equatable {
  let id: String
  let label: String
  let installed: Bool
  let connected: Bool
  let partial: Bool

  struct Query: Decodable, Equatable {
    let at: String
    let ok: Bool
    let returned: Bool
  }
  var latestQuery: Query? = nil
  var shouldConnect: Bool { installed && !connected }
  var includesSkill: Bool { ["codex", "claude-code", "antigravity"].contains(id) }

  var action: String {
    if !installed { return L10n.text(zh: "管理", en: "Manage") }
    return partial ? L10n.text(zh: "修复连接", en: "Repair") : L10n.Settings.connect
  }

  var queryColor: Color { latestQuery?.ok == false ? Palette.attention : Palette.muted }

  var queryStatus: String {
    guard let query = latestQuery else { return L10n.Settings.agentConfigured }
    let when = ViewerTime.parse(query.at).map { " " + Fmt.dateTime($0) } ?? ""
    if !query.ok { return L10n.text(zh: "上次查询失败", en: "Last query failed") + when }
    if query.returned { return L10n.text(zh: "上次读取", en: "Last read") + when }
    return L10n.text(zh: "上次查询", en: "Last query") + when
  }

  var nextStep: String {
    switch id {
    case "claude-desktop": return L10n.text(zh: "完全退出并重新打开 Claude Desktop，再试问一句。", en: "Quit and reopen Claude Desktop, then ask a question.")
    case "antigravity": return L10n.text(zh: "重开 Antigravity，确认启用 Tacit 后再试问一句。", en: "Reopen Antigravity, enable Tacit, then ask a question.")
    default: return L10n.text(zh: "在 \(label) 里新开一个会话，试问一句。", en: "Start a new session in \(label) and try this question.")
    }
  }
}

struct AgentMCPConfig: Codable {
  let command: String
  let args: [String]

  /// 按常见写法排版：command 在 args 前，冒号后一个空格（JSONEncoder 的排序和 " : " 与各家文档示例对不上）。
  var json: String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    let quote = { (value: String) in (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "\"\"" }
    let arguments = args.map { "        " + quote($0) }.joined(separator: ",\n")
    return "{\n  \"mcpServers\": {\n    \"tacit\": {\n      \"command\": \(quote(command)),\n      \"args\": [\n\(arguments)\n      ]\n    }\n  }\n}"
  }

  var arguments: String {
    args.map { argument in
      argument.range(of: #"^[a-zA-Z0-9_./:=-]+$"#, options: .regularExpression) != nil
        ? argument : "'" + argument.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }.joined(separator: " ")
  }
}

struct SetupReadiness {
  let health: DistillHealth
  let tools: [AgentToolState]?

  var unfinishedItems: Set<String> {
    health.state == .working ? [] : ["models"]
  }
}

struct AgentSettingsData: Decodable {
  let tools: [AgentToolState]
  let otherMcp: AgentMCPConfig
}

extension HubAPI {
  func agentSettings() async throws -> AgentSettingsData {
    try await get(AgentSettingsData.self, "/v1/settings/agents")
  }

  func agentTools() async throws -> [AgentToolState] {
    struct R: Decodable { let tools: [AgentToolState] }
    return try await get(R.self, "/v1/settings/agents").tools
  }
  /// 连接要调用 claude / codex 的命令行登记，给足时间。
  func setAgent(_ id: String, connected: Bool) async throws -> (tools: [AgentToolState], note: String?) {
    struct R: Decodable { let tools: [AgentToolState]; let note: String? }
    let r = try await call(R.self, "PUT", "/v1/settings/agents/\(id)", ["connected": connected], timeout: 120)
    return (r.tools, r.note)
  }
  func distillHealth() async throws -> DistillHealth {
    struct R: Decodable { let distill: DistillHealth }
    return try await get(R.self, "/v1/status", device: .init("status.get")).distill
  }
}

// MARK: 设置 → AI

/// A refresh can update query history, but cannot overwrite a connection error or a newer edit.
@MainActor @Observable final class AgentConnections {
  private(set) var tools: [AgentToolState]?
  private(set) var otherMCP: AgentMCPConfig?
  private(set) var busy: String?
  private(set) var loadError: String?
  private(set) var actionError: String?
  private(set) var note: String?
  var selected: AgentToolState?
  private var refresh: UUID?

  func select(_ tool: AgentToolState?) {
    note = nil
    actionError = nil
    selected = tool
  }

  func load(_ fetch: () async throws -> AgentSettingsData) async {
    guard busy == nil else { return }
    let id = UUID()
    refresh = id
    do {
      let settings = try await fetch()
      guard refresh == id, !Task.isCancelled else { return }
      tools = settings.tools
      otherMCP = settings.otherMcp
      loadError = nil
    } catch is CancellationError {} catch {
      guard refresh == id, !Task.isCancelled else { return }
      loadError = UserFacingError.message(for: error, fallback: L10n.Settings.agentOperationFailed)
    }
  }

  func set(_ tool: AgentToolState, _ on: Bool, _ update: () async throws -> (tools: [AgentToolState], note: String?)) async {
    guard busy == nil, selected?.id == tool.id else { return }
    refresh = nil
    busy = tool.id
    note = nil
    actionError = nil
    defer { busy = nil }
    do {
      let result = try await update()
      tools = result.tools.map { item in
        var entry = item
        if entry.latestQuery == nil { entry.latestQuery = tools?.first { $0.id == item.id }?.latestQuery }
        return entry
      }
      loadError = nil
      if !on { select(nil) }
      else { note = result.note.map(L10n.Settings.agentNote).flatMap { $0.isEmpty ? nil : $0 } }
    } catch {
      actionError = L10n.Settings.agentConnectionError(error, tool: tool.label, connecting: on)
    }
  }
}

struct AgentSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var connections = AgentConnections()
  @State private var showInstructions = false
  @State private var showMCP = false

  var body: some View {
    SettingsForm {
      Section(L10n.text(zh: "AI 处理", en: "AI processing")) {
        if store.canManageBackend {
          SummaryModelRow()
          SummaryScheduleLink()
        } else {
          SettingsMessage(text: RemoteBackendSettingsModel.modelsNotice, warning: false)
        }
      }
      Section {
        if !store.canManageBackend {
          SettingsMessage(text: L10n.Settings.agentDirectNotice, warning: false)
          Button(L10n.Settings.openBackendSettings) { store.openBackendSettings() }
        } else if store.isRemoteBackend {
          SettingsMessage(text: L10n.text(zh: "请在保存记录的电脑上打开「设置 → AI → MCP 服务地址」。",
                                           en: "Open Settings → AI → MCP server URL on the computer that stores your records."), warning: false)
        } else if let tools = connections.tools {
          AgentToolRows(tools: tools, busy: connections.busy, connect: { tool in
            connections.select(tool)
          }, showInstructions: { showInstructions = true })
        } else if connections.loadError == nil {
          ProgressView().frame(maxWidth: .infinity)
        }
        if let error = connections.loadError { SettingsMessage(text: error) }
        if store.canManageBackend && !store.isRemoteBackend {
          SettingsLinkRow(title: MCPSettingsSheet.title, icon: "link",
                          value: L10n.text(zh: "本机与其他设备", en: "This computer and other devices")) { showMCP = true }
        }
      } header: {
        AgentToolsHeader()
      }
    }
    .tint(accent)
    .task(id: store.canManageBackend) { if store.canManageBackend { await load() } }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      guard store.canManageBackend, connections.busy == nil else { return }
      Task { await load() }
    }
    .sheet(isPresented: $showMCP) {
      if let binding = store.api.currentBinding, binding.remote == nil, store.canManageBackend {
        MCPSettingsSheet(connections: MCPConnections(api: store.api, binding: binding))
      }
    }
    .sheet(isPresented: $showInstructions) {
      if let otherMCP = connections.otherMCP { AgentConnectionInstructions(config: otherMCP, local: !store.isRemoteBackend) }
    }
    .sheet(item: $connections.selected, onDismiss: { connections.select(nil) }) { entry in
      let tool = connections.tools?.first { $0.id == entry.id } ?? entry
      AgentToolDetail(tool: tool, busy: connections.busy != nil, note: connections.note, error: connections.actionError, set: { on in
        guard store.canManageBackend else { return }
        Task { await connections.set(tool, on) { try await store.api.setAgent(tool.id, connected: on) } }
      }, log: {
        connections.select(nil)
        store.path.append(.settings(.audit))
      })
      .task(id: tool.connected) {
        guard tool.connected else { return }
        while !Task.isCancelled {
          await WindowVisibility.pause(.seconds(10))
          if !Task.isCancelled, connections.busy == nil { await load() }
        }
      }
    }
  }

  private func load() async {
    guard !store.isRemoteBackend else { return }
    await connections.load { try await store.api.agentSettings() }
  }
}

private struct SummaryScheduleLink: View {
  @Environment(ViewerStore.self) private var store
  @State private var usage: ModelUsageSummary?

  var body: some View {
    SettingsLinkRow(title: L10n.Settings.scheduleAndUsage, icon: "clock", value: usage?.todayDescription) {
      store.path.append(.settings(.schedule))
    }
    .task(id: store.path.count) {
      while !Task.isCancelled, store.canManageBackend, store.path.isEmpty {
        let latest = try? await store.api.generalSettings()
        guard !Task.isCancelled else { return }
        usage = latest?.modelUsage
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }
}

/// The summary model and tools that can query history are independent.
struct SummaryModelRow: View {
  @Environment(ViewerStore.self) private var store
  @State private var info: ModelSettingsInfo?
  @State private var health: DistillHealth?

  var body: some View {
    Group {
      if let info {
        SummaryModelOverview(info: info, health: health, remote: store.isRemoteBackend, root: (store.controls as? AppDelegate)?.config.dataDir) { store.path.append(.settings($0)) }
      } else {
        SettingsLinkRow(title: L10n.Settings.summaryModelRow, icon: "sparkle") { store.path.append(.settings(.models)) }
      }
    }
    .task(id: store.path.count) {
      while !Task.isCancelled {
        if let latest = try? await store.api.modelSettings() { info = latest }
        if let latest = try? await store.api.distillHealth() { health = latest }
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }
}

struct SummaryModelOverview: View {
  let info: ModelSettingsInfo
  let health: DistillHealth?
  let remote: Bool
  var root: URL? = nil
  let open: (SettingsSubpage) -> Void
  @State private var expanded = false

  private var problem: String? {
    if info.configError != nil { return remote ? L10n.Settings.remoteModelRequired : L10n.Settings.invalidModelSettings }
    if let c = ModelSettingsView.tiers.compactMap({ info.tiers[$0] }).first(where: {
      info.modelKeys != nil && ModelDestination($0) != nil && (info.savedKey($0) == nil || info.savedKey($0)?.set == false)
    }) {
      return L10n.text(zh: "\(info.serviceName(c)) 需要设置密钥", en: "Enter a key for \(info.serviceName(c))")
    }
    if case .failing(let reason)? = health?.state { return L10n.Settings.modelFailure(reason, fallback: L10n.Settings.summaryFailure) }
    return nil
  }

  var body: some View {
    if info.needsModelFileRecovery {
      SettingsMessage(text: L10n.Settings.restoreModelSettings)
    } else if let first = info.tiers["minute"] {
      let tasks = info.tasks(remote: remote)
      let configs = info.editorModels(remote: remote, root: root)
      let services = tasks.compactMap { configs[$0].map(info.serviceName) }
      let names = services.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
      let shared = configs.values.allSatisfy { $0 == first }
      let last = problem == nil ? health?.lastOkAt.flatMap(ViewerTime.parse) : nil
      let subtitle = [shared ? first.model : nil, last.map { L10n.Settings.latestSummary + " " + Fmt.dateTime($0) }]
        .compactMap { $0 }.joined(separator: " · ")
      let change = Button(L10n.text(zh: "更换服务…", en: "Change service…")) { open(.changeModel) }
        .accessibilityLabel(L10n.text(zh: "更换全部任务的服务", en: "Change the service for all tasks")).buttonStyle(.neutral)
      Button { open(.models) } label: {
        HStack(spacing: 14) {
          if names.count > 1 { PhIcon("sliders-horizontal", size: 26).foregroundStyle(Palette.ink) }
          else { ServiceIcon(id: info.preset(first)?.id ?? first.provider, size: 30) }
          VStack(alignment: .leading, spacing: 4) {
            Text(names.joined(separator: L10n.listSeparator)).fontWeight(.medium).foregroundStyle(Palette.ink).lineLimit(1)
            if !subtitle.isEmpty {
              Text(subtitle).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).lineLimit(2)
            }
            if let problem { Text(problem).foregroundStyle(Palette.attention).fixedSize(horizontal: false, vertical: true) }
          }
          Spacer(minLength: 0)
          // 箭头属于整行，排在最后；按钮的位置先空出来，真的那个盖在上面，免得按钮里套按钮。
          if info.modelKeys != nil { change.hidden() }
          PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted)
        }.padding(.vertical, 4)
      }
      .buttonStyle(SettingsRowButtonStyle())
      .overlay(alignment: .trailing) {
        if info.modelKeys != nil { change.padding(.trailing, SettingsRowHighlight.formInset + 28) }
      }
      .padding(-SettingsRowHighlight.formInset)
      Button { Motion.animate { expanded.toggle() } } label: {
        HStack(spacing: 12) {
          SettingsGlyph(name: "sliders-horizontal")
          Text(L10n.text(zh: "按任务设置模型", en: "Models by task")).foregroundStyle(Palette.ink)
          Spacer()
          Text(L10n.count(services.count, one: "%@ task", other: "%@ tasks", zh: "%@ 项任务"))
            .foregroundStyle(Palette.muted)
          DisclosureChevron(expanded: expanded, sideways: true).foregroundStyle(Palette.muted)
        }
      }.buttonStyle(SettingsRowButtonStyle()).padding(-SettingsRowHighlight.formInset)
        .accessibilityValue(expanded ? L10n.Settings.expanded : L10n.Settings.collapsed)
      if expanded {
        ForEach(tasks, id: \.self) { tier in
          if let c = configs[tier] {
            let needsConsent = tier == "vision" && root.flatMap { VisionModel.selected($0, options: VisualOptions()) } == nil
            SettingsLinkRow(title: L10n.Settings.tierName(tier, fallback: info.tierInfo[tier]?.label ?? tier),
                            value: info.serviceName(c) + " · " + c.model + (needsConsent ? L10n.text(zh: " · 待确认", en: " · Pending") : "")) { open(.modelTask(tier)) }
          }
        }
      }
    } else {
      SettingsLinkRow(title: L10n.text(zh: "选择 AI 模型", en: "Choose an AI model"), icon: "sparkle", message: problem) { open(.changeModel) }
      Note(L10n.text(zh: "不设置也可以记录、搜索和查看原文。", en: "Recording, search, and original records work without a model."))
    }
  }
}

struct AgentToolsHeader: View {
  var body: some View {
    HStack(spacing: 4) {
      Text(L10n.text(zh: "用 AI 工具查记录", en: "Query records with AI tools"))
      SettingsHelp(topic: L10n.Settings.connectAITools, text: L10n.Settings.toolsNote)
    }
  }
}

struct AgentToolRows: View {
  let tools: [AgentToolState]
  let busy: String?
  let connect: (AgentToolState) -> Void
  let showInstructions: () -> Void

  /// 没装、没接、也没接一半的工具不列，其他工具走“接入方法”。
  static func listed(_ tools: [AgentToolState]) -> [AgentToolState] {
    tools.filter { $0.installed || $0.connected || $0.partial }
  }

  var body: some View {
    ForEach(Self.listed(tools)) { tool in
      Button { connect(tool) } label: {
        HStack(spacing: 12) {
          ServiceIcon(id: tool.id)
          Text(tool.label).foregroundStyle(Palette.ink)
          Spacer(minLength: 12)
          if busy == tool.id { ProgressView().controlSize(.small) }
          else if tool.connected {
            Text(tool.queryStatus).foregroundStyle(tool.queryColor)
              .lineLimit(1).help(tool.queryStatus)
            PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted)
          } else {
            Text(tool.action).foregroundStyle(tool.partial ? Palette.attention : Palette.ink)
              .padding(.horizontal, 12).frame(minHeight: 24).background(Palette.fill, in: .rect(cornerRadius: Radius.control))
          }
        }
      }
      .buttonStyle(SettingsRowButtonStyle()).padding(-SettingsRowHighlight.formInset).disabled(busy != nil)
    }
    Button(action: showInstructions) {
      HStack(spacing: 12) {
        PhIcon("plus", size: 18).frame(width: 22)
        Text(L10n.Settings.otherAgentTools)
        Spacer()
        PhIcon("caret-right", size: 14).foregroundStyle(Palette.muted)
      }.foregroundStyle(Palette.ink)
    }
    .buttonStyle(SettingsRowButtonStyle()).padding(-SettingsRowHighlight.formInset)
    .accessibilityLabel(L10n.Settings.otherAgentInstructionsTitle)
  }
}

private struct AgentAccessNote: View {
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(L10n.text(zh: "可查询非私密记录，也能按你说的追加记录、标完成、改项目名、暂停记录。不能改写或删除已有记录。",
                     en: "Can search non-private records. When you ask, it can add entries, finish tasks, rename projects, or pause recording. Cannot rewrite or delete existing records."))
      Text(L10n.text(zh: "查到的内容可能发给这个工具使用的模型服务商。", en: "Results may be sent to the tool’s model provider."))
        .foregroundStyle(Palette.muted)
    }.fixedSize(horizontal: false, vertical: true)
  }
}

struct AgentToolDetail: View {
  @Environment(\.dismiss) private var dismiss
  let tool: AgentToolState
  let busy: Bool
  let note: String?
  let error: String?
  let set: (Bool) -> Void
  let log: () -> Void
  @State private var confirm = false

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      HStack(spacing: 12) {
        ServiceIcon(id: tool.id, size: 32)
        VStack(alignment: .leading, spacing: 4) {
          Text(tool.label).font(.system(size: TextSize.title, weight: .semibold))
          if tool.connected { Text(tool.queryStatus).foregroundStyle(tool.queryColor) }
          else if tool.partial { Text(L10n.Settings.toolPartiallyConnected).foregroundStyle(Palette.attention) }
        }
        Spacer()
        if tool.connected { Button(L10n.Settings.whatAIHasRead, action: log).buttonStyle(.neutral) }
      }
      if tool.connected {
        Text(tool.nextStep).fixedSize(horizontal: false, vertical: true)
        let question = L10n.text(zh: "请用 Tacit 查一下我今天做了什么，附上原文出处。", en: "Use Tacit to check what I did today and cite the original records.")
        HStack(spacing: 12) {
          Text(question).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          Spacer()
          AgentCopyButton(code: question)
        }.padding(14).settingsGroup()
      } else {
        if tool.installed {
          Text(tool.includesSkill ? L10n.text(zh: "添加 Tacit 的 MCP 连接和配套技能。", en: "Add the Tacit MCP connection and skill.")
               : L10n.text(zh: "添加 Tacit 的 MCP 连接。", en: "Add the Tacit MCP connection."))
        }
        AgentAccessNote()
      }
      if let note { SettingsMessage(text: note, warning: false) }
      if let error { SettingsMessage(text: error) }
      HStack {
        if tool.connected || tool.partial {
          Button(L10n.Settings.disconnect, role: .destructive) { confirm = true }.buttonStyle(.neutral)
        }
        Spacer()
        if busy { ProgressView().controlSize(.small) }
        Button(tool.connected ? L10n.Settings.close : L10n.Settings.cancel) { dismiss() }
          .buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        if tool.shouldConnect {
          Button(tool.action) { set(true) }.buttonStyle(.accent).keyboardShortcut(.defaultAction)
        }
      }.disabled(busy)
    }
    .onChange(of: tool.connected || tool.partial) { before, after in if before && !after { dismiss() } }
    .padding(24).frame(width: 500).fixedSize(horizontal: false, vertical: true).background(Palette.paper)
    .interactiveDismissDisabled(busy)
    .confirmationDialog(L10n.text(zh: "断开与 \(tool.label) 的连接？", en: "Disconnect \(tool.label)?"), isPresented: $confirm) {
      Button(L10n.Settings.disconnect, role: .destructive) { set(false) }
      Button(L10n.Settings.cancel, role: .cancel) {}
    } message: {
      Text(L10n.text(zh: "重开工具后生效。已有记录和读取历史都会保留。", en: "Reopen the tool to apply this. Your records and read history are kept."))
    }
  }
}

/// Only hand off the local, bundled runtime. An arbitrary MCP command supplied by a remote
/// backend or copied from another machine must never be launched by an install link.
enum AgentInstaller: CaseIterable {
  case trae, vscode

  var title: String { self == .trae ? L10n.text(zh: "TRAE 中国版", en: "TRAE China") : "VS Code" }

  func link(_ config: AgentMCPConfig, bundle: URL) -> URL? {
    guard bundle.pathExtension == "app", config.command == bundle.appendingPathComponent("Contents/Helpers/Tacit").path,
          config.args == ["--config=/dev/null", "--no-env-file",
                          bundle.appendingPathComponent("Contents/Resources/runtime/hub/src/cli.ts").path, "mcp", "--tool", "mcp"]
    else { return nil }
    let allowed = CharacterSet.alphanumerics.union(.init(charactersIn: "-._~"))
    var object: [String: Any] = ["command": config.command, "args": config.args]
    if self == .vscode { object["name"] = "tacit" }
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) else { return nil }
    let value = self == .trae ? data.base64EncodedString() : String(decoding: data, as: UTF8.self)
    guard let encoded = value.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
    switch self {
    case .trae: return URL(string: "trae-cn://trae.ai-ide/mcp-import?type=stdio&name=tacit&config=" + encoded)
    case .vscode: return URL(string: "vscode:mcp/install?" + encoded)
    }
  }
}

struct AgentConnectionInstructions: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.dismiss) private var dismiss
  let config: AgentMCPConfig
  var local = false
  var bundleURL = Bundle.main.bundleURL
  @State private var separate = false
  @State private var message: String?

  private var installers: [AgentInstaller] {
    guard local else { return [] }
    return AgentInstaller.allCases.filter { $0.link(config, bundle: bundleURL) != nil }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        Text(L10n.Settings.otherAgentInstructionsTitle)
          .font(.system(size: TextSize.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
        Spacer()
        Button(L10n.Settings.close) { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.neutral)
      }
      ViewThatFits(in: .vertical) {
        snippets
        ScrollView { snippets }
      }
    }
    .font(.system(size: TextSize.body))
    .padding(24).frame(width: 564).frame(maxHeight: 628)
    .background(Palette.paper).tint(accent)
  }

  private func open(_ installer: AgentInstaller) {
    guard local, let link = installer.link(config, bundle: bundleURL) else { return }
    let opened = NSWorkspace.shared.urlForApplication(toOpen: link) != nil && NSWorkspace.shared.open(link)
    message = opened
      ? L10n.text(zh: "在 \(installer.title) 里核对并确认添加，再新开一个会话试问。", en: "Review and confirm in \(installer.title), then try a new chat.")
      : L10n.text(zh: "打不开 \(installer.title)，可以用下面的配置手动添加。", en: "Could not open \(installer.title). Add the configuration below manually.")
  }

  private var snippets: some View {
    VStack(alignment: .leading, spacing: 16) {
      AgentAccessNote()
      if !installers.isEmpty {
        HStack(spacing: 12) {
          ForEach(installers, id: \.self) { installer in
            Button(L10n.text(zh: "在 \(installer.title) 中打开", en: "Open in \(installer.title)")) { open(installer) }
              .buttonStyle(.neutral)
          }
        }
        if let message { Note(message) }
      }
      Picker(L10n.Settings.agentInstructions, selection: $separate) {
        Text("MCP JSON").tag(false)
        Text(L10n.text(zh: "命令和参数", en: "Command and arguments")).tag(true)
      }.viewerSegments().labelsHidden()
      if separate {
        VStack(alignment: .leading, spacing: 10) {
          commandRow(L10n.Settings.agentCommand, config.command)
          commandRow(L10n.Settings.agentArguments, config.arguments)
        }.padding(12).settingsGroup()
      } else {
        HStack(alignment: .top, spacing: 12) {
          codeText(config.json)
          AgentCopyButton(code: config.json, field: "MCP JSON")
        }.padding(12).settingsGroup()
      }
      Note(L10n.Settings.reopenOtherAgent)
    }
  }

  private func commandRow(_ label: String, _ value: String) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Text(label).foregroundStyle(Palette.muted).frame(width: 64, alignment: .leading)
      codeText(value)
      AgentCopyButton(code: value, field: label)
    }
  }

  private func codeText(_ value: String) -> some View {
    Text(verbatim: value).font(.system(size: TextSize.meta, design: .monospaced))
      .textSelection(.enabled)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

private struct AgentCopyButton: View {
  let code: String
  var field = ""
  @State private var copied = false
  @State private var copyCount = 0

  var body: some View {
    Button(copied ? L10n.Settings.copied : L10n.Settings.copy) {
      NSPasteboard.general.clearContents()
      copied = NSPasteboard.general.setString(code, forType: .string)
      copyCount += 1
    }
    .accessibilityLabel((copied ? L10n.Settings.copied : L10n.Settings.copy) + " " + field)
    .task(id: copyCount) {
      guard copied else { return }
      try? await Task.sleep(for: .seconds(1.5))
      if !Task.isCancelled { copied = false }
    }
  }
}

// MARK: 回顾 → 准备清单

struct SetupChecklist: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let backend: AppSetup.ChecklistStep?
  let backendChecked: Bool
  let readiness: SetupReadiness?
  let minuteModel: ModelTierConfig?
  let slot: Slot
  /// “准备好了”正在亮时为真，页首同一格的其他提示先等它收起。
  var playing: Binding<Bool>? = nil
  @Environment(ViewerStore.self) private var store
  @AppStorage("setupChecklist.collapsedWith") private var collapsedWith = ""
  @State private var retrying = false
  @State private var retryError: String?
  @State private var testing = false
  @State private var testResult: (ok: Bool, text: String)?
  @State private var inViewport = false
  @State private var sawUnfinished = false
  @State private var hadUnfinished = false
  @State private var phase = Phase.checklist
  @State private var retiringSteps = Steps()

  private enum Phase { case checklist, pending, checking, ready }

  private struct Steps: Equatable {
    var backend: AppSetup.ChecklistStep? = nil
    var required: [DataSourceStatus] = []
    var optionalSafari: DataSourceStatus? = nil
  }

  private struct Moment: Equatable {
    let day: Date?
    let unfinished: Set<String>
    let resolved: Bool
    let onPage: Bool
    let windowVisible: Bool
    let inViewport: Bool
    let expanded: Bool
  }

  private var permissions: (required: [DataSourceStatus], optionalSafari: DataSourceStatus?) {
    store.displayedPermissions
  }

  private var health: DistillHealth? { readiness?.health }
  private var tools: [AgentToolState]? { readiness?.tools }

  private var unfinished: Set<String> {
    var items = Set(permissions.required.map { "permission." + ($0.permissionName ?? $0.id) })
    if backend != nil, backendChecked { items.insert("backend") }
    items.formUnion(readiness?.unfinishedItems ?? [])
    return items
  }

  private var remembered: Set<String> {
    Set(collapsedWith.split(separator: "|").map(String.init)).subtracting(["tools"])
  }

  private var completed: Set<String> {
    var items = Set(remembered.filter { $0.hasPrefix("permission.") && !unfinished.contains($0) })
    if backendChecked, backend == nil { items.insert("backend") }
    if health?.state == .working { items.insert("models") }
    return items
  }

  private var modelMissing: Bool {
    Self.modelMissing(health: health, remote: store.isRemoteBackend, minuteModel: minuteModel, tools: tools)
  }

  /// 选了靠命令行工具整理、那个工具却没装：要你去换模型。
  static func modelMissing(health: DistillHealth?, remote: Bool, minuteModel: ModelTierConfig?, tools: [AgentToolState]?) -> Bool {
    guard health?.lastOkAt == nil, !remote, let provider = minuteModel?.provider, let tools else { return false }
    let tool = provider == "claude-cli" ? "claude-code" : provider == "codex-cli" ? "codex" : nil
    guard let tool else { return false }
    return tools.contains { $0.id == tool && !$0.installed }
  }

  enum Slot: Equatable { case none, needsYou, pending, configureModel, waiting }

  static func slot(backend: AppSetup.ChecklistStep?, backendChecked: Bool, missingPermissions: Bool,
                   health: DistillHealth?, modelMissing: Bool, hasPending: Bool = false) -> Slot {
    if (backend != nil && backendChecked) || missingPermissions { return .needsYou }
    // 缺默认命令行工具时，第一次整理报的 cli_missing 仍是同一个配置提示。
    if let health, case .failing = health.state, !(modelMissing && health.missingCLI) { return .needsYou }
    if hasPending && backend == nil { return .pending }
    if modelMissing { return .configureModel }
    if health?.state == .waiting && backend == nil && backendChecked { return .waiting }
    return .none
  }

  var body: some View {
    let unfinished = unfinished
    // 只剩等第一次整理时没有要你做的事：整张清单收成一句，不展开、不放按钮。
    let waiting = slot == .waiting && phase == .checklist
    let expanded = !waiting && (!backendChecked || TimelineSetup.isExpanded(unfinished: unfinished, collapsedWith: remembered))
    let resolved = backendChecked && backend == nil && health != nil
    let moment = Moment(day: store.reviewDay, unfinished: unfinished, resolved: resolved,
                        onPage: store.showsTimelineForMoments, windowVisible: store.momentWindowVisible,
                        inViewport: inViewport, expanded: expanded)
    let permissions = permissions
    let currentSteps = Steps(backend: backend, required: permissions.required, optionalSafari: permissions.optionalSafari)
    Group {
      if slot == .pending {
        EmptyView()
      } else if backend != nil || !unfinished.isEmpty || phase != .checklist || (sawUnfinished && hadUnfinished) {
        VStack(alignment: .leading, spacing: 0) {
          ZStack(alignment: .leading) {
            if waiting {
              waitingLine
            } else {
              Button {
                Motion.animate { collapsedWith = expanded ? unfinished.sorted().joined(separator: "|") : "" }
              } label: {
                HStack(spacing: 8) {
                  PhIcon("check-circle", size: 14)
                  Text(L10n.Settings.setupChecklist)
                  Spacer()
                  DisclosureChevron(expanded: expanded, sideways: true)
                }
                .padding(.vertical, 4)
                .contentShape(Rectangle())
              }
              .disabled(!backendChecked || phase != .checklist)
              .buttonStyle(.accentLink).font(.system(size: TextSize.body))
              .accessibilityValue(expanded ? L10n.Settings.expanded : L10n.Settings.collapsed)
              .opacity(phase == .ready ? 0 : 1)
              .accessibilityHidden(phase == .ready)
            }
            if phase == .ready {
              HStack(spacing: 8) {
                EnsoMark(size: 15, duration: Motion.setupInkDuration, delay: Motion.setupReadyDelay)
                Text(L10n.Settings.setupComplete).font(.system(size: TextSize.body)).foregroundStyle(Palette.ink)
              }
              .transition(.opacity.animation(Motion.standard?.delay(Motion.setupReadyDelay)))
            }
          }
          .onMomentViewportChange { inViewport = $0; noteSeen(inViewport: $0) }
          if (phase == .checklist && !waiting && (expanded || (hadUnfinished && remembered.isEmpty))) || phase == .checking {
            // 没指定样式的按钮在 macOS 26 上是主题色玻璃，旧系统上补成同样的主题色浅底。
            VStack(alignment: .leading, spacing: 0) { steps }.preGlassButtonStyle(SoftAccentButtonStyle()).transition(.unfold)
          }
        }
        .transition(.notice)
      }
    }
    .onChange(of: currentSteps) { old, new in
      guard moment.onPage, moment.windowVisible, WindowVisibility.visible, !reduceMotion, !Motion.reduced else { return }
      let liveIDs = Set(new.required.map(\.id))
      let granted = Set(store.capture.sources.filter(\.permission.satisfied).map(\.id))
      retiringSteps = Steps(
        backend: new.backend == nil && backendChecked ? old.backend ?? retiringSteps.backend : nil,
        required: (retiringSteps.required + old.required).filter { granted.contains($0.id) && !liveIDs.contains($0.id) },
        optionalSafari: new.optionalSafari == nil && granted.contains("browser") ? old.optionalSafari ?? retiringSteps.optionalSafari : nil
      )
    }
    .task(id: retiringSteps) {
      guard retiringSteps != Steps() else { return }
      do { try await Task.sleep(for: Motion.setupChecksHold) } catch { return }
      Motion.animate(inViewport && WindowVisibility.visible ? Motion.standard : nil) { retiringSteps = Steps() }
    }
    .onChange(of: moment, initial: true) { old, new in
      if old.day != new.day || !new.onPage {
        hadUnfinished = new.onPage && !new.unfinished.isEmpty
        sawUnfinished = hadUnfinished && new.windowVisible && new.inViewport
        phase = .checklist
        retiringSteps = Steps()
        return
      }
      if !new.unfinished.isEmpty {
        hadUnfinished = true
        if new.windowVisible && new.inViewport { sawUnfinished = true }
        phase = .checklist
        return
      }
      if new.resolved && hadUnfinished {
        hadUnfinished = false
        let looking = new.windowVisible && WindowVisibility.visible && new.inViewport
        if sawUnfinished || looking {
          if !new.windowVisible || !WindowVisibility.visible { phase = .pending }
          else if new.inViewport {
            let showsCheck = (old.windowVisible || sawUnfinished) && old.expanded && !reduceMotion && !Motion.reduced
            Motion.animate { phase = showsCheck ? .checking : .ready }
          }
        }
      } else if new.windowVisible && phase == .pending {
        Motion.animate { phase = new.inViewport ? .ready : .checklist }
      } else if (!new.windowVisible || !new.inViewport) && (phase == .checking || phase == .ready) {
        phase = .checklist
      }
    }
    .task(id: phase) {
      switch phase {
      case .checking:
        do { try await Task.sleep(for: Motion.setupChecksHold) } catch { return }
        Motion.animate { phase = .ready }
      case .ready:
        do { try await Task.sleep(for: Motion.setupReadyHold) } catch { return }
        Motion.animate { phase = .checklist }
      case .checklist, .pending:
        break
      }
    }
    .onChange(of: reduceMotion) { _, reduced in
      if reduced && phase == .checking { phase = .ready }
    }
    .onChange(of: phase == .checking || phase == .ready, initial: true) { _, on in playing?.wrappedValue = on }
    .onDisappear { playing?.wrappedValue = false }
    .onReceive(NotificationCenter.default.publisher(for: NSWindow.didChangeOcclusionStateNotification)
      .receive(on: DispatchQueue.main)) { _ in noteSeen() }
    .onChange(of: [unfinished, completed], initial: true) {
      collapsedWith = TimelineSetup.rememberedCollapse(unfinished: unfinished, completed: completed, collapsedWith: remembered)
        .sorted().joined(separator: "|")
    }
    .onChange(of: slot == .pending) { _, hidden in if hidden { inViewport = false } }
    .onChange(of: minuteModel) { testResult = nil }
    .onChange(of: backend) { retryError = nil }
  }

  /// The unfinished list counts as seen once it is on screen in a visible window. The viewport and occlusion
  /// callbacks call this directly: while a window is first displayed, SwiftUI can skip `onChange(of: moment)`.
  private func noteSeen(inViewport visible: Bool? = nil) {
    guard visible ?? inViewport, !unfinished.isEmpty, store.showsTimelineForMoments, WindowVisibility.visible else { return }
    hadUnfinished = true
    sawUnfinished = true
  }

  @ViewBuilder private var steps: some View {
    let permissions = permissions
    let required = permissions.required + retiringSteps.required
    if let backend = backend ?? retiringSteps.backend {
      let done = self.backend == nil
      switch backend {
      case .preparing:
        step(done: done, title: L10n.Settings.preparingBackend, detail: nil) { EmptyView() }
      case .failed(let message):
        if retrying {
          step(done: false, title: L10n.Settings.preparingBackend, detail: nil) { EmptyView() }
        } else {
          step(done: done, title: L10n.Settings.backgroundService, detail: retryError ?? message) {
            VStack(alignment: .trailing, spacing: 4) {
              Button(L10n.Settings.prepareAgain) {
                store.noteDiagnosticButton(.retry)
                Task { await retry() }
              }
              OpenLogsButton().buttonStyle(.accentLink).font(.system(size: TextSize.meta))
            }.fixedSize()
          }
        }
      }
    }
    if required.isEmpty {
      step(done: true, title: L10n.Settings.grantSystemPermissions, detail: nil) { EmptyView() }
    }
    ForEach(store.capture.sources.compactMap { current in required.first { $0.id == current.id } }) { source in
      let hint = source.id == "audio" ? L10n.text(
        zh: "请先告知对方，面对面聊天录下后，在时间线确认你的声音，就能查看转写。",
        en: "Tell people before recording. For in-person conversations, confirm your voice on the timeline to see your transcript."
      ) : nil
      step(done: !permissions.required.contains { $0.id == source.id }, title: L10n.permission(source.permissionName ?? source.title), detail: hint) {
        Button(L10n.Settings.grantPermission) { store.perform(.requestPermission(source.id)) }
      }
    }
    if let safari = permissions.optionalSafari ?? retiringSteps.optionalSafari {
      step(done: permissions.optionalSafari == nil, title: L10n.Settings.optionalFullDiskAccess, detail: L10n.Settings.safariPermissionNote) {
        Button(L10n.Settings.grantPermission) { store.perform(.requestPermission(safari.id)) }
      }
    }
    if let health {
      step(done: health.state == .working, title: L10n.Settings.setupModels, detail: modelDetail(health.state)) {
        modelAction(health.state).fixedSize()
      }
    }
    if offersTools {
      // 连接 AI 工具不算未完成项（docs/rules/settings-ui.md）：不画勾圈，标题用暖灰，和必做的几步分开，不再画分隔线、不写“（可选）”。
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Color.clear.frame(width: 14, height: 1)
        Text(L10n.Settings.connectAITools).font(.system(size: TextSize.body, weight: .medium)).foregroundStyle(Palette.muted)
        Spacer(minLength: 12)
        Button(L10n.Settings.connectEllipsis) { store.showSettings(.ai) }
      }
      .font(.system(size: TextSize.body))
      .padding(.vertical, 8)
    }
  }

  private var offersTools: Bool {
    tools?.contains(where: \.installed) == true && tools?.contains(where: \.connected) == false
  }

  /// 只剩等第一次整理：一句被动的话；装了 AI 工具还没连的，顺手给一个去连的入口。
  private var waitingLine: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      PhIcon("hourglass", size: 14).foregroundStyle(Palette.muted)
      Text(L10n.Settings.firstSummaryNote).foregroundStyle(Palette.muted)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 12)
      if offersTools {
        Button(L10n.Settings.connectAIToolsMeanwhile) { store.showSettings(.ai) }.buttonStyle(.quiet)
      }
    }
    .font(.system(size: TextSize.body))
    .padding(.vertical, 4)
    .accessibilityElement(children: .contain)
  }

  /// 等第一次整理时不放按钮：测试连接不会让整理变快，整理出错时这一步会换成出错的原因（2026-12-11）。
  /// 出错了才给去设置里看和测试连接。
  @ViewBuilder private func modelAction(_ state: DistillHealth.State) -> some View {
    if modelMissing {
      Button(L10n.Settings.openModelSettings) { store.openModelSettings() }
    } else if state == .waiting, testResult == nil {
      EmptyView()
    } else {
      let model = store.canManageBackend ? minuteModel : nil
      HStack(spacing: 8) {
        if model == nil || testResult.map({ !$0.ok }) ?? (state != .waiting) {
          Button(L10n.Settings.openModelSettings) { store.openModelSettings() }
        }
        if let model, testResult?.ok != true {
          Button(testing ? L10n.Settings.testing : L10n.Settings.testConnection) {
            store.noteDiagnosticButton(.testModel)
            Task { await testConnection(model) }
          }
            .disabled(testing)
        }
      }
    }
  }

  private func retry() async {
    guard !retrying, let delegate = store.controls as? AppDelegate else { return }
    retrying = true
    retryError = nil
    defer { retrying = false }
    do { try await delegate.prepareBackendAgain() }
    catch { retryError = UserFacingError.message(for: error, fallback: L10n.Settings.setupFailure(.unknown)) }
  }

  private func testConnection(_ model: ModelTierConfig) async {
    guard !testing else { return }
    testing = true
    testResult = nil
    defer { testing = false }
    let result: (ok: Bool, text: String)
    do {
      let response = try await store.api.testModel(tier: "minute", config: model)
      result = (response.ok, response.ok ? L10n.Settings.connectionOK : response.error.map { L10n.Settings.modelFailure($0, fallback: L10n.Settings.connectionFailed) } ?? L10n.Settings.connectionFailed)
    } catch {
      result = (false, UserFacingError.message(for: error, fallback: L10n.Settings.connectionFailed))
    }
    if minuteModel == model { testResult = result }
  }


  func modelDetail(_ s: DistillHealth.State) -> String? {
    if modelMissing { return L10n.Settings.summariesNotConfigured }
    if let testResult {
      return testResult.ok && s == .waiting ? testResult.text + L10n.text(zh: "", en: " ") + L10n.Settings.firstSummaryNote : testResult.text
    }
    switch s {
    case .waiting: return L10n.Settings.firstSummaryNote
    case .failing(let reason): return L10n.Settings.modelFailure(reason, fallback: L10n.Settings.summaryFailure)
    case .working: return nil
    }
  }

  func step<Action: View>(done: Bool, title: String, detail: String?, @ViewBuilder action: () -> Action) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      SetupStepCheck(done: done)
        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
      SetupStepLabel(done: done, title: title, detail: detail)
      Spacer(minLength: 12)
      if !done { action().font(.system(size: TextSize.body)) }
    }
    // 各步之间不画线，靠留白分开。
    .padding(.vertical, 8)
    .animation(inViewport && store.showsTimelineForMoments && store.momentWindowVisible ? Motion.standard : nil, value: done)
  }
}

struct SetupStepLabel: View {
  let done: Bool
  let title: String
  let detail: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).font(.system(size: TextSize.body, weight: .medium)).foregroundStyle(done ? Palette.muted : Palette.ink)
      if !done, let detail {
        Text(detail).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityValue(L10n.Settings.setupStepStatus(done))
  }
}

private struct SetupStepCheck: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(ViewerStore.self) private var store
  let done: Bool
  @State private var inViewport = false
  @State private var fill = 0.0
  @State private var stroke = 0.0
  @State private var settled = false

  init(done: Bool) {
    self.done = done
    _fill = State(initialValue: done ? 1 : 0)
    _stroke = State(initialValue: done ? 1 : 0)
    _settled = State(initialValue: done)
  }

  var body: some View {
    let reduced = reduceMotion || Motion.reduced
    let shownFill = reduced ? (done ? 1.0 : 0.0) : fill
    let shownStroke = reduced ? (done ? 1.0 : 0.0) : stroke
    ZStack {
      PhIcon("circle-dashed", size: 14).foregroundStyle(Palette.faint).opacity(1 - shownFill)
      ZStack {
        Circle().fill(accent).frame(width: 12.25, height: 12.25)
        Path { path in
          path.move(to: CGPoint(x: 4.3, y: 7.2))
          path.addLine(to: CGPoint(x: 6.1, y: 9))
          path.addLine(to: CGPoint(x: 9.7, y: 5.2))
        }
        .trim(from: 0, to: shownStroke)
        .stroke(.black, style: StrokeStyle(lineWidth: 1.3, lineCap: .round, lineJoin: .round))
        .blendMode(.destinationOut)
      }
      .compositingGroup()
      .opacity(shownFill)
      .scaleEffect(reduced || settled ? 1 : 0.67)
    }
    .frame(width: 14, height: 14)
    .accessibilityHidden(true)
    .onMomentViewportChange { inViewport = $0 }
    .onChange(of: done, initial: true) { old, new in
      let animate = !old && new && inViewport && store.showsTimelineForMoments && WindowVisibility.visible
        && !reduced
      Motion.animate(animate ? Motion.setupCheckFill : nil) { fill = new ? 1 : 0 }
      Motion.animate(animate ? Motion.setupCheckStroke : nil) { stroke = new ? 1 : 0 }
      Motion.animate(animate ? Motion.confirmation : nil) { settled = new }
    }
  }
}

/// 本机后台记录满 1000 条还没开自动备份时，时间线顶部提一行。
struct BackupReminderLine: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var snoozedUntil: Date?
  @State private var busy = false
  @State private var error: String?

  private var app: AppDelegate? { store.controls as? AppDelegate }
  /// 除了“开没开自动备份”都满足时才去读备份状态（要起一个命令）。
  private var candidate: Bool {
    app != nil && BackupReminder.shows(localBackend: !store.isRemoteBackend, autoBackupOn: false,
                                       records: store.recordsTotal, snoozedUntil: snoozedUntil, now: .now)
  }

  var body: some View {
    let shows = app != nil && BackupReminder.shows(localBackend: !store.isRemoteBackend, autoBackupOn: store.autoBackup?.isOn,
                                                   records: store.recordsTotal, snoozedUntil: snoozedUntil, now: .now)
    Group {
      if shows || busy || error != nil, let records = store.recordsTotal {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            PhIcon("database", size: 14)
            Text(L10n.Settings.recordsNotBackedUp(records))
            Spacer(minLength: 8)
            Button(L10n.Settings.notNow) { snooze() }.buttonStyle(.accentLink).foregroundStyle(Palette.muted).fixedSize()
              .disabled(busy)
            Button(busy ? L10n.Settings.backingUp : L10n.Settings.backUp) { Task { await start() } }
              .buttonStyle(.accentLink).fixedSize().disabled(busy)
          }
          .font(.system(size: TextSize.body))
          .foregroundStyle(accent)
          if let error { SettingsMessage(text: error).font(.system(size: TextSize.meta)) }
        }
        .padding(.vertical, 4)
      }
    }
    .onAppear { snoozedUntil = store.preferences.object(forKey: BackupReminder.snoozeKey) as? Date }
    .task(id: candidate) {
      guard candidate, let app else { return }
      while !Task.isCancelled {
        if let latest = await IncrementalBackup.state(config: app.config) { store.autoBackup = latest }
        await WindowVisibility.pause(.seconds(600))
      }
    }
  }

  private func snooze() {
    let until = BackupReminder.snoozed(from: .now)
    store.preferences.set(until, forKey: BackupReminder.snoozeKey)
    error = nil
    Motion.animate { snoozedUntil = until }
  }

  /// 和备份页同一个选位置面板、同一条开启命令；取消什么都不做。
  private func start() async {
    guard let app, !busy, let folder = await IncrementalBackup.pickFolder(forBackup: true) else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      let status = try await IncrementalBackup.enable(config: app.config, folder: folder)
      store.autoBackup = AutoBackupState(status)
      store.backupKeyHint = true
      store.showSettings(.general, page: .backup)
    } catch {
      self.error = error.localizedDescription
    }
  }
}
