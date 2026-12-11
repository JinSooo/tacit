import Foundation
import XCTest
@testable import Collector
import CollectorCore

final class ConversationLineCorrectionTests: XCTestCase {
  @MainActor
  func testMailboxConflictRefreshesTheLineWithoutReplacingTheInput() throws {
    let old = try version("old", body: "First line\nOriginal line")
    let edit = ConversationLineEdit(row: .init(record: old, index: 1, text: "Original line", before: nil), binding: nil)
    edit.input = "My correction"
    edit.conflict = try HubJSON.decoder().decode(ConversationLineConflict.self,
      from: Data(#"{"current_revision_id":"new","current_text":null}"#.utf8))
    edit.needsRefresh = true
    XCTAssertTrue(edit.canSave)
    XCTAssertTrue(edit.adopt(try version("new", body: "First line\nUpdated line")))
    XCTAssertEqual(edit.target.revision, "new")
    XCTAssertEqual(edit.conflict?.currentText, "Updated line")
    XCTAssertEqual(edit.input, "My correction")
    XCTAssertTrue(edit.canSave)
  }

  @MainActor
  func testRefreshedTranscriptCanReportAMissingLineWithoutDiscardingTheInput() throws {
    let old = try version("old", body: "First line\nOriginal line")
    let edit = ConversationLineEdit(row: .init(record: old, index: 1, text: "Original line", before: nil), binding: nil)
    edit.input = "My correction"
    XCTAssertFalse(edit.adopt(try version("new", body: "First line")))
    XCTAssertFalse(edit.adopt(try version("new", body: "First line\n   ")))
    XCTAssertEqual(edit.input, "My correction")
  }

  private func version(_ id: String, body: String) throws -> ConversationDetail.Raw {
    let data = try JSONSerialization.data(withJSONObject: [
      "id": "fixture-root", "revision_id": id, "t_start": "2026-12-10T10:10:00+08:00", "body": body,
    ])
    return try HubJSON.decoder().decode(ConversationDetail.Raw.self, from: data)
  }

  func testSharedLineCorrectionCases() throws {
    struct Sample: Decodable {
      let name: String
      let body: String
      let revisionId: String
      let expectedRevisionId: String
      let lineIndex: Int
      let originalText: String
      let newText: String
      let status: Int
      let result: String?
      let currentText: String?
    }
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-line-correction.json")
    let samples = try HubJSON.decoder().decode([Sample].self, from: Data(contentsOf: fixture))
    for sample in samples {
      let result = ConversationLine.replace(in: sample.body, revision: sample.revisionId, expected: sample.expectedRevisionId,
                                            index: sample.lineIndex, original: sample.originalText, input: sample.newText)
      switch (sample.status, result) {
      case (200, .success(let body)):
        XCTAssertEqual(Array(body.utf8), sample.result.map { Array($0.utf8) }, sample.name)
      case (400, .failure(.invalid)):
        break
      case (409, .failure(.conflict(let conflict))):
        XCTAssertEqual(conflict.currentRevisionId, sample.revisionId, sample.name)
        XCTAssertEqual(conflict.currentText.map { Array($0.utf8) }, sample.currentText.map { Array($0.utf8) }, sample.name)
      default:
        XCTFail("\(sample.name): \(result)")
      }
    }
  }
}
