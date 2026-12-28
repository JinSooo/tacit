import CryptoKit
import Foundation
import Testing
import XCTest
@testable import Collector
@testable import CollectorCore

@MainActor @Test func askEmptyStateMentionsOnlyFiltersTheReaderSelected() {
  func message(_ filter: TimelineSearchReading.Filter = .init(), marked: Bool = false) -> String {
    AskText.emptyResult(in: AskScope(search: "纸灯", filter: filter, markedOnly: marked, revision: 1, binding: .local))
  }
  let today = Date()
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(message() == "没找到相关记录")
    #expect(message(.init(days: today...today)) == "所选范围内没找到相关记录")
  }
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(message() == "No related records found")
    #expect(message(.init(source: "manual.note")) == "No related records in this selection")
    #expect(message(marked: true) == "No related records in this selection")
  }
}

@MainActor @Test func projectSearchDisablesAskAndDoesNotArmItWhenResultsAreEmpty() {
  let question = "Where did the lantern go?"
  let all = AskScope(search: question, filter: .init(), markedOnly: false, revision: 1, binding: .local)
  let garden = AskScope(search: question, filter: .init(project: "garden"), markedOnly: false, revision: 1, binding: .local)
  let shed = AskScope(search: question, filter: .init(project: "shed"), markedOnly: false, revision: 1, binding: .local)
  let api = ViewerFixtureProtocol.api()
  let session = AskSession()
  #expect(all.armsAsk(hasNoMatches: true))
  #expect(!garden.allowsAsk)
  #expect(!garden.armsAsk(hasNoMatches: true))
  #expect(garden != shed)
  session.ask(question, followUp: false, scope: all, api: api)
  #expect(session.busy)
  session.clearIfChanged(garden)
  #expect(session.turns.isEmpty)
  session.ask(question, followUp: false, scope: garden, api: api)
  #expect(!session.busy)
  #expect(session.turns.isEmpty)
}

@MainActor final class AskScopeTests: XCTestCase {
  private func route() throws -> HubBinding.Route {
    let key = Curve25519.KeyAgreement.PrivateKey().publicKey
    let remote = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key.rawRepresentation),
                                       hubPublicKey: DeviceEnvelope.publicKeyBase64URL(key))
    return HubBinding(generation: 1, target: .remote, phase: .committed, remote: remote).route
  }

  func testRemoteAskFollowUpAndRetryKeepRecordFiltersAndOnlySendHistoryWithinScope() async throws {
    let route = try route()
    let first = try XCTUnwrap(TimelineDay.date("2026-10-31"))
    let last = try XCTUnwrap(TimelineDay.date("2026-11-01"))
    let filter = TimelineSearchReading.Filter(days: first...last, source: "manual.note")
    let selected = AskScope(search: "Which version?", filter: filter, markedOnly: true, revision: 1, binding: route)
    let all = AskScope(search: "New search", filter: .init(), markedOnly: false, revision: 1, binding: route)
    var requests: [[String: DeviceJSON]] = []
    let api = HubAPI(base: { URL(string: "https://fixture.invalid")! }, token: { nil }, deviceAction: { op, body, _, binding in
      XCTAssertEqual(op, "ask")
      XCTAssertEqual(binding, route)
      requests.append(body)
      if requests.count == 2 { throw HubError(status: 400) }
      let response: [String: DeviceJSON] = ["status": .string("not_found"), "queries": .array([])]
      return try DeviceResponsePayload(status: 200, body: response, bodyData: JSONEncoder().encode(response))
    }, hubRoute: { route })
    let session = AskSession()
    session.ask("Which version?", followUp: false, scope: selected, api: api)
    while session.busy { await Task.yield() }
    session.ask("And the date?", followUp: true, scope: selected, api: api)
    while session.busy { await Task.yield() }
    session.retry(try XCTUnwrap(session.turns.last?.id), api: api)
    while session.busy { await Task.yield() }
    XCTAssertEqual(requests.count, 3)
    for (index, body) in requests.enumerated() {
      XCTAssertEqual(body["scope"], .object([
        "time_zone": .string(TimeZone.current.identifier),
        "source": .string("manual.note"), "marked_only": .bool(true),
        "from": .string(ViewerTime.dayQuery(first).from), "to": .string(ViewerTime.dayQuery(last).to),
      ]))
      if index > 0 {
        XCTAssertEqual(body["history"], .array([.object(["question": .string("Which version?"), "answer": .string(AskText.notFound)])]))
      }
    }
    session.clearIfChanged(selected)
    XCTAssertEqual(session.turns.count, 2)
    session.clearIfChanged(AskScope(search: "", filter: filter, markedOnly: true, revision: 1, binding: route))
    XCTAssertTrue(session.turns.isEmpty)
    session.ask("New search", followUp: false, scope: all, api: api)
    while session.busy { await Task.yield() }
    XCTAssertEqual(requests.last?["scope"], .object(["time_zone": .string(TimeZone.current.identifier)]))
    XCTAssertEqual(requests.last?["history"], .array([]))
  }

  func testPendingAnswerCannotReturnAfterOnlyMarkedChanges() async throws {
    try await checkPendingAnswer(search: "Which version?", markedOnly: true)
  }

  func testChangingSearchCancelsPendingAnswer() async throws {
    try await checkPendingAnswer(search: "Another question", markedOnly: false)
  }

  private func checkPendingAnswer(search: String, markedOnly: Bool) async throws {
    let route = try route()
    let start = expectation(description: "Request started")
    var suspended: CheckedContinuation<Void, Never>?
    let api = HubAPI(base: { URL(string: "https://fixture.invalid")! }, token: { nil }, deviceAction: { _, _, _, _ in
      await withCheckedContinuation { suspended = $0; start.fulfill() }
      let response: [String: DeviceJSON] = ["status": .string("not_found"), "queries": .array([])]
      return try DeviceResponsePayload(status: 200, body: response, bodyData: JSONEncoder().encode(response))
    }, hubRoute: { route })
    let session = AskSession()
    let initial = AskScope(search: "Which version?", filter: .init(), markedOnly: false, revision: 1, binding: route)
    session.ask("Which version?", followUp: false, scope: initial, api: api)
    await fulfillment(of: [start], timeout: 2)
    session.clearIfChanged(AskScope(search: search, filter: .init(), markedOnly: markedOnly, revision: 1, binding: route))
    suspended?.resume()
    await Task.yield()
    XCTAssertTrue(session.turns.isEmpty)
    XCTAssertFalse(session.busy)
  }
}
