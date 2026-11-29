import Foundation
import XCTest
@testable import CollectorCore

final class TimelineDaySelectionTests: XCTestCase {
  func testReviewedSegmentReplacesSameIDDraftAndOtherDraftsAreOnlyForToday() throws {
    let diary = try fixture(review: [reviewed], drafts: [draft(), draft(id: "next")])

    let today = TimelineDaySelection(diary: diary, isToday: true)
    XCTAssertEqual(today.reviewedItems?.map(\.id), ["plants"])
    XCTAssertEqual(today.reviewedItems?.map(\.title), ["整理育苗盘"])
    XCTAssertEqual(today.drafts.map(\.id), ["next"])
    XCTAssertTrue(today.hasContent)

    let yesterday = TimelineDaySelection(diary: diary, isToday: false)
    XCTAssertEqual(yesterday.reviewedItems, today.reviewedItems)
    XCTAssertTrue(yesterday.drafts.isEmpty)

    let draftOnly = try fixture(review: nil, drafts: [draft()])
    XCTAssertTrue(TimelineDaySelection(diary: draftOnly, isToday: true).hasContent)
    XCTAssertFalse(TimelineDaySelection(diary: draftOnly, isToday: false).hasContent)
  }

  func testMissingProvenanceRejectsWholeReviewAndDoesNotSuppressDraft() throws {
    var legacy = reviewed
    legacy["id"] = "legacy"
    legacy.removeValue(forKey: "record_ids")
    let diary = try fixture(review: [reviewed, legacy], drafts: [draft()])

    let today = TimelineDaySelection(diary: diary, isToday: true)
    XCTAssertNil(today.reviewedItems)
    XCTAssertEqual(today.drafts.map(\.id), ["plants"])
    XCTAssertTrue(today.hasContent)
    XCTAssertFalse(TimelineDaySelection(diary: diary, isToday: false).hasContent)
  }

  func testCompletedEmptyReviewCountsAsContentForLoading() throws {
    let empty = TimelineDaySelection(diary: try fixture(review: []), isToday: true)
    XCTAssertEqual(empty.reviewedItems, [])
    XCTAssertTrue(empty.drafts.isEmpty)
    XCTAssertTrue(empty.hasContent)

    let missing = TimelineDaySelection(diary: try fixture(review: nil, drafts: []), isToday: true)
    XCTAssertNil(missing.reviewedItems)
    XCTAssertFalse(missing.hasContent)
    XCTAssertFalse(TimelineDaySelection(diary: nil, isToday: true).hasContent)
  }

  private var reviewed: [String: Any] {
    ["id": "plants", "title": "整理育苗盘", "description": "标好浇水区。",
     "t_start": "2026-01-15T10:00:00+09:00", "t_end": "2026-01-15T10:30:00+09:00",
     "active_seconds": 1800, "sources": ["manual.note"], "evidence": [], "record_ids": [] as [String]]
  }

  private func draft(id: String = "plants") -> [String: Any] {
    ["id": id, "title": "育苗群", "excerpt": "我去拿标签。",
     "t_start": "2026-01-15T10:00:00+09:00", "t_end": "2026-01-15T10:05:00+09:00",
     "active_seconds": 300, "sources": ["mac.wechat"], "apps": [], "record_ids": ["fixture-1"]]
  }

  private func fixture(review: [[String: Any]]?, drafts: [[String: Any]]? = nil) throws -> DayDiary {
    var wire: [String: Any] = ["date": "2026-01-15"]
    if let review { wire["detail"] = ["items": review] }
    if let drafts { wire["drafts"] = drafts }
    return try HubJSON.decoder().decode(DayDiary.self, from: JSONSerialization.data(withJSONObject: wire))
  }
}
