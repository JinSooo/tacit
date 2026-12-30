import CollectorCore
import Darwin
import Foundation
import Testing
@testable import Collector

@MainActor @Suite struct GlobalCapturePauseTests {
  private struct Fixture: Decodable {
    struct Sample: Decodable {
      let at: Int64
      let paused: Bool
    }
    let intervals: [Int64]
    let cases: [Sample]
  }

  @Test func trustedRunnersReceiveTheSharedPauseIntervalsAfterExpiryAndEarlyResume() async throws {
    let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let fixture = try JSONDecoder().decode(Fixture.self,
      from: Data(contentsOf: repository.appendingPathComponent("schema/fixtures/capture-pauses.json")))
    let suite = "test.tacit.capture-pause.\(UUID())"
    let settings = try #require(UserDefaults(suiteName: suite))
    let root = try makeProbe()
    defer {
      settings.removePersistentDomain(forName: suite)
      try? FileManager.default.removeItem(at: root)
    }
    let config = Config(dataDir: root, repo: root.path, bun: root.appendingPathComponent("plugin-probe").path)
    let sources = ["browser", "agent-sessions", "ext-synthetic", "ext-other"]
    func at(_ milliseconds: Int64) -> Date { Date(timeIntervalSince1970: Double(milliseconds) / 1000) }
    try #require(fixture.intervals.count == 4)
    let firstStart = fixture.intervals[0], firstEnd = fixture.intervals[1]
    let secondStart = fixture.intervals[2], secondEnd = fixture.intervals[3]
    var now = at(firstStart)
    func launch() throws -> AppDelegate {
      let app = AppDelegate(config: config, settings: try #require(UserDefaults(suiteName: suite)), pauseClock: { now })
      // A queued job may see the old registration state while a pause is changing.
      for source in sources { app.plugins.setActive(source, true) }
      return app
    }
    var sessions = SessionCapture(preferences: settings)
    sessions.set("claude_code.session", enabled: false, preferences: settings, now: now)
    let toggles = SourceToggles(store: settings)
    settings.set(false, forKey: "source.ext-other.enabled") // An older install has no dated transitions.
    toggles.setEnabled("ext-other", true, now: now)
    for i in fixture.intervals.indices {
      let on = !i.isMultiple(of: 2)
      toggles.setEnabled("ext-synthetic", on, now: at(fixture.intervals[i]))
      toggles.setEnabled("ext-synthetic", on, now: at(fixture.intervals[i] + 1000))
    }
    var app = try launch()
    app.pause(until: now.addingTimeInterval(1800))
    #expect(await app.answer(.pauseHour) == .done)
    #expect(app.pausedUntil == at(firstEnd))
    app = try launch()
    #expect(app.paused)
    #expect(!app.pausedByCommand)
    #expect(await app.answer(.resume) == .refused)
    #expect(await run(app.plugins, sources).isEmpty)
    #expect(GlobalCapturePause(preferences: settings, now: now).intervals == [firstStart, firstEnd])

    // Restore after the deadline, as after quitting or sleeping. The history ends at the deadline.
    now = at(firstEnd).addingTimeInterval(60)
    app = try launch()
    #expect(!app.paused)
    #expect(!app.pausedByCommand)

    now = at(secondStart)
    #expect(await app.answer(.pauseHour) == .done)
    app = try launch()
    #expect(app.pausedByCommand)
    #expect(GlobalCapturePause(preferences: settings, now: now).intervals ==
      [firstStart, firstEnd, secondStart, secondStart + 3_600_000])
    now = at(secondEnd)
    #expect(await app.answer(.resume) == .done)
    app = try launch()
    #expect(!app.paused)

    // Incremental reads and explicit history imports go through the same process launch.
    for since in [nil, PluginImport.allHistorySince] {
      let results = await run(app.plugins, sources, since: since)
      for name in sources {
        #expect(results[name]?.ok == true)
        let probe = try String(contentsOf: root.appendingPathComponent(name), encoding: .utf8)
          .split(separator: "\n", omittingEmptySubsequences: false)
        try #require(probe.count >= 4)
        let pauseJSON = probe[0]
        #expect(probe[2].contains("--since") == (since != nil))
        if name.hasPrefix("ext-") {
          #expect(probe[2].contains("plugin-run \(name) "))
          #expect(probe[1].isEmpty)
          let disabled = try JSONDecoder().decode([Int64].self, from: Data(probe[3].utf8))
          #expect(disabled == (name == "ext-synthetic" ? fixture.intervals : []))
        } else {
          #expect(probe[3].isEmpty)
        }
        let actual = try JSONDecoder().decode([Int64].self, from: Data(pauseJSON.utf8))
        #expect(actual == fixture.intervals)
        for sample in fixture.cases {
          let paused = stride(from: 0, to: actual.count, by: 2).contains { index in
            actual[index] <= sample.at && sample.at < actual[index + 1]
          }
          #expect(paused == sample.paused)
        }
        if name == "agent-sessions" {
          let toolPauses = try JSONDecoder().decode([String: [Int64]].self, from: Data(probe[1].utf8))
          #expect(toolPauses == ["claude_code.session": [firstStart]])
          #expect(!app.plugins.sessionCapture.enabled("claude_code.session"))
        }
      }
    }
  }

  @Test func automaticResumeUsesDeadlineAndTheNextPauseKeepsTheGap() async throws {
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    let settings = MemorySettings()
    let config = Config(dataDir: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString), bun: "")
    var now = start
    let app = AppDelegate(config: config, settings: settings, pauseClock: { now })
    app.pause(until: start.addingTimeInterval(600))
    now = start.addingTimeInterval(1200)
    #expect(!app.paused)
    now = start.addingTimeInterval(2400)
    app.pause(until: start.addingTimeInterval(3000))
    now = start.addingTimeInterval(4200)
    #expect(await app.answer(.pauseHour) == .done)
    now = start.addingTimeInterval(4260)
    #expect(await app.answer(.resume) == .done)
    let restored = GlobalCapturePause(preferences: settings, now: now)
    #expect(restored.intervals == [1_800_000_000_000, 1_800_000_600_000, 1_800_002_400_000,
                                   1_800_003_000_000, 1_800_004_200_000, 1_800_004_260_000])
    #expect(settings.object(forKey: "capture.pausedUntil") == nil)
  }

  @Test func oldDeadlineRetainsOwnershipAndUnreadableHistoryBlocksHistoryReaders() async throws {
    let now = Date(timeIntervalSince1970: 100)
    let deadline = now.addingTimeInterval(3600)
    let settings = MemorySettings(["capture.pausedUntil": deadline, "capture.pausedByCommand": true])
    let legacy = GlobalCapturePause(preferences: settings, now: now)
    #expect(legacy.until == deadline)
    #expect(legacy.byCommand)
    let expired = GlobalCapturePause(preferences: settings, now: deadline.addingTimeInterval(10))
    #expect(expired.intervals == [100_000, 3_700_000])

    settings.set(["completed": [40_000, 30_000]], forKey: "capture.pauseHistory")
    var corrupt = GlobalCapturePause(preferences: settings, now: now)
    corrupt.update(until: deadline, observedAt: now)
    corrupt.save(to: settings)
    let reopened = GlobalCapturePause(preferences: settings, now: deadline)
    #expect(reopened.intervals == nil)
    let root = try makeProbe()
    defer { try? FileManager.default.removeItem(at: root) }
    let config = Config(dataDir: root, repo: root.path, bun: root.appendingPathComponent("plugin-probe").path)
    let scheduler = PluginScheduler(config: config, settings: settings, globalPause: reopened)
    let readers = ["browser", "agent-sessions", "ext-synthetic"]
    for name in readers { scheduler.setActive(name, true) }
    let results = await run(scheduler, readers)
    for name in readers {
      #expect(results[name]?.ok == false)
      #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent(name).path))
    }
  }

  @Test func extensionHistoryMustMatchTheSavedSwitchBeforeAnyChange() throws {
    let id = "ext-orchard", key = "source.\(id).pauses", flag = "source.\(id).enabled"
    let now = Date(timeIntervalSince1970: 400)
    let valid = MemorySettings([flag: false, key: [Int64(100_000), 200_000, 300_000]])
    SourceToggles(store: valid).setEnabled(id, true, now: Date(timeIntervalSince1970: 250))
    #expect(!SourceToggles(store: valid).isEnabled(id))
    #expect(try SourceToggles(store: valid).extensionPauses(id) == [100_000, 200_000, 300_000])
    SourceToggles(store: valid).setEnabled(id, true, now: now)
    #expect(try SourceToggles(store: valid).extensionPauses(id) == [100_000, 200_000, 300_000, 400_000])
    SourceToggles(store: valid).setEnabled(id, false, now: Date(timeIntervalSince1970: 250))
    #expect(!SourceToggles(store: valid).isEnabled(id))
    #expect(valid.object(forKey: key) as? [Int64] == [100_000, 200_000, 300_000, 400_000, 250_000])
    #expect(throws: CocoaError.self) { try SourceToggles(store: valid).extensionPauses(id) }

    // Exercise plist decoding too. Foundation can bridge [false, true] and [0.0, 1.0] to [Int64].
    let invalid: [(Any?, Any)] = [
      (false, [100_000, 200_000]), (false, [Int64]()), (true, [100]), (true, [false, true]),
      (true, [0.0, 1.0]), (true, [1, 1]), (true, [-1, 1]), (false, [100, 200, 150]),
      (true, [0, 9_007_199_254_740_992]), (true, "bad"), (1, [100, 200]), (nil, [100]),
    ]
    for (enabled, history) in invalid {
      let bytes = try PropertyListSerialization.data(fromPropertyList: history, format: .binary, options: 0)
      let store = MemorySettings([key: try PropertyListSerialization.propertyList(from: bytes, format: nil)])
      store.set(enabled, forKey: flag)
      for on in [true, false, false, true] {
        let toggles = SourceToggles(store: store)
        toggles.setEnabled(id, on, now: now)
        #expect(!toggles.isEnabled(id))
        #expect(throws: CocoaError.self) { try toggles.extensionPauses(id) }
      }
      let raw = try #require(store.object(forKey: key))
      #expect(try PropertyListSerialization.data(fromPropertyList: raw, format: .binary, options: 0) == bytes)
      #expect(store.object(forKey: flag) as? NSNumber == enabled as? NSNumber)
    }
  }

  @Test func onlySuccessfulUninstallClearsTheRemovedExtensionsHistory() async throws {
    let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let bun = try #require([
      ProcessInfo.processInfo.environment["BUN_PATH"],
      FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".bun/bin/bun").path,
      "/opt/homebrew/bin/bun", "/usr/local/bin/bun",
    ].compactMap { $0 }.first { FileManager.default.isExecutableFile(atPath: $0) })
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let folder = root.appendingPathComponent("fixture"), data = root.appendingPathComponent("data")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let id = "ext-orchard", key = "source.\(id).pauses"
    let settings = MemorySettings(["capture.pauseHistory": ["completed": [Int64(10), 20]],
                                   "source.ext-other.enabled": true, "source.ext-other.pauses": [Int64(30), 40]])
    let config = Config(dataDir: data, fixedPort: "0", repo: repository.path, bun: bun)
    let app = AppDelegate(config: config, settings: settings)
    func install(_ version: String, updating: Bool = false) async throws {
      try Data("""
        {"schema":1,"id":"\(id)","name":"Orchard \(version)","version":"\(version)","description":"Synthetic",
         "entry":"main.js","permissions":[],"config":[]}
        """.utf8).write(to: folder.appendingPathComponent("plugin.json"))
      try Data().write(to: folder.appendingPathComponent("main.js"))
      let result = try await app.pluginCommand(.init(action: "prepare", source: folder.path, id: updating ? id : nil))
      let preview = try #require(result.preview)
      let installed = try await app.pluginCommand(.init(action: "install", id: id, ticket: preview.ticket))
      try #require(installed.plugin?.manifest.version == version)
    }
    try await install("1")
    #expect(!app.enabled(id))
    #expect(try app.toggles.extensionPauses(id).count == 1)
    let history: [Int64] = [100, 200, 300]
    settings.set(history, forKey: key)
    let configured = try await app.pluginCommand(.init(action: "configure", id: id, values: [:]))
    #expect(configured.error == nil)
    #expect(try app.toggles.extensionPauses(id) == history)
    try await install("2", updating: true) // Name change unregisters the old source.
    #expect(try app.toggles.extensionPauses(id) == history)
    // No token in the isolated directory, so deleting records fails before any request.
    let failed = try await app.pluginCommand(.init(action: "uninstall", id: id, deleteRecords: true))
    #expect(failed.error != nil)
    #expect(try app.toggles.extensionPauses(id) == history)
    let removed = try await app.pluginCommand(.init(action: "uninstall", id: id, deleteRecords: false))
    #expect(removed.error == nil)
    #expect(app.sources.source(id) == nil)
    #expect(settings.object(forKey: key) == nil)
    try await install("3")
    let restored = SourceToggles(store: settings)
    #expect(!restored.isEnabled(id))
    let fresh = try restored.extensionPauses(id)
    #expect(fresh.count == 1 && fresh[0] > 300)
    #expect(try restored.extensionPauses("ext-other") == [30, 40])
    #expect(GlobalCapturePause(preferences: settings, now: Date()).intervals == [10, 20])
  }

  @Test func stoppedAndUnreadableExtensionHistoriesCannotLaunchOrAffectOtherPlugins() async throws {
    let root = try makeProbe()
    defer { try? FileManager.default.removeItem(at: root) }
    let settings = MemorySettings(["source.ext-bad.pauses": "unreadable",
      "source.ext-truncated.enabled": false, "source.ext-truncated.pauses": [Int64(100), Int64(200)],
      "source.ext-bool.enabled": true, "source.ext-bool.pauses": [NSNumber(value: false), NSNumber(value: true)]])
    let toggles = SourceToggles(store: settings)
    toggles.setEnabled("ext-bad", true)
    toggles.setEnabled("ext-truncated", true, now: Date(timeIntervalSince1970: 400))
    toggles.setEnabled("ext-off", false)
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    toggles.setEnabled("ext-ok", false, now: now)
    toggles.setEnabled("ext-ok", true, now: now)
    let config = Config(dataDir: root, repo: root.path, bun: root.appendingPathComponent("plugin-probe").path)
    let scheduler = PluginScheduler(config: config, settings: settings)
    let names = ["ext-bad", "ext-off", "ext-truncated", "ext-bool", "ext-ok", "browser", "agent-sessions"]
    for name in names { scheduler.setActive(name, true) }
    let result = await run(scheduler, names, since: PluginImport.allHistorySince)
    for name in names {
      let allowed = ["ext-ok", "browser", "agent-sessions"].contains(name)
      #expect(result[name]?.ok == allowed)
      #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent(name).path) == allowed)
    }
  }

  @Test func historyBeyondTheProcessEnvironmentLimitFailsWithoutLaunching() async throws {
    let limit = sysconf(_SC_ARG_MAX)
    try #require(limit > 0)
    // Each pair has two 13-digit times and punctuation. The history alone exceeds ARG_MAX.
    let history: [Int64] = (0..<(limit / 26 + 1)).flatMap { index in
      let start = 1_800_000_000_000 + Int64(index) * 2
      return [start, start + 1]
    }
    let settings = MemorySettings(["capture.pauseHistory": ["completed": history]])
    let snapshot = GlobalCapturePause(preferences: settings, now: Date())
    #expect(snapshot.intervals?.count == history.count)
    let root = try makeProbe()
    defer { try? FileManager.default.removeItem(at: root) }
    let config = Config(dataDir: root, repo: root.path, bun: root.appendingPathComponent("plugin-probe").path)
    let scheduler = PluginScheduler(config: config, settings: settings, globalPause: snapshot)
    scheduler.setActive("browser", true)
    let results = await run(scheduler, ["browser"])
    #expect(results["browser"]?.ok == false)
    #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("browser").path))
  }

  @Test func recentImportRunsOnlyTheSelectedToolAndKeepsTheFullScan() async throws {
    struct Example: Decodable {
      let source: String
      let pauses: [String: [Int64]]
      let blocked: [String]
    }
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/session-source.json").standardizedFileURL
    let sample = try JSONDecoder().decode(Example.self, from: Data(contentsOf: fixture))
    let root = try makeProbe()
    defer { try? FileManager.default.removeItem(at: root) }
    let settings = MemorySettings(["sessionRecordingPauses": sample.pauses])
    let config = Config(dataDir: root, repo: root.path, bun: root.appendingPathComponent("plugin-probe").path)
    let scheduler = PluginScheduler(config: config, settings: settings)
    scheduler.setActive("agent-sessions", true)
    scheduler.setActive("browser", true)
    let sessionFile = root.appendingPathComponent("agent-sessions")
    for key in sample.blocked { #expect(await scheduler.importRecentSession(key) == nil) }
    #expect(!FileManager.default.fileExists(atPath: sessionFile.path))
    let full = await run(scheduler, ["agent-sessions"])
    let receipt = await scheduler.importRecentSession(sample.source)
    #expect(receipt == .init(accepted: 2, duplicates: 1, failed: false, skippedLines: false, scan: "found"))
    #expect(scheduler.sessionCapture.scan == ["codex.session": "waiting", sample.source: "found"])
    #expect(scheduler.outcome("agent-sessions")?.at == full["agent-sessions"]?.at)
    #expect(scheduler.sessionCapture.pauses == sample.pauses)
    #expect(SessionCapture(preferences: settings).pauses == sample.pauses)
    let output = try String(contentsOf: sessionFile, encoding: .utf8).components(separatedBy: "\n")
    let mask = try JSONDecoder().decode([String: [Int64]].self, from: Data(output[1].utf8))
    for key in AgentTools.sessionSources { #expect(mask[key] == (key == sample.source ? sample.pauses[key] : [0])) }
    let limit = try #require(output[2].components(separatedBy: "--since ").last.flatMap(ViewerTime.parse))
    #expect(abs(limit.timeIntervalSinceNow + 7 * 86400) < 10)
    #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("browser").path))
    scheduler.setActive("agent-sessions", false)
    #expect(await scheduler.importRecentSession(sample.source) == nil)
  }

  @Test func scopedScansSurviveAnotherImportBeforeTheFirstFullScan() async throws {
    struct Example: Decodable { let source, otherSource, uncheckedSource: String }
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/session-source.json").standardizedFileURL
    let sample = try JSONDecoder().decode(Example.self, from: Data(contentsOf: fixture))
    let root = try makeProbe()
    defer { try? FileManager.default.removeItem(at: root) }
    let config = Config(dataDir: root, repo: root.path, bun: root.appendingPathComponent("plugin-probe").path)
    let scheduler = PluginScheduler(config: config, settings: MemorySettings())
    scheduler.setActive("agent-sessions", true)
    func receive(_ source: String, _ status: String?) async throws {
      let reply: [String: Any] = ["accepted": 0, "sessionTools": status.map { [source: $0] } ?? [:]]
      try JSONSerialization.data(withJSONObject: reply).write(to: root.appendingPathComponent("result"))
      #expect(await scheduler.importRecentSession(source) != nil)
    }
    for status in ["unavailable", "waiting"] {
      try await receive(sample.source, status)
      try await receive(sample.otherSource, "found")
      let snapshot = scheduler.sessionCapture
      #expect(snapshot.scan == [sample.source: status, sample.otherSource: "found"])
      #expect(snapshot.scanned(sample.source) && snapshot.scanned(sample.otherSource))
      #expect(!snapshot.scanned(sample.uncheckedSource))
      #expect((snapshot.readFailureHint?.contains("WorkBuddy") == true) == (status == "unavailable"))
      #expect(scheduler.outcome("agent-sessions") == nil)
    }
    try await receive(sample.otherSource, nil)
    #expect(scheduler.sessionCapture.scanned(sample.otherSource))
    #expect(scheduler.sessionCapture.scan[sample.otherSource] == nil)
    #expect(scheduler.sessionCapture.scan[sample.source] == "waiting")
    #expect(!scheduler.sessionCapture.scanned(sample.uncheckedSource))
    scheduler.setSessionEnabled(sample.source, false)
    #expect(!scheduler.sessionCapture.scanned(sample.source))
    #expect(scheduler.sessionCapture.scan[sample.source] == nil)
    _ = await run(scheduler, ["agent-sessions"])
    #expect(scheduler.sessionCapture.scanned(sample.uncheckedSource))
    #expect(!scheduler.sessionCapture.scanned(sample.source))
  }

  private func makeProbe() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    let probe = root.appendingPathComponent("plugin-probe")
    // Record the actual child process environment and never read a real plugin's files.
    try Data("""
      #!/bin/sh
      if [ -f "$RA_DATA_DIR/result" ]; then cat "$RA_DATA_DIR/result"; exit; fi
      printf '%s\\n%s\\n%s\\n%s\\n' "${RA_CAPTURE_PAUSES-}" "${RA_SESSION_PAUSES-}" "$*" "${RA_EXTENSION_PAUSES-}" > "$RA_DATA_DIR/$3"
      case "$3 $*" in
        "agent-sessions "*--since*) printf '%s\\n' '{"accepted":2,"duplicates":1,"sessionTools":{"workbuddy.session":"found"}}' ;;
        "agent-sessions "*) printf '%s\\n' '{"accepted":0,"sessionTools":{"codex.session":"waiting","workbuddy.session":"unrecognized"}}' ;;
        *) printf '%s\\n' '{"accepted":0}' ;;
      esac
      """.utf8).write(to: probe)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: probe.path)
    return root
  }

  private func run(_ scheduler: PluginScheduler, _ sources: [String], since: Date? = nil) async -> [String: PluginScheduler.Outcome] {
    await withCheckedContinuation { continuation in
      scheduler.run(sources, since: since) { continuation.resume(returning: $0) }
    }
  }
}
