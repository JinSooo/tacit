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
    enum Page: String, Decodable { case timeline, expanded, setup, search, project, details, ai }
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
  struct Expanded: Decodable {
    let segment: String
    let record: String
    let quote: String
  }

  let origin: URL
  let token: String
  let date: String
  let timeZone: String
  let device: String
  let query: String
  let record: String
  let searchRecords: [String]
  let project: String
  let summary: String
  let setup: Bool
  let setupRecords: [String]
  let expanded: Expanded
}

/// Fixed capture status for the real viewer. This test never instantiates the collector.
private final class DocsCaptureControls: CaptureControlling {
  let snapshot: CaptureSnapshot

  init(needsSetup: Bool) {
    var snapshot = CaptureSnapshot()
    if needsSetup { snapshot.state = .noPermission }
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
      }
    }
    // SwiftPM can report exit 0 even if the AppKit loop never returned to the
    // test runner. A staged image alone is not proof the session completed.
    guard scenes.allSatisfy({ fm.fileExists(atPath: shotDirectory.appendingPathComponent($0.file).path) }) else { return }
    let batch = language + (hub.setup ? "-setup" : "-ready")
    try "done".write(to: work.appendingPathComponent(batch + ".complete"), atomically: true, encoding: .utf8)
    print("Finished screenshot session (\(batch)).")
  }

  @MainActor
  private func capture(_ scene: DocsScreenshotPlan.Scene, size: DocsScreenshotPlan.Window, screen: NSScreen,
                       destination: URL, api: HubAPI, hub: DocsDemoHub, day: Date) async throws {
    let domain = "test.tacit.docs-screenshot.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: domain))
    defer { preferences.removePersistentDomain(forName: domain) }
    let controls = DocsCaptureControls(needsSetup: hub.setup)
    let store = ViewerStore(api: api, device: hub.device, controls: controls, preferences: preferences)
    // The two reading views show the same returning reader. Keep the setup
    // example fresh and all hint state in this scene's disposable defaults.
    if scene.page == .timeline || scene.page == .expanded { store.editHints.recordCompletion(.timeline) }
    store.refreshCapture()
    await store.refreshShared()
    // A first-run capture shows the idle checklist. Respect the viewer's existing
    // retry interval so opening today's drafts does not queue work without a model worker.
    if hub.setup { store.catchUpRequestedAt = .now }
    let review = store.reading.state { ReviewDayReading(day: day) }

    let app = NSApplication.shared
    app.appearance = NSAppearance(named: scene.theme == .dark ? .darkAqua : .aqua)
    let viewer = ViewerWindow(store: store)
    viewer.show(.timelineDay(day))
    let window = try #require(app.windows.first { $0.delegate === viewer && $0.isVisible })
    defer {
      window.close()
      withExtendedLifetime(viewer) {}
    }

    switch scene.page {
    case .timeline, .expanded, .setup: store.showReview(day)
    case .search:
      store.showSearch(hub.query)
      let search = store.reading.state { TimelineSearchReading() }
      search.filter.days = day...day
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
    case .ai:
      labels = [L10n.text(zh: "AI 处理", en: "AI processing"),
                L10n.text(zh: "按任务设置模型", en: "Models by task"),
                L10n.count(4, one: "%@ task", other: "%@ tasks", zh: "%@ 项任务"),
                L10n.Settings.agentConfigured]
    case .setup: labels = [L10n.Settings.setupChecklist, L10n.permission("辅助功能"), L10n.permission("麦克风"), L10n.Settings.setupModels]
    case .expanded:
      let item = try #require((review.diary.value ?? nil)?.detail?.items?.first { $0.id == hub.expanded.segment })
      let start = try #require(item.start)
      labels = [TimelineSourceIdentity(source: "mac.audio", app: nil).label, ReviewTime.clock(start, on: day), hub.expanded.quote]
    default: labels = []
    }
    // Only publish when the requested checklist steps, original words or settings are visible.
    let clock = ContinuousClock()
    let deadline = clock.now + .seconds(5)
    repeat {
      if scene.page == .setup, TimelineCatchUp.isRunning(store.catchUpRequest) {
        throw DocsShotError("Setup should not be organizing records during capture.")
      }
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
      case .timeline:
        let diary = review.diary.value ?? nil
        loaded = diary?.date == hub.date && diary?.detail?.summary == hub.summary && diary?.drafts?.isEmpty == false &&
          store.backendChecked && store.backendSetup == nil && review.setup?.health.state == .working
      case .expanded:
        guard let item = (review.diary.value ?? nil)?.detail?.items?.first(where: { $0.id == hub.expanded.segment }),
              store.backendChecked, review.setup?.health.state == .working else {
          try await Task.sleep(for: .milliseconds(50))
          continue
        }
        // This is the same selection used by the compact row's disclosure button.
        // Opening the recording row after this would navigate away from the timeline.
        review.expanded = item.occurrenceKey(on: hub.date)
        let location = ReadingSession.Location().child("records//\(item.key(on: hub.date))/\(item.timelineRowKey)")
        let state = store.reading.state(location) { TimelineSegmentRecordsReading() }
        loaded = state.loadedKey != nil && state.conversations.contains {
          $0.recordIds.contains(hub.expanded.record) && $0.turns.contains { $0.text == hub.expanded.quote }
        }
      case .setup:
        let diary = review.diary.value ?? nil
        let draftIDs = Set(diary?.drafts?.flatMap(\.recordIds) ?? [])
        loaded = diary?.date == hub.date && diary?.detail == nil && draftIDs.isSuperset(of: hub.setupRecords) &&
          store.backendChecked && store.backendSetup == nil && review.setup?.health.state == .waiting
      case .search:
        let reading = store.reading.state { TimelineSearchReading() }
        let sources = Set(reading.result?.records.filter { hub.searchRecords.contains($0.id) }.map(\.source) ?? [])
        loaded = reading.result?.query == hub.query && reading.result?.filter == reading.filter && sources.count >= 3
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
      let handler = VNImageRequestHandler(cgImage: image)
      try handler.perform([text])
      // Keep the same indices for a second read of a candidate's pixels.
      let observations = text.results ?? []
      let lines = observations.map { $0.topCandidates(1).first?.string ?? "" }
      guard labels.allSatisfy({ label in
        matchesRenderedLabel(label, lines: lines, language: language, reread: { index in
          self.readTitle(in: observations[index].boundingBox, image: image, languages: text.recognitionLanguages, handler: handler)
        }) {
          hasVisibleLabel(label, in: window, bounds: window.frame)
        }
      }) else { return false }
    }
    try FileManager.default.moveItem(at: temporary, to: destination)
    return true
  }

  // Vision sometimes joins the checklist's help line to its title. Read the
  // original pixels in isolation, leaving room for the last character.
  private func readTitle(in box: CGRect, image: CGImage, languages: [String], handler: VNImageRequestHandler) -> [String] {
    // Vision uses normalized coordinates. Size the horizontal margin in
    // glyph heights so a different window width does not change the crop.
    let margin = 1.5 * box.height * CGFloat(image.height) / CGFloat(image.width)
    return [0.25, 0.5].flatMap { (scale: CGFloat) -> [String] in
      let close = VNRecognizeTextRequest()
      close.recognitionLevel = .accurate
      close.recognitionLanguages = languages
      close.regionOfInterest = box.insetBy(dx: -margin, dy: -box.height * scale)
        .intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
      guard (try? handler.perform([close])) != nil else { return [] }
      return (close.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    }
  }

  @MainActor
  private func hasVisibleLabel(_ label: String, in object: Any, bounds: NSRect, depth: Int = 0) -> Bool {
    guard depth < 64 else { return false }
    // SwiftUI exposes the accessibility selectors without declaring conformance
    // to NSAccessibilityProtocol. Requiring the protocol skips every hosted row.
    let element = object as AnyObject
    let value: Any? = element.accessibilityValue?()
    let names = [element.accessibilityLabel?(), value as? String].compactMap { $0 }
    if let frame = element.accessibilityFrame?(), frame.intersects(bounds),
       names.contains(where: { hasAccessibleTitle(label, in: $0) }) {
      return true
    }
    return (element.accessibilityChildren?() ?? []).contains {
      hasVisibleLabel(label, in: $0, bounds: bounds, depth: depth + 1)
    }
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

// SettingsLinkRow announces the value after a comma. SwiftUI combines the setup
// title with the next line of help. Match only the complete first component.
private func hasAccessibleTitle(_ title: String, in label: String) -> Bool {
  label == title || ["，", "、", ", ", "\n"].contains { label.hasPrefix(title + $0) }
}

@Test func combinedScreenshotLabelMustBeginWithTheExactTitle() {
  #expect(hasAccessibleTitle("整理用的模型", in: "整理用的模型，Claude Code 账号"))
  #expect(hasAccessibleTitle("让 AI 整理你的记录", in: "让 AI 整理你的记录, 第一次整理会在 15 分钟内完成。"))
  #expect(hasAccessibleTitle("让 AI 整理你的记录", in: "让 AI 整理你的记录、等待首次整理。"))
  #expect(hasAccessibleTitle("让 AI 整理你的记录", in: "让 AI 整理你的记录\n第一次整理会在 15 分钟内完成。"))
  #expect(!hasAccessibleTitle("整理用的模型", in: "整理用的模型设置"))
  #expect(!hasAccessibleTitle("整理用的模型", in: "没有配置整理用的模型"))
}

// When Vision omits 的 or spaces around AI require both a matching line of pixels
// and an independent reading of the complete title (accessibility or local OCR).
private func matchesRenderedLabel(_ label: String, lines: [String], language: String,
                                  reread: (Int) -> [String] = { _ in [] }, exactLabelVisible: () -> Bool) -> Bool {
  if lines.contains(where: { $0.localizedCaseInsensitiveContains(label) }) { return true }
  // Vision reads the capital I in this English section heading as a lowercase L.
  // Limit that ambiguity to the full line. Task title, count and connection are checked separately.
  if language == "en", label == "AI processing" { return lines.contains("Al processing") }
  guard language == "zh" else { return false }
  let compact = label.filter { !$0.isWhitespace }
  let withoutParticle = compact.replacingOccurrences(of: "的", with: "")
  guard withoutParticle.count >= 4 else { return false }
  for (index, line) in lines.enumerated() {
    let text = line.filter { !$0.isWhitespace }
    let candidate = text.contains(compact) || text.contains(withoutParticle)
    if candidate && exactLabelVisible() { return true }
    // A partial match only locates a crop. A clipped heading or a misread
    // glyph still needs a complete, independent reading of the pixels.
    guard candidate || text.contains(compact.prefix(3)) || text.contains(compact.suffix(3)) else { continue }
    if reread(index).contains(where: { $0.filter { !$0.isWhitespace }.contains(compact) }) { return true }
  }
  return false
}

@Test func truncatedChecklistTitleRequiresTheFullLineInTheScreenshot() {
  func visible(_ region: [String]) -> Bool {
    matchesRenderedLabel("准备清单", lines: ["今天", "◎准备清"], language: "zh",
                         reread: { $0 == 1 ? region : [] }) { true }
  }
  #expect(visible(["◎准备清单"]))
  #expect(!visible(["◎准备清"]))
  #expect(!visible(["准备", "清单"]))
  #expect(!visible([]))
  #expect(!matchesRenderedLabel("让 AI 整理你的记录", lines: ["让AI整理你旳记录"], language: "zh") { true })
  #expect(matchesRenderedLabel("让 AI 整理你的记录", lines: ["让AI整理你旳记录"], language: "zh",
                               reread: { _ in ["让 AI 整理你的记录"] }) { false })
  #expect(matchesRenderedLabel("让 AI 整理你的记录", lines: ["让AI整理你记录"], language: "zh",
                               reread: { _ in ["让AI整理你的记录"] }) { false })
}

@Test func screenshotNeedsBothTheVisibleWordsAndTheExactChineseLabel() {
  let label = "整理用的模型"
  #expect(matchesRenderedLabel(label, lines: ["整理用模型"], language: "zh") { true })
  #expect(!matchesRenderedLabel(label, lines: ["整理用模型"], language: "zh") { false })
  #expect(!matchesRenderedLabel(label, lines: ["整理", "模型"], language: "zh") { true })
  #expect(!matchesRenderedLabel(label, lines: ["整理用的"], language: "zh") { true })
  #expect(matchesRenderedLabel("让 AI 整理你的记录", lines: ["让AI整理你的记录"], language: "zh") { true })
}

@Test func englishAiSectionRequiresTheCompleteHeading() {
  func visible(_ line: String) -> Bool {
    matchesRenderedLabel("AI processing", lines: [line], language: "en") { false }
  }
  #expect(visible("AI processing"))
  #expect(visible("Al processing"))
  #expect(!visible("Al processing paused"))
  #expect(!visible("AI models"))
}
