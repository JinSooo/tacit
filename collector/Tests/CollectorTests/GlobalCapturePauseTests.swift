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

  @Test func builtInHistoryReadersReceiveTheSharedPauseIntervalsAfterExpiryAndEarlyResume() async throws {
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
    let sources = ["browser", "agent-sessions", "ext-synthetic"]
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
    var app = try launch()
    app.pause(until: now.addingTimeInterval(1800))
    #expect(await app.answer(.pauseHour) == .done)
    #expect(app.pausedUntil == at(firstEnd))
    app = try launch()
    #expect(app.paused)
    #expect(!app.pausedByCommand)
    #expect(await app.answer(.resume) == .refused)
    #expect(await run(app.plugins, ["browser", "agent-sessions"]).isEmpty)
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
        try #require(probe.count >= 3)
        let pauseJSON = probe[0]
        #expect(probe[2].contains("--since") == (since != nil))
        if name == "ext-synthetic" {
          #expect(pauseJSON.isEmpty)
          continue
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

  @Test func oldDeadlineRetainsOwnershipAndUnreadableHistoryBlocksBothReaders() async throws {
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
    let readers = ["browser", "agent-sessions"]
    for name in readers { scheduler.setActive(name, true) }
    let results = await run(scheduler, readers)
    for name in readers {
      #expect(results[name]?.ok == false)
      #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent(name).path))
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

  private func makeProbe() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    let probe = root.appendingPathComponent("plugin-probe")
    // Record the actual child process environment and never read a real plugin's files.
    try Data("""
      #!/bin/sh
      printf '%s\\n%s\\n%s\\n' "${RA_CAPTURE_PAUSES-}" "${RA_SESSION_PAUSES-}" "$*" > "$RA_DATA_DIR/$3"
      printf '%s\\n' '{"accepted":0}'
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
