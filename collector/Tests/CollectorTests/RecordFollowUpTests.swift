import XCTest
import SwiftUI
import Testing
import os
@testable import Collector
@testable import CollectorCore

private let reviewExample = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  .appendingPathComponent("../../../schema/fixtures/desktop-decision-review.json")

private final class DecisionReviewStub: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool {
    ["decision-review.invalid", "withdrawn.invalid"].contains(request.url?.host ?? "")
  }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    do {
      let url = request.url!
      if url.host == "withdrawn.invalid", url.path == "/v1/timeline/record/draft" {
        let reply = HTTPURLResponse(url: url, statusCode: 403, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
        return
      }
      let source = try JSONSerialization.jsonObject(with: Data(contentsOf: reviewExample)) as! [String: Any]
      var index = source["task"] as! [String: Any]
      let payload: [String: Any]
      switch url.path {
      case "/v1/timeline/record/draft":
        payload = ["date": "2026-09-01", "thread_id": "order"]
      case "/v1/threads/order":
        if url.query?.contains("level=detail") == true {
          let facts = index["facts"] as! [[String: Any]]
          index["facts"] = [facts[1]] + (0..<7).map {
            ["id": "layout-\($0)", "thread_id": "order", "project_id": "garden", "kind": "decision",
             "origin": "llm", "text": "摊位布局 \($0)", "evidence": ["map"]]
          }
          index["records"] = nil
        }
        payload = index
      case "/v1/threads/order/decision-history":
        payload = ["fact_ids": ["final"]]
      case "/v1/threads/order/decision-history/final":
        payload = ["history": source["history"]!]
      default: throw URLError(.unsupportedURL)
      }
      let reply = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
      let data = try JSONSerialization.data(withJSONObject: payload)
      let finish: @Sendable () -> Void = { [self] in
        client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
      }
      if url.host == "withdrawn.invalid", url.query?.contains("level=detail") == true {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(80), execute: finish)
      } else { finish() }
    } catch { client?.urlProtocol(self, didFailWithError: error) }
  }
}

@MainActor @Test func originalLocatesDecisionBeyondTheFiveVisibleFacts() async throws {
  _ = NSApplication.shared
  let config = URLSessionConfiguration.ephemeral
  config.protocolClasses = [DecisionReviewStub.self]
  let base = OSAllocatedUnfairLock(initialState: URL(string: "https://decision-review.invalid")!)
  let api = HubAPI(base: { base.withLock { $0 } }, token: { "fixture" }, configuration: config)
  let store = ViewerStore(api: api, device: "fixture", controls: nil)
  let anchor = DecisionAnchor(record: "draft", project: "garden")
  let route = Route.thread("order", anchor: anchor)
  store.path = [route]
  let location = store.readingLocation(for: route, in: .reading)
  let reading = store.reading.state(location) { TaskReading() }
  let size = NSRect(x: 0, y: 0, width: 620, height: 320)
  let host = NSHostingView(rootView: ThreadPage(id: "order", store: store, location: location, anchor: anchor).environment(store))
  let window = NSWindow(contentRect: size, styleMask: .borderless, backing: .buffered, defer: false)
  defer { window.contentView = nil }
  window.contentView = host
  host.frame = size
  func scrollView(_ view: NSView) -> NSScrollView? {
    (view as? NSScrollView) ?? view.subviews.lazy.compactMap(scrollView).first
  }
  for _ in 0..<150 {
    host.layoutSubtreeIfNeeded()
    if (scrollView(host)?.contentView.bounds.origin.y ?? 0) > 250 { break }
    try await Task.sleep(for: .milliseconds(10))
  }
  let scroll = try #require(scrollView(host))
  #expect(reading.locatedDecision)
  #expect(scroll.contentView.bounds.origin.y > 250)
  let before = try #require(scroll.documentView?.bounds.height)
  reading.expandedFollowUp = "final"
  for _ in 0..<50 {
    host.layoutSubtreeIfNeeded()
    if (scroll.documentView?.bounds.height ?? 0) > before + 20 { break }
    try await Task.sleep(for: .milliseconds(10))
  }
  #expect((scroll.documentView?.bounds.height ?? 0) > before + 20)

  // The task endpoint still responds. Losing access to the starting original
  // must also retract the decision and the expanded records reached from it.
  base.withLock { $0 = URL(string: "https://withdrawn.invalid")! }
  store.didAddNote()
  for _ in 0..<150 {
    host.layoutSubtreeIfNeeded()
    if reading.loadedRefresh == store.contentRefresh, reading.detail.error != nil, reading.detail.value == nil { break }
    try await Task.sleep(for: .milliseconds(10))
  }
  #expect(reading.detail.error != nil)
  #expect(reading.detail.value == nil)
  #expect(reading.evidence.value == nil)
}

final class RecordFollowUpTests: XCTestCase {
  func testOnlyOneExplicitCurrentOrImmediatePreviousDecisionCanMatchAnOriginal() throws {
    let root = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: reviewExample)) as? [String: Any])
    let task = try XCTUnwrap(root["task"] as? [String: Any])
    let facts = try XCTUnwrap(task["facts"] as? [[String: Any]])
    let other = try XCTUnwrap(root["other"] as? [String: Any])
    func target(_ record: String, facts replacement: [[String: Any]]? = nil, history: Set<String> = ["final"],
                project: String = "garden", removeRecord: Bool = false, referencesOnly: Bool = false) throws -> DecisionAnchor.Target? {
      var index = task
      if let replacement { index["facts"] = replacement }
      if removeRecord { index["records"] = (task["records"] as? [[String: Any]])?.filter { $0["id"] as? String != record } }
      if referencesOnly { index["records"] = nil }
      let response = try HubJSON.decoder().decode(EntityDetail.self, from: JSONSerialization.data(withJSONObject: index))
      return DecisionAnchor(record: record, project: project).target(thread: "order", projectId: response.projectId,
        live: response.facts ?? [], index: response, history: history)
    }
    XCTAssertEqual(try target("change"), .init(id: "final", previous: false))
    XCTAssertEqual(try target("draft"), .init(id: "final", previous: true))
    XCTAssertNil(try target("draft", history: []))
    var prior = facts[0]
    prior["superseded_by"] = "intermediate"
    XCTAssertNil(try target("draft", facts: [prior, facts[1]]))
    XCTAssertNil(try target("change", facts: [other]))
    var ambiguous = facts[1]
    ambiguous["id"] = "another"
    XCTAssertNil(try target("change", facts: facts + [ambiguous]))
    ambiguous["thread_id"] = nil
    XCTAssertNil(try target("change", facts: [ambiguous]))
    XCTAssertNil(try target("change", project: "park"))
    XCTAssertNil(try target("receipt"))
    XCTAssertNil(try target("rain"))
    XCTAssertNil(try target("draft", removeRecord: true))
    XCTAssertNil(try target("change", referencesOnly: true))
  }

  func testOnlyVisibleLaterOriginalsAreOrderedAfterAllReliableSupportTimes() throws {
    struct Example: Decodable { let task: EntityDetail, later: [String] }
    let example = try HubJSON.decoder().decode(Example.self, from: Data(contentsOf: reviewExample))
    let rows = try XCTUnwrap(example.task.records)
    let later = try XCTUnwrap(RecordFollowUp.after(supporting: ["change", "draft"], among: rows))
    XCTAssertEqual(later.map(\.id), example.later)
    XCTAssertEqual(later.dropFirst(3).map(\.title), ["只签收了 100 个"])
    for unreliable in ["unknown", "missing", "no-zone", "hidden", "preview"] {
      XCTAssertNil(RecordFollowUp.after(supporting: ["change", unreliable], among: rows))
    }
    XCTAssertNil(RecordFollowUp.after(supporting: [], among: rows))
    XCTAssertEqual(RecordFollowUp.after(supporting: ["rain"], among: rows), [])
  }

  func testOnlySubsequentEvidenceAfterEverySourceAndNoLinkFromAnUnassignedDay() throws {
    let json = """
    [
      {"id":"quote","t_start":"2026-08-10T12:00:00Z","title":"草案"},
      {"id":"old","t_start":"2026-08-10T12:00:01Z","title":"最初询价"},
      {"id":"change","t_start":"2026-08-20T19:00:00+08:00","title":"改成三百份"},
      {"id":"partial","t_start":"2026-08-20T11:05:00Z","title":"只交第一批"}
    ]
    """
    let rows = try HubJSON.decoder().decode([Evidence].self, from: Data(json.utf8))
    XCTAssertEqual(RecordFollowUp.after(supporting: ["quote","change"], among: rows)?.map(\.id), ["partial"])
    XCTAssertNil(RecordFollowUp.after(supporting: ["quote","change"], among: rows.filter { $0.id != "change" }))
    XCTAssertEqual(RecordFollowUp.after(supporting: ["partial"], among: rows), [])
    let assigned = try HubJSON.decoder().decode(HubAPI.TimelineLocation.self,
      from: Data(#"{"date":"2026-08-10","segment_id":null,"thread_id":"task"}"#.utf8))
    XCTAssertEqual(assigned.threadId, "task")
    let adjacent = try HubJSON.decoder().decode(HubAPI.TimelineLocation.self,
      from: Data(#"{"date":"2026-08-10","segment_id":"segment"}"#.utf8))
    XCTAssertNil(adjacent.threadId)
  }
}
