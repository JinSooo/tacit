import Foundation
import CollectorCore

final class HubAPI: @unchecked Sendable {
  typealias DeviceAction = (String, [String: DeviceJSON], TimeInterval?, HubBinding.Route?) async throws -> DeviceResponsePayload?

  struct DeviceOperation {
    let name: String
    let parameters: [String: DeviceJSON]
    let responseData: (DeviceResponsePayload) throws -> Data

    init(_ name: String, _ parameters: [String: DeviceJSON] = [:],
         responseData: @escaping (DeviceResponsePayload) throws -> Data = { $0.bodyData }) {
      self.name = name
      self.parameters = parameters
      self.responseData = responseData
    }
  }

  private let baseURL: () -> URL
  var base: URL { baseURL() }
  private let tokenProvider: () -> String?
  private let session: URLSession
  private let busyRetryDelays: [TimeInterval]
  private let deviceAction: DeviceAction?
  private let writeGate: RemoteSwitchWriteGate?
  private let hubRoute: () throws -> HubBinding.Route

  init(base: @escaping () -> URL, token: @escaping () -> String?, configuration: URLSessionConfiguration = .ephemeral,
       busyRetryDelays: [TimeInterval] = [1, 2], deviceAction: DeviceAction? = nil,
       hubRoute: @escaping () throws -> HubBinding.Route = { .local }, writeGate: RemoteSwitchWriteGate? = nil) {
    self.baseURL = base
    self.tokenProvider = token
    self.busyRetryDelays = busyRetryDelays
    self.deviceAction = deviceAction
    self.hubRoute = hubRoute
    self.writeGate = writeGate
    configuration.timeoutIntervalForRequest = 20
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    session = URLSession(configuration: configuration)
  }

  private func request(
    _ path: String, query: [String: String?] = [:], method: String = "GET", body: Data? = nil,
    timeout: TimeInterval? = nil, authenticated: Bool = true, device: DeviceOperation? = nil,
    expectedBinding: HubBinding.Route? = nil
  ) async throws -> Data {
    let writing = method != "GET"
    if writing { try writeGate?.begin() }
    defer { if writing { writeGate?.end() } }
    guard let route = try? hubRoute() else { throw HubError.invalidBinding }
    func checkBinding() throws {
      if expectedBinding != nil { try Task.checkCancellation() }
      guard (expectedBinding == nil || expectedBinding == route), (try? hubRoute()) == route else { throw CancellationError() }
    }
    if let device, let deviceAction {
      let fields = try body.map { try JSONDecoder().decode([String: DeviceJSON].self, from: $0) } ?? [:]
      let parameters = fields.merging(device.parameters) { _, parameter in parameter }
      for wait in busyRetryDelays.map(Optional.some) + [nil] {
        try checkBinding()
        do {
          if let reply = try await deviceAction(device.name, parameters, timeout, route) {
            try checkBinding()
            return try device.responseData(reply)
          }
          break
        } catch let error as HubError where error.status == 503 {
          guard let wait else { throw error }
          try await Task.sleep(for: .seconds(wait))
        }
      }
    }
    try checkBinding()
    guard route.remote == nil else { throw device == nil ? HubError.needsLocalHub : HubError.remoteUnavailable }
    let origin = base
    var c = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
    c.path = path
    let items = query.compactMap { k, v in v.map { URLQueryItem(name: k, value: $0) } }
    if !items.isEmpty {
      c.queryItems = items.sorted { $0.name < $1.name }
      // URLComponents 不转义 "+"，hub 会把它当空格；时间里的时区偏移必须转义。
      c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    }
    var r = URLRequest(url: c.url!)
    r.httpMethod = method
    r.setValue(AppLanguage.current.rawValue, forHTTPHeaderField: "Accept-Language")
    if let timeout { r.timeoutInterval = timeout }
    if authenticated {
      var token = tokenProvider()
      while token == nil, Self.inStartupGrace() {
        try await Task.sleep(for: .seconds(1))
        token = tokenProvider()
      }
      guard let token else { throw HubError(message: L10n.missingAccessToken, status: 0, kind: .unreachable) }
      r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    if let body { r.httpBody = body; r.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    var data = Data(), status = 0
    // 503 表示撞上整理进程的写锁、整笔已回滚，重试不会重复写入；稍等再试，不让删除这类操作直接失败。
    for wait in busyRetryDelays.map(Optional.some) + [nil] {
      try checkBinding()
      let response: URLResponse
      do { (data, response) = try await dataWaitingForStartup(r) }
      catch let e as URLError where e.code == .cancelled { throw CancellationError() }
      catch let e as URLError { throw HubError(networkCode: e.code) }
      catch { throw HubError(status: 0, kind: .unreachable) }
      try checkBinding()
      status = (response as? HTTPURLResponse)?.statusCode ?? 0
      guard status == 503, let wait else { break }
      try await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
    }
    if expectedBinding != nil,
       (base != origin || r.value(forHTTPHeaderField: "Authorization") != tokenProvider().map({ "Bearer \($0)" })) {
      throw CancellationError()
    }
    guard (200..<300).contains(status) else {
      let response = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      if path == "/v1/records", method == "POST", status == 409, response?["current_revision_id"] != nil {
        throw try decode(ConversationLineConflict.self, from: data)
      }
      let msg = response?["error"] as? String
      throw HubError(serviceMessage: msg, status: status)
    }
    return data
  }

  func isReachable() async -> Bool {
    guard let route = try? hubRoute() else { return false }
    if route.remote != nil { return await diagnosticStatus().reachable }
    return await localHealth()
  }

  private func localHealth() async -> Bool {
    struct Health: Decodable { let ok: Bool }
    guard let data = try? await request("/v1/health", timeout: 3, authenticated: false),
          let health = try? JSONDecoder().decode(Health.self, from: data) else { return false }
    return health.ok
  }

  func diagnosticStatus() async -> (reachable: Bool, status: Data?) {
    guard let route = try? hubRoute() else { return (false, nil) }
    if route.remote != nil {
      let data = try? await request("/v1/status", timeout: 3, device: .init("status.get"))
      return (data != nil, data)
    }
    guard await localHealth(), !Task.isCancelled else { return (false, nil) }
    return (true, try? await request("/v1/status", timeout: 3, device: .init("status.get")))
  }

  struct SourceHealthStatus: Decodable, Sendable {
    struct Issue: Decodable, Sendable {
      let kind: String
      let source: String?
      let tool: String?
      let foregroundMinutes: Int?
    }
    struct Health: Decodable, Sendable {
      let issues: [Issue]
      let sessionLastReceived: [String: String]?
    }
    let sourceHealth: Health?
  }

  func sourceHealth(localDevice: String) async throws -> SourceHealthStatus.Health? {
    let route = try hubRoute()
    let data = try await request("/v1/status", query: ["source_device": localDevice], timeout: 3, device: .init("status.get"), expectedBinding: route)
    return try decode(SourceHealthStatus.self, from: data).sourceHealth
  }

  /// 中枢网页的状态页地址，和 `bun hub/src/cli.ts open` 一样把 token 放在 hash 里（不会发给服务器）。
  /// section 为 "usage" 时，状态页读完后跳到“今天的模型用量”。
  func statusPageURL(section: String? = nil) -> URL? {
    guard let route = try? hubRoute(), route.remote == nil, let token = tokenProvider(), !token.isEmpty,
          let encoded = token.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return nil }
    return URL(string: "\(base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/#token=\(encoded)&status\(section.map { "&\($0)" } ?? "")")
  }

  private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
    do { return try HubJSON.decoder().decode(T.self, from: data) }
    catch { throw HubError(status: 0, kind: .badResponse) }
  }

  func get<T: Decodable>(_ type: T.Type, _ path: String, _ query: [String: String?] = [:], device: DeviceOperation? = nil) async throws -> T {
    try decode(type, from: await request(path, query: query, device: device))
  }

  private func send(_ method: String, _ path: String, _ json: Any? = nil, device: DeviceOperation? = nil,
                    expectedBinding: HubBinding.Route? = nil) async throws {
    let body = try json.map { try JSONSerialization.data(withJSONObject: $0) }
    _ = try await request(path, method: method, body: body, device: device, expectedBinding: expectedBinding)
  }

  // MARK: History

  struct RecordQuery: Sendable {
    var q: String?
    var source: String?
    var device: String?
    var from: String?
    var to: String?
    var limit = 200
    /// 带上正文（搜索结果要显示命中片段）。
    var body = false
    var includeSyncPreviews = false

    func deviceParameters(cursor: String?) -> [String: DeviceJSON] {
      var params: [String: DeviceJSON] = ["limit": .int(Int64(limit))]
      for (key, value) in [("q", q), ("source", source), ("device", device), ("from", from), ("to", to), ("cursor", cursor)] {
        if let value { params[key] = .string(value) }
      }
      if body { params["body"] = .bool(true) }
      return params
    }
  }

  func records(_ query: RecordQuery, cursor: String?, useDevice: Bool = false) async throws -> RecordPage {
    try await get(RecordPage.self, "/v1/records", [
      "limit": String(query.limit), "q": query.q, "source": query.source, "device": query.device,
      "from": query.from, "to": query.to, "cursor": cursor, "body": query.body ? "1" : nil,
    ], device: useDevice ? .init("records.list", query.deviceParameters(cursor: cursor)) : nil)
  }

  func day(_ day: Date, calendar: Calendar = .current) async throws -> [HistoryRecord] {
    try await Self.dayRecords(day, calendar: calendar) { try await records($0, cursor: $1) }
  }

  /// 两种连接都按游标读完当天。设备响应还受字节数限制，不能用固定页数或一页的条数推断结束。
  static func dayRecords(_ day: Date, calendar: Calendar,
                         read: (RecordQuery, String?) async throws -> RecordPage) async throws -> [HistoryRecord] {
    let bounds = ViewerTime.dayQuery(day, calendar: calendar)
    var query = RecordQuery(); query.from = bounds.from; query.to = bounds.to; query.limit = 500
    var all: [HistoryRecord] = [], cursor: String?
    var seen = Set<String>()
    repeat {
      try Task.checkCancellation()
      let page = try await read(query, cursor)
      if let next = page.nextCursor {
        guard !page.records.isEmpty, !next.isEmpty, seen.insert(next).inserted else {
          throw HubError(status: 0, kind: .badResponse)
        }
      }
      all += page.records
      cursor = page.nextCursor
    } while cursor != nil
    return all
  }

  func record(_ id: String) async throws -> RecordDetail { try await get(RecordDetail.self, "/v1/records/\(id)") }

  /// Voice comparisons must see the complete, current original even when a
  /// projection of the transcript is already on screen.
  func voiceOriginal(_ id: String, on route: HubBinding.Route) async throws -> HistoryRecord {
    guard AudioPolicy.validID(id) else { throw HubError.invalidBinding }
    let operation = DeviceOperation("records.get", [
      "ids": .array([.string(id)]), "include_corrections": .bool(true),
      "include_private": .bool(false), "max_body_chars": .int(1_000_000)
    ]) { reply in
      guard reply.status == 200, let rows = reply.body["records"]?.arrayValue,
            reply.body["next_cursor"] == .null, let root = rows.first?.objectValue,
            rows.allSatisfy({ $0.objectValue?["id"] == .string(id) &&
              ($0.objectValue?["corrections"]?.arrayValue?.isEmpty ?? true) }) else { throw HubError.invalidBinding }
      return try JSONEncoder().encode(root)
    }
    let bytes = try await request("/v1/records/\(id)", device: operation, expectedBinding: route)
    let detail = try HubJSON.decoder().decode(RecordDetail.self, from: bytes)
    guard detail.record.id == id, detail.current.displayedVersion == id,
          detail.record.source == "mac.audio", detail.record.sensitivity != "private" else { throw HubError.invalidBinding }
    return detail.record
  }

  struct ForwardedChatLink: Decodable {
    let chat: String
    let target: String
  }

  func forwardedChatLink(_ id: String, on binding: HubBinding.Route) async throws -> ForwardedChatLink? {
    struct Result: Decodable { let link: ForwardedChatLink? }
    let data = try await request("/v1/records/\(id)/wechat-chat-link",
      device: .init("wechat.chat-link.get", ["id": .string(id)]), expectedBinding: binding)
    return try decode(Result.self, from: data).link
  }

  func undoForwardedChatLink(_ id: String, link: ForwardedChatLink, on binding: HubBinding.Route) async throws {
    struct Receipt: Decodable { let undone: Bool }
    let receipt = try await call(Receipt.self, "POST", "/v1/records/\(id)/wechat-chat-link", ["target": link.target],
      device: .init("wechat.chat-link.undo", ["id": .string(id)]), expectedBinding: binding)
    guard receipt.undone else { throw HubError(status: 0, kind: .badResponse) }
  }

  /// 列表按开始日期读取；结束于次日的成员需要按编号补齐。
  func missingRecords(_ ids: [String], from available: [HistoryRecord]) async throws -> [HistoryRecord] {
    let needed = Set(ids).subtracting(available.map(\.id))
    var missing: [HistoryRecord] = []
    for id in needed {
      try Task.checkCancellation()
      do { missing.append(try await record(id).listed) }
      catch let error as HubError where error.status == 404 { continue }
    }
    return missing
  }

  /// 一天的活动段（hub 按线程或应用聚合，不调用模型）。
  /// 同时返回这一天的对话分场：被静音切开的几条对话记录在列表里合成一行。
  func segments(_ day: Date, device: String? = nil, calendar: Calendar = .current) async throws -> (segments: [HistorySegment], conversations: [ConversationRef]) {
    struct R: Decodable { let segments: [HistorySegment]; let conversations: [ConversationRef]? }
    let bounds = ViewerTime.dayQuery(day, calendar: calendar)
    let r = try await get(R.self, "/v1/history/segments", ["from": bounds.from, "to": bounds.to, "device": device])
    return (r.segments, r.conversations ?? [])
  }
  func conversation(_ recordID: String) async throws -> ConversationDetail { try await get(ConversationDetail.self, "/v1/conversations/\(recordID)") }
  func saveParticipantAlias(_ payload: [String: Any], root: String, on binding: HubBinding.Route?) async throws {
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = try await request("/v1/conversations/\(root)/participant-alias", method: "PATCH",
                          body: body, device: .init("conversation.alias.set"), expectedBinding: binding)
  }
  func deleteRecord(_ id: String, version: String? = nil, on binding: HubBinding.Route? = nil) async throws {
    var fields: [String: DeviceJSON] = ["ids": .array([.string(id)])]
    fields["expected_version_id"] = version.map(DeviceJSON.string)
    let device = DeviceOperation("delete", fields) { reply in
      struct Result: Decodable { let deleted: Int }
      if try self.decode(Result.self, from: reply.bodyData).deleted == 0 {
        throw HubError(message: L10n.recordNotFound, status: 404)
      }
      return reply.bodyData
    }
    _ = try await request("/v1/records/\(id)", query: ["expected_version_id": version], method: "DELETE",
                          device: device, expectedBinding: binding)
  }

  func saveManual(_ record: [String: Any], lineCorrection: Bool = false, version: String? = nil,
                  on binding: HubBinding.Route? = nil) async throws {
    let body = try JSONSerialization.data(withJSONObject: record)
    let fields: [String: DeviceJSON] = version.map { ["expected_version_id": .string($0)] } ?? [:]
    let data = try await request("/v1/records", query: ["expected_version_id": version], method: "POST", body: body,
                                 device: .init("records.create", fields) { reply in
      if reply.status == 409 && lineCorrection { throw try self.decode(ConversationLineConflict.self, from: reply.bodyData) }
      return reply.bodyData
    }, expectedBinding: binding)
    let j = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    if lineCorrection && j?["duplicates"] as? Int == 1 { return }
    if (j?["accepted"] as? Int) != 1 {
      let errors = ((j?["rejected"] as? [[String: Any]]) ?? []).flatMap { ($0["errors"] as? [String]) ?? [] }
      let detail = L10n.Settings.serviceMessage(errors.joined(separator: L10n.errorSeparator), fallback: L10n.recordSaveFailed)
      throw HubError(message: detail, status: 0)
    }
  }

  func diary(_ day: Date) async throws -> DayDiary? {
    try await canonicalDiary(TimelineDay.key(day))
  }

  func canonicalDiary(_ date: String) async throws -> DayDiary? { try await readDiary(date, pastDrafts: true) }

  func canonicalDiary(_ date: String, on binding: HubBinding.Route) async throws -> DayDiary? {
    try await readDiary(date, pastDrafts: true, binding: binding)
  }

  /// Calendar markers read a whole month of days and only need saved results.
  func savedDiary(_ date: String) async throws -> DayDiary? { try await readDiary(date, pastDrafts: false) }

  private func readDiary(_ date: String, pastDrafts: Bool, binding: HubBinding.Route? = nil) async throws -> DayDiary? {
    do {
      let diary = try Self.decodeDiary(await request("/v1/days/\(date)", query: pastDrafts ? [:] : ["drafts": "0"], expectedBinding: binding))
      guard diary.date == date else { throw HubError(status: 0, kind: .badResponse) }
      return diary
    } catch let error as HubError where error.status == 404 {
      return nil
    }
  }

  func activeDays(inMonth month: String) async throws -> ActiveDaysResponse {
    try await get(ActiveDaysResponse.self, "/v1/days/active", ["month": month])
  }

  static func decodeDiary(_ data: Data) throws -> DayDiary {
    do {
      // Store the canonical placeholder in the Viewer model so a cached diary can
      // be displayed in either language. Older hubs already send this title.
      var payload = data
      if var object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
         var drafts = object["drafts"] as? [[String: Any]] {
        var changed = false
        for index in drafts.indices where drafts[index]["title_kind"] as? String == "conversation" {
          let current = drafts[index]["title"] as? String ?? ""
          let canonical = L10n.draftTitle(current, kind: "conversation", lang: .zh)
          if current != canonical {
            drafts[index]["title"] = canonical
            changed = true
          }
        }
        if changed {
          object["drafts"] = drafts
          payload = try JSONSerialization.data(withJSONObject: object)
        }
      }
      return try HubJSON.decoder().decode(DayDiary.self, from: payload)
    } catch {
      throw HubError(status: 0, kind: .badResponse)
    }
  }

  func correctSegment(_ target: SegmentActionTarget, description: String) async throws -> String {
    struct Receipt: Decodable {
      struct Item: Decodable { let description: String?; let excerpt: String? }
      let item: Item
    }
    var body = target.body
    body["description"] = description
    let receipt = try await call(Receipt.self, "PATCH", target.path, body, device: target.operation("segment.correct"),
                                 expectedBinding: target.binding)
    guard let description = receipt.item.excerpt ?? receipt.item.description else {
      throw HubError(status: 0, kind: .badResponse)
    }
    return description
  }

  func deleteSegment(_ target: SegmentActionTarget) async throws {
    struct Receipt: Decodable { let deleted: Int }
    let receipt = try await call(Receipt.self, "DELETE", target.path, target.body, device: target.operation("segment.delete"),
                                 expectedBinding: target.binding)
    guard receipt.deleted > 0 else { throw HubError(status: 0, kind: .badResponse) }
  }

  func excludeSegment(_ item: DayDiary.Item, on day: Date, recordIds: [String], binding: HubBinding.Route) async throws {
    struct Receipt: Decodable { let excluded: Int }
    let date = item.canonicalDate ?? TimelineDay.key(day)
    let receipt = try await call(Receipt.self, "POST", "/v1/days/\(date)/segments/\(item.id)/exclude",
      ["t_start": item.tStart, "record_ids": recordIds],
      device: .init("segment.exclude", ["date": .string(date), "id": .string(item.id)]), expectedBinding: binding)
    guard receipt.excluded > 0 else { throw HubError(status: 0, kind: .badResponse) }
  }

  struct TimelineResult: Decodable, Equatable, Sendable {
    struct Day: Decodable, Identifiable, Equatable, Sendable {
      let date: String
      let items: [DayDiary.Item]
      var id: String { date }
    }
    let days: [Day]
    let nextCursor: String?
  }

  func timeline(projectId: String? = nil, threadId: String? = nil, query: String? = nil, before: String? = nil) async throws -> TimelineResult {
    try await get(TimelineResult.self, "/v1/timeline", ["project_id": projectId, "thread_id": threadId, "q": query, "before": before])
  }

  struct TimelineLocation: Decodable, Equatable, Sendable {
    let date: String
    let segmentId: String?
    var threadId: String? = nil

    func segment(in diary: DayDiary?) -> DayDiary.Item? {
      guard let diary, diary.date == date, let segmentId else { return nil }
      return diary.detail?.reviewedItems?.first { $0.id == segmentId }
    }
  }

  func timelineLocation(record id: String) async throws -> TimelineLocation {
    try await get(TimelineLocation.self, "/v1/timeline/record/\(id)")
  }

  // MARK: 提炼

  func projects() async throws -> [Project] {
    struct R: Decodable { let projects: [Project] }
    return try await get(R.self, "/v1/projects").projects
  }

  func removeProject(_ id: String) async throws { try await send("DELETE", "/v1/projects/\(id)", device: .init("project.remove", ["id": .string(id)])) }

  func renameProject(_ id: String, name: String) async throws -> Project {
    try await call(Project.self, "PATCH", "/v1/projects/\(id)", ["name": name],
                   device: .init("project.rename", ["id": .string(id)]))
  }

  func mergeProject(_ id: String, into target: String) async throws -> Project {
    try await call(Project.self, "POST", "/v1/projects/\(id)/merge", ["target": target],
                   device: .init("project.merge", ["id": .string(id)]))
  }

  enum TaskStatus: String { case done, active, abandoned }

  func setTaskStatus(_ id: String, to status: TaskStatus) async throws -> HubThread {
    try await call(HubThread.self, "PATCH", "/v1/threads/\(id)", ["status": status.rawValue],
                   device: .init("thread.status", ["id": .string(id)]))
  }

  func threads(project: String? = nil, status: String? = nil) async throws -> [HubThread] {
    struct R: Decodable { let threads: [HubThread]; let nextCursor: String? }
    var rows: [HubThread] = [], cursor: String? = nil, seen = Set<String>()
    repeat {
      let page = try await get(R.self, "/v1/threads", ["project": project, "status": status, "cursor": cursor, "limit": "200"])
      rows += page.threads
      cursor = page.nextCursor
      if let c = cursor { if seen.contains(c) { break }; seen.insert(c) }
    } while cursor != nil
    var ids = Set<String>()
    return rows.filter { ids.insert($0.id).inserted }
  }

  func thread(_ id: String, level: String) async throws -> EntityDetail { try await get(EntityDetail.self, "/v1/threads/\(id)", ["level": level]) }
  func project(_ id: String, level: String) async throws -> EntityDetail { try await get(EntityDetail.self, "/v1/projects/\(id)", ["level": level]) }

  func projectContext(_ id: String) async throws -> [HubThread] {
    struct Result: Decodable { let threads: [HubThread] }
    return try await get(Result.self, "/v1/projects/\(id)/context").threads
  }

  func projectEvidence(_ project: String) async throws -> [ProjectEvidence] {
    try await get(ProjectEvidence.Result.self, "/v1/projects/\(project)/pending-evidence").records
  }

  func projectEvidenceRecord(_ id: String, project: String) async throws -> RecordDetail {
    try await get(RecordDetail.self, "/v1/projects/\(project)/pending-evidence/\(id)")
  }

  var currentBinding: HubBinding.Route? { try? hubRoute() }

  func localMedia(on binding: HubBinding.Route) -> LocalMediaClient? {
    guard binding.remote == nil, currentBinding == binding, let token = tokenProvider() else { return nil }
    let origin = base
    return LocalMediaClient(session: session, origin: origin, token: token, gate: writeGate) { [self] in
      currentBinding == binding && base == origin && tokenProvider() == token
    }
  }

  struct RecentDeletionPreview: Decodable {
    let minutes: Int, from: String, to: String, count: Int, selection: String
  }

  func previewRecentDeletion(minutes: Int, binding: HubBinding.Route) async throws -> RecentDeletionPreview {
    let body = try JSONEncoder().encode(["minutes": minutes])
    return try decode(RecentDeletionPreview.self, from: await request("/v1/privacy/forget/preview", method: "POST",
      body: body, device: .init("privacy.forget.preview"), expectedBinding: binding))
  }

  func forgetRecent(_ preview: RecentDeletionPreview, binding: HubBinding.Route) async throws -> Int {
    struct Result: Decodable { let deleted: Int }
    let body = try JSONSerialization.data(withJSONObject: ["minutes": preview.minutes, "to": preview.to, "selection": preview.selection])
    return try decode(Result.self, from: await request("/v1/privacy/forget", method: "POST",
      body: body, device: .init("privacy.forget"), expectedBinding: binding)).deleted
  }

  func recordQuote(_ id: String, version: String, range: NSRange, project: String?,
                   binding: HubBinding.Route) async throws -> RecordQuote {
    let query = ["version_id": version, "start": String(range.location), "end": String(NSMaxRange(range)), "project_id": project]
    var parameters: [String: DeviceJSON] = [
      "record_id": .string(id), "version_id": .string(version),
      "start": .int(Int64(range.location)), "end": .int(Int64(NSMaxRange(range))),
    ]
    if let project { parameters["project_id"] = .string(project) }
    return try decode(RecordQuote.self, from: await request("/v1/records/\(id)/quote", query: query,
      device: binding.remote == nil ? nil : .init("records.quote", parameters), expectedBinding: binding))
  }

  func quoteMarks(query: String, bounds: RecordQuery, cursor: String?, binding: HubBinding.Route) async throws -> QuoteMarkPage {
    let query = ["q": query, "from": bounds.from, "to": bounds.to, "source": bounds.source, "cursor": cursor]
    let fields = query.compactMapValues { $0.map(DeviceJSON.string) }
    return try decode(QuoteMarkPage.self, from: await request("/v1/quote-marks", query: query,
      device: binding.remote == nil ? nil : .init("quote-marks.list", fields), expectedBinding: binding))
  }

  func quoteMark(_ link: QuoteMarkLink) async throws -> QuoteMark {
    try decode(QuoteMark.self, from: await request("/v1/quote-marks/\(link.id)",
      device: link.binding.remote == nil ? nil : .init("quote-marks.get", ["id": .string(link.id)]), expectedBinding: link.binding))
  }

  func quoteMarkSelection(_ record: String, version: String, range: NSRange, binding: HubBinding.Route,
                          marked: Bool? = nil) async throws -> QuoteMarkState {
    let path = "/v1/quote-marks/selection"
    let fields: [String: DeviceJSON] = ["record_id": .string(record), "version_id": .string(version),
      "start": .int(Int64(range.location)), "end": .int(Int64(NSMaxRange(range)))]
    if let marked {
      let body: [String: Any] = ["record_id": record, "version_id": version, "start": range.location,
                                "end": NSMaxRange(range), "marked": marked]
      return try await call(QuoteMarkState.self, "PUT", path, body,
        device: binding.remote == nil ? nil : .init("quote-marks.set"), expectedBinding: binding)
    }
    let query: [String: String?] = ["record_id": record, "version_id": version,
                                  "start": String(range.location), "end": String(NSMaxRange(range))]
    return try decode(QuoteMarkState.self, from: await request(path, query: query,
      device: binding.remote == nil ? nil : .init("quote-marks.selection", fields), expectedBinding: binding))
  }

  func recordAgentReads(_ id: String, cursor: String?, binding: HubBinding.Route) async throws -> RecordAgentReadPage {
    var parameters: [String: DeviceJSON] = ["record_id": .string(id)]
    if let cursor { parameters["cursor"] = .string(cursor) }
    return try decode(RecordAgentReadPage.self, from: await request("/v1/records/\(id)/agent-reads", query: ["cursor": cursor],
      device: binding.remote == nil ? nil : .init("records.agent-reads", parameters), expectedBinding: binding))
  }

  func decisionHistory(_ request: DecisionHistoryRequest) async throws -> DecisionHistoryResponse {
    let suffix = request.fact.map { "/\($0)" } ?? ""
    return try await get(DecisionHistoryResponse.self, "/v1/threads/\(request.thread)/decision-history\(suffix)",
                         ["record_id": request.record, "offset": request.offset.map(String.init)])
  }

  func pending() async throws -> [PendingItem] {
    struct R: Decodable { let pending: [PendingItem] }
    return try await get(R.self, "/v1/pending", device: .init("pending.list")).pending
  }

  func resolve(_ id: String, action: String, name: String? = nil, target: String? = nil) async throws {
    var body: [String: Any] = ["action": action]
    if let name { body["name"] = name }
    if let target { body["target"] = target }
    try await send("POST", "/v1/pending/\(id)", body, device: .init("pending.resolve", ["id": .string(id)]))
  }

  /// 这条事实不属于它的线程：证据所在片段退回未分配，下一轮由模型重新归属（见 contracts.md）。
  func detachFact(_ id: String) async throws { try await send("POST", "/v1/facts/\(id)/detach", device: .init("facts.detach", ["id": .string(id)])) }

  func correct(_ fact: Fact, text: String) async throws {
    var body: [String: Any] = ["kind": fact.kind, "text": text, "evidence": fact.evidence, "supersedes": fact.id]
    if let t = fact.threadId { body["thread_id"] = t }
    if let p = fact.projectId { body["project_id"] = p }
    try await send("POST", "/v1/facts", body, device: .init("facts.create"))
  }

  // MARK: 提炼请求（由常驻提炼进程领取执行，见 docs/contracts.md 4.8）

  @discardableResult
  func requestBackfill(start: Date, end: Date, calendar: Calendar = .current) async throws -> DistillRequestInfo {
    struct Status: Decodable { let timezone: RemoteBackendStatus.Timezone? }
    let route = try hubRoute()
    let status = try decode(Status.self, from: await request("/v1/status", device: .init("status.get"), expectedBinding: route))
    let zone = status.timezone.flatMap { TimeZone(identifier: $0.current) }
    let range = DistillDateRange(start: start, end: end, calendar: calendar, hubTimeZone: zone)
    return try await requestDistill(kind: "backfill", range: range, expectedBinding: route)
  }

  @discardableResult
  func requestDistill(kind: String, range: DistillDateRange? = nil, expectedBinding: HubBinding.Route? = nil) async throws -> DistillRequestInfo {
    var body: [String: Any] = ["kind": kind]
    if let range { body["from"] = range.from; body["to"] = range.to }
    return try await call(DistillRequestInfo.self, "POST", "/v1/distill/requests", body, device: .init("distill.request"), expectedBinding: expectedBinding)
  }

  struct OrganizeNowResult: Decodable {
    struct Cooldown: Decodable { let kind: String?; let until: String }
    let request: DistillRequestInfo?
    let alreadyOrganizing: Bool
    let cooldown: Cooldown?
  }

  func organizeNow() async throws -> OrganizeNowResult {
    try await call(OrganizeNowResult.self, "POST", "/v1/distill/requests",
                   ["kind": "organize_now"], device: .init("distill.request"))
  }

  func distillRequests() async throws -> [DistillRequestInfo] {
    struct R: Decodable { let requests: [DistillRequestInfo] }
    return try await get(R.self, "/v1/distill/requests", device: .init("distill.list")).requests
  }

  // MARK: 音频

  func speakers() async throws -> [Speaker] {
    struct R: Decodable { let speakers: [Speaker] }
    return try await get(R.self, "/v1/speakers", device: .init("speakers.list")).speakers
  }
  func sample(_ id: String) async throws -> Data {
    struct Sample: Decodable { let dataBase64: Data }
    let device = DeviceOperation("audio.sample.get", ["id": .string(id)]) {
      try self.decode(Sample.self, from: $0.bodyData).dataBase64
    }
    return try await request("/v1/audio/samples/\(id)", device: device)
  }
  func retentionDays() async throws -> Int {
    struct R: Decodable { let retentionDays: Int }
    return try await get(R.self, "/v1/audio/settings", device: .init("audio.settings.get")).retentionDays
  }
  func setRetentionDays(_ days: Int) async throws { try await send("PUT", "/v1/audio/settings", ["retention_days": days], device: .init("audio.settings.put")) }
  func purgeAudio() async throws { try await send("POST", "/v1/audio/purge", device: .init("audio.purge")) }

  func operationReport(category: String, minutes: Int, range: ClosedRange<Date>? = nil) async throws -> OperationReportPreview {
    struct Ticket: Decodable { let id: String }
    let binding = try hubRoute()
    var parameters: [String: Any] = ["category": category]
    if let range {
      parameters["from"] = range.lowerBound.ISO8601Format()
      parameters["to"] = range.upperBound.ISO8601Format()
    } else { parameters["minutes"] = minutes }
    let body = try JSONSerialization.data(withJSONObject: parameters)
    // The relay hub may poll only once per minute when its watch is offline.
    let timeout: TimeInterval? = binding.remote == nil ? nil : 95
    let ticket = try decode(Ticket.self, from: await request("/v1/diagnostic-cases", method: "POST", body: body, timeout: timeout,
      device: .init("diagnostic.case.create"), expectedBinding: binding))
    guard ticket.id.range(of: #"^[0-9A-HJKMNP-TV-Z]{26}$"#, options: .regularExpression) != nil else {
      throw HubError(status: 0, kind: .badResponse)
    }
    let bytes = try await request("/v1/diagnostic-cases/\(ticket.id)", timeout: timeout, device: .init("diagnostic.case.get", ["id":.string(ticket.id)]),
                                  expectedBinding: binding)
    let report = try decode(OperationReportPreview.Report.self, from: bytes)
    guard report.schema == "tacit.diagnostic.v1", report.id == ticket.id else { throw HubError(status: 0, kind: .badResponse) }
    let object = try JSONSerialization.jsonObject(with: bytes)
    let formatted = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    return OperationReportPreview(report: report, json: String(decoding: formatted, as: UTF8.self))
  }

  func modelCalls(cursor: String?) async throws -> ModelCallPage {
    var parameters: [String: DeviceJSON] = ["limit": .int(30)]
    if let cursor { parameters["cursor"] = .string(cursor) }
    return try await get(ModelCallPage.self, "/v1/runtime/models", ["limit": "30", "cursor": cursor],
                         device: .init("runtime.models", parameters))
  }
  func callSnapshot(_ id: String) async throws -> CallSnapshot {
    try await get(CallSnapshot.self, "/v1/runtime/calls/" + id, device: .init("runtime.call", ["id": .string(id)]))
  }
  func backgroundLog(_ source: String) async throws -> BackgroundLogPage {
    let device = source == "hub" ? DeviceOperation("diagnostics.get") : .init("runtime.background", ["source": .string(source)])
    return try await get(BackgroundLogPage.self, "/v1/runtime/background", ["source": source], device: device)
  }

  // MARK: 读取记录

  func audit(tool: String?, cursor: String?) async throws -> (reads: [AuditRead], next: String?) {
    struct R: Decodable { let reads: [AuditRead]; let nextCursor: String? }
    var parameters: [String: DeviceJSON] = ["limit": .int(100)]
    if let tool { parameters["tool"] = .string(tool) }
    if let cursor { parameters["cursor"] = .string(cursor) }
    let r = try await get(R.self, "/v1/audit", ["limit": "100", "tool": tool, "cursor": cursor],
                          device: .init("audit.list", parameters))
    return (r.reads, r.nextCursor)
  }

  /// 读取记录里的 id 可能是线程、项目或记录；只有 404 表示"不是这一类"。
  func resolveTarget(_ id: String) async throws -> (kind: String, title: String)? {
    if let t = try await existing({ try await self.thread(id, level: "brief") }) { return ("thread", t.title ?? id) }
    if let p = try await existing({ try await self.project(id, level: "brief") }) { return ("project", p.name ?? id) }
    if let r = try await existing({ try await self.record(id) }) { return ("record", RecordTitles.display(r.record.title, source: r.record.source) ?? id) }
    return nil
  }
  private func existing<T>(_ load: () async throws -> T) async throws -> T? {
    do { return try await load() } catch let e as HubError where e.status == 404 || e.status == 400 { return nil }
  }
}

// MARK: 设置（契约见 docs/contracts.md 3.1）

struct HubPortSettings: Decodable, Equatable { let port: Int; let listen: String; let lan: Bool; let locked: Bool }
struct ModelTierConfig: Codable, Equatable {
  var provider: String
  var model: String
  var baseUrl: String?
  var reasoningEffort: String?
}
struct ModelSettingsInfo: Decodable {
  struct ProviderInfo: Decodable, Hashable {
    let id: String
    let label: String
    let needsKey: Bool
    let baseUrl: Bool
    /// 换到它时先填上的三档模型名。旧后台和 OpenAI 兼容接口没有。
    let models: [String: String]?
  }
  struct OpenAIPreset: Decodable, Identifiable {
    let id: String
    let label: String
    let labelEn: String
    let baseUrl: String
    let models: [String: String]
    let alternateModels: [String]
    let keyUrl: URL
    let supportsModels: Bool
    let workspacePlaceholder: String?

    var name: String { AppLanguage.current == .en ? labelEn : label }

    var recommended: [String] {
      var seen = Set<String>()
      return (["minute", "hour", "day"].compactMap { models[$0] } + alternateModels)
        .filter { seen.insert($0).inserted }
    }

    func address(workspaceID: String) -> String {
      guard let workspacePlaceholder else { return baseUrl }
      let id = workspaceID.trimmingCharacters(in: .whitespacesAndNewlines)
      let valid = id.range(of: #"^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$"#, options: .regularExpression) != nil
      return valid ? baseUrl.replacingOccurrences(of: workspacePlaceholder, with: id) : baseUrl
    }

    func workspaceID(in address: String) -> String? {
      guard workspacePlaceholder != nil, let parts = addressParts(address),
            let template = addressParts(self.address(workspaceID: "workspace")), parts.path == template.path else { return nil }
      let suffix = String(template.host.dropFirst("workspace".count))
      guard parts.host.hasSuffix(suffix) else { return nil }
      let id = String(parts.host.dropLast(suffix.count))
      return self.address(workspaceID: id) == baseUrl ? nil : id
    }

    func matches(_ address: String) -> Bool {
      if workspacePlaceholder != nil { return address == baseUrl || workspaceID(in: address) != nil }
      guard let actual = addressParts(address), let expected = addressParts(baseUrl) else { return false }
      return actual == expected
    }

    private func addressParts(_ value: String) -> (host: String, path: String)? {
      guard let url = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
            url.scheme?.lowercased() == "https", let host = url.host,
            url.port == nil || url.port == 443, url.user == nil, url.password == nil,
            url.query == nil, url.fragment == nil else { return nil }
      let path = url.percentEncodedPath.replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
        .replacingOccurrences(of: #"/chat/completions$"#, with: "", options: .regularExpression)
      return (host.lowercased(), path)
    }
  }
  struct TierInfo: Decodable { let label: String; let description: String }
  let tiers: [String: ModelTierConfig]
  let configError: String?
  let keys: [String: Bool?]
  struct SavedKey: Decodable, Identifiable {
    let provider: String
    let baseUrl: String
    let slot: String
    let set: Bool?
    var id: String { slot }
  }
  let modelKeys: [SavedKey]?
  let revision: String?
  let providers: [ProviderInfo]
  let openaiPresets: [OpenAIPreset]
  let tierInfo: [String: TierInfo]

  private enum CodingKeys: String, CodingKey { case tiers, configError, keys, modelKeys, revision, providers, openaiPresets, tierInfo }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    tiers = try values.decodeIfPresent([String: ModelTierConfig].self, forKey: .tiers) ?? [:]
    configError = try values.decodeIfPresent(String.self, forKey: .configError)
    keys = try values.decode([String: Bool?].self, forKey: .keys)
    modelKeys = try values.decodeIfPresent([SavedKey].self, forKey: .modelKeys)
    revision = try values.decodeIfPresent(String.self, forKey: .revision)
    providers = try values.decode([ProviderInfo].self, forKey: .providers)
    openaiPresets = try values.decodeIfPresent([OpenAIPreset].self, forKey: .openaiPresets) ?? []
    tierInfo = try values.decode([String: TierInfo].self, forKey: .tierInfo)
  }

  func availableProviders(remote: Bool) -> [ProviderInfo] {
    providers.filter { !remote || $0.id == "anthropic" || $0.id == "openai-compatible" }
  }
}
struct GeneralSettingsInfo: Decodable, Equatable {
  enum PolishTiming: String, Decodable { case afterSegment = "after_segment", hourly, nightly }

  var askDoneDays: Int
  var archiveDays: Int
  let timelinePolish: PolishTiming
  let dailyTokenLimit: Int?
  let modelUsage: ModelUsageSummary
  let ranges: [String: [Int]]
}
struct ModelTestResult: Decodable { let ok: Bool; let ms: Double?; let error: String? }

extension HubAPI {
  /// 首次安装要先建库、起后台服务，主窗口却马上就打开了；这段时间连不上就安静地等，不先报“连不上”（2026-11-25 虚拟机实测）。
  static let startupGrace: TimeInterval = 60
  static func inStartupGrace(now: Date = Date()) -> Bool { now.timeIntervalSince(appLaunchedAt) < startupGrace }

  func dataWaitingForStartup(_ request: URLRequest) async throws -> (Data, URLResponse) {
    while true {
      do { return try await session.data(for: request) }
      catch let e as URLError where [.cannotConnectToHost, .networkConnectionLost].contains(e.code) && Self.inStartupGrace() {
        try await Task.sleep(for: .seconds(1))
      }
    }
  }

  func call<T: Decodable>(_ type: T.Type, _ method: String, _ path: String, _ json: Any?, timeout: TimeInterval? = nil, device: DeviceOperation? = nil, expectedBinding: HubBinding.Route? = nil) async throws -> T {
    let body = try json.map { try JSONSerialization.data(withJSONObject: $0) }
    return try decode(type, from: await request(path, method: method, body: body, timeout: timeout, device: device, expectedBinding: expectedBinding))
  }
  static func tierJSON(_ t: ModelTierConfig) -> [String: Any] {
    var d: [String: Any] = ["provider": t.provider, "model": t.model]
    if let b = t.baseUrl, !b.isEmpty { d["base_url"] = b }
    if let r = t.reasoningEffort, !r.isEmpty { d["reasoning_effort"] = r }
    return d
  }

  func hubSettings() async throws -> HubPortSettings { try await get(HubPortSettings.self, "/v1/settings/hub", device: .init("settings.hub.get")) }
  /// nil 表示后台服务版本还没有设备管理接口。
  func deviceSettings() async throws -> DeviceSettings? {
    do { return try await call(DeviceSettings.self, "GET", "/v1/settings/devices", nil, timeout: 5, device: .init("devices.list")) }
    catch let error as HubError where error.status == 404 { return nil }
  }
  func createDeviceInvitation(role: String? = nil) async throws -> DeviceInvitation {
    try await call(DeviceInvitation.self, "POST", "/v1/settings/devices/pairing", role.map { ["role": $0] },
                   device: .init("devices.pairing.create"))
  }
  func cancelDeviceInvitation() async throws {
    try await send("DELETE", "/v1/settings/devices/pairing", device: .init("devices.pairing.cancel"))
  }
  func removeDevice(_ id: String, on watchBinding: HubBinding.Route? = nil) async throws {
    if id.hasPrefix("watch-") {
      guard let watchBinding, watchPairingBinding == watchBinding else { throw HubError.needsLocalHub }
      return try await send("DELETE", "/v1/settings/devices/\(id)", expectedBinding: watchBinding)
    }
    try await send("DELETE", "/v1/settings/devices/\(id)", device: .init("devices.remove", ["id": .string(id)]))
  }
  func renameDevice(_ id: String, name: String, on binding: HubBinding.Route) async throws {
    if id.hasPrefix("watch-") {
      guard watchPairingBinding == binding else { throw HubError.needsLocalHub }
      return try await send("PUT", "/v1/settings/devices/\(id)/name", ["name": name], expectedBinding: binding)
    }
    try await send("PUT", "/v1/settings/devices/\(id)/name", ["name": name],
                   device: .init("devices.rename", ["id": .string(id)]), expectedBinding: binding)
  }
  func updateDeviceRole(_ id: String, change: [String: Any]) async throws {
    try await send("PUT", "/v1/settings/devices/\(id)/role", change,
                   device: .init("devices.role.update", ["id": .string(id)]))
  }
  func pendingSecurityEvents(on binding: HubBinding.Route) async throws -> [TimelineSecurityEvent] {
    struct Reply: Decodable { let events: [TimelineSecurityEvent] }
    return try await call(Reply.self, "GET", "/v1/settings/security-events", nil, timeout: 5,
                          device: .init("settings.security-events.list"), expectedBinding: binding).events
  }

  func acknowledgeSecurityEvent(_ id: String) async throws {
    try await send("POST", "/v1/settings/security-events/\(id)/ack",
                   device: .init("settings.security-events.ack", ["id": .string(id)]))
  }

  func relaySettings() async throws -> RelaySettings {
    try await call(RelaySettings.self, "GET", "/v1/settings/relay", nil, timeout: 5, device: .init("settings.relay.get"))
  }
  func saveRelay(address: String?, code: String) async throws -> RelaySettings {
    var body = ["mode": "sync"]
    if let address {
      body["url"] = address
      let activation = code.trimmingCharacters(in: .whitespacesAndNewlines)
      if !activation.isEmpty { body["code"] = activation }
    }
    return try await call(RelaySettings.self, "PUT", "/v1/settings/relay", body, timeout: 75, device: .init("settings.relay.put"))
  }
  func disableRelay() async throws -> RelaySettings {
    try await call(RelaySettings.self, "PUT", "/v1/settings/relay", ["mode": RelaySettings.Mode.off.rawValue], timeout: 75, device: .init("settings.relay.put"))
  }
  func testRelay(address: String) async throws -> RelayTestResult {
    try await call(RelayTestResult.self, "POST", "/v1/settings/relay/test", ["url": address], device: .init("settings.relay.test"))
  }
  // hub.json 会随重启切换端口，collector-link.json 的 addrs 尚不会改写。
  func setHubPort(_ port: Int) async throws -> Bool {
    struct R: Decodable { let restarting: Bool }
    return try await call(R.self, "PUT", "/v1/settings/hub", ["port": port]).restarting
  }
  func modelSettings() async throws -> ModelSettingsInfo { try await get(ModelSettingsInfo.self, "/v1/settings/models", device: .init("settings.models.get")) }
  func saveModels(_ tiers: [String: ModelTierConfig], credentials: [String: String] = [:], revision: String? = nil,
                  expectedBinding: HubBinding.Route? = nil) async throws -> ModelSettingsInfo {
    var body: [String: Any] = ["tiers": tiers.mapValues(Self.tierJSON)]
    if !credentials.isEmpty { body["credentials"] = credentials }
    if let revision { body["revision"] = revision }
    return try await call(ModelSettingsInfo.self, "PUT", "/v1/settings/models", body,
                          device: .init("settings.models.put"), expectedBinding: expectedBinding)
  }
  func testModel(tier: String, config: ModelTierConfig) async throws -> ModelTestResult {
    try await call(ModelTestResult.self, "POST", "/v1/settings/models/test", ["tier": tier, "config": Self.tierJSON(config)], timeout: 75,
                   device: .init("settings.models.test"))
  }
  func setKey(provider: String, key: String) async throws { try await send("PUT", "/v1/settings/keys/\(provider)", ["key": key],
                   device: .init("settings.keys.put", ["provider": .string(provider)])) }
  func deleteKey(provider: String, expectedBinding: HubBinding.Route? = nil) async throws { try await send("DELETE", "/v1/settings/keys/\(provider)",
                   device: .init("settings.keys.delete", ["provider": .string(provider)]), expectedBinding: expectedBinding) }
  func generalSettings() async throws -> GeneralSettingsInfo { try await get(GeneralSettingsInfo.self, "/v1/settings/general", device: .init("settings.general.get")) }
  func saveGeneral(_ values: [String: Any]) async throws -> GeneralSettingsInfo {
    try await call(GeneralSettingsInfo.self, "PUT", "/v1/settings/general", values, device: .init("settings.general.put"))
  }

  func presetModels(_ preset: String) async throws -> [String] {
    struct R: Decodable { let models: [String] }
    return try await call(R.self, "POST", "/v1/settings/models/catalog", ["preset": preset], timeout: 8,
                          device: .init("settings.models.catalog")).models
  }

  func localModels(baseURL: String) async throws -> [String] {
    struct R: Decodable { let models: [String] }
    return try await call(R.self, "POST", "/v1/settings/models/local", ["base_url": baseURL], timeout: 8,
                          device: .init("settings.models.local")).models
  }
}

struct RelayTestResult: Decodable {
  struct Limits: Decodable {
    let spaceBytes: Int
    let messageBytes: Int
    let retentionDays: Int
  }
  let tacitRelay: Int
  let tacitSync: Int?
  let limits: Limits
}

extension HubAPI {
  /// docs/contracts.md 6.14 on the viewer's route: the device envelope, or the local management channel.
  func segmentCut(_ name: String, _ body: Data, timeout: TimeInterval? = nil, expectedBinding: HubBinding.Route) async throws -> Data {
    try await request("/v1/audio/cut/" + name, method: "POST", body: body, timeout: timeout,
                      device: .init("audio.cut." + name), expectedBinding: expectedBinding)
  }
}
