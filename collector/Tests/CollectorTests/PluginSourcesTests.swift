import CollectorCore
import Foundation
import Testing
@testable import Collector

@Suite struct PluginSourcesTests {
  @Test(arguments: [false, true]) func localPluginCanBeManagedWithEitherBackend(remote: Bool) async throws {
    let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let bun = try #require([
      ProcessInfo.processInfo.environment["BUN_PATH"],
      FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".bun/bin/bun").path,
      "/opt/homebrew/bin/bun", "/usr/local/bin/bun",
    ].compactMap { $0 }.first { FileManager.default.isExecutableFile(atPath: $0) })
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-plugin-test-\(UUID())")
    let data = root.appendingPathComponent("data")
    let folder = root.appendingPathComponent("fixture")
    try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    let input = root.appendingPathComponent("notes.txt")
    try Data("synthetic input".utf8).write(to: input)
    if remote {
      let key = Data(repeating: 11, count: 32)
      let identity = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key), hubPublicKey: DeviceProtocol.base64URLEncode(key))
      try HubBinding(generation: 1, target: .remote, phase: .committed, remote: identity).write(to: data, replacing: .legacyLocal)
    }

    let id = "ext-collector-fixture"
    try Data("""
      {"schema":1,"id":"\(id)","name":"Fixture","version":"1.0","description":"Synthetic input",
       "entry":"main.js","permissions":[],"access":{"readFiles":["path"]},
       "config":[{"key":"path","label":"Notes","type":"string","required":true}]}
      """.utf8).write(to: folder.appendingPathComponent("plugin.json"))
    // A checkpoint proves the scheduler exercised the file grant without contacting a backend.
    try Data("""
      import { readFileSync } from "node:fs";
      const text = readFileSync(JSON.parse(process.env.RA_PLUGIN_CONFIG).path, "utf8");
      console.log(JSON.stringify({type: "checkpoint", state: {text}}));
      """.utf8).write(to: folder.appendingPathComponent("main.js"))

    let scheduler = PluginScheduler(config: Config(dataDir: data, repo: repository.path, bun: bun))
    await #expect(throws: HubError.self) {
      try await scheduler.manage(PluginRequest(action: "prepare", source: "https://example.invalid/plugin"))
    }
    let proposal = try await scheduler.manage(PluginRequest(action: "prepare", source: folder.path))
    let preview = try #require(proposal.preview)
    #expect(scheduler.installedExtensions().isEmpty)
    let result = try await scheduler.manage(PluginRequest(action: "install", id: id, ticket: preview.ticket, values: ["path": .string(input.path)]))
    let plugin = try #require(result.plugin)
    #expect(scheduler.installedExtensions() == [plugin])
    #expect(scheduler.plugins.contains(id))

    let toggles = SourceToggles(store: MemorySettings())
    let registry = DataSourceRegistry(toggles: toggles)
    scheduler.isEnabled = toggles.isEnabled
    registry.register(PluginSource(plugin, scheduler: scheduler))
    registry.launch(paused: false)
    #expect(registry.statuses().first?.enabled == false)
    if remote {
      await #expect(throws: HubError.self) {
        try await scheduler.manage(PluginRequest(action: "uninstall", id: id, deleteRecords: true))
      }
      #expect(scheduler.installedExtensions() == [plugin])
    } else {
      try Data("synthetic-token".utf8).write(to: data.appendingPathComponent("token"))
      let state = data.appendingPathComponent("plugins/\(id)/state.json")
      func runScheduledPass() async {
        scheduler.runAll()
        await withCheckedContinuation { continuation in
          scheduler.run([], since: nil) { _ in continuation.resume() }
        }
      }
      await runScheduledPass()
      #expect(!FileManager.default.fileExists(atPath: state.path))
      registry.setEnabled(id, true, paused: true)
      await runScheduledPass()
      #expect(!FileManager.default.fileExists(atPath: state.path))
      registry.applyAll(paused: false)
      await runScheduledPass()
      #expect(scheduler.outcome(id)?.ok == true)
      let checkpoint = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: state))
      #expect(checkpoint == ["text": "synthetic input"])
      registry.setEnabled(id, false, paused: false)
    }

    let alias = root.appendingPathComponent("alias.txt")
    try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: input)
    let reconfigured = try await scheduler.manage(PluginRequest(action: "configure", id: id, values: ["path": .string(alias.path)]))
    #expect(reconfigured.plugin?.values["path"] == plugin.values["path"])
    let update = try await scheduler.manage(PluginRequest(action: "prepare", source: plugin.origin, id: id))
    let updatePreview = try #require(update.preview)
    #expect(updatePreview.updating)
    _ = try await scheduler.manage(PluginRequest(action: "discard", ticket: updatePreview.ticket))

    let removal = try await scheduler.manage(PluginRequest(action: "uninstall", id: id, deleteRecords: false))
    #expect(removal.error == nil)
    #expect(scheduler.installedExtensions().isEmpty)
    #expect(!scheduler.plugins.contains(id))
  }
}
