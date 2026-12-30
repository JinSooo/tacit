import AppKit
import SwiftUI
import Testing
@testable import Collector
import CollectorCore

@Test func recordSearchExcerptsRemoveSpeakerMarkersBeforeClipping() throws {
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let sessionSource = try #require(AgentTools.sessionSources.first)
  func record(_ source: String, body: String? = nil, remote: [String: String]? = nil, corrects: String? = nil,
              lineCorrection: Bool = false) throws -> HistoryRecord {
    var fields: [String: Any] = ["id": "fixture", "source": source, "t_start": "2026-02-03T09:00:00Z"]
    fields["body"] = body
    fields["search_snippet"] = remote
    fields["corrects"] = corrects
    if lineCorrection {
      fields["context"] = ["extra": ["conversation_line_correction": [
        "expected_revision_id": "original", "line_index": 0, "original_text": "Put the kettle by the door.",
      ]]]
    }
    return try decoder.decode(HistoryRecord.self, from: JSONSerialization.data(withJSONObject: fields))
  }

  let screen = try record("mac.screen", body: "目录\nPurple kettle guide\nPhotos\nSettings")
  let session = try record("workbuddy.session", body: "[AI] 上一次的回答。\n\n[我] 核对清单。\n\n[AI] 两根横杆都已装箱。")
  #expect(SearchResultRow.snippet(session, query: "")?.map(\.text).joined() == "核对清单。")
  #expect(SearchResultRow.snippet(session, query: "横杆")?.map(\.text).joined() == "两根横杆都已装箱。")
  #expect(SearchResultRow.snippet(screen, query: "kettle")?.map(\.text).joined() == "Purple kettle guide")
  #expect(SearchResultRow.snippet(screen, query: "Photos")?.map(\.text).joined() == "Photos")
  let remote = try record("mac.screen", remote: ["before": "Index ", "match": "kettle", "after": " Photos Settings"])
  #expect(SearchResultRow.snippet(remote, query: "kettle")?.map(\.text).joined() == "kettle")

  // Only the turn that was found: two people's words joined into one line read as if one of them had said both (2026-12-17).
  for (row, expected) in [
    (try record("mac.audio", body: "[09:00:00] 对方 2：Which one?\n[09:00:03] 我：The purple kettle.\n[09:00:08] 我：By the door.\n[09:00:12] 对方 2：Fine."),
     "The purple kettle. By the door."),
    (try record(sessionSource, body: "[我] Put the purple kettle by the door.\n\n[AI] Then we can count it."),
     "Put the purple kettle by the door."),
    (try record("mac.audio", body: "[09:00:00] 我：Put the purple kettle by the door.\n[09:00:08] 对方 2：Then we can count it."),
     "Put the purple kettle by the door."),
    (try record(sessionSource, remote: ["before": "…] Put the purple ", "match": "kettle", "after": " by the door. [A…"]),
     "…Put the purple kettle by the door. …"),
    (try record("mac.audio", remote: ["before": "…00:08] 对方 2：Put the purple ", "match": "kettle", "after": " by the door. [09:00:…"]),
     "…Put the purple kettle by the door. …"),
    (try record("manual.note", body: "Put the purple kettle in crate [B]."), "Put the purple kettle in crate [B]."),
    (try record("manual.correction", remote: ["before": "…详见 [2] 的紫色 ", "match": "kettle", "after": " 说明…"], corrects: "original"),
     "…详见 [2] 的紫色 kettle 说明…"),
    (try record("manual.correction", body: "[10:30:00] 站会：检查 kettle", corrects: "original"),
     "[10:30:00] 站会：检查 kettle"),
    (try record("manual.correction", body: "[我] 检查 kettle", corrects: "original"), "[我] 检查 kettle"),
    // A one-line edit keeps the transcript's clock and speaker lines, so it reads like the recording it corrects.
    (try record("manual.correction", body: "[09:00:00] 我：Put the purple kettle by the door.\n[09:00:08] 对方 2：Then we can count it.",
                corrects: "original", lineCorrection: true),
     "Put the purple kettle by the door."),
    (try record("manual.correction", remote: ["before": "…00:08] 对方 2：Put the purple ", "match": "kettle", "after": " by the door. [09:00:…"],
                corrects: "original", lineCorrection: true),
     "…Put the purple kettle by the door. …"),
    (try record(sessionSource, remote: ["before": "…把按钮上的 [AI] ", "match": "kettle", "after": " 换成 [助手]，然后 [我] 也换…"]),
     "…把按钮上的 [AI] kettle 换成 [助手]，然后 [我] 也换…"),
    (try record(sessionSource, remote: ["before": "…[AI] ", "match": "kettle", "after": " 是按钮上的文字"]),
     "…[AI] kettle 是按钮上的文字"),
    (try record(sessionSource, remote: ["before": "[我] ", "match": "kettle", "after": " 是按钮上的文字"]),
     "kettle 是按钮上的文字"),
    (try record("mac.audio", remote: ["before": "…30:15 到达机场 ", "match": "kettle", "after": " 在行李里"]),
     "…30:15 到达机场 kettle 在行李里"),
    (try record("mac.audio", remote: ["before": "…2：0 领先 ", "match": "kettle", "after": " 在看台上"]),
     "…2：0 领先 kettle 在看台上"),
    (try record("mac.audio", remote: ["before": "…人：虚构向导 ", "match": "kettle", "after": " 在门边"]),
     "…人：虚构向导 kettle 在门边"),
    (try record("mac.audio", remote: ["before": "…我：负责看管 ", "match": "kettle", "after": " 到收馆"]),
     "…我：负责看管 kettle 到收馆"),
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

@Test func markedQuotePreviewsHideTurnMarkersAndPreserveSelectedText() throws {
  let source = try #require(AgentTools.sessionSources.first)
  let text = "The [AI] button is ready.\n\n[AI] Put the purple kettle by the door.\n\n[我] Done."
  func mark(version: String, source versionSource: String) throws -> QuoteMark {
    let fields: [String: Any] = [
      "id": "mark", "source": source, "t_start": "2026-02-03T09:00:00Z",
      "record_id": "session", "version_id": version, "version_source": versionSource,
      "start": 4, "end": 4 + text.utf16.count, "text": text,
    ]
    return try HubJSON.decoder().decode(QuoteMark.self, from: JSONSerialization.data(withJSONObject: fields))
  }

  let original = try mark(version: "session", source: source)
  #expect(original.snippet(query: "")?.map(\.text).joined() == "The [AI] button is ready. Put the purple kettle by the door. Done.")
  #expect(original.snippet(query: "kettle")?.filter(\.isMatch).map(\.text) == ["kettle"])
  #expect(original.text == text)
  let correction = try mark(version: "correction", source: "manual.correction")
  #expect(correction.snippet(query: "")?.map(\.text).joined() == text.split(whereSeparator: \.isWhitespace).joined(separator: " "))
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
  func show(_ search: RecordSearchFocus?, docked: Bool = false, back: RecordInspector.Back? = nil) async throws -> NSScrollView {
    let inspector = RecordInspector(id: "garden", reading: RecordReading(), docked: docked, back: back, search: search) { _ in }
    let host = NSHostingView(rootView: inspector.environment(store))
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
  let hit = RecordSearchFocus(version: "garden-sketch", query: "violet maple")
  let focused = try await show(hit)
  #expect(focused.contentView.bounds.origin.y > ordinaryHeight)

  // In the sidebar the segment may arrive after the text. A late back link must
  // leave the same line under the reader's eyes, even for a long segment title.
  let waiting = try await show(hit, docked: true)
  let offset = waiting.contentView.bounds.origin.y
  #expect(offset > 500)
  let grouped = try await show(hit, docked: true, back: .init(title: String(repeating: "Garden plans ", count: 6)) {})
  #expect(abs(grouped.contentView.bounds.origin.y - offset) < 1)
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

@Test func historyJumpChecksTheBottomOfTheMeasuredRow() {
  let row = CGRect(x: 0, y: 610, width: 540, height: 52)
  #expect(HistoryJumpRow.Measurement(id: "record", frame: row, height: 640).clipped)
  #expect(!HistoryJumpRow.Measurement(id: "record", frame: row, height: 820).clipped)
}
