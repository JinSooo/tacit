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

/// 2026-12-07 审查发现：项目在别的设备或 AI 工具里被移除，同步过来后开着的项目页也回到时间线。
@MainActor @Test func aProjectRemovedElsewhereClosesItsPage() async throws {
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

/// 2026-12-07 审查发现：同步中途项目列表一时缺了正在看的项目，不能就此退出项目页。
@MainActor @Test func aProjectMissingForAMomentKeepsItsPage() async throws {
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
  // 合并成一次重读（约 0.8 秒后）；测试机忙时多等一会儿。
  let deadline = ContinuousClock.now + .seconds(5)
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
  // 第一页已经是全部：就用它。
  let whole = try result(["2026-12-08"], next: nil)
  #expect(ProjectPage.refreshed(whole, keepingEarlierFrom: shown) == whole)
}
