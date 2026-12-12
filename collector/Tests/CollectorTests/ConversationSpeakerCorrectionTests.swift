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
    struct Titles: Decodable {
      let name: String
      let choices: [Choice]
      let titles: [String]
    }
    let edits: [Edit]
    let candidates: [Candidates]
    let titles: [Titles]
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

  /// Review 2026-12-12 item 9: two people with the same name could not be told apart in the menu.
  func testSharedSpeakerTitles() throws {
    for sample in try fixture().titles {
      let choices = sample.choices.map { ConversationSpeaker.Choice(speaker: $0.speaker, name: $0.name) }
      XCTAssertEqual(ConversationSpeaker.titles(choices, display: { $0 }), sample.titles, sample.name)
    }
  }

  /// Review 2026-12-12 item 4: the original text rescanned the whole transcript for every line.
  func testLongTranscriptsScanTheirSpeakersOnce() throws {
    let body = (0..<2_000).map { "[10:\(String(format: "%02d", $0 / 60 % 60)):\(String(format: "%02d", $0 % 60))] " +
      ($0 % 3 == 0 ? "我" : "对方 \($0 % 3)") + "：第 \($0) 句" }.joined(separator: "\n")
    let lines = body.components(separatedBy: "\n")
    let labels = ConversationSpeaker.labels(in: body)
    XCTAssertEqual(labels, ["我", "对方 1", "对方 2"])
    let started = Date()
    let all = lines.map { ConversationSpeaker.choices(labels: labels, line: $0, names: [:], original: nil) }
    XCTAssertLessThan(Date().timeIntervalSince(started), 2)
    XCTAssertEqual(all[1].candidates.map(\.speaker), ["我", "对方 2"])
    let direct = ConversationSpeaker.choices(body: body, index: 1, names: [:], original: nil)
    XCTAssertEqual(direct.candidates, all[1].candidates)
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
