@testable import CollectorCore
import CryptoKit
import Foundation
import Testing
@testable import Collector

@Suite struct PluginSourcesTests {
  // 2026-12-05：运行结果的字在运行时就定了语言，切换语言后要等这个来源下次运行才变。
  @Test func runResultIsWrittenInTheLanguageShownNow() {
    let outcome = AppLanguage.$scopedLanguage.withValue(.zh) {
      PluginScheduler.Outcome(ok: true, accepted: 3, text: PluginImport.outcomeText(ok: true, exitStatus: 0, accepted: 3, elapsed: 2), at: Date())
    }
    AppLanguage.$scopedLanguage.withValue(.en) { #expect(outcome.text == "3 new records, took 2 sec") }
    AppLanguage.$scopedLanguage.withValue(.zh) { #expect(outcome.text == "新增 3 条，用时 2 秒") }
  }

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
       "entry":"main.js","permissions":[],"access":{"readFiles":["path"],"readDirectories":["extra"]},
       "config":[{"key":"path","label":"Notes","type":"string","required":true},
                 {"key":"extra","label":"Archive","type":"string","default":"\(folder.path)"},
                 {"key":"limit","label":"Limit","type":"number","default":10}]}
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
    var draft = PluginDraft(preview.values)
    let fields = preview.manifest.config
    #expect(draft.submission(for: preview.manifest) == nil) // Required input is missing.
    draft.set(input.path, for: fields[0])
    draft.set("", for: fields[1])
    let grants = try #require(draft.submission(for: preview.manifest))
    let result = try await scheduler.manage(PluginRequest(action: "install", id: id, ticket: preview.ticket, values: grants))
    let plugin = try #require(result.plugin)
    #expect(plugin.values["extra"] == nil)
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
    // Editing a different setting must not grant the previously cleared default folder.
    var edits = PluginDraft(plugin.values)
    edits.set(alias.path, for: fields[0])
    edits.set("nan", for: fields[2])
    #expect(edits.submission(for: plugin.manifest) == nil)
    #expect(scheduler.installedExtensions().first?.values == plugin.values)
    edits.set("12", for: fields[2])
    let changed = try #require(edits.submission(for: plugin.manifest))
    let reconfigured = try await scheduler.manage(PluginRequest(action: "configure", id: id, values: changed))
    #expect(reconfigured.plugin?.values["path"] == plugin.values["path"])
    #expect(reconfigured.plugin?.values["limit"] == .number(12))
    #expect(reconfigured.plugin?.values["extra"] == nil)
    let update = try await scheduler.manage(PluginRequest(action: "prepare", source: plugin.origin, id: id))
    let updatePreview = try #require(update.preview)
    #expect(updatePreview.updating)
    let updateDraft = PluginDraft(preview: updatePreview, replacing: reconfigured.plugin)
    #expect(.string(updateDraft.text(fields[0])) == plugin.values["path"])
    #expect(updateDraft.text(fields[1]).isEmpty)
    _ = try await scheduler.manage(PluginRequest(action: "discard", ticket: updatePreview.ticket))
    #expect(scheduler.installedExtensions().first == reconfigured.plugin)
    #expect(!FileManager.default.fileExists(atPath: data.appendingPathComponent("extensions/.preview-\(updatePreview.ticket)").path))

    let removal = try await scheduler.manage(PluginRequest(action: "uninstall", id: id, deleteRecords: false))
    #expect(removal.error == nil)
    #expect(scheduler.installedExtensions().isEmpty)
    #expect(!scheduler.plugins.contains(id))
  }

  @Test(arguments: ["ext-synthetic", "browser", "agent-sessions"])
  func cancelledRunnerCannotForwardAnotherBatchAfterResume(_ name: String) async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let source = name == "agent-sessions" ? "claude_code.session" : try #require(PluginProxy.allowedSources(for: name)?.first)
    let command = root.appendingPathComponent("fixture-plugin")
    // A request already in the pipe can outlive SIGTERM. The fresh session scan has no work.
    try Data("""
      #!/bin/sh
      trap '' TERM
      case "${RA_SESSION_PAUSES-}" in *claude_code*) exit 0 ;; esac
      printf '%s\\n' '{"type":"ingest","id":1,"records":[{"source":"\(source)"}]}'
      read -r first || exit 20
      case "$first" in *'"ok":true'*) ;; *) exit 22 ;; esac
      printf '%s\\n' '{"type":"ingest","id":2,"records":[{"source":"\(source)"}]}'
      read -r second || exit 21
      case "$second" in *'"ok":false'*) ;; *) exit 23 ;; esac
      printf '%s\\n' '{"type":"summary","accepted":1}'
      """.utf8).write(to: command)
    let (scheduler, transport, recorder) = try makeProxy(root, command: command)
    scheduler.setActive(name, true)
    await transport.afterFirstRequest {
      switch name {
      case "browser":
        var pause = GlobalCapturePause()
        pause.update(until: Date().addingTimeInterval(60), observedAt: Date())
        scheduler.updateGlobalPause(pause)
        pause.update(until: nil, observedAt: Date())
        scheduler.updateGlobalPause(pause)
      case "agent-sessions":
        scheduler.setSessionEnabled(source, false)
      default:
        scheduler.setActive(name, false)
        scheduler.setActive(name, true)
      }
    }
    let result = await withCheckedContinuation { continuation in
      scheduler.run([name], since: nil) { continuation.resume(returning: $0[name]) }
    }
    await withCheckedContinuation { continuation in
      scheduler.run([], since: nil) { _ in continuation.resume() }
    }
    let requests = await transport.contexts
    #expect(requests.count == 1)
    #expect(result?.accepted == 1)
    #expect(result?.ok == false)
    let trace = try #require(requests.first?["trace_key"])
    let data = try JSONEncoder().encode(try #require(await recorder.batch()))
    let json = try JSONDecoder().decode([String: DeviceJSON].self, from: data)
    let events = try #require(json["events"]?.arrayValue).filter { $0.objectValue?["trace_key"] == trace }
    #expect(events.filter { $0.objectValue?["phase"] == .string("attempt") }.count == 1)
    #expect(events.last?.objectValue?["outcome"] == .string("cancelled"))
  }

  @Test func stdioPluginUsesOneTraceForItsWritesAndRecordsChildFailure() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-plugin-trace-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let command = root.appendingPathComponent("fixture-plugin")
    try Data("""
      #!/bin/sh
      printf '%s\\n' '{"type":"ingest","id":1,"records":[{"source":"mac.browser","title":"synthetic content"}]}'
      read -r first || exit 20
      printf '%s\\n' '{"type":"ingest","id":2,"records":[{"source":"mac.browser","title":"synthetic content"}]}'
      read -r second || exit 21
      printf '%s\\n' '{"type":"summary","accepted":1,"failure":"synthetic child error"}'
      exit 1
      """.utf8).write(to: command)
    let (scheduler, transport, recorder) = try makeProxy(root, command: command)

    scheduler.setActive("browser", true)
    let result = await withCheckedContinuation { continuation in
      scheduler.run(["browser"], since: nil) { continuation.resume(returning: $0["browser"]) }
    }
    #expect(result?.ok == false)

    let requests = await transport.contexts
    #expect(requests.count == 2)
    let traceKey = try #require(requests.first?["trace_key"])
    #expect(requests.allSatisfy { $0["trace_key"] == traceKey && $0["operation"] == .string("plugin.run") })

    let batch = try #require(await recorder.batch())
    let data = try JSONEncoder().encode(batch)
    let json = try JSONDecoder().decode([String: DeviceJSON].self, from: data)
    let events = try #require(json["events"]?.arrayValue)
    #expect(events.allSatisfy { $0.objectValue?["trace_key"] == traceKey })
    #expect(events.filter { $0.objectValue?["phase"] == .string("attempt") }.count == 2)
    #expect(events.contains { $0.objectValue?["attrs"]?.objectValue?["error_code"] == .string("storage_busy") })
    #expect(events.last?.objectValue?["outcome"] == .string("failed"))
    let diagnosticText = String(decoding: data, as: UTF8.self)
    #expect(!diagnosticText.contains("synthetic child error"))
    #expect(!diagnosticText.contains("synthetic content"))
    #expect(!diagnosticText.contains("browser"))
  }

  private func makeProxy(_ root: URL, command: URL) throws -> (PluginScheduler, FixtureTransport, OperationRecorder) {
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: command.path)
    let config = Config(dataDir: root, repo: root.path, bun: command.path)
    let hub = Curve25519.KeyAgreement.PrivateKey()
    let device = Curve25519.KeyAgreement.PrivateKey()
    let deviceID = "mac-abcd2345"
    let publicKey = DeviceEnvelope.publicKeyBase64URL(hub.publicKey)
    let files = LocalDeviceLink.Files(directory: root)
    try files.write(.collector, JSONEncoder().encode([
      "hub_id": DeviceJSON.string(try DeviceProtocol.hubID(forPublicKey: hub.publicKey.rawRepresentation)),
      "hub_pk": .string(publicKey), "device_id": .string(deviceID), "mode": .string("local"),
      "addrs": .array([.string(config.hubURL.absoluteString)]), "relay": .null,
    ]))
    let transport = FixtureTransport(hub: hub, device: device)
    let keys = LocalDeviceLink.Keys(read: { _ in device.rawRepresentation }, create: { _, _ in })
    let session = HostDeviceSession(origin: { config.hubURL }, files: files, keys: keys, transport: { _ in transport })
    let key = SymmetricKey(size: .bits256)
    let scope = OperationRecorder.scope(route: .local, device: deviceID, identity: publicKey)
    // A slow key read stands in for a busy disk or keychain: past the default wait, writes lose their trace.
    let recorder = try #require(OperationRecorder(directory: root, scope: scope, attemptWaitMilliseconds: 10_000) {
      Thread.sleep(forTimeInterval: 0.05)
      return key
    })
    let scheduler = PluginScheduler(config: config, deviceSession: session, settings: MemorySettings()) { value in value == scope ? recorder : nil }
    return (scheduler, transport, recorder)
  }

  private actor FixtureTransport: DeviceTransport {
    let maxEnvelopeBytes = DeviceProtocol.maxEnvelopeBytes
    let hub: Curve25519.KeyAgreement.PrivateKey
    let device: Curve25519.KeyAgreement.PrivateKey
    var contexts: [[String: DeviceJSON]] = []
    private var onFirst: (() -> Void)?

    func afterFirstRequest(_ action: @escaping () -> Void) { onFirst = action }

    init(hub: Curve25519.KeyAgreement.PrivateKey, device: Curve25519.KeyAgreement.PrivateKey) {
      self.hub = hub
      self.device = device
    }

    func send(_ request: SealedDeviceRequest) async throws -> DeviceTransportResponse {
      let envelope = try JSONDecoder().decode(DeviceRequestEnvelope.self, from: request.wireData)
      let plain = try DeviceEnvelope.openRequestEnvelope(envelope, recipientPrivateKey: hub, senderPublicKey: device.publicKey)
      let fields = try JSONDecoder().decode([String: DeviceJSON].self, from: plain)
      #expect(fields["op"] == .string("ingest"))
      let context = try #require(fields["body"]?.objectValue?["operation_context"]?.objectValue)
      contexts.append(context)
      if contexts.count == 1 { onFirst?(); onFirst = nil }
      let payload = contexts.count == 1
        ? #"{"status":200,"body":{"accepted":1,"duplicates":0,"rejected":[]}}"#
        : #"{"status":503,"body":{"error":"synthetic failure detail"}}"#
      let sealed = try DeviceEnvelope.sealResponsePlaintext(Data(payload.utf8), requestNonce: request.nonce,
        senderPrivateKey: hub, recipientPublicKey: device.publicKey)
      return .init(statusCode: 200, body: try JSONEncoder().encode(sealed))
    }
  }
}
