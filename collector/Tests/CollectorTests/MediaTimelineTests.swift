@testable import CollectorCore
import Foundation
import Testing
@testable import Collector

struct MediaTimelineTests {
  @Test func importsSurviveMidnightAndUseTheViewingTimeZoneWithoutRequestingOrganization() throws {
    let diary = try HubAPI.decodeDiary(Data(#"""
      {"date":"2026-04-08","day_start":"2026-04-08T00:00:00Z","day_end":"2026-04-09T00:00:00Z",
       "drafts":[{"id":"a","title":"展厅照片","excerpt":"入口","t_start":"2026-04-08T20:30:00Z","t_end":"2026-04-08T20:30:00Z",
         "active_seconds":0,"sources":["manual.media"],"apps":[],"record_ids":["a","b"],"devices":["fixture"]},
        {"id":"c","title":"普通草稿","excerpt":"","t_start":"2026-04-08T20:31:00Z","t_end":"2026-04-08T20:31:00Z",
         "active_seconds":0,"sources":["manual.note"],"apps":[],"record_ids":["c"]}]}
      """#.utf8))
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try #require(TimeZone(secondsFromGMT: 8 * 3600))
    let target = try #require(ViewerTime.parse("2026-04-09T05:00:00+08:00"))
    let later = target.addingTimeInterval(3 * 86_400)
    let day = LocalTimelineDay(target, calendar: calendar)
    let inProgress = try #require(day.project([diary], now: target))
    let fresh = TimelineDaySelection(diary: inProgress, isToday: true, now: target)
    #expect(fresh.drafts.map(\.id) == ["c"])
    #expect(fresh.imports.first?.recordIds == ["a", "b"])
    let snapshot = WidgetSnapshot(diary: inProgress, now: target, calendar: calendar)
    #expect(snapshot.segments.map(\.title) == ["普通草稿"])
    let historical = try #require(day.project([diary], now: later))
    let visible = TimelineDaySelection(diary: historical, isToday: false, now: later)
    #expect(visible.hasActivity && visible.drafts.isEmpty)
    #expect(visible.imports.count == 1)
    let imported = try #require(visible.imports.first)
    #expect(imported.canonicalDate == "2026-04-08")
    #expect(historical.date == "2026-04-09" && historical.catchUpDate == nil)
    #expect(!TimelineCatchUp.shouldRequest(selection: visible, cutoff: nil, lastRequest: nil, now: later))
    #expect(SegmentActionTarget(imported, on: historical.date, binding: .local) == nil)
    let yesterday = LocalTimelineDay(target.addingTimeInterval(-86_400), calendar: calendar)
    #expect(yesterday.project([diary], now: later)?.drafts?.isEmpty != false)
  }

  @Test @MainActor func detailedTimelineGroupsOnlyMatchingVisibleImportsAndPreservesOrdinarySegments() throws {
    let a = try row("a"), b = try row("b"), c = try row("c", group: "another")
    let otherDevice = try row("d", device: "second"), privateCopy = try row("p", hidden: true)
    let otherProject = try row("e", project: "second")
    let note = try row("n", source: "manual.note")
    let mixed = HistorySegment(id: "segment", kind: "app", startMs: 0, endMs: 1000, thread: nil, apps: [],
                               activeSeconds: 1, recordIds: [a.id, note.id], privateCount: 0)
    let rows = [note, a, b, c, otherDevice, privateCopy, otherProject]
    let blocks = SegmentBlocks.join([mixed], records: rows)
    #expect(blocks.count == 6)
    #expect(blocks.first { $0.id == "segment" }?.segment.recordIds == [note.id])
    let media = try #require(blocks.first(where: { $0.records.count == 2 }))
    #expect(media.records.map(\.id) == [b.id, a.id])
    #expect(media.segment.start == media.segment.end && media.segment.activeSeconds == 0)
    #expect(!SegmentFold.isMinor(media))
    #expect(SegmentText.title(media).contains(MediaWords.count(2)))
    #expect(blocks.first { $0.records.first == privateCopy }?.segment.privateCount == 1)
    #expect(RecordRuns.collapse([b, a, c]).count == 3)
    let partial = SegmentBlocks.join([mixed], records: rows, visible: [a.id])
    #expect(partial.count == 1 && partial[0].records == [a])
    #expect(a.mediaKind == .image && a.mediaState == .ready && a.mediaAttachment == "z")
    #expect(note.mediaGroup == nil)
    #expect(!TimelineDistillStatus.hasSourceMaterial([a, b]))
    #expect(TimelineDistillStatus.hasSourceMaterial([a, note]))
  }

  @Test func freshLinksSupersedeTheEventHintEvenAfterRemovingTheLastLink() throws {
    let (fixture, json) = try MediaFixture.load()
    let item = try #require(fixture.info.items.first)
    let previous = "01K6400000000000000000000B", latest = "01K6400000000000000000000C"
    let record = try row(item.id, attachment: previous)
    #expect(item.linkedRecords(for: record) == [previous])
    let info = try #require(json["info"] as? [String: Any])
    var fields = try #require((info["items"] as? [[String: Any]])?.first)
    func updated() throws -> [String] {
      try HubJSON.decoder().decode(ImportedMedia.self, from: JSONSerialization.data(withJSONObject: fields))
        .linkedRecords(for: record)
    }
    fields["attach_to"] = latest
    #expect(try updated() == [latest])
    fields["attachments"] = [item.id, previous, previous, "invalid", latest]
    #expect(try updated() == [previous, latest])
    fields["attachments"] = [String]()
    #expect(try updated().isEmpty)
  }

  @Test @MainActor func searchSourceHasAnExplicitBilingualNameAndSymbol() {
    for language: AppLanguage in [.zh, .en] {
      AppLanguage.$scopedLanguage.withValue(language) {
        let choices = SourceInfo.searchSources(["manual.media", "manual.note"])
        let media = choices.first { $0.source == ImportedMedia.source }
        #expect(media?.name == (language == .zh ? "导入的媒体" : "Imported media"))
        #expect(SourceInfo.symbol(ImportedMedia.source) == "file")
      }
    }
  }

  private func row(_ id: String, group: String = "one", device: String = "fixture", hidden: Bool = false,
                   project: String = "first", source: String = "manual.media", attachment: String = "z") throws -> HistoryRecord {
    let extra = ["media_group": group, "media_kind": "image", "media_state": "ready", "media_attach_to": attachment, "project": project]
    let fields: [String: Any] = ["id": id, "device": device, "title": "相同标题", "source": source, "kind": "event",
      "sensitivity": hidden ? "private" : "normal", "context": ["extra": extra], "t_start": "2026-04-08T20:30:00Z"]
    return try HubJSON.decoder().decode(HistoryRecord.self, from: JSONSerialization.data(withJSONObject: fields))
  }
}
