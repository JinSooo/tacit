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
  #expect(model.snapshot.nowSummary == "Sorting postcards")

  model.presented = false
  model.prepareToPresent(using: store)
  #expect(model.snapshot.hour == hour)
  #expect(model.snapshot.recent == recent)
  #expect(model.snapshot.nowSummary == "Sorting postcards")
  #expect(model.snapshot.staleRecentReadAt == nil)
}

private final class MenuBarReadsStub: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "menu-bar.test" }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let body: String
    let status: Int
    switch request.url?.path {
    case "/v1/now":
      body = #"{"now":{"brief":"Sorting postcards"}}"#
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
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let pending = try decoder.decode(NowState.self, from: Data("""
    {"brief":"New activity is waiting to be summarized.","updated_at":null}
    """.utf8))
  let failed = try decoder.decode(NowState.self, from: Data("""
    {"brief":"Sorting postcards","feedback":"The last summary failed. Check the AI model connection in Settings.",
     "updated_at":"2026-02-03T10:10:00Z"}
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
  snapshot.apply(now: .success(pending), hour: .success(Array(rows.prefix(3))), recent: .success(rows), readAt: readAt)
  #expect(snapshot.hourSpans(within: range).isEmpty)
  #expect(snapshot.nowNotice == .pending("New activity is waiting to be summarized."))
  #expect(snapshot.nowSummary == nil)
  #expect(!snapshot.showsNowPlaceholder)

  snapshot.apply(now: .success(failed), hour: .success(rows), recent: .success(rows), readAt: readAt)
  #expect(snapshot.nowNotice == .failed("The last summary failed. Check the AI model connection in Settings."))
  #expect(snapshot.nowSummary == "Sorting postcards")
  #expect(snapshot.nowUpdatedAt == start.addingTimeInterval(600))
  #expect(snapshot.hourSpans(within: range) == [DateInterval(start: start, duration: 900)])
  #expect(snapshot.staleRecentReadAt == nil)

  snapshot.apply(now: .failure(offline), hour: .failure(offline), recent: .failure(offline),
                 readAt: readAt.addingTimeInterval(30))
  #expect(snapshot.nowError != nil)
  #expect(snapshot.nowSummary == "Sorting postcards")
  #expect(snapshot.hourSpans(within: range).isEmpty)
  #expect(snapshot.recent == rows)
  #expect(snapshot.staleRecentReadAt == readAt)

  snapshot.apply(now: .success(nil), hour: .success([]), recent: .success([]), readAt: readAt.addingTimeInterval(60))
  #expect(snapshot.showsNowPlaceholder)
  #expect(snapshot.nowError == nil)
  #expect(snapshot.recentError == nil)
  #expect(snapshot.staleRecentReadAt == nil)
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
