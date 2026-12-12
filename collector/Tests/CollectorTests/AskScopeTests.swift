import CryptoKit
import Foundation
import XCTest
@testable import Collector
@testable import CollectorCore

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
    let selected = AskScope(filter: filter, markedOnly: true, revision: 1, binding: route)
    let all = AskScope(filter: .init(), markedOnly: false, revision: 1, binding: route)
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
    session.clearIfChanged(all)
    XCTAssertTrue(session.turns.isEmpty)
    session.ask("New search", followUp: false, scope: all, api: api)
    while session.busy { await Task.yield() }
    XCTAssertEqual(requests.last?["scope"], .object(["time_zone": .string(TimeZone.current.identifier)]))
    XCTAssertEqual(requests.last?["history"], .array([]))
  }

  func testPendingAnswerCannotReturnAfterOnlyMarkedChanges() async throws {
    let route = try route()
    let start = expectation(description: "Request started")
    var suspended: CheckedContinuation<Void, Never>?
    let api = HubAPI(base: { URL(string: "https://fixture.invalid")! }, token: { nil }, deviceAction: { _, _, _, _ in
      await withCheckedContinuation { suspended = $0; start.fulfill() }
      let response: [String: DeviceJSON] = ["status": .string("not_found"), "queries": .array([])]
      return try DeviceResponsePayload(status: 200, body: response, bodyData: JSONEncoder().encode(response))
    }, hubRoute: { route })
    let session = AskSession()
    let initial = AskScope(filter: .init(), markedOnly: false, revision: 1, binding: route)
    session.ask("Which version?", followUp: false, scope: initial, api: api)
    await fulfillment(of: [start], timeout: 2)
    session.clearIfChanged(AskScope(filter: .init(), markedOnly: true, revision: 1, binding: route))
    suspended?.resume()
    await Task.yield()
    XCTAssertTrue(session.turns.isEmpty)
    XCTAssertFalse(session.busy)
  }
}
