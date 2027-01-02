import Foundation
import CollectorCore

/// Overlap the first local diary reads with setting up the window. The
/// requests are the same ones that readLocalTimeline will consume. A remote
/// backend can require permissions or a sync, so never speculate there.
@MainActor final class OpeningDays {
  private let binding: HubBinding.Route
  private let revision: Int
  private let refresh: Int
  private var reads = [String: Task<Data, Error>]()
  private var expiry: Task<Void, Never>?

  init?(day: String, binding: HubBinding.Route, revision: Int, refresh: Int,
        load: @escaping @Sendable (String) async throws -> Data) {
    guard binding.remote == nil, let date = TimelineDay.date(day) else { return nil }
    self.binding = binding
    self.revision = revision
    self.refresh = refresh
    for key in LocalTimelineDay(date).candidateKeys {
      let path = "/v1/days/" + key
      reads[path] = Task.detached(priority: .userInitiated) {
        try Task.checkCancellation()
        return try await load(path)
      }
    }
    expiry = Task { [weak self] in
      try? await Task.sleep(for: .seconds(1))
      self?.cancel()
    }
  }

  func take(_ input: MacReaderRequest, revision: Int, refresh: Int) -> Task<Data, Error>? {
    guard binding == input.binding, self.revision == revision, self.refresh == refresh, input.method == "GET" else {
      cancel()
      return nil
    }
    guard input.preferLocal == nil, input.query.isEmpty else { return nil }
    // skip_missing_sync only affects paired Macs. On this local path the
    // request and all its parameters match the direct call below.
    return reads.removeValue(forKey: input.path)
  }

  func cancel() {
    for task in reads.values { task.cancel() }
    reads.removeAll()
    expiry?.cancel()
    expiry = nil
  }
}

extension MacReaderRequest {
  func load(api: HubAPI, source: any ViewerDataSource) async throws -> Data {
    let device = try operation()
    if parts.first == "media" {
      guard let client = api.localMedia(on: binding) else { throw NSHFailure.denied }
      switch method {
      case "GET": return try await client.itemMetadata(for: parts[1]).body
      case "DELETE": try await client.delete(parts[1])
      case "POST": try await client.retry(parts[1])
      default: throw NSHFailure.denied
      }
      return Data()
    }
    guard !isWatch || api.watchPairingBinding == binding else { throw NSHFailure.denied }
    func direct() async throws -> Data {
      try await api.request(path, query: query, method: method, body: data,
                            timeout: timeout, device: device, expectedBinding: binding)
    }
    guard method == "GET", device == nil,
          ["projects", "threads", "records", "days", "timeline", "history", "conversations"].contains(parts[0]),
          !path.hasPrefix("/v1/records/") || parts.count == 2,
          let adaptive = source as? AdaptiveViewerDataSource else { return try await direct() }
    // A Mac reading its own hub can load the authoritative day immediately
    // after an edit. Paired Macs must never fall through to a different hub.
    guard binding.remote != nil || preferLocal != nil else { return try await direct() }
    return try await adaptive.route({ try await $0.readerBody(self) }, fallback: { _ in try await direct() })
  }
}

extension CachedViewerDataSource {
  /// Keep projection fields which the older Swift view models did not display.
  /// The session and permission checks still run in the existing data source.
  fileprivate func readerBody(_ request: MacReaderRequest) async throws -> Data {
    let p = request.parts, q = request.query
    let id = p.count > 1 ? p[1] : ""
    let missing = HubError(message: L10n.contentNotFound, status: 404)
    func required(_ key: String) throws -> String {
      guard let value = q[key], !value.isEmpty else { throw NSHFailure.invalid }
      return value
    }
    func getRecord(_ key: String, project: String? = nil) async throws -> Data {
      let local = project == nil ? try await sync.localSyncRecord(key) : nil
      let batch: RawRecordsGetResult
      if let local { batch = local }
      else {
        let includePrivate = await privateReadAllowed()
        batch = try await sync.getRecords(ids: [key], includeCorrections: true,
                                          includePrivate: project == nil && includePrivate, pendingProject: project)
      }
      guard let json = batch.records[key], json.objectValue?["redacted_private"]?.boolValue != true else { throw missing }
      return try JSONEncoder().encode(json)
    }
    switch p[0] {
    case "records" where id == "sources":
      return try await sync.recordSources(from: required("from"), to: required("to"), includePrivate: privateReadAllowed()).bodyData
    case "records" where p.count == 2: return try await getRecord(id)
    case "records":
      let input = HubAPI.RecordQuery(q: q["q"], source: q["source"], device: q["device"], from: q["from"], to: q["to"],
                                     limit: min(500, max(1, Int(q["limit"] ?? "") ?? 200)), body: q["body"] == "1")
      var params = input.deviceParameters(cursor: q["cursor"])
      if request.preferLocal == true || q["cursor"]?.hasPrefix("offline.") == true,
         let result = try await sync.localSearchBody(params) { return result }
      if await privateReadAllowed() { params["include_private"] = .bool(true) }
      let cache = q["to"].flatMap(ViewerTime.parse).map { $0 < Date() } ?? false
      return try await sync.recordPageBody(params, useCache: cache, includeSync: request.preferLocal != nil)
    case "conversations":
      return try await sync.conversationDetail(recordID: id, includePrivate: privateReadAllowed()).bodyData
    case "history":
      return try await sync.historySegments(from: required("from"), to: required("to"), device: q["device"],
                                            includePrivate: privateReadAllowed()).bodyData
    case "timeline" where p.count == 3:
      return try await sync.timelineLocate(recordID: p[2], includePrivate: privateReadAllowed()).bodyData
    case "timeline":
      let params = q.filter { ["project_id", "thread_id", "q", "before"].contains($0.key) }.mapValues(DeviceJSON.string)
      return try await sync.timelineQuery(params).bodyData
    case "days" where id == "active":
      let month = try required("month")
      let result = try await activeDays(inMonth: month, bypassCache: false)
      var values: [String: Any] = ["month": month, "dates": result.dates.sorted()]
      values["time_zone"] = q["time_zone"]
      return try JSONSerialization.data(withJSONObject: values)
    case "days":
      try await ensureReady()
      if let day = try sync.cache.get(kind: .day, id: id) { return day.payloadData }
      // Neighbouring dates are prefetched in batches. Only the first missing
      // date in the viewport may initiate an extra projection pull.
      if !request.skipMissingSync {
        try await sync.pullToLatest()
        if let day = try sync.cache.get(kind: .day, id: id) { return day.payloadData }
      }
      throw missing
    case "projects" where p.count == 1:
      let items = try await projects()
      let list = try items.compactMap { try sync.cache.get(kind: .project, id: $0.id)?.payloadData }
      return Self.jsonArray("projects", list)
    case "projects" where p.count == 4: return try await getRecord(p[3], project: id)
    case "projects" where p.last == "pending-evidence":
      return try await sync.projectEvidence(id).bodyData
    case "projects":
      try await ensureReady()
      guard let project = try sync.cache.get(kind: .project, id: id) else { throw missing }
      if p.count == 2 { return project.payloadData }
      return try sync.cache.get(kind: .projectContext, id: id)?.payloadData ?? Data(#"{"threads":[]}"#.utf8)
    case "threads" where p.count > 2:
      return try await sync.decisionHistory(thread: id, fact: p.count > 3 ? p[3] : nil, record: q["record_id"],
                                             offset: q["offset"].flatMap(Int.init)).bodyData
    case "threads" where p.count == 2:
      try await ensureReady()
      guard q["level"] != "evidence" else { throw HubError.needsDirectHub }
      guard let thread = try sync.cache.get(kind: .thread, id: id) else { throw missing }
      return thread.payloadData
    case "threads":
      try await ensureReady()
      let decoder = HubJSON.decoder()
      let list = try sync.cache.list(kind: .thread).compactMap { entity -> (HubThread, Data)? in
        let thread = try decoder.decode(HubThread.self, from: entity.payloadData)
        if let status = q["status"], status != thread.status { return nil }
        if let project = q["project"], project != thread.projectId { return nil }
        return (thread, entity.payloadData)
      }.sorted { ($0.0.lastMs ?? 0, $0.0.id) > ($1.0.lastMs ?? 0, $1.0.id) }
      let start = min(list.count, max(0, q["cursor"].flatMap(Int.init) ?? 0))
      let stop = min(list.count, start + min(500, max(1, q["limit"].flatMap(Int.init) ?? 200)))
      return Self.jsonArray("threads", list[start..<stop].map(\.1), next: stop < list.count ? stop : nil)
    default: throw NSHFailure.denied
    }
  }

  private static func jsonArray(_ name: String, _ items: [Data], next: Int? = nil) -> Data {
    var output = Data("{\"\(name)\":[".utf8)
    for (index, item) in items.enumerated() {
      if index > 0 { output.append(44) }
      output.append(item)
    }
    let cursor = next.map { "\"\($0)\"" } ?? "null"
    output.append(contentsOf: "],\"next_cursor\":\(cursor)}".utf8)
    return output
  }
}
