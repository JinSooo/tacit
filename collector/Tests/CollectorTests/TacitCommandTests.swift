import AppKit
import CollectorCore
import SwiftUI
import Testing
@testable import Collector

/// Only observe reads made by this window. A SwiftUI RecordReading is no
/// longer mounted, so checking it cannot catch a stale NSH detail screen.
private final class LinkFixture: ViewerFixtureProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var delivered: Set<String> = []
  static func hasRead(_ id: String) -> Bool { lock.withLock { delivered.contains(id) } }
  static func reset() { lock.withLock { delivered.removeAll() } }
  override func startLoading() {
    super.startLoading()
    if let url = request.url, url.path.hasPrefix("/v1/records/r-") {
      _ = Self.lock.withLock { Self.delivered.insert(url.lastPathComponent) }
    }
  }
}

@MainActor @Suite struct TacitCommandTests {
  /// The actual Bun and Swift ends: the numbers, the name and the answer have to agree.
  @Test func everyRequestReachesTheAppAndGetsItsAnswer() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    let notification = LocalNotification("command")
    var asked: [TacitCommand.Action] = []
    #expect(notification.observe(directory) {
      guard let command = notification.value.flatMap(TacitCommand.init) else { return }
      asked.append(command.action)
      let status = try? JSONSerialization.data(withJSONObject: ["lastCommand": command.receipt(.done)])
      try? status?.write(to: directory.appendingPathComponent("collector-status.json"), options: .atomic)
    })
    defer { notification.stop() }

    let command = Process()
    command.currentDirectoryURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    command.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    command.arguments = [ProcessInfo.processInfo.environment["BUN_PATH"] ?? "bun", "-e", """
      import { askApp } from "./hub/src/agent-cli/app-command.ts";
      for (const action of ["report", "hour", "tomorrow", "resume", "forget"]) {
        const status = await askApp(action, { RA_DATA_DIR: process.argv[1] }, 5000);
        if (status?.lastCommand.result !== "done") process.exit(1);
        // The command repeats to the user which ranges the sheet offers.
        if (action === "forget" && JSON.stringify(status.lastCommand.minutes) !== process.argv[2]) process.exit(2);
      }
      """, directory.path, "[\(RecentDeletionSheet.ranges.map(String.init).joined(separator: ","))]"]
    try command.run()
    defer { if command.isRunning { command.terminate() } }
    for _ in 0..<500 where command.isRunning { try await Task.sleep(for: .milliseconds(20)) }
    try #require(!command.isRunning)
    #expect(command.terminationStatus == 0)
    #expect(asked == [.report, .pauseHour, .pauseTomorrow, .resume, .recentDeletion])
  }

  @Test func theCommandEndsOnlyThePauseItStarted() async {
    var now = Date(timeIntervalSince1970: 1_800_000_000)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
    let midnight = ViewerTime.dayBounds(now, calendar: calendar).end
    let settings = MemorySettings()
    func launch() -> AppDelegate {
      let app = AppDelegate(config: Config(dataDir: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString), bun: ""),
                            settings: settings, pauseClock: { now }, pauseCalendar: calendar)
      app.sources = DataSourceRegistry(toggles: SourceToggles(store: MemorySettings()))
      return app
    }

    var app = launch()
    #expect(await app.answer(.pauseHour) == .done)
    #expect(app.pausedUntil == now.addingTimeInterval(3600))
    app = launch()  // Quitting and reopening keeps both the pause and who started it.
    #expect(app.paused)
    #expect(await app.answer(.resume) == .done)
    #expect(!app.paused)

    // Someone paused for an hour. A tool may keep it off for longer, never bring it back.
    app.pause(until: now.addingTimeInterval(3600))
    #expect(await app.answer(.resume) == .refused)
    #expect(await app.answer(.pauseTomorrow) == .done)
    #expect(app.pausedUntil == midnight)
    #expect(await app.answer(.pauseHour) == .done)
    #expect(app.pausedUntil == midnight)
    app = launch()
    #expect(await app.answer(.resume) == .refused)
    #expect(app.paused)

    // It ends by itself, and an earlier pause by a tool says nothing about the next one.
    app.resume()
    #expect(await app.answer(.pauseHour) == .done)
    now = now.addingTimeInterval(3600)
    #expect(!app.paused)
    app.pause(until: now.addingTimeInterval(60))
    #expect(await app.answer(.resume) == .refused)
    app.resume()
    #expect(await app.answer(.resume) == .done)
    #expect(!app.paused)
  }

  @Test func aLinkOpensItsPageFromWhereverTheWindowWas() throws {
    let suite = "test.tacit.links.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
    let day = try #require(TimelineDay.date("2026-11-17"))
    store.showSettings(.ai)
    store.show(.task("task-1"))
    #expect(store.section == .review)
    #expect(store.path == [.threadStory("task-1")])
    store.show(.project("project-1"))
    store.path.append(.reviewRecord("record-1"))
    store.show(.record("record-2"))
    #expect(store.section == .review)
    #expect(store.path == [.reviewRecord("record-2")])
    store.show(.project("project-1"))  // Not the record that was left open inside it.
    #expect(store.section == .project("project-1"))
    #expect(store.path.isEmpty)
    store.show(.day(day, record: "record-3"))
    #expect(store.reviewDay == day)
    #expect(store.historyFocus == HistoryRecordFocus(record: "record-3", search: nil))
    store.show(.day(day))
    #expect(store.historyFocus == nil)
    #expect(store.timelineDensity == .compact)
  }

  /// SwiftUI empties the path when the page under a navigation stack changes: a stack that stays does it itself, one
  /// that is replaced does it on its way out. That closed the page a link had just opened, and the detail left open on
  /// a sidebar page was gone on return (found in a real window, 2026-12-17).
  @Test func aLinkToAnotherPageStaysOpenInTheWindow() async throws {
    _ = NSApplication.shared
    let suite = "test.tacit.link-window.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    LinkFixture.reset()
    let store = ViewerStore(api: LinkFixture.api(), device: "fixture", controls: nil, preferences: preferences)
    store.section = .search
    let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 1180, height: 760), styleMask: [.titled, .resizable],
                          backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let prepared = MacReader(store: store)
    let initial = prepared.start(opening: true)
    let hosting = NSHostingController(rootView: AnyView(
      AppLanguageScope { ViewerAppearanceScope { RootView(prepared: prepared).environment(store) } }
        .defaultAppStorage(preferences)))
    hosting.sizingOptions = []
    ViewerWindow.install(hosting, in: window)
    window.orderBack(nil)
    defer { window.close() }
    // The other window tests share this thread and have deadlines, so one page change is all this one makes.
    func settle() async throws {
      for _ in 0..<5 {
        window.contentView?.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(20))
      }
    }
    try await settle()
    let reader = try #require(store.nativeReader)
    #expect(reader === prepared)
    #expect(initial.window === window)
    // Offscreen fixture windows do not receive real occlusion notifications.
    reader.send("reader-visibility", ["visible": true, "sessionLocked": false, "gainedFocus": true])
    for id in ["r-2026-11-26-1", "r-2026-11-26-2"] {
      store.show(.record(id))
      for _ in 0..<30 where !LinkFixture.hasRead(id) { try await settle() }
      try await settle()
      #expect(store.section == .review)
      #expect(store.path == [.reviewRecord(id)])
      #expect(LinkFixture.hasRead(id))
    }
    try await reader.withdrawForCut()
    reader.stop()
    #expect(store.nativeReader == nil && prepared.surface == nil)
    let replacement = NSHWorkspace(store: store, prepared: prepared).makeCoordinator()
    #expect(replacement !== reader)
  }
}
