import CryptoKit
import XCTest
#if canImport(UIKit)
import SwiftUI
import UIKit
#endif
@testable import Tacit

final class ComputerTimelineTests: XCTestCase {
  private typealias JSON = [String: Any]
  private let originalID = "01JV0000000000000000000001"
  private let metadataID = "01JV0000000000000000000004"

  private func fixture(_ name: String) throws -> Data {
    #if SWIFT_PACKAGE
    let bundle = Bundle.module
    #else
    let bundle = Bundle(for: Self.self)
    #endif
    return try Data(contentsOf: XCTUnwrap(bundle.url(forResource: "Computer\(name)Fixture", withExtension: "json")))
  }

  private func vault() throws -> (Vault, URL) {
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    addTeardownBlock { try FileManager.default.removeItem(at: directory) }
    let url = directory.appending(path: "history.sqlite")
    return (try Vault(file: url, key: SymmetricKey(size: .bits256)), url)
  }

  private static func wire(_ object: JSON) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  private static func args(_ data: Data) throws -> JSON {
    try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? JSON)
  }

  private static func page(_ cursor: Int, changes: [JSON] = [], more: Bool = false,
                           epoch: Int = 1, extra: JSON = [:]) throws -> Data {
    try wire(["cursor": cursor, "epoch": epoch, "reset": false, "more": more, "changes": changes]
      .merging(extra, uniquingKeysWith: { _, incoming in incoming }))
  }

  private static func nowString() -> String { Date().formatted(.iso8601) }

  #if canImport(UIKit)
  @MainActor func testTimelineClocksMoveAboveTheSourceWhenDynamicTypeNeedsMoreSpace() {
    let start = Date(timeIntervalSinceReferenceDate: 46_800)
    func size(_ type: DynamicTypeSize, width: CGFloat) -> CGSize {
      let row = TimelineByline(start: start, end: start.addingTimeInterval(900), draft: true) {
        SwiftUI.Text("Mac · Windows")
      }.environment(\.dynamicTypeSize, type)
      let host = UIHostingController(rootView: row)
      return host.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude))
    }
    let regular = size(.large, width: 360)
    let narrow = size(.large, width: 160)
    let accessible = size(.accessibility3, width: 280)
    XCTAssertGreaterThan(narrow.height, regular.height)
    XCTAssertLessThanOrEqual(narrow.width, 160)
    XCTAssertGreaterThan(accessible.height, narrow.height)
    XCTAssertLessThanOrEqual(accessible.width, 280)
  }

  @MainActor func testSharedOnlyDayAndSearchStartBeforeTheyHaveAnyRows() async throws {
    let (vault, _) = try vault()
    let now = Date()
    let date = ComputerCalendar.key(now, in: ComputerCalendar.gregorian)
    let item: JSON = ["id": "harbor", "title": "灯塔地图", "devices": ["mac-studio"],
                      "t_start": now.formatted(.iso8601), "record_ids": [originalID]]
    let day = try JSONDecoder().decode(ComputerDay.self, from: Self.wire(["date": date, "detail": ["items": [item]]]))
    var position = ComputerTimeline.Position(epoch: 1, cursor: 1, acknowledged: 1)
    try ComputerTimeline.saveDay(day, state: &position, vault: vault)
    try ComputerTimeline.save(position, vault)
    XCTAssertEqual(try ComputerTimeline.days(vault: vault, dates: [now]).first?.entries.count, 1)
    XCTAssertEqual(try ComputerTimeline.search(vault: vault, query: "地图").hits.count, 1)

    let suite = "ComputerReading.\(UUID())"
    let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let phone = Phone()
    phone.connect(try Library(vault: vault), microphone: try Microphone(vault: vault, preferences: preferences))
    let loaded = expectation(description: "Show devices for the first shared day")
    let searched = expectation(description: "Report shared search hits without local records")
    let expanded = expectation(description: "Open a shared day from the week without local records")
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    defer { window.isHidden = true; window.rootViewController = nil }
    window.rootViewController = UIHostingController(rootView: ScrollView {
      LazyVStack(alignment: .leading, spacing: 20) {
        DisclosureGroup(isExpanded: .constant(true)) {
          ComputerDaySection(date: now, inWeek: true) { devices in
            if devices == [.mac] { expanded.fulfill() }
          }.padding(.top, 12)
        } label: { SwiftUI.Text(date) }
        .disclosureGroupStyle(PaperDisclosureStyle(itemCount: 1))
        ComputerDaySection(date: now, localTalks: []) { devices in
          if devices == [.mac] { loaded.fulfill() }
        }
        ComputerSearchSection(query: "地图") { empty in
          if !empty { searched.fulfill() }
        }
      }
    }.environment(phone))
    window.isHidden = false
    await fulfillment(of: [loaded, searched, expanded], timeout: 3)
  }
  #endif

  func testDeviceFilterGroupsByPlatformAndKeepsMixedRows() {
    XCTAssertEqual(Set(["android-example", "ios-example", "mac-a", "mac-b", "win-a"].map(TimelineDevice.init(device:))),
                   [.phone, .mac, .windows])
    XCTAssertTrue(TimelineDevice.windows.matches(["mac-a", "win-b"]))
    XCTAssertTrue(TimelineDevice.phone.matches([]))
    XCTAssertFalse(TimelineDevice.phone.matches(["mac-c"]))
  }

  func testSharedWeekFixtures() throws {
    struct Cases: Decodable {
      struct Dates: Decodable { let selected, today: String; let expected: [String] }
      struct Content: Decodable { let summary: String; let titles: [String]; let expected: String }
      let dates: [Dates]
      let content: [Content]
    }
    let fixtures = try JSONDecoder().decode(Cases.self, from: fixture("Week"))
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    for row in fixtures.dates {
      let selected = try XCTUnwrap(ComputerCalendar.date(row.selected, in: calendar))
      let today = try XCTUnwrap(ComputerCalendar.date(row.today, in: calendar))
      XCTAssertEqual(ComputerCalendar.week(selected, through: today, calendar: calendar).map { ComputerCalendar.key($0, in: calendar) }, row.expected)
    }
    for row in fixtures.content { XCTAssertEqual(ComputerCalendar.weekLine(row.summary, titles: row.titles), row.expected) }
  }

  func testDraftExpiryAndLocalCalendar() throws {
    struct Cases: Decodable {
      struct Sample: Decodable { let now: ComputerTime; let expected: [String] }
      let zone: String
      let day: ComputerDay
      let cases: [Sample]
    }
    let fixtures = try JSONDecoder().decode(Cases.self, from: fixture("Draft"))
    var taipei = Calendar(identifier: .gregorian)
    taipei.timeZone = try XCTUnwrap(TimeZone(identifier: fixtures.zone))
    let date = try XCTUnwrap(ComputerCalendar.date(fixtures.day.date, in: taipei))
    for sample in fixtures.cases {
      XCTAssertEqual(ComputerCalendar.localDay(date, rows: [fixtures.day], now: sample.now.date, calendar: taipei)
        .entries.map(\.segment.id), sample.expected)
    }
    var west = taipei
    west.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    let after = try XCTUnwrap(fixtures.cases.last?.now.date)
    XCTAssertEqual(ComputerCalendar.localDay(date, rows: [fixtures.day], now: after, calendar: west).entries.count, 0)
    let westDay = try XCTUnwrap(ComputerCalendar.date("2026-12-03", in: west))
    XCTAssertEqual(ComputerCalendar.localDay(westDay, rows: [fixtures.day], now: after, calendar: west).entries.map(\.segment.id), ["note"])
  }

  func testCatchUpCooldownFixture() throws {
    struct Sample: Decodable {
      let name: String
      let drafts: Int
      let cutoffMinutesAgo, lastRequestMinutesAgo: Double?
      let request: Bool
    }
    let now = Date()
    for row in try JSONDecoder().decode([Sample].self, from: fixture("CatchUp")) {
      let cutoff = row.cutoffMinutesAgo.map { now.addingTimeInterval(-60 * $0) }
      let last = row.lastRequestMinutesAgo.map { now.addingTimeInterval(-60 * $0) }
      XCTAssertEqual(ComputerTimeline.shouldCatchUp(drafts: row.drafts, cutoff: cutoff, last: last, now: now), row.request, row.name)
    }
  }

  func testActivityOrderingAndQuietRowsUseSharedFixtures() throws {
    struct Reading: Decodable {
      let zone: String
      let items: [ComputerSegment]
      let days: [String: [[String]]]
    }
    let reading = try JSONDecoder().decode(Reading.self, from: fixture("Reading"))
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: reading.zone))
    let entries = reading.items.map { item in
      ComputerEntry(canonicalDate: ComputerCalendar.key(item.tStart.date, in: calendar), segment: item, draft: false)
    }
    for (key, expected) in reading.days {
      let day = try XCTUnwrap(ComputerCalendar.date(key, in: calendar))
      XCTAssertEqual(ComputerReadingGroup.arrange(entries, on: day, calendar: calendar).map { $0.members.map(\.segment.id) }, expected)
    }
    struct Quiet: Decodable {
      struct Example: Decodable {
        struct Row: Decodable { let type: String; let id: String?; let ids: [String]?; let dim: Bool? }
        let segments: [ComputerSegment]
        let rows: [Row]
      }
      let cases: [Example]
    }
    let quiet = try JSONDecoder().decode(Quiet.self, from: fixture("Quiet"))
    for example in quiet.cases {
      let rows = example.segments.map { item in
        ComputerEntry(canonicalDate: ComputerCalendar.key(item.tStart.date, in: calendar), segment: item, draft: false)
      }
      let date = try XCTUnwrap(rows.first?.segment.tStart.date)
      let lines = ComputerReadingLine.arrange(ComputerReadingGroup.arrange(rows, on: date, calendar: calendar))
      XCTAssertEqual(lines.count, example.rows.count)
      for (line, expected) in zip(lines, example.rows.reversed()) {
        XCTAssertEqual(line.folded, expected.type == "folded")
        XCTAssertEqual(line.focus, expected.type == "focus")
        if expected.type != "folded" { XCTAssertEqual(line.dim, expected.dim == true) }
        XCTAssertEqual(line.groups.map(\.latest.segment.id), expected.ids.map { Array($0.reversed()) } ?? [expected.id!])
      }
    }
  }

  func testIdlePullAndHistoryPrefetchLeaveTheEncryptedPositionUntouched() async throws {
    let (vault, file) = try vault()
    let now = Date()
    let calendar = ComputerCalendar.gregorian
    let today = ComputerCalendar.key(now, in: calendar)
    let ids = (0..<6000).map { String(format: "fixture-record-%011d", $0) }
    let item: JSON = ["id": "fixture", "title": "Windmill", "t_start": now.formatted(.iso8601), "record_ids": ids]
    let day = try JSONDecoder().decode(ComputerDay.self, from: Self.wire(["date": today, "detail": ["items": [item]]]))
    var position = ComputerTimeline.Position(epoch: 1, cursor: 5, acknowledged: 5)
    position.originalPrefetch = true
    position.sharedHistory = true
    position.historySince = 7
    position.archiveDone = true
    position.prunedBefore = ComputerTimeline.windowStart(now)
    position.previewAttempted = Set(ids)
    for index in 1..<365 {
      let date = try XCTUnwrap(calendar.date(byAdding: .day, value: -index, to: now))
      position.days[ComputerCalendar.key(date, in: calendar)] = .init(first: date, last: date)
    }
    try ComputerTimeline.saveDay(day, state: &position, vault: vault)
    try ComputerTimeline.save(position, vault)
    let wal = URL(fileURLWithPath: file.path + "-wal")
    try vault.checkpoint()
    try await ComputerTimeline.pull(vault: vault) { op, _ in
      XCTAssertEqual(op, "projection.pull")
      return try Self.page(5, extra: ["server_time": now.formatted(.iso8601)])
    }
    let projectionBytes = try Data(contentsOf: wal).count
    try vault.checkpoint()
    try await ComputerTimeline.prefetch(vault: vault, localDevice: "ios-fixture") { op, bytes in
      XCTAssertEqual(op, "history.shared")
      XCTAssertEqual(try Self.args(bytes)["kind"] as? String, "records")
      return try Self.wire(["records": [], "through": 7])
    }
    let historyBytes = try Data(contentsOf: wal).count
    XCTAssertEqual([projectionBytes, historyBytes], [0, 0], "WAL bytes for idle projection and history")
    let after = try XCTUnwrap(ComputerTimeline.position(vault))
    XCTAssertEqual(after.days.count, 365)
    XCTAssertEqual(after.previewAttempted.count, ids.count)
    XCTAssertEqual(after.acknowledged, 5)
  }

  func testEmptyProjectionAppliesPermissionChangesAndKeepsConcurrentHistoryProgress() async throws {
    let (vault, _) = try vault()
    let initial = ComputerTimeline.Position(epoch: 1, cursor: 3, acknowledged: 3)
    try ComputerTimeline.save(initial, vault)
    try await ComputerTimeline.pull(vault: vault) { op, _ in
      XCTAssertEqual(op, "projection.pull")
      var concurrent = try XCTUnwrap(ComputerTimeline.position(vault))
      concurrent.historySince = 12
      try ComputerTimeline.save(concurrent, vault)
      return try Self.page(3, extra: ["original_prefetch": true, "shared_history": 1])
    }
    let updated = try XCTUnwrap(ComputerTimeline.position(vault))
    XCTAssertTrue(updated.originalPrefetch && updated.sharedHistory)
    XCTAssertEqual(updated.historySince, 12)
    try vault.remove("computer/access")
    try await ComputerTimeline.pull(vault: vault) { _, _ in try Self.page(3) }
    XCTAssertEqual(try ComputerTimeline.access(vault), updated.access)
  }

  func testDurablePullAckAndWithdrawal() async throws {
    let (vault, file) = try vault()
    let now = Date()
    let day = ComputerCalendar.key(now, in: ComputerCalendar.gregorian)
    let interval = try XCTUnwrap(ComputerCalendar.gregorian.dateInterval(of: .day, for: now))
    let recordID = originalID
    let marker = "confidential-fixture-海岸牡丹"
    try vault.put("phone-recording", "talk/fixture")
    try await ComputerTimeline.pull(vault: vault) { op, bytes in
      let body = try Self.args(bytes)
      if op == "projection.ack" {
        XCTAssertEqual(body["cursor"] as? Int, 2)
        XCTAssertEqual(try ComputerTimeline.position(vault)?.cursor, 2)
        XCTAssertEqual(try ComputerTimeline.days(vault: vault, dates: [now]).first?.overview, marker)
        return try Self.wire(["ok": true])
      }
      XCTAssertEqual(op, "projection.pull")
      if body["cursor"] as? Int == 0 {
        XCTAssertEqual(body["window_days"] as? Int, 30)
        let segment: JSON = ["id": "row", "title": marker, "t_start": Self.nowString(), "record_ids": [recordID]]
        let value: JSON = ["date": day, "day_start": interval.start.formatted(.iso8601), "day_end": interval.end.formatted(.iso8601),
                           "detail": ["summary": marker, "overview_closed": true, "items": [segment]]]
        return try Self.page(1, changes: [["kind": "day", "id": day, "op": "upsert", "seq": 1, "data": value]], more: true)
      }
      XCTAssertEqual(body["epoch"] as? Int, 1)
      return try Self.page(2)
    }
    let originals = try await ComputerTimeline.refreshOriginals(vault: vault, ids: [recordID]) { op, _ in
      XCTAssertEqual(op, "records.get")
      return try Self.wire(["records": [["id": recordID, "title": "Botany", "source": "manual.note", "t_start": Self.nowString(),
                                         "body": marker, "cacheable": true]]])
    }
    XCTAssertEqual(originals.first?.body, marker)
    XCTAssertNotNil(try ComputerTimeline.search(vault: vault, query: "牡丹").hits.first)
    XCTAssertFalse(try Data(contentsOf: file).containsSequence(Data(marker.utf8)))
    XCTAssertFalse(try Data(contentsOf: URL(fileURLWithPath: file.path + "-wal")).containsSequence(Data(marker.utf8)))
    let access = try XCTUnwrap(ComputerTimeline.access(vault))
    try await ComputerTimeline.pull(vault: vault) { op, _ in
      if op == "projection.ack" {
        XCTAssertNotEqual(try ComputerTimeline.access(vault), access)
        XCTAssertTrue(try ComputerTimeline.cachedOriginals(vault: vault, ids: [recordID]).isEmpty)
        XCTAssertTrue(try ComputerTimeline.search(vault: vault, query: "牡丹").hits.isEmpty)
        return try Self.wire(["ok": true])
      }
      return try Self.page(3, changes: [["kind": "record_gone", "op": "delete", "id": recordID, "seq": 3]])
    }
    try ComputerTimeline.clear(vault: vault)
    XCTAssertTrue(try vault.keys("computer/").isEmpty)
    XCTAssertEqual(try vault.load(String.self, "talk/fixture"), "phone-recording")
  }

  func testRevocationWhileOriginalIsInFlightCannotRepopulate() async throws {
    let (vault, _) = try vault()
    let recordID = originalID
    try await ComputerTimeline.pull(vault: vault) { _, _ in try Self.page(0) }
    do {
      _ = try await ComputerTimeline.refreshOriginals(vault: vault, ids: [recordID]) { _, _ in
        try ComputerTimeline.clear(vault: vault)
        return try Self.wire(["records": [["id": recordID, "source": "manual.note", "t_start": Self.nowString(),
                                           "body": "late reply", "cacheable": true]]])
      }
      XCTFail("A late response survived revocation")
    } catch LocalError.changed { }
    XCTAssertTrue(try vault.keys("computer/").isEmpty)
  }

  func testUrgentWithdrawalKeepsCursorAndRevokedReplyClears() async throws {
    let (vault, _) = try vault()
    let id = originalID
    try await ComputerTimeline.pull(vault: vault) { op, _ in
      try op == "projection.pull" ? Self.page(1) : Self.wire(["ok": true])
    }
    _ = try await ComputerTimeline.refreshOriginals(vault: vault, ids: [id]) { _, _ in
      try Self.wire(["records": [["id": id, "source": "manual.note", "t_start": Self.nowString(),
                                 "body": "delete this", "cacheable": true]]])
    }
    try ComputerTimeline.receive(vault: vault, data: Self.wire(["kind": "projection.invalidate", "epoch": 1,
      "to_seq": 2, "items": [["kind": "record_gone", "id": id]]]))
    XCTAssertEqual(try ComputerTimeline.position(vault)?.cursor, 1)
    XCTAssertTrue(try ComputerTimeline.cachedOriginals(vault: vault, ids: [id]).isEmpty)
    do {
      try await ComputerTimeline.pull(vault: vault) { op, _ in
        XCTAssertEqual(op, "projection.pull")
        return try Self.page(0, epoch: 2, extra: ["kind": "projection.reset", "reset": true])
      }
      XCTFail("Expected the viewer role to be revoked")
    } catch ComputerTimeline.SyncError.revoked { }
    XCTAssertTrue(try vault.keys("computer/").isEmpty)
  }

  func testUnicodePagingAndViewerSafeCache() async throws {
    let (vault, _) = try vault()
    let id = originalID, screen = metadataID
    try await ComputerTimeline.pull(vault: vault) { _, _ in try Self.page(0) }
    let rows = try await ComputerTimeline.refreshOriginals(vault: vault, ids: [id, screen]) { _, bytes in
      let args = try Self.args(bytes)
      XCTAssertEqual(args["include_corrections"] as? Bool, true)
      XCTAssertTrue((args["exclude_body_sources"] as? [String])?.contains("mac.screen") == true)
      let record: JSON = ["id": id, "t_start": Self.nowString(), "source": "manual.note", "cacheable": true]
      if args["cursor"] == nil {
        let first = record.merging(["body": "原", "body_range": ["start": 0, "end": 1, "total": 1]], uniquingKeysWith: { _, value in value })
        let edit: JSON = ["id": "edit", "source": "manual.correction", "t_start": Self.nowString(), "cacheable": true,
                          "body": "🌱", "body_range": ["start": 0, "end": 1, "total": 2]]
        return try Self.wire(["records": [first, ["id": id, "corrections": [edit]]], "next_cursor": "later"])
      }
      let edit: JSON = ["id": "edit", "source": "manual.correction", "t_start": Self.nowString(), "body": "北",
                        "body_range": ["start": 1, "end": 2, "total": 2]]
      let screenshot: JSON = ["id": screen, "source": "mac.screen", "t_start": Self.nowString(), "cacheable": true,
                               "title": "Windmill", "body": "body unexpectedly received"]
      return try Self.wire(["records": [["id": id, "corrections": [edit]], screenshot]])
    }
    XCTAssertEqual(rows.first(where: { $0.id == id })?.body, "🌱北")
    XCTAssertTrue(try ComputerTimeline.cachedOriginals(vault: vault, ids: [id]).isEmpty)
    let screenshot = try XCTUnwrap(ComputerTimeline.cachedOriginals(vault: vault, ids: [screen]).first)
    XCTAssertTrue(screenshot.expired)
    XCTAssertTrue(screenshot.body.isEmpty)
    XCTAssertTrue(try ComputerTimeline.search(vault: vault, query: "unexpectedly").hits.isEmpty)
    XCTAssertEqual(try ComputerTimeline.search(vault: vault, query: "windmill").hits.first?.original, screen)
  }

  func testSharedHistoryResumesPersistedCursor() async throws {
    struct Fixture: Decodable {
      struct History: Decodable {
        let header: [String: String]
        let day: ComputerDay
      }
      let records: [[String: String]]
      let history: History
    }
    let (vault, _) = try vault()
    let data = try fixture("SharedText")
    let fixture = try JSONDecoder().decode(Fixture.self, from: data)
    let root = try XCTUnwrap(fixture.records.first)
    let edit = fixture.records[1]
    let raw = try Self.args(data)
    let history = try XCTUnwrap(raw["history"] as? JSON)
    let day = try XCTUnwrap(history["day"] as? JSON)
    try await ComputerTimeline.pull(vault: vault) { _, _ in
      try Self.page(0, extra: ["original_prefetch": true, "shared_history": 1])
    }
    do {
      try await ComputerTimeline.prefetch(vault: vault, localDevice: "ios-fixture") { op, bytes in
        let args = try Self.args(bytes)
        switch (op, args["kind"] as? String) {
        case ("records.get", _):
          return try Self.wire(["records": [(root as JSON).merging(["cacheable": true]) { _, new in new },
            ["id": root["id"]!, "corrections": [(edit as JSON).merging(["cacheable": true]) { _, new in new }]]]])
        case ("history.shared", "days"): return try Self.wire(["days": [day]])
        case ("history.shared", "records") where args["cursor"] == nil:
          return try Self.wire(["records": [fixture.history.header], "through": 7, "next_cursor": "resume"])
        default: throw LocalError.unavailable
        }
      }
      XCTFail("Expected interruption after the first committed page")
    } catch LocalError.unavailable { }
    XCTAssertEqual(try ComputerTimeline.position(vault)?.historyCursor, "resume")
    XCTAssertEqual(try ComputerTimeline.position(vault)?.historySince, 0)
    let partial = try ComputerTimeline.search(vault: vault, query: "北门")
    XCTAssertEqual(partial.hits.first?.title, "展厅交接")
    XCTAssertEqual(partial.coverage, .pending)
    XCTAssertEqual(try ComputerTimeline.search(vault: vault, query: "南门").coverage, .pending)
    let changed = expectation(forNotification: ComputerTimeline.didChange, object: vault)
    try await ComputerTimeline.prefetch(vault: vault, localDevice: "ios-fixture") { op, bytes in
      XCTAssertEqual(op, "history.shared")
      let args = try Self.args(bytes)
      XCTAssertEqual(args["since"] as? Int, 0)
      XCTAssertEqual(args["cursor"] as? String, "resume")
      return try Self.wire(["records": [], "through": 7])
    }
    await fulfillment(of: [changed], timeout: 1)
    XCTAssertEqual(try ComputerTimeline.search(vault: vault, query: "北门").coverage, .caughtUp)
    XCTAssertNil(try ComputerTimeline.position(vault)?.historyCursor)
    XCTAssertEqual(try ComputerTimeline.position(vault)?.historySince, 7)
  }
}

private extension Data {
  func containsSequence(_ bytes: Data) -> Bool { range(of: bytes) != nil }
}
