import Foundation
import Testing
@testable import Collector
@testable import CollectorCore
@testable import AudioStore

/// 2026-12-07 用户报告：后台一时没回话时，时间线换成了首次安装的准备清单。
@Test func timelineKeepsItsContentWhileTheBackendIsBrieflyBusy() {
  var watch = BackendWatch()
  let start = Date(timeIntervalSince1970: 1_800_000_000)
  // 这次运行里后台还没好过：照实显示正在准备。
  #expect(watch.update(.preparing, at: start) == .preparing)
  #expect(watch.update(nil, at: start.addingTimeInterval(3)) == nil)
  // 好过以后，十几秒内没回话不算。
  #expect(watch.update(.failed("busy"), at: start.addingTimeInterval(10)) == nil)
  #expect(watch.inDoubt)
  #expect(watch.update(.failed("busy"), at: start.addingTimeInterval(24)) == nil)
  #expect(watch.update(nil, at: start.addingTimeInterval(25)) == nil)
  #expect(!watch.inDoubt)
  // 连续 15 秒都不行才显示。
  #expect(watch.update(.failed("down"), at: start.addingTimeInterval(30)) == nil)
  #expect(watch.update(.failed("down"), at: start.addingTimeInterval(45)) == .failed("down"))
}

private final class ProjectRemovalStub: URLProtocol, @unchecked Sendable {
  static func api() -> HubAPI {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [Self.self]
    return HubAPI(base: { URL(string: "http://tacit-project-removal.invalid")! }, token: { "fictional" },
                  configuration: configuration, busyRetryDelays: [])
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url else { return }
    let ok = request.httpMethod == "DELETE" && url.path == "/v1/projects/tide"
    let body = ok ? #"{"ok":true}"# : (url.path == "/v1/projects" ? #"{"projects":[]}"# : #"{"error":"fictional"}"#)
    let status = ok || url.path == "/v1/projects" ? 200 : 404
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}

/// 2026-12-07 用户报告：移除项目后跳到时间线，内容是空的。移除项目不删原始记录，时间线读过的内容要留着。
@MainActor @Test func removingAProjectReturnsToTheTimelineWithItsContent() async throws {
  let suite = "test.tacit.project-removal.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ProjectRemovalStub.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let day = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
  let timeline = store.reading.state { ReviewDayReading(day: day) }
  timeline.diary.value = .some(nil)
  timeline.expanded = "segment"

  store.section = .project("tide")
  let revision = store.revision
  try await store.removeProject("tide")

  #expect(store.section == .review)
  #expect(store.revision == revision)
  let shown = store.reading.state { ReviewDayReading(day: day) }
  #expect(shown === timeline)
  #expect(shown.diary.value != nil)
  #expect(shown.expanded == "segment")
}

private final class FlickeringProjectsStub: URLProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var reads = 0
  static func api() -> HubAPI {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [Self.self]
    return HubAPI(base: { URL(string: "http://tacit-flickering-projects.invalid")! }, token: { "fictional" },
                  configuration: configuration, busyRetryDelays: [])
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url else { return }
    let body: String
    if url.path == "/v1/projects" {
      // 同步中途的那一次读不到这个项目，之后又有了。
      let read = Self.lock.withLock { Self.reads += 1; return Self.reads }
      body = read == 1 ? #"{"projects":[]}"# : #"{"projects":[{"id":"tide","name":"Tide","confirmed":true}]}"#
    } else {
      body = #"{"error":"fictional"}"#
    }
    let status = url.path == "/v1/projects" ? 200 : 404
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor @Test func addingANoteKeepsTheDayVisibleAndWakesTheReaderImmediately() throws {
  let suite = "test.tacit.note-refresh.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ProjectRemovalStub.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let day = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
  let timeline = store.reading.state { ReviewDayReading(day: day) }
  timeline.diary.value = .some(nil)
  var writes = 0
  store.onRevision = { writes += 1 }
  let key = store.contentKey
  store.didAddNote()
  #expect(store.contentKey != key)
  #expect(store.reading.state { ReviewDayReading(day: day) }.diary.value != nil)
  #expect(writes == 1)
  store.applyRemoteSync(dropContent: true, contentChanged: false)
  #expect(store.reading.state { ReviewDayReading(day: day) }.diary.value == nil)
  #expect(writes == 1)
}

/// 2026-12-07：同步来的只是整理结果的增删时，原地重读，不清空正在看的内容；原始记录被删时照旧立即撤下。
@MainActor @Test func derivedSyncChangesRefreshInPlace() async throws {
  let suite = "test.tacit.sync-refresh.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ProjectRemovalStub.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let day = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
  let timeline = store.reading.state { ReviewDayReading(day: day) }
  timeline.diary.value = .some(nil)
  let refresh = store.contentRefresh

  store.applyRemoteSync(dropContent: false, contentChanged: true)
  #expect(store.reading.state { ReviewDayReading(day: day) }.diary.value != nil)
  // 合并成一次重读（约 0.8 秒后）。全量测试里主线程会被别的测试占住好几秒（实测 0.8 秒的等待 5.1 秒才醒），
  // 这里的检查和重读排在同一个主线程上，上限放宽到 20 秒，免得在重读轮到之前就判失败。
  let deadline = ContinuousClock.now + .seconds(20)
  while store.contentRefresh == refresh, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(50)) }
  #expect(store.contentRefresh == refresh + 1)

  store.applyRemoteSync(dropContent: true, contentChanged: true)
  #expect(store.reading.state { ReviewDayReading(day: day) }.diary.value == nil)
}

/// 2026-12-07 用户报告：全部记录页滚动、悬停卡顿。泳道归属按记录算一次，和每条记录的来源一致。
@Test func strataLanesFollowEachRecordsSource() throws {
  func record(_ id: String, _ source: String) throws -> HistoryRecord {
    try HubJSON.decoder().decode(HistoryRecord.self, from: Data("""
      {"id":"\(id)","source":"\(source)","device":"fictional-mac","kind":"span","t_start":"2026-12-07T09:00:00Z","title":"t","sensitivity":"public"}
      """.utf8))
  }
  let records = try [record("a", "mac.audio"), record("b", "mac.screen"), record("c", "mac.audio"), record("d", "mac.browser")]
  let layout = StrataLayout(records)
  #expect(layout.lanes == [.screen, .browser, .voice])
  #expect(layout.laneIndex.map { layout.lanes[$0] } == records.map { Lane.of($0.source) })
}

/// 2026-12-07 审查发现：麦克风和会议声音同时在录，说话时长不能把重叠的部分算两遍。
@Test func recoverySpeechCountsOverlappingTracksOnce() {
  let start = Date(timeIntervalSince1970: 1_800_000_000)
  func clip(_ file: String, _ track: AudioTrack, _ from: TimeInterval, _ to: TimeInterval) -> RecoverableRecording.Clip {
    .init(segment: .init(file: file, track: track, start: start.addingTimeInterval(from), end: start.addingTimeInterval(to), dbfs: -20),
          fingerprint: file)
  }
  let recording = RecoverableRecording(
    id: "fictional", start: LocalTime.iso(start), end: LocalTime.iso(start.addingTimeInterval(60)), reason: .skipped, version: "v",
    clips: [clip("mic-1.enc", .mic, 0, 10), clip("sys-1.enc", .sys, 5, 12), clip("mic-2.enc", .mic, 20, 25)])
  #expect(recording.speechSeconds == 17)
}

/// 2026-12-07 审查发现：项目页加载过更早的日期后，“最近的进展”不再更新。重读时只换第一页，更早的日期留着。
@Test func projectProgressRefreshKeepsEarlierDays() throws {
  func result(_ dates: [String], next: String?) throws -> HubAPI.TimelineResult {
    let days = dates.map { #"{"date":"\#($0)","items":[]}"# }.joined(separator: ",")
    let cursor = next.map { #""\#($0)""# } ?? "null"
    return try HubJSON.decoder().decode(HubAPI.TimelineResult.self, from: Data(#"{"days":[\#(days)],"next_cursor":\#(cursor)}"#.utf8))
  }
  let shown = try result(["2026-12-07", "2026-12-05", "2026-12-01", "2026-11-28"], next: "2026-11-28")
  let fresh = try result(["2026-12-08", "2026-12-07"], next: "2026-12-07")
  let merged = ProjectPage.refreshed(fresh, keepingEarlierFrom: shown)
  #expect(merged.days.map(\.date) == ["2026-12-08", "2026-12-07", "2026-12-05", "2026-12-01", "2026-11-28"])
  #expect(merged.nextCursor == "2026-11-28")
  // 2026-12-08 审查发现：新的第一页比之前读到的还早，就从新的位置往前翻，不沿用旧游标重复取。
  let reaching = try result(["2026-12-05", "2026-11-20"], next: "2026-11-20")
  #expect(ProjectPage.refreshed(reaching, keepingEarlierFrom: shown) == reaching)
  // 2026-12-08 审查发现：断网时只拿到本机缓存的几天、没有游标，不能把已经读到的更早日期收掉。
  let offline = try result(["2026-12-07"], next: nil)
  let kept = ProjectPage.refreshed(offline, keepingEarlierFrom: shown)
  #expect(kept.days.map(\.date) == ["2026-12-07", "2026-12-05", "2026-12-01", "2026-11-28"])
  #expect(kept.nextCursor == "2026-11-28")
}

/// 每个测试一个主机名，各自按顺序回一串项目列表；读完最后一份就一直回它。
private final class SequencedProjectsStub: URLProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var lists: [String: [String]] = [:]
  static func api(_ responses: [[String]]) -> HubAPI {
    let host = "tacit-projects-\(UUID().uuidString.lowercased()).invalid"
    lock.withLock {
      lists[host] = responses.map { ids in
        #"{"projects":["# + ids.map { #"{"id":"\#($0)","name":"\#($0)","confirmed":true}"# }.joined(separator: ",") + "]}"
      }
    }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [Self.self]
    return HubAPI(base: { URL(string: "http://\(host)")! }, token: { "fictional" }, configuration: configuration, busyRetryDelays: [])
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url, let host = url.host else { return }
    var body = #"{"error":"fictional"}"#, status = 404
    if url.path == "/v1/projects" {
      body = Self.lock.withLock {
        var queue = Self.lists[host] ?? [#"{"projects":[]}"#]
        let next = queue.count > 1 ? queue.removeFirst() : queue[0]
        Self.lists[host] = queue
        return next
      }
      status = 200
    }
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}

/// 2026-12-08 审查发现：整份缓存清掉后，侧栏的项目名也要马上撤下，不等之后的读取成功。
@MainActor @Test func wipingTheCacheClearsProjectNamesAtOnce() async throws {
  let suite = "test.tacit.wipe-projects.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: SequencedProjectsStub.api([["harbor"]]), device: "fictional-mac", controls: nil, preferences: preferences)
  await store.refreshShared()
  #expect(store.projects.map(\.id) == ["harbor"])
  store.discardAfterWipe()
  #expect(store.projects.isEmpty)
}

/// 2026-12-08 审查发现：内容已经换新后，晚到的旧请求出错不能遮住新内容。
@MainActor @Test func lateFailuresAfterNewerContentAreDropped() async throws {
  let suite = "test.tacit.late-failure.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: SequencedProjectsStub.api([[]]), device: "fictional-mac", controls: nil, preferences: preferences)
  let loader = Loader<String>()
  loader.value = "new"
  await loader.run {
    try await store.whileCurrent {
      store.revision += 1
      throw HubError(message: "fictional timeout", status: 0)
    }
  }
  #expect(loader.value == "new")
  #expect(loader.error == nil)
  // 内容没变时照常报错。
  await loader.run { try await store.whileCurrent { throw HubError(message: "fictional timeout", status: 0) } }
  #expect(loader.error != nil)
}

/// 这三个测试共用 ViewerStore.projectRecheckDelay。并行时一个测试结束就把它改回 3 秒，
/// 另一个还在等两次复查，会超过 5 秒的期限，所以依次跑。
@Suite(.serialized) @MainActor struct ProjectRecheckTests {
  /// 2026-12-07 审查发现：项目在别的设备或 AI 工具里被移除，同步过来后开着的项目页也回到时间线。
  @Test func aProjectRemovedElsewhereClosesItsPage() async throws {
    let suite = "test.tacit.project-removed-elsewhere.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: ProjectRemovalStub.api(), device: "fictional-mac", controls: nil, preferences: preferences)
    store.section = .project("tide")
    ViewerStore.projectRecheckDelay = .milliseconds(100)
    defer { ViewerStore.projectRecheckDelay = .seconds(3) }

    store.applyRemoteSync(dropContent: false, contentChanged: false)
    let deadline = ContinuousClock.now + .seconds(5)
    while store.section != .review, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(50)) }
    #expect(store.section == .review)
  }

  /// 2026-12-07 审查发现：同步中途项目列表一时缺了正在看的项目，不能就此退出项目页。
  @Test func aProjectMissingForAMomentKeepsItsPage() async throws {
    let suite = "test.tacit.project-flicker.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: FlickeringProjectsStub.api(), device: "fictional-mac", controls: nil, preferences: preferences)
    store.section = .project("tide")
    ViewerStore.projectRecheckDelay = .milliseconds(100)
    defer { ViewerStore.projectRecheckDelay = .seconds(3) }

    store.applyRemoteSync(dropContent: false, contentChanged: false)
    let deadline = ContinuousClock.now + .seconds(5)
    while store.projects.isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(50)) }
    #expect(store.projects.map(\.id) == ["tide"])
    #expect(store.section == .project("tide"))
  }

  /// 2026-12-08 审查发现：两次读取缺的是不同项目，不能就此关掉正在看的项目页；两次都缺同一个才算移除。
  @Test func projectPagesCloseOnlyWhenTheSameProjectIsMissingTwice() async throws {
    let suite = "test.tacit.project-twice.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: SequencedProjectsStub.api([["harbor"], ["meadow"], ["meadow", "harbor"]]),
                            device: "fictional-mac", controls: nil, preferences: preferences)
    store.section = .project("meadow")
    store.section = .project("harbor")
    ViewerStore.projectRecheckDelay = .milliseconds(100)
    defer { ViewerStore.projectRecheckDelay = .seconds(3) }

    store.applyRemoteSync(dropContent: false, contentChanged: false)
    let deadline = ContinuousClock.now + .seconds(5)
    while store.projects.count < 2, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(50)) }
    #expect(Set(store.projects.map(\.id)) == ["meadow", "harbor"])
    #expect(store.section == .project("harbor"))
  }
}
