import Foundation
import Testing
import CollectorCore
@testable import Collector

@MainActor @Test func recentDeletionAuthorizationCannotMoveAcrossHubGenerations() async throws {
  let next = try JSONDecoder().decode(HubBinding.Route.self, from: Data(#"{"generation":1,"remote":null}"#.utf8))
  var route = HubBinding.Route.local
  var changeDuringRead = false
  let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, deviceAction: { op, _, _, requested in
    #expect(op == "settings.security-events.list" && requested == route)
    if changeDuringRead { route = next }
    let body: [String: DeviceJSON] = ["events": .array([])]
    return try .init(status: 200, body: body, bodyData: JSONEncoder().encode(body))
  }, hubRoute: { route })
  let access = TimelineSecurityEventState()
  #expect(access.adminBinding == nil)
  changeDuringRead = true
  await access.refresh(using: api)
  #expect(access.adminBinding == nil)
  changeDuringRead = false
  await access.refresh(using: api)
  #expect(access.adminBinding == next)
}

@Test func recentDeletionConfirmationIsBoundToThePreviewedHub() async throws {
  var route = HubBinding.Route.local
  var operations: [String] = []
  let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil },
    deviceAction: { name, body, _, requestedRoute in
      operations.append(name)
      #expect(requestedRoute == .local)
      let response: [String: DeviceJSON]
      if name == "privacy.forget.preview" {
        #expect(body == ["minutes": .int(15)])
        response = ["minutes": .int(15), "count": .int(2), "selection": .string("synthetic-selection"),
                    "from": .string("2026-11-20T23:50:00Z"), "to": .string("2026-11-21T00:05:00Z")]
      } else {
        #expect(body == ["minutes": .int(15), "to": .string("2026-11-21T00:05:00Z"), "selection": .string("synthetic-selection")])
        response = ["deleted": .int(2)]
      }
      return try DeviceResponsePayload(status: 200, body: response, bodyData: JSONEncoder().encode(response))
    }, hubRoute: { route })
  let selected = try await api.previewRecentDeletion(minutes: 15, binding: .local)
  #expect(selected.count == 2)
  route = try JSONDecoder().decode(HubBinding.Route.self, from: Data(#"{"generation":1,"remote":null}"#.utf8))
  await #expect(throws: CancellationError.self) { try await api.forgetRecent(selected, binding: .local) }
  #expect(operations == ["privacy.forget.preview"])
  route = .local
  #expect(try await api.forgetRecent(selected, binding: .local) == 2)
  #expect(operations == ["privacy.forget.preview", "privacy.forget"])
}

@MainActor @Test func recentDeletionKeepsItsConfirmedHubDuringTemporaryOutages() async throws {
  var failure: HubError? = HubError(networkCode: .timedOut)
  let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, deviceAction: { _, _, _, _ in
    if let failure { throw failure }
    let body: [String: DeviceJSON] = ["events": .array([])]
    return try .init(status: 200, body: body, bodyData: JSONEncoder().encode(body))
  }, hubRoute: { .local })
  let access = TimelineSecurityEventState()
  await access.refresh(using: api)
  #expect(access.adminBinding == nil)
  for status in [401, 403, 404] {
    failure = nil
    await access.refresh(using: api)
    #expect(access.adminBinding == .local)
    failure = HubError(networkCode: .timedOut)
    await access.refresh(using: api)
    #expect(access.adminBinding == .local)
    failure = HubError(status: status)
    await access.refresh(using: api)
    #expect(access.adminBinding == nil)
  }
}
