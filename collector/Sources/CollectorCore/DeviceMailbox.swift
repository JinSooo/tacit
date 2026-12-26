import Foundation

/// 信箱单条消息摘要。
public struct RelayMessageMeta: Codable, Equatable, Sendable {
  public let id: String
  public let size: Int
  public let cursor: String?

  public init(id: String, size: Int, cursor: String? = nil) {
    self.id = id
    self.size = size
    self.cursor = cursor
  }
}

public enum RelayMailboxError: Error, Equatable, Sendable {
  case unauthorized(status: Int)
  case rateLimited(status: Int, retryAfter: String? = nil)
  case notFound
  case httpError(status: Int)
  case transportError(String)
  case invalidResponse
}

/// Shared by all HTTP clients of one remote session, keyed by relay space.
final class RelayMailboxRateLimit: @unchecked Sendable {
  final class Cooldown: Sendable {
    let until: Date
    let delay: TimeInterval

    init(until: Date, delay: TimeInterval) {
      self.until = until
      self.delay = delay
    }
  }

  private let clock: @Sendable () -> Date
  private let lock = NSLock()
  private var limits: [String: Cooldown] = [:]

  init(clock: @escaping @Sendable () -> Date) { self.clock = clock }

  func isPaused(_ space: String) -> Bool {
    lock.withLock { limits[space].map { $0.until > clock() } ?? false }
  }

  func beforeRequest(_ space: String) throws -> Cooldown? {
    try lock.withLock {
      let previous = limits[space]
      if let previous, previous.until > clock() { throw RelayMailboxError.rateLimited(status: 429) }
      return previous
    }
  }

  func afterResponse(_ space: String, previous: Cooldown?, status: Int, retryAfter: String?, publicHello: Bool) {
    lock.withLock {
      let current = limits[space]
      if status == 429 {
        // A concurrent success may have reset the delay while this request was in flight.
        guard current == nil || current === previous else { return }
        let now = clock()
        let delay = min((current?.delay ?? 30) * 2, 3600)
        let wait = max(delay, Self.retryAfterSeconds(retryAfter, now: now))
        limits[space] = .init(until: now.addingTimeInterval(wait), delay: delay)
      } else if !publicHello, (200..<300).contains(status), current === previous {
        limits[space] = nil
      }
    }
  }

  func forget(_ space: String) {
    lock.withLock { limits[space] = nil }
  }

  private static func retryAfterSeconds(_ header: String?, now: Date) -> TimeInterval {
    guard let value = header?.trimmingCharacters(in: .whitespaces), !value.isEmpty else { return 0 }
    let cap: TimeInterval = 6 * 3600
    if value.utf8.allSatisfy({ (48...57).contains($0) }) {
      return min(TimeInterval(value) ?? cap, cap)
    }
    guard value.utf8.count == 29 else { return 0 }
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
    guard let date = formatter.date(from: value), formatter.string(from: date) == value else { return 0 }
    return min(max(0, date.timeIntervalSince(now)), cap)
  }
}

/// 可注入的中转信箱客户端协议（6.8.3）。
public protocol RelayMailboxClient: Sendable {
  func listDownMessages(after: String?, limit: Int) async throws -> (messages: [RelayMessageMeta], next: String?)
  func getDownMessage(id: String) async throws -> Data
  func deleteDownMessage(id: String) async throws
  func putUpMessage(id: String, data: Data) async throws
}

/// 标准 HTTP 中转信箱客户端（对应 6.8.3 接口）。
public struct HTTPRelayMailboxClient: RelayMailboxClient, Sendable {
  public let config: DeviceRelayConfig
  public let requestTimeout: TimeInterval
  private let session: URLSession
  private let rateLimit: RelayMailboxRateLimit?

  private static let sharedSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    return URLSession(configuration: config)
  }()

  private struct ListResponse: Decodable {
    let messages: [RelayMessageMeta]
    let next: String?
  }

  public init(config: DeviceRelayConfig, session: URLSession? = nil, requestTimeout: TimeInterval = 20) {
    self.init(config: config, session: session, requestTimeout: requestTimeout, rateLimit: nil)
  }

  init(config: DeviceRelayConfig, session: URLSession? = nil, requestTimeout: TimeInterval = 20,
       rateLimit: RelayMailboxRateLimit?) {
    self.config = config
    self.session = session ?? Self.sharedSession
    self.requestTimeout = requestTimeout
    self.rateLimit = rateLimit
  }

  public func messageByteLimit() async throws -> Int {
    struct Hello: Decodable {
      struct Limits: Decodable { let message_bytes: Int }
      let tacit_relay: Int
      let limits: Limits
    }
    guard let url = URL(string: config.url + "/v1/hello") else { throw RelayMailboxError.invalidResponse }
    let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: requestTimeout)
    let data = try await perform(request, publicHello: true)
    guard let hello = try? JSONDecoder().decode(Hello.self, from: data),
          hello.tacit_relay == 1, hello.limits.message_bytes > 0 else { throw RelayMailboxError.invalidResponse }
    return hello.limits.message_bytes
  }

  public func listDownMessages(after: String? = nil, limit: Int = 100) async throws -> (messages: [RelayMessageMeta], next: String?) {
    let clamped = max(1, min(100, limit))
    var query = "limit=\(clamped)"
    if let after {
      guard after.utf8.count <= 15, !after.isEmpty,
            after.utf8.allSatisfy({ (48...57).contains($0) }) else { throw RelayMailboxError.invalidResponse }
      query = "after=\(after)&\(query)"
    }
    guard let url = URL(string: "\(config.url)/v1/spaces/\(config.space)/boxes/\(config.down)/messages?\(query)") else {
      throw RelayMailboxError.invalidResponse
    }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: requestTimeout)
    req.httpMethod = "GET"
    req.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    let data = try await perform(req)
    do {
      let decoded = try JSONDecoder().decode(ListResponse.self, from: data)
      return (decoded.messages, decoded.next)
    } catch {
      throw RelayMailboxError.invalidResponse
    }
  }

  public func getDownMessage(id: String) async throws -> Data {
    guard let url = URL(string: "\(config.url)/v1/spaces/\(config.space)/boxes/\(config.down)/messages/\(id)") else {
      throw RelayMailboxError.invalidResponse
    }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: requestTimeout)
    req.httpMethod = "GET"
    req.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    let data = try await perform(req)
    guard data.count <= DeviceProtocol.maxEnvelopeBytes else { throw RelayMailboxError.invalidResponse }
    return data
  }

  public func deleteDownMessage(id: String) async throws {
    guard let url = URL(string: "\(config.url)/v1/spaces/\(config.space)/boxes/\(config.down)/messages/\(id)") else {
      throw RelayMailboxError.invalidResponse
    }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: requestTimeout)
    req.httpMethod = "DELETE"
    req.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    _ = try await perform(req, accepting: [200, 204, 404])
  }

  public func putUpMessage(id: String, data: Data) async throws {
    guard let url = URL(string: "\(config.url)/v1/spaces/\(config.space)/boxes/\(config.up)/messages/\(id)") else {
      throw RelayMailboxError.invalidResponse
    }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: requestTimeout)
    req.httpMethod = "PUT"
    req.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = data
    _ = try await perform(req, accepting: [200, 201])
  }

  private func perform(_ request: URLRequest, accepting statuses: Set<Int> = [200],
                       publicHello: Bool = false) async throws -> Data {
    let previous = try rateLimit?.beforeRequest(config.space)
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await session.data(for: request, delegate: NoRedirectSessionDelegate.shared)
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch {
      throw RelayMailboxError.transportError(error.localizedDescription)
    }
    guard let http = response as? HTTPURLResponse else {
      throw RelayMailboxError.invalidResponse
    }
    let status = http.statusCode
    let retryAfter = status == 429 ? http.value(forHTTPHeaderField: "Retry-After") : nil
    rateLimit?.afterResponse(config.space, previous: previous, status: status, retryAfter: retryAfter, publicHello: publicHello)
    guard statuses.contains(status) else { throw classify(status, retryAfter: retryAfter) }
    return data
  }

  private func classify(_ status: Int, retryAfter: String?) -> RelayMailboxError {
    switch status {
    case 401, 403: return .unauthorized(status: status)
    case 404: return .notFound
    case 429, 507: return .rateLimited(status: status, retryAfter: retryAfter)
    default: return .httpError(status: status)
    }
  }
}

/// 经中转信箱收发的 `DeviceTransport` 实现（6.8.5 / 6.9.3，单条上限 1 MiB，默认等待回复 20 秒）。
public struct RelayDeviceTransport: DeviceTransport, Sendable {
  public static let maxRelayEnvelopeBytes = 1024 * 1024

  public let maxEnvelopeBytes: Int
  public let replyTimeout: TimeInterval
  public let pollInterval: TimeInterval
  private let mailbox: any RelayMailboxClient
  private let onDelivered: (@Sendable () async -> Void)?

  public init(
    mailbox: any RelayMailboxClient,
    replyTimeout: TimeInterval = 20,
    pollInterval: TimeInterval = 0.25,
    maxEnvelopeBytes: Int = RelayDeviceTransport.maxRelayEnvelopeBytes,
    onDelivered: (@Sendable () async -> Void)? = nil
  ) {
    self.mailbox = mailbox
    self.onDelivered = onDelivered
    self.replyTimeout = replyTimeout
    self.pollInterval = pollInterval
    self.maxEnvelopeBytes = maxEnvelopeBytes
  }

  func reportingDelivery(_ callback: (@Sendable () async -> Void)?) -> Self {
    Self(mailbox: mailbox, replyTimeout: replyTimeout, pollInterval: pollInterval,
         maxEnvelopeBytes: maxEnvelopeBytes, onDelivered: callback)
  }

  func confirmAuthenticatedReply(_ nonce: String) async {
    try? await mailbox.deleteDownMessage(id: nonce)
  }

  public func send(_ request: SealedDeviceRequest) async throws -> DeviceTransportResponse {
    if request.wireData.count > maxEnvelopeBytes {
      throw DeviceClientError.envelopeTooLarge(message: nil)
    }
    do {
      try await mailbox.putUpMessage(id: request.nonce, data: request.wireData)
    } catch RelayMailboxError.unauthorized(status: 401) {
      throw RelayMailboxError.unauthorized(status: 401)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw DeviceClientError.transportError("信箱发送失败：\(error)")
    }
    await onDelivered?()
    let deadline = Date().addingTimeInterval(replyTimeout)
    while Date() < deadline {
      do {
        let data = try await mailbox.getDownMessage(id: request.nonce)
        return DeviceTransportResponse(statusCode: 200, body: data)
      } catch RelayMailboxError.notFound {
        try await Task.sleep(nanoseconds: UInt64(max(0.02, pollInterval) * 1_000_000_000))
      } catch RelayMailboxError.unauthorized(status: 401) {
        throw RelayMailboxError.unauthorized(status: 401)
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        throw DeviceClientError.transportError("信箱等待回复失败：\(error)")
      }
    }
    throw DeviceClientError.transportError("等待信箱回复超时")
  }
}
