import Foundation
import Testing
@testable import CollectorCore

@Test func historyFoldMatchesDesktopFixture() throws {
  struct Fixture: Decodable {
    let records: [HistoryRecord]
    let segments: [HistorySegment]
    let list: [[String]]
    let runs: [String: [[String]]]
  }

  let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/history-fold.json").standardizedFileURL
  let fixture = try HubJSON.decoder().decode(Fixture.self, from: Data(contentsOf: path))
  let blocks = SegmentBlocks.join(fixture.segments, records: fixture.records)
  let list = SegmentFold.fold(blocks).map { item in
    switch item {
    case .single(let block): [block.id]
    case .minor(let group): group.map(\.id)
    }
  }
  #expect(list == fixture.list)
  for (id, expected) in fixture.runs {
    let block = try #require(blocks.first { $0.id == id })
    #expect(RecordRuns.collapse(block.records).map { $0.records.map(\.id) } == expected)
  }
}
