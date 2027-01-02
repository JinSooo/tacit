import AppKit
import Foundation
import Testing
@testable import Collector
@testable import CollectorCore

@MainActor @Suite struct DesktopArchiveSettingsTests {
  @Test func localReaderUsesTheDisplayedPlanAndReturnsOnlyTheWorkerReceipt() async throws {
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/desktop-archive-settings.json").standardizedFileURL
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("archive-reader-\(UUID())")
    let defaults = try #require(UserDefaults(suiteName: root.lastPathComponent))
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer {
      defaults.removePersistentDomain(forName: root.lastPathComponent)
      try? FileManager.default.removeItem(at: root)
    }
    let mock = root.appendingPathComponent("fixture-worker")
    try FileManager.default.copyItem(at: fixture, to: root.appendingPathComponent("fixture.json"))
    try """
    #!/usr/bin/python3
    import json, os, pathlib, sys
    root = pathlib.Path(os.environ['RA_DATA_DIR'])
    with (root / 'attempts').open('a') as output:
      output.write('x')
    cases = json.loads((root / 'fixture.json').read_text())
    calls = root / 'calls'
    step = int(calls.read_text()) if calls.exists() else 0
    keys = ['status', 'enable', 'check', 'disable']
    row = cases[keys[step]]
    prefix = ['--no-install', str(root / 'hub/src/cli.ts'), 'backup', row['action'], '--data-dir', str(root)]
    assert sys.argv[1:7] == prefix
    if sys.argv[7:] != (['--plan', cases[keys[step-1]]['reply']['plan']] if step else []):
      print('backup_plan_changed', file=sys.stderr)
      sys.exit(1)
    calls.write_text(str(step + 1))
    print(json.dumps(dict(row['reply'], unexpected='must not cross the bridge')))
    """.write(to: mock, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: mock.path)
    let app = AppDelegate(config: Config(dataDir: root, repo: root.path, bun: mock.path), settings: defaults)
    let reader = MacReader(store: ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture",
                                             controls: app, preferences: defaults))
    _ = NSApplication.shared
    _ = reader.start()
    defer { reader.stop(); withExtendedLifetime(app) {} }
    let cases = try JSONDecoder().decode([String: DeviceJSON].self, from: Data(contentsOf: fixture))
    let status = try #require(cases["status"]?.objectValue?["command"]?.stringValue)
    app.switchWriteGate.setPaused(true)
    await #expect(throws: RemoteSwitchWriteGate.Paused.self) {
      try await reader.perform(status, ["generation": 0])
    }
    app.switchWriteGate.setPaused(false)
    await #expect(throws: IncrementalBackup.Failure.self) {
      try await reader.perform(status, ["generation": 0, "plan": String(repeating: "a", count: 64)])
    }
    var args: MacReader.Object = ["generation": 0]
    for key in ["status", "enable", "check", "disable"] {
      let item = try #require(cases[key]?.objectValue)
      let command = try #require(item["command"]?.stringValue)
      let reply = try #require(item["reply"]?.objectValue)
      await #expect(throws: IncrementalBackup.Failure.self) {
        try await reader.perform(command, args.merging(["generation": 1]) { _, next in next })
      }
      if key != "status" {
        await #expect(throws: IncrementalBackup.Failure.self) {
          try await reader.perform(command, ["generation": 0])
        }
        for invalid in try #require(cases["invalidPlans"]?.arrayValue) {
          await #expect(throws: IncrementalBackup.Failure.self) {
            try await reader.perform(command, ["generation": 0, "plan": invalid.stringValue!])
          }
        }
      }
      if key == "enable" {
        do {
          _ = try await reader.perform(command, ["generation": 0, "plan": String(repeating: "c", count: 64)])
          Issue.record("A superseded plan must not authorize a new destination.")
        } catch let failure as IncrementalBackup.Failure {
          #expect(failure.code == "backup_plan_changed")
        }
      }
      let result = try await reader.perform(command, args)
      let bytes = try #require(result as? Data)
      #expect(try JSONDecoder().decode([String: DeviceJSON].self, from: bytes) == reply)
      #expect(app.switchWriteGate.isIdle)
      args["plan"] = try #require(reply["plan"]?.stringValue)
    }
    let key = Data(repeating: 3, count: 32)
    let identity = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key),
                                         hubPublicKey: DeviceProtocol.base64URLEncode(key))
    let remote = HubBinding(generation: 2, target: .remote, phase: .committed, remote: identity).route
    let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, hubRoute: { remote })
    let linked = MacReader(store: ViewerStore(api: api, device: "linked", controls: app, preferences: defaults))
    defer { linked.stop() }
    for key in ["status", "enable", "check", "disable"] {
      let command = try #require(cases[key]?.objectValue?["command"]?.stringValue)
      await #expect(throws: NSHFailure.denied) { try await linked.perform(command, ["generation": 2]) }
    }
    // Only the four valid operations and one well-formed but stale token may
    // reach the worker. Missing, malformed, paused and remote requests stop earlier.
    #expect(try Data(contentsOf: root.appendingPathComponent("attempts")).count == 5)
  }
}
