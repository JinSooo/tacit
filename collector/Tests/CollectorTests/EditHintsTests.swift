import Foundation
import Testing
import CollectorCore
@testable import Collector

@MainActor
private func withHintPreferences(_ test: (UserDefaults) async throws -> Void) async throws {
  let suite = "test.tacit.edit-hints.\(UUID())"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  try await test(defaults)
}

@MainActor @Test func editHintsCountOnlyVisibleRunsAndStopAfterThree() async throws {
  try await withHintPreferences { defaults in
    EditHints(preferences: defaults).recordAppearance(.timeline, visible: false)
    let first = EditHints(preferences: defaults)
    #expect(first.shouldShow(.timeline, hasContent: true))
    for _ in 0..<3 { first.recordAppearance(.timeline, visible: true) }
    let second = EditHints(preferences: defaults)
    #expect(second.shouldShow(.timeline, hasContent: true))
    second.recordAppearance(.timeline, visible: true)
    let third = EditHints(preferences: defaults)
    #expect(third.shouldShow(.timeline, hasContent: true))
    third.recordAppearance(.timeline, visible: true)
    #expect(third.shouldShow(.timeline, hasContent: true))
    let fourth = EditHints(preferences: defaults)
    #expect(!fourth.shouldShow(.timeline, hasContent: true))
    #expect(fourth.shouldShow(.conversation, hasContent: true))
  }
}

@MainActor @Test func editHintsStayAfterOpeningAndHidePermanentlyAfterCompleting() async throws {
  try await withHintPreferences { defaults in
    let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, deviceAction: { op, _, _, _ in
      #expect(op == "settings.security-events.list")
      let response: [String: DeviceJSON] = ["events": .array([])]
      return try DeviceResponsePayload(status: 200, body: response, bodyData: JSONEncoder().encode(response))
    })
    let store = ViewerStore(api: api, device: "fixture", controls: nil, preferences: defaults)
    await store.adminCheck.refresh(using: api)
    let data = Data("""
      {"id":"archive","title":"Fictional archive","description":"Inspect the map","t_start":"2026-12-10T09:10:00Z","t_end":"2026-12-10T09:12:00Z",
       "record_ids":["fixture-record"],"active_seconds":0,"sources":[],"apps":[],"evidence":[]}
      """.utf8)
    let item = try HubJSON.decoder().decode(DayDiary.Item.self, from: data)
    let day = try #require(TimelineDay.date("2026-12-10"))
    let hints = store.editHints
    for action in [SegmentActionRequest.Action.rewrite, .delete] {
      store.openSegmentAction(action, item: item, on: day)
      try #require(store.segmentActionRequest?.action == action)
      #expect(hints.shouldShow(.timeline, hasContent: true))
      store.closeSegmentAction()
    }
    for hint in EditHints.Kind.allCases {
      hints.recordCompletion(hint)
      #expect(!hints.shouldShow(hint, hasContent: true))
      #expect(!EditHints(preferences: defaults).shouldShow(hint, hasContent: true))
    }
  }
}

@MainActor @Test func editHintsRequireAnActivityOrEditableLine() async throws {
  try await withHintPreferences { defaults in
    let hints = EditHints(preferences: defaults)
    for hint in EditHints.Kind.allCases {
      #expect(!hints.shouldShow(hint, hasContent: false))
      #expect(hints.shouldShow(hint, hasContent: true))
    }
  }
}
