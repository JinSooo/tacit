import XCTest
@testable import Collector
@testable import CollectorCore

final class RecordFollowUpTests: XCTestCase {
  func testOnlySubsequentEvidenceAfterEverySourceAndNoLinkFromAnUnassignedDay() throws {
    let json = """
    [
      {"id":"quote","t_start":"2026-08-10T12:00:00Z","title":"草案"},
      {"id":"old","t_start":"2026-08-10T12:00:01Z","title":"最初询价"},
      {"id":"change","t_start":"2026-08-20T19:00:00+08:00","title":"改成三百份"},
      {"id":"partial","t_start":"2026-08-20T11:05:00Z","title":"只交第一批"}
    ]
    """
    let rows = try HubJSON.decoder().decode([Evidence].self, from: Data(json.utf8))
    XCTAssertEqual(RecordFollowUp.after(supporting: ["quote","change"], among: rows).map(\.id), ["partial"])
    XCTAssertTrue(RecordFollowUp.after(supporting: ["quote","change"], among: rows.filter { $0.id != "change" }).isEmpty)
    XCTAssertTrue(RecordFollowUp.after(supporting: ["partial"], among: rows).isEmpty)
    let assigned = try HubJSON.decoder().decode(HubAPI.TimelineLocation.self,
      from: Data(#"{"date":"2026-08-10","segment_id":null,"thread_id":"task"}"#.utf8))
    XCTAssertEqual(assigned.threadId, "task")
    let adjacent = try HubJSON.decoder().decode(HubAPI.TimelineLocation.self,
      from: Data(#"{"date":"2026-08-10","segment_id":"segment"}"#.utf8))
    XCTAssertNil(adjacent.threadId)
  }
}
