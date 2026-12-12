import Foundation
import XCTest
@testable import Collector
@testable import CollectorCore

final class WeekReviewTests: XCTestCase {
  func testCalendarAndExistingOverviews() throws {
    struct Dates: Decodable { let selected, today: String; let expected: [String] }
    struct Content: Decodable { let summary, expected: String; let titles: [String] }
    struct Cases: Decodable { let dates: [Dates]; let content: [Content] }
    let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/week-review.json").standardizedFileURL
    let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: path))
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    for item in cases.dates {
      let first = try XCTUnwrap(TimelineDay.date(item.selected, calendar: cal))
      let last = try XCTUnwrap(TimelineDay.date(item.today, calendar: cal))
      XCTAssertEqual(WeekReview.dates(containing: first, through: last, calendar: cal)
        .map { TimelineDay.key($0, calendar: cal) }, item.expected)
    }
    for item in cases.content {
      XCTAssertEqual(WeekReview.line(summary: item.summary, titles: item.titles), item.expected)
    }
  }
}
