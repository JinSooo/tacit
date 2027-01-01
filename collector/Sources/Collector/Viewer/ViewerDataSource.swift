import Foundation
import CollectorCore
import AudioStore

struct ActiveDaysResult: Equatable, Sendable {
  let dates: Set<String>
  let authoritative: Bool
}

struct ProjectEvidence: Decodable, Identifiable, Sendable {
  struct Result: Decodable { let records: [ProjectEvidence] }
  let id: String
  let source: String
  let tStart: String
}

/// 查看窗口与桌面小组件的统一读数据源抽象。
/// 写操作及管理接口由 HubAPI 复用 AdaptiveViewerDataSource 的设备会话。
protocol ViewerDataSource: Sendable {
  func diary(_ day: Date) async throws -> DayDiary?
  func readingDiary(_ day: Date) async throws -> DayDiary?
  func projects() async throws -> [Project]
  func project(_ id: String, level: String) async throws -> EntityDetail
  func projectContext(_ id: String) async throws -> [HubThread]
  func projectEvidence(_ project: String) async throws -> [ProjectEvidence]
  func projectEvidenceRecord(_ id: String, project: String) async throws -> RecordDetail
  func decisionHistory(_ request: DecisionHistoryRequest) async throws -> DecisionHistoryResponse
  func thread(_ id: String, level: String) async throws -> EntityDetail
  func timeline(projectId: String?, threadId: String?, query: String?, before: String?) async throws -> HubAPI.TimelineResult
  func timelineLocation(record id: String) async throws -> HubAPI.TimelineLocation
  func timelineDay(for record: HistoryRecord) async throws -> Date
  func recordSources(from: String, to: String) async throws -> [String]
  func records(_ query: HubAPI.RecordQuery, cursor: String?) async throws -> RecordPage
  func localSyncSearch(_ query: HubAPI.RecordQuery) async throws -> RecordPage?
  func day(_ day: Date) async throws -> [HistoryRecord]
  func record(_ id: String) async throws -> RecordDetail
  func recordsByIDs(_ ids: [String]) async throws -> [HistoryRecord]
  func missingRecords(_ ids: [String], from available: [HistoryRecord]) async throws -> [HistoryRecord]
  func segments(_ day: Date, device: String?) async throws -> (segments: [HistorySegment], conversations: [ConversationRef])
  func conversation(_ recordID: String) async throws -> ConversationDetail
  func activeDays(inMonth month: String, bypassCache: Bool) async throws -> ActiveDaysResult
  func cachedActiveDays(inMonth month: String) -> Set<String>
}

extension ViewerDataSource {
  func readingDiary(_ day: Date) async throws -> DayDiary? { try await diary(day) }
  func localSyncSearch(_ query: HubAPI.RecordQuery) async throws -> RecordPage? { nil }
  func recordSources(from: String, to: String) async throws -> [String] { [] }
  func decisionHistory(_ request: DecisionHistoryRequest) async throws -> DecisionHistoryResponse {
    DecisionHistoryResponse(factIds: [], history: nil, record: nil)
  }

  func projectEvidence(_ project: String) async throws -> [ProjectEvidence] { [] }

  func projectEvidenceRecord(_ id: String, project: String) async throws -> RecordDetail {
    throw HubError(message: L10n.recordNotFound, status: 404)
  }

  func timeline(projectId: String? = nil, threadId: String? = nil, query: String? = nil, before: String? = nil) async throws -> HubAPI.TimelineResult {
    try await timeline(projectId: projectId, threadId: threadId, query: query, before: before)
  }

  func segments(_ day: Date) async throws -> (segments: [HistorySegment], conversations: [ConversationRef]) {
    try await segments(day, device: nil)
  }

  func activeDays(inMonth month: String) async throws -> ActiveDaysResult {
    try await activeDays(inMonth: month, bypassCache: false)
  }

  func cachedActiveDays(inMonth month: String) -> Set<String> { [] }

  func timelineDay(for record: HistoryRecord) async throws -> Date {
    Calendar.current.startOfDay(for: record.start)
  }
}

// MARK: - HTTP 读路径实现

final class HTTPViewerDataSource: ViewerDataSource, @unchecked Sendable {
  let api: HubAPI
  private let calendar: Calendar
  private let clock: @Sendable () -> Date

  init(api: HubAPI, calendar: Calendar = .autoupdatingCurrent, clock: @escaping @Sendable () -> Date = { Date() }) {
    self.api = api
    self.calendar = calendar
    self.clock = clock
  }

  func diary(_ day: Date) async throws -> DayDiary? {
    let local = LocalTimelineDay(day, calendar: calendar)
    let diaries = try await readCanonicalDays(covering: local, read: api.canonicalDiary)
    return local.project(diaries, now: clock())
  }
  func projects() async throws -> [Project] { try await api.projects() }
  func project(_ id: String, level: String) async throws -> EntityDetail { try await api.project(id, level: level) }
  func projectContext(_ id: String) async throws -> [HubThread] { try await api.projectContext(id) }
  func projectEvidence(_ project: String) async throws -> [ProjectEvidence] { try await api.projectEvidence(project) }
  func projectEvidenceRecord(_ id: String, project: String) async throws -> RecordDetail {
    try await api.projectEvidenceRecord(id, project: project)
  }
  func decisionHistory(_ request: DecisionHistoryRequest) async throws -> DecisionHistoryResponse {
    try await api.decisionHistory(request)
  }
  func thread(_ id: String, level: String) async throws -> EntityDetail { try await api.thread(id, level: level) }
  func timeline(projectId: String?, threadId: String?, query: String?, before: String?) async throws -> HubAPI.TimelineResult {
    try await api.timeline(projectId: projectId, threadId: threadId, query: query, before: before)
  }
  func timelineLocation(record id: String) async throws -> HubAPI.TimelineLocation { try await api.timelineLocation(record: id) }
  func timelineDay(for record: HistoryRecord) async throws -> Date {
    try await timelineDayForRecord(record, calendar: calendar, locate: { try await self.timelineLocation(record: record.id) },
                                   canonicalDiary: api.canonicalDiary, original: api.record)
  }
  func recordSources(from: String, to: String) async throws -> [String] {
    try await api.get(RecordSources.self, "/v1/records/sources", ["from": from, "to": to]).sources
  }
  func records(_ query: HubAPI.RecordQuery, cursor: String?) async throws -> RecordPage { try await api.records(query, cursor: cursor) }
  func day(_ day: Date) async throws -> [HistoryRecord] { try await api.day(day, calendar: calendar) }
  func record(_ id: String) async throws -> RecordDetail { try await api.record(id) }
  func recordsByIDs(_ ids: [String]) async throws -> [HistoryRecord] { try await api.missingRecords(ids, from: []) }
  func missingRecords(_ ids: [String], from available: [HistoryRecord]) async throws -> [HistoryRecord] {
    try await api.missingRecords(ids, from: available)
  }
  func segments(_ day: Date, device: String?) async throws -> (segments: [HistorySegment], conversations: [ConversationRef]) {
    try await api.segments(day, device: device, calendar: calendar)
  }
  func conversation(_ recordID: String) async throws -> ConversationDetail { try await api.conversation(recordID) }
  /// The active-date index identifies candidate snapshots, including saved
  /// days near a month boundary. No raw text is needed for calendar markers.
  func activeCanonicalDiaries(in range: ClosedRange<String>) async throws -> [DayDiary] {
    let firstMonth = String(range.lowerBound.prefix(7))
    let lastMonth = String(range.upperBound.prefix(7))
    var months = [firstMonth]
    if firstMonth != lastMonth {
      let firstDate = TimelineDay.date(range.lowerBound, calendar: calendar)!
      let nextMonth = TimelineCalendar.Month(containing: firstDate, calendar: calendar)
        .shifted(byMonths: 1, calendar: calendar).key
      if nextMonth < lastMonth { months.append(nextMonth) }
      months.append(lastMonth)
    }
    var keys = Set<String>()
    for month in months {
      keys.formUnion(try await api.activeDays(inMonth: month).dates.filter { range.contains($0) })
    }
    var diaries: [DayDiary] = []
    for key in keys.sorted() {
      if let diary = try await api.savedDiary(key) { diaries.append(diary) }
    }
    return diaries
  }

  func activeDays(inMonth month: String, bypassCache: Bool) async throws -> ActiveDaysResult {
    guard let local = ViewerLocalMonth(month, calendar: calendar) else {
      throw HubError(status: 400, kind: .badResponse)
    }
    let diaries = try await activeCanonicalDiaries(in: local.canonicalRange)
    let markers = local.activeDates(in: diaries, now: clock())
    return try await local.recordDates(using: self, alreadyActive: markers)
  }
}

// MARK: - 下推缓存 + 设备协议按需读路径实现

final class CachedViewerDataSource: ViewerDataSource, @unchecked Sendable {
  let sync: ProjectionSync
  private let httpFallback: HTTPViewerDataSource?
  private func privateReadAllowed() async -> Bool {
    guard includePrivate else { return false }
    return await sync.canReadPrivate()
  }

  private let includePrivate: Bool
  private let calendar: Calendar
  private let clock: @Sendable () -> Date

  init(
    sync: ProjectionSync,
    httpFallback: HTTPViewerDataSource? = nil,
    includePrivate: Bool = true,
    calendar: Calendar = .autoupdatingCurrent,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.sync = sync
    self.httpFallback = httpFallback
    self.includePrivate = includePrivate
    self.calendar = calendar
    self.clock = clock
  }

  private func ensureReady() async throws {
    try await sync.ensureInitialSync()
  }

  // The Hub batches today's day pushes. Until the projection catches up, re-read only
  // the day this Mac just wrote. Keep identifiers in this binding, never a second copy of the text.
  private let noteLock = NSLock()
  private var pendingNotes: [String: Date] = [:]

  fileprivate func acceptedNote(id: String, at start: Date) {
    guard httpFallback != nil else { return }
    noteLock.withLock {
      let now = clock()
      pendingNotes = pendingNotes.filter { calendar.isDate($0.value, inSameDayAs: now) }
      if calendar.isDate(start, inSameDayAs: now) { pendingNotes[id] = start }
    }
  }

  private func noteIDs(in diary: DayDiary) -> Set<String> {
    var ids = Set((diary.drafts ?? []).flatMap(\.recordIds))
    for item in diary.detail?.items ?? [] { ids.formUnion(item.recordIds ?? []) }
    return ids
  }

  private func notesAwaitingProjection(in day: LocalTimelineDay, cached: [DayDiary]) -> Set<String> {
    noteLock.withLock {
      guard !pendingNotes.isEmpty else { return [] }
      for diary in cached {
        for id in noteIDs(in: diary) { pendingNotes[id] = nil }
      }
      return Set(pendingNotes.compactMap { id, start in
        day.interval.start <= start && start < day.interval.end ? id : nil
      })
    }
  }

  private func retentionCutoffDayKey() -> String {
    let today = clock()
    let key = (try? sync.cache.canonicalToday(at: today)) ?? TimelineDay.key(today, calendar: calendar)
    return LocalTimelineDay.shift(canonicalKey: key, byDays: -(sync.cache.policy.dayRetentionDays - 1)) ?? key
  }

  fileprivate func canonicalDiary(_ key: String) async throws -> DayDiary? {
    if let entity = try sync.cache.get(kind: .day, id: key) {
      let diary = try HubAPI.decodeDiary(entity.payloadData)
      guard diary.date == key else { throw HubError(status: 0, kind: .badResponse) }
      return diary
    }
    if key < retentionCutoffDayKey(), let httpFallback {
      return try await httpFallback.api.canonicalDiary(key)
    }
    return nil
  }

  func diary(_ day: Date) async throws -> DayDiary? {
    try await ensureReady()
    let local = LocalTimelineDay(day, calendar: calendar)
    let keys = local.candidateKeys
    let cached = try cachedDiaries(in: keys.first!...keys.last!)
    guard let httpFallback else { return local.project(cached, now: clock()) }
    let pending = notesAwaitingProjection(in: local, cached: cached)
    if !pending.isEmpty {
      // Re-read the authoritative day, including privacy checks. If a note was
      // withdrawn before the push, stop looking for it. A concurrent save isn't in this snapshot.
      let fresh = try await httpFallback.diary(day)
      let missing = pending.subtracting(fresh.map(noteIDs) ?? [])
      noteLock.withLock { for id in missing { pendingNotes[id] = nil } }
      return fresh
    }

    let cutoff = retentionCutoffDayKey()
    let byDate = Dictionary(cached.map { ($0.date, $0) }, uniquingKeysWith: { first, _ in first })
    let loaded = try await readCanonicalDays(covering: local) { key in
      if let diary = byDate[key] { return diary }
      return key < cutoff ? try await httpFallback.api.canonicalDiary(key) : nil
    }
    return local.project(loaded, now: clock())
  }

  /// Only the foreground timeline can ask the local admin service for private media.
  /// Keep those rows out of the shared projection, menu and widget snapshots.
  func readingDiary(_ day: Date) async throws -> DayDiary? {
    let cached = try await diary(day)
    guard let api = httpFallback?.api, let binding = api.currentBinding,
          let media = api.localMedia(on: binding), await privateReadAllowed() else { return cached }
    let ids = Set((cached?.drafts ?? []).filter { $0.item.isMediaGroup }.flatMap(\.recordIds))
    do {
      if try await media.matchesProjection(ids, on: day, calendar: calendar) { return cached }
      let local = LocalTimelineDay(day, calendar: calendar)
      let days = try await readCanonicalDays(covering: local) { key in
        guard media.isCurrent else { throw CancellationError() }
        return try await api.canonicalDiary(key, on: binding)
      }
      guard media.isCurrent else { throw CancellationError() }
      return local.project(days, now: clock())
    } catch is CancellationError { throw CancellationError() }
    catch {
      try Task.checkCancellation()
      guard media.isCurrent else { throw CancellationError() }
      return cached
    }
  }

  func projects() async throws -> [Project] {
    try await ensureReady()
    let decoder = HubJSON.decoder()
    let list = try sync.cache.list(kind: .project).map { try decoder.decode(Project.self, from: $0.payloadData) }
    // 与中枢 SQLite `ORDER BY p.last_ms DESC, p.id DESC` 保持一致（NULL 排在最后）。
    return list.sorted { a, b in
      switch (a.lastMs, b.lastMs) {
      case let (la?, lb?) where la != lb: return la > lb
      case (_?, nil): return true
      case (nil, _?): return false
      default: return a.id > b.id
      }
    }
  }

  func project(_ id: String, level: String) async throws -> EntityDetail {
    if level == "evidence" {
      guard let httpFallback else { throw HubError.needsLocalHub }
      return try await httpFallback.project(id, level: level)
    }
    try await ensureReady()
    guard let entity = try sync.cache.get(kind: .project, id: id) else {
      throw HubError(message: L10n.contentNotFound, status: 404)
    }
    return try HubJSON.decoder().decode(EntityDetail.self, from: entity.payloadData)
  }

  func projectContext(_ id: String) async throws -> [HubThread] {
    try await ensureReady()
    if let entity = try sync.cache.get(kind: .projectContext, id: id) {
      struct ContextWire: Decodable { let threads: [HubThread] }
      return try HubJSON.decoder().decode(ContextWire.self, from: entity.payloadData).threads
    }
    if try sync.cache.get(kind: .project, id: id) != nil {
      return []
    }
    throw HubError(message: L10n.contentNotFound, status: 404)
  }

  func projectEvidence(_ project: String) async throws -> [ProjectEvidence] {
    let payload = try await sync.projectEvidence(project)
    return try HubJSON.decoder().decode(ProjectEvidence.Result.self, from: payload.bodyData).records
  }

  func decisionHistory(_ request: DecisionHistoryRequest) async throws -> DecisionHistoryResponse {
    let payload = try await sync.decisionHistory(thread: request.thread, fact: request.fact,
                                                  record: request.record, offset: request.offset)
    return try HubJSON.decoder().decode(DecisionHistoryResponse.self, from: payload.bodyData)
  }

  func thread(_ id: String, level: String) async throws -> EntityDetail {
    if level == "evidence" {
      guard let httpFallback else { throw HubError.needsLocalHub }
      // 下推 thread 不含全部关联的 frame_records 依据列表，evidence 层沿用 HTTP。
      return try await httpFallback.thread(id, level: level)
    }
    try await ensureReady()
    if let entity = try sync.cache.get(kind: .thread, id: id) {
      return try HubJSON.decoder().decode(EntityDetail.self, from: entity.payloadData)
    }
    // 超过 30 天的已归档事项已从本地缓存清理，按需退回 HTTP。
    if let httpFallback {
      return try await httpFallback.thread(id, level: level)
    }
    throw HubError(message: L10n.contentNotFound, status: 404)
  }

  func timeline(projectId: String?, threadId: String?, query: String?, before: String?) async throws -> HubAPI.TimelineResult {
    if let query {
      return try await remoteTimeline(projectId: nil, threadId: nil, query: query, before: before, limit: nil)
    }
    try await ensureReady()
    let pageLimit = 15
    let cutoffKey = retentionCutoffDayKey()
    if let before, before <= cutoffKey {
      return try await remoteTimeline(projectId: projectId, threadId: threadId, query: nil, before: before, limit: pageLimit)
    }

    let decoder = HubJSON.decoder()
    let cachedDays = try sync.cache.list(kind: .day).reversed()
    var matched: [HubAPI.TimelineResult.Day] = []
    var hasMoreInCache = false

    for entity in cachedDays {
      if let before, entity.id >= before { continue }
      let diary = try decoder.decode(DayDiary.self, from: entity.payloadData)
      guard let rawItems = diary.detail?.items else { continue }
      let filtered = rawItems.filter { item in
        guard item.recordIds != nil else { return false }
        if let projectId { return item.projectId == projectId }
        if let threadId { return item.threadId == threadId }
        return false
      }
      guard !filtered.isEmpty else { continue }
      if matched.count == pageLimit {
        hasMoreInCache = true
        break
      }
      // 与 hub/src/timeline.ts 一致：按 t_start 降序、id 升序排列。
      let sorted = filtered.sorted { a, b in
        let ta = ViewerTime.parse(a.tStart)?.timeIntervalSince1970 ?? 0
        let tb = ViewerTime.parse(b.tStart)?.timeIntervalSince1970 ?? 0
        if ta != tb { return ta > tb }
        return a.id < b.id
      }
      matched.append(HubAPI.TimelineResult.Day(date: diary.date, items: sorted))
    }

    if hasMoreInCache {
      return HubAPI.TimelineResult(days: matched, nextCursor: matched.last?.date)
    }

    // 检查 90 天窗口之外是否还有更早的日期；离线时优雅返回本地缓存结果。
    let olderBefore = before.map { min($0, cutoffKey) } ?? cutoffKey
    let remaining = matched.count == pageLimit ? 1 : (pageLimit - matched.count)
    do {
      let remote = try await remoteTimeline(projectId: projectId, threadId: threadId, query: nil, before: olderBefore, limit: remaining)
      if matched.count == pageLimit {
        return HubAPI.TimelineResult(days: matched, nextCursor: remote.days.isEmpty ? nil : matched.last?.date)
      }
      let seen = Set(matched.map(\.date))
      let combined = matched + remote.days.filter { !seen.contains($0.date) }
      return HubAPI.TimelineResult(days: combined, nextCursor: remote.nextCursor)
    } catch let error as DeviceClientError {
      if isRemovalOrForbidden(error) { throw error }
      return HubAPI.TimelineResult(days: matched, nextCursor: nil)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      return HubAPI.TimelineResult(days: matched, nextCursor: nil)
    }
  }

  func timelineLocation(record id: String) async throws -> HubAPI.TimelineLocation {
    let payload = try await sync.timelineLocate(recordID: id, includePrivate: await privateReadAllowed())
    return try HubJSON.decoder().decode(HubAPI.TimelineLocation.self, from: payload.bodyData)
  }

  func timelineDay(for record: HistoryRecord) async throws -> Date {
    try await ensureReady()
    return try await timelineDayForRecord(record, calendar: calendar, locate: { try await self.timelineLocation(record: record.id) },
                                          canonicalDiary: canonicalDiary, original: self.record)
  }

  func recordSources(from: String, to: String) async throws -> [String] {
    let payload = try await sync.recordSources(from: from, to: to, includePrivate: await privateReadAllowed())
    return try HubJSON.decoder().decode(RecordSources.self, from: payload.bodyData).sources
  }

  func localSyncSearch(_ query: HubAPI.RecordQuery) async throws -> RecordPage? {
    try await sync.localSyncSearch(query.deviceParameters(cursor: nil))
  }

  func records(_ query: HubAPI.RecordQuery, cursor: String?) async throws -> RecordPage {
    var params = query.deviceParameters(cursor: cursor)
    if query.includeSyncPreviews, cursor?.hasPrefix("offline.") == true,
       let local = try await sync.localSyncSearch(params) { return local }
    if await privateReadAllowed() { params["include_private"] = .bool(true) }

    // 开放区间（无上界）或覆盖当前时刻的查询不走 10 分钟 LRU，避免菜单栏和当天详细档滞后。
    let useCache: Bool
    if let to = query.to, let toDate = ViewerTime.parse(to), toDate < clock() {
      useCache = true
    } else {
      useCache = false
    }

    return try await sync.recordPage(params, useCache: useCache, includeSync: query.includeSyncPreviews)
  }

  func day(_ day: Date) async throws -> [HistoryRecord] {
    try await HubAPI.dayRecords(day, calendar: calendar, read: records)
  }

  func record(_ id: String) async throws -> RecordDetail {
    if let local = try await sync.localSyncRecord(id) { return try decodeRecord(id, local) }
    let result = try await sync.getRecords(ids: [id], includeCorrections: true, includePrivate: await privateReadAllowed())
    return try decodeRecord(id, result)
  }

  func projectEvidenceRecord(_ id: String, project: String) async throws -> RecordDetail {
    let result = try await sync.getRecords(ids: [id], includeCorrections: true, pendingProject: project)
    return try decodeRecord(id, result)
  }

  private func decodeRecord(_ id: String, _ result: RawRecordsGetResult) throws -> RecordDetail {
    guard let json = result.records[id] else {
      throw HubError(message: L10n.recordNotFound, status: 404)
    }
    if json.objectValue?["redacted_private"]?.boolValue == true {
      throw HubError(message: L10n.recordNotFound, status: 404)
    }
    let data = try JSONEncoder().encode(json)
    return try HubJSON.decoder().decode(RecordDetail.self, from: data)
  }

  func recordsByIDs(_ ids: [String]) async throws -> [HistoryRecord] {
    let unique = Array(NSOrderedSet(array: ids).compactMap { $0 as? String })
    guard !unique.isEmpty else { return [] }
    let encoder = JSONEncoder()
    let decoder = HubJSON.decoder()
    var resolved: [HistoryRecord] = []
    var start = 0
    while start < unique.count {
      try Task.checkCancellation()
      let end = min(start + 50, unique.count)
      let chunk = Array(unique[start..<end])
      let batch = try await sync.getRecords(ids: chunk, includeCorrections: true, includePrivate: await privateReadAllowed())
      for id in chunk {
        guard let json = batch.records[id],
              json.objectValue?["redacted_private"]?.boolValue != true else { continue }
        let data = try encoder.encode(json)
        resolved.append(try decoder.decode(RecordDetail.self, from: data).listed)
      }
      start = end
    }
    return resolved
  }

  func missingRecords(_ ids: [String], from available: [HistoryRecord]) async throws -> [HistoryRecord] {
    let availableSet = Set(available.map(\.id))
    let needed = ids.filter { !availableSet.contains($0) }
    return try await recordsByIDs(needed)
  }

  func segments(_ day: Date, device: String?) async throws -> (segments: [HistorySegment], conversations: [ConversationRef]) {
    let bounds = ViewerTime.dayQuery(day, calendar: calendar)
    return try await sync.segmentPage(from: bounds.from, to: bounds.to, device: device, includePrivate: await privateReadAllowed())
  }

  func conversation(_ recordID: String) async throws -> ConversationDetail {
    let payload = try await sync.conversationDetail(recordID: recordID, includePrivate: await privateReadAllowed())
    return try HubJSON.decoder().decode(ConversationDetail.self, from: payload.bodyData)
  }

  private func cachedDiaries(in range: ClosedRange<String>) throws -> [DayDiary] {
    try sync.cache.list(kind: .day, in: range).reversed().compactMap { entity in
      guard let diary = try? HubAPI.decodeDiary(entity.payloadData), diary.date == entity.id else { return nil }
      return diary
    }
  }

  func cachedActiveDays(inMonth month: String) -> Set<String> {
    guard let local = ViewerLocalMonth(month, calendar: calendar),
          let diaries = try? cachedDiaries(in: local.canonicalRange) else { return [] }
    return local.activeDates(in: diaries, now: clock())
  }

  func activeDays(inMonth month: String, bypassCache: Bool) async throws -> ActiveDaysResult {
    try await ensureReady()
    let now = clock()
    let currentMonth = TimelineCalendar.Month(containing: now, calendar: calendar).key
    let useCache = !bypassCache && month < currentMonth
    guard let local = ViewerLocalMonth(month, calendar: calendar) else {
      throw HubError(status: 400, kind: .badResponse)
    }
    let range = local.canonicalRange
    var diaries = try cachedDiaries(in: range)
    var projected = local.activeDates(in: diaries, now: now)
    do {
      if let httpFallback {
        let cutoff = retentionCutoffDayKey()
        if range.lowerBound < cutoff, let priorDay = LocalTimelineDay.shift(canonicalKey: cutoff, byDays: -1) {
          let cachedKeys = Set(diaries.map(\.date))
          let historical = try await httpFallback.activeCanonicalDiaries(in: range.lowerBound...min(range.upperBound, priorDay))
          diaries += historical.filter { !cachedKeys.contains($0.date) }
          projected = local.activeDates(in: diaries, now: now)
        }
      }
      // The index groups raw records in the Hub's current zone. A saved
      // historical month may use different boundaries from that index.
      let todayKeys = LocalTimelineDay(now, calendar: calendar).candidateKeys
      let recent = try cachedDiaries(in: todayKeys.first!...todayKeys.last!)
      if local.hasShiftedDays(diaries) == true || local.hasShiftedDays(recent) != false {
        return try await local.recordDates(using: self, alreadyActive: projected)
      }
      let payload = try await sync.activeDays(month: month, includePrivate: await privateReadAllowed(), useCache: useCache)
      let decoded = try HubJSON.decoder().decode(ActiveDaysResponse.self, from: payload.bodyData)
      return ActiveDaysResult(dates: Set(decoded.dates).union(projected), authoritative: true)
    } catch let error as DeviceClientError {
      if isRemovalOrForbidden(error) { throw error }
      return ActiveDaysResult(dates: projected, authoritative: false)
    } catch let error as HubError where error.status == 401 || error.status == 403 {
      throw error
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      return ActiveDaysResult(dates: projected, authoritative: false)
    }
  }

  // MARK: - 内部辅助

  private func remoteTimeline(
    projectId: String?,
    threadId: String?,
    query: String?,
    before: String?,
    limit: Int?
  ) async throws -> HubAPI.TimelineResult {
    var params: [String: DeviceJSON] = [:]
    if let projectId { params["project_id"] = .string(projectId) }
    if let threadId { params["thread_id"] = .string(threadId) }
    if let query { params["q"] = .string(query) }
    if let before { params["before"] = .string(before) }
    if let limit { params["limit"] = .int(Int64(limit)) }
    let payload = try await sync.timelineQuery(params)
    return try HubJSON.decoder().decode(HubAPI.TimelineResult.self, from: payload.bodyData)
  }

  private func isRemovalOrForbidden(_ error: DeviceClientError) -> Bool {
    if case .deviceRemoved = error { return true }
    if case .operationError(_, 403, _) = error { return true }
    if case .plaintextError(403, _) = error { return true }
    return false
  }
}

// MARK: - 自适应数据源路由器与同步生命周期

/// Routes the viewer through the active binding. The local route can also use legacy HTTP.
final class AdaptiveViewerDataSource: ViewerDataSource, @unchecked Sendable {
  struct Session: Sendable {
    let id: UUID
    let route: HubBinding.Route
    let localLink: LocalDeviceLink?
    let remoteLink: RemoteDeviceLink?
    let origin: URL
    let credentialRevision: UUID?
    let sync: ProjectionSync
    let cached: CachedViewerDataSource
  }

  typealias SessionFactory = @Sendable (
    LocalDeviceLink,
    URL,
    @escaping @Sendable (ProjectionWipeReason) async -> Void,
    @escaping @Sendable (ProjectionSyncResult) async -> Void
  ) throws -> ProjectionSync

  let http: HTTPViewerDataSource
  private let files: LocalDeviceLink.Files
  private let remoteAccess: RemoteDeviceAccess
  private let widgetSnapshotURL: URL?
  private let remoteSessionFactory: @Sendable (HubBinding.Route, RemoteDeviceLink, URL,
    @escaping @Sendable (ProjectionWipeReason) async -> Void,
    @escaping @Sendable (ProjectionSyncResult) async -> Void) throws -> ProjectionSync
  private let onBindingChanged: (@Sendable () async -> Void)?
  private let originProvider: @Sendable () -> URL
  private let sessionFactory: SessionFactory
  private let calendar: Calendar
  private let clock: @Sendable () -> Date
  private let onUpdateCallback: (@Sendable (ProjectionSyncResult) async -> Void)?
  private let onWipeCallback: (@Sendable (ProjectionWipeReason) async -> Void)?

  private let bindingQueue = DispatchQueue(label: "tacit.viewer-binding", qos: .utility)
  private let displayLock = NSLock()
  private let refreshGate = NSLock()
  private var refreshQueued = false // Protected by refreshGate.
  private var displayedSync: ProjectionSync?
  private var displayedCached: CachedViewerDataSource?
  private var active: Session?
  private var lastRoute: HubBinding.Route?
  private var bindingReady = false
  private var bindingTransition: Task<Void, Never>?
  private var foreground = false // Protected by displayLock.
  private var disabledReason: ProjectionWipeReason?
  private var disabledCredentialRevision: UUID?
  private var remoteCacheNeedsDiscard = false
  private var clearingLocalCache = false

  var isUsingCache: Bool { activeSync != nil }

  var activeSync: ProjectionSync? { displayLock.withLock { displayedSync } }

  private func publishSync() {
    displayLock.withLock {
      let ready = disabledReason == nil && bindingReady
      displayedSync = ready ? active?.sync : nil
      displayedCached = ready ? active?.cached : nil
    }
  }

  private func onBindingQueue<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T {
    await withCheckedContinuation { continuation in
      bindingQueue.async { continuation.resume(returning: work()) }
    }
  }

  init(
    http: HTTPViewerDataSource,
    dataDir: URL,
    originProvider: @escaping @Sendable () -> URL,
    widgetSnapshotURL: URL? = nil,
    files: LocalDeviceLink.Files? = nil,
    keys: LocalDeviceLink.Keys = .keychain,
    cacheKeyProvider: any ProjectionCacheKeyProvider = KeychainProjectionCacheKeyProvider(),
    urlSession: URLSession? = nil,
    foregroundPollInterval: TimeInterval = ProjectionSync.defaultForegroundPollInterval,
    backgroundPollInterval: TimeInterval = ProjectionSync.defaultBackgroundPollInterval,
    calendar: Calendar = .autoupdatingCurrent,
    clock: @escaping @Sendable () -> Date = { Date() },
    onUpdate: (@Sendable (ProjectionSyncResult) async -> Void)? = nil,
    onWipe: (@Sendable (ProjectionWipeReason) async -> Void)? = nil,
    remoteAccess: RemoteDeviceAccess? = nil,
    remoteTransport: RemoteDeviceAccess.TransportFactory? = nil,
    onBindingChanged: (@Sendable () async -> Void)? = nil,
    sessionFactory: SessionFactory? = nil
  ) {
    self.http = http
    let access = remoteAccess ?? RemoteDeviceAccess(dataDirectory: dataDir)
    self.remoteAccess = access
    self.widgetSnapshotURL = widgetSnapshotURL
    self.onBindingChanged = onBindingChanged
    let resolvedFiles = files ?? LocalDeviceLink.Files(directory: dataDir)
    self.files = resolvedFiles
    self.originProvider = originProvider
    self.calendar = calendar
    self.clock = clock
    self.onUpdateCallback = onUpdate
    self.onWipeCallback = onWipe
    let makeSync: @Sendable (DeviceClient, URL, RemoteDeviceSession?,
      @escaping @Sendable (ProjectionWipeReason) async -> Void,
      @escaping @Sendable (ProjectionSyncResult) async -> Void) throws -> ProjectionSync = { client, origin, remote, wipe, update in
      let eventStream: (any ProjectionEventStream)?
      if let remote {
        eventStream = remoteTransport == nil ? RemoteProjectionEventStream(deviceSession: remote, session: urlSession) : nil
      } else {
        eventStream = try URLSessionProjectionEventStream(origin: origin, session: urlSession)
      }
      let cache = try ProjectionCache(dataDirectory: dataDir, widgetSnapshotURL: widgetSnapshotURL,
                                      keyProvider: cacheKeyProvider, openImmediately: false, clock: clock, calendar: calendar)
      let pending: (@Sendable () throws -> [[String: DeviceJSON]])?
      if remote != nil {
        let route = try access.route()
        guard let identity = route.remote else { throw HubBinding.Failure.changed }
        let id = try RemoteDeviceLink.read(from: dataDir, identity: identity).device_id
        pending = {
          guard try access.route() == route, try RemoteDeviceLink.read(from: dataDir, identity: identity).device_id == id
          else { throw HubBinding.Failure.changed }
          let directory = HubClient.outboxDirectory(in: dataDir, for: route)
          var rows: [[String: DeviceJSON]] = []
          if FileManager.default.fileExists(atPath: directory.appendingPathComponent("outbox").path) {
            rows = try OutboxStore(dataDirectory: directory, snapshot: true).snapshot(device: id)
          }
          let audioDir = dataDir.appendingPathComponent(identity.dir).appendingPathComponent("audio-generation-\(route.generation)")
          if let store = try? AudioStore.openExisting(dataDirectory: audioDir, allowLegacyKey: false),
             let conversations = try? store.conversations(readOnly: true) {
            rows += conversations.compactMap { try? store.pendingTranscript($0, device: id) }
          }
          return rows
        }
      } else { pending = nil }
      return ProjectionSync(client: client, cache: cache, eventStream: eventStream, deviceSession: remote,
                            pendingRecords: pending, foregroundPollInterval: foregroundPollInterval, backgroundPollInterval: backgroundPollInterval,
                            clock: clock, retireOnAccessLoss: remote != nil, onWipe: wipe, onUpdate: update)
    }
    self.sessionFactory = sessionFactory ?? { link, origin, wipe, update in
      guard let rawKey = try keys.read(.mac) else { throw LocalDeviceLink.Failure.keyUnavailable }
      let capturedRoute = try access.route()
      guard capturedRoute.remote == nil else { throw HubBinding.Failure.changed }
      let client = try DeviceClient(
        hubPublicKeyBase64URL: link.hub_pk, deviceID: link.device_id,
        keyStore: InMemoryDeviceKeyStore(rawRepresentation: rawKey),
        transport: DirectDeviceTransport(origin: origin, session: urlSession), clock: clock,
        validateRequest: { guard try access.route() == capturedRoute else { throw HubBinding.Failure.changed } }
      )
      return try makeSync(client, origin, nil, wipe, update)
    }
    self.remoteSessionFactory = { route, link, origin, wipe, update in
      let deviceSession = try access.session(for: route, link: link, transport: remoteTransport ?? {
        try DirectDeviceTransport(origin: $0, session: urlSession)
      })
      return try makeSync(deviceSession.client(), origin, deviceSession, wipe, update)
    }
  }

  /// Called at startup and when a local device is first registered.
  @discardableResult
  func activateIfLinked() async -> Bool {
    await onBindingQueue { [self] in
      defer { publishSync() }
      guard let route = refreshBindingLocked() else { return false }
      return activateLocked(route, forActions: false)
    }
  }

  /// The cutover must wait even when a periodic refresh was already queued.
  func refreshBindingAfterSwitch() async {
    _ = await activateIfLinked()
    let transition = await onBindingQueue { [self] in bindingTransition }
    await transition?.value
  }

  /// Observe a binding change even while the window is closed.
  func refreshBinding() async {
    // 定时刷新最多排一次：钥匙串慢时不在串行队列里越积越多。
    let skip = refreshGate.withLock { () -> Bool in
      if refreshQueued { return true }
      refreshQueued = true
      return false
    }
    if skip { return }
    await onBindingQueue { [self] in
      refreshGate.withLock { refreshQueued = false }
      defer { publishSync() }
      guard let route = refreshBindingLocked() else { return }
      if active != nil || route != .local { _ = activateLocked(route, forActions: false) }
    }
  }

  private func refreshBindingLocked() -> HubBinding.Route? {
    let observed = try? remoteAccess.route()
    if bindingReady, observed == lastRoute { return observed }

    let previous = active?.sync
    active = nil
    disabledReason = nil
    disabledCredentialRevision = nil
    publishSync()
    previous?.cache.retire()
    previous?.rawCache.retire()
    let pending = bindingTransition
    let changed = lastRoute != nil && observed != lastRoute
    lastRoute = observed
    bindingReady = false
    let cleared = observed.flatMap { route in
      try? ProjectionCache.prepareBinding(route, in: remoteAccess.dataDirectory, widgetSnapshotURL: widgetSnapshotURL)
    }
    if changed || cleared == true || previous != nil {
      bindingTransition = Task { [onBindingChanged] in
        await pending?.value
        await previous?.stop()
        await onBindingChanged?()
      }
    }
    bindingReady = cleared != nil
    return bindingReady ? observed : nil
  }

  private func activateLocked(_ route: HubBinding.Route, forActions: Bool) -> Bool {
    guard !clearingLocalCache else { return false }
    do {
      let localLink: LocalDeviceLink?
      let remoteLink: RemoteDeviceLink?
      let origin: URL
      let stamp: UUID?
      if remoteCacheNeedsDiscard { try discardRemoteCacheLocked() }
      if let identity = route.remote {
        do { stamp = try remoteAccess.credentialRevision(for: route) }
        catch RemoteDeviceAccess.Failure.frozen {
          if disabledReason != .deviceRemoved {
            try retireRemoteLocked(.deviceRemoved)
          }
          return false
        }
        if disabledReason == .deviceRemoved ||
            (disabledReason == .roleDowngraded && disabledCredentialRevision != stamp) {
          disabledReason = nil
          disabledCredentialRevision = nil
        }
        if disabledReason != nil { return false }
        if let active, active.credentialRevision != stamp {
          try retireRemoteLocked(.deviceRemoved)
          disabledReason = nil
        }
        localLink = nil
        let link = try RemoteDeviceLink.read(from: remoteAccess.dataDirectory, identity: identity)
        remoteLink = link
        origin = link.addresses.first ?? originProvider()
      } else {
        stamp = nil
        if disabledReason == .deviceRemoved || (!forActions && disabledReason != nil) { return false }
        guard let link = try files.collector() else { return false }
        localLink = link
        remoteLink = nil
        origin = originProvider()
      }
      if let current = active, current.localLink == localLink, current.remoteLink == remoteLink,
         current.origin == origin { return true }

      let id = UUID()
      let onWipe: @Sendable (ProjectionWipeReason) async -> Void = { [weak self] reason in
        await self?.handleWipe(reason, sessionID: id, route: route)
      }
      let onUpdate: @Sendable (ProjectionSyncResult) async -> Void = { [weak self] result in
        guard let self, await self.isCurrent(id, route: route) else { return }
        await self.onUpdateCallback?(result)
      }
      let newSync: ProjectionSync
      if let remoteLink {
        newSync = try remoteSessionFactory(route, remoteLink, origin, onWipe, onUpdate)
      } else if let localLink {
        newSync = try sessionFactory(localLink, origin, onWipe, onUpdate)
      } else {
        return false
      }
      let cached = CachedViewerDataSource(sync: newSync, httpFallback: route.remote == nil ? http : nil,
                                          includePrivate: true, calendar: calendar, clock: clock)
      let previous = active?.sync
      previous?.cache.retire()
      previous?.rawCache.retire()
      active = Session(id: id, route: route, localLink: localLink, remoteLink: remoteLink,
                       origin: origin, credentialRevision: stamp, sync: newSync, cached: cached)
      if disabledReason == nil {
        let pending = bindingTransition
        Task {
          await pending?.value
          await previous?.stop()
          let state: ProjectionSyncAppState = displayLock.withLock { foreground ? .foreground : .background }
          await newSync.setAppState(state)
          if await isCurrent(id, route: route) { await newSync.start() }
        }
      }
      return true
    } catch {
      return false
    }
  }

  private func isCurrent(_ id: UUID, route: HubBinding.Route) async -> Bool {
    await onBindingQueue { [self] in
      guard let active, active.id == id, (try? remoteAccess.route()) == route else { return false }
      if let stamp = active.credentialRevision {
        return (try? remoteAccess.credentialRevision(for: route)) == stamp
      }
      return true
    }
  }

  func setForeground(_ isForeground: Bool) {
    let sync = displayLock.withLock {
      foreground = isForeground
      return displayedSync
    }
    if let sync {
      Task { await sync.setAppState(isForeground ? .foreground : .background) }
    }
  }

  /// 锁屏、关窗时立即清空内存中的原文 LRU。
  func clearMemory() { activeSync?.rawCache.clear() }

  func reclaimableCacheBytes() async throws -> Int64 {
    let result = await onBindingQueue { [self] in
      Result { try ProjectionCache.reclaimableBytes(in: remoteAccess.dataDirectory, widgetSnapshotURL: widgetSnapshotURL) }
    }
    return try result.get()
  }

  func clearLocalCache(invalidate: @Sendable () async -> Void = {}) async throws -> Int64 {
    let (result, retired, started) = await onBindingQueue { [self] in
      guard !clearingLocalCache else {
        return (Result<Int64, Error>.failure(CancellationError()), nil as ProjectionSync?, false)
      }
      clearingLocalCache = true
      let before = Result {
        try ProjectionCache.reclaimableBytes(in: remoteAccess.dataDirectory, widgetSnapshotURL: widgetSnapshotURL)
      }
      let sync = active?.sync
      active = nil
      publishSync()
      sync?.rawCache.retire()
      let result = Result {
        defer { sync?.cache.retire() }
        let keptWatermarks = try sync?.cache.retireClearingSyncText() ?? false
        if !keptWatermarks { sync?.cache.retire() }
        let removed = try ProjectionCache.clearLocalCache(in: remoteAccess.dataDirectory, widgetSnapshotURL: widgetSnapshotURL,
                                                          keepDatabase: keptWatermarks)
        // Closing the last SQLite handle may already have removed its sidecars.
        let remaining = keptWatermarks ? try ProjectionCache.reclaimableBytes(in: remoteAccess.dataDirectory, widgetSnapshotURL: widgetSnapshotURL) : 0
        return max(removed, ((try? before.get()) ?? 0) - remaining)
      }
      return (result, sync, true)
    }
    guard started else { return try result.get() }
    await retired?.stop()
    await invalidate()

    // Rebind with a lazy empty cache. Only a successful pull creates the database again.
    let replacement = await onBindingQueue { [self] in
      clearingLocalCache = false
      defer { publishSync() }
      guard let route = refreshBindingLocked(), activateLocked(route, forActions: false) else { return nil as ProjectionSync? }
      return active?.sync
    }
    if let replacement { Task { _ = try? await replacement.ensureInitialSync() } }
    return try result.get()
  }

  /// 本地写操作完成后清空查询内存缓存并主动拉取最新投影。
  func notifyLocalWrite() {
    guard let sync = activeSync else { return }
    sync.rawCache.clear()
    Task { _ = try? await sync.pullToLatest() }
  }

  func stop() {
    clearMemory()
    bindingQueue.async { [self] in
      let sync = active?.sync
      active = nil
      publishSync()
      if let sync {
        sync.rawCache.retire()
        sync.cache.retire()
        Task { await sync.stop() }
      }
    }
  }

  private func retireRemoteLocked(_ reason: ProjectionWipeReason) throws {
    let rejected = active?.sync
    disabledCredentialRevision = active?.credentialRevision
    disabledReason = reason
    remoteCacheNeedsDiscard = true
    active = nil
    rejected?.rawCache.retire()
    rejected?.cache.retire()
    publishSync()
    let pending = bindingTransition
    bindingTransition = Task { [onWipeCallback] in
      await pending?.value
      await rejected?.stop()
      await onWipeCallback?(reason)
    }
    try discardRemoteCacheLocked()
  }

  private func discardRemoteCacheLocked() throws {
    try ProjectionCache.discardPersisted(in: remoteAccess.dataDirectory, widgetSnapshotURL: widgetSnapshotURL)
    remoteCacheNeedsDiscard = false
  }

  private func handleWipe(_ reason: ProjectionWipeReason, sessionID: UUID, route: HubBinding.Route) async {
    let (notify, transition) = await onBindingQueue { [self] in
      defer { publishSync() }
      guard active?.id == sessionID, (try? remoteAccess.route()) == route else { return (false, nil as Task<Void, Never>?) }
      switch reason {
      case .deviceRemoved, .roleDowngraded:
        if route.remote != nil {
          try? retireRemoteLocked(reason)
          return (false, bindingTransition)
        }
        disabledReason = reason
        if reason == .deviceRemoved {
          active = nil
          try? files.removeCollector()
        }
      case .hubChanged, .serverReset:
        break
      }
      return (true, nil)
    }
    await transition?.value
    if notify { await onWipeCallback?(reason) }
  }

  private func resolve(forActions: Bool = false, on expected: HubBinding.Route? = nil) async throws -> (HubBinding.Route, Session?) {
    let (route, session, transition, clearing) = await onBindingQueue { [self] in
      if clearingLocalCache { return (nil as HubBinding.Route?, nil as Session?, nil as Task<Void, Never>?, true) }
      defer { publishSync() }
      let route = refreshBindingLocked()
      var session: Session?
      if let route, active != nil || forActions || route != .local, activateLocked(route, forActions: forActions) {
        session = active
      }
      return (route, session, bindingTransition, false)
    }
    if clearing { throw CancellationError() }
    await transition?.value
    guard let route else { throw HubError.invalidBinding }
    if let expected, expected != route { throw CancellationError() }
    try check(route)
    return (route, session)
  }

  private func check(_ route: HubBinding.Route) throws {
    guard (try? remoteAccess.route()) == route else { throw CancellationError() }
  }

  func reloadSegmentDay(_ date: String, on binding: HubBinding.Route) async throws -> DayDiary? {
    let (route, session) = try await resolve(forActions: true, on: binding)
    guard let session else { return try await http.api.canonicalDiary(date, on: route) }
    do {
      _ = try await session.sync.pullToLatest()
      let diary = try await session.cached.canonicalDiary(date)
      try check(route)
      guard await isCurrent(session.id, route: route) else { throw CancellationError() }
      return diary
    } catch let error as DeviceClientError {
      throw Self.mapDeviceError(error)
    }
  }

  func sendAction(op: String, body: [String: DeviceJSON], timeout: TimeInterval?,
                  on expected: HubBinding.Route? = nil) async throws -> DeviceResponsePayload? {
    let (route, session) = try await resolve(forActions: true, on: expected)
    guard let session else {
      if route.remote != nil { throw HubError.remoteUnavailable }
      do {
        let unavailable: Result<Bool, Error> = await onBindingQueue { [self] in
          Result { try files.collector() == nil || disabledReason == .deviceRemoved }
        }
        if try unavailable.get() { return nil }
      } catch {
        throw HubError(message: L10n.unreadableDeviceConnection, status: 0, kind: .deviceLink)
      }
      throw HubError(message: L10n.deviceConnectionUnavailable, status: 0, kind: .deviceLink)
    }
    do {
      let reply: DeviceResponsePayload
      if op == "records.quote" || op == "records.agent-reads" || op.hasPrefix("quote-marks.") && op != "quote-marks.set" {
        reply = try await session.sync.liveRecordRead(op, body: body, timeout: timeout)
      } else {
        if body["expected_description"] != nil || body["expected_version_id"] != nil {
          guard try await session.sync.supportsWriteGuard() else {
            throw HubError(message: L10n.text(zh: "请先更新远端后台，再改写或删除。",
                                              en: "Update the remote service before editing or deleting."), status: 428)
          }
        }
        reply = try await session.sync.client.send(op: op, body: body, timeout: timeout)
      }
      if op == "records.create", body["source"] == .string("manual.note"),
         reply.body["accepted"] == .int(1) || reply.body["duplicates"] == .int(1),
         let id = body["id"]?.stringValue, let stamp = body["t_start"]?.stringValue,
         let start = ViewerTime.parse(stamp) {
        session.cached.acceptedNote(id: id, at: start)
      }
      if op == "records.create", body["source"] == .string("manual.correction"),
         reply.body["accepted"] == .int(1) || reply.body["duplicates"] == .int(1) || reply.status == 409,
         let originalID = body["corrects"]?.stringValue {
        await session.sync.recordWasCorrected(originalID)
      }
      if op == "segment.delete", let ids = body["record_ids"]?.arrayValue?.compactMap(\.stringValue) {
        session.sync.rawCache.evict(recordIDs: ids)
      }
      if op == "segment.correct" || op == "segment.delete" || (op == "wechat.chat-link.undo" && reply.status == 200) {
        _ = try? await session.sync.pullToLatest()
      }
      if op == "segment.exclude", let invalidation = reply.body["invalidation"],
         let push = try? RelayPushMessage.decode(from: JSONEncoder().encode(invalidation)) {
        // Apply the committed withdrawal before reloading the reader. A failed follow-up pull can retry normally.
        _ = try? await session.sync.handleRelayPush(push)
      }
      try check(route)
      guard await isCurrent(session.id, route: route) else { throw CancellationError() }
      return reply
    } catch let error as DeviceClientError {
      try check(route)
      switch error {
      case .deviceRemoved:
        do { try await session.sync.discardRemovedDevice() }
        catch {
          await session.sync.stop()
          session.sync.rawCache.clear()
          await handleWipe(.deviceRemoved, sessionID: session.id, route: route)
        }
        if route.remote == nil { return nil }
      default: break
      }
      throw Self.mapDeviceError(error)
    } catch RemoteDeviceAccess.Failure.frozen {
      throw HubError.remoteUnavailable
    }
  }

  private func discardRemoteSession(_ session: Session) async {
    do { try await session.sync.discardRemovedDevice() }
    catch { await handleWipe(.deviceRemoved, sessionID: session.id, route: session.route) }
  }

  private func route<T>(
    _ cacheOp: (CachedViewerDataSource) async throws -> T,
    fallback httpOp: (HTTPViewerDataSource) async throws -> T, requiresDirect: Bool = false
  ) async throws -> T {
    let (route, session) = try await resolve()
    func localFallback() async throws -> T {
      try check(route)
      guard route.remote == nil else { throw requiresDirect ? HubError.needsDirectHub : HubError.remoteUnavailable }
      let value = try await httpOp(http)
      try check(route)
      return value
    }
    guard let session else { return try await localFallback() }
    do {
      let value = try await cacheOp(session.cached)
      try check(route)
      guard await isCurrent(session.id, route: route) else { throw CancellationError() }
      return value
    } catch let error as DeviceClientError {
      try check(route)
      if route.remote != nil {
        switch error {
        case .deviceRemoved:
          await discardRemoteSession(session)
        case .transportError, .invalidKey, .keyStoreError:
          if requiresDirect { throw HubError.needsDirectHub }
        default: break
        }
        throw Self.mapDeviceError(error)
      }
      switch error {
      case .deviceRemoved:
        await handleWipe(.deviceRemoved, sessionID: session.id, route: route)
        return try await localFallback()
      case .operationError(_, 403, _):
        await handleWipe(.roleDowngraded, sessionID: session.id, route: route)
        return try await localFallback()
      default:
        if (try? session.sync.cache.cursor().epoch) == 0 { return try await localFallback() }
        throw Self.mapDeviceError(error)
      }
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as HubError {
      throw error
    } catch RemoteDeviceAccess.Failure.frozen {
      throw HubError.remoteUnavailable
    } catch {
      try check(route)
      if route.remote == nil, (try? session.sync.cache.cursor().epoch) == 0 {
        return try await localFallback()
      }
      throw error
    }
  }

  static func mapDeviceError(_ error: DeviceClientError) -> HubError {
    switch error {
    case .transportError(_, let code):
      return HubError(networkCode: code ?? .unknown)
    case .hubBusy(let message):
      return HubError(serviceMessage: message, status: 503)
    case .operationError(_, let status, let message), .plaintextError(let status, let message):
      return HubError(serviceMessage: message, status: status)
    case .envelopeTooLarge(let message):
      return HubError(serviceMessage: message, status: 413)
    case .deviceRemoved(let message):
      return HubError(serviceMessage: message, status: 401)
    default:
      return HubError(status: 0, kind: .badResponse)
    }
  }

  // MARK: - ViewerDataSource

  func diary(_ day: Date) async throws -> DayDiary? {
    try await route({ try await $0.diary(day) }, fallback: { try await $0.diary(day) })
  }

  func readingDiary(_ day: Date) async throws -> DayDiary? {
    try await route({ try await $0.readingDiary(day) }, fallback: { try await $0.diary(day) })
  }

  func projects() async throws -> [Project] {
    try await route({ try await $0.projects() }, fallback: { try await $0.projects() })
  }

  func project(_ id: String, level: String) async throws -> EntityDetail {
    try await route({ try await $0.project(id, level: level) }, fallback: { try await $0.project(id, level: level) })
  }

  func projectContext(_ id: String) async throws -> [HubThread] {
    try await route({ try await $0.projectContext(id) }, fallback: { try await $0.projectContext(id) })
  }

  func projectEvidence(_ project: String) async throws -> [ProjectEvidence] {
    try await route({ try await $0.projectEvidence(project) }, fallback: { try await $0.projectEvidence(project) })
  }

  func projectEvidenceRecord(_ id: String, project: String) async throws -> RecordDetail {
    try await route({ try await $0.projectEvidenceRecord(id, project: project) },
                    fallback: { try await $0.projectEvidenceRecord(id, project: project) })
  }

  func decisionHistory(_ request: DecisionHistoryRequest) async throws -> DecisionHistoryResponse {
    try await route({ try await $0.decisionHistory(request) }, fallback: { try await $0.decisionHistory(request) })
  }

  func thread(_ id: String, level: String) async throws -> EntityDetail {
    try await route({ try await $0.thread(id, level: level) }, fallback: { try await $0.thread(id, level: level) })
  }

  func timeline(projectId: String?, threadId: String?, query: String?, before: String?) async throws -> HubAPI.TimelineResult {
    try await route(
      { try await $0.timeline(projectId: projectId, threadId: threadId, query: query, before: before) },
      fallback: { try await $0.timeline(projectId: projectId, threadId: threadId, query: query, before: before) }
    )
  }

  func timelineLocation(record id: String) async throws -> HubAPI.TimelineLocation {
    try await route({ try await $0.timelineLocation(record: id) }, fallback: { try await $0.timelineLocation(record: id) }, requiresDirect: true)
  }

  func timelineDay(for record: HistoryRecord) async throws -> Date {
    try await route({ try await $0.timelineDay(for: record) }, fallback: { try await $0.timelineDay(for: record) }, requiresDirect: true)
  }

  func recordSources(from: String, to: String) async throws -> [String] {
    try await route({ try await $0.recordSources(from: from, to: to) }, fallback: { try await $0.recordSources(from: from, to: to) })
  }

  func localSyncSearch(_ query: HubAPI.RecordQuery) async throws -> RecordPage? {
    try await route({ try await $0.localSyncSearch(query) }, fallback: { _ in nil })
  }

  func records(_ query: HubAPI.RecordQuery, cursor: String?) async throws -> RecordPage {
    try await route({ try await $0.records(query, cursor: cursor) }, fallback: { try await $0.records(query, cursor: cursor) })
  }

  func day(_ day: Date) async throws -> [HistoryRecord] {
    try await route({ try await $0.day(day) }, fallback: { try await $0.day(day) }, requiresDirect: true)
  }

  func record(_ id: String) async throws -> RecordDetail {
    try await route({ try await $0.record(id) }, fallback: { try await $0.record(id) })
  }

  func recordsByIDs(_ ids: [String]) async throws -> [HistoryRecord] {
    try await route({ try await $0.recordsByIDs(ids) }, fallback: { try await $0.recordsByIDs(ids) })
  }

  func missingRecords(_ ids: [String], from available: [HistoryRecord]) async throws -> [HistoryRecord] {
    try await route(
      { try await $0.missingRecords(ids, from: available) },
      fallback: { try await $0.missingRecords(ids, from: available) }
    )
  }

  func segments(_ day: Date, device: String?) async throws -> (segments: [HistorySegment], conversations: [ConversationRef]) {
    try await route({ try await $0.segments(day, device: device) }, fallback: { try await $0.segments(day, device: device) }, requiresDirect: true)
  }

  func conversation(_ recordID: String) async throws -> ConversationDetail {
    try await route({ try await $0.conversation(recordID) }, fallback: { try await $0.conversation(recordID) }, requiresDirect: true)
  }

  func cachedActiveDays(inMonth month: String) -> Set<String> {
    displayLock.withLock { displayedCached }?.cachedActiveDays(inMonth: month) ?? []
  }

  func activeDays(inMonth month: String, bypassCache: Bool) async throws -> ActiveDaysResult {
    try await route(
      { try await $0.activeDays(inMonth: month, bypassCache: bypassCache) },
      fallback: { try await $0.activeDays(inMonth: month, bypassCache: bypassCache) }
    )
  }
}

private struct RecordSources: Decodable { let sources: [String] }
