import XCTest
@testable import Tacit

final class TimelineActivityTests: XCTestCase {
  func testPendingQuietAnswerSeparatesTurnsAndDoesNotImplyASpeakerAfterConsent() throws {
    let start = Date().day.addingTimeInterval(3600)
    let opening = SpokenLine(id: UUID(), start: start, duration: 2, cluster: "keeper", me: true, originalText: "看见灯塔了吗？")
    let reply = SpokenLine(id: UUID(), start: start.addingTimeInterval(3), duration: 1, cluster: SpokenLine.quietReply, originalText: "")
    let closing = SpokenLine(id: UUID(), start: start.addingTimeInterval(5), duration: 2, cluster: "keeper", me: true, originalText: "沿着海堤走。")
    var talk = Conversation(id: UUID(), session: UUID(), lines: [opening, reply, closing], admitted: true)
    XCTAssertEqual(talk.transcriptParagraphs.map(\.id), [opening.id, closing.id])
    XCTAssertEqual(talk.transcript.map(\.id), [opening.id, closing.id])
    let paragraphs = TranscriptReadingRow.rows(talk.transcriptParagraphs, expanded: [])
    let original = talk.transcript.map(TranscriptReadingRow.original)
    for (rows, originals) in [(paragraphs, false), (original, true)] {
      let rendered = TranscriptReadingRow.interleaving(rows, audioIn: talk, originals: originals)
      XCTAssertEqual(rendered.map(\.id), talk.lines.map(\.id))
    }
    XCTAssertEqual(talk.untranscribedClips, [reply.id])
    talk.lines[1].manual = true
    talk.lines[1].text = "看见了。"
    XCTAssertTrue(talk.untranscribedClips.isEmpty)
    XCTAssertTrue(talk.matchingLines(in: talk.transcript, query: TranscriptSpeaker.other.label).isEmpty)
    XCTAssertNotEqual(talk.intelligenceSpeaker(talk.lines[1], .zh), "对方")
    let preview = try XCTUnwrap(TranscriptPreview(talk))
    XCTAssertNotEqual(preview.turns[1].speaker, TranscriptSpeaker.other.label)
    XCTAssertTrue(talk.canEditTranscript(talk.lines[1]))
    talk.lines[1].speakerCorrection = .me
    XCTAssertEqual(talk.intelligenceSpeaker(talk.lines[1], .zh), "我")
    XCTAssertEqual(talk.matchingLines(in: talk.transcript, query: TranscriptSpeaker.me.label).map(\.id), talk.lines.map(\.id))
    XCTAssertFalse(talk.lines[1].matched)
  }

  func testOvernightSentencesRemainDistinctWhenTheHeaderIsOffscreen() throws {
    let calendar = Calendar.current
    let first = try XCTUnwrap(calendar.date(from: DateComponents(year: 2025, month: 12, day: 31, hour: 9)))
    let next = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: first))
    let lines = [first, next].map {
      SpokenLine(id: UUID(), start: $0, duration: 1, cluster: "pier", me: true, originalText: "The pier is closed.")
    }
    let talk = Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true)
    XCTAssertEqual(first.sentenceClock, next.sentenceClock)
    XCTAssertNotEqual(talk.sentenceTime(lines[0]), talk.sentenceTime(lines[1]))
    XCTAssertEqual(talk.transcriptParagraphs.map(\.id), lines.map(\.id))
    for line in lines {
      let label = talk.sentenceTime(line)
      XCTAssertTrue(label.contains(line.start.calendarLabel(month: .abbreviated)))
      XCTAssertTrue(label.contains(line.start.sentenceClock))
    }
    let short = Conversation(id: UUID(), session: UUID(), lines: [lines[0]], admitted: true)
    XCTAssertEqual(short.sentenceTime(lines[0]), first.sentenceClock)
  }

  func testReadingKeepsTheFirstReplyAfterMidnightUnderItsOwnDate() {
    let midnight = Date().day
    func line(_ offset: Double, _ text: String) -> SpokenLine {
      SpokenLine(id: UUID(), start: midnight.addingTimeInterval(offset), duration: 0.5,
                 cluster: "pier", me: true, originalText: text)
    }
    let lines = [line(-8, "看一下港口。"), line(-5, "嗯。"), line(-3, "有风吗？"),
                 line(1, "嗯。"), line(4, "风停了。")]
    let talk = Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true)
    XCTAssertEqual(talk.transcriptParagraphs.map { $0.lines.map(\.id) },
                   [[lines[0].id, lines[2].id], [lines[3].id, lines[4].id]])
    XCTAssertEqual(talk.transcript.map(\.id), lines.map(\.id))
    XCTAssertEqual(talk.continuousPlaybackIDs, lines.map(\.id))
  }

  func testLocatingPlaybackAlwaysChoosesARowThatExistsInTheRequestedView() throws {
    let start = Date().day.addingTimeInterval(3600)
    let lines = ["靠岸后等一下。", "嗯。", "记下浮标的位置。", ""].enumerated().map { index, text in
      SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(index * 5)), duration: 3,
                 cluster: "pier", me: true, originalText: text)
    }
    let talk = Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true)
    let turns = talk.transcriptParagraphs
    let turn = try XCTUnwrap(turns.first)
    XCTAssertEqual(turn.lines.map(\.id), [lines[0].id, lines[2].id])
    func locate(_ index: Int, originals: Bool = false, expanded: Set<UUID> = []) -> TranscriptPlaybackLocation {
      TranscriptPlaybackLocation(lines[index], admitted: talk.admitted, paragraphs: turns,
                                 originals: originals, expanded: expanded)
    }
    XCTAssertEqual(locate(0), .reading(turn.id))
    XCTAssertEqual(locate(0, expanded: [turn.id]), .first)
    XCTAssertEqual(locate(0, originals: true, expanded: [turn.id]), .original)
    XCTAssertEqual(locate(2), .reading(turn.id))
    XCTAssertEqual(locate(2, expanded: [turn.id]), .reading(lines[2].id))
    XCTAssertEqual(locate(2, originals: true), .original)
    XCTAssertEqual(locate(1), .original)
    XCTAssertNil(TranscriptReadingRow.anchor(for: lines[1].id, in: turns, expanded: [turn.id]))
    XCTAssertEqual(locate(1, originals: true), .original)
    XCTAssertEqual(locate(3, originals: true), .audio)
    XCTAssertEqual(locate(3), .audio)
    XCTAssertEqual(TranscriptPlaybackLocation(lines[1], admitted: false, paragraphs: [],
                                              originals: true, expanded: []), .audio)
  }

  func testFarAwayPlaybackRemainsADirectRowWhenOnlySomeTurnsAreExpanded() throws {
    let start = Date().day.addingTimeInterval(3600)
    let lines = (0..<192).map { index in
      SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(index * 7)), duration: 3,
                 cluster: "pier", me: true, originalText: "记录第 \(index + 1) 号浮标的位置。")
    }
    let turns = Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true).transcriptParagraphs
    let first = try XCTUnwrap(turns.first)
    let last = try XCTUnwrap(turns.last)
    XCTAssertGreaterThan(turns.count, 5)
    let expanded: Set<UUID> = [first.id, last.id]
    let rows = TranscriptReadingRow.rows(turns, expanded: expanded).map(\.id)
    XCTAssertEqual(Array(rows.prefix(first.lines.count)), first.lines.map(\.id))
    XCTAssertEqual(Array(rows.suffix(last.lines.count)), last.lines.map(\.id))
    XCTAssertEqual(Set(rows).count, rows.count)
    for turn in turns {
      for line in turn.lines {
        let location = TranscriptPlaybackLocation(line, admitted: true, paragraphs: turns,
                                                  originals: false, expanded: expanded)
        let target = expanded.contains(turn.id) ? line.id : turn.id
        XCTAssertEqual(TranscriptReadingRow.anchor(for: line.id, in: turns, expanded: expanded), target)
        XCTAssertTrue(rows.contains(target))
        XCTAssertEqual(location, expanded.contains(line.id) ? .first : .reading(target))
      }
    }
    XCTAssertEqual(TranscriptReadingRow.rows(turns, expanded: []).map(\.id), turns.map(\.id))
  }

  func testOvernightRangeKeepsBothDatesAndEqualClockMinutes() throws {
    let start = try XCTUnwrap(Calendar.current.date(bySettingHour: 12, minute: 6, second: 0, of: .now))
    let tomorrow = try XCTUnwrap(Calendar.current.date(byAdding: .day, value: 1, to: start))
    let label = start.calendarLabel(month: .abbreviated, through: tomorrow)
    XCTAssertNotEqual(label, start.calendarLabel(month: .abbreviated))
    XCTAssertNotEqual(label, tomorrow.calendarLabel(month: .abbreviated))
    XCTAssertEqual(tomorrow.endClock(from: start, datesShown: true), tomorrow.clock)
    XCTAssertEqual(tomorrow.endClock(from: start, datesShown: false),
                   tomorrow.calendarLabel(month: .abbreviated) + " " + tomorrow.clock)
    XCTAssertNil(start.addingTimeInterval(9).endClock(from: start, datesShown: true))
    XCTAssertNil(start.endClock(from: tomorrow, datesShown: false))
    XCTAssertEqual(start.calendarLabel(month: .wide, through: start.addingTimeInterval(60)), start.calendarLabel)
  }

  func testMonthGridCoversShortWeeksYearRolloverAndDaylightSaving() throws {
    var cal = calendar
    cal.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    func day(_ year: Int, _ month: Int, _ date: Int) throws -> Date {
      try XCTUnwrap(cal.date(from: DateComponents(year: year, month: month, day: date)))
    }
    let today = try day(2026, 1, 2)
    cal.firstWeekday = 1
    let march = TimelineMonth(containing: try day(2025, 3, 9), through: today, calendar: cal)
    XCTAssertEqual(march.dates.count, 42)
    XCTAssertEqual(march.dates.compactMap { $0 }, try (1...31).map { try day(2025, 3, $0) })
    XCTAssertEqual(march.dates[6], try day(2025, 3, 1))
    XCTAssertEqual(march.next, try day(2025, 4, 1))
    cal.firstWeekday = 2
    let february = TimelineMonth(containing: try day(2021, 2, 2), through: today, calendar: cal)
    XCTAssertEqual(february.dates.count, 28)
    XCTAssertEqual(february.weekdays.first, try day(2021, 2, 1))
    let january = TimelineMonth(containing: today, through: today, calendar: cal)
    XCTAssertEqual(january.previous, try day(2025, 12, 1))
    XCTAssertNil(january.next)
  }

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

  func testDayMergesSourcesByVisibleClockWithoutFoldingAcrossARecording() throws {
    let id = UUID()
    let talk = Conversation(id: id, session: UUID(),
                            lines: [SpokenLine(id: UUID(), start: date("10:32"), duration: 3, cluster: "s")])
    func message(_ id: UUID) -> WeChatEntry {
      WeChatEntry(id: id, wireID: "row", start: date("10:38"), sourceRef: "group", chat: "写生小组",
                  sender: "蓝", fromMe: false, group: true, body: "湖边见。", redactions: 0)
    }
    func group(_ time: String) throws -> ComputerReadingGroup {
      let item = try shared(["id": time, "t_start": iso(time), "quiet": true])
      let entry = ComputerEntry(canonicalDate: "2026-12-13", segment: item, draft: false)
      return ComputerReadingGroup(members: [entry], latest: entry, lastActivity: date(time), lastPresence: date(time))
    }
    let first = message(id), second = message(UUID())
    let rows = try TimelineEntry.ordered(talks: [talk], messages: [first, second],
                                         groups: [group("10:12"), group("10:36"), group("10:35")])
    XCTAssertEqual(rows.map(\.time), ["10:38", "10:38", "10:36", "10:32", "10:12"].map(date))
    XCTAssertEqual(Array(rows.map(\.id).prefix(2)), [.message(first.id), .message(second.id)])
    XCTAssertEqual(Set(rows.map(\.id)).count, rows.count)
    guard case .shared(let quiet) = rows[2] else { return XCTFail("Expected two consecutive minor items") }
    XCTAssertTrue(quiet.folded)
  }

  func testRecordingGapsIncludeBothDaysWithoutMarkingAMidnightRestart() throws {
    let day = date("00:00")
    let following = day.addingTimeInterval(86_400)
    let last = following.addingTimeInterval(86_400)
    var gap = CaptureGap(id: UUID(), start: date("23:59"), reason: .interrupted)
    XCTAssertTrue(gap.covers(day, now: following, calendar: calendar))
    XCTAssertTrue(gap.covers(following, now: following, calendar: calendar))
    XCTAssertFalse(gap.covers(last, now: following, calendar: calendar))
    gap.end = following
    XCTAssertTrue(gap.covers(day, now: last, calendar: calendar))
    XCTAssertFalse(gap.covers(following, now: last, calendar: calendar))
    XCTAssertEqual(gap.lastDay(now: last, calendar: calendar), day)
    gap.end = following.addingTimeInterval(0.25)
    XCTAssertTrue(gap.covers(following, now: last, calendar: calendar))
    XCTAssertEqual(gap.lastDay(now: last, calendar: calendar), following)
    XCTAssertFalse(gap.covers(last, now: last, calendar: calendar))
  }

  func testRulerExcludesAdjacentDaysAndKeepsMidnightReachable() throws {
    let day = calendar.startOfDay(for: date("08:00"))
    let next = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: day))
    let rows = [next, next.addingTimeInterval(-1), day, day.addingTimeInterval(-1)].map { time in
      let line = SpokenLine(id: UUID(), start: time, duration: 1, cluster: "dock")
      return TimelineEntry.recording(Conversation(id: UUID(), session: UUID(), lines: [line]))
    }
    let scale = try XCTUnwrap(TimelineScale(date: day, intervals: [], entries: rows, calendar: calendar))
    XCTAssertEqual(scale.points.map(\.id), [rows[1].id, rows[2].id])
    XCTAssertEqual(scale.nearest(to: 0)?.id, rows[2].id)
    XCTAssertEqual(scale.adjusted(from: rows[2].id, later: true)?.id, rows[1].id)
    XCTAssertNil(scale.adjusted(from: rows[1].id, later: true))
    XCTAssertNil(TimelineScale(date: next, intervals: [], entries: rows, calendar: calendar))
  }

  func testTimelineScaleLandsOnVisibleItemsAndKeepsEverySameMinuteMessageReachable() throws {
    let start = date("08:00")
    struct Fixture: Decodable {
      struct Hit: Decodable { let fraction: Double; let row: Int }
      let offsets: [TimeInterval]
      struct PinSample: Decodable { let width: CGFloat; let locations: [CGFloat] }
      let majorOffsets: [TimeInterval]
      let pinCases: [PinSample]
      let hits: [Hit]
    }
    let path = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "mobile-ruler", withExtension: "json"))
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: path))
    let rows = fixture.offsets.map { offset -> TimelineEntry in
      let line = SpokenLine(id: UUID(), start: start.addingTimeInterval(offset), duration: 5, cluster: "sample")
      return .recording(Conversation(id: UUID(), session: UUID(), lines: [line]))
    }
    let scale = try XCTUnwrap(TimelineScale(date: start, intervals: [], entries: rows, calendar: calendar))
    XCTAssertEqual(scale.points.map(\.id), rows.map(\.id))
    for sample in fixture.pinCases {
      var pins: [CGFloat] = []
      scale.forEachPin(width: sample.width) { pins.append($0) }
      XCTAssertEqual(pins, sample.locations)
    }
    for hit in fixture.hits {
      XCTAssertEqual(scale.nearest(to: hit.fraction)?.id, rows[hit.row].id)
    }
    for fraction in stride(from: -0.1, through: 1.1, by: 0.001) {
      let time = start.addingTimeInterval(fraction * 36_000)
      let expected = rows.min { abs($0.time.timeIntervalSince(time)) < abs($1.time.timeIntervalSince(time)) }
      XCTAssertEqual(scale.nearest(to: fraction)?.id, expected?.id)
    }
    let ticks = scale.ticks(width: 320, calendar: calendar)
    XCTAssertFalse(ticks.isEmpty)
    XCTAssertTrue(ticks.allSatisfy { $0.date > scale.start && $0.date < scale.end })
    XCTAssertTrue(ticks.allSatisfy { calendar.component(.minute, from: $0.date).isMultiple(of: 10) })
    XCTAssertEqual(ticks.filter { $0.major }.map { $0.date.timeIntervalSince(start) }, fixture.majorOffsets)
    XCTAssertTrue(scale.ticks(width: 0).isEmpty)
    XCTAssertEqual(scale.adjusted(from: nil, later: true)?.id, rows.last?.id)
    XCTAssertEqual(scale.adjusted(from: rows[2].id, later: true)?.id, rows[1].id)
    XCTAssertEqual(scale.adjusted(from: rows[1].id, later: false)?.id, rows[2].id)
    XCTAssertNil(scale.adjusted(from: rows[0].id, later: true))
    XCTAssertNil(TimelineScale(date: start, intervals: [], entries: Array(rows[1...2]), calendar: calendar))
    for point in scale.points {
      let expected = scale.points.first { $0.time == point.time }
      XCTAssertEqual(scale.nearest(to: scale.position(point.time))?.id, expected?.id)
    }
  }

  func testBriefRecordingGapsStayDistinctWithinOneMinute() {
    let start = date("09:07")
    let brief = CaptureGap(id: UUID(), start: start, end: start.addingTimeInterval(0.3), reason: .route)
    XCTAssertTrue(brief.displayTime.contains(start.sentenceClock))
    XCTAssertFalse(brief.displayTime.contains(" – "))
    let stop = start.addingTimeInterval(12)
    let longer = CaptureGap(id: UUID(), start: start, end: stop, reason: .lost)
    XCTAssertTrue(longer.displayTime.contains(start.sentenceClock))
    XCTAssertTrue(longer.displayTime.contains(stop.sentenceClock))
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
