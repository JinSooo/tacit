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
}
