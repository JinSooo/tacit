import Foundation
import XCTest
import CollectorCore
@testable import Collector

final class CitationAndShareTests: XCTestCase {
  func testSharedChapterBoundariesSkipEmptyIntervalsAndHandleMidnight() throws {
    struct Sample: Decodable { let starts: [Int64], indices: [Int] }
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-chapters.json").standardizedFileURL
    for sample in try JSONDecoder().decode([Sample].self, from: Data(contentsOf: fixture)) {
      XCTAssertEqual(ConversationTranscript.chapterStarts(sample.starts), sample.indices)
    }
  }

  func testQuoteMatchesThePinnedExcerptWithOriginalWhitespaceAndOffsets() throws {
    struct Sample: Decodable { let body, quote: String; let match: String? }
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/citation-focus.json").standardizedFileURL
    let samples = try JSONDecoder().decode([Sample].self, from: Data(contentsOf: fixture))
    for sample in samples {
      let range = CitationFocus.match(sample.quote, in: sample.body)
      XCTAssertEqual(range.map { (sample.body as NSString).substring(with: $0) }, sample.match)
    }
    let body = try XCTUnwrap(samples.first?.body)
    let ordinary = RecordSearchFocus(version: "rev", query: "墨绿")
    XCTAssertEqual(ordinary.matchRange(in: body), (body as NSString).range(of: "墨绿"))
  }

  func testPinnedCorrectionDoesNotMoveTheCitationToTheLastRevision() throws {
    let item = try HubJSON.decoder().decode(AskEvidence.self, from: Data(#"{"n":1,"record_id":"a","version_id":"b","source":"mac.audio","title":"x","t_start":"2026-12-06T10:00:00Z","quote":"木材"}"#.utf8))
    func read(_ sensitivity: String) throws -> RecordDetail {
      func record(_ id: String, _ text: String, _ level: String) -> [String: Any] {
        ["id":id,"device":"mac","source":"mac.audio","kind":"event","title":"x","body":text,
         "t_start":"2026-12-06T10:00:00Z","sensitivity":level]
      }
      var root = record("a","初稿","normal")
      root["corrections"] = [record("b","改用木材","normal"),record("c","又改回去了",sensitivity)]
      return try HubJSON.decoder().decode(RecordDetail.self, from: JSONSerialization.data(withJSONObject: root))
    }
    let focus = try XCTUnwrap(item.focus(in: read("normal")))
    XCTAssertEqual(focus.version, "b")
    XCTAssertEqual(focus.matchRange(in: "改用木材"), NSRange(location: 2, length: 2))
    XCTAssertNil(item.focus(in: try read("private")))
  }

  func testRecordingCitationUsesTheExactRevisionAndSourceRows() throws {
    let raw = "[10:00:00] 我：先试试看。\n[10:00:05] 我：改用木材。"
    let fields: [String: Any] = [
      "records": [["id":"a", "revision_id":"b", "body":raw, "t_start":"2026-12-06T10:00:00Z"]],
      "turns": [["at":"2026-12-06T10:00:05Z", "text":"改用木材。", "speaker":"我",
                 "sources":[["record_id":"a", "revision_id":"b", "line_index":1, "start":0, "end":5]]]],
    ]
    let transcript = ConversationTranscript(try conversation(fields))
    var focus = RecordSearchFocus(version: "b", query: "", citation: .init(quote: "…改用木材。", body: raw))
    XCTAssertEqual(transcript.searchLocations(recordID: "a", focus: focus), [.turn(0, NSRange(location: 0, length: 5))])
    XCTAssertEqual(transcript.searchLocations(recordID: "x", focus: focus), [])
    XCTAssertEqual(transcript.searchLocations(recordID: "a", focus: .init(version: "a", query: "木材")), [])
    focus.citation = .init(quote: "…先试试看。 [10:00:05] 我：改用木材。", body: raw)
    XCTAssertEqual(transcript.searchLocations(recordID: "a", focus: focus), [.raw(0), .raw(1)])
  }

  func testShareDefaultsToMinimalTextAndExcludesPrivateOrWithdrawnConversations() throws {
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-share.json").standardizedFileURL
    let samples = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [[String: Any]])
    for sample in samples {
      var values = sample
      let turns = try XCTUnwrap(sample["turns"] as? [[String: String]])
      values["turns"] = turns.map { $0.merging(["at":"2026-12-06T10:01:00Z"]) { $1 } }
      let share = ConversationShare(try conversation(values))
      XCTAssertEqual(share?.brief, sample["preview"] as? String)
      XCTAssertFalse(share?.readable.contains("10:01") == true)
      XCTAssertFalse(share?.readable.contains("hidden-title") == true)
      for state in ["private", "excluded"] {
        values["state"] = state
        XCTAssertNil(ConversationShare(try conversation(values)))
      }
    }
  }

  private func conversation(_ fields: [String: Any]) throws -> ConversationDetail {
    var wire: [String: Any] = [
      "id":"fixture", "record_ids":["a"], "state":"ready", "start":"2026-12-06T10:00:00Z",
      "end":"2026-12-06T10:02:00Z", "title":"hidden-title", "points":[],
    ]
    wire.merge(fields) { $1 }
    return try HubJSON.decoder().decode(ConversationDetail.self, from: JSONSerialization.data(withJSONObject: wire))
  }
}
