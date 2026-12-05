import AppKit
import SwiftUI
import Testing
@testable import Collector
import CollectorCore

@Test func recordSearchExcerptsRemoveSpeakerMarkersBeforeClipping() throws {
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let sessionSource = try #require(AgentTools.sessionSources.first)
  func record(_ source: String, body: String? = nil, remote: [String: String]? = nil) throws -> HistoryRecord {
    var fields: [String: Any] = ["id": "fixture", "source": source, "t_start": "2026-02-03T09:00:00Z"]
    fields["body"] = body
    fields["search_snippet"] = remote
    return try decoder.decode(HistoryRecord.self, from: JSONSerialization.data(withJSONObject: fields))
  }

  for (row, expected) in [
    (try record(sessionSource, body: "[我] Put the purple kettle by the door.\n\n[AI] Then we can count it."),
     "Put the purple kettle by the door. Then we can count it."),
    (try record("mac.audio", body: "[09:00:00] 我：Put the purple kettle by the door.\n[09:00:08] 对方 2：Then we can count it."),
     "Put the purple kettle by the door. Then we can count it."),
    (try record(sessionSource, remote: ["before": "…] Put the purple ", "match": "kettle", "after": " by the door. [A…"]),
     "…Put the purple kettle by the door. …"),
    (try record("mac.audio", remote: ["before": "…00:08] 对方 2：Put the purple ", "match": "kettle", "after": " by the door. [09:00:…"]),
     "…Put the purple kettle by the door. …"),
    (try record("manual.note", body: "Put the purple kettle in crate [B]."), "Put the purple kettle in crate [B]."),
  ] {
    let snippet = try #require(SearchResultRow.snippet(row, query: "kettle"))
    #expect(snippet.map(\.text).joined() == expected)
    #expect(snippet.filter(\.isMatch).map(\.text) == ["kettle"])
  }

  // 搜的是说话人名字：标记已去掉，摘录不能因此消失。
  let named = try record("mac.audio", body: "[09:00:00] 林店长：Put the purple kettle by the door.")
  let preview = try #require(SearchResultRow.snippet(named, query: "林店长"))
  #expect(preview.map(\.text).joined() == "Put the purple kettle by the door.")
}

@MainActor @Test func recordSearchInspectorRevealsAHitBeyondThePreview() async throws {
  _ = NSApplication.shared
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [SearchRecordStub.self]
  let api = HubAPI(base: { URL(string: "http://record-search.test")! }, token: { "fixture" }, configuration: configuration)
  let store = ViewerStore(api: api, device: "fixture", controls: nil)
  let size = NSRect(x: 0, y: 0, width: 360, height: 320)
  let window = NSWindow(contentRect: size, styleMask: .borderless, backing: .buffered, defer: false)
  defer { window.contentView = nil }

  func scrollView(in view: NSView) -> NSScrollView? {
    (view as? NSScrollView) ?? view.subviews.lazy.compactMap { scrollView(in: $0) }.first
  }
  func show(_ search: RecordSearchFocus?) async throws -> NSScrollView {
    let host = NSHostingView(rootView: RecordInspector(id: "garden", reading: RecordReading(), search: search) { _ in }.environment(store))
    window.contentView = host
    host.frame = size
    for _ in 0..<100 {
      host.layoutSubtreeIfNeeded()
      if let scroll = scrollView(in: host), scroll.documentView?.bounds.height ?? 0 > 450,
         search == nil || abs(scroll.contentView.bounds.origin.y) > 500 { break }
      try await Task.sleep(for: .milliseconds(10))
    }
    return try #require(scrollView(in: host))
  }

  let ordinary = try await show(nil)
  let ordinaryHeight = try #require(ordinary.documentView?.bounds.height)
  #expect(ordinary.contentView.bounds.origin.y == 0)
  let focused = try await show(RecordSearchFocus(version: "garden-sketch", query: "violet maple"))
  #expect(focused.contentView.bounds.origin.y > ordinaryHeight)
}

private final class SearchRecordStub: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "record-search.test" }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let earlier = String(repeating: "Garden inventory.\n", count: 45)
      + "Maple goes on the drawing rack.\n\nViolet goes by the entrance.\n" + String(repeating: "Garden supplies.\n", count: 40)
    let latest = "Violet and Maple are now in the same box.\n" + String(repeating: "Garden supplies.\n", count: 50)
    let data = try! JSONSerialization.data(withJSONObject: [
      "id": "garden", "title": "Garden planning", "source": "manual.note", "t_start": "2026-02-02T09:00:00Z", "body": "First draft.",
      "corrections": [
        ["id": "garden-sketch", "source": "manual.correction", "t_start": "2026-02-02T09:30:00Z", "body": earlier],
        ["id": "garden-final", "source": "manual.correction", "t_start": "2026-02-02T10:00:00Z", "body": latest],
      ],
    ])
    let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}
