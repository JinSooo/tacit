import Foundation

enum SyncText {
  static let lifetime: TimeInterval = 7 * 86_400
  static let envelopeLimit = 1024 * 1024
  static let responseLimit = 2 * envelopeLimit
  static let countLimit = 64
  static let copyLimit = 10_000
  static let cacheByteLimit = 16 * 1024 * 1024

  enum Failure: Error, Equatable { case invalid, unauthorized, stale }

  struct Peer: Codable, Equatable, Sendable {
    let device: String
    let box: String
    let key: String
  }

  struct Grant: Codable, Sendable {
    let kind: String
    let space: String
    let epoch: Int64
    let generation: String
    let device: String
    let box: String
    let expires: Int64
    let peers: [Peer]

    var expiry: Date { Date(timeIntervalSince1970: Double(expires) / 1000) }
  }

  struct Response: Codable, Sendable {
    let epoch: Int64
    let generation: String
    let grant: DeviceResponseEnvelope
    let messages: [Delivery]
    var watch: Bool? = nil
  }

  struct Delivery: Codable, Sendable {
    let from: String
    let slot: String
    let rev: Int64
    let deleted: Bool
    let envelope: DeviceResponseEnvelope

    var receipt: Receipt { .init(from: from, slot: slot, rev: rev) }
  }

  struct Receipt: Codable, Equatable, Sendable {
    let from: String
    let slot: String
    let rev: Int64
  }

  struct Ack: Encodable {
    let generation: String
    let items: [Receipt]
  }

  struct Message: Decodable, Sendable {
    let kind: String
    let space: String
    let generation: String
    let from: String
    let to: String
    let slot: String
    let rev: Int64
    let deleted: Bool
    let record: DesktopHistory.Row

    var id: String { record["id"]?.stringValue ?? "" }
    var version: String? { record["version_id"]?.stringValue }
    var receipt: Receipt { .init(from: from, slot: slot, rev: rev) }
    var slotKey: String { from + ":" + slot }
  }

  static func boxID(_ value: String) -> Bool {
    value.utf8.count == 22 && DeviceProtocol.base64URLDecode(value, expectedLength: 16) != nil
  }

  static func grant(_ response: Response, config: DeviceRelayConfig, device: String, now: Date,
                    open: (DeviceResponseEnvelope, String) throws -> Data) throws -> Grant {
    guard config.sync == true, response.epoch > 0, boxID(response.generation),
          response.grant.ct.utf8.count <= envelopeLimit else { throw Failure.invalid }
    let grant = try JSONDecoder().decode(Grant.self, from: open(response.grant, response.generation))
    guard grant.kind == "sync.grant", grant.space == config.space, grant.device == device,
          grant.box == config.down, grant.epoch == response.epoch, grant.generation == response.generation,
          grant.expiry > now, grant.expiry.timeIntervalSince(now) <= lifetime,
          grant.peers.count <= 100,
          Set(grant.peers.map(\.device)).count == grant.peers.count,
          Set(grant.peers.map(\.box)).count == grant.peers.count,
          grant.peers.allSatisfy({
            $0.device.hasPrefix("android-") && DeviceProtocol.isValidDeviceID($0.device) &&
              boxID($0.box) && $0.box != grant.box && $0.key.utf8.count == 43 &&
              DeviceProtocol.base64URLDecode($0.key, expectedLength: 32) != nil
          }) else { throw Failure.invalid }
    return grant
  }

  static func message(_ delivery: Delivery, grant: Grant, peers: [String: Peer],
                      open: (DeviceResponseEnvelope, String, String) throws -> Data) throws -> Message {
    guard delivery.rev > 0, boxID(delivery.slot), let peer = peers[delivery.from],
          delivery.envelope.ct.utf8.count <= envelopeLimit,
          try JSONEncoder().encode(delivery.envelope).count <= envelopeLimit else { throw Failure.invalid }
    let message = try JSONDecoder().decode(Message.self, from: open(delivery.envelope, delivery.slot, peer.key))
    guard message.kind == "sync.text", message.space == grant.space, message.generation == grant.generation,
          message.from == delivery.from, message.to == grant.box, message.slot == delivery.slot,
          message.rev == delivery.rev, message.deleted == delivery.deleted, isULID(message.id)
    else { throw Failure.invalid }
    if message.deleted {
      guard message.record.count == 1 else { throw Failure.invalid }
    } else {
      let row = message.record
      guard let start = row["t_start"]?.stringValue.flatMap(ViewerTime.parse),
            row["t_end"] == nil || row["t_end"]?.stringValue.flatMap(ViewerTime.parse).map({ $0 >= start }) == true,
            message.version.map(isULID) == true, row["device"] == .string(peer.device),
            row["source"] == .string("android.audio"), row["kind"] == .string("event"),
            row["sensitivity"] == .string("normal"), row["title"]?.stringValue != nil,
            row["body"]?.stringValue != nil, DesktopHistory.visible(row) == row else { throw Failure.invalid }
    }
    return message
  }

  private static func isULID(_ value: String) -> Bool {
    value.utf8.count == 26 && value.utf8.first.map { (48...55).contains($0) } == true &&
      value.utf8.allSatisfy { "0123456789ABCDEFGHJKMNPQRSTVWXYZ".utf8.contains($0) }
  }
}

struct SyncTextMailbox: Sendable {
  let config: DeviceRelayConfig
  let rateLimit: RelayMailboxRateLimit
  var session: URLSession = Self.sharedSession

  private static let sharedSession: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = false
    configuration.urlCache = nil
    configuration.timeoutIntervalForResource = 40
    return URLSession(configuration: configuration)
  }()

  func pull(generation: String?, offerWatch: Bool = true) async throws -> SyncText.Response {
    let query = generation.map { "?wait=20&generation=" + $0 } ?? ""
    let data = try await request(path: "/sync" + query, body: nil, limit: SyncText.responseLimit, offerWatch: offerWatch)
    guard let response = try? JSONDecoder().decode(SyncText.Response.self, from: data) else {
      throw SyncText.Failure.invalid
    }
    guard response.messages.count <= SyncText.countLimit else { throw SyncText.Failure.invalid }
    return response
  }

  func acknowledge(_ ack: SyncText.Ack) async throws {
    _ = try await request(path: "/sync/ack", body: JSONEncoder().encode(ack), limit: 1024)
  }

  func watchRequest(generation: String) throws -> URLRequest {
    guard config.sync == true, SyncText.boxID(generation),
          var parts = URLComponents(string: "\(config.url)/v1/spaces/\(config.space)/sync/watch") else {
      throw URLError(.badURL)
    }
    parts.scheme = parts.scheme == "https" ? "wss" : "ws"
    parts.queryItems = [.init(name: "generation", value: generation)]
    guard let url = parts.url else { throw URLError(.badURL) }
    var request = URLRequest(url: url, timeoutInterval: 320)
    request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    return request
  }

  private static let watchSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.urlCache = nil
    config.timeoutIntervalForResource = 330
    return URLSession(configuration: config, delegate: NoRedirectSessionDelegate.shared, delegateQueue: nil)
  }()

  func watchSocket(generation: String) throws -> URLSessionWebSocketTask {
    let task = Self.watchSession.webSocketTask(with: try watchRequest(generation: generation))
    task.maximumMessageSize = 64
    return task
  }

  // The socket carries only a hint. On any wake, reconnect or safety timeout
  // the caller goes back through the authenticated pull and durable ACK.
  func waitForChange(_ task: URLSessionWebSocketTask) async throws {
    func read(seconds: Int) async throws -> String? {
      try await withThrowingTaskGroup(of: String?.self) { group in
        group.addTask {
          try await withTaskCancellationHandler {
            guard case let .string(frame) = try await task.receive() else { throw URLError(.badServerResponse) }
            return frame
          } onCancel: { task.cancel(with: .goingAway, reason: nil) }
        }
        group.addTask { try await Task.sleep(for: .seconds(seconds)); return nil }
        defer { group.cancelAll() }
        return try await group.next() ?? nil
      }
    }
    let previous = try rateLimit.beforeRequest(config.space)
    defer {
      task.cancel(with: .normalClosure, reason: nil)
      if let http = task.response as? HTTPURLResponse, http.statusCode == 429 {
        rateLimit.afterResponse(config.space, previous: previous, status: 429,
          retryAfter: http.value(forHTTPHeaderField: "Retry-After"), publicHello: false)
      }
    }
    task.resume()
    switch try await read(seconds: 10) {
    case "sync": return
    case "ready":
      if let event = try await read(seconds: 300), event != "sync" { throw URLError(.badServerResponse) }
    default: throw URLError(.badServerResponse)
    }
  }

  private func request(path: String, body: Data?, limit: Int, offerWatch: Bool = false) async throws -> Data {
    guard let url = URL(string: "\(config.url)/v1/spaces/\(config.space)\(path)") else {
      throw SyncText.Failure.invalid
    }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    if offerWatch { request.setValue("1", forHTTPHeaderField: "X-Tacit-Sync-Watch") }
    request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    if let body {
      request.httpMethod = "POST"
      request.httpBody = body
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let previous = try rateLimit.beforeRequest(config.space)
    let (bytes, response) = try await session.bytes(for: request, delegate: NoRedirectSessionDelegate.shared)
    guard let http = response as? HTTPURLResponse else { throw SyncText.Failure.invalid }
    let status = http.statusCode
    rateLimit.afterResponse(config.space, previous: previous, status: status,
      retryAfter: http.value(forHTTPHeaderField: "Retry-After"), publicHello: false)
    switch status {
    case 200: break
    case 401, 403, 409: throw SyncText.Failure.unauthorized
    default: throw RelayMailboxError.httpError(status: status)
    }
    guard response.expectedContentLength <= Int64(limit) else { throw SyncText.Failure.invalid }
    var data = Data()
    for try await byte in bytes {
      guard data.count < limit else { throw SyncText.Failure.invalid }
      data.append(byte)
    }
    return data
  }
}

struct SyncTextSnapshot: Codable {
  struct Copy: Codable {
    let id: String
    let version: String?
    let revision: Int64
    let received: Date
    let deleted: Bool
    var purged: Bool?
    var row: DesktopHistory.Row?
  }

  let scope: String
  var grant: SyncText.Grant
  var blocked = false
  var copies: [String: Copy] = [:]

  var nextExpiry: Date? {
    copies.values.lazy.filter { $0.row != nil }.map {
      min(grant.expiry, $0.received.addingTimeInterval(SyncText.lifetime))
    }.min()
  }

  mutating func hide(where shouldHide: (Copy) throws -> Bool) rethrows -> [String] {
    var removed: [String] = []
    for key in Array(copies.keys) {
      guard let copy = copies[key], copy.row != nil, try shouldHide(copy) else { continue }
      copies[key]?.row = nil
      removed.append(copy.id)
    }
    return removed
  }

  mutating func suppress(now: Date) -> [String] {
    let all = blocked || grant.expiry <= now
    return hide { all || $0.received.addingTimeInterval(SyncText.lifetime) <= now }
  }
}
