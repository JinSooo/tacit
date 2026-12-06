import Foundation
import Testing
@testable import Collector
import CollectorCore

@Test func timelineOrganizingRequiresARespondingWorkerAndAvailableModel() throws {
  let now = try #require(ViewerTime.parse("2026-02-07T09:01:00Z"))
  let samples = [
    (#"{"heartbeat_at":"2026-02-07T09:00:30Z"}"#, true),
    (#"{"heartbeat_at":"2026-02-07T08:59:00Z"}"#, false),
    (#"{"heartbeat_at":"2026-02-07T09:00:30Z","config_error":"Example model is missing"}"#, false),
    (#"{"heartbeat_at":"2026-02-07T09:00:30Z","cooldown":{"until":"2026-02-07T10:00:00Z"}}"#, false),
    (#"{"heartbeat_at":"2026-02-07T09:00:30Z","last_error":{"error":"authentication","tier":"day","recovered":false}}"#, false),
  ]
  for (distill, expected) in samples {
    let state = try HubJSON.decoder().decode(TimelineDistillStatus.self, from: Data("{\"distill\":\(distill)}".utf8))
    #expect(state.distill.canOrganize(at: now) == expected)
  }
}

@Test func timelineOrganizingUsesAnActiveRequestForTheDisplayedRange() throws {
  let current = DistillDateRange(from: "2026-02-06", to: "2026-02-07")
  let unrelated = DistillDateRange(from: "2026-02-08", to: "2026-02-08")
  for status in ["queued", "running", "done", "failed"] {
    let request = try HubJSON.decoder().decode(DistillRequestInfo.self, from: Data("""
      {"id":"fixture","kind":"regen_days","from":"2026-02-07","to":"2026-02-07",
       "status":"\(status)","created_at":"2026-02-07T09:00:00Z"}
      """.utf8))
    #expect(TimelineDistillStatus.covers(request, range: current) == (status == "queued" || status == "running"))
    #expect(!TimelineDistillStatus.covers(request, range: unrelated))
  }
  let background = try HubJSON.decoder().decode(DistillRequestInfo.self, from: Data("""
    {"id":"background","kind":"round","status":"running","created_at":"2026-02-07T09:00:00Z"}
    """.utf8))
  #expect(!TimelineDistillStatus.covers(background, range: current))
}

@Test func timelineWithOnlyScreenAndBrowserRecordsHasNoOrganizingStatus() throws {
  let skeleton = try HubJSON.decoder().decode([HistoryRecord].self, from: Data("""
    [
      {"id":"screen","source":"mac.screen","t_start":"2026-02-06T08:00:00Z"},
      {"id":"browser","source":"mac.browser","t_start":"2026-02-06T08:05:00Z"}
    ]
    """.utf8))
  #expect(!TimelineDistillStatus.hasSourceMaterial(skeleton))
}
