import Foundation
import CollectorCore

/// 时间段和原始记录独立翻页。重试只补失败的那一页，成功的一侧不前进。
struct TimelineSearchBatch {
  enum Part {
    case timeline, records, both

    var message: String {
      switch self {
      case .timeline: L10n.text(zh: "时间线没查完。", en: "The timeline search didn’t finish.")
      case .records: L10n.text(zh: "原始记录没查完。", en: "The record search didn’t finish.")
      case .both: L10n.text(zh: "没能载入更多结果。", en: "Couldn’t load more results.")
      }
    }
  }

  let timeline: HubAPI.TimelineResult?
  let records: RecordPage?
  let incomplete: Part?

  static func read(
    previous: TimelineSearchReading.Results?, hasText: Bool,
    timeline: @escaping (String?) async throws -> HubAPI.TimelineResult,
    records: @escaping (String?) async throws -> RecordPage
  ) async throws -> Self {
    func needs(_ part: Part, cursor: String?) -> Bool {
      if let failed = previous?.incomplete { return failed == .both || failed == part }
      return previous == nil || cursor != nil
    }
    let readTimeline = hasText && needs(.timeline, cursor: previous?.segmentCursor)
    let readRecords = needs(.records, cursor: previous?.recordCursor)
    async let days = part(readTimeline, cursor: previous?.segmentCursor, timeline: true, read: timeline)
    async let hits = part(readRecords, cursor: previous?.recordCursor, read: records)
    let (a, b) = try await (days, hits)
    try Task.checkCancellation()
    // 断网时只有原文接口能明确确认这台电脑上的可读范围。其他连接错误仍撤下结果。
    let local = b.page.map { $0.offline == true } ?? previous?.offline ?? false
    if let error = a.error, !error.allowsIndependentResults, !local {
      throw error
    }
    if previous == nil, a.page == nil, b.page == nil, let error = a.error ?? b.error { throw error }
    let failed: Part? = switch (a.error, b.error) {
    case (.some, .some): .both
    case (.some, nil): .timeline
    case (nil, .some): .records
    case (nil, nil): nil
    }
    return Self(timeline: a.page, records: b.page, incomplete: failed)
  }

  private static func part<T>(_ needed: Bool, cursor: String?, timeline: Bool = false,
                              read: (String?) async throws -> T) async throws -> (page: T?, error: HubError?) {
    guard needed else { return (nil, nil) }
    do { return (try await read(cursor), nil) }
    catch let error as HubError where error.allowsIndependentResults || (timeline && error.status == 0 && error.reason == .unreachable) {
      return (nil, error)
    }
    catch RemoteDeviceSession.Failure.unavailable where timeline {
      return (nil, HubError(networkCode: .notConnectedToInternet))
    }
    catch RelayMailboxError.transportError where timeline {
      return (nil, HubError(networkCode: .notConnectedToInternet))
    }
  }

  static func segmentPage(_ text: String, filter: TimelineSearchReading.Filter, cursor: String?,
                          using dataSource: any ViewerDataSource) async throws -> HubAPI.TimelineResult {
    let calendar = Calendar.current
    // 后台按使用日翻页，和本机日期最多差一天，所以两头各多取一天，再按本机日期筛。
    let newest = filter.days.flatMap { calendar.date(byAdding: .day, value: 2, to: $0.upperBound) }.map { TimelineDay.key($0) }
    let oldest = filter.days.flatMap { calendar.date(byAdding: .day, value: -1, to: $0.lowerBound) }.map { TimelineDay.key($0) }
    var before = cursor ?? newest
    while true {
      let page = try await dataSource.timeline(query: text, before: before)
      try Task.checkCancellation()
      guard filter.isActive else { return page }
      let days = page.days.compactMap { day -> HubAPI.TimelineResult.Day? in
        let items = day.items.filter { filter.matches($0, calendar: calendar) }
        return items.isEmpty ? nil : .init(date: day.date, items: items)
      }
      let reachedOldest = oldest.flatMap { oldest in page.days.last.map { $0.date < oldest } } == true
      let next = reachedOldest || page.nextCursor == before ? nil : page.nextCursor
      guard days.isEmpty, let next else { return .init(days: days, nextCursor: next) }
      before = next
    }
  }

  static func localSyncPage(_ text: String, filter: TimelineSearchReading.Filter,
                            using dataSource: any ViewerDataSource) async throws -> RecordPage? {
    guard filter.project == nil else { return nil }
    return try await dataSource.localSyncSearch(recordQuery(text, filter: filter))
  }

  private static func recordQuery(_ text: String, filter: TimelineSearchReading.Filter) -> HubAPI.RecordQuery {
    var query = HubAPI.RecordQuery()
    filter.apply(to: &query)
    query.q = text.isEmpty ? nil : text
    query.limit = 50
    query.body = true
    query.includeSyncPreviews = filter.project == nil
    return query
  }

  static func recordPage(_ text: String, filter: TimelineSearchReading.Filter, cursor: String?,
                         using dataSource: any ViewerDataSource) async throws -> RecordPage {
    let query = recordQuery(text, filter: filter)
    var offline: Bool?
    let page = try await projectPage(filter.project, cursor: cursor, using: dataSource,
                                      record: { ($0.id, $0.start, $0.corrects) }) { cursor in
      let page = try await dataSource.records(query, cursor: cursor)
      if page.offline == true { offline = true }
      return (page.records, page.nextCursor)
    }
    return RecordPage(records: page.rows, nextCursor: page.nextCursor, offline: offline)
  }

  static func quoteMarkPage(project: String?, cursor: String?, using dataSource: any ViewerDataSource,
                            read: (String?) async throws -> QuoteMarkPage) async throws -> QuoteMarkPage {
    let page = try await projectPage(project, cursor: cursor, using: dataSource,
                                     record: { ($0.recordId, $0.record.start, nil) }) { cursor in
      let page = try await read(cursor)
      return (page.marks, page.nextCursor)
    }
    return QuoteMarkPage(marks: page.rows, nextCursor: page.nextCursor)
  }

  private static func projectPage<Row>(_ project: String?, cursor: String?, using dataSource: any ViewerDataSource,
                                       record: (Row) -> (id: String, start: Date, corrects: String?),
                                       read: (String?) async throws -> (rows: [Row], nextCursor: String?))
    async throws -> (rows: [Row], nextCursor: String?) {
    let calendar = Calendar.current
    var before = cursor
    var membersByDay: [Date: Set<String>] = [:]
    var originalStarts: [String: Date] = [:]
    while true {
      let page = try await read(before)
      try Task.checkCancellation()
      guard let project else { return page }
      var matches: [Row] = []
      for row in page.rows {
        let info = record(row)
        let originalID = info.corrects ?? info.id
        // 手写修正可能隔天才写，归属仍以原始记录那天为准。
        if let corrects = info.corrects, originalStarts[corrects] == nil {
          do { originalStarts[corrects] = try await dataSource.record(corrects).record.start }
          catch let error as HubError where error.status == 404 {}
          try Task.checkCancellation()
        }
        let day = calendar.startOfDay(for: originalStarts[originalID] ?? info.start)
        if membersByDay[day] == nil {
          let groups = try await dataSource.segments(day).segments
          try Task.checkCancellation()
          membersByDay[day] = Set(groups.lazy.filter { $0.thread?.projectId == project }.flatMap(\.recordIds))
        }
        if membersByDay[day]?.contains(originalID) == true { matches.append(row) }
      }
      let next = page.nextCursor == before ? nil : page.nextCursor
      guard matches.isEmpty, let next else { return (matches, next) }
      before = next
    }
  }

  func includingLocal(_ local: RecordPage?) -> TimelineSearchBatch {
    guard let local, records?.offline != true else { return self }
    let formal = records?.records ?? []
    let ids = Set(formal.map(\.id))
    let previews = local.records.filter { $0.syncPreview && !ids.contains($0.id) }
    guard !previews.isEmpty else { return self }
    let merged = (formal + previews).sorted { ($0.start, $0.id) > ($1.start, $1.id) }
    return .init(timeline: timeline, records: .init(records: merged, nextCursor: records?.nextCursor,
                                                  offline: records == nil ? local.offline : records?.offline),
                 incomplete: incomplete)
  }

  func appending(to previous: TimelineSearchReading.Results?, query: String, filter: TimelineSearchReading.Filter,
                 revision: Int, refresh: Int, binding: HubBinding.Route, labeledDays: Set<String>) -> TimelineSearchReading.Results {
    let priorSegments = previous?.segments ?? []
    let priorRecords = previous?.records ?? []
    let knownDays = Set(priorSegments.map(\.date)), knownRecords = Set(priorRecords.map(\.id))
    let incoming = records?.records ?? []
    let canonical = Dictionary(incoming.filter { !$0.syncPreview }.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let refreshed = priorRecords.map { $0.syncPreview ? canonical[$0.id] ?? $0 : $0 }
    return .init(filter: filter, query: query, revision: revision, refresh: refresh, binding: binding,
                 segments: priorSegments + (timeline?.days ?? []).filter { !knownDays.contains($0.date) },
                 labeledProjectDays: labeledDays, records: refreshed + incoming.filter { !knownRecords.contains($0.id) },
                 segmentCursor: timeline == nil ? previous?.segmentCursor : timeline?.nextCursor,
                 recordCursor: records == nil ? previous?.recordCursor : records?.nextCursor, incomplete: incomplete,
                 offline: records.map { $0.offline == true } ?? previous?.offline ?? false)
  }
}
