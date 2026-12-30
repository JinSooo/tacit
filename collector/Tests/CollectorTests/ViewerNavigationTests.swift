import AppKit
import CoreText
import Foundation
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

@MainActor @Test func settingsRoundTripPreservesReaderAndSeparatesItsNavigation() throws {
  let suite = "test.tacit.reader.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  preferences.set(SettingsGroup.privacy.rawValue, forKey: SettingsGroup.preferenceKey)
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)

  store.showSettings()
  #expect(store.readingPage == .review)
  #expect(store.settingsGroup == .privacy)
  store.closeSettings()

  let day = try #require(TimelineDay.date("2026-11-17"))
  store.showDayRecords(day, record: "record-1")
  let reading = store.reading
  let dayState = reading.state { ReviewDayReading(day: day) }
  dayState.expanded = "fixture-segment"
  dayState.detailed.selection = .record("record-1")
  dayState.detailed.expanded = ["fixture-segment"]
  store.path.append(.reviewRecord("record-1"))

  store.showSettings(.ai)
  #expect(store.settingsGroup == .ai)
  #expect(store.path.isEmpty)
  let readerBinding = store.pathBinding(for: .reading)
  readerBinding.wrappedValue = []  // A late write-back from the removed stack.
  store.path.append(.runtime)
  store.closeSettings()
  #expect(store.path == [.reviewRecord("record-1")])
  #expect(store.reviewDay == day)
  #expect(store.timelineDensity == .detailed)
  #expect(store.historyFocus == HistoryRecordFocus(record: "record-1", search: nil))
  #expect(store.reading === reading)
  #expect(dayState.expanded == "fixture-segment")
  #expect(dayState.detailed.expanded == ["fixture-segment"])
  #expect(dayState.detailed.selection == .record("record-1"))
  #expect(preferences.string(forKey: SettingsGroup.preferenceKey) == "ai")

  store.section = .search
  store.timelineSearch = "潮声"
  let search = store.reading.state { TimelineSearchReading() }
  search.expanded = "matching-segment"
  store.showSettings()
  #expect(store.readingPage == .search)
  store.closeSettings()
  #expect(store.timelineSearch == "潮声")
  #expect(store.reading.state { TimelineSearchReading() } === search)
  #expect(search.expanded == "matching-segment")
}

@MainActor @Test func sourceRecordSearchStartsWithJustTheRequestedProduct() throws {
  let suite = "test.tacit.source-search.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
  store.showSearch("old")
  let old = store.reading.state { TimelineSearchReading() }
  old.filter.project = "other"
  old.markedOnly = true
  store.path.append(.reviewRecord("unrelated"))
  store.showSettings(.sources)
  store.path.append(.source("workbuddy.session"))
  store.showSourceRecords("workbuddy.session")
  #expect(store.section == .search)
  #expect(store.path.isEmpty && store.timelineSearch.isEmpty && store.wantsSearchFocus)
  let fresh = store.reading.state { TimelineSearchReading() }
  #expect(fresh.filter == .init(source: "workbuddy.session"))
  #expect(!fresh.markedOnly && fresh.result == nil)
}

@MainActor @Test func sidebarSelectionWriteBackKeepsDirectSettingsDestinationsOpen() throws {
  let suite = "test.tacit.settings-links.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
  store.path = [.reviewRecord("tide-note")]
  let links: [(SettingsGroup, SettingsSubpage)] = [(.privacy, .audit), (.ai, .models), (.advanced, .backend), (.general, .backup)]
  for (group, page) in links {
    store.showSettings(.sources)
    let previousPath = store.pathBinding(for: .settings)
    store.showSettings(group, page: page)
    previousPath.wrappedValue = []
    let selection = store.settingsListSelection
    selection.wrappedValue = group
    #expect(store.path == [.settings(page)])
    selection.wrappedValue = .sources
    #expect(store.settingsGroup == .sources && store.atSettingsRoot)
    store.closeSettings()
    selection.wrappedValue = group
    #expect(store.settingsGroup == .sources)
    #expect(store.path == [.reviewRecord("tide-note")])
  }
}

@MainActor @Test func jumpingToOriginalNeverReusesGroupsAfterChangingDayOrRevokingAccess() throws {
  let state = HistoryPageReading(device: nil)
  let day = Date(timeIntervalSince1970: 3_600)
  let key = HistoryPageReading.LoadKey(refresh: 4, revision: 7, missing: [])
  let incoming = HistoryPageReading.GroupRead(day: day, revision: 7, refresh: 4, content: 1, result: .success(([], [])))
  let tomorrow = day.addingTimeInterval(86_400)
  state.incoming = incoming
  #expect(state.takeGroups(on: tomorrow, key: key, content: 1) == nil)
  #expect(state.takeGroups(on: day, key: key, content: 1) == nil)

  for newer in [HistoryPageReading.LoadKey(refresh: 4, revision: 8, missing: []),
                HistoryPageReading.LoadKey(refresh: 5, revision: 7, missing: [])] {
    state.incoming = incoming
    #expect(state.takeGroups(on: day, key: newer, content: 1) == nil)
  }
  state.incoming = incoming
  #expect(state.takeGroups(on: day, key: key, content: 2) == nil)
  state.incoming = incoming
  let once = try #require(state.takeGroups(on: day, key: key, content: 1))
  #expect(try once.get().segments.isEmpty)
  #expect(state.takeGroups(on: day, key: key, content: 1) == nil)
}

@MainActor @Test func timelineFilterRemovalPreservesTheOtherScopes() {
  let state = HistoryPageReading(device: "orchard")
  let start = Date(timeIntervalSince1970: 3600)
  let range = start...start.addingTimeInterval(60)
  state.lane = .agent
  state.brush = range
  state.clearToolbarFilter(.source)
  #expect(state.lane == nil && state.device == "orchard")
  state.lane = .voice
  state.clearToolbarFilter(.device)
  #expect(state.lane == .voice && state.device == nil)
  state.device = "orchard"
  state.clearToolbarFilter()
  #expect(state.device == nil && state.lane == nil && state.brush == range)
  #expect(state.hasFilter)
  state.brush = nil
  #expect(!state.hasFilter)
  state.device = "orchard"
  #expect(state.hasFilter)
}

@Test func timelineOffersDirectOrganizationOnlyForTodaysLoadedDrafts() throws {
  let today = try #require(TimelineDay.date("2026-04-08"))
  let yesterday = try #require(TimelineDay.date("2026-04-07"))
  func placement(_ selected: Date, _ loaded: Date, canManage: Bool = true, drafts: Bool = true) -> TimelineOrganizePlacement {
    TimelineOrganizePlacement(selectedDay: selected, loadedDay: loaded, today: today, canManage: canManage, hasDrafts: drafts)
  }
  #expect(placement(today, today) == .toolbar)
  #expect(placement(today, today, drafts: false) == .menu)
  #expect(placement(today, yesterday) == .menu)
  #expect(placement(yesterday, today) == .hidden)
  #expect(placement(today, today, canManage: false) == .hidden)
}

@Test func noteDateChangesPreserveTheClockAcrossMidnightAndRespectBothBounds() throws {
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = try #require(TimeZone(identifier: "Asia/Shanghai"))
  let day = try #require(calendar.date(from: DateComponents(year: 2026, month: 4, day: 8)))
  let nextDay = try #require(calendar.date(byAdding: .day, value: 1, to: day))
  let start = day.addingTimeInterval(23 * 3600 + 40 * 60)
  let end = nextDay.addingTimeInterval(10 * 60)
  #expect(NoteTimeFields.moving(start, to: nextDay, in: .distantPast ... .distantFuture, calendar: calendar)
          == nextDay.addingTimeInterval(23 * 3600 + 40 * 60))
  #expect(NoteTimeFields.moving(start, to: nextDay, in: .distantPast...end, calendar: calendar) == end)
  #expect(NoteTimeFields.moving(end, to: day, in: start ... .distantFuture, calendar: calendar) == start)
}

@Test func noteClockAcceptsWholeTimesAndNeverSavesAStaleMinute() throws {
  let day = try #require(TimelineDay.date("2025-09-30"))
  var times = NoteTimes(start: day.addingTimeInterval(16 * 3600 + 45 * 60))
  for text in ["0930", "9:30", "09:30", "9：30"] {
    times.start.draft = text
    #expect(times.start.value == day.addingTimeInterval(9 * 3600 + 30 * 60))
    #expect(times.problem == nil)
  }
  for text in ["", "9", "09:", "09:3", "9:60", "2400", "9::30", "12:34:56", "-100"] {
    times.start.draft = text
    #expect(times.start.value == nil)
    #expect(times.problem != nil)
  }
  times.start.draft = "23:59"
  times.hasEnd = true
  times.end.draft = "0000"
  #expect(times.problem != nil)
  times.end.date = try #require(TimelineDay.date("2025-10-01"))
  #expect(times.problem == nil)
  times.end.draft = "12:"
  #expect(times.problem != nil)
  times.hasEnd = false
  #expect(times.problem == nil)
  times.start.selection = Date().addingTimeInterval(3600)
  #expect(times.problem != nil)
}

@MainActor @Test func textEditsCannotSubmitHalfAWordWhileChoosingAnInputCandidate() throws {
  _ = NSApplication.shared
  struct Submit: NSViewRepresentable {
    let button: NSButton
    func makeNSView(context: Context) -> NSButton { button }
    func updateNSView(_ button: NSButton, context: Context) { button.isEnabled = context.environment.isEnabled }
  }
  let save = NSButton(title: "保存", target: nil, action: nil)
  let host = NSHostingView(rootView: Submit(button: save).disabledWhileComposing().frame(width: 90, height: 30))
  let field = NSTextField(string: "展柜")
  let detail = NSTextView(frame: NSRect(x: 0, y: 50, width: 240, height: 60))
  field.frame = NSRect(x: 0, y: 120, width: 240, height: 24)
  let window = NSWindow(contentRect: .init(x: -4000, y: -4000, width: 260, height: 180),
                        styleMask: .borderless, backing: .buffered, defer: false)
  window.contentView?.addSubview(field)
  window.contentView?.addSubview(detail)
  window.contentView?.addSubview(host)
  defer { window.contentView = nil }
  host.frame = NSRect(x: 0, y: 0, width: 90, height: 30)
  host.layoutSubtreeIfNeeded()
  let selection = NSRange(location: NSNotFound, length: 0)
  for input in [field as NSView, detail] {
    try #require(window.makeFirstResponder(input))
    let editor = try #require(window.firstResponder as? NSTextView)
    editor.insertText("展柜", replacementRange: selection)
    #expect(save.isEnabled)
    editor.setMarkedText("men", selectedRange: NSRange(location: 3, length: 0), replacementRange: selection)
    host.layoutSubtreeIfNeeded()
    try #require(editor.hasMarkedText())
    #expect(!save.isEnabled)
    if input === field {
      // 详情栏刷新选区不能把仍在选字的标题当成已提交。
      detail.string = "按原计划"
      detail.setSelectedRange(NSRange(location: 2, length: 0))
      host.layoutSubtreeIfNeeded()
      #expect(!save.isEnabled)
      detail.string = ""
    }
    editor.insertText("门", replacementRange: selection)
    host.layoutSubtreeIfNeeded()
    #expect(save.isEnabled)
    #expect(editor.string == "展柜门")
    editor.setMarkedText("x", selectedRange: NSRange(location: 1, length: 0), replacementRange: selection)
    host.layoutSubtreeIfNeeded()
    #expect(!save.isEnabled)
    editor.setMarkedText("", selectedRange: NSRange(location: 0, length: 0), replacementRange: selection)
    host.layoutSubtreeIfNeeded()
    #expect(!editor.hasMarkedText())
    #expect(save.isEnabled)
    #expect(editor.string == "展柜门")
  }
}

@MainActor @Test func noteSaveLocksTheClockAndPreservesTheDraftWhenWritingFails() throws {
  _ = NSApplication.shared
  var times = NoteTimes(start: Date(timeIntervalSince1970: 4_200))
  times.start.draft = "09:35"
  let input = Binding(get: { times }, set: { times = $0 })
  func form(_ sending: Bool) -> some View {
    NoteTimeFields(times: input).frame(width: 472).awaitingSave(sending)
  }
  func clock(_ view: NSView) -> NSTextField? {
    if let field = view as? NSTextField, field.stringValue == "09:35" { return field }
    return view.subviews.lazy.compactMap { clock($0) }.first
  }
  let host = NSHostingView(rootView: form(false))
  let window = NSWindow(contentRect: NSRect(origin: .init(x: -4000, y: -4000), size: host.fittingSize),
                        styleMask: .borderless, backing: .buffered, defer: false)
  window.contentView = host
  defer { window.contentView = nil }
  host.layoutSubtreeIfNeeded()
  let field = try #require(clock(host))
  try #require(window.makeFirstResponder(field))
  host.rootView = form(true)
  host.layoutSubtreeIfNeeded()
  let waiting = try #require(clock(host))
  #expect(!waiting.isEnabled)
  host.rootView = form(false)
  host.layoutSubtreeIfNeeded()
  let retry = try #require(clock(host))
  #expect(retry.isEnabled)
  #expect(times.start.text == "09:35")
}

@MainActor @Test func noteTimeFieldsKeepClocksAlignedWhenTheEndIsAdded() throws {
  _ = NSApplication.shared
  let start = try #require(TimelineDay.date("2025-09-30")).addingTimeInterval(23 * 3600)
  func clocks(hasEnd: Bool) throws -> [NSRect] {
    var times = NoteTimes(start: start)
    times.end.selection = start.addingTimeInterval(7200)
    times.hasEnd = hasEnd
    let binding = Binding(get: { times }, set: { times = $0 })
    let host = NSHostingView(rootView: NoteTimeFields(times: binding).frame(width: 472))
    let window = NSWindow(contentRect: NSRect(origin: .init(x: -4000, y: -4000), size: host.fittingSize),
                          styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = host
    defer { window.contentView = nil }
    host.layoutSubtreeIfNeeded()
    func editors(in view: NSView) -> [NSTextField] {
      if let field = view as? NSTextField, field.isEditable { return [field] }
      return view.subviews.flatMap { editors(in: $0) }
    }
    let fields = editors(in: host)
    try #require(fields.count == (hasEnd ? 2 : 1))
    for field in fields {
      #expect(field.bounds.width >= field.intrinsicContentSize.width)
      #expect(!field.stringValue.isEmpty)
      // Type into the actual AppKit field editor, without clearing the old value first.
      try #require(window.makeFirstResponder(field))
      let editor = try #require(field.currentEditor() as? NSTextView)
      #expect(editor.selectedRange() == NSRange(location: 0, length: editor.string.utf16.count))
      editor.insertText("0930", replacementRange: editor.selectedRange())
      #expect(editor.string == "09:30")
      editor.doCommand(by: #selector(NSResponder.moveUp(_:)))
      #expect(editor.string == "09:31")
      window.makeFirstResponder(nil)
    }
    return fields.map { $0.convert($0.bounds, to: host) }.sorted { $0.minY < $1.minY }
  }
  _ = try clocks(hasEnd: false)
  let expanded = try clocks(hasEnd: true)
  #expect(expanded[0].minX == expanded[1].minX)
  #expect(expanded[1].minY - expanded[0].maxY >= 8)
}

/// Opt-in live AppKit/SwiftUI fixture. Launch from a disposable CFFIXED_USER_HOME.
/// With TACIT_VIEWER_FIXTURE_INVALIDATION=1, the test menu can simulate
/// invalidations and DELETE is accepted only for the selected fictional original.
/// TACIT_VIEWER_FIXTURE_DETAIL=check verifies the minimum window after opening row two.
/// Use =preview to keep that two-device fixture open for manual keyboard and filter checks.
@MainActor @Test func liveViewerFixture() async throws {
  let environment = ProcessInfo.processInfo.environment
  guard environment["TACIT_VIEWER_FIXTURE"] == "1" else { return }
  let home = try #require(environment["CFFIXED_USER_HOME"])
  let isolatedHome = URL(fileURLWithPath: home).resolvingSymlinksInPath()
  try #require(FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath().path == isolatedHome.path)
  let realHome = try #require(getpwuid(getuid())?.pointee.pw_dir)
  try #require(URL(fileURLWithPath: String(cString: realHome), isDirectory: true).resolvingSymlinksInPath().path != isolatedHome.path)
  try #require(!FileManager.default.fileExists(atPath: Config.load().dataDir.path))

  let lang = environment["TACIT_VIEWER_FIXTURE_LANGUAGE"] ?? "zh"
  let oldArguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)
  UserDefaults.standard.removeVolatileDomain(forName: UserDefaults.argumentDomain)
  UserDefaults.standard.setVolatileDomain([LanguagePreference.defaultsKey: lang], forName: UserDefaults.argumentDomain)
  defer {
    UserDefaults.standard.removeVolatileDomain(forName: UserDefaults.argumentDomain)
    UserDefaults.standard.setVolatileDomain(oldArguments, forName: UserDefaults.argumentDomain)
  }

  let suite = "test.tacit.live-reader.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let settingsFixture = ViewerFixtureProtocol.testsSettings
  if settingsFixture { ViewerFixtureProtocol.timelineIcons = try TimelineIconFixtures.load() }
  preferences.set((settingsFixture ? SettingsGroup.general : .sources).rawValue, forKey: SettingsGroup.preferenceKey)
  let remote = try WizardFixture()
  remote.useRemote()
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
  if !settingsFixture || environment["TACIT_VIEWER_FIXTURE_REMOTE"] == "1" {
    store.remoteBackend = remote.model() // No lookup of local collection state.
  }
  store.capture.sources = [
    .init(id: "screen", title: L10n.text(zh: "屏幕", en: "Screen"), kind: .builtin, enabled: true,
          permission: .granted, permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false),
    .init(id: "agent-sessions", title: L10n.text(zh: "AI 会话", en: "AI sessions"), kind: .builtin, enabled: true,
          permission: .granted, permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false),
  ]

  let resources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Resources/Phosphor")
  for font in ["Phosphor.ttf", "Phosphor-Fill.ttf"] {
    _ = CTFontManagerRegisterFontsForURL(resources.appendingPathComponent(font) as CFURL, .process, nil)
  }
  let application = NSApplication.shared
  application.appearance = NSAppearance(named: environment["TACIT_VIEWER_FIXTURE_DARK"] == "1" ? .darkAqua : .aqua)
  let viewer = ViewerWindow(store: store)
  viewer.show(.settings)
  let invalidation = ViewerFixtureProtocol.testsInvalidation ? ViewerInvalidationFixture(store: store) : nil
  invalidation?.installMenu()
  defer { withExtendedLifetime(invalidation) {} }
  let window = try #require(application.windows.first { $0.isVisible })
  window.title = "Tacit Viewer Fixture"
  let detail = environment["TACIT_VIEWER_FIXTURE_DETAIL"]
  if environment["TACIT_VIEWER_FIXTURE_SMALL"] == "1" || detail != nil { window.setContentSize(ViewerWindow.minimumContentSize) }
  defer { window.close() }

  let timer = Timer.scheduledTimer(withTimeInterval: 240, repeats: false) { _ in
    MainActor.assumeIsolated { window.close() }
  }
  defer { timer.invalidate() }
  viewer.onClose = {
    application.stop(nil)
    if let event = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [],
                                      timestamp: 0, windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0) {
      application.postEvent(event, atStart: true)
    }
  }

  let detailCheck = Task { @MainActor in
    guard let detail else { return }
    let day = Calendar.current.startOfDay(for: .now)
    store.showDayRecords(day)
    let state = store.reading.state { ReviewDayReading(day: day) }.detailed
    // ReadingPosition.offset is intentionally nil until the first bounds change.
    // Inspect the real scroll view, excluding the sidebar and the inspector.
    @MainActor func list(in view: NSView) -> NSScrollView? {
      if let scroll = view as? NSScrollView, scroll.bounds.width > 380,
         scroll.documentView?.frame.height ?? 0 > scroll.bounds.height { return scroll }
      for child in view.subviews {
        if let found = list(in: child) { return found }
      }
      return nil
    }
    let content = try #require(window.contentView)
    for _ in 0..<100 where state.loadedKey == nil || list(in: content) == nil {
      try await Task.sleep(for: .milliseconds(50))
    }
    defer { if detail == "check" { window.close() } }
    let before = try #require(list(in: content)).contentView.bounds.minY
    try #require(state.loadedKey != nil)
    let row = "r-\(TimelineDay.key(day))-20"
    state.selection = .record(row)
    // Wait beyond the old 300 ms delayed recenter and its animation.
    try await Task.sleep(for: .milliseconds(800))
    let after = try #require(list(in: content)).contentView.bounds.minY
    #expect(state.selection == .record(row))
    #expect(abs(after - before) < 1)
    state.lane = Lane.of("codex.session")
    state.device = "fictional-studio-MacBook-Pro"
    try await Task.sleep(for: .milliseconds(450))
    let toolbar = try #require(window.toolbar)
    let visibleItems = try #require(toolbar.visibleItems)
    #expect(visibleItems.count == toolbar.items.count)
    if detail == "check" {
      // The title takes up space once the big date scrolls out. Neither filter
      // may push day navigation or the menu into the overflow area.
      let scroll = try #require(list(in: content))
      scroll.contentView.scroll(to: NSPoint(x: 0, y: 110))
      scroll.reflectScrolledClipView(scroll.contentView)
      for _ in 0..<20 where !state.position.isPastTitle {
        try await Task.sleep(for: .milliseconds(50))
      }
      #expect(state.position.isPastTitle)
      try await Task.sleep(for: .milliseconds(300))
      #expect(toolbar.visibleItems?.count == toolbar.items.count)
    }
  }

  // SwiftPM's helper does not start AppKit. Run its event loop outside the
  // current MainActor job so the Viewer can also run its async tasks.
  await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
    Timer.scheduledTimer(withTimeInterval: 0.01, repeats: false) { _ in
      MainActor.assumeIsolated { application.run() }
      done.resume()
    }
  }
  try await detailCheck.value
}

@MainActor private final class ViewerInvalidationFixture: NSObject {
  let store: ViewerStore
  init(store: ViewerStore) { self.store = store }

  func installMenu() {
    store.onRevision = { [weak store] in print("fixture-local-revision", store?.revision ?? 0) }
    let parent = NSMenuItem(title: "Fixture", action: nil, keyEquivalent: "")
    let menu = NSMenu(title: "Fixture")
    for (title, action) in [
      ("Open 2025 sample day", #selector(openHistoricalDay)),
      ("Open sample original in Settings", #selector(openSettingsOriginal)),
      ("Simulate sync with failed reads", #selector(failReadsAfterSync)),
      ("Clear Viewer cache state", #selector(clearCache)),
    ] {
      let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
      item.target = self
      menu.addItem(item)
    }
    parent.submenu = menu
    NSApp.mainMenu?.addItem(parent)
  }

  @objc func openHistoricalDay() {
    guard let day = TimelineDay.date("2025-12-30") else { return }
    store.showReview(day)
  }

  @objc func openSettingsOriginal() {
    guard store.settingsPresented, store.path.last == .runtime else {
      store.showSettings(.advanced)
      return
    }
    let date = TimelineDay.key(store.reviewDay ?? .now)
    store.path.append(.reviewRecord("r-\(date)-21"))
  }

  @objc func failReadsAfterSync() {
    ViewerFixtureProtocol.failContentReads()
    store.applyRemoteSync(dropContent: true, contentChanged: true)
    print("fixture-remote-revision", store.revision)
  }

  @objc func clearCache() {
    store.clearViewerCacheState()
    print("fixture-cache-revision", store.revision)
  }
}

class ViewerFixtureProtocol: URLProtocol, @unchecked Sendable {
  static var testsSettings: Bool { ProcessInfo.processInfo.environment["TACIT_VIEWER_FIXTURE_SETTINGS"] == "1" }
  nonisolated(unsafe) static var timelineIcons: [TimelineIconFixtures.Case] = []
  static var testsInvalidation: Bool { ProcessInfo.processInfo.environment["TACIT_VIEWER_FIXTURE_INVALIDATION"] == "1" }
  private static let lock = NSLock()
  nonisolated(unsafe) private static var failingContent = false

  static func failContentReads() { lock.withLock { failingContent = true } }

  static func api() -> HubAPI {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [Self.self]
    return HubAPI(base: { URL(string: "http://tacit-viewer-fixture.invalid")! }, token: { "fictional" },
                  configuration: configuration, busyRetryDelays: [])
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url else { return }
    let status: Int
    let payload: [String: Any]?
    switch request.httpMethod {
    case "DELETE" where Self.testsInvalidation && url.path.hasPrefix("/v1/records/r-")
      && url.lastPathComponent.hasSuffix("-21"):
      // Accept only the synthetic record exposed by the test menu. Subsequent
      // reads deliberately fail while the real Viewer processes the deletion.
      Self.failContentReads()
      print("fixture-deleted", url.lastPathComponent)
      (status, payload) = (200, ["deleted": 1])
    case "GET" where Self.lock.withLock({ Self.failingContent })
      && ["/v1/days/", "/v1/history/", "/v1/threads/", "/v1/records", "/v1/timeline"].contains(where: url.path.hasPrefix):
      (status, payload) = (500, ["error": "fictional reload failed"])
    case "POST" where Self.testsSettings && url.path == "/v1/settings/relay/test":
      (status, payload) = (200, ["tacit_relay": 1, "tacit_sync": 1,
                                 "limits": ["space_bytes": 10_000, "message_bytes": 500, "retention_days": 7]])
    case "GET":
      payload = Self.payload(url: url)
      status = payload == nil ? 404 : 200
    default:
      (status, payload) = (405, nil)
    }
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    if let payload, let data = try? JSONSerialization.data(withJSONObject: payload) {
      client?.urlProtocol(self, didLoad: data)
    }
    client?.urlProtocolDidFinishLoading(self)
  }

  private static func localized(_ zh: String, _ en: String) -> String { L10n.text(zh: zh, en: en) }
  private static var name: String { localized("潮声计划", "Tide Notes") }
  private static var title: String { localized("初稿访谈", "Draft interview") }
  private static var overview: String {
    localized("潮声计划确定先在 Mac 上校对馆员访谈。Jo 会明天补齐 PDF 的字体回退和页码。",
              "Tide Notes agreed to check the archive interviews on Mac. Jo will confirm the PDF font fallback and page numbers tomorrow.")
  }
  private static var quote: String {
    localized("「先对齐馆员访谈的时间标记。潮声计划的 PDF 先保留 Jo 的批注，等周四查完字体与页码再排第二版。访谈原话要能完整点回去。」",
              "“First check the timestamps in the archive interview. Keep Jo’s comments on the Tide Notes PDF until Thursday’s font and page review. Each quotation should link back to the original.”")
  }

  private struct Day {
    let date: Date
    var key: String { TimelineDay.key(date) }
    func at(_ index: Int, extra: Int = 0) -> Date { date.addingTimeInterval(Double(7 * 3600 + index * 1800 + extra)) }

    func icon(_ index: Int) -> TimelineIconFixtures.Case? {
      timelineIcons.indices.contains(index) ? timelineIcons[index] : nil
    }

    func record(_ index: Int) -> [String: Any] {
      var record: [String: Any] = [
        "id": "r-\(key)-\(index)", "source": index % 2 == 0 ? "codex.session" : "manual.note", "device": "fictional-mac",
        "kind": "span", "t_start": DeviceProtocol.formatRFC3339(at(index)),
        "t_end": DeviceProtocol.formatRFC3339(at(index, extra: index == 8 ? 0 : 1400)),
        "title": "\(title) \(index + 1)", "body": "\(quote) \(index + 1)", "sensitivity": "public"
      ]
      if ProcessInfo.processInfo.environment["TACIT_VIEWER_FIXTURE_DETAIL"] != nil && index % 4 < 2 {
        record["device"] = "fictional-studio-MacBook-Pro"
      }
      if let fixture = icon(index) {
        record["source"] = fixture.source
        record["title"] = "\(fixture.name ?? "unknown") · 样例窗口"
        if let app = fixture.app { record["context"] = ["app": app] }
      }
      return record
    }

    func item(_ index: Int) -> [String: Any] {
      let row = record(index)
      var item: [String: Any] = [
        "id": "s-\(key)-\(index)", "title": "\(name) · \(title) \(index + 1)",
        "description": overview, "t_start": row["t_start"]!, "t_end": row["t_end"]!,
        "active_seconds": index == 8 ? 0 : (index == 5 ? 400 : 1400),
        "sources": [row["source"]!], "devices": [row["device"]!], "record_ids": [row["id"]!],
        "evidence": [], "project_id": "tide", "thread_id": "interview"
      ]
      if let fixture = icon(index) {
        item["title"] = "来源样例：\(fixture.label)"
        item["apps"] = [fixture.activityApp]
      }
      return item
    }

    func sparseInterview() -> [String: Any] {
      var interview = item(4)
      interview["t_end"] = DeviceProtocol.formatRFC3339(at(8))
      interview["active_seconds"] = 1200
      interview["active_intervals"] = [
        ["start": DeviceProtocol.formatRFC3339(at(4)), "end": DeviceProtocol.formatRFC3339(at(4, extra: 600))],
        ["start": DeviceProtocol.formatRFC3339(at(7, extra: 1200)), "end": DeviceProtocol.formatRFC3339(at(8))],
      ]
      return interview
    }

    var indices: Range<Int> { 0..<(timelineIcons.isEmpty ? 22 : timelineIcons.count) }
    var items: [[String: Any]] { indices.reversed().map(item) }
    var records: [[String: Any]] { indices.reversed().map(record) }
  }

  private static func payload(url: URL) -> [String: Any]? {
    let calendar = Calendar.current
    let lastDay = calendar.date(byAdding: .day, value: -1, to: calendar.startOfDay(for: .now))!
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    let from = query.first { $0.name == "from" }?.value.flatMap(ViewerTime.parse)
    let day = Day(date: calendar.startOfDay(for: from ?? lastDay))
    let today = Day(date: calendar.startOfDay(for: .now))
    let key = url.lastPathComponent
    switch url.path {
    case "/v1/health": return ["ok": true]
    case "/v1/status": return ["distill": ["last_ok_at": DeviceProtocol.formatRFC3339(.now)]]
    case "/v1/settings/hub" where testsSettings: return ["port": 47823, "listen": "127.0.0.1", "lan": false, "locked": false]
    case "/v1/settings/devices" where testsSettings:
      let devices = [("tide-workstation", "潮声工作台", "mac", "admin"), ("tide-phone", "采访手机", "android", "view"),
                     ("archive-windows", "档案电脑", "windows", "admin")]
      return ["lan": ["open": true, "port": 47824, "addrs": []], "current_device_id": "tide-workstation",
              "devices": devices.map { id, name, platform, role in
                ["id": id, "name": name, "platform": platform, "role": role, "paired_at": DeviceProtocol.formatRFC3339(.now),
                 "last_seen": DeviceProtocol.formatRFC3339(.now.addingTimeInterval(-60)), "records": 0, "pending_changes": 0]
              }]
    case "/v1/settings/relay" where testsSettings:
      return ["mode": "custom", "sync": true, "url": "https://relay.example.com", "connected": true, "unprocessable": 0,
              "last_fetch_at": DeviceProtocol.formatRFC3339(.now.addingTimeInterval(-60)),
              "devices": [["device": "tide-phone", "pending": 2]], "retiring": [],
              "usage": ["day": today.key, "requests": 18, "by_kind": [:]]]
    case "/v1/settings/agents" where testsSettings:
      return ["tools": ["claude-code", "codex", "claude-desktop", "antigravity"].map {
        ["id": $0, "label": AgentTools.auditTool(id: $0).label,
         "installed": $0 != "antigravity", "connected": $0 == "codex", "partial": false]
      }, "other_mcp": ["command": "tacit", "args": ["mcp", "--stdio"]]]
    case "/v1/pending": return ["pending": []]
    case "/v1/speakers": return ["speakers": []]
    case "/v1/projects":
      return ["projects": [["id": "tide", "name": name, "brief": overview, "confirmed": true]]]
    case "/v1/projects/tide": return ["id": "tide", "name": name, "brief": overview]
    case "/v1/projects/tide/context":
      return ["threads": [["id": "interview", "project_id": "tide", "title": title, "brief": overview,
        "status": "active", "open": [localized("页码等馆员确认。", "The archivist still needs to confirm the page numbers.")]]]]
    case "/v1/threads/interview": return ["id": "interview", "title": title, "brief": overview]
    case "/v1/timeline":
      let items = query.contains { $0.name == "q" } ? Array(day.items.prefix(2)) : day.items
      return ["days": [["date": day.key, "items": items]]]
    case "/v1/days/active": return ["dates": [today.key, day.key]]
    case "/v1/records":
      let results = query.first { $0.name == "q" }?.value.map {
        let term = $0 == "潮声" || $0.lowercased() == "tide"
        return term ? day.records : []
      }
      return ["records": results ?? day.records]
    case "/v1/history/segments":
      return ["segments": day.indices.map { index in
        let record = day.record(index)
        return ["id": "g-\(index)", "kind": "app", "start_ms": day.at(index).timeIntervalSince1970 * 1000,
          "end_ms": day.at(index, extra: 1400).timeIntervalSince1970 * 1000, "active_seconds": 1400,
          "record_ids": [record["id"]!], "private": 0,
          "apps": [day.icon(index)?.activityApp ?? ["source": record["source"]!, "records": 1, "seconds": 1400]]] as [String: Any]
      }]
    case let path where path.hasPrefix("/v1/days/"):
      guard let date = TimelineDay.date(key) else { return nil }
      let target = Day(date: date)
      if testsSettings { return ["date": key, "detail": ["summary": overview, "items": target.items]] }
      var items = (0..<22).reversed().filter { !(4...7).contains($0) }.map(target.item)
      var sparse = target.sparseInterview()
      if target.key == today.key {
        sparse["excerpt"] = sparse["description"]
        sparse["apps"] = [] as [[String: String]]
        return ["date": key, "detail": ["summary": overview, "items": items], "drafts": [sparse]]
      }
      items.append(sparse)
      return ["date": key, "detail": ["summary": overview, "items": items]]
    case let path where path.hasPrefix("/v1/records/"):
      // IDs include the fixture date so the same record opens from search or the timeline.
      guard key.hasPrefix("r-"), let date = TimelineDay.date(String(key.dropFirst(2).prefix(10))),
            let index = Int(key.dropFirst(13)), (0..<22).contains(index) else { return nil }
      return Day(date: date).record(index)
    case let path where path.hasPrefix("/v1/timeline/record/"):
      return ["date": String(key.dropFirst(2).prefix(10))]
    default: return nil
    }
  }
}

@Test @MainActor func searchFilterSendsInclusiveLocalDaysAndAnExactSourceWithoutKeywords() throws {
  let first = try #require(TimelineDay.date("2026-11-26"))
  let last = try #require(TimelineDay.date("2026-11-27"))
  let filter = TimelineSearchReading.Filter(days: first...last, source: "mac.audio")
  var query = HubAPI.RecordQuery()
  filter.apply(to: &query)
  #expect(query.q == nil)
  #expect(query.source == "mac.audio")
  #expect(query.from == ViewerTime.dayQuery(first).from)
  #expect(query.to == ViewerTime.dayQuery(last).to)
}

private struct PanelAppearanceProbe: NSViewRepresentable {
  let read: (EnvironmentValues) -> Void
  func makeNSView(context: Context) -> NSView { NSView() }
  func updateNSView(_ nsView: NSView, context: Context) { read(context.environment) }
}

@MainActor @Test func unsavedAccentUsesTheSameDefaultInTheReaderAndWidgetWithoutWritingPreferences() throws {
  _ = NSApplication.shared
  let suite = "test.tacit.reader-appearance.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  var observed: EnvironmentValues?
  let host = NSHostingView(rootView: ViewerAppearanceScope {
    PanelAppearanceProbe { observed = $0 }
  }.defaultAppStorage(preferences))
  _ = host.fittingSize
  let environment = try #require(observed)
  let expected = Palette.accent.resolve(in: environment)
  #expect(environment.viewerAccent.resolve(in: environment) == expected)
  #expect(ViewerTheme(preference: nil).accent.resolve(in: environment) == expected)
  #expect(preferences.persistentDomain(forName: suite)?[ViewerTheme.preferenceKey] == nil)
}

@MainActor @Test func returningToSystemClearsTheLiveReaderWindowOverride() async throws {
  _ = NSApplication.shared
  let suite = "test.tacit.reader-window-appearance.\(UUID().uuidString)"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let window = NSWindow(contentRect: .init(x: -4000, y: -4000, width: 180, height: 60),
                        styleMask: .borderless, backing: .buffered, defer: false)
  defer { window.orderOut(nil) }
  let host = NSHostingView(rootView: ViewerAppearanceScope {
    BehindWindowMaterial().frame(width: 160, height: 32)
  }.defaultAppStorage(defaults))
  window.contentView = host
  _ = host.fittingSize
  for mode in [ViewerAppearance.dark, .light, .system] {
    defaults.set(mode.rawValue, forKey: ViewerAppearance.preferenceKey)
    let expected: NSAppearance.Name? = mode == .system ? nil : mode == .dark ? .darkAqua : .aqua
    for _ in 0..<50 {
      host.layoutSubtreeIfNeeded()
      if window.appearance?.name == expected { break }
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(window.appearance?.name == expected)
  }
}

@MainActor @Test func menuPanelUsesTheSavedModeAndAccentWhenReopened() async throws {
  let suite = "test.tacit.panel-appearance.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 180, height: 60), styleMask: [.borderless], backing: .buffered, defer: false)
  defer { panel.orderOut(nil) }
  let saved: [(ViewerAppearance, ViewerTheme, Color)] = [
    (.dark, .plum, Palette.dynamic(0x80536E, 0xD0A1C0)),
    (.light, .blue, Palette.dynamic(0x42658B, 0x91B2D8)),
    (.system, .jade, Palette.dynamic(0x3B7468, 0x7DB8A9)),
  ]
  for (mode, theme, expected) in saved {
    preferences.set(mode.rawValue, forKey: ViewerAppearance.preferenceKey)
    preferences.set(theme.rawValue, forKey: ViewerTheme.preferenceKey)
    var observed: EnvironmentValues?
    let probe = PanelAppearanceProbe { observed = $0 }.frame(width: 160, height: 32)
    let host = StatusPanel.installContent(probe, in: panel, preferences: preferences)
    _ = host.fittingSize
    let environment = try #require(observed)
    if let scheme = mode.colorScheme {
      #expect(environment.colorScheme == scheme)
      #expect(panel.appearance?.name == (scheme == .dark ? .darkAqua : .aqua))
    } else { #expect(panel.appearance == nil) }
    #expect(environment.viewerAccent.resolve(in: environment) == expected.resolve(in: environment))
    #expect(preferences.string(forKey: ViewerTheme.preferenceKey) == theme.rawValue)
  }
}
