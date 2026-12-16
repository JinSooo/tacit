import Foundation
import Testing
import CollectorCore
@testable import Collector

private struct SegmentActionFixtures: Decodable {
  struct Segment: Decodable {
    let id: String
    let tStart: String
    let tEnd: String?
    let recordIds: [String]
    let kind: String?

    var fields: [String: Any] {
      ["id": id, "title": "Nursery", "description": "Inspect the path.", "excerpt": "Inspect the path.",
       "t_start": tStart, "t_end": tEnd ?? tStart, "record_ids": recordIds, "active_seconds": 0,
       "sources": [], "evidence": [], "apps": []]
    }

    var isDraft: Bool { kind == "draft" || kind == "late" }
  }

  struct Confirmation: Decodable {
    let id: String
    let date: String
    let confirm: Segment
    let current: [Segment]
    let status: Int

    func target(binding: HubBinding.Route = .local) throws -> SegmentActionTarget {
      let item = try HubJSON.decoder().decode(DayDiary.Item.self, from: JSONSerialization.data(withJSONObject: confirm.fields))
      // The Mac has placed the row on the next local day.
      return try #require(SegmentActionTarget(item.inCanonicalDay(date), on: "2026-12-10", binding: binding))
    }

    func diary() throws -> DayDiary {
      try HubAPI.decodeDiary(JSONSerialization.data(withJSONObject: [
        "date": date,
        "detail": ["items": current.filter { !$0.isDraft }.map(\.fields)],
        "drafts": current.filter(\.isDraft).map(\.fields),
      ]))
    }
  }

  struct Results: Decodable {
    let formalDescriptionField: String
    let draftDescriptionField: String
    let staleConfirmationStatus: Int
    let goneStatus: Int
    let deleteLimitStatus: Int
  }

  let confirmation: [Confirmation]
  let resultShapes: Results

  static func load() throws -> Self {
    let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/timeline-segment-actions.json").standardizedFileURL
    return try HubJSON.decoder().decode(Self.self, from: Data(contentsOf: path))
  }
}

@Test func timelineSegmentRefreshUsesOnlyAnUnambiguousNewSnapshot() throws {
  let fixtures = try SegmentActionFixtures.load()
  let retryable: Set = ["draft_promoted_with_new_members", "confirmation_stale_after_arrival"]
  for sample in fixtures.confirmation where sample.status == fixtures.resultShapes.staleConfirmationStatus {
    let target = try sample.target()
    let refreshed = try target.updated(in: sample.diary())
    if retryable.contains(sample.id) {
      let current = try #require(sample.current.first)
      #expect(refreshed?.date == sample.date)
      #expect(refreshed?.item.tStart == current.tStart)
      #expect(refreshed?.recordIDs == current.recordIds)
      #expect(target.recordIDs == sample.confirm.recordIds)
    } else {
      #expect(refreshed == nil, Comment(rawValue: sample.id))
    }
  }
  let gone = try #require(fixtures.confirmation.first { $0.status == fixtures.resultShapes.goneStatus })
  #expect(try gone.target().updated(in: gone.diary()) == nil)
}

@Test func timelineSegmentOperationsSendTheFrozenSnapshotAndReadBothReceiptShapes() async throws {
  let fixtures = try SegmentActionFixtures.load()
  let cases = fixtures.confirmation.filter { $0.status == 200 }
  for sample in cases {
    let target = try sample.target()
    let isDraft = sample.current.contains(where: \.isDraft)
    let field = isDraft ? fixtures.resultShapes.draftDescriptionField : fixtures.resultShapes.formalDescriptionField
    var route = HubBinding.Route.local
    var operations: [String] = []
    let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, deviceAction: { op, body, _, binding in
      operations.append(op)
      #expect(binding == .local)
      #expect(body["date"] == .string(sample.date))
      #expect(body["id"] == .string(sample.confirm.id))
      #expect(body["t_start"] == .string(sample.confirm.tStart))
      #expect(body["expected_description"] == .string("Inspect the path."))
      #expect(body["record_ids"] == .array(sample.confirm.recordIds.map(DeviceJSON.string)))
      let response: [String: DeviceJSON]
      if op == "segment.correct" {
        #expect(body["description"] == .string("Checked the nursery path."))
        response = ["item": .object([field: .string("Checked the nursery path.")])]
      } else {
        throw HubError(status: fixtures.resultShapes.deleteLimitStatus)
      }
      return try DeviceResponsePayload(status: 200, body: response, bodyData: JSONEncoder().encode(response))
    }, hubRoute: { route })
    #expect(try await api.correctSegment(target, description: "Checked the nursery path.") == "Checked the nursery path.")
    do {
      try await api.deleteSegment(target)
      Issue.record("The deletion should have been refused by the limit.")
    } catch let error as HubError {
      #expect(error.status == fixtures.resultShapes.deleteLimitStatus)
    }
    route = HubBinding(generation: 1, target: .local, phase: .local).route
    await #expect(throws: CancellationError.self) { try await api.deleteSegment(target) }
    #expect(operations == ["segment.correct", "segment.delete"])
  }
}

/// Holds each delete request until the test answers it.
private final class DeleteGate: @unchecked Sendable {
  private let lock = NSLock()
  private var waiting: CheckedContinuation<Int, Never>?
  var hasRequest: Bool { lock.withLock { waiting != nil } }
  func wait() async -> Int { await withCheckedContinuation { c in lock.withLock { waiting = c } } }
  func answer(_ status: Int) { lock.withLock { let c = waiting; waiting = nil; return c }?.resume(returning: status) }
}

@MainActor private func eventually(_ condition: () -> Bool) async throws {
  for _ in 0..<400 where !condition() { try await Task.sleep(for: .milliseconds(5)) }
  #expect(condition())
}

// 2026-12-14 user report: confirming a deletion kept the sheet open for 5–10 seconds while the backend
// waited on its write lock. The sheet now closes at once and the segment stays out of the lists.
@MainActor @Test func confirmedSegmentDeletionLeavesAtOnceAndComesBackOnlyOnFailure() async throws {
  let suite = "test.tacit.segment-delete.\(UUID())"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let gate = DeleteGate()
  let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, busyRetryDelays: [], deviceAction: { op, _, _, _ in
    let response: [String: DeviceJSON]
    if op == "segment.delete" {
      let status = await gate.wait()
      guard status == 200 else { throw HubError(status: status) }
      response = ["deleted": .int(1)]
    } else {
      response = ["events": .array([])]
    }
    return try DeviceResponsePayload(status: 200, body: response, bodyData: JSONEncoder().encode(response))
  })
  let store = ViewerStore(api: api, device: "fixture", controls: nil, preferences: defaults)
  await store.adminCheck.refresh(using: api)
  let item = try HubJSON.decoder().decode(DayDiary.Item.self, from: Data("""
    {"id":"archive","title":"Fictional archive","description":"Inspect the map","t_start":"2026-12-10T09:10:00Z","t_end":"2026-12-10T09:12:00Z",
     "record_ids":["fixture-record"],"active_seconds":0,"sources":[],"apps":[],"evidence":[]}
    """.utf8))
  let day = try #require(TimelineDay.date("2026-12-10"))

  for status in [429, 200] {
    store.openSegmentAction(.delete, item: item, on: day)
    let request = try #require(store.segmentActionRequest)
    let revision = store.revision
    store.startSegmentDeletion(request.target)
    #expect(store.segmentActionRequest == nil)
    #expect(store.isDeletingSegment(item, on: day))
    try await eventually { gate.hasRequest }
    // Still waiting on the backend: nothing comes back yet.
    #expect(store.isDeletingSegment(item, on: day))
    gate.answer(status)
    if status == 200 {
      try await eventually { store.revision == revision + 1 }
      #expect(store.isDeletingSegment(item, on: day))
      #expect(store.segmentActionNotice == nil)
    } else {
      try await eventually { store.segmentActionNotice != nil }
      #expect(!store.isDeletingSegment(item, on: day))
      #expect(store.segmentActionNotice == L10n.segmentDeleteLimit)
      #expect(store.revision == revision)
      store.segmentActionNotice = nil
    }
  }
}

@Test func recordEditsAndDeletionSendTheVersionSeenWhenOpeningTheSheet() async throws {
  let root = "01JV0000000000000000000008", revision = "01JV0000000000000000000009"
  let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, deviceAction: { op, body, _, binding in
    #expect(binding == .local)
    #expect(body["expected_version_id"] == .string(revision))
    #expect(op == "records.create" || op == "delete")
    throw HubError(status: 409)
  })
  do {
    try await api.saveManual(["source": "manual.correction", "corrects": root], version: revision, on: .local)
    Issue.record("stale edit succeeded")
  } catch let error as HubError { #expect(error.status == 409) }
  do {
    try await api.deleteRecord(root, version: revision, on: .local)
    Issue.record("stale deletion succeeded")
  } catch let error as HubError { #expect(error.status == 409) }
}
