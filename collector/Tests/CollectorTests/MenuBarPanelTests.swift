import AppKit
import Testing
@testable import Collector
import CollectorCore

@MainActor @Test func reopeningMenuBarKeepsTheLastSuccessfulLayoutUntilRefresh() async throws {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [MenuBarReadsStub.self]
  let api = HubAPI(base: { URL(string: "http://menu-bar.test")! }, token: { "fixture" }, configuration: configuration)
  let store = ViewerStore(api: api, device: "fixture", controls: nil)
  let model = MenuBarPanelModel()

  model.prepareToPresent(using: store)
  #expect(model.snapshot.hour == nil)
  #expect(model.snapshot.recent == nil)
  #expect(model.snapshot.staleRecentReadAt == nil)
  await model.load(using: store)
  let hour = try #require(model.snapshot.hour)
  let recent = try #require(model.snapshot.recent)
  #expect(hour.map(\.id) == ["fixture-span"])
  #expect(recent.map(\.id) == ["fixture-span"])
  #expect(model.snapshot.latestSegment?.title == "Sorting postcards")
  #expect(model.snapshot.latestSegment?.description == "Blue ones first.")

  model.presented = false
  model.prepareToPresent(using: store)
  #expect(model.snapshot.hour == hour)
  #expect(model.snapshot.recent == recent)
  #expect(model.snapshot.latestSegment?.title == "Sorting postcards")
  #expect(model.snapshot.staleRecentReadAt == nil)
}

private final class MenuBarReadsStub: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "menu-bar.test" }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let body: String
    let status: Int
    let today = Calendar.current.dateInterval(of: .day, for: Date())!
    switch request.url?.path {
    case "/v1/days/\(TimelineDay.key(today.start))":
      let start = DeviceProtocol.formatRFC3339(max(today.start, Date().addingTimeInterval(-60)))
      body = """
        {"date":"\(TimelineDay.key(today.start))","day_start":"\(DeviceProtocol.formatRFC3339(today.start))",
         "day_end":"\(DeviceProtocol.formatRFC3339(today.end))","detail":null,
         "drafts":[{"id":"fixture-draft","title":"Sorting postcards","excerpt":"Blue ones first.",
           "t_start":"\(start)","t_end":"\(start)","active_seconds":0,"sources":["manual.note"],"apps":[],
           "record_ids":["fixture-span"]}]}
        """
      status = 200
    case "/v1/records":
      let date = Date()
      let start = DeviceProtocol.formatRFC3339(date.addingTimeInterval(-60))
      let end = DeviceProtocol.formatRFC3339(date)
      body = """
        {"records":[{"id":"fixture-span","source":"mac.app","t_start":"\(start)","t_end":"\(end)"}]}
        """
      status = 200
    default:
      body = "{}"
      status = 404
    }
    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

@MainActor @Test func menuBarSeparatesCachedReadsFromFreshActivityAndSummaryStatus() throws {
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = TimeZone(identifier: "UTC")!
  let decoder = HubJSON.decoder()
  let empty = try decoder.decode(DayDiary.self, from: Data("""
    {"date":"2026-02-03","detail":{"items":[]}}
    """.utf8))
  let failed = try decoder.decode(DayDiary.self, from: Data("""
    {"date":"2026-02-03","failed":true,"detail":{"items":[{"id":"postcards","title":"Sorting postcards",
      "description":"Blue ones first.","t_start":"2026-02-03T10:00:00Z","t_end":"2026-02-03T10:10:00Z",
      "active_seconds":600,"sources":["manual.note"],"record_ids":["span"],"evidence":[]}]}}
    """.utf8))
  let rows = try decoder.decode([HistoryRecord].self, from: Data("""
    [{"id":"instant","source":"manual.note","t_start":"2026-02-03T10:10:00Z"},
     {"id":"same-time","source":"mac.app","t_start":"2026-02-03T10:10:00Z","t_end":"2026-02-03T10:10:00Z"},
     {"id":"boundary","source":"mac.app","t_start":"2026-02-03T09:00:00Z","t_end":"2026-02-03T10:00:00Z"},
     {"id":"span","source":"mac.app","t_start":"2026-02-03T09:55:00Z","t_end":"2026-02-03T10:15:00Z"}]
    """.utf8))
  let start = try #require(ViewerTime.parse("2026-02-03T10:00:00Z"))
  let range = start...start.addingTimeInterval(3600)
  let readAt = range.upperBound
  let offline = URLError(.notConnectedToInternet)

  var snapshot = MenuBarPanelModel.Snapshot()
  #expect(snapshot.hourSpans(within: range).isEmpty)
  #expect(!snapshot.showsLatestPlaceholder)
  snapshot.apply(today: .success(empty), hour: .success(Array(rows.prefix(3))), recent: .success(rows),
                 readAt: readAt, calendar: calendar)
  #expect(snapshot.hourSpans(within: range).isEmpty)
  #expect(snapshot.latestSegment == nil)
  #expect(snapshot.showsLatestPlaceholder)

  snapshot.apply(today: .success(failed), hour: .success(rows), recent: .success(rows), readAt: readAt, calendar: calendar)
  #expect(snapshot.latestFailed)
  #expect(!snapshot.showsLatestPlaceholder)
  #expect(snapshot.latestSegment?.title == "Sorting postcards")
  #expect(snapshot.latestSegment?.end == start.addingTimeInterval(600))
  #expect(snapshot.hourSpans(within: range) == [DateInterval(start: start, duration: 900)])
  #expect(snapshot.staleRecentReadAt == nil)

  snapshot.apply(today: .failure(offline), hour: .failure(offline), recent: .failure(offline),
                 readAt: readAt.addingTimeInterval(30), calendar: calendar)
  #expect(snapshot.latestError != nil)
  #expect(snapshot.latestSegment?.title == "Sorting postcards")
  #expect(snapshot.hourSpans(within: range).isEmpty)
  #expect(snapshot.recent == rows)
  #expect(snapshot.staleRecentReadAt == readAt)

  snapshot.apply(today: .success(nil), hour: .success([]), recent: .success([]),
                 readAt: readAt.addingTimeInterval(60), calendar: calendar)
  #expect(snapshot.showsLatestPlaceholder)
  #expect(!snapshot.latestFailed)
  #expect(snapshot.latestError == nil)
  #expect(snapshot.recentError == nil)
  #expect(snapshot.staleRecentReadAt == nil)
}

/// “此刻”已经写着那句录音，下面的最近记录又以“对话”为题把同一句写了一遍。
@MainActor @Test func menuBarDoesNotRepeatTheCurrentRecordingBelow() throws {
  let rows = try HubJSON.decoder().decode([HistoryRecord].self, from: Data("""
    [{"id":"talk","source":"mac.audio","title":"一场对话","body":"[10:05:00] 我：先把窗户关上。","t_start":"2026-02-03T10:05:00Z","t_end":"2026-02-03T10:06:00Z"},
     {"id":"page","source":"mac.screen","title":"备忘录 · 花盆","t_start":"2026-02-03T10:04:00Z","context":{"app":"com.apple.Notes"}},
     {"id":"earlier","source":"mac.audio","title":"一场对话","body":"[09:00:00] 我：钥匙在桌上。","t_start":"2026-02-03T09:00:00Z","t_end":"2026-02-03T09:01:00Z"}]
    """.utf8))
  let start = try #require(ViewerTime.parse("2026-02-03T10:05:00Z"))
  let latest = LatestTimelineSegment(title: "先把窗户关上。", description: "", start: start, end: start.addingTimeInterval(60),
                                     isDraft: true, recordIds: ["talk", "page"])
  #expect(MenuBarPanel.recentRuns(rows, latest: latest).map { $0.map(\.id) } == [["page"], ["earlier"]])
}

@MainActor @Test func menuBarEscapeBelongsToTheKeyPanelOnlyWhenCompositionIsFinished() {
  _ = NSApplication.shared
  let frame = NSRect(x: 0, y: 0, width: 360, height: 120)
  let panel = EscapeTestPanel(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
  let input = EscapeTestInput(frame: frame)
  panel.contentView?.addSubview(input)
  #expect(panel.makeFirstResponder(input))

  #expect(!StatusPanel.shouldHandleEscape(in: panel, eventWindowNumber: panel.windowNumber))
  panel.mockKeyWindow = true
  #expect(!StatusPanel.shouldHandleEscape(in: panel, eventWindowNumber: panel.windowNumber + 1))
  input.composing = true
  #expect(!StatusPanel.shouldHandleEscape(in: panel, eventWindowNumber: panel.windowNumber))
  input.composing = false
  #expect(StatusPanel.shouldHandleEscape(in: panel, eventWindowNumber: panel.windowNumber))
}

private final class EscapeTestPanel: NSPanel {
  var mockKeyWindow = false
  override var isKeyWindow: Bool { mockKeyWindow }
}

private final class EscapeTestInput: NSTextView {
  var composing = false
  override func hasMarkedText() -> Bool { composing }
}
