import CollectorCore
import Foundation
import Testing
@testable import Collector

@MainActor
struct AuditPaginationTests {
  @Test func failedLaterPageKeepsRowsAndRetriesTheSameCursor() async throws {
    let pagination = AuditPagination()
    let first = try row("first")
    let second = try row("second")

    await pagination.load(reset: true) { cursor in
      #expect(cursor == nil)
      return ([first], "page-two")
    }
    await pagination.load(reset: false) { cursor in
      #expect(cursor == "page-two")
      throw URLError(.networkConnectionLost)
    }

    #expect(pagination.reads == [first])
    #expect(pagination.cursor == "page-two")
    #expect(pagination.error != nil)
    #expect(!pagination.loading)

    await pagination.load(reset: false) { cursor in
      #expect(cursor == "page-two")
      return ([first, second], nil)
    }

    #expect(pagination.reads == [first, second])
    #expect(pagination.cursor == nil)
    #expect(pagination.error == nil)
  }

  private func row(_ id: String) throws -> AuditRead {
    try JSONDecoder().decode(AuditRead.self, from: Data(
      #"{"id":"\#(id)","at":"2026-01-01T00:00:00Z","tool":"fixture","kind":"search","args":{},"resultIds":[],"bytes":0,"ok":true}"#.utf8
    ))
  }
}
