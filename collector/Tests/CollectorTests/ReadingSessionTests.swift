import AppKit
import Testing
@testable import Collector
@testable import CollectorCore

private final class HeldDetailRequest: ViewerFixtureProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var next: (@Sendable (HeldDetailRequest) -> Void)?

  static func interceptNext(_ action: @escaping @Sendable (HeldDetailRequest) -> Void) {
    lock.withLock { next = action }
  }

  override func startLoading() {
    let action = Self.lock.withLock {
      defer { Self.next = nil }
      return Self.next
    }
    if let action { action(self) } else { super.startLoading() }
  }

  func reply() { super.startLoading() }
}

@MainActor @Test func macLateDetailRetryPreservesTheNewlyLoadedRevision() async throws {
  let suite = "test.tacit.detail-retries.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: HeldDetailRequest.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let taskLocation = ReadingSession.Location(path: [.thread("interview")])
  let taskPage = ThreadPage(id: "interview", store: store, location: taskLocation)

  func check(_ load: @escaping @MainActor () async -> Void, loaded: () -> Int?, hasContent: () -> Bool) async {
    HeldDetailRequest.interceptNext { $0.client?.urlProtocol($0, didFailWithError: URLError(.badServerResponse)) }
    await load()
    #expect(loaded() == nil)

    let (requests, pending) = AsyncStream<HeldDetailRequest>.makeStream()
    HeldDetailRequest.interceptNext { pending.yield($0); pending.finish() }
    let retry = Task { await load() }
    for await delayed in requests {
      store.revision += 1
      await load()
      #expect(hasContent())
      #expect(loaded() == store.revision)
      delayed.reply()
    }
    await retry.value
    #expect(loaded() == store.revision)
  }

  func taskState() -> TaskReading { store.reading.state(taskLocation) { TaskReading() } }
  await check(taskPage.load, loaded: { taskState().loadedRevision }, hasContent: { taskState().detail.value != nil })
}

@MainActor @Test func macDataRevisionDiscardsBothReadersBeforeReload() async throws {
  let suite = "test.tacit.reader-revision.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let day = try #require(TimelineDay.date("2025-12-30"))
  let diary = try #require(try await store.dataSource.diary(day))
  let item = try #require(diary.detail?.items?.first)
  let id = try #require(item.recordIds?.first)
  let original = try await store.dataSource.record(id)
  store.showDayRecords(day, record: id)
  store.path = [.thread("example")]
  let dayState = store.reading.state { ReviewDayReading(day: day) }
  dayState.diary.value = diary
  dayState.activityIntervals = TimelineActivity.confirmedIntervals(for: [item], on: day)
  dayState.detailed.selection = .record(id)
  dayState.detailed.activity.value = .init(segments: [], conversations: [], missing: [original.record])
  let taskLocation = store.readingLocation(for: .thread("example"), in: .reading)
  let task = store.reading.state(taskLocation) { TaskReading() }
  task.detail.value = try await store.dataSource.thread("interview", level: "detail")
  task.evidence.value = try HubJSON.decoder().decode([Evidence].self, from: Data(#"[{"id":"fictional","title":"Old evidence","t_start":"2025-12-30T12:00:00Z"}]"#.utf8))

  store.showSettings(.advanced)
  store.path = [.runtime, .reviewRecord(id)]
  let settingsLocation = store.readingLocation(for: .reviewRecord(id), in: .settings)
  let settings = store.session(in: .settings)
  settings.state(settingsLocation) { RecordReading() }.detail = original
  let reading = store.reading
  var localNotifications = 0
  store.onRevision = { localNotifications += 1 }
  store.applyRemoteSync(dropContent: false, contentChanged: true)
  #expect(store.reading === reading)
  #expect(store.session(in: .settings) === settings)

  store.applyRemoteSync(dropContent: true, contentChanged: true)
  #expect(localNotifications == 0)
  #expect(store.path == [.runtime, .reviewRecord(id)])
  #expect(store.session(in: .settings).state(settingsLocation) { RecordReading() }.detail == nil)
  store.closeSettings()
  #expect(store.path == [.thread("example")])
  #expect(store.reviewDay == day)
  #expect(store.historyFocus == nil)
  let nextDay = store.reading.state { ReviewDayReading(day: day) }
  #expect(nextDay.diary.value == nil)
  #expect(nextDay.activityIntervals.isEmpty)
  #expect(nextDay.detailed.selection == nil)
  #expect(nextDay.detailed.activity.value == nil)
  let nextTask = store.reading.state(taskLocation) { TaskReading() }
  #expect(nextTask.detail.value == nil)
  #expect(nextTask.evidence.value == nil)

  // A result from a detached reader can never be retrieved from the new session.
  task.detail.value = try await store.dataSource.thread("interview", level: "detail")
  #expect(store.reading.state(taskLocation) { TaskReading() }.detail.value == nil)
  store.revision += 1
  #expect(localNotifications == 1)
  #expect(store.reading.state { ReviewDayReading(day: day) } !== nextDay)
}

@MainActor @Test func editingKeepsTheReadersPlaceWithoutTheOldContent() throws {
  let suite = "test.tacit.reader-place.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let day = try #require(TimelineDay.date("2026-11-17"))
  let before = store.reading.state { ReviewDayReading(day: day) }
  before.expanded = "bottom-segment"
  before.compactPosition = ReadingPosition(offset: 900)
  before.records.value = []
  before.detailed.selection = .record("edited")
  before.detailed.lane = .agent

  store.revision += 1
  let edited = store.reading.state { ReviewDayReading(day: day) }
  #expect(edited !== before)
  #expect(edited.records.value == nil)
  #expect(edited.expanded == "bottom-segment")
  #expect(edited.compactPosition.offset == 900)
  #expect(edited.detailed.selection == .record("edited"))
  #expect(edited.detailed.lane == .agent)

  // 别的设备同步来的改动可能已经删掉选中的那条。
  store.applyRemoteSync(dropContent: true, contentChanged: true)
  let synced = store.reading.state { ReviewDayReading(day: day) }
  #expect(synced.compactPosition.offset == 900)
  #expect(synced.detailed.selection == nil)
}

@MainActor @Test func eachSidebarPageReopensWhereItWasLeft() throws {
  let suite = "test.tacit.sidebar-place.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let day = try #require(TimelineDay.date("2026-11-17"))

  store.section = .search
  store.timelineSearch = "潮声"
  let search = store.reading.state { TimelineSearchReading() }
  search.expanded = "matching-segment"
  store.path = [.reviewRecord("opened-from-search")]

  // 点一条原文会换到时间线的详细档；这不是用户选的档位，搜索页也还在原处。
  store.showDayRecords(day, record: "record-1")
  #expect(store.timelineDensity == .detailed)
  #expect(store.path.isEmpty)
  store.section = .search
  #expect(store.reading.state { TimelineSearchReading() } === search)
  #expect(store.path == [.reviewRecord("opened-from-search")])

  store.section = .review
  #expect(store.reviewDay == day)
  #expect(store.timelineDensity == .detailed)
  store.showReview()
  #expect(store.timelineDensity == .compact)
  #expect(preferences.string(forKey: TimelineDensity.preferenceKey) == nil)

  // 关窗、锁屏后，没开着的页面只留看到哪，正文重新读。
  search.result = .init(filter: .init(), query: "潮声", revision: 0, refresh: 0, binding: .local, segments: [], labeledProjectDays: [], records: [],
                        segmentCursor: nil, recordCursor: nil)
  store.forgetParkedContent()
  store.section = .search
  let reopened = store.reading.state { TimelineSearchReading() }
  #expect(reopened.result == nil)
  #expect(reopened.expanded == "matching-segment")
  store.section = .review

  store.clearViewerCacheState()
  store.section = .search
  #expect(store.reading.state { TimelineSearchReading() } !== search)
  #expect(store.path.isEmpty)
}

@MainActor @Test func clearSearchFiltersAlsoClearsTheSelectedProject() {
  let reading = TimelineSearchReading()
  reading.filter.project = "garden"
  #expect(reading.filter.isActive)
  reading.filter.source = "manual.note"
  reading.markedOnly = true
  reading.clearFilters()
  #expect(reading.filter == .init())
  #expect(!reading.filter.isActive)
  #expect(!reading.markedOnly)
}

@MainActor @Test func macSettingsDetailStackDiscardsOnlyItsOwnStateUntilCacheOrBindingReset() throws {
  let suite = "test.tacit.settings-reads.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let route = Route.reviewRecord("fictional-original")
  store.path = [route]
  let readingLocation = store.readingLocation(for: route, in: .reading)
  let reading = store.reading.state(readingLocation) { RecordReading() }
  reading.showOriginal = true

  store.showSettings(.advanced)
  store.path = [.runtime, route]
  let location = store.readingLocation(for: route, in: .settings)
  #expect(location.path == [.runtime, route])
  let settings = store.session(in: .settings).state(location) { RecordReading() }
  #expect(settings !== reading)
  #expect(settings.showOriginal == nil)
  store.path.removeLast()
  store.path.append(route)
  #expect(store.session(in: .settings).state(location) { RecordReading() } !== settings)

  let maintenanceSession = store.session(in: .settings)
  store.selectSettingsGroup(.privacy)
  #expect(store.atSettingsRoot)
  #expect(store.session(in: .settings) !== maintenanceSession)
  let privacySession = store.session(in: .settings)
  store.closeSettings()
  #expect(store.path == [route])
  #expect(store.reading.state(readingLocation) { RecordReading() } === reading)
  #expect(store.session(in: .settings) !== privacySession)

  for reset in [store.clearViewerCacheState, store.resetForBindingChange] {
    store.path = [route]
    let previousReader = store.reading
    store.showSettings(.advanced)
    store.path = [.runtime, route]
    let previousSettings = store.session(in: .settings)
    reset()
    #expect(store.settingsPresented)
    #expect(store.atSettingsRoot)
    #expect(store.reading !== previousReader)
    #expect(store.session(in: .settings) !== previousSettings)
    store.closeSettings()
    #expect(store.path.isEmpty)
  }
}

@MainActor @Test func macScrollRestorationWaitsForAppKitLayoutAndYieldsToUserScroll() async throws {
  _ = NSApplication.shared
  let frame = CGRect(x: 0, y: 0, width: 300, height: 150)
  let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
  window.isReleasedWhenClosed = false
  defer { window.close() }
  let scroll = NSScrollView(frame: frame)
  let document = NSView(frame: CGRect(x: 0, y: 0, width: 300, height: 220))
  scroll.documentView = document
  window.contentView = scroll
  let probe = ReadingPositionProbe.Probe(frame: .zero)
  document.addSubview(probe)
  defer { probe.stop() }

  // Wait for the queued AppKit connection, without guessing how many
  // milliseconds the main actor will take to run it under load.
  func afterLayout() async {
    await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
  }
  func move(to offset: CGFloat) {
    scroll.contentView.scroll(to: CGPoint(x: 0, y: offset))
    scroll.reflectScrolledClipView(scroll.contentView)
  }

  let delayed = ReadingPosition(offset: 1200)
  probe.configure(delayed, ready: true)
  await afterLayout()
  #expect(delayed.offset == 1200)
  #expect(scroll.contentView.bounds.minY < 1200)
  document.setFrameSize(CGSize(width: 300, height: 1900))
  await afterLayout()
  #expect(abs(scroll.contentView.bounds.minY - 1200) < 1)

  // The data can be invalidated while a lazy list is waiting to grow.
  move(to: 0)
  document.setFrameSize(CGSize(width: 300, height: 220))
  let refreshing = ReadingPosition(offset: 1200)
  probe.configure(refreshing, ready: true)
  await afterLayout()
  probe.configure(refreshing, ready: false)
  try await Task.sleep(for: .milliseconds(320))
  #expect(refreshing.offset == 1200)
  document.setFrameSize(CGSize(width: 300, height: 1900))
  probe.configure(refreshing, ready: true)
  await afterLayout()
  #expect(abs(scroll.contentView.bounds.minY - 1200) < 1)

  move(to: 0)
  document.setFrameSize(CGSize(width: 300, height: 220))
  let cancelled = ReadingPosition(offset: 1200)
  probe.configure(cancelled, ready: true)
  await afterLayout()
  move(to: 31)
  NotificationCenter.default.post(name: NSScrollView.didLiveScrollNotification, object: scroll)
  #expect(cancelled.offset == 31)
  document.setFrameSize(CGSize(width: 300, height: 1900))
  await afterLayout()
  #expect(abs(scroll.contentView.bounds.minY - 31) < 1)

  let unreachable = ReadingPosition(offset: 4000)
  probe.configure(unreachable, ready: true)
  let deadline = ContinuousClock.now + .milliseconds(2200)
  while unreachable.offset == 4000, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
  #expect(unreachable.offset == scroll.contentView.bounds.minY)
  document.setFrameSize(CGSize(width: 300, height: 5000))
  await afterLayout()
  #expect(scroll.contentView.bounds.minY < 4000)
}

@Test func macHistoricalDateShowsAndAnnouncesYearInBothLanguages() throws {
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = try #require(TimeZone(secondsFromGMT: 0))
  let today = try #require(TimelineDay.date("2026-12-02", calendar: calendar))
  let old = try #require(TimelineDay.date("2025-12-30", calendar: calendar))
  #expect(ReviewDateStamp.showsYear(old, today: today, calendar: calendar))
  #expect(ReviewDateStamp.englishDate(old, today: today, calendar: calendar) == "December 30, 2025")
  #expect(ReviewDateStamp.accessibilityLabel(old, today: today, calendar: calendar, lang: .en) == "Tuesday, December 30, 2025")
  #expect(ReviewDateStamp.accessibilityLabel(old, today: today, calendar: calendar, lang: .zh) == "2025 年 12 月 30 日 星期二")
  #expect(!ReviewDateStamp.showsYear(today, today: today, calendar: calendar))
  #expect(ReviewDateStamp.englishDate(today, today: today, calendar: calendar) == "December 2")
}

/// 升级前点过“详细”的人存着 detailed；新工具栏没有切换开关，启动后要回到简约，键也删掉（2026-12-05）。
@MainActor @Test func savedDetailedDensityDoesNotStickAfterUpgrade() throws {
  let suite = "test.tacit.density.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  preferences.set(TimelineDensity.detailed.rawValue, forKey: TimelineDensity.preferenceKey)

  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
  #expect(store.timelineDensity == .compact)
  #expect(preferences.object(forKey: TimelineDensity.preferenceKey) == nil)

  // 从页脚或“…”进入详细档，返回回到简约；进出都不再写进偏好。
  store.showDayRecords(try #require(TimelineDay.date("2026-11-17")))
  #expect(store.timelineDensity == .detailed)
  store.timelineDensity = .compact
  #expect(store.timelineDensity == .compact)
  #expect(preferences.object(forKey: TimelineDensity.preferenceKey) == nil)
}
