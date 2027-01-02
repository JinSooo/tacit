import Foundation

/// A media transaction stays on one local service. No device transport, redirects or disk cache.
package struct LocalMediaClient: Sendable {
  package struct Receipt: Decodable, Sendable {
    package let id: String
    package let state: MediaState
    package let duplicate: Bool
    package let kind: MediaKind
  }

  private let session: URLSession
  private let origin: URL
  private let token: String
  private let gate: RemoteSwitchWriteGate?
  private let current: @Sendable () -> Bool
  package var isCurrent: Bool { current() }

  package init?(session: URLSession, origin: URL, token: String, gate: RemoteSwitchWriteGate?,
                current: @escaping @Sendable () -> Bool) {
    guard let port = origin.port, (1...65535).contains(port),
          origin.absoluteString == "http://127.0.0.1:\(port)", !token.isEmpty else { return nil }
    self.session = session
    self.origin = origin
    self.token = token
    self.gate = gate
    self.current = current
  }

  private func check() throws {
    try Task.checkCancellation()
    guard current() else { throw CancellationError() }
  }

  private func request(_ path: String, method: String = "GET", query: [URLQueryItem] = [],
                       body: Data? = nil, range: Range<Int>? = nil, total: Int? = nil) async throws -> Data {
    let writing = method != "GET"
    if writing { try gate?.begin() }
    defer { if writing { gate?.end() } }
    try check()
    var url = origin.appending(path: path)
    if !query.isEmpty {
      var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
      components?.queryItems = query
      let encoded = components?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
      components?.percentEncodedQuery = encoded
      guard let resolved = components?.url else { throw Self.badResponse }
      url = resolved
    }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    request.httpMethod = method
    request.httpShouldHandleCookies = false
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue(AppLanguage.current.rawValue, forHTTPHeaderField: "Accept-Language")
    if let body {
      request.httpBody = body
      request.setValue(method == "PUT" ? "application/octet-stream" : "application/json", forHTTPHeaderField: "Content-Type")
    }
    if let range {
      request.setValue("bytes=\(range.lowerBound)-\(range.upperBound - 1)", forHTTPHeaderField: "Range")
    }
    let (data, response) = try await session.data(for: request, delegate: NoRedirectSessionDelegate.shared)
    try check()
    guard let http = response as? HTTPURLResponse, http.url == url else { throw Self.badResponse }
    let accepted = method == "DELETE" || path.hasSuffix("/retry") ? http.statusCode == 200 : (200..<300).contains(http.statusCode)
    guard accepted else {
      let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
      throw HubError(serviceMessage: message, status: http.statusCode)
    }
    if let range, let total {
      let expected = "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(total)"
      guard data.count == range.count,
            http.statusCode == 206 && http.value(forHTTPHeaderField: "Content-Range") == expected
              || http.statusCode == 200 && range == 0..<total else { throw Self.badResponse }
    }
    return data
  }

  private static var badResponse: HubError { HubError(status: 0, kind: .badResponse) }

  private func mediaPath(_ id: String) throws -> String {
    guard ImportedMedia.validID(id) else { throw Self.badResponse }
    return "v1/media/\(id)"
  }

  package func items(for record: String) async throws -> [ImportedMedia] {
    try await itemMetadata(for: record).items
  }

  package func itemMetadata(for record: String) async throws -> (items: [ImportedMedia], body: Data) {
    struct Info: Decodable { let items: [ImportedMedia] }
    let data = try await request(mediaPath(record))
    let items = try HubJSON.decoder().decode(Info.self, from: data).items
    guard items.allSatisfy({ ImportedMedia.validID($0.id) }) else { throw Self.badResponse }
    return (items, data)
  }

  package func group(ids: [String]) async throws -> [ImportedMedia] {
    let wanted = Set(ids)
    var found: [String: ImportedMedia] = [:]
    for id in ids where found[id] == nil {
      let group = try await items(for: id)
      for item in group where wanted.contains(item.id) { found[item.id] = item }
    }
    return ids.compactMap { found.removeValue(forKey: $0) }
  }

  /// A conversation may have been opened on a different member than the one chosen at import.
  package func linked(to record: String, conversation: [String]) async throws -> [ImportedMedia] {
    var seen = Set<String>()
    var media = Set<String>()
    var rows: [ImportedMedia] = []
    for id in [record] + conversation where ImportedMedia.validID(id) && seen.insert(id).inserted {
      let attached = try await items(for: id)
      rows += attached.filter { media.insert($0.id).inserted }
    }
    return rows
  }

  package func original(_ item: ImportedMedia, range: Range<Int>) async throws -> Data {
    guard item.hasOriginal, !range.isEmpty, range.lowerBound >= 0, range.upperBound <= item.size else { throw Self.badResponse }
    return try await request(mediaPath(item.id) + "/original", range: range, total: item.size)
  }

  package func retry(_ id: String) async throws {
    _ = try await request(mediaPath(id) + "/retry", method: "POST")
  }

  package func delete(_ id: String) async throws {
    _ = try await request(mediaPath(id), method: "DELETE")
  }

  package func attachmentCandidates(query: String, cursor: String?) async throws -> RecordPage {
    var fields = [URLQueryItem(name: "limit", value: "20")]
    if !query.isEmpty {
      fields.append(.init(name: "q", value: query))
      fields.append(.init(name: "body", value: "1"))
    }
    if let cursor { fields.append(.init(name: "cursor", value: cursor)) }
    return try HubJSON.decoder().decode(RecordPage.self, from: await request("v1/records", query: fields))
  }

  /// The shared projection intentionally omits private files. A single metadata page is enough
  /// to detect missing or removed batches without pulling a whole day of original text.
  package func matchesProjection(_ ids: Set<String>, on day: Date, calendar: Calendar) async throws -> Bool {
    let bounds = ViewerTime.dayQuery(day, calendar: calendar)
    let query = [URLQueryItem(name: "source", value: ImportedMedia.source),
                 URLQueryItem(name: "from", value: bounds.from), URLQueryItem(name: "to", value: bounds.to),
                 URLQueryItem(name: "limit", value: String(min(500, ids.count + 1)))]
    let page = try HubJSON.decoder().decode(RecordPage.self, from: await request("v1/records", query: query))
    return page.nextCursor == nil && ids == Set(page.records.map(\.id))
  }

  package func upload(_ file: MediaImportFile, options: MediaImportOptions,
                      progress: @Sendable (Int) async -> Void = { _ in }) async throws -> Receipt {
    struct Start: Decodable { let upload: String; let chunkSize: Int }
    struct Ack: Decodable { let offset: Int }
    try check()
    let scoped = file.url.startAccessingSecurityScopedResource()
    defer { if scoped { file.url.stopAccessingSecurityScopedResource() } }
    let handle = try file.openForUpload()
    defer { try? handle.close() }
    let decoder = HubJSON.decoder()
    let data = try await request("v1/media/import", method: "POST", body: options.metadata(for: file))
    let start = try decoder.decode(Start.self, from: data)
    guard start.upload.wholeMatch(of: #/[a-zA-Z0-9_-]+/#) != nil,
          (1...16 * 1024 * 1024).contains(start.chunkSize) else { throw Self.badResponse }
    var offset = 0
    while offset < file.size {
      try check()
      let length = min(start.chunkSize, file.size - offset)
      guard let chunk = try handle.read(upToCount: length), chunk.count == length else { throw MediaImportFile.Failure.changed }
      try file.verify(handle)
      let reply = try await request("v1/media/upload/\(start.upload)", method: "PUT",
                                    query: [.init(name: "offset", value: String(offset))], body: chunk)
      offset += length
      if offset == file.size {
        let receipt = try decoder.decode(Receipt.self, from: reply)
        guard receipt.state.saved, ImportedMedia.validID(receipt.id) else { throw MediaImportFile.Failure.rejected }
        return receipt
      }
      guard try decoder.decode(Ack.self, from: reply).offset == offset else { throw Self.badResponse }
      await progress(offset)
    }
    throw Self.badResponse
  }
}
