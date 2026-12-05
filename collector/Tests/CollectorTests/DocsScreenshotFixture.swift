import AppKit
import CoreText
import ImageIO
import Testing
import Vision
@testable import Collector
@testable import CollectorCore

private struct DocsScreenshotPlan: Decodable {
  struct Window: Decodable {
    let width: Int
    let height: Int
    let scale: Int
  }

  struct Scene: Decodable {
    enum Page: String, Decodable { case timeline, setup, search, project, details, ai }
    enum Theme: String, Decodable { case light, dark }
    let id: String
    let page: Page
    let language: String
    let theme: Theme
    let file: String
  }

  let window: Window
  let scenes: [Scene]
}

private struct DocsDemoHub: Decodable {
  let origin: URL
  let token: String
  let date: String
  let timeZone: String
  let device: String
  let query: String
  let record: String
  let project: String
  let summary: String
  let setup: Bool
}

/// Fixed capture status for the real viewer. This test never instantiates the collector.
private final class DocsCaptureControls: CaptureControlling {
  let snapshot: CaptureSnapshot

  init(needsSetup: Bool) {
    var snapshot = CaptureSnapshot()
    snapshot.pluginsAvailable = true
    snapshot.sources = DataSourceCatalog.all.filter { ["audio", "screen", "wechat", "agent-sessions"].contains($0.id) }.map { source in
      let permission = ["audio": "麦克风", "screen": "辅助功能", "wechat": "录屏"][source.id]
      let denied = needsSetup && ["audio", "screen"].contains(source.id)
      return .init(id: source.id, title: source.title, kind: source.kind, enabled: true,
                   permission: denied ? .denied : permission == nil ? .notNeeded : .granted,
                   permissionName: permission, lastRun: nil, detail: "", ok: !denied, canRunNow: false)
    }
    self.snapshot = snapshot
  }

  func captureSnapshot() -> CaptureSnapshot { snapshot }
  func perform(_ action: CaptureAction) {}
  func pluginCommand(_ request: PluginRequest) async throws -> PluginResponse {
    throw DocsShotError("This fixture does not run capture plugins.")
  }
}

private struct DocsShotError: Error, CustomStringConvertible {
  let description: String
  init(_ description: String) { self.description = description }
}

@Suite(.enabled(if: ProcessInfo.processInfo.environment["TACIT_DOCS_SHOTS"] == "1",
                "Opt in with scripts/export-product-screenshots.sh"))
struct DocsScreenshotFixture {
  @MainActor @Test func exportWindows() async throws {
    let env = ProcessInfo.processInfo.environment
    let fm = FileManager.default
    let work = URL(fileURLWithPath: try #require(env["TACIT_DOCS_SHOTS_WORK"]), isDirectory: true).resolvingSymlinksInPath()
    let shotDirectory = work.appendingPathComponent("shots", isDirectory: true)
    let home = work.appendingPathComponent("home", isDirectory: true).resolvingSymlinksInPath()
    let realHome = try #require(getpwuid(getuid())?.pointee.pw_dir)
    try #require(work.lastPathComponent.hasPrefix("tacit-product-shots."))
    try #require(home != URL(fileURLWithPath: String(cString: realHome), isDirectory: true).resolvingSymlinksInPath())
    try #require(fm.homeDirectoryForCurrentUser.resolvingSymlinksInPath() == home, "A disposable macOS home is required")
    try #require(URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true).resolvingSymlinksInPath() == home)
    try #require(!CommandLine.arguments.contains("--data-dir"))
    try #require(Config.load().dataDir.resolvingSymlinksInPath().path.hasPrefix(home.path + "/"))

    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let plan = try JSONDecoder().decode(DocsScreenshotPlan.self,
                                      from: Data(contentsOf: root.appendingPathComponent("scripts/fixtures/docs-screenshot-scenes.json")))
    let hub = try JSONDecoder().decode(DocsDemoHub.self, from: Data(contentsOf: work.appendingPathComponent("hub.json")))
    try #require(hub.origin.absoluteString == "http://127.0.0.1:48231")
    let language = try #require(env["TACIT_DOCS_SHOTS_LANGUAGE"])
    try #require(["en", "zh"].contains(language))
    let scenes = plan.scenes.filter { $0.language == language && ($0.page == .setup) == hub.setup }
    try #require(!scenes.isEmpty)
    try #require(scenes.allSatisfy { $0.file.wholeMatch(of: #/mac-[a-z0-9-]+\.png/#) != nil })

    let oldZone = NSTimeZone.default
    NSTimeZone.default = try #require(TimeZone(identifier: hub.timeZone))
    defer { NSTimeZone.default = oldZone }
    let day = try #require(TimelineDay.date(hub.date))
    let oldArguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)
    UserDefaults.standard.removeVolatileDomain(forName: UserDefaults.argumentDomain)
    UserDefaults.standard.setVolatileDomain([LanguagePreference.defaultsKey: language], forName: UserDefaults.argumentDomain)
    defer {
      UserDefaults.standard.removeVolatileDomain(forName: UserDefaults.argumentDomain)
      UserDefaults.standard.setVolatileDomain(oldArguments, forName: UserDefaults.argumentDomain)
    }
    let fontDirectory = root.appendingPathComponent("collector/Resources/Phosphor")
    for font in ["Phosphor.ttf", "Phosphor-Fill.ttf"] {
      _ = CTFontManagerRegisterFontsForURL(fontDirectory.appendingPathComponent(font) as CFURL, .process, nil)
    }

    let app = NSApplication.shared
    let screen = try #require(NSScreen.screens.first {
      $0.backingScaleFactor == CGFloat(plan.window.scale) &&
      $0.visibleFrame.width >= CGFloat(plan.window.width) && $0.visibleFrame.height >= CGFloat(plan.window.height)
    }, "A Retina desktop with room for the requested window is required")
    let api = HubAPI(base: { hub.origin }, token: { hub.token }, busyRetryDelays: [])
    try #require(await AppSetup.isReachable(api.base), "The isolated screenshot Hub did not respond")

    // SwiftPM does not run the AppKit event loop. SwiftUI's view tasks, focus and window compositing
    // must run while the suite is suspended, just as in the existing interactive viewer fixture.
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      Timer.scheduledTimer(withTimeInterval: 0.01, repeats: false) { _ in
        MainActor.assumeIsolated { app.run() }
        done.resume()
      }
      Task { @MainActor in
        defer { stopAppLoop(app) }
        // Wait until app.run() starts before any call that could finish the run.
        try? await Task.sleep(for: .milliseconds(50))
        for scene in scenes {
          let destination = shotDirectory.appendingPathComponent(scene.file)
          do {
            try await capture(scene, size: plan.window, screen: screen, destination: destination, api: api, hub: hub, day: day)
            print("CAPTURED \(scene.id) \(scene.file)")
          } catch {
            let failure = "MISSING \(scene.id) \(scene.file): \(error)"
            print(failure)
            try? String(describing: error).write(to: destination.appendingPathExtension("failure"), atomically: true, encoding: .utf8)
            Issue.record(Comment(rawValue: failure))
          }
        }
        print("Finished screenshot session (\(language), \(hub.setup ? "setup" : "ready")).")
      }
    }
  }

  @MainActor
  private func capture(_ scene: DocsScreenshotPlan.Scene, size: DocsScreenshotPlan.Window, screen: NSScreen,
                       destination: URL, api: HubAPI, hub: DocsDemoHub, day: Date) async throws {
    let domain = "test.tacit.docs-screenshot.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: domain))
    defer { preferences.removePersistentDomain(forName: domain) }
    let controls = DocsCaptureControls(needsSetup: hub.setup)
    let store = ViewerStore(api: api, device: hub.device, controls: controls, preferences: preferences)
    store.refreshCapture()
    await store.refreshShared()
    let review = store.reading.state { ReviewDayReading(day: day) }

    let app = NSApplication.shared
    let previousWindows = Set(app.windows.map(ObjectIdentifier.init))
    app.appearance = NSAppearance(named: scene.theme == .dark ? .darkAqua : .aqua)
    let viewer = ViewerWindow(store: store)
    viewer.show(.timelineDay(day))
    let window = try #require(app.windows.first { !previousWindows.contains(ObjectIdentifier($0)) && $0.isVisible })
    defer {
      window.close()
      withExtendedLifetime(viewer) {}
    }

    switch scene.page {
    case .timeline, .setup: store.showReview(day)
    case .search:
      store.showSearch(hub.query)
      let search = store.reading.state { TimelineSearchReading() }
      search.filter.source = "codex.session"
    case .project: store.section = .project(hub.project)
    case .details: store.showDayRecords(day, record: hub.record)
    case .ai: store.showSettings(.ai)
    }

    let frame = screen.visibleFrame
    window.setContentSize(NSSize(width: size.width, height: size.height))
    window.setFrameOrigin(NSPoint(x: frame.midX - window.frame.width / 2, y: frame.midY - window.frame.height / 2))
    try await waitForScene(scene, store: store, review: review, hub: hub)
    window.makeFirstResponder(nil)
    // Let native toolbar bridging and the final layout commit to the WindowServer.
    try await Task.sleep(for: .milliseconds(650))
    let labels: [String]
    switch scene.page {
    case .ai: labels = [L10n.Settings.summaryModelRow, L10n.Settings.toolConnected]
    case .setup: labels = [L10n.Settings.setupChecklist, L10n.Settings.setupModels]
    default: labels = []
    }
    // Settings' load state is view-local. Only publish when the expected rows
    // can actually be read in the native capture.
    let clock = ContinuousClock()
    let deadline = clock.now + .seconds(5)
    repeat {
      if try captureWindow(window, size: size, destination: destination, labels: labels, language: scene.language) { return }
      try await Task.sleep(for: .milliseconds(200))
    } while clock.now < deadline
    throw DocsShotError("The expected \(scene.page.rawValue) labels did not appear in the window.")
  }

  @MainActor
  private func waitForScene(_ scene: DocsScreenshotPlan.Scene, store: ViewerStore,
                            review: ReviewDayReading, hub: DocsDemoHub) async throws {
    // Settings keeps its loaded state in the view. Verify that both rows have live data available.
    if scene.page == .ai {
      let agents = try await store.api.agentTools()
      try #require(agents.contains { $0.id == "claude-code" && $0.installed && $0.connected })
      _ = try await store.api.modelSettings()
    }
    let clock = ContinuousClock()
    let deadline = clock.now + .seconds(8)
    while clock.now < deadline {
      let loaded: Bool
      switch scene.page {
      case .timeline, .setup:
        let diary = review.diary.value ?? nil
        let health = review.setup?.readiness.health.state
        let connected = review.setup?.readiness.tools?.contains(where: \.connected)
        loaded = diary?.date == hub.date && diary?.detail?.summary == hub.summary && diary?.drafts?.isEmpty == false &&
          review.backendChecked && review.backendSetup == nil &&
          health == (hub.setup ? .waiting : .working) && connected == !hub.setup
      case .search:
        let search = store.reading.state { TimelineSearchReading() }.result
        loaded = search?.query == hub.query && search?.records.contains { $0.id == hub.record } == true
      case .project:
        let project = store.reading.state { ProjectReading() }
        loaded = project.overview != nil && project.context.value?.contains { $0.open?.isEmpty == false } == true &&
          project.timeline.value?.days.isEmpty == false
      case .details:
        let detail = review.detailed.inspector.state(.init(subpage: hub.record)) { RecordReading() }.detail
        loaded = review.detailed.activity.value != nil && detail?.record.id == hub.record
      case .ai:
        loaded = store.settingsPresented && store.settingsGroup == .ai && store.canManageBackend
      }
      if loaded { return }
      try await Task.sleep(for: .milliseconds(50))
    }
    throw DocsShotError("The expected \(scene.page.rawValue) content did not load.")
  }

  @MainActor
  private func captureWindow(_ window: NSWindow, size: DocsScreenshotPlan.Window, destination: URL,
                             labels: [String], language: String) throws -> Bool {
    let number = window.windowNumber
    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
    guard window.isVisible, windows.contains(where: {
      $0[kCGWindowNumber as String] as? Int == number && $0[kCGWindowOwnerPID as String] as? Int32 == getpid()
    }) else { throw DocsShotError("WindowServer could not find the fixture window.") }

    // -l captures exactly this window, even if other apps are open. -o removes the desktop shadow.
    // Reject captures at the wrong backing scale or with a clipped frame.
    let temporary = destination.appendingPathExtension("partial")
    defer { try? FileManager.default.removeItem(at: temporary) }
    let capture = Process()
    let stderr = Pipe()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", "-o", "-t", "png", "-l\(number)", temporary.path]
    capture.standardError = stderr
    try capture.run()
    capture.waitUntilExit()
    guard capture.terminationStatus == 0 else {
      let failure = String(decoding: stderr.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
      throw DocsShotError("screencapture exited \(capture.terminationStatus): \(failure.trimmingCharacters(in: .whitespacesAndNewlines))")
    }
    let image = CGImageSourceCreateWithURL(temporary as CFURL, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
    guard let image, image.width == size.width * size.scale, image.height == size.height * size.scale else {
      let actual = image.map { "\($0.width)×\($0.height)" } ?? "no PNG"
      throw DocsShotError("Expected \(size.width * size.scale)×\(size.height * size.scale), got \(actual).")
    }
    if !labels.isEmpty {
      let text = VNRecognizeTextRequest()
      text.recognitionLevel = .accurate
      text.recognitionLanguages = language == "zh" ? ["zh-Hans", "en-US"] : ["en-US"]
      try VNImageRequestHandler(cgImage: image).perform([text])
      let lines = (text.results ?? []).compactMap { $0.topCandidates(1).first?.string }
      guard labels.allSatisfy({ label in lines.contains { $0.localizedCaseInsensitiveContains(label) } }) else { return false }
    }
    try FileManager.default.moveItem(at: temporary, to: destination)
    return true
  }

  @MainActor
  private func stopAppLoop(_ app: NSApplication) {
    app.stop(nil)
    if let wake = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: 0,
                                     windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0) {
      app.postEvent(wake, atStart: true)
    }
  }
}
