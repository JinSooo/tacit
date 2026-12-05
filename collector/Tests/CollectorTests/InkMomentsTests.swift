import Foundation
import XCTest
@testable import Collector

final class InkMomentsTests: XCTestCase {
  func testPolishOnlyPlaysForVisibleDraftBecomingReadyOnTheSameDay() {
    XCTAssertTrue(InkMoments.shouldPolish(wasDraft: true, isDraft: false, sameDay: true, visible: true))
    XCTAssertFalse(InkMoments.shouldPolish(wasDraft: false, isDraft: false, sameDay: true, visible: true))
    XCTAssertFalse(InkMoments.shouldPolish(wasDraft: true, isDraft: true, sameDay: true, visible: true))
    XCTAssertFalse(InkMoments.shouldPolish(wasDraft: false, isDraft: true, sameDay: true, visible: true))
    XCTAssertFalse(InkMoments.shouldPolish(wasDraft: true, isDraft: false, sameDay: false, visible: true))
    XCTAssertFalse(InkMoments.shouldPolish(wasDraft: true, isDraft: false, sameDay: true, visible: false))
  }

  func testOverviewWritesForTheFirstSummaryAfterLoadAndForVisibleSameDayUpdates() {
    let day = Date(timeIntervalSince1970: 0)
    let empty = InkOverviewSnapshot(day: day, text: nil, unfiltered: true, loaded: true)
    let first = InkOverviewSnapshot(day: day, text: "First summary", unfiltered: true, loaded: true)
    let updated = InkOverviewSnapshot(day: day, text: "Updated summary", unfiltered: true, loaded: true)

    XCTAssertTrue(first.shouldWrite(after: empty, visible: true))
    XCTAssertTrue(updated.shouldWrite(after: first, visible: true))
    XCTAssertFalse(first.shouldWrite(after: first, visible: true))
    XCTAssertFalse(empty.shouldWrite(after: first, visible: true))
    XCTAssertFalse(updated.shouldWrite(after: first, visible: false))
  }

  func testOverviewDoesNotWriteWhenLoadingInitiallySwitchingDaysOrClearingAFilter() {
    let day = Date(timeIntervalSince1970: 0)
    let summary = InkOverviewSnapshot(day: day, text: "New summary", unfiltered: true, loaded: true)
    let loading = InkOverviewSnapshot(day: day, text: nil, unfiltered: true, loaded: false)
    let yesterday = InkOverviewSnapshot(day: day.addingTimeInterval(-86_400), text: "Other day", unfiltered: true, loaded: true)
    let filtered = InkOverviewSnapshot(day: day, text: nil, unfiltered: false, loaded: true)

    XCTAssertFalse(summary.shouldWrite(after: loading, visible: true))
    XCTAssertFalse(summary.shouldWrite(after: yesterday, visible: true))
    XCTAssertFalse(summary.shouldWrite(after: filtered, visible: true))
  }

  func testGlyphDelayUsesLineIndexAndPositionInsideTheActualLine() {
    XCTAssertEqual(InkMoments.glyphDelay(line: 0, left: 45, lineLeft: 45, lineWidth: 120), 0, accuracy: 0.000_001)
    XCTAssertEqual(InkMoments.glyphDelay(line: 1, left: 105, lineLeft: 45, lineWidth: 120), 0.385, accuracy: 0.000_001)
    XCTAssertEqual(InkMoments.glyphDelay(line: 2, left: 165, lineLeft: 45, lineWidth: 120), 0.77, accuracy: 0.000_001)
    XCTAssertEqual(InkMoments.glyphDelay(line: 1, left: 0, lineLeft: 0, lineWidth: 0), 0.17, accuracy: 0.000_001)
    XCTAssertEqual(InkMoments.glyphDelay(line: 1, left: 200, lineLeft: 45, lineWidth: 120), 0.60, accuracy: 0.000_001)
  }
}
