import Foundation
import XCTest
@testable import Collector
import CollectorCore

final class ConversationTranscriptTests: XCTestCase {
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
