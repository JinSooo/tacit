import AppKit
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

@Suite struct LocalDayTests {
  @MainActor @Test func endOfDayClockLeavesRoomForAMAndPMInAnInspector() {
    for (width, hours) in [(388.0, 10.0), (280, 24), (510, 25), (824, 8), (310, 0.5)] {
      let span = hours * 3600
      let ticks = DayStrata.ticks(span: span, width: width, lang: .en)
      #expect(width * ticks.major / span - 32 >= 70)
      if let minor = ticks.minor { #expect(ticks.major.truncatingRemainder(dividingBy: minor) == 0) }
    }
  }

  let calendar: Calendar
  let start: Date
  let end: Date

  init() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try #require(TimeZone(identifier: "America/Santiago"))
    self.calendar = calendar
    // Midnight is skipped at the start of September 6. The next date starts at 00:00.
    start = try #require(ViewerTime.parse("2026-09-06T01:00:00-03:00"))
    end = try #require(ViewerTime.parse("2026-09-07T00:00:00-03:00"))
  }

  @Test func timelineEndsAtLocalMidnightAfterASkippedHour() {
    let query = ViewerTime.dayQuery(start, calendar: calendar)
    #expect(query.to == "2026-09-06T23:59:59.999-03:00")
    #expect(ReviewTime.clock(end, on: start, calendar: calendar, lang: .zh) == "24:00")
    #expect(ReviewTime.clock(end, on: end, calendar: calendar, lang: .zh) == "00:00")
    let englishMidnight = ViewerFormat.clock(end, calendar: calendar, lang: .en)
    #expect(ReviewTime.clock(end, on: start, calendar: calendar, lang: .en) == englishMidnight)
  }

  @Test func timelineRowsShowWhenASegmentStartedAndEnded() throws {
    struct Example: Decodable {
      struct Case: Decodable { let name, start, end: String; let activeSeconds: Int; let expected: [String]; let recent: String? }
      let zone, day: String
      let cases: [Case]
    }
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/segment-times.json").standardizedFileURL
    let example = try HubJSON.decoder().decode(Example.self, from: Data(contentsOf: file))
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try #require(TimeZone(identifier: example.zone))
    let day = try #require(TimelineDay.date(example.day, calendar: calendar))
    for sample in example.cases {
      let item = try HubJSON.decoder().decode(DayDiary.Item.self, from: JSONSerialization.data(withJSONObject: [
        "id": "segment", "title": "Repair the lighthouse lamp", "description": "", "t_start": sample.start, "t_end": sample.end,
        "active_seconds": sample.activeSeconds, "sources": ["mac.audio"], "evidence": [Any](),
      ]))
      if let recent = sample.recent, let last = item.lastActivity {
        #expect(ReviewTime.recent(last, on: day, calendar: calendar, lang: .zh) == ReviewTime.Times(start: recent))
      }
      let times = ReviewTime.times(item, on: day, calendar: calendar, lang: .zh)
      #expect([times.start] + (times.end.map { [$0] } ?? []) == sample.expected, "\(sample.name)")
    }
  }

  @MainActor @Test func dateArrowsCanReturnToTodayAfterASkippedMidnight() throws {
    let september5 = try #require(ViewerTime.parse("2026-09-05T00:00:00-04:00"))
    var selectedDay = end
    let selection = Binding(get: { selectedDay }, set: { selectedDay = $0 })
    func step(_ days: Int) -> Date {
      selection.shiftDay(by: days, through: end, calendar: calendar)
      return selectedDay
    }

    #expect(step(-1) == start)
    #expect(step(-1) == september5)
    #expect(step(1) == start)
    #expect(step(1) == end)
    #expect(step(1) == end)
  }

  @MainActor @Test func detailedChaptersFollowTheLocalClock() throws {
    let diary = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
      {"date":"2026-09-06","detail":{"timeline":[
        {"start":"09:00","end":"09:10","text":"Inspect the seed ledger"},
        {"start":"23:50","end":"24:00","text":"Close the library"}
      ]}}
      """.utf8))
    let chapters = DayStrata.chapters(from: diary, on: start, calendar: calendar)
    let morning = try #require(ViewerTime.parse("2026-09-06T09:00:00-03:00"))
    #expect(chapters.map(\.start) == [morning, end.addingTimeInterval(-600)])
    #expect(chapters.map(\.end) == [morning.addingTimeInterval(600), end])

    var selection: ClosedRange<Date>?
    let chart = DayStrata(records: [], chapters: chapters, day: start, selected: nil,
                          brush: Binding(get: { selection }, set: { selection = $0 }),
                          lane: .constant(nil), isScrolling: .constant(false), onSelect: { _ in })
    // One point per elapsed minute. 09:05 is 485 minutes after the first valid time (01:00).
    let plot = CGRect(x: 0, y: 0, width: 23 * 60, height: 80)
    chart.click(CGPoint(x: 485, y: chart.chapterTop + 1), plot: plot, domain: start...end)
    #expect(selection == morning...morning.addingTimeInterval(600))
  }

  @MainActor @Test(arguments: [false, true]) func pauseSurvivesReplacementAndHonorsSourceChoiceAtExpiry(enabled: Bool) throws {
    let suite = "test.tacit.pause.\(UUID().uuidString)"
    let settings = try #require(UserDefaults(suiteName: suite))
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { settings.removePersistentDomain(forName: suite); try? FileManager.default.removeItem(at: root) }
    var now = start
    let config = Config(dataDir: root, bun: "")
    var active: [Bool] = []
    func open() -> AppDelegate {
      let owner = AppDelegate(config: config, settings: UserDefaults(suiteName: suite)!, pauseClock: { now }, pauseCalendar: calendar)
      owner.sources.register(BlockSource("audio") { source in source.onApply = { active.append($0) } })
      owner.sources.launch(paused: owner.paused)
      return owner
    }
    let original = open()
    original.pause(until: end)
    let replacement = open()
    #expect(replacement.pausedUntil == end)
    #expect(active == [true, false, false])
    replacement.resume()
    #expect(!open().paused)
    replacement.pause(until: end)
    replacement.setSource("audio", enabled)
    now = end
    let expired = open()
    #expect(!expired.paused)
    #expect(active.last == enabled)
    #expect(expired.enabled("audio") == enabled)
    #expect(settings.object(forKey: "capture.pausedUntil") == nil)
  }

  @MainActor @Test func pauseUntilTomorrowResumesAtTheFirstInstantOfTheNextDate() {
    var now = start.addingTimeInterval(-1)
    let config = Config(dataDir: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString), bun: "")
    let delegate = AppDelegate(config: config, settings: MemorySettings(), pauseClock: { now }, pauseCalendar: calendar)
    var active: [Bool] = []
    delegate.sources = DataSourceRegistry(toggles: SourceToggles(store: MemorySettings()))
    delegate.sources.register(BlockSource("screen") { source in source.onApply = { active.append($0) } })

    delegate.perform(.pauseTomorrow)
    #expect(delegate.pausedUntil == start)
    now = start
    #expect(!delegate.paused)
    #expect(active == [false, true])

    let sent = NSApplication.shared.sendAction(#selector(AppDelegate.pauseTomorrow), to: delegate, from: nil)
    #expect(sent)
    #expect(delegate.pausedUntil == end)
    now = end.addingTimeInterval(-0.001)
    #expect(delegate.paused)
    #expect(active == [false, true, false])
    now = end
    #expect(!delegate.paused)
    #expect(delegate.pausedUntil == nil)
    #expect(active == [false, true, false, true])
  }
}
