import Foundation
import XCTest
@testable import Collector
@testable import CollectorCore

final class ViewerFeedbackTests: XCTestCase {
  @MainActor func testFamiliarVoiceRetryKeepsTheCommittedNameAndRequiresConsentForANewOne() throws {
    let values: [String: Any] = ["id": "sample", "t_start": "09:00", "body": "对方 1：早上好"]
    let raw = try HubJSON.decoder().decode(ConversationDetail.Raw.self, from: JSONSerialization.data(withJSONObject: values))
    let row = ConversationTranscript.RawLine(record: raw, index: 0, text: raw.body, before: nil)
    let edit = try XCTUnwrap(ConversationAliasEdit(row: row, binding: .local))
    edit.review = VoiceReview(seconds: 8, saved: false, match: nil, canBrowse: true)
    edit.input = "小满"
    XCTAssertTrue(edit.canSave)
    XCTAssertFalse(edit.wantsVoice)
    edit.teach = true
    let revision = try XCTUnwrap(edit.payload()?["alias_revision"] as? String)
    edit.nameSaved()
    XCTAssertFalse(edit.needsName)
    XCTAssertTrue(edit.canSave)
    XCTAssertTrue(edit.wantsVoice)
    edit.input = "冬青"
    XCTAssertFalse(edit.teach)
    XCTAssertTrue(edit.needsName)
    XCTAssertEqual(edit.payload()?["expected_alias_revision"] as? String, revision)
    edit.input = "小满"
    XCTAssertFalse(edit.canSave)
    edit.teach = true
    XCTAssertTrue(edit.canSave)
    edit.adopt(raw)
    XCTAssertNil(edit.review)
    XCTAssertFalse(edit.teach)
  }

  func testAppearanceAcrossInstallAndUpgrade() throws {
    struct Example: Decodable { let existing: Bool; let saved: String?; let expected: String }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/initial-appearance.json").standardizedFileURL
    for example in try JSONDecoder().decode([Example].self, from: Data(contentsOf: url)) {
      XCTAssertEqual(ViewerAppearance.initial(saved: example.saved, existing: example.existing).rawValue, example.expected)
    }
  }

  @MainActor func testNameChangesAndClearsUseTheOriginalAlias() throws {
    struct Fixture: Decodable {
      struct Edit: Decodable { let original: String; let input: String; let save: Bool }
      let edits: [Edit]
    }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/conversation-participant-alias.json").standardizedFileURL
    for example in try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url)).edits {
      var record: [String: Any] = ["id": "sample", "t_start": "09:00", "body": "对方 1：早上好"]
      if !example.original.isEmpty {
        record["participant_aliases"] = [["participant": "1", "name": example.original, "alias_revision": "previous"]]
      }
      let raw = try HubJSON.decoder().decode(ConversationDetail.Raw.self, from: JSONSerialization.data(withJSONObject: record))
      let row = ConversationTranscript.RawLine(record: raw, index: 0, text: raw.body, before: nil)
      let edit = try XCTUnwrap(ConversationAliasEdit(row: row, binding: nil))
      XCTAssertEqual(edit.input, example.original)
      edit.input = example.input
      XCTAssertEqual(edit.canSave, example.save)
    }
  }

  func testFailedQuestionOffersRetryWithoutAnUnrelatedFollowUp() {
    XCTAssertFalse(AskSession.State.asking.allowsFollowUp)
    XCTAssertFalse(AskSession.State.failed("Unavailable").allowsFollowUp)
    XCTAssertTrue(AskSession.State.answered([], []).allowsFollowUp)
    XCTAssertTrue(AskSession.State.notFound([]).allowsFollowUp)
  }

  func testFailedFollowUpKeepsTheQuestionEvenWhenItMatchesTheSearchField() {
    let turn = AskSession.Turn(question: "When?", state: .failed("Offline"))
    XCTAssertNotEqual(turn.heading(singleTurn: true, search: " When? "), turn.question)
    XCTAssertEqual(turn.heading(singleTurn: true, search: "Another topic"), turn.question)
    XCTAssertEqual(turn.heading(singleTurn: false, search: turn.question), turn.question)
  }

  func testBackfilledDraftAfterCutoffWithoutActiveCatchUp() throws {
    let data = Data("""
      {"date":"2026-12-09","drafts":[
        {"id":"draft","title":"晚些时候的对话","excerpt":"周末再看","t_start":"14:02","t_end":"14:08","active_seconds":360,"sources":[],"apps":[],"record_ids":[]}
      ]}
      """.utf8)
    let source = try HubAPI.decodeDiary(data)
    let diary = DayDiary(date: source.date, detail: nil, drafts: source.drafts, needsRegen: nil,
                         failed: nil, isLocalDay: true)
    let selection = TimelineDaySelection(diary: diary, isToday: false)
    XCTAssertNil(diary.catchUpDate)
    XCTAssertEqual(selection.drafts.count, 1)
    let at = try XCTUnwrap(Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 13, minute: 17)))
    AppLanguage.$scopedLanguage.withValue(.zh) {
      XCTAssertEqual(ReviewTime.cutoff(at, on: at, selection: selection, failed: false), "已整理到 13:17")
    }
  }
}
