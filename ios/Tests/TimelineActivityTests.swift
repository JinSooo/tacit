import XCTest
@testable import Tacit

final class TimelineActivityTests: XCTestCase {
  private var calendar: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 0)!
    return calendar
  }
  private func iso(_ clock: String) -> String { "2026-12-13T\(clock):00Z" }
  private func date(_ clock: String) -> Date { ComputerTime.parse(iso(clock))! }
  private func shared(_ values: [String: Any]) throws -> ComputerSegment {
    let item = ["id": "entry", "title": "Day"].merging(values) { _, value in value }
    return try JSONDecoder().decode(ComputerSegment.self, from: JSONSerialization.data(withJSONObject: item))
  }

  func testShortMarksDoNotCoverQuietMinutesBetweenThem() {
    let pointsPerSecond: CGFloat = 360 / (10 * 3600)
    let short = TimelineActivity.cuts(width: 20 * pointsPerSecond)
    let gap = 180 * pointsPerSecond
    XCTAssertEqual(short.count, 1)
    XCTAssertLessThanOrEqual(short.thickness, 20 * pointsPerSecond)
    XCTAssertGreaterThanOrEqual(short.pitch + gap - short.thickness, gap)
  }

  func testSharedIntervalsKeepTheGapAndIgnoreReversedRanges() throws {
    #if SWIFT_PACKAGE
    let bundle = Bundle.module
    #else
    let bundle = Bundle(for: Self.self)
    #endif
    let url = try XCTUnwrap(bundle.url(forResource: "ComputerPresenceFixture", withExtension: "json"))
    struct Sample: Decodable {
      struct Span: Decodable { let start, end: String }
      let t_start, t_end: String
      let active_seconds: Double
      let active_intervals, expected: [Span]
    }
    let sample = try JSONDecoder().decode(Sample.self, from: Data(contentsOf: url))
    let segment = try shared([
      "t_start": iso(sample.t_start), "t_end": iso(sample.t_end), "active_seconds": sample.active_seconds,
      "active_intervals": sample.active_intervals.map { ["start": iso($0.start), "end": iso($0.end)] }
    ])
    let intervals = TimelineActivity.intervals(on: date("00:00"), talks: [], segments: [segment], calendar: calendar)
    XCTAssertEqual(intervals, sample.expected.map { DateInterval(start: date($0.start), end: date($0.end)) })
  }

  func testUnknownLocationsAndInstantEventsAreNeverFilledIn() throws {
    let base: [String: Any] = ["t_start": iso("14:00"), "t_end": iso("15:00")]
    let missing = try shared(base)
    let instant = try shared(base.merging(["active_seconds": 0]) { _, value in value })
    let sparse = try shared(base.merging(["active_seconds": 300]) { _, value in value })
    let empty = try shared(base.merging(["active_seconds": 3600, "active_intervals": []]) { _, value in value })
    XCTAssertTrue(TimelineActivity.intervals(on: date("00:00"), talks: [], segments: [missing, instant, sparse, empty],
                                             calendar: calendar).isEmpty)
    let continuous = try shared(base.merging(["active_seconds": 3600]) { _, value in value })
    XCTAssertEqual(TimelineActivity.intervals(on: date("00:00"), talks: [], segments: [continuous], calendar: calendar),
                   [DateInterval(start: date("14:00"), end: date("15:00"))])
  }

  func testVisibleSpeechIsClippedToTheDayAndMergedWithSharedRecords() throws {
    var talk = Conversation(id: UUID(), session: UUID())
    func line(_ at: String, _ duration: Double, text: String? = "A sentence") -> SpokenLine {
      var result = SpokenLine(id: UUID(), start: date(at), duration: duration, cluster: "one")
      result.text = text
      return result
    }
    talk.lines = [line("11:00", 60), line("11:02", 90, text: nil), line("23:59", 125)]
    XCTAssertTrue(TimelineActivity.intervals(on: date("00:00"), talks: [talk], segments: [], calendar: calendar).isEmpty)
    talk.admitted = true
    let segment = try shared(["t_start": iso("11:00"), "t_end": iso("11:02"), "active_seconds": 120])
    let intervals = TimelineActivity.intervals(on: date("00:00"), talks: [talk], segments: [segment], calendar: calendar)
    XCTAssertEqual(intervals, [DateInterval(start: date("11:00"), duration: 120),
                               DateInterval(start: date("23:59"), duration: 60)])
  }

  func testAdjacentAudioSamplesDoNotAnnounceAnExtraGap() {
    var talk = Conversation(id: UUID(), session: UUID())
    talk.admitted = true
    let start = date("15:23"), duration = 416.0 / 3
    talk.lines = (0..<3).map { index in
      var line = SpokenLine(id: UUID(), start: start.addingTimeInterval(duration * Double(index)),
                            duration: duration, cluster: "one")
      line.text = "One utterance"
      return line
    }
    let intervals = TimelineActivity.intervals(on: start, talks: [talk], segments: [], calendar: calendar)
    XCTAssertEqual(intervals.count, 1)
    XCTAssertEqual(intervals.first?.duration ?? 0, 416, accuracy: 0.000001)
  }
}
