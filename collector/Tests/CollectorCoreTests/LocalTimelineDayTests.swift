import Foundation
import Testing
@testable import CollectorCore

@Test func localDayUsesRealDSTBoundariesAndKeepsCanonicalIdentity() throws {
  var localCalendar = Calendar(identifier: .gregorian)
  localCalendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
  let reference = try #require(ViewerTime.parse("2026-03-08T09:00:00-07:00"))
  let local = LocalTimelineDay(reference, calendar: localCalendar)
  #expect(local.interval.duration == 23 * 3600)
  let saved = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-03-08","day_start":"2026-03-08T00:00:00-08:00","day_end":"2026-03-09T00:00:00-07:00",
     "detail":{"summary":"Preserved DST overview","items":[{
       "id":"s","title":"Morning check","description":"Logged wind readings.",
       "t_start":"2026-03-08T01:50:00-08:00","t_end":"2026-03-08T03:10:00-07:00","active_seconds":1200,
       "sources":["manual.note"],"record_ids":["sample"],"evidence":[]
     }]}}
    """.utf8))
  let projected = try #require(local.project([saved], now: reference))
  #expect(projected.summary == "Preserved DST overview")
  let item = try #require(projected.detail?.items?.first)
  #expect(item.canonicalDate == "2026-03-08")
  #expect(item.end?.timeIntervalSince(try #require(item.start)) == 1200)
  #expect(projected.detail?.timeline?.first?.start == "01:50")
  #expect(projected.detail?.timeline?.first?.end == "03:10")
  #expect(projected.detail?.timeline?.first?.startInstant == item.start)
  #expect(LocalTimelineDay(local.interval.end, calendar: localCalendar).project([saved], now: reference)?.summary == nil)

  let legacy = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-03-08","detail":{"summary":"Legacy DST overview","items":[{
      "id":"s","title":"Morning check","description":"Logged wind readings.",
      "t_start":"2026-03-08T01:50:00-08:00","t_end":"2026-03-08T03:10:00-07:00","active_seconds":1200,
      "sources":["manual.note"],"record_ids":["sample"],"evidence":[]
    }]}}
    """.utf8))
  #expect(LocalTimelineDay.canonicalBounds(of: legacy) == local.interval)
  #expect(local.project([legacy], now: reference)?.summary == "Legacy DST overview")

  let fall = try #require(ViewerTime.parse("2026-11-01T01:15:00-07:00"))
  let fallDay = LocalTimelineDay(fall, calendar: localCalendar)
  #expect(fallDay.interval.duration == 25 * 3600)
  let afterClockChange = try #require(ViewerTime.parse("2026-11-01T01:15:00-08:00"))
  #expect(LocalTimelineDay(afterClockChange, calendar: localCalendar).interval == fallDay.interval)
}

@Test func localDayFindsCanonicalDatesAtEitherEndOfTheDateLine() throws {
  let now = try #require(ViewerTime.parse("2026-12-03T10:30:00Z"))
  var east = Calendar(identifier: .gregorian)
  east.timeZone = try #require(TimeZone(secondsFromGMT: 14 * 3600))
  let eastDay = LocalTimelineDay(now, calendar: east)
  #expect(eastDay.key == "2026-12-04")
  #expect(eastDay.candidateKeys == ["2026-12-02", "2026-12-03", "2026-12-04"])

  var west = Calendar(identifier: .gregorian)
  west.timeZone = try #require(TimeZone(secondsFromGMT: -12 * 3600))
  let westDay = LocalTimelineDay(now, calendar: west)
  #expect(westDay.key == "2026-12-02")
  #expect(westDay.candidateKeys == ["2026-12-02", "2026-12-03", "2026-12-04"])

  let legacy = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-12-02","detail":{"summary":"Cannot infer an old overview's offset"}}
    """.utf8))
  #expect(westDay.project([legacy], now: now)?.summary == "Cannot infer an old overview's offset")
  #expect(eastDay.project([legacy], now: now) == nil)
}

@Test func localDayOverviewUsesOnlyDistinctPolishedSentencesInStartOrder() throws {
  var tokyo = Calendar(identifier: .gregorian)
  tokyo.timeZone = try #require(TimeZone(identifier: "Asia/Tokyo"))
  let now = try #require(ViewerTime.parse("2026-12-04T14:00:00+09:00"))
  let rows = [
    ("6", "06:00", "Skipped after four"),
    ("4", "04:00", "Checked the tide. Leave the second sentence out."),
    ("1", "00:00", "Loaded the gear."),
    ("3", "02:00", ""),
    ("5", "05:00", "Packed the v2.1 meter."),
    ("2", "01:00", "Loaded the gear"),
  ].map { id, time, description in
    """
    {"id":"\(id)","title":"Fallback title","description":"\(description)",
     "t_start":"2026-12-04T\(time):00+09:00","t_end":"2026-12-04T\(time):00+09:00",
     "active_seconds":0,"sources":["manual.note"],"record_ids":["\(id)"],"evidence":[]}
    """
  }.joined(separator: ",")
  let cached = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-12-04","day_start":"2026-12-04T00:00:00+08:00","day_end":"2026-12-05T00:00:00+08:00",
     "detail":{"summary":"Do not use the Hub overview","items":[\(rows)]}}
    """.utf8))
  let local = LocalTimelineDay(now, calendar: tokyo)
  #expect(local.project([cached], now: now)?.summary == "Loaded the gear. Fallback title Checked the tide. Packed the v2.1 meter.")
  #expect(LocalTimelineDay(local.interval.start.addingTimeInterval(-1), calendar: tokyo)
    .project([cached], now: now)?.detail?.items?.isEmpty ?? true)
}
