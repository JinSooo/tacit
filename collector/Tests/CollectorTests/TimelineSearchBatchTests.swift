import Foundation
import SwiftUI
import Testing
@testable import Collector
import CollectorCore

struct TimelineSearchBatchTests {
  private typealias Batch = TimelineSearchBatch
  private typealias Results = TimelineSearchReading.Results

  private func record(_ id: String) throws -> HistoryRecord {
    try HubJSON.decoder().decode(HistoryRecord.self, from: Data("""
      {"id":"\(id)","source":"manual.note","t_start":"2026-05-08T10:00:00Z","body":"去山脚取灯罩"}
      """.utf8))
  }

  private func result(_ batch: Batch, after previous: Results? = nil) -> Results {
    batch.appending(to: previous, query: "灯罩", filter: .init(), revision: 1, refresh: 0, binding: .local, labeledDays: [])
  }

  @Test func expandedSearchRetainsFormattingAndMarksTheVisibleWords() throws {
    let reply = ReplyText.attributed("**字幕**和 `字幕`\n[字幕样例](https://example.com/sample) · Café")
    let shown = SearchText.excerpt(reply, query: "字幕 cafe")
    #expect(String(shown.characters) == "字幕和 字幕\n字幕样例 · Café")
    let marked = shown.runs.filter { $0.backgroundColor != nil }
    #expect(marked.map { String(shown[$0.range].characters) } == ["字幕", "字幕", "字幕", "Café"])
    #expect(marked.first?.inlinePresentationIntent == .stronglyEmphasized)
    #expect(marked.dropFirst().first?.inlinePresentationIntent == .code)
    #expect(marked.compactMap { $0.link?.absoluteString } == ["https://example.com/sample"])
    #expect(SearchText.excerpt(reply, query: "") == reply)
  }

  @Test func groupedHitsKeepEveryOriginalWithinReach() throws {
    struct Example: Decodable {
      let query: String, days: [HubAPI.TimelineResult.Day], records: [HistoryRecord]
      let preview: [String], remaining: [String], expandedOrder: [String], standalone: [String]
    }
    let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/desktop-search-groups.json")
    let sample = try HubJSON.decoder().decode(Example.self, from: Data(contentsOf: path))
    let rows = SearchResultRow.rows(segments: sample.days, records: sample.records, query: sample.query)
    let preview = rows.compactMap { row -> String? in
      if case .excerpt(let record, _, _) = row { return record.id }
      return nil
    }
    let standalone = rows.compactMap { row -> String? in
      if case .record(let record) = row { return record.id }
      return nil
    }
    #expect(preview == sample.preview)
    #expect(standalone == sample.standalone)
    let segment = try #require(rows.compactMap { row -> String? in
      if case .more(let key, _) = row { return key }
      return nil
    }.first)
    let expanded = SearchResultRow.showingMatches(in: rows, expanded: [segment])
    let order = expanded.compactMap { row -> String? in
      switch row {
      case .excerpt(let record, _, _): record.id
      case .more: "collapse"
      default: nil
      }
    }
    #expect(order == sample.expandedOrder)
    let originals = expanded.compactMap { row -> String? in
      switch row {
      case .record(let record), .excerpt(let record, _, _): record.id
      default: nil
      }
    }
    #expect(originals == sample.preview + sample.remaining + sample.standalone)
    #expect(expanded.map(\.id).count == Set(expanded.map(\.id)).count)
    #expect(SearchResultRow.showingMatches(in: rows, expanded: []).map(\.id) == rows.map(\.id))
  }

  @Test func localScopeNeedsAnExplicitRecordPageAndCannotSurviveRevocation() async throws {
    struct Example: Decodable {
      let name: String, offline: Bool, timeline: String, scope: Bool, withdraw: Bool?
    }
    let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/desktop-search-scope.json")
    for sample in try JSONDecoder().decode([Example].self, from: Data(contentsOf: path)) {
      do {
        let batch = try await Batch.read(previous: nil, hasText: true, timeline: { _ in
          switch sample.timeline {
          case "unreachable": throw HubError(networkCode: .notConnectedToInternet)
          case "busy": throw HubError(status: 503)
          case "forbidden": throw HubError(status: 403)
          default: return .init(days: [], nextCursor: nil)
          }
        }, records: { _ in try .init(records: [record("hit")], nextCursor: nil, offline: sample.offline) })
        let page = result(batch)
        #expect(sample.withdraw != true)
        #expect(page.showsLocalScope == sample.scope)
        #expect((page.incomplete == .timeline) == (sample.timeline != "ok"))
        #expect(!page.noMatches && page.emptyMessage == nil)
      } catch {
        #expect(sample.withdraw == true, "\(sample.name)")
      }
    }
  }

  @MainActor @Test func reconnectRestartsBothPartsInTheSameScopeWithoutTheOfflineCursor() async throws {
    let reading = TimelineSearchReading()
    let date = Date(timeIntervalSince1970: 1_780_000_000)
    let filter = TimelineSearchReading.Filter(days: date...date, source: "manual.note", project: "garden")
    reading.filter = filter
    let local = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in throw RemoteDeviceSession.Failure.unavailable },
      records: { _ in try .init(records: [record("local")], nextCursor: "offline.local", offline: true) })
    reading.result = local.appending(to: nil, query: "灯罩", filter: filter, revision: 1, refresh: 0, binding: .local, labeledDays: [])
    #expect(reading.result?.showsLocalScope == true)
    #expect(!reading.restartLocalSearch(query: "new", revision: 1, binding: .local))
    #expect(!reading.restartLocalSearch(query: "灯罩", revision: 2, binding: .local))
    #expect(!reading.restartLocalSearch(query: "灯罩", revision: 1, binding: nil))
    reading.markedOnly = true
    #expect(!reading.restartLocalSearch(query: "灯罩", revision: 1, binding: .local))
    reading.markedOnly = false
    #expect(reading.restartLocalSearch(query: "灯罩", revision: 1, binding: .local))
    #expect(reading.filter == filter && reading.result == nil)
    let online = try await Batch.read(previous: reading.result, hasText: true,
      timeline: { cursor in
        #expect(cursor == nil)
        return .init(days: [], nextCursor: nil)
      }, records: { cursor in
        #expect(cursor == nil)
        return try .init(records: [record("online")], nextCursor: nil)
      })
    #expect(online.timeline != nil && online.records?.records.first?.id == "online")
    #expect(!result(online).showsLocalScope)
  }

  @Test func localPreviewKeepsItsScopeOnlyUntilARealRecordPageArrives() async throws {
    let preview = try HubJSON.decoder().decode(HistoryRecord.self, from: Data("""
      {"id":"copy","source":"manual.note","t_start":"2026-05-08T10:00:00Z","body":"灯罩","sync_preview":true}
      """.utf8))
    let local = RecordPage(records: [preview], nextCursor: nil, offline: true)
    let first = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: nil) }, records: { _ in throw HubError(status: 503) })
    let partial = result(first.includingLocal(local))
    #expect(partial.showsLocalScope)
    #expect(partial.incomplete == .records)
    let retry = try await Batch.read(previous: partial, hasText: true,
      timeline: { _ in Issue.record("The timeline was already searched"); throw CancellationError() },
      records: { _ in try .init(records: [record("live")], nextCursor: nil) })
    let online = result(retry, after: partial)
    #expect(!online.showsLocalScope)
    #expect(online.records.map(\.id) == ["copy", "live"])
    #expect(!result(retry.includingLocal(local)).showsLocalScope)
  }

  @MainActor @Test func partialHitsAreUnavailableAsSoonAsTheBindingOrRevisionChanges() async throws {
    let page = try await Batch.read(previous: nil, hasText: true, timeline: { _ in throw HubError(status: 503) },
                                    records: { _ in try .init(records: [record("a")], nextCursor: nil) })
    let reading = TimelineSearchReading()
    reading.result = result(page)
    let changed = HubBinding(generation: 2, target: .local, phase: .local).route
    #expect(reading.visibleResult(revision: 1, binding: .local)?.records.first?.id == "a")
    #expect(reading.visibleResult(revision: 1, binding: nil) == nil)
    #expect(reading.visibleResult(revision: 1, binding: changed) == nil)
    #expect(reading.visibleResult(revision: 2, binding: .local) == nil)
  }

  @Test func rawHitStaysReadableAndRetryOnlyFillsTheGap() async throws {
    let hits = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in throw HubError(status: 500) },
      records: { _ in try .init(records: [record("a")], nextCursor: "second") })
    let page = result(hits)
    #expect(page.incomplete == .timeline)
    #expect(page.rows.last?.id == "record/a")

    let repair = try await Batch.read(previous: page, hasText: true, timeline: { cursor in
      #expect(cursor == nil)
      return .init(days: [], nextCursor: nil)
    }, records: { _ in Issue.record("Re-read the successful side"); throw CancellationError() })
    let repaired = result(repair, after: page)
    #expect(repaired.incomplete == nil)
    #expect(repaired.recordCursor == "second")
    #expect(repaired.rows.last?.id == "record/a")
  }

  @Test func timelineHitIsNotLostWhenRecordsTimeOut() async throws {
    let item = try HubJSON.decoder().decode(DayDiary.Item.self, from: Data("""
      {"id":"lamp","title":"灯罩","description":"","t_start":"2026-05-08T10:00:00Z","t_end":"2026-05-08T10:01:00Z",
       "active_seconds":60,"sources":["manual.note"],"evidence":[],"record_ids":["a"]}
      """.utf8))
    let partial = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [.init(date: "2026-05-08", items: [item])], nextCursor: "earlier") },
      records: { _ in throw HubError(networkCode: .timedOut) })
    let page = result(partial)
    #expect(page.incomplete == .records)
    #expect(page.rows.contains { $0.id.hasPrefix("segment/") })
    let retry = try await Batch.read(previous: page, hasText: true,
      timeline: { _ in Issue.record("Advanced the timeline without asking"); throw CancellationError() },
      records: { cursor in
        #expect(cursor == nil)
        return try .init(records: [record("a")], nextCursor: nil)
      })
    let complete = result(retry, after: page)
    #expect(complete.rows.filter { $0.id.hasPrefix("excerpt/") }.count == 1)
    #expect(complete.segmentCursor == "earlier")
    #expect(complete.incomplete == nil)
  }

  @Test func retriesNeverSkipOrRepeatPages() async throws {
    let initial = result(try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: "days2") },
      records: { _ in try .init(records: [record("a")], nextCursor: "raw2") }))
    let page = result(try await Batch.read(previous: initial, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: "days3") },
      records: { _ in throw HubError(status: 503) }), after: initial)
    #expect(page.incomplete == .records)
    #expect(!page.missingFirstPage)
    let retry = try await Batch.read(previous: page, hasText: true,
      timeline: { _ in Issue.record("Skipped ahead"); throw CancellationError() },
      records: { cursor in
        #expect(cursor == "raw2")
        return try .init(records: [record("a"), record("b")], nextCursor: nil)
      })
    let full = result(retry, after: page)
    #expect(full.records.map(\.id) == ["a", "b"])
    #expect(full.segmentCursor == "days3")
    #expect(full.recordCursor == nil)
  }

  @Test func bothLaterPagesCanFailWithoutLosingTheEarlierHitOrEitherCursor() async throws {
    let first = result(try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: "older") },
      records: { _ in try .init(records: [record("kept")], nextCursor: "next") }))
    let interrupted = result(try await Batch.read(previous: first, hasText: true,
      timeline: { _ in throw HubError(status: 503) },
      records: { _ in throw HubError(networkCode: .timedOut) }), after: first)
    #expect(interrupted.incomplete == .both)
    #expect(interrupted.rows.last?.id == "record/kept")
    let retried = try await Batch.read(previous: interrupted, hasText: true,
      timeline: { cursor in
        #expect(cursor == "older")
        return .init(days: [], nextCursor: nil)
      },
      records: { cursor in
        #expect(cursor == "next")
        return try .init(records: [record("new")], nextCursor: nil)
      })
    let complete = result(retried, after: interrupted)
    #expect(complete.records.map(\.id) == ["kept", "new"])
    #expect(!complete.hasMore)
    #expect(complete.incomplete == nil)
  }

  @Test func onlyCompleteEmptySearchesOfferAShorterQuery() throws {
    struct Example: Decodable { let query: String; let terms: [String] }
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/desktop-search-shorter.json")
    let samples = try JSONDecoder().decode([Example].self, from: Data(contentsOf: file))
    func suggestions(_ text: String, records: [HistoryRecord] = [], offline: Bool = false,
                     cursor: String? = nil, failed: Bool = false) -> [String] {
      Results(filter: .init(), query: text, revision: 1, refresh: 0, binding: .local,
              segments: [], labeledProjectDays: [], records: records, segmentCursor: nil, recordCursor: cursor,
              incomplete: failed ? .timeline : nil, offline: offline).retryTerms
    }
    for sample in samples { #expect(suggestions(sample.query) == sample.terms) }
    let query = "苇舟灯 材料"
    #expect(suggestions(query, offline: true).isEmpty)
    #expect(suggestions(query, cursor: "next").isEmpty)
    #expect(suggestions(query, failed: true).isEmpty)
    let records = try [record("found")]
    #expect(suggestions(query, records: records).isEmpty)
  }

  @Test func unfinishedSearchCannotArmAskOrClaimNoMatches() async throws {
    for recordsHaveMore in [true, false] {
      let page = try await Batch.read(previous: nil, hasText: true,
        timeline: { _ in .init(days: [], nextCursor: recordsHaveMore ? nil : "next-day") },
        records: { _ in .init(records: [], nextCursor: recordsHaveMore ? "next-record" : nil) })
      #expect(result(page).hasMore)
      #expect(!result(page).noMatches)
      #expect(result(page).emptyMessage == nil)
    }
    let empty = try await Batch.read(previous: nil, hasText: true,
      timeline: { _ in .init(days: [], nextCursor: nil) }, records: { _ in throw HubError(status: 502) })
    #expect(!result(empty).noMatches)
    await #expect(throws: HubError.self) {
      try await Batch.read(previous: nil, hasText: false, timeline: { _ in
        Issue.record("Filters alone must not search the timeline")
        throw CancellationError()
      }, records: { _ in throw HubError(status: 503) })
    }
    await #expect(throws: HubError.self) {
      try await Batch.read(previous: nil, hasText: true,
        timeline: { _ in throw HubError(status: 500) }, records: { _ in throw HubError(status: 503) })
    }
  }

  @Test func authorizationAndInvalidResponsesNeverReturnPartialContent() async throws {
    for error in [HubError(status: 401), HubError(status: 403), HubError(status: 403, kind: .timedOut), HubError(status: 404),
                  HubError(status: 0, kind: .unreachable), HubError(status: 0, kind: .deviceLink),
                  HubError(status: 500, kind: .badResponse)] {
      await #expect(throws: HubError.self) {
        try await Batch.read(previous: nil, hasText: true, timeline: { _ in throw error },
          records: { _ in try .init(records: [record("a")], nextCursor: nil) })
      }
    }
    await #expect(throws: CancellationError.self) {
      try await Batch.read(previous: nil, hasText: true,
        timeline: { _ in throw HubError(status: 503) }, records: { _ in throw CancellationError() })
    }
  }

  @Test func projectTimelineAdvancesPastEmptyPagesAndKeepsOnlyMatchingSegments() async throws {
    let source = ProjectSearchStub.dataSource()
    let page = try await Batch.segmentPage("lantern", filter: .init(project: "garden"), cursor: nil, using: source)
    #expect(page.days.map(\.date) == ["2026-05-08"])
    #expect(page.days.flatMap(\.items).map(\.id) == ["garden-segment"])
    #expect(page.nextCursor == "2026-05-08")
    let last = try await Batch.segmentPage("lantern", filter: .init(project: "garden"), cursor: page.nextCursor, using: source)
    #expect(last.days.isEmpty)
    #expect(last.nextCursor == nil)
  }

  @Test func emptyOfflinePageKeepsItsScopeThroughProjectFiltering() async throws {
    let source = ProjectSearchStub.dataSource()
    for filter in [TimelineSearchReading.Filter(), .init(project: "garden")] {
      let page = try await Batch.recordPage("offline-lamp", filter: filter, cursor: nil, using: source)
      #expect(page.records.isEmpty)
      #expect(page.offline == true)
      let scoped = result(Batch(timeline: nil, records: page, incomplete: nil))
      #expect(!scoped.noMatches)
      #expect(scoped.emptyMessage?.contains("Mac") == true)
      let online = result(Batch(timeline: nil, records: .init(records: [], nextCursor: nil), incomplete: nil))
      #expect(online.noMatches)
      #expect(online.emptyMessage == L10n.noMatchingActivitiesOrRecords)
    }
  }

  @Test func projectRecordsAdvanceAndUseTheDayOfACorrectionsOriginal() async throws {
    let source = ProjectSearchStub.dataSource()
    let filter = TimelineSearchReading.Filter(project: "garden")
    let page = try await Batch.recordPage("", filter: filter, cursor: nil, using: source)
    #expect(page.records.map(\.id) == ["lantern-correction", "bench"])
    #expect(page.nextCursor == "end")
    let last = try await Batch.recordPage("", filter: filter, cursor: page.nextCursor, using: source)
    #expect(last.records.isEmpty)
    #expect(last.nextCursor == nil)
  }

  @Test func projectMarkedQuotesUseTheOriginalRecordIDAndSkipEmptyPages() async throws {
    let source = ProjectSearchStub.dataSource()
    let page = try await Batch.quoteMarkPage(project: "garden", cursor: nil, using: source) { cursor in
      try await source.api.quoteMarks(query: "", bounds: .init(), cursor: cursor, binding: .local)
    }
    #expect(page.marks.map(\.id) == ["garden-quote"])
    #expect(page.nextCursor == nil)
  }
}

private final class ProjectSearchStub: URLProtocol, @unchecked Sendable {
  static func dataSource() -> HTTPViewerDataSource {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [Self.self]
    return HTTPViewerDataSource(api: HubAPI(base: { URL(string: "http://project-search.invalid")! }, token: { "fixture" },
                                            configuration: configuration, busyRetryDelays: []), calendar: .current)
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url else { return }
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func parameter(_ name: String) -> String? { query.first(where: { $0.name == name })?.value }
    let body: String?
    switch url.path {
    case "/v1/timeline":
      switch parameter("before") {
      case nil:
        body = Self.timeline(date: "2026-05-09", items: [Self.item("other-first", project: "shed")], next: "2026-05-09")
      case "2026-05-09":
        body = Self.timeline(date: "2026-05-08", items: [Self.item("garden-segment", project: "garden"),
                                                        Self.item("other-segment", project: "shed")], next: "2026-05-08")
      default:
        body = #"{"days":[],"next_cursor":null}"#
      }
    case "/v1/records" where parameter("q") == "offline-lamp":
      body = #"{"records":[],"offline":true}"#
    case "/v1/records":
      let cursor = parameter("cursor")
      let outside = Self.record("shed-note", date: "2026-05-08")
      if cursor == "older" {
        let correction = Self.record("lantern-correction", date: "2026-05-12", corrects: "lantern")
        let member = Self.record("bench", date: "2026-05-08")
        body = #"{"records":[\#(correction),\#(member),\#(outside)],"next_cursor":"end"}"#
      } else {
        let next = cursor == "end" ? "end" : "older"
        body = #"{"records":[\#(outside)],"next_cursor":"\#(next)"}"#
      }
    case "/v1/records/lantern":
      body = Self.record("lantern", date: "2026-05-08")
    case "/v1/history/segments":
      let from = parameter("from").flatMap(ViewerTime.parse)
      let day = from.map { TimelineDay.key($0) }
      body = day == "2026-05-08" ? """
        {"segments":[
          {"id":"garden-group","kind":"thread","start_ms":0,"end_ms":0,"active_seconds":0,"apps":[],"private":0,
           "thread":{"id":"garden-thread","title":"Garden notes","project_id":"garden"},"record_ids":["lantern","bench"]},
          {"id":"shed-group","kind":"thread","start_ms":0,"end_ms":0,"active_seconds":0,"apps":[],"private":0,
           "thread":{"id":"shed-thread","title":"Shed notes","project_id":"shed"},"record_ids":["shed-note"]}
        ]}
        """ : #"{"segments":[]}"#
    case "/v1/quote-marks":
      let start = Self.start("2026-05-08")
      if parameter("cursor") == nil {
        body = #"{"marks":[{"id":"shed-quote","record_id":"shed-note","version_id":"shed-note","source":"manual.note","t_start":"\#(start)","text":"shed","start":0,"end":4}],"next_cursor":"garden-mark"}"#
      } else {
        body = #"{"marks":[{"id":"garden-quote","record_id":"lantern","version_id":"lantern-correction","source":"manual.note","t_start":"\#(start)","text":"lamp","start":0,"end":4}],"next_cursor":null}"#
      }
    default: body = nil
    }
    let response = HTTPURLResponse(url: url, statusCode: body == nil ? 404 : 200, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data((body ?? "{}").utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  private static func item(_ id: String, project: String) -> String {
    """
    {"id":"\(id)","project_id":"\(project)","title":"Lantern","description":"",
     "t_start":"2026-05-08T12:00:00Z","t_end":"2026-05-08T12:01:00Z",
     "active_seconds":60,"sources":["manual.note"],"evidence":[],"record_ids":[]}
    """
  }

  private static func timeline(date: String, items: [String], next: String) -> String {
    #"{"days":[{"date":"\#(date)","items":[\#(items.joined(separator: ","))]}],"next_cursor":"\#(next)"}"#
  }

  private static func record(_ id: String, date: String, corrects: String? = nil) -> String {
    let source = corrects == nil ? "manual.note" : "manual.correction"
    let target = corrects.map { #""\#($0)""# } ?? "null"
    return #"{"id":"\#(id)","source":"\#(source)","t_start":"\#(start(date))","corrects":\#(target),"body":"Check the garden lantern"}"#
  }

  private static func start(_ day: String) -> String {
    DeviceProtocol.formatRFC3339(TimelineDay.date(day)!.addingTimeInterval(12 * 3600))
  }
}
