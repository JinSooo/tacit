import AppKit
import CoreText
@testable import CollectorCore
import SwiftUI
import Testing
@testable import Collector

private let config = AgentMCPConfig(
  command: "/Applications/Tacit.app/Contents/Helpers/Tacit",
  args: ["--config=/dev/null", "--no-env-file", "/Users/sample/Library/Application Support/Tacit/runtime/hub/src/cli.ts", "mcp", "--tool", "mcp"]
)

@Test func genericAgentInstructionsUseThePathsReturnedByTheHub() throws {
  let payload = """
    {
      "tools": [],
      "other_mcp": {
        "command": "/Applications/Tacit.app/Contents/Helpers/Tacit",
        "args": ["--config=/dev/null", "--no-env-file", "/Users/sample/Library/Application Support/Tacit/runtime/hub/src/cli.ts", "mcp", "--tool", "mcp"]
      }
    }
    """
  let model = try HubJSON.decoder().decode(AgentSettingsData.self, from: Data(payload.utf8))
  let decoded = try JSONDecoder().decode([String: [String: AgentMCPConfig]].self, from: Data(model.otherMcp.json.utf8))
  let mcp = try #require(decoded["mcpServers"]?["tacit"])
  #expect(mcp.command == config.command)
  #expect(mcp.args == config.args)
  // 和各家文档示例一样：command 在 args 前，冒号后一个空格。
  #expect(model.otherMcp.json.hasPrefix("{\n  \"mcpServers\": {\n    \"tacit\": {\n      \"command\": \"/Applications/Tacit.app/Contents/Helpers/Tacit\",\n      \"args\": [\n"))
  #expect(model.otherMcp.arguments == "--config=/dev/null --no-env-file '/Users/sample/Library/Application Support/Tacit/runtime/hub/src/cli.ts' mcp --tool mcp")
}

@MainActor @Test func renderAgentSettingsSnapshots() throws {
  var tools: [AgentToolState] = [
    .init(id: "claude-code", label: "Claude Code", installed: true, connected: true, partial: false),
    .init(id: "codex", label: "Codex", installed: true, connected: true, partial: false),
    .init(id: "claude-desktop", label: "Claude Desktop", installed: false, connected: false, partial: false),
    .init(id: "antigravity", label: "Antigravity", installed: true, connected: false, partial: false),
  ]
  tools[0].latestQuery = .init(at: "2026-01-05T10:00:00Z", ok: true, returned: true)
  let source = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  for file in ["Phosphor.ttf", "Phosphor-Fill.ttf"] {
    CTFontManagerRegisterFontsForURL(source.appendingPathComponent("Resources/Phosphor/" + file) as CFURL, .process, nil)
  }
  let output = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent(".build/ui-snapshots")
  try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

  for language: AppLanguage in [.zh, .en] {
    try AppLanguage.$scopedLanguage.withValue(language) {
      for scheme: ColorScheme in [.light, .dark] {
        let variant = "\(language == .zh ? "zh" : "en")-\(scheme == .light ? "light" : "dark")"
        @MainActor func render(_ name: String, _ content: some View) throws {
          // Native TextField and segmented controls need a hosted window, not ImageRenderer.
          let appearance = try #require(NSAppearance(named: scheme == .light ? .aqua : .darkAqua))
          let host = NSHostingView(rootView: content.environment(\.colorScheme, scheme))
          host.appearance = appearance
          host.frame = CGRect(origin: .zero, size: host.fittingSize)
          let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
          window.appearance = appearance
          window.contentView = host
          host.layoutSubtreeIfNeeded()
          let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
          appearance.performAsCurrentDrawingAppearance { host.cacheDisplay(in: host.bounds, to: bitmap) }
          window.contentView = nil
          let data = try #require(bitmap.representation(using: .png, properties: [:]))
          try data.write(to: output.appendingPathComponent("\(name)-\(variant).png"))
        }

        let info = try modelInfo()
        try render("service-picker", ModelServicePicker(services: ModelService.list(info, remote: false), current: "deepseek", select: { _ in }))
        try render("ai-overview", SettingsForm {
          Section(L10n.Settings.summaryModelRow) {
            SummaryModelOverview(info: info, health: nil, remote: false) { _ in }
          }
          Section {
            AgentToolRows(tools: tools, busy: nil, connect: { _ in }, showInstructions: {})
          } header: { AgentToolsHeader() }
        }.frame(width: 580, height: 455).background(Palette.paper))

        try render("ai-tools", VStack(alignment: .leading, spacing: 12) {
          Text(L10n.Settings.aiTools).font(.system(size: TextSize.title, weight: .semibold))
          VStack(alignment: .leading, spacing: 12) {
            AgentToolRows(tools: tools, busy: nil, connect: { _ in }, showInstructions: {})
          }
          .padding(12).card()
          Note(L10n.Settings.toolsNote)
        }
        .font(.system(size: TextSize.body))
        .padding(20).frame(width: 560)
        .background(Palette.paper).tint(Palette.accent))

        let target = try #require(ModelDestination(ModelTierConfig(provider: "openai-compatible", model: "demo",
                                                                       baseUrl: OpenRouterAuthorization.endpoint)))
        try render("openrouter", KeyEntrySheet(target: target, name: "OpenRouter", openRouter: true, remote: false) { _ in })
        try render("agent-detail", AgentToolDetail(tool: tools[1], busy: false, note: nil, error: nil, set: { _ in }, log: {}))
        let app = URL(fileURLWithPath: "/Applications/Tacit.app")
        let bundled = AgentMCPConfig(command: config.command,
          args: ["--config=/dev/null", "--no-env-file", app.path + "/Contents/Resources/runtime/hub/src/cli.ts", "mcp", "--tool", "mcp"])
        try render("agent-instructions", AgentConnectionInstructions(config: bundled, local: true, bundleURL: app)
          .background(Palette.paper))
      }
    }
  }
}

@MainActor @Test func refreshesDoNotDismissActionFailuresOrUndoCompletedChanges() async throws {
  let state = AgentConnections()
  let partial = AgentToolState(id: "antigravity", label: "Antigravity", installed: false, connected: false, partial: true)
  let removed = AgentToolState(id: partial.id, label: partial.label, installed: false, connected: false, partial: false)
  let snapshot = AgentSettingsData(tools: [partial], otherMcp: config)
  await state.load { snapshot }
  state.select(partial)
  await state.set(partial, false) { throw URLError(.cannotConnectToHost) }
  let failure = try #require(state.actionError)
  await state.load { throw URLError(.timedOut) }
  #expect(state.loadError != nil && state.actionError == failure)
  await state.load { snapshot }
  #expect(state.loadError == nil && state.actionError == failure)
  // Simulate a delayed refresh returning the old partial state after successful cleanup.
  await state.load {
    await state.set(partial, false) { ([removed], nil) }
    return snapshot
  }
  #expect(state.tools == [removed])
  #expect(state.selected == nil && state.actionError == nil)
}

@MainActor @Test func reconnectingKeepsAnEarlierFailedQueryUntilANewerOneArrives() async {
  let state = AgentConnections()
  let old = AgentToolState.Query(at: "2026-01-03T01:02:03Z", ok: false, returned: false)
  let new = AgentToolState.Query(at: "2026-01-04T01:02:03Z", ok: true, returned: true)
  var tool = AgentToolState(id: "codex", label: "Codex", installed: true, connected: false, partial: false)
  tool.latestQuery = old
  await state.load { AgentSettingsData(tools: [tool], otherMcp: config) }
  state.select(tool)
  var connected = AgentToolState(id: "codex", label: "Codex", installed: true, connected: true, partial: false)
  await state.set(tool, true) { ([connected], nil) }
  #expect(state.tools?.first?.latestQuery == old)
  #expect(state.selected != nil)
  connected.latestQuery = new
  await state.load { AgentSettingsData(tools: [connected], otherMcp: config) }
  #expect(state.tools?.first?.latestQuery == new)
}

@Test func automaticAgentConnectionActionCanCleanUpAnUninstalledTool() {
  let partial = AgentToolState(id: "antigravity", label: "Antigravity", installed: false, connected: false, partial: true)
  let installed = AgentToolState(id: "antigravity", label: "Antigravity", installed: true, connected: false, partial: true)
  let connected = AgentToolState(id: "antigravity", label: "Antigravity", installed: true, connected: true, partial: false)
  #expect(!partial.shouldConnect)
  #expect(installed.shouldConnect)
  #expect(!connected.shouldConnect)
}
