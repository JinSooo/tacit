import Foundation
import Testing
@testable import Collector
import CollectorCore

struct TimelineSearchBatchTests {
  private typealias Batch = TimelineSearchBatch
  private typealias Results = TimelineSearchReading.Results

  private func record(_ id: String) throws -> HistoryRecord {
    try HubJSON.decoder().decode(HistoryRecord.self, from: Data("""
      {"id":"\(id)","source":"manual.note","t_start":"2026-05-08T10:00:00Z","body":"去山脚取灯罩"}
      """.utf8))
  }

  private func result(_ batch: Batch, after previous: Results? = nil) -> Results {
    batch.appending(to: previous, query: "灯罩", filter: .init(), revision: 1, refresh: 0, binding: .local, labeledDays: [])
  }

  @MainActor @Test func partialHitsAreUnavailableAsSoonAsTheBindingOrRevisionChanges() async throws {
    let page = try await Batch.read(previous: nil, hasText: true, timeline: { _ in throw HubError(status: 503) },
                                    records: { _ in try .init(records: [record("a")], nextCursor: nil) })
    let reading = TimelineSearchReading()
    reading.result = result(page)
    let changed = HubBinding(generation: 2, target: .local, phase: .local).route
    #expect(reading.visibleResult(revision: 1, binding: .local)?.records.first?.id == "a")
    #expect(reading.visibleResult(revision: 1, binding: nil) == nil)
    #expect(reading.visibleResult(revision: 1, binding: changed) == nil)
    #expect(reading.visibleResult(revision: 2, binding: .local) == nil)
  }

  @Test func rawHitStaysReadableAndRetryOnlyFillsTheGap() async throws {
    let hits = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in throw HubError(status: 500) },
      records: { _ in try .init(records: [record("a")], nextCursor: "second") })
    let page = result(hits)
    #expect(page.incomplete == .timeline)
    #expect(page.rows.last?.id == "record/a")

    let repair = try await Batch.read(previous: page, hasText: true, timeline: { cursor in
      #expect(cursor == nil)
      return .init(days: [], nextCursor: nil)
    }, records: { _ in Issue.record("Re-read the successful side"); throw CancellationError() })
    let repaired = result(repair, after: page)
    #expect(repaired.incomplete == nil)
    #expect(repaired.recordCursor == "second")
    #expect(repaired.rows.last?.id == "record/a")
  }

  @Test func timelineHitIsNotLostWhenRecordsTimeOut() async throws {
    let item = try HubJSON.decoder().decode(DayDiary.Item.self, from: Data("""
      {"id":"lamp","title":"灯罩","description":"","t_start":"2026-05-08T10:00:00Z","t_end":"2026-05-08T10:01:00Z",
       "active_seconds":60,"sources":["manual.note"],"evidence":[],"record_ids":["a"]}
      """.utf8))
    let partial = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [.init(date: "2026-05-08", items: [item])], nextCursor: "earlier") },
      records: { _ in throw HubError(networkCode: .timedOut) })
    let page = result(partial)
    #expect(page.incomplete == .records)
    #expect(page.rows.contains { $0.id.hasPrefix("segment/") })
    let retry = try await Batch.read(previous: page, hasText: true,
      timeline: { _ in Issue.record("Advanced the timeline without asking"); throw CancellationError() },
      records: { cursor in
        #expect(cursor == nil)
        return try .init(records: [record("a")], nextCursor: nil)
      })
    let complete = result(retry, after: page)
    #expect(complete.rows.filter { $0.id.hasPrefix("excerpt/") }.count == 1)
    #expect(complete.segmentCursor == "earlier")
    #expect(complete.incomplete == nil)
  }

  @Test func retriesNeverSkipOrRepeatPages() async throws {
    let initial = result(try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: "days2") },
      records: { _ in try .init(records: [record("a")], nextCursor: "raw2") }))
    let page = result(try await Batch.read(previous: initial, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: "days3") },
      records: { _ in throw HubError(status: 503) }), after: initial)
    #expect(page.incomplete == .records)
    #expect(!page.missingFirstPage)
    let retry = try await Batch.read(previous: page, hasText: true,
      timeline: { _ in Issue.record("Skipped ahead"); throw CancellationError() },
      records: { cursor in
        #expect(cursor == "raw2")
        return try .init(records: [record("a"), record("b")], nextCursor: nil)
      })
    let full = result(retry, after: page)
    #expect(full.records.map(\.id) == ["a", "b"])
    #expect(full.segmentCursor == "days3")
    #expect(full.recordCursor == nil)
  }

  @Test func bothLaterPagesCanFailWithoutLosingTheEarlierHitOrEitherCursor() async throws {
    let first = result(try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: "older") },
      records: { _ in try .init(records: [record("kept")], nextCursor: "next") }))
    let interrupted = result(try await Batch.read(previous: first, hasText: true,
      timeline: { _ in throw HubError(status: 503) },
      records: { _ in throw HubError(networkCode: .timedOut) }), after: first)
    #expect(interrupted.incomplete == .both)
    #expect(interrupted.rows.last?.id == "record/kept")
    let retried = try await Batch.read(previous: interrupted, hasText: true,
      timeline: { cursor in
        #expect(cursor == "older")
        return .init(days: [], nextCursor: nil)
      },
      records: { cursor in
        #expect(cursor == "next")
        return try .init(records: [record("new")], nextCursor: nil)
      })
    let complete = result(retried, after: interrupted)
    #expect(complete.records.map(\.id) == ["kept", "new"])
    #expect(!complete.hasMore)
    #expect(complete.incomplete == nil)
  }

  @Test func unfinishedSearchCannotArmAskOrClaimNoMatches() async throws {
    let empty = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: nil) }, records: { _ in throw HubError(status: 502) })
    #expect(!result(empty).noMatches)
    await #expect(throws: HubError.self) {
      try await Batch.read(previous: nil, hasText: false, timeline: { _ in
        Issue.record("Filters alone must not search the timeline")
        throw CancellationError()
      }, records: { _ in throw HubError(status: 503) })
    }
    await #expect(throws: HubError.self) {
      try await Batch.read(previous: nil, hasText: true,
        timeline: { _ in throw HubError(status: 500) }, records: { _ in throw HubError(status: 503) })
    }
  }

  @Test func authorizationAndInvalidResponsesNeverReturnPartialContent() async throws {
    for error in [HubError(status: 401), HubError(status: 403), HubError(status: 403, kind: .timedOut), HubError(status: 404),
                  HubError(status: 0, kind: .unreachable), HubError(status: 0, kind: .deviceLink),
                  HubError(status: 500, kind: .badResponse)] {
      await #expect(throws: HubError.self) {
        try await Batch.read(previous: nil, hasText: true, timeline: { _ in throw error },
          records: { _ in try .init(records: [record("a")], nextCursor: nil) })
      }
    }
    await #expect(throws: CancellationError.self) {
      try await Batch.read(previous: nil, hasText: true,
        timeline: { _ in throw HubError(status: 503) }, records: { _ in throw CancellationError() })
    }
  }
}
