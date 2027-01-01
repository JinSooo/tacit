import SwiftUI
import Foundation
import XCTest
@testable import Collector
import CollectorCore

final class ConversationTranscriptTests: XCTestCase {
  func testCompactConversationSummaryMatchesPhone() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-summary-preview.json")
    for sample in try JSONDecoder().decode([[String]].self, from: Data(contentsOf: file)) {
      XCTAssertEqual(ConversationReading.preview(sample[0], compact: true), sample[1])
    }
  }

  func testSummaryOpensOnACompleteSentenceAndKeepsTheRestForExpansion() {
    let first = "样纸改到明天下午交付。"
    let long = first + String(repeating: "展厅要等施工结束才能开门。", count: 12)
    XCTAssertEqual(ConversationReading.preview(long), first)
    XCTAssertEqual(ConversationReading.preview(first), first)
    XCTAssertTrue(ConversationReading.preview(String(repeating: "展板", count: 90)).hasSuffix("…"))
  }

  @MainActor func testFalseStartsOnlyChangeReadableWordsAndKeepOriginalCoordinates() throws {
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-reading-repeats.json")
    func makeTurn(_ words: String, revision: String, spellings: [[String: Any]] = []) throws -> ConversationDetail.Turn {
      let source: [String: Any] = ["record_id": "paper", "revision_id": revision, "line_index": 0,
                                   "start": 0, "end": words.utf16.count]
      let wire: [String: Any] = ["at": "2026-12-02T13:10:00Z", "speaker": "我", "text": words,
                                  "sources": [source], "spellings": spellings]
      return try HubJSON.decoder().decode(ConversationDetail.Turn.self, from: JSONSerialization.data(withJSONObject: wire))
    }
    let pauses = fixture.deletingLastPathComponent().appendingPathComponent("conversation-reading-pauses.json")
    for sample in try [fixture, pauses].flatMap({ try JSONDecoder().decode([[String]].self, from: Data(contentsOf: $0)) }) {
      let turn = try makeTurn(sample[0], revision: "paper")
      XCTAssertEqual(String(ConversationSpellingText.annotated(turn).characters), sample[1])
      XCTAssertEqual(turn.text, sample[0])
      let edited = try makeTurn(sample[0], revision: "corrected")
      XCTAssertEqual(String(ConversationSpellingText.annotated(edited).characters), sample[0])
    }
    let words = "📐 先看样件。呃，我们我们看下纸鸢档案。"
    let range = (words as NSString).range(of: "纸鸢档案")
    let turn = try makeTurn(words, revision: "paper", spellings: [
      ["start": range.location, "end": NSMaxRange(range), "original": "纸园档案"],
    ])
    let shown = ConversationSpellingText.annotated(turn, ranges: [range], accent: .orange)
    let run = try XCTUnwrap(shown.runs.first(where: { $0.link != nil && $0.backgroundColor != nil }))
    XCTAssertEqual(String(shown[run.range].characters), "纸鸢档案")
    XCTAssertEqual(turn.unspelledText, "📐 先看样件。呃，我们我们看下纸园档案。")
  }

  func testLocalizedSpeakerKeepsSelfEmphasisWithoutClaimingANamesake() throws {
    func display(_ speaker: String, named: Bool = false, lang: AppLanguage = .en) throws -> (name: String, me: Bool) {
      let wire = try JSONSerialization.data(withJSONObject: [
        "at": "2026-12-02T13:10:00Z", "speaker": speaker, "text": "Try the map.", "named_participant": named,
      ])
      return try HubJSON.decoder().decode(ConversationDetail.Turn.self, from: wire).displaySpeaker(lang: lang)
    }
    XCTAssertEqual(try display("我").name, "Me")
    XCTAssertTrue(try display("我").me)
    XCTAssertTrue(try display("Me").me)
    XCTAssertFalse(try display("Me", named: true).me)
    XCTAssertFalse(try display("我", named: true, lang: .zh).me)
    XCTAssertEqual(try display("对方 1", named: true).name, "对方 1")
  }

  @MainActor func testSharedNameSpellingDisplay() throws {
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-name-spelling.json").standardizedFileURL
    let sample = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let display = try XCTUnwrap(sample["display"] as? [String: Any])
    let wire = try JSONSerialization.data(withJSONObject: try XCTUnwrap(display["wire"]))
    let detail = try HubJSON.decoder().decode(ConversationDetail.self, from: wire)
    let turn = try XCTUnwrap(detail.turns.first)
    let annotated = ConversationSpellingText.annotated(turn)
    let original = try XCTUnwrap(display["original_text"] as? String)
    XCTAssertEqual(turn.unspelledText, original)
    XCTAssertEqual(String(annotated.characters), turn.text)
    XCTAssertEqual(annotated.runs.compactMap { $0.link?.absoluteString }, ["tacit-spelling:/6", "tacit-spelling:/13"])
    XCTAssertEqual(annotated.runs.filter { $0.underlineStyle != nil }.count, 2)
    XCTAssertEqual(ConversationBody.originalTranscript(detail), "[10:00:03] 我：\(original)")
    XCTAssertFalse(ConversationTranscript(detail).playbackParts.isEmpty)
  }

  func testSharedReadableConversationSources() throws {
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-readable.json").standardizedFileURL
    let decoded = try JSONSerialization.jsonObject(with: Data(contentsOf: fixture))
    for entry in try XCTUnwrap(decoded as? [[String: Any]]) {
      let name = try XCTUnwrap(entry["name"] as? String)
      let records = try XCTUnwrap(entry["records"] as? [[String: Any]])
      let expected = try XCTUnwrap(entry["raw_rows"] as? [[Int]])
      let points = expected.indices.map { "Fixture point \($0)" }
      var wire = entry
      wire["id"] = "fixture"
      wire["record_ids"] = records.compactMap { $0["id"] }
      wire["state"] = "ready"
      wire["start"] = records.first?["t_start"]
      wire["end"] = records.last?["t_end"]
      wire["points"] = points
      let detail = try HubJSON.decoder().decode(ConversationDetail.self, from: JSONSerialization.data(withJSONObject: wire))
      let transcript = ConversationTranscript(detail)
      XCTAssertEqual(transcript.pointRawRows, expected, name)
      XCTAssertEqual(transcript.turnRawRows.map(\.count), detail.turns.map { $0.sources?.count ?? 0 }, name)
      for (index, turn) in detail.turns.enumerated() {
        for (source, row) in zip(turn.sources ?? [], transcript.turnRawRows[index]) {
          let text = (turn.text as NSString).substring(with: NSRange(location: source.start, length: source.end - source.start))
          XCTAssertTrue(transcript.rawLines[row].hasSuffix(text), name)
        }
      }
      if name.hasPrefix("three fragments") {
        let secondHomonym = detail.turns[2].text
        XCTAssertEqual(transcript.pointLocations[1].first, .turn(2, NSRange(location: 0, length: secondHomonym.utf16.count)))
        XCTAssertEqual(transcript.pointLocations[2], [.raw(3)])
        XCTAssertEqual(transcript.supportingLocations(1, original: false), transcript.pointLocations[1])
        XCTAssertEqual(transcript.supportingLocations(1, original: true), expected[1].map(ConversationTranscript.Location.raw))
        XCTAssertEqual(transcript.supportingLocations(2, original: false), [.raw(3)])
        XCTAssertNil(transcript.playingRange(turn: 0, elapsed: 1))
      }
      if name.hasPrefix("continuous speech") {
        let part = try XCTUnwrap(transcript.playbackParts[0])
        XCTAssertEqual(part.upperBound.timeIntervalSince(part.lowerBound), 12)
        for (elapsed, words) in [(0.0, "先准备底板。"), (1.95, "先准备底板。"), (2.0, "再检查刻度。"), (10.0, "还要核对日期。")] {
          let range = try XCTUnwrap(transcript.playingRange(turn: 0, elapsed: elapsed))
          XCTAssertEqual((detail.turns[0].text as NSString).substring(with: range), words)
        }
        XCTAssertNil(transcript.playingRange(turn: 1, elapsed: 0))
      }
    }
  }

  func testLocatesUtteranceWithinMergedTurn() throws {
    let paragraph = "Bring the model. 📐 Measure the shelf."
    let transcript = try transcript(
      records: [record("a", body: "[10:00:00] 我：Bring the model.\n[10:00:02] 我：📐 Measure the shelf.")],
      turns: [turn("10:00:00", paragraph)], sources: [[source("a", line: 1)]])
    XCTAssertEqual(transcript.pointLocations, [[.turn(0, (paragraph as NSString).range(of: "📐 Measure the shelf."))]])
  }

  func testKeepsTwoSourcesInPointOrderAndUsesPointIndex() throws {
    let paragraph = "先量好玻璃，再确认展柜尺寸。"
    let transcript = try transcript(
      records: [record("a", body: "[10:00:00] 我：先量好玻璃"),
                record("b", body: "[10:00:00] 我：再确认展柜尺寸。")],
      turns: [turn("10:00:00", paragraph)],
      sources: [[], [source("b", line: 0), source("a", line: 0)]], points: ["检查展柜", "检查展柜"])
    XCTAssertEqual(transcript.pointLocations, [
      [], [.turn(0, (paragraph as NSString).range(of: "再确认展柜尺寸。")),
           .turn(0, (paragraph as NSString).range(of: "先量好玻璃"))],
    ])
  }

  func testMediaLinkPicksTheRepeatedLineOnlyInTheMatchedRevision() throws {
    let (fixture, _) = try MediaFixture.load()
    let link = try XCTUnwrap(fixture.linkedPassages["conversation"])
    let focus = try XCTUnwrap(link.speechFocus)
    let body = "[10:00:01] 我：琥珀展台\n\n[10:00:03] 对方：琥珀展台"
    let original = try transcript(records: [record(link.recordId, revision: link.versionId, body: body)], sources: nil)
    XCTAssertEqual(original.searchLocations(recordID: link.recordId, focus: focus), [.raw(2)])
    let revised = try transcript(records: [record(link.recordId, revision: "new", body: body)], sources: nil)
    XCTAssertTrue(revised.searchLocations(recordID: link.recordId, focus: focus).isEmpty)
  }

  func testCountsBlankLFSeparatedLines() throws {
    let transcript = try transcript(
      records: [record("a", body: "[10:00:00] 我：Bring the model.\r\n\n[10:00:02] 我：Check the corner.\n")],
      sources: [[source("a", line: 2)]])
    XCTAssertEqual(transcript.rawLines, ["[10:00:00] 我：Bring the model.\r", "", "[10:00:02] 我：Check the corner.", ""])
    XCTAssertEqual(transcript.pointLocations, [[.raw(2)]])
  }

  func testIgnoresMissingRecordAndKeepsOtherSource() throws {
    let transcript = try transcript(
      records: [record("a", body: "Check the corner.")],
      sources: [[source("missing", revision: "a", line: 0), source("a", line: 0)]])
    XCTAssertEqual(transcript.pointLocations, [[.raw(0)]])
  }

  func testIgnoresMismatchedAndMissingRevisions() throws {
    var legacy = record("b", body: "Bring the model.")
    legacy["revision_id"] = nil
    let transcript = try transcript(
      records: [record("a", revision: "a-corrected", body: "Check the corner."), legacy],
      sources: [[source("a", line: 0), source("b", line: 0)], [source("a", revision: "a-corrected", line: 0)]],
      points: ["Check", "Corrected"])
    XCTAssertEqual(transcript.pointLocations, [[], [.raw(0)]])
  }

  func testIgnoresOutOfBoundsLineEvenWhenNextRecordHasText() throws {
    let transcript = try transcript(
      records: [record("a", body: "Bring the model."), record("b", body: "Check the corner.")],
      sources: [[source("a", line: 1), source("b", line: -1)]])
    XCTAssertEqual(transcript.pointLocations, [[]])
  }

  func testFallsBackToRawWhenCleanupRemovedUtterance() throws {
    let transcript = try transcript(
      records: [record("a", body: "[10:00:00] 我：Check the corner.\n[10:00:02] 我：嗯")],
      turns: [turn("10:00:00", "Check the corner.")], sources: [[source("a", line: 1)]])
    XCTAssertEqual(transcript.pointLocations, [[.raw(1)]])
  }

  func testDoesNotMistakeSubstringOfAnotherUtteranceForSource() throws {
    let transcript = try transcript(
      records: [record("a", body: "[10:00:00] 我：Check the corner.\n[10:00:02] 我：the corner.")],
      turns: [turn("10:00:00", "Check the corner.")], sources: [[source("a", line: 1)]])
    XCTAssertEqual(transcript.pointLocations, [[.raw(1)]])
  }

  func testDoesNotMistakeSurvivingUtteranceForItsRemovedEcho() throws {
    let utterance = "Check the corner."
    let transcript = try transcript(
      records: [record("a", body: "[10:00:00] 我：\(utterance)\n[10:00:02] 我：\(utterance)")],
      turns: [turn("10:00:00", utterance)], sources: [[source("a", line: 0), source("a", line: 1)]])
    XCTAssertEqual(transcript.pointLocations, [[.turn(0, NSRange(location: 0, length: utterance.utf16.count)), .raw(1)]])
  }

  func testMatchesSameTextByTimeInDifferentParagraphs() throws {
    let utterance = "Check the corner."
    let transcript = try transcript(
      records: [record("a", body: "[10:00:00] 我：\(utterance)\n[10:01:20] 我：\(utterance)")],
      turns: [turn("10:00:00", utterance), turn("10:01:20", utterance)], sources: [[source("a", line: 1)]])
    XCTAssertEqual(transcript.pointLocations, [[.turn(1, NSRange(location: 0, length: utterance.utf16.count))]])
  }

  func testUsesRecordLocalClockAcrossMidnight() throws {
    let utterance = "Check the corner."
    let transcript = try transcript(
      records: [record("a", body: "[00:01:00] 我：\(utterance)", start: "2026-12-06T23:59:00+08:00")],
      turns: [["at": "2026-12-06T16:01:00Z", "speaker": "Me", "text": utterance]], sources: [[source("a", line: 0)]])
    XCTAssertEqual(transcript.pointLocations, [[.turn(0, NSRange(location: 0, length: utterance.utf16.count))]])
  }

  func testLegacySummarySuppliesNoLocations() throws {
    let transcript = try transcript(records: [record("a", body: "Check the corner.")], sources: nil)
    XCTAssertNil(transcript.detail.pointSources)
    XCTAssertEqual(transcript.detail.points, ["Check"])
    XCTAssertEqual(transcript.pointLocations, [[]])
  }

  func testRejectsAllSourcesWhenSourceCountDiffersFromPointCount() throws {
    let utterance = "Bring the model."
    let citation = [source("a", line: 0)]
    for sources in [[citation], [citation, citation, citation]] {
      let transcript = try transcript(
        records: [record("a", body: "[10:00:00] 我：\(utterance)")],
        turns: [turn("10:00:00", utterance)], sources: sources, points: ["First point", "Second point"])
      XCTAssertEqual(transcript.pointLocations, [[], []], "Received \(sources.count) source lists")
    }
  }

  @MainActor
  func testCanConstructCitationLocationsFromADetachedTask() async throws {
    let detail = try detail(records: [record("a", body: "[10:00:00] 我：Check the corner.")],
                            sources: [[source("a", line: 0)]])
    // No actor hop is needed to call the synchronous initializer on this executor.
    let result = await Task.detached { ConversationTranscript(detail) }.value
    XCTAssertEqual(result.pointLocations, [[.raw(0)]])
  }

  private func transcript(records: [[String: String]], turns: [[String: String]] = [],
                          sources: [[[String: Any]]]?, points: [String] = ["Check"]) throws -> ConversationTranscript {
    ConversationTranscript(try detail(records: records, turns: turns, sources: sources, points: points))
  }

  private func detail(records: [[String: String]], turns: [[String: String]] = [],
                      sources: [[[String: Any]]]?, points: [String] = ["Check"]) throws -> ConversationDetail {
    var wire: [String: Any] = [
      "id": "conversation", "record_ids": records.compactMap { $0["id"] }, "state": "ready",
      "start": "2026-12-06T10:00:00Z", "end": "2026-12-06T10:02:00Z",
      "points": points, "turns": turns, "records": records,
    ]
    wire["point_sources"] = sources
    let data = try JSONSerialization.data(withJSONObject: wire)
    return try HubJSON.decoder().decode(ConversationDetail.self, from: data)
  }

  private func record(_ id: String, revision: String? = nil, body: String,
                      start: String = "2026-12-06T10:00:00Z") -> [String: String] {
    ["id": id, "revision_id": revision ?? id, "t_start": start, "body": body]
  }

  private func source(_ id: String, revision: String? = nil, line: Int) -> [String: Any] {
    ["record_id": id, "revision_id": revision ?? id, "line_index": line]
  }

  private func turn(_ clock: String, _ text: String) -> [String: String] {
    ["at": "2026-12-06T\(clock)Z", "speaker": "Me", "text": text]
  }
}
