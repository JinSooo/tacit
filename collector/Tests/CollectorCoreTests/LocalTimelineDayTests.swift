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
  #expect(projected.summary == nil)
  #expect(local.project([saved], now: local.interval.end)?.summary == "Preserved DST overview")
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
  #expect(local.project([legacy], now: reference)?.summary == nil)
  #expect(local.project([legacy], now: local.interval.end)?.summary == "Legacy DST overview")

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
  #expect(westDay.project([legacy], now: now)?.summary == nil)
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
  #expect(local.project([cached], now: now)?.summary == nil)
  #expect(local.project([cached], now: local.interval.end)?.summary == "Loaded the gear. Fallback title Checked the tide. Packed the v2.1 meter.")
  let longRows = rows.replacingOccurrences(of: "Loaded the gear.", with: String(repeating: "survey ", count: 76) + "completed. 次句不计入概述。")
  let longDiary = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-12-04","day_start":"2026-12-04T00:00:00+08:00","day_end":"2026-12-05T00:00:00+08:00",
     "detail":{"items":[\(longRows)]}}
    """.utf8))
  let shortened = try #require(local.project([longDiary], now: local.interval.end)?.summary)
  #expect(shortened.contains("survey") && shortened.split(separator: " ").count <= 70)
  let titles = ["甲", "乙", "丙"].map { $0 + String(repeating: "育苗标签", count: 13) + "。" } + ["最后完成。"]
  let titledRows = titles.enumerated().map { i, title in
    """
    {"id":"bed-\(i)","title":"\(title)","description":"  ","t_start":"2026-12-04T0\(i):30:00+09:00",
     "t_end":"2026-12-04T0\(i):30:00+09:00","active_seconds":0,"sources":["manual.note"],"record_ids":["bed-\(i)"],"evidence":[]}
    """
  }.joined(separator: ",")
  let titled = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-12-04","day_start":"2026-12-04T00:00:00+08:00","day_end":"2026-12-05T00:00:00+08:00",
     "detail":{"items":[\(titledRows)]}}
    """.utf8))
  #expect(local.project([titled], now: local.interval.end)?.summary == titles.prefix(2).joined(separator: " "))
  #expect(LocalTimelineDay(local.interval.start.addingTimeInterval(-1), calendar: tokyo)
    .project([cached], now: now)?.detail?.items?.isEmpty ?? true)
}

@Test func draftsFollowTheSharedExamples() throws {
  struct Example: Decodable {
    struct Case: Decodable { let name: String; let now: String; let expected: [String] }
    struct Listed: Decodable {
      struct Text: Decodable, Equatable { let title: String; let description: String }
      let name: String; let title: String; let excerpt: String; let expected: Text
    }
    let zone: String
    let day: DayDiary
    let cases: [Case]
    let listed: [Listed]
  }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/day-drafts.json").standardizedFileURL
  let example = try HubJSON.decoder().decode(Example.self, from: Data(contentsOf: file))
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = try #require(TimeZone(identifier: example.zone))
  let day = LocalTimelineDay(try #require(TimelineDay.date(example.day.date, calendar: calendar)), calendar: calendar)
  for sample in example.cases {
    let shown = day.project([example.day], now: try #require(ViewerTime.parse(sample.now)))
    #expect(shown?.drafts?.map(\.id) == sample.expected, "\(sample.name)")
  }
  // 用户报告：一天里排着好几行“一场对话”，看不出哪段是什么。
  for sample in example.listed {
    let item = DayDiary.Item(id: "draft", title: sample.title, description: sample.excerpt,
                             tStart: "2026-12-03T19:10:00+08:00", tEnd: "2026-12-03T19:14:00+08:00",
                             activeSeconds: 240, activeIntervals: nil, sources: ["mac.audio"], evidence: [], apps: nil,
                             recordIds: nil, devices: nil, projectId: nil, threadId: nil, quiet: nil, kind: nil, canonicalDate: nil)
    let draft = item.listed(isDraft: true, lang: .zh)
    #expect(Example.Listed.Text(title: draft.title, description: draft.description) == sample.expected, "\(sample.name)")
    // 整理好的段照它自己的标题和描述写。
    let polished = item.listed(isDraft: false, lang: .zh)
    #expect(polished.title == sample.title && polished.description == sample.excerpt, "\(sample.name)")
  }
}

@Test func localDayPrefersPolishedOccurrencesAcrossCanonicalDates() throws {
  var tokyo = Calendar(identifier: .gregorian)
  tokyo.timeZone = try #require(TimeZone(identifier: "Asia/Tokyo"))
  let now = try #require(ViewerTime.parse("2026-12-04T00:50:00+09:00"))
  func item(_ id: String, _ start: String, _ title: String) -> String {
    """
    {"id":"\(id)","title":"\(title)","description":"\(title)",
     "t_start":"\(start)","t_end":"\(start)","active_seconds":0,"sources":["manual.note"],
     "record_ids":["\(id)"],"evidence":[]}
    """
  }
  let old = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-12-03","day_start":"2026-12-03T00:00:00+08:00","day_end":"2026-12-04T00:00:00+08:00",
     "detail":{"summary":"Overview from Taipei","items":[
       \(item("shared","2026-12-03T23:30:00+08:00","Completed the harbor check.")),
       \(item("mirror","2026-12-03T23:35:00+08:00","Sent the report."))]}}
    """.utf8))
  let current = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-12-04","day_start":"2026-12-04T00:00:00+09:00","day_end":"2026-12-05T00:00:00+09:00",
     "detail":{"summary":"Overview from Tokyo","items":[
       \(item("mirror","2026-12-04T00:35:00+09:00","Uncorrected duplicate.")),
       \(item("shared","2026-12-04T00:45:00+09:00","Checked another dock."))]},
     "drafts":[{"id":"shared","title":"Harbor check draft","excerpt":"Draft copy of a polished entry",
       "t_start":"2026-12-04T00:30:00+09:00","t_end":"2026-12-04T00:32:00+09:00",
       "active_seconds":120,"sources":["manual.note"],"apps":[],"record_ids":["shared"]}]}
    """.utf8))
  let diary = try #require(LocalTimelineDay(now, calendar: tokyo).project([old, current], now: now))
  #expect(diary.drafts == nil)
  let rows = try #require(diary.detail?.items)
  #expect(rows.map(\.id) == ["shared", "mirror", "shared"])
  #expect(rows.map(\.canonicalDate) == ["2026-12-03", "2026-12-03", "2026-12-04"])
  #expect(diary.summary == nil)
  let local = LocalTimelineDay(now, calendar: tokyo)
  #expect(local.project([old, current], now: local.interval.end)?.summary
          == "Completed the harbor check. Sent the report. Checked another dock.")
}

@Test func localDayUsesRealActivityWithoutAnInferableLegacyDayAndExpiresLegacyDraftsConservatively() throws {
  var tokyo = Calendar(identifier: .gregorian)
  tokyo.timeZone = try #require(TimeZone(identifier: "Asia/Tokyo"))
  let now = try #require(ViewerTime.parse("2026-12-04T00:50:00+09:00"))
  let unknown = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-12-04","detail":{"summary":"Unplaced overview","items":[{
      "id":"reviewed","title":"Harbor report","description":"Filed the report.",
      "t_start":"2026-12-03T15:25:00Z","t_end":"2026-12-03T15:35:00Z",
      "active_seconds":600,"sources":["manual.note"],"record_ids":["log"],"evidence":[]}]},
     "drafts":[{"id":"stale","title":"Older draft","excerpt":"Current label cannot prove freshness.",
      "t_start":"2026-12-03T15:45:00Z","t_end":"2026-12-03T15:47:00Z",
      "active_seconds":120,"sources":["manual.note"],"apps":[],"record_ids":["draft"]}]}
    """.utf8))
  let diary = try #require(LocalTimelineDay(now, calendar: tokyo).project([unknown], now: now))
  #expect(LocalTimelineDay.canonicalBounds(of: unknown) == nil)
  #expect(diary.detail?.items?.map(\.id) == ["reviewed"])
  #expect(diary.summary == nil)
  let local = LocalTimelineDay(now, calendar: tokyo)
  #expect(local.project([unknown], now: local.interval.end)?.summary == "Filed the report.")
  #expect(diary.drafts == nil)

  let spring = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-03-08","drafts":[{"id":"spring","title":"Night log","excerpt":"Before the clocks changed.",
      "t_start":"2026-03-08T01:20:00.900-08:00","t_end":"2026-03-08T01:25:00-08:00",
      "active_seconds":300,"sources":["manual.note"],"apps":[],"record_ids":["spring-log"]}]}
    """.utf8))
  let beforeChange = try #require(ViewerTime.parse("2026-03-08T01:30:00-08:00"))
  let nextMidnight = try #require(ViewerTime.parse("2026-03-09T00:00:00-07:00"))
  #expect(LocalTimelineDay.canonicalBounds(of: spring) == nil)
  #expect(LocalTimelineDay.liveDraftExpiry(in: spring, at: beforeChange) == nextMidnight)
  #expect(LocalTimelineDay.liveDraftExpiry(in: spring, at: nextMidnight) == nil)
}
