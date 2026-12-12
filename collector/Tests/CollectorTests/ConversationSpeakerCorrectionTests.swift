import Foundation
import XCTest
@testable import Collector
import CollectorCore

/// The shared fixture's history, permissions and scenes groups are checked by the hub: the Mac reads
/// `speaker_corrections` from it and the hub enforces who may write. Edits and candidates run here.
final class ConversationSpeakerCorrectionTests: XCTestCase {
  private struct Fixture: Decodable {
    struct Edit: Decodable {
      let name: String
      let body: String
      let revisionId: String
      let expectedRevisionId: String
      let lineIndex: Int
      let originalSpeaker: String
      let originalText: String
      let newSpeaker: String
      let status: Int
      let result: String?
      let currentText: String?
    }
    struct Choice: Decodable, Equatable {
      let speaker: String
      let name: String?
    }
    struct Candidates: Decodable {
      let name: String
      let body: String
      let lineIndex: Int
      let aliases: [String: String]
      let originalSpeaker: String?
      let candidates: [Choice]
      let restore: Choice?
    }
    let edits: [Edit]
    let candidates: [Candidates]
  }

  private func fixture() throws -> Fixture {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-speaker-correction.json")
    return try HubJSON.decoder().decode(Fixture.self, from: Data(contentsOf: url))
  }

  func testSharedSpeakerEdits() throws {
    for sample in try fixture().edits {
      let result = ConversationSpeaker.replace(in: sample.body, revision: sample.revisionId, expected: sample.expectedRevisionId,
                                               index: sample.lineIndex, originalText: sample.originalText,
                                               originalSpeaker: sample.originalSpeaker, speaker: sample.newSpeaker)
      switch (sample.status, result) {
      case (200, .success(let body)):
        XCTAssertEqual(Array(body.utf8), sample.result.map { Array($0.utf8) }, sample.name)
      case (400, .failure(.invalid)):
        break
      case (409, .failure(.conflict(let conflict))):
        XCTAssertEqual(conflict.currentRevisionId, sample.revisionId, sample.name)
        XCTAssertEqual(conflict.currentText, sample.currentText, sample.name)
      default:
        XCTFail("\(sample.name): \(result)")
      }
    }
  }

  func testSharedSpeakerCandidates() throws {
    for sample in try fixture().candidates {
      let choices = ConversationSpeaker.choices(body: sample.body, index: sample.lineIndex, names: sample.aliases,
                                                original: sample.originalSpeaker)
      XCTAssertEqual(choices.candidates.map { Fixture.Choice(speaker: $0.speaker, name: $0.name) }, sample.candidates, sample.name)
      XCTAssertEqual(choices.restore.map { Fixture.Choice(speaker: $0.speaker, name: $0.name) }, sample.restore, sample.name)
    }
  }

  func testTranscriptRowsCarryTheOriginalSpeaker() throws {
    let data = try JSONSerialization.data(withJSONObject: [
      "id": "fixture-root", "revision_id": "fixture-v2", "t_start": "2026-12-10T10:10:00+08:00",
      "body": "[10:10:01] 我：找北辰码表\n[10:10:04] 我：已经放在抽屉",
      "speaker_corrections": [["line_index": 1, "original_speaker": "对方 1"]],
    ])
    let raw = try HubJSON.decoder().decode(ConversationDetail.Raw.self, from: data)
    XCTAssertEqual(raw.speakerCorrections?.map { "\($0.lineIndex) \($0.originalSpeaker)" }, ["1 对方 1"])
  }
}
