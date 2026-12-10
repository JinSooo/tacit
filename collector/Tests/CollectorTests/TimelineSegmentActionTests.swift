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
