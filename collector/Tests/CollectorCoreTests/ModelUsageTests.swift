import Foundation
import XCTest
@testable import CollectorCore

final class ModelUsageTests: XCTestCase {
  func testLimitConvertsTenThousandsToExactIntegerTokens() {
    let range = 1...1_000_000_000
    for (value, text) in [(1, "0.0001"), (12_345, "1.2345"), (40_000, "4"), (1_000_000_000, "100000")] {
      XCTAssertEqual(DailyTokenLimit.inputText(tokens: value), text)
      XCTAssertEqual(DailyTokenLimit.tokens(from: text, range: range), value)
    }
    for invalid in ["", "0", "-1", "1e2", "0.00001", "100000.0001", "1.2token"] {
      XCTAssertNil(DailyTokenLimit.tokens(from: invalid, range: range))
    }
  }

  func testLineRequiresReportedUsageAndIncludesZeroTimelineUsage() throws {
    let decoder = HubJSON.decoder()
    let empty = try decoder.decode(ModelUsageSummary.self, from: Data(
      #"{"days_with_usage":0,"average_daily_tokens":null,"average_daily_timeline_tokens":null,"today_tokens":0}"#.utf8
    ))
    XCTAssertNil(empty.line)
    XCTAssertNil(empty.todayDescription)
    XCTAssertEqual(empty.quantity(206, lang: .zh), "206")
    XCTAssertEqual(empty.quantity(9_123, lang: .en), "9,123")
    let reported = try decoder.decode(ModelUsageSummary.self, from: Data(
      #"{"days_with_usage":2,"average_daily_tokens":40000,"average_daily_timeline_tokens":0,"today_tokens":10000}"#.utf8
    ))
    XCTAssertEqual(reported.line, "近 7 天日均 4 万 token，其中时间线日均 0 token。今天已用 1 万 token。")
    let real = try decoder.decode(ModelUsageSummary.self, from: Data(
      #"{"days_with_usage":7,"average_daily_tokens":6134650,"average_daily_timeline_tokens":508906,"today_tokens":94589}"#.utf8
    ))
    XCTAssertEqual(real.line, "近 7 天日均 613 万 token，其中时间线日均 51 万 token。今天已用 9.5 万 token。")
    AppLanguage.$scopedLanguage.withValue(.zh) {
      XCTAssertEqual(real.todayDescription, "今天已用 9.5 万 token")
    }
    AppLanguage.$scopedLanguage.withValue(.en) {
      XCTAssertEqual(real.todayDescription, "94,589 tokens today")
    }
  }
}
