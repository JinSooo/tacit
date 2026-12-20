import Foundation
import Testing
@testable import CollectorCore

private func fixture<T: Decodable>(_ name: String) throws -> T {
  let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/\(name).json")
  return try JSONDecoder().decode(T.self, from: Data(contentsOf: path))
}

@Test func desktopOrganizeNowMatchesTheClickedDrafts() throws {
  struct Sample: Decodable {
    let kind, status: String
    let busy: Bool
    let drafts: [Bool]
  }
  struct Input: Decodable {
    let createdAt: String
    let starts: [String]
    let cases: [Sample]
  }
  let input: Input = try fixture("timeline-organize-now")
  for sample in input.cases {
    let data = try JSONSerialization.data(withJSONObject: [
      "id": "request", "kind": sample.kind, "status": sample.status, "created_at": input.createdAt,
      "from": "2026-02-07", "to": "2026-02-07",
    ])
    let request = try HubJSON.decoder().decode(DistillRequestInfo.self, from: data)
    #expect(TimelineCatchUp.isOrganizingNow(request) == sample.busy)
    let covered = input.starts.enumerated().map { index, start in
      TimelineCatchUp.covers(request, draftStart: ViewerTime.parse(start), isNewest: index == input.starts.count - 1)
    }
    #expect(covered == sample.drafts)
  }
}

@Test func desktopReloadsUseCalendarMinutes() throws {
  struct Sample: Decodable {
    let reason: String
    let seconds: [Double]
    let peak: Int
  }
  struct Input: Decodable {
    let since: String
    let samples: [Sample]
  }
  let input: Input = try fixture("page-reloads")
  let start = try #require(ViewerTime.parse(input.since))
  var stats = PageReloadStats(since: start)
  for sample in input.samples {
    let reason = try #require(PageReloadStats.Reason(rawValue: sample.reason))
    for delta in sample.seconds { stats.note(reason, at: start.addingTimeInterval(delta)) }
    #expect(stats.entries[reason]?.total == sample.seconds.count)
    #expect(stats.entries[reason]?.busiestMinute == sample.peak)
  }
}
