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
    async let days = part(readTimeline, cursor: previous?.segmentCursor, read: timeline)
    async let hits = part(readRecords, cursor: previous?.recordCursor, read: records)
    let (a, b) = try await (days, hits)
    try Task.checkCancellation()
    if previous == nil, a.page == nil, b.page == nil, let error = a.error ?? b.error { throw error }
    let failed: Part? = switch (a.error, b.error) {
    case (.some, .some): .both
    case (.some, nil): .timeline
    case (nil, .some): .records
    case (nil, nil): nil
    }
    return Self(timeline: a.page, records: b.page, incomplete: failed)
  }

  private static func part<T>(_ needed: Bool, cursor: String?, read: (String?) async throws -> T) async throws -> (page: T?, error: HubError?) {
    guard needed else { return (nil, nil) }
    do { return (try await read(cursor), nil) }
    catch let error as HubError where error.allowsIndependentResults {
      return (nil, error)
    }
  }

  func appending(to previous: TimelineSearchReading.Results?, query: String, filter: TimelineSearchReading.Filter,
                 revision: Int, refresh: Int, binding: HubBinding.Route, labeledDays: Set<String>) -> TimelineSearchReading.Results {
    let priorSegments = previous?.segments ?? []
    let priorRecords = previous?.records ?? []
    let knownDays = Set(priorSegments.map(\.date)), knownRecords = Set(priorRecords.map(\.id))
    return .init(filter: filter, query: query, revision: revision, refresh: refresh, binding: binding,
                 segments: priorSegments + (timeline?.days ?? []).filter { !knownDays.contains($0.date) },
                 labeledProjectDays: labeledDays, records: priorRecords + (records?.records ?? []).filter { !knownRecords.contains($0.id) },
                 segmentCursor: timeline == nil ? previous?.segmentCursor : timeline?.nextCursor,
                 recordCursor: records == nil ? previous?.recordCursor : records?.nextCursor, incomplete: incomplete)
  }
}
