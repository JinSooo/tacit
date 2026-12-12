import AppKit
import SwiftUI
import CollectorCore

// 新用户不靠命令行也能走完主链路：设置里接入 AI 工具，今天的回顾在没准备好时给出清单。

struct AgentToolState: Decodable, Identifiable, Equatable {
  let id: String
  let label: String
  let installed: Bool
  let connected: Bool
  let partial: Bool

  var shouldConnect: Bool { installed && !connected }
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

struct AgentSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var tools: [AgentToolState]?
  @State private var otherMCP: AgentMCPConfig?
  @State private var busy: String?
  @State private var note: String?
  @State private var error: String?
  @State private var showInstructions = false

  var body: some View {
    SettingsForm {
      Section(L10n.Settings.summaries) {
        if store.canManageBackend {
          SummaryModelRow()
        } else {
          SettingsMessage(text: RemoteBackendSettingsModel.modelsNotice, warning: false)
        }
      }
      Section {
        if !store.canManageBackend {
          SettingsMessage(text: L10n.Settings.agentDirectNotice, warning: false)
          Button(L10n.Settings.openBackendSettings) { store.openBackendSettings() }
        } else if let tools {
          AgentToolRows(tools: tools, busy: busy, connect: { tool in
            Task { await set(tool, tool.shouldConnect) }
          }, showInstructions: { showInstructions = true })
        } else if error == nil {
          ProgressView().frame(maxWidth: .infinity)
        }
        if let note { SettingsMessage(text: note, warning: false) }
        if let error { SettingsMessage(text: error) }
      } header: {
        HStack(spacing: 4) {
          Text(L10n.Settings.connectAITools)
          SettingsHelp(topic: L10n.Settings.connectAITools, text: L10n.Settings.toolsNote)
        }
      }
    }
    .tint(accent)
    .task(id: store.canManageBackend) { if store.canManageBackend { await load() } }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      guard store.canManageBackend, busy == nil else { return }
      Task { await load() }
    }
    .sheet(isPresented: $showInstructions) {
      if let otherMCP { AgentConnectionInstructions(config: otherMCP) }
    }
  }

  func load() async {
    do {
      let settings = try await store.api.agentSettings()
      guard busy == nil else { return }
      tools = settings.tools
      otherMCP = settings.otherMcp
      error = nil
    }
    catch is CancellationError {}
    catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.agentOperationFailed) }
  }

  func set(_ t: AgentToolState, _ on: Bool) async {
    busy = t.id; note = nil; error = nil
    defer { busy = nil }
    do {
      let result = try await store.api.setAgent(t.id, connected: on)
      tools = result.tools
      note = result.note.map(L10n.Settings.agentNote).flatMap { $0.isEmpty ? nil : $0 }
    } catch { self.error = L10n.Settings.agentConnectionError(error, tool: t.label, connecting: on) }
  }
}

/// AI › 整理用的模型：写提供商；整理出错、要用户处理时写一句原因。
struct SummaryModelRow: View {
  @Environment(ViewerStore.self) private var store
  @State private var info: ModelSettingsInfo?
  @State private var health: DistillHealth?

  var body: some View {
    SettingsLinkRow(title: L10n.Settings.summaryModelRow, value: provider, message: problem) {
      store.path.append(.settings(.models))
    }
    .task(id: store.path.count) {
      while !Task.isCancelled {
        if let latest = try? await store.api.modelSettings() { info = latest }
        if let latest = try? await store.api.distillHealth() { health = latest }
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }

  private var provider: String? {
    guard let info else { return nil }
    var names: [String] = []
    for tier in ModelSettingsView.tiers {
      guard let id = info.tiers[tier]?.provider, !id.isEmpty else { continue }
      let name = L10n.Settings.providerName(id, fallback: info.providers.first { $0.id == id }?.label ?? id)
      if !names.contains(name) { names.append(name) }
    }
    return names.isEmpty ? nil : names.joined(separator: L10n.listSeparator)
  }

  private var problem: String? {
    if info?.configError != nil { return store.isRemoteBackend ? L10n.Settings.remoteModelRequired : L10n.Settings.invalidModelSettings }
    if case .failing(let reason)? = health?.state { return L10n.Settings.modelFailure(reason, fallback: L10n.Settings.summaryFailure) }
    return nil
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
    ForEach(Self.listed(tools), content: row)
    SettingsRow(L10n.Settings.otherAgentTools) {
      Button(L10n.Settings.agentInstructions, action: showInstructions)
        .accessibilityLabel(L10n.Settings.otherAgentInstructionsTitle)
    }
  }

  private func row(_ tool: AgentToolState) -> some View {
    SettingsRow(tool.label) {
      HStack(spacing: 8) {
        // 连好了不写“已连接”：右边的“断开”已经说明了（docs/ui.md 第 5 节）。只有出问题才写。
        if !tool.connected, tool.partial {
          Text(L10n.Settings.toolPartiallyConnected)
            .foregroundStyle(Palette.attention)
        }
        Button(connectionAction(tool)) { connect(tool) }
          .disabled(busy != nil)
      }
    }
  }

  private func connectionAction(_ tool: AgentToolState) -> String {
    if busy == tool.id { return tool.shouldConnect ? L10n.Settings.connecting : L10n.Settings.disconnecting }
    return tool.shouldConnect ? L10n.Settings.connect : L10n.Settings.disconnect
  }
}

struct AgentConnectionInstructions: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.dismiss) private var dismiss
  let config: AgentMCPConfig

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.Settings.otherAgentInstructionsTitle)
        .font(.system(size: TextSize.title, weight: .semibold))
        .accessibilityAddTraits(.isHeader)
      ViewThatFits(in: .vertical) {
        snippets
        ScrollView { snippets }
      }
      HStack(spacing: 12) {
        Text(L10n.Settings.reopenOtherAgent).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
        Spacer()
        Button(L10n.Settings.close) { dismiss() }.keyboardShortcut(.cancelAction)
      }
    }
    .font(.system(size: TextSize.body))
    .padding(24)
    .frame(width: 560)
    .frame(maxHeight: 600)
    .tint(accent)
  }

  private var snippets: some View {
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .top, spacing: 12) {
          Text(L10n.Settings.otherAgentMCPInstructions)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
          AgentCopyButton(code: config.json)
            .accessibilityHint(L10n.Settings.otherAgentMCPInstructions)
        }
        codeText(config.json)
          .padding(12)
          .background(Palette.fill, in: RoundedRectangle(cornerRadius: Radius.control))
      }
      VStack(alignment: .leading, spacing: 8) {
        Text(L10n.Settings.otherAgentCommandInstructions).fixedSize(horizontal: false, vertical: true)
        VStack(alignment: .leading, spacing: 8) {
          commandRow(L10n.Settings.agentCommand, config.command)
          commandRow(L10n.Settings.agentArguments, config.arguments)
        }
        .padding(12)
        .background(Palette.fill, in: RoundedRectangle(cornerRadius: Radius.control))
      }
    }
  }

  private func commandRow(_ label: String, _ value: String) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Text(label).foregroundStyle(Palette.muted).frame(width: 64, alignment: .leading)
      codeText(value)
      AgentCopyButton(code: value).accessibilityHint(label)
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
  @State private var copied = false
  @State private var copyCount = 0

  var body: some View {
    Button(copied ? L10n.Settings.copied : L10n.Settings.copy) {
      NSPasteboard.general.clearContents()
      copied = NSPasteboard.general.setString(code, forType: .string)
      copyCount += 1
    }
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
  /// 页首有待确认时让位：只剩等第一次整理、没有要你做的事时不占那一行。
  var yields = false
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
    TimelineSetup.missingPermissions(in: store.capture.sources)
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

  /// 页首只留一个提示位（2026-12-11 用户确认）：要你动手的准备步骤最先，然后是待确认，
  /// 然后是“只剩等第一次整理”这一句，最后才是 AI 第一次来查。
  enum Slot: Equatable { case none, needsYou, waiting }

  static func slot(backend: AppSetup.ChecklistStep?, backendChecked: Bool, missingPermissions: Bool,
                   health: DistillHealth?, modelMissing: Bool) -> Slot {
    if (backend != nil && backendChecked) || missingPermissions || modelMissing { return .needsYou }
    switch health?.state {
    case .failing: return .needsYou
    case .waiting: return backend == nil && backendChecked ? .waiting : .none
    case .working, nil: return .none
    }
  }

  private var slot: Slot {
    Self.slot(backend: backend, backendChecked: backendChecked, missingPermissions: !permissions.required.isEmpty,
              health: health, modelMissing: modelMissing)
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
      if waiting && yields {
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
            VStack(alignment: .leading, spacing: 0) { steps }.transition(.reveal)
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
    .onChange(of: waiting && yields) { _, hidden in if hidden { inViewport = false } }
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

  init(done: Bool) {
    self.done = done
    _fill = State(initialValue: done ? 1 : 0)
    _stroke = State(initialValue: done ? 1 : 0)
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
    }
    .frame(width: 14, height: 14)
    .accessibilityHidden(true)
    .onMomentViewportChange { inViewport = $0 }
    .onChange(of: done, initial: true) { old, new in
      let animate = !old && new && inViewport && store.showsTimelineForMoments && WindowVisibility.visible
        && !reduced
      Motion.animate(animate ? Motion.setupCheckFill : nil) { fill = new ? 1 : 0 }
      Motion.animate(animate ? Motion.setupCheckStroke : nil) { stroke = new ? 1 : 0 }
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
    guard let app, !busy, let folder = await IncrementalBackup.pickFolder() else { return }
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
