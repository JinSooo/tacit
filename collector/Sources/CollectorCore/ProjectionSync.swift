import CryptoKit
import Foundation
import os

// MARK: - 内存原文 LRU 缓存（6.9.6：上限 50 MiB 或 200 条、闲置 10 分钟过期、不落盘）

/// 按需读取原文（`records.get` 等）的内存 LRU 缓存，不落盘。
public final class RawReadMemoryCache: @unchecked Sendable {
  public static let defaultMaxBytes = 50 * 1024 * 1024
  public static let defaultMaxEntries = 200
  public static let defaultIdleTTL: TimeInterval = 10 * 60

  private final class Node {
    let key: String
    var data: Data
    var recordIDs: Set<String>
    var invalidateOnAnyRecordGone: Bool
    var lastAccessedAt: Date
    var prev: Node?
    var next: Node?

    init(
      key: String,
      data: Data,
      recordIDs: Set<String>,
      invalidateOnAnyRecordGone: Bool,
      lastAccessedAt: Date
    ) {
      self.key = key
      self.data = data
      self.recordIDs = recordIDs
      self.invalidateOnAnyRecordGone = invalidateOnAnyRecordGone
      self.lastAccessedAt = lastAccessedAt
    }
  }

  public let maxBytes: Int
  public let maxEntries: Int
  public let idleTTL: TimeInterval

  private let clock: @Sendable () -> Date
  private let lock = NSLock()
  private var map: [String: Node] = [:]
  private var head: Node? // MRU
  private var tail: Node? // LRU
  private var currentBytes: Int = 0
  private var retired = false

  public init(
    maxBytes: Int = RawReadMemoryCache.defaultMaxBytes,
    maxEntries: Int = RawReadMemoryCache.defaultMaxEntries,
    idleTTL: TimeInterval = RawReadMemoryCache.defaultIdleTTL,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.maxBytes = max(1, maxBytes)
    self.maxEntries = max(1, maxEntries)
    self.idleTTL = max(0, idleTTL)
    self.clock = clock
  }

  public var count: Int {
    lock.lock(); defer { lock.unlock() }
    purgeExpiredLocked(now: clock())
    return map.count
  }

  public var totalBytes: Int {
    lock.lock(); defer { lock.unlock() }
    purgeExpiredLocked(now: clock())
    return currentBytes
  }

  public func get(_ key: String) -> Data? {
    lock.lock(); defer { lock.unlock() }
    let now = clock()
    purgeExpiredLocked(now: now)
    guard let node = map[key] else { return nil }
    node.lastAccessedAt = now
    moveToHeadLocked(node)
    return node.data
  }

  /// 写入缓存。单条超过 `maxBytes` 时不写入（并移除旧值）。
  public func set(
    _ key: String,
    data: Data,
    recordIDs: Set<String> = [],
    invalidateOnAnyRecordGone: Bool = false
  ) {
    lock.lock(); defer { lock.unlock() }
    let now = clock()
    purgeExpiredLocked(now: now)

    if let existing = map[key] {
      removeNodeLocked(existing)
    }
    guard !retired, data.count <= maxBytes else { return }

    let node = Node(
      key: key,
      data: data,
      recordIDs: recordIDs,
      invalidateOnAnyRecordGone: invalidateOnAnyRecordGone,
      lastAccessedAt: now
    )
    insertAtHeadLocked(node)
    evictOverflowLocked()
  }

  /// 收到 `record_gone` 时清除受影响的缓存项（含对应单条记录及受影响的列表/查询）。
  public func evict(recordIDs goneIDs: [String]) {
    guard !goneIDs.isEmpty else { return }
    let goneSet = Set(goneIDs)
    lock.lock(); defer { lock.unlock() }
    let toRemove = map.values.filter { node in
      node.invalidateOnAnyRecordGone || goneSet.contains(node.key) || !node.recordIDs.isDisjoint(with: goneSet)
    }
    for node in toRemove {
      removeNodeLocked(node)
    }
  }

  /// 修正会影响按 ID 读取的权限和版本，以及包含该记录的录音全文。
  fileprivate func evictCorrection(for recordID: String) {
    lock.withLock {
      let affected = map.values.filter {
        $0.recordIDs.contains(recordID) && ($0.key.hasPrefix("record:") || $0.key.hasPrefix("conversations.detail:"))
      }
      for node in affected { removeNodeLocked(node) }
    }
  }

  /// 清空全部列表/查询类缓存项（不影响按 ID 缓存的单条不可变记录）。
  public func evictQueries() {
    lock.lock(); defer { lock.unlock() }
    let toRemove = map.values.filter(\.invalidateOnAnyRecordGone)
    for node in toRemove {
      removeNodeLocked(node)
    }
  }

  /// 清空全部内存缓存（锁屏、关窗、设备移除或重置时调用）。
  public func clear() {
    lock.withLock { clearLocked() }
  }

  public func retire() {
    lock.withLock {
      retired = true
      clearLocked()
    }
  }

  private func clearLocked() {
    map.removeAll()
    head = nil
    tail = nil
    currentBytes = 0
  }

  private func purgeExpiredLocked(now: Date) {
    while let node = tail {
      if now.timeIntervalSince(node.lastAccessedAt) >= idleTTL {
        removeNodeLocked(node)
      } else {
        break
      }
    }
  }

  private func evictOverflowLocked() {
    while map.count > maxEntries || currentBytes > maxBytes {
      guard let oldest = tail else { break }
      removeNodeLocked(oldest)
    }
  }

  private func insertAtHeadLocked(_ node: Node) {
    map[node.key] = node
    currentBytes += node.data.count
    node.prev = nil
    node.next = head
    head?.prev = node
    head = node
    if tail == nil { tail = node }
  }

  private func moveToHeadLocked(_ node: Node) {
    guard head !== node else { return }
    node.prev?.next = node.next
    node.next?.prev = node.prev
    if tail === node { tail = node.prev }
    node.prev = nil
    node.next = head
    head?.prev = node
    head = node
  }

  private func removeNodeLocked(_ node: Node) {
    map.removeValue(forKey: node.key)
    currentBytes -= node.data.count
    node.prev?.next = node.next
    node.next?.prev = node.prev
    if head === node { head = node.next }
    if tail === node { tail = node.prev }
    node.prev = nil
    node.next = nil
  }
}

// MARK: - 实时事件流（直连 `/v1/device/events`）

/// 中枢经 `/v1/device/events` 推送的轻量变更通知（6.9.5）。
public struct ProjectionEvent: Codable, Equatable, Sendable {
  public let seq: Int64
  public let epoch: Int64
  public let urgent: Bool

  public init(seq: Int64, epoch: Int64, urgent: Bool) {
    self.seq = seq
    self.epoch = epoch
    self.urgent = urgent
  }
}

/// 可注入的事件流传输层，便于在单测中模拟连接成功、断线降级与 1008 移除。
public protocol ProjectionEventStream: Sendable {
  /// 使用首帧鉴权信封建立订阅，返回推送事件流；连接断开或失败时流抛出错误结束。
  func subscribe(authEnvelope: Data) async throws -> AsyncThrowingStream<ProjectionEvent, Error>
}

/// 基于 `URLSessionWebSocketTask` 的直连事件流（`GET /v1/device/events`）。
public struct URLSessionProjectionEventStream: ProjectionEventStream, Sendable {
  public let origin: URL
  private let session: URLSession
  private let rejectsRedirects: Bool

  private static let sharedSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    return URLSession(configuration: config)
  }()

  public init(origin: URL, session: URLSession? = nil, rejectsRedirects: Bool = false) throws {
    guard let normalized = DevicePairingInvitation.normalizeOrigin(origin.absoluteString) else {
      throw DeviceClientError.invalidRequest("中枢直连地址无效")
    }
    self.origin = normalized
    self.session = session ?? Self.sharedSession
    self.rejectsRedirects = rejectsRedirects
  }

  public func subscribe(authEnvelope: Data) async throws -> AsyncThrowingStream<ProjectionEvent, Error> {
    guard var components = URLComponents(url: origin, resolvingAgainstBaseURL: false) else {
      throw DeviceClientError.invalidRequest("无法构造事件流地址")
    }
    components.scheme = components.scheme == "https" ? "wss" : "ws"
    components.path = "/v1/device/events"
    guard let wsURL = components.url,
          let authText = String(data: authEnvelope, encoding: .utf8) else {
      throw DeviceClientError.invalidRequest("事件流鉴权帧无效")
    }

    let task = session.webSocketTask(with: wsURL)
    if rejectsRedirects { task.delegate = NoRedirectSessionDelegate.shared }
    task.resume()
    do {
      try await task.send(.string(authText))
    } catch {
      task.cancel(with: .goingAway, reason: nil)
      throw DeviceClientError.transportError("事件流鉴权发送失败：\(error.localizedDescription)")
    }

    return AsyncThrowingStream { continuation in
      let reader = Task {
        let decoder = JSONDecoder()
        do {
          while !Task.isCancelled {
            let message = try await task.receive()
            let data: Data
            switch message {
            case .string(let text):
              data = Data(text.utf8)
            case .data(let raw):
              data = raw
            @unknown default:
              continue
            }
            if let event = try? decoder.decode(ProjectionEvent.self, from: data) {
              continuation.yield(event)
            }
          }
          continuation.finish()
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in
        reader.cancel()
        task.cancel(with: .normalClosure, reason: nil)
      }
    }
  }
}

// MARK: - 中转信箱 `down` 下推消息与传输（6.8 / 6.9.5）

/// 中转信箱 `down` 中的 `projection.delta` 明文。
public struct ProjectionRelayDelta: Codable, Equatable, Sendable {
  public let epoch: Int64
  public let fromSeq: Int64
  public let toSeq: Int64
  public let changes: [ProjectionChange]
  public let more: Bool

  private enum CodingKeys: String, CodingKey {
    case epoch
    case fromSeq = "from_seq"
    case toSeq = "to_seq"
    case changes
    case more
  }

  public init(epoch: Int64, fromSeq: Int64, toSeq: Int64, changes: [ProjectionChange], more: Bool) {
    self.epoch = epoch
    self.fromSeq = fromSeq
    self.toSeq = toSeq
    self.changes = changes
    self.more = more
  }
}

/// 中转信箱 `down` 中的 `projection.invalidate` 明文。
public struct ProjectionRelayInvalidate: Codable, Equatable, Sendable {
  public let epoch: Int64
  public let toSeq: Int64
  public let items: [ProjectionInvalidateItem]

  private enum CodingKeys: String, CodingKey {
    case epoch
    case toSeq = "to_seq"
    case items
  }

  public init(epoch: Int64, toSeq: Int64, items: [ProjectionInvalidateItem]) {
    self.epoch = epoch
    self.toSeq = toSeq
    self.items = items
  }
}

/// 中转信箱 `down` 中的 `projection.hint` 明文。
public struct ProjectionRelayHint: Codable, Equatable, Sendable {
  public let epoch: Int64
  public let latestSeq: Int64

  private enum CodingKeys: String, CodingKey {
    case epoch
    case latestSeq = "latest_seq"
  }

  public init(epoch: Int64, latestSeq: Int64) {
    self.epoch = epoch
    self.latestSeq = latestSeq
  }
}

/// 信箱 `down` 里的中枢主动推送消息类型（6.8.7 / 6.9.5）。
public enum RelayPushMessage: Equatable, Sendable {
  case delta(ProjectionRelayDelta)
  case invalidate(ProjectionRelayInvalidate)
  case hint(ProjectionRelayHint)
  case reset(epoch: Int64)
  case relayMoved(DeviceRelayConfig?)
  case unknown(kind: String)

  private struct KindProbe: Decodable {
    let kind: String
  }

  private struct ResetWire: Decodable {
    let epoch: Int64
  }

  private struct MovedWire: Decodable {
    let relay: DeviceRelayConfig?

    init(from decoder: Decoder) throws {
      enum Key: CodingKey { case relay }
      let values = try decoder.container(keyedBy: Key.self)
      if try values.decodeNil(forKey: .relay) { relay = nil }
      else { relay = try values.decode(DeviceRelayConfig.self, forKey: .relay) }
    }
  }

  public static func decode(from plaintext: Data) throws -> RelayPushMessage {
    let decoder = JSONDecoder()
    let probe = try decoder.decode(KindProbe.self, from: plaintext)
    switch probe.kind {
    case "projection.delta":
      return .delta(try decoder.decode(ProjectionRelayDelta.self, from: plaintext))
    case "projection.invalidate":
      return .invalidate(try decoder.decode(ProjectionRelayInvalidate.self, from: plaintext))
    case "projection.hint":
      return .hint(try decoder.decode(ProjectionRelayHint.self, from: plaintext))
    case "projection.reset":
      let wire = try decoder.decode(ResetWire.self, from: plaintext)
      return .reset(epoch: wire.epoch)
    case "relay.moved":
      let wire = try decoder.decode(MovedWire.self, from: plaintext)
      return .relayMoved(wire.relay)
    default:
      return .unknown(kind: probe.kind)
    }
  }
}

// MARK: - 6.10.2 连接选择顺序

/// 6.10.2 规定的连接端点选择结果。
public enum SelectedHubEndpoint: Equatable, Sendable {
  case localFastPath(URL)
  case direct(URL)
  case relay(DeviceRelayConfig)
}

/// 按 6.10.2 顺序挑选可达的中枢连接：本机快路 → 上次成功地址 → 邀请地址 → Bonjour 地址 → 手填地址 → 信箱。
public enum ProjectionEndpointSelector {
  public static func select(
    localPort: Int?,
    lastSuccessful: URL? = nil,
    inviteAddresses: [URL] = [],
    bonjourAddresses: [URL] = [],
    manualAddresses: [URL] = [],
    relay: DeviceRelayConfig? = nil,
    expectedHubID: String,
    probe: @Sendable (URL, String) async -> Bool
  ) async -> SelectedHubEndpoint? {
    if let localPort, (1...65535).contains(localPort),
       let loopback = URL(string: "http://127.0.0.1:\(localPort)") {
      if await probe(loopback, expectedHubID) {
        return .localFastPath(loopback)
      }
    }
    var seen = Set<String>()
    var candidates: [URL] = []
    for raw in [lastSuccessful].compactMap({ $0 }) + inviteAddresses + bonjourAddresses + manualAddresses {
      if let normalized = DevicePairingInvitation.normalizeOrigin(raw.absoluteString),
         seen.insert(normalized.absoluteString).inserted {
        candidates.append(normalized)
      }
    }
    for candidate in candidates {
      if await probe(candidate, expectedHubID) {
        return .direct(candidate)
      }
    }
    if let relay {
      return .relay(relay)
    }
    return nil
  }
}

/// The remote viewer's direct subscription follows the same endpoint as its encrypted requests.
public struct RemoteProjectionEventStream: ProjectionEventStream {
  public let deviceSession: RemoteDeviceSession
  private let session: URLSession?

  public init(deviceSession: RemoteDeviceSession, session: URLSession? = nil) {
    self.deviceSession = deviceSession
    self.session = session
  }

  public func subscribe(authEnvelope: Data) async throws -> AsyncThrowingStream<ProjectionEvent, Error> {
    guard case .direct(let origin) = try await deviceSession.selectedEndpoint() else {
      throw RemoteDeviceSession.Failure.unavailable
    }
    return try await URLSessionProjectionEventStream(origin: origin, session: session, rejectsRedirects: true)
      .subscribe(authEnvelope: authEnvelope)
  }
}

// MARK: - 同步引擎（ProjectionSync）

/// 前后台状态（由调用方通知）：前台 30 秒轮询，后台 5 分钟轮询。
public enum ProjectionSyncAppState: Equatable, Sendable {
  case foreground
  case background
}

/// 一次拉取循环的汇总结果。
public struct ProjectionSyncResult: Equatable, Sendable {
  public let pagesFetched: Int
  public let upsertedCount: Int
  public let deletedCount: Int
  public let goneRecordIDs: [String]
  public let cursor: ProjectionCursor
  public let didReset: Bool

  public init(
    pagesFetched: Int,
    upsertedCount: Int,
    deletedCount: Int,
    goneRecordIDs: [String],
    cursor: ProjectionCursor,
    didReset: Bool
  ) {
    self.pagesFetched = pagesFetched
    self.upsertedCount = upsertedCount
    self.deletedCount = deletedCount
    self.goneRecordIDs = goneRecordIDs
    self.cursor = cursor
    self.didReset = didReset
  }
}

/// 单条信箱推送消息的处理结果。
public enum RelayPushOutcome: Equatable, Sendable {
  case appliedDelta(ProjectionApplyResult, followedUpPull: ProjectionSyncResult?)
  case pulledForGap(ProjectionSyncResult)
  case invalidated(ProjectionApplyResult, followedUpPull: ProjectionSyncResult?)
  case pulledFromHint(ProjectionSyncResult?)
  case resetAndPulled(ProjectionSyncResult)
  case relayMoved(DeviceRelayConfig?)
  case ignored
}

/// 一轮信箱 `down` 扫描结果。
public struct RelayDownPollResult: Equatable, Sendable {
  public let processedMessages: Int
  public let outcomes: [RelayPushOutcome]
  public let relayDisabled: Bool

  public init(processedMessages: Int, outcomes: [RelayPushOutcome], relayDisabled: Bool) {
    self.processedMessages = processedMessages
    self.outcomes = outcomes
    self.relayDisabled = relayDisabled
  }
}

/// `records.get` 拼接多页后的结果。
public struct RawRecordsGetResult: Equatable, Sendable {
  public let records: [String: DeviceJSON]
  public let missing: [String]

  public init(records: [String: DeviceJSON], missing: [String]) {
    self.records = records
    self.missing = missing
  }
}

/// 同步触发清空时的原因。
public enum ProjectionWipeReason: Equatable, Sendable {
  case deviceRemoved
  case roleDowngraded
  case hubChanged(expected: String, actual: String)
  case serverReset(newEpoch: Int64)
}

private struct AckReply: Decodable {
  let ok: Bool
}

/// 6.11：只有明确标为 projection.reset 的控制消息才代表降为采集。
private struct ProjectionPullWire: Decodable {
  private struct Control: Decodable { let kind: String? }
  let page: ProjectionPage
  let downgraded: Bool

  init(from decoder: Decoder) throws {
    page = try ProjectionPage(from: decoder)
    downgraded = page.reset && !page.more && (try? Control(from: decoder).kind) == "projection.reset"
  }
}

private struct RecordsGetPageWire: Decodable {
  let records: [DeviceJSON]
  let missing: [String]
  let next_cursor: String?
}

/// Mac 查看端同步引擎：驱动 `projection.pull` / `projection.ack`、`/v1/device/events` 订阅、轮询退避、信箱 `down` 处理与按需原文内存 LRU。
public actor ProjectionSync {
  public static let defaultForegroundPollInterval: TimeInterval = 30
  public static let defaultBackgroundPollInterval: TimeInterval = 5 * 60

  public nonisolated let client: DeviceClient
  public nonisolated let cache: ProjectionCache
  public nonisolated let rawCache: RawReadMemoryCache
  public nonisolated let foregroundPollInterval: TimeInterval
  public nonisolated let backgroundPollInterval: TimeInterval
  public nonisolated let pullLimit: Int
  public nonisolated let windowDays: Int

  public private(set) var appState: ProjectionSyncAppState = .foreground
  public private(set) var isUsingEventStream: Bool = false
  public private(set) var isRelayDisabled: Bool = false

  private let eventStream: (any ProjectionEventStream)?
  private let relayMailbox: (any RelayMailboxClient)?
  private let deviceSession: RemoteDeviceSession?
  private let clock: @Sendable () -> Date
  private let retireOnAccessLoss: Bool
  private let onWipe: (@Sendable (ProjectionWipeReason) async -> Void)?
  private let onRelayMoved: (@Sendable (DeviceRelayConfig?) async -> Void)?
  private let onUpdate: (@Sendable (ProjectionSyncResult) async -> Void)?
  private var initialSyncTask: Task<Void, Error>?
  private var writeGuard: Bool?
  private let pendingRecords: (@Sendable () throws -> [[String: DeviceJSON]])?

  private func canUseOfflineRecords(_ error: Error) -> Bool {
    guard pendingRecords != nil, !Task.isCancelled else { return false }
    switch error {
    case DeviceClientError.transportError, RemoteDeviceSession.Failure.unavailable,
         RemoteDeviceSession.Failure.awaitingReceipt, RelayMailboxError.transportError:
      return true
    default: return false
    }
  }

  private func offlineRecords(ids: Set<String>? = nil, includeSync: Bool = false) throws -> [String: DesktopHistory.Row] {
    try validateCacheWrite()
    var rows: [String: DesktopHistory.Row] = [:]
    if includeSync {
      for row in try cache.syncRows(ids: ids) {
        if let id = row["id"]?.stringValue { rows[id] = row }
      }
    }
    rows.merge(try DesktopHistory.merged(cache.historyRecords(pending: pendingRecords?() ?? [], ids: ids))) { _, formal in formal }
    try validateCacheWrite()
    return rows
  }


  /// A cold session may already have a diary on disk. Never infer support from that cache.
  public func supportsWriteGuard() async throws -> Bool {
    // A legacy hub can upgrade while this window stays open. A stale negative
    // would strip the expected version just as another device can start editing.
    if writeGuard == true { return true }
    _ = try await pullToLatest()
    guard let writeGuard else { throw CancellationError() }
    return writeGuard
  }
  private var loopTask: Task<Void, Never>?
  private var activePulls = 0
  private var issuedPulls: UInt64 = 0
  private var lastSuccessfulPull: UInt64 = 0
  // A desktop can keep its local history after a role reset. Only a new
  // authenticated pull started after that reset may authorize new transfers.
  private let recordingRevokedThrough = OSAllocatedUnfairLock(initialState: UInt64(0))
  package var recordingBackupSession: (session: RemoteDeviceSession, allowed: @Sendable () -> Bool)? {
    let revoked = recordingRevokedThrough, receipt = lastSuccessfulPull
    guard let deviceSession, revoked.withLock({ $0 < receipt }), (try? validateCacheWrite()) != nil else { return nil }
    return (deviceSession, { revoked.withLock { $0 < receipt } })
  }

  // A cold start without the main computer must not trap the owner in an
  // active schedule. This handle supplies only the local identity. It cannot
  // create a sender, copy a key, or opt a device in.
  package var pendingRecordingControl: (route: HubBinding.Route, device: String, check: @Sendable () throws -> Void)? {
    guard lastSuccessfulPull == 0, let deviceSession, (try? validateCacheWrite()) != nil,
          recordingRevokedThrough.withLock({ $0 == 0 }) else { return nil }
    let revoked = recordingRevokedThrough
    return (deviceSession.route, deviceSession.link.device_id, {
      guard revoked.withLock({ $0 == 0 }) else { throw HubBinding.Failure.changed }
      try deviceSession.validateRecordingBackup()
    })
  }

  private func revokeRecordingBackup() {
    recordingRevokedThrough.withLock { [issuedPulls] in $0 = issuedPulls }
  }

  private var syncTextTask: Task<Void, Never>?
  private var sleepWakeTask: Task<Void, Never>?
  private var sleepContinuation: CheckedContinuation<Void, Never>?
  private var correctionRevision: UInt64 = 0
  private var projectionReadGeneration: UInt64 = 0
  /// Moves on every withdrawal. A read that started before one may carry the withdrawn text.
  private var withdrawalRevision: UInt64 = 0

  public init(
    client: DeviceClient,
    cache: ProjectionCache,
    rawCache: RawReadMemoryCache = RawReadMemoryCache(),
    eventStream: (any ProjectionEventStream)? = nil,
    relayMailbox: (any RelayMailboxClient)? = nil,
    deviceSession: RemoteDeviceSession? = nil,
    pendingRecords: (@Sendable () throws -> [[String: DeviceJSON]])? = nil,
    foregroundPollInterval: TimeInterval = ProjectionSync.defaultForegroundPollInterval,
    backgroundPollInterval: TimeInterval = ProjectionSync.defaultBackgroundPollInterval,
    pullLimit: Int = 50,
    windowDays: Int = 90,
    clock: @escaping @Sendable () -> Date = { Date() },
    retireOnAccessLoss: Bool = false,
    onWipe: (@Sendable (ProjectionWipeReason) async -> Void)? = nil,
    onRelayMoved: (@Sendable (DeviceRelayConfig?) async -> Void)? = nil,
    onUpdate: (@Sendable (ProjectionSyncResult) async -> Void)? = nil
  ) {
    self.client = client
    self.cache = cache
    self.rawCache = rawCache
    self.eventStream = eventStream
    self.relayMailbox = relayMailbox
    self.deviceSession = deviceSession
    self.pendingRecords = pendingRecords
    self.foregroundPollInterval = max(0.05, foregroundPollInterval)
    self.backgroundPollInterval = max(0.05, backgroundPollInterval)
    self.pullLimit = max(1, min(200, pullLimit))
    self.windowDays = max(1, min(365, windowDays))
    self.clock = clock
    self.retireOnAccessLoss = retireOnAccessLoss
    self.onWipe = onWipe
    self.onRelayMoved = onRelayMoved
    self.onUpdate = onUpdate
  }

  /// 当前有效的轮询间隔（前台 30 秒，后台 5 分钟）。
  public var currentPollInterval: TimeInterval {
    appState == .foreground ? foregroundPollInterval : backgroundPollInterval
  }

  /// 调用方告知前后台切换；切回前台时立即唤醒等待中的轮询定时器。
  public func setAppState(_ newState: ProjectionSyncAppState) async {
    let previous = appState
    appState = newState
    await deviceSession?.setForeground(newState == .foreground)
    if previous != newState && newState == .foreground {
      wakeSleep()
    }
  }

  public func canReadPrivate() async -> Bool {
    guard let deviceSession else { return true }
    if case .direct = try? await deviceSession.selectedEndpoint() { return true }
    return false
  }

  /// 清空按需原文内存 LRU（锁屏或关闭窗口时调用）。
  public func clearMemory() {
    rawCache.clear()
  }

  public func discardRemovedDevice() async throws {
    try await wipeAll(reason: .deviceRemoved)
  }

  /// 确保冷启动至少完成一轮拉取；已有游标时立即返回，并发调用合并为同一次拉取。
  public func ensureInitialSync() async throws {
    if try cache.cursor().epoch > 0 { return }
    if let existing = initialSyncTask {
      try await existing.value
      return
    }
    let task = Task {
      _ = try await self.pullToLatest()
    }
    initialSyncTask = task
    defer { initialSyncTask = nil }
    try await task.value
  }

  /// 核对当前中枢 `hub_id`；若检测到变化则整库 `wipe()` 并清空内存缓存。
  @discardableResult
  public func verifyHubIdentity(_ observedHubID: String? = nil) async throws -> Bool {
    if let observedHubID, observedHubID != client.hubID {
      try await wipeAll(reason: .hubChanged(expected: client.hubID, actual: observedHubID))
      return true
    }
    let wiped = try cache.ensureHubID(client.hubID, createIfMissing: false)
    if wiped {
      rawCache.clear()
      await onWipe?(.hubChanged(expected: client.hubID, actual: client.hubID))
    }
    return wiped
  }

  // MARK: - 拉取循环（projection.pull -> 写缓存 -> projection.ack）

  /// 执行一轮完整拉取直到 `more == false`，每页落盘后立即确认 `projection.ack`。
  @discardableResult
  public func pullToLatest(maxPages: Int = 500) async throws -> ProjectionSyncResult {
    try Task.checkCancellation()
    issuedPulls &+= 1
    let pullID = issuedPulls
    activePulls += 1
    defer { activePulls -= 1 }
    _ = try await verifyHubIdentity()

    var pagesFetched = 0
    var totalUpserted = 0
    var totalDeleted = 0
    var allGone: [String] = []
    var didReset = false
    var resetRetries = 0
    var conflictRetries = 0

    var finalCursor = ProjectionCursor.zero
    do {
      while pagesFetched < maxPages {
        try Task.checkCancellation()
        let generation = projectionReadGeneration
        let current = try cache.cursor()
        var body: [String: DeviceJSON] = [
          "cursor": .int(current.seq),
          "limit": .int(Int64(pullLimit)),
        ]
        if current.epoch > 0 {
          body["epoch"] = .int(current.epoch)
        }
        if current.seq == 0 {
          body["window_days"] = .int(Int64(windowDays))
        }

        if pendingRecords != nil { body["desktop_history"] = try cache.historyRequest() }
        let withdrawnAtStart = withdrawalRevision
        let reply: ProjectionPullWire
        do {
          reply = try await readPage(ProjectionPullWire.self, op: "projection.pull", body: body)
        } catch let error as DeviceClientError {
          if try await handleClientError(error, conflictRetries: &conflictRetries) {
            continue
          }
          throw error
        }
        try Task.checkCancellation()
        try validateCacheWrite()
        guard generation == projectionReadGeneration, withdrawnAtStart == withdrawalRevision,
              try cache.cursor() == current else { continue }
        if let request = body["desktop_history"], try cache.historyRequest() != request { continue }
        let page = reply.page
        writeGuard = page.writeGuard == true

        if page.reset {
          if reply.downgraded { revokeRecordingBackup() }
          if reply.downgraded, pendingRecords == nil {
            try await wipeAll(reason: .roleDowngraded)
            throw DeviceClientError.operationError(op: "projection.pull", status: 403, message: nil)
          }
          didReset = true
          resetRetries += 1
          guard resetRetries <= 3 else {
            throw DeviceClientError.operationError(op: "projection.pull", status: 409, message: "同步窗口连续重置")
          }
          try await wipeForReset(newEpoch: page.epoch)
          continue
        }

        let applied = try cache.applyPage(page, hubID: client.hubID, now: clock())
        if applied.wasReset {
          didReset = true
          withdrawAll()
          resetRetries += 1
          guard resetRetries <= 3 else {
            throw DeviceClientError.operationError(op: "projection.pull", status: 409, message: "同步世代连续变化")
          }
          continue
        }

        pagesFetched += 1
        totalUpserted += applied.upsertedCount
        totalDeleted += applied.deletedCount
        withdraw(applied.goneRecordIDs)
        allGone.append(contentsOf: applied.goneRecordIDs)

        // 落盘后再发送 projection.ack。
        do {
          _ = try await client.send(
            op: "projection.ack",
            body: [
              "epoch": .int(applied.cursor.epoch),
              "cursor": .int(applied.cursor.seq),
            ],
            as: AckReply.self
          )
        } catch let error as DeviceClientError {
          // 确认期间也可能被撤权或换代，按拉取相同的规则处理。
          if try await handleClientError(error, conflictRetries: &conflictRetries) { continue }
          throw error
        }
        // 一页直到确认成功才算完成，否则连续的 ack 冲突会一直耗尽整轮页数。
        conflictRetries = 0

        // Bound history backfill per poll so the viewer need not wait for years of text.
        let historyMore = page.desktopHistory?.next != nil || applied.needsHistoryReplay
        if !page.more && (!historyMore || pagesFetched >= 4) {
          lastSuccessfulPull = max(lastSuccessfulPull, pullID)
          break
        }
      }
      _ = try cache.prune(now: clock())
      finalCursor = try cache.cursor()
    } catch {
      // 前几页已经落盘并确认（游标前移），之后断线或收尾清理出错时，这几页撤下的原文不会再发一次。
      // 先把已经生效的变化告诉界面，再报错，免得删掉的内容还留在屏幕上（2026-12-07 审查发现）。
      if totalUpserted > 0 || totalDeleted > 0 || !allGone.isEmpty || didReset {
        rawCache.evictQueries()
        let cursor = (try? cache.cursor()) ?? .zero
        await onUpdate?(ProjectionSyncResult(pagesFetched: pagesFetched, upsertedCount: totalUpserted, deletedCount: totalDeleted,
                                             goneRecordIDs: allGone, cursor: cursor, didReset: didReset))
      }
      throw error
    }

    let result = ProjectionSyncResult(
      pagesFetched: pagesFetched,
      upsertedCount: totalUpserted,
      deletedCount: totalDeleted,
      goneRecordIDs: allGone,
      cursor: finalCursor,
      didReset: didReset
    )
    if totalUpserted > 0 || totalDeleted > 0 || !allGone.isEmpty || didReset {
      rawCache.evictQueries()
      await onUpdate?(result)
    }
    return result
  }

  /// 处理单条 WebSocket 推送事件：若世代变化、序号推进或标记紧急，立即触发拉取。
  @discardableResult
  public func handleEvent(_ event: ProjectionEvent) async throws -> ProjectionSyncResult? {
    let current = try cache.cursor()
    if event.urgent || event.epoch != current.epoch || event.seq > current.seq {
      return try await pullToLatest()
    }
    return nil
  }

  // MARK: - 信箱 `down` 处理（6.9.5）

  /// 读取并处理中转信箱 `down` 中全部待处理的主动推送消息，处理后逐条删除。
  @discardableResult
  public func pollRelayDown() async throws -> RelayDownPollResult {
    guard let relayMailbox, !isRelayDisabled else {
      return RelayDownPollResult(processedMessages: 0, outcomes: [], relayDisabled: isRelayDisabled)
    }
    _ = try await verifyHubIdentity()

    var after: String? = nil
    var processed = 0
    var outcomes: [RelayPushOutcome] = []

    while true {
      let page: (messages: [RelayMessageMeta], next: String?)
      do {
        page = try await relayMailbox.listDownMessages(after: after, limit: 100)
      } catch RelayMailboxError.unauthorized {
        // 6.8.6：信箱返回 401/403 时停用信箱。
        isRelayDisabled = true
        return RelayDownPollResult(processedMessages: processed, outcomes: outcomes, relayDisabled: true)
      }

      for message in page.messages {
        let wireData: Data
        do {
          wireData = try await relayMailbox.getDownMessage(id: message.id)
        } catch RelayMailboxError.notFound {
          continue
        } catch RelayMailboxError.unauthorized {
          isRelayDisabled = true
          return RelayDownPollResult(processedMessages: processed, outcomes: outcomes, relayDisabled: true)
        }

        guard let plaintext = try? await client.openPushEnvelope(wireData: wireData, messageID: message.id),
              let push = try? RelayPushMessage.decode(from: plaintext) else { continue }
        if case .unknown = push { continue }
        let outcome = try await handleRelayPush(push)
        outcomes.append(outcome)
        processed += 1
        try? await relayMailbox.deleteDownMessage(id: message.id)
      }

      guard let next = page.next, !page.messages.isEmpty else { break }
      after = next
    }

    return RelayDownPollResult(processedMessages: processed, outcomes: outcomes, relayDisabled: isRelayDisabled)
  }

  /// 按 6.9.5 处理单条已解密的信箱主动推送消息。
  @discardableResult
  public func handleRelayPush(_ push: RelayPushMessage) async throws -> RelayPushOutcome {
    _ = try await verifyHubIdentity()

    switch push {
    case .delta(let delta):
      let current = try cache.cursor()
      if current.epoch != 0 && delta.epoch != current.epoch {
        try await wipeForReset(newEpoch: delta.epoch)
        let pulled = try await pullToLatest()
        return .resetAndPulled(pulled)
      }
      if delta.toSeq <= current.seq && current.epoch == delta.epoch {
        return .ignored
      }
      if delta.fromSeq > current.seq {
        // 中间有缺口，不跳游标，主动从原游标拉取补齐。
        let pulled = try await pullToLatest()
        return .pulledForGap(pulled)
      }
      let filtered = delta.changes.filter { $0.seq > current.seq }
      let applied = try cache.applyChanges(
        filtered,
        epoch: delta.epoch,
        cursorSeq: delta.toSeq,
        hubID: client.hubID,
        now: clock()
      )
      withdraw(applied.goneRecordIDs)
      do {
        _ = try await client.send(
          op: "projection.ack",
          body: [
            "epoch": .int(delta.epoch),
            "cursor": .int(delta.toSeq),
          ],
          as: AckReply.self
        )
      } catch let error as DeviceClientError {
        if case .deviceRemoved = error {
          try await wipeAll(reason: .deviceRemoved)
          throw error
        }
        if case .operationError(_, status: 403, _) = error {
          try await wipeAll(reason: .roleDowngraded)
          throw error
        }
      }
      var followUp: ProjectionSyncResult? = nil
      if delta.more {
        followUp = try await pullToLatest()
      } else {
        _ = try cache.prune(now: clock())
      }
      return .appliedDelta(applied, followedUpPull: followUp)

    case .invalidate(let inv):
      projectionReadGeneration &+= 1
      let applied = try cache.applyInvalidate(epoch: inv.epoch, items: inv.items, through: inv.toSeq, now: clock())
      if applied.wasReset { withdrawAll() } else { withdraw(applied.goneRecordIDs) }
      await onUpdate?(ProjectionSyncResult(pagesFetched: 0, upsertedCount: 0, deletedCount: applied.deletedCount,
        goneRecordIDs: applied.goneRecordIDs, cursor: applied.cursor, didReset: applied.wasReset))
      if applied.wasReset {
        let pulled = try await pullToLatest()
        return .resetAndPulled(pulled)
      }
      // 6.9.4：按列表清除缓存后，以原拉取游标续拉。
      let followUp = try await pullToLatest()
      return .invalidated(applied, followedUpPull: followUp)

    case .hint(let hint):
      let current = try cache.cursor()
      if current.epoch != 0 && hint.epoch != current.epoch {
        try await wipeForReset(newEpoch: hint.epoch)
        let pulled = try await pullToLatest()
        return .resetAndPulled(pulled)
      }
      if hint.latestSeq > current.seq || current.epoch == 0 {
        let pulled = try await pullToLatest()
        return .pulledFromHint(pulled)
      }
      return .pulledFromHint(nil)

    case .reset(let epoch):
      revokeRecordingBackup()
      projectionReadGeneration &+= 1
      try await wipeForReset(newEpoch: epoch)
      let pulled = try await pullToLatest()
      return .resetAndPulled(pulled)

    case .relayMoved(let newConfig):
      await onRelayMoved?(newConfig)
      return .relayMoved(newConfig)

    case .unknown:
      return .ignored
    }
  }

  // MARK: - 后台运行循环（直连订阅 + 断线退回前后台轮询）

  public func start() async {
    guard loopTask == nil, (try? cache.checkActive()) != nil else { return }
    if let deviceSession {
      await deviceSession.setSyncConsumer(cache: cache) { [weak self] removed, changed in
        await self?.notifySyncText(removed: removed, changed: changed)
      }
      if syncTextTask == nil {
        syncTextTask = Task { [weak self, cache] in
          var retry: TimeInterval = 0
          while !Task.isCancelled, (try? cache.checkActive()) != nil, self != nil {
            let delay: TimeInterval
            do {
              delay = try await deviceSession.receiveSync(in: cache)
              retry = 0
            } catch is CancellationError {
              return
            } catch SyncText.Failure.stale {
              delay = 1
            } catch HubBinding.Failure.changed {
              return
            } catch {
              retry = min(300, max(5, retry * 2))
              delay = retry
            }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
          }
        }
      }
      await deviceSession.setProjectionConsumer { [weak self] push in
        guard let self else { throw CancellationError() }
        let result = try await self.handleRelayPush(push)
        await self.notifyPushUpdate(result)
      }
    }
    guard (try? cache.checkActive()) != nil else { return }
    loopTask = Task { [weak self] in
      guard let self else { return }
      await self.runLoop()
    }
  }

  public func stop() {
    revokeRecordingBackup()
    syncTextTask?.cancel()
    syncTextTask = nil
    loopTask?.cancel()
    loopTask = nil
    isUsingEventStream = false
    wakeSleep()
  }

  private func notifySyncText(removed: [String], changed: Bool) async {
    withdraw(removed)
    await onUpdate?(ProjectionSyncResult(pagesFetched: 0, upsertedCount: changed ? 1 : 0,
      deletedCount: 0, goneRecordIDs: removed, cursor: (try? cache.cursor()) ?? .zero, didReset: false))
  }

  private func notifyPushUpdate(_ outcome: RelayPushOutcome) async {
    // Pull paths notify as they apply pages. A delta applied directly needs the same update.
    if case .appliedDelta(let changes, _) = outcome {
      await onUpdate?(ProjectionSyncResult(pagesFetched: 0, upsertedCount: changes.upsertedCount,
        deletedCount: changes.deletedCount, goneRecordIDs: changes.goneRecordIDs, cursor: changes.cursor,
        didReset: changes.wasReset))
    }
  }

  // The event stream only tracks changes to summaries. A late import may
  // advance the record sequence without producing any summary event.
  private func followDesktopHistory() async {
    while !Task.isCancelled, isUsingEventStream {
      let delay: TimeInterval
      do {
        _ = try await pullToLatest()
        delay = try cache.historyRequest()["cursor"] == nil ? currentPollInterval : min(1, currentPollInterval)
      } catch {
        delay = currentPollInterval
      }
      do { try await Task.sleep(for: .seconds(delay)) } catch { return }
    }
  }

  private enum LocalPullTrigger {
    case event(ProjectionEvent)
    case retry(after: UInt64)
  }

  static func nextEventRetryDelay(_ previous: TimeInterval) -> TimeInterval {
    min(30, max(0.25, previous * 2))
  }

  // 中枢不会重播相同序号。本机没有历史轮询，让重试和新事件排在同一条队列上，
  // 既不并发拉取，也不让退避挡住紧急撤回或断线后的轮询。
  private func followLocalEvents(_ stream: AsyncThrowingStream<ProjectionEvent, Error>) async {
    let (triggers, input) = AsyncStream<LocalPullTrigger>.makeStream()
    let reader = Task {
      defer { input.finish() }
      do {
        for try await event in stream { input.yield(.event(event)) }
      } catch { /* 结束队列，交回 runLoop 轮询。 */ }
    }
    var retry: (after: UInt64, timer: Task<Void, Never>)?
    var delay: TimeInterval = 0
    defer { reader.cancel(); retry?.timer.cancel() }
    func scheduleRetry(after previous: UInt64) {
      guard !Task.isCancelled else { return }
      retry?.timer.cancel()
      delay = Self.nextEventRetryDelay(delay)
      let timer = Task { [delay] in
        do { try await Task.sleep(for: .seconds(delay)) } catch { return }
        input.yield(.retry(after: previous))
      }
      retry = (previous, timer)
    }
    for await trigger in triggers {
      guard !Task.isCancelled, !(await client.isRemoved) else { return }
      // 只有通知之后发起且已确认最后一页的主动拉取才能代替补拉。旧请求可能晚到。
      let previouslyIssued = issuedPulls
      if let pending = retry, lastSuccessfulPull > pending.after {
        pending.timer.cancel()
        retry = nil
        delay = 0
      }
      do {
        switch trigger {
        case .event(let event):
          guard try await handleEvent(event) != nil else { continue }
        case .retry(let previous):
          guard retry?.after == previous else { continue }
          retry = nil
          if activePulls > 0 { scheduleRetry(after: previous); continue }
          // 最后一页可能已落盘但确认丢失，即使游标相等也要再问一次。
          try await pullToLatest()
        }
        retry?.timer.cancel()
        retry = nil
        delay = 0
      } catch is CancellationError {
        if Task.isCancelled { return }
      } catch HubBinding.Failure.changed {
        if !Task.isCancelled { stop() }
        return
      } catch {
        scheduleRetry(after: previouslyIssued)
      }
    }
  }

  private func runLoop() async {
    while !Task.isCancelled {
      if await client.isRemoved {
        isUsingEventStream = false
        return
      }

      // 若配置了直连事件流，优先尝试订阅 `/v1/device/events`。
      if let eventStream {
        do {
          let auth = try await client.makeSealedRequest(op: "events.subscribe", body: [:])
          let stream = try await eventStream.subscribe(authEnvelope: auth.wireData)
          if Task.isCancelled { return }
          isUsingEventStream = true
          if pendingRecords == nil {
            await followLocalEvents(stream)
          } else {
            let history = Task { await self.followDesktopHistory() }
            defer { history.cancel() }
            for try await event in stream {
              if Task.isCancelled { break }
              _ = try? await handleEvent(event)
              if await client.isRemoved {
                isUsingEventStream = false
                return
              }
            }
          }
        } catch { /* 下方退回轮询。 */ }
        if Task.isCancelled { return }
        isUsingEventStream = false
      }

      if Task.isCancelled { return }
      if await client.isRemoved { return }

      // 事件流不可用或处于信箱模式：退回轮询（前台 30 秒，后台 5 分钟）。
      if relayMailbox != nil && !isRelayDisabled {
        _ = try? await pollRelayDown()
      } else {
        _ = try? await pullToLatest()
      }

      if Task.isCancelled { return }
      if await client.isRemoved { return }
      await interruptibleSleep(seconds: currentPollInterval)
    }
  }

  private func interruptibleSleep(seconds: TimeInterval) async {
    let nanos = UInt64(max(0.01, seconds) * 1_000_000_000)
    await withCheckedContinuation { continuation in
      sleepContinuation = continuation
      sleepWakeTask?.cancel()
      sleepWakeTask = Task { [weak self] in
        try? await Task.sleep(nanoseconds: nanos)
        await self?.wakeSleep()
      }
    }
  }

  private func wakeSleep() {
    sleepWakeTask?.cancel()
    sleepWakeTask = nil
    if let continuation = sleepContinuation {
      sleepContinuation = nil
      continuation.resume()
    }
  }

  // MARK: - 按需原文读取（6.9.3，结果仅入内存 LRU，不落盘）

  public func recordWasCorrected(_ id: String) {
    correctionRevision &+= 1
    rawCache.evictCorrection(for: id)
  }

  /// 读取 1–50 条原文；自动命中内存 LRU，未命中时自动处理 `records.get` 码点分页与 409 重试。
  public func getRecords(
    ids: [String],
    includeCorrections: Bool = false,
    includePrivate: Bool = false,
    pendingProject: String? = nil
  ) async throws -> RawRecordsGetResult {
    _ = try await verifyHubIdentity()
    let uniqueIDs = Array(NSOrderedSet(array: ids).compactMap { $0 as? String })
    guard !uniqueIDs.isEmpty, uniqueIDs.count <= 50 else {
      throw DeviceClientError.invalidRequest("ids 必须是 1–50 个记录 ID")
    }
    if pendingProject != nil && uniqueIDs.count != 1 {
      throw DeviceClientError.invalidRequest("项目原文每次只读取一条")
    }

    while true {
      try Task.checkCancellation()
      do {
        if let result = try await readRecords(uniqueIDs, includeCorrections: includeCorrections,
                                              includePrivate: includePrivate, pendingProject: pendingProject) {
          return result
        }
      } catch where pendingProject == nil && canUseOfflineRecords(error) {
        let rows = try offlineRecords(ids: Set(uniqueIDs))
        return .init(records: rows.mapValues(DeviceJSON.object), missing: uniqueIDs.filter { rows[$0] == nil })
      }
    }
  }

  private func readRecords(_ uniqueIDs: [String], includeCorrections: Bool, includePrivate: Bool,
                           pendingProject: String?) async throws -> RawRecordsGetResult? {
    let revision = correctionRevision
    let withdrawals = withdrawalRevision
    let decoder = JSONDecoder()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]

    var resolved: [String: DeviceJSON] = [:]
    var toFetch: [String] = []
    for id in uniqueIDs {
      let cacheKey = Self.recordCacheKey(id: id, includeCorrections: includeCorrections, includePrivate: includePrivate)
      if pendingProject == nil, let cachedData = rawCache.get(cacheKey),
         let decoded = try? decoder.decode(DeviceJSON.self, from: cachedData) {
        resolved[id] = decoded
      } else {
        toFetch.append(id)
      }
    }

    if toFetch.isEmpty {
      return RawRecordsGetResult(records: resolved, missing: [])
    }

    var fetched: [String: DeviceJSON] = [:]
    var missing: Set<String> = []
    var retries = 0

    while true {
      fetched.removeAll()
      missing.removeAll()
      var assembled: [String: [String: DeviceJSON]] = [:]
      var assembledCorrections: [String: [[String: DeviceJSON]]] = [:]
      var cursor: String? = nil
      var restartForConflict = false

      while true {
        let op: String
        var reqBody: [String: DeviceJSON] = [
          "ids": .array(toFetch.map { .string($0) }),
        ]
        if includeCorrections {
          reqBody["include_corrections"] = .bool(true)
        }
        if includePrivate {
          reqBody["include_private"] = .bool(true)
        }
        if let pendingProject {
          op = "project.evidence.get"
          reqBody = ["project_id": .string(pendingProject), "record_id": .string(toFetch[0])]
        } else {
          op = "records.get"
        }
        if let cursor {
          reqBody["cursor"] = .string(cursor)
        }

        let page: RecordsGetPageWire
        do {
          page = try await readPage(RecordsGetPageWire.self, op: op, body: reqBody)
        } catch let error as DeviceClientError {
          if case .deviceRemoved = error {
            try await wipeAll(reason: .deviceRemoved)
            throw error
          }
          if !retireOnAccessLoss, case .operationError(_, status: 403, _) = error {
            try await wipeAll(reason: .roleDowngraded)
            throw error
          }
          if case .operationError(_, status: 409, _) = error, retries < 2 {
            retries += 1
            restartForConflict = true
            break
          }
          throw error
        }

        try validateCacheWrite()
        // 读请求可能在修正或撤回之前取到结果、之后才回来。重新查缓存和中枢，避免旧内容回填。
        guard revision == correctionRevision, withdrawals == withdrawalRevision else { return nil }
        for id in page.missing { missing.insert(id) }
        for item in page.records {
          guard var obj = item.objectValue, let id = obj["id"]?.stringValue else { continue }
          if let corrections = obj["corrections"]?.arrayValue {
            var list = assembledCorrections[id] ?? []
            for rawCorr in corrections {
              guard let corrObj = rawCorr.objectValue else { continue }
              if let corrID = corrObj["id"]?.stringValue,
                 let idx = list.firstIndex(where: { $0["id"]?.stringValue == corrID }),
                 let prevBody = list[idx]["body"]?.stringValue,
                 let chunk = corrObj["body"]?.stringValue {
                var merged = list[idx]
                merged["body"] = .string(prevBody + chunk)
                list[idx] = merged
              } else {
                list.append(corrObj)
              }
            }
            assembledCorrections[id] = list
          } else if var existing = assembled[id] {
            if let prevBody = existing["body"]?.stringValue, let chunk = obj["body"]?.stringValue {
              existing["body"] = .string(prevBody + chunk)
            }
            if let range = obj["body_range"] { existing["body_range"] = range }
            assembled[id] = existing
          } else {
            obj.removeValue(forKey: "body_range")
            assembled[id] = obj
          }
        }

        cursor = page.next_cursor
        if cursor == nil { break }
      }

      if restartForConflict { continue }

      for (id, var obj) in assembled {
        obj.removeValue(forKey: "body_range")
        if let corrs = assembledCorrections[id], !corrs.isEmpty {
          obj["corrections"] = .array(corrs.map { .object($0) })
        }
        let value = DeviceJSON.object(obj)
        fetched[id] = value
        if pendingProject == nil, let encoded = try? encoder.encode(value) {
          rawCache.set(
            Self.recordCacheKey(id: id, includeCorrections: includeCorrections, includePrivate: includePrivate),
            data: encoded,
            recordIDs: [id],
            invalidateOnAnyRecordGone: false
          )
        }
      }
      break
    }

    for (id, value) in fetched { resolved[id] = value }
    return RawRecordsGetResult(records: resolved, missing: Array(missing).sorted())
  }

  /// 按需调用 `records.list`，结果缓存在内存 LRU（任一 `record_gone` 到达时失效）。`useCache` 为 false 时跳过内存读写（用于实时列表）。
  public func listRecords(_ params: [String: DeviceJSON] = [:], useCache: Bool = true) async throws -> DeviceResponsePayload {
    try await cachedRead(op: "records.list", body: params, invalidateOnAnyRecordGone: true, useCache: useCache)
  }

  private struct Page<Body: Decodable>: Decodable { let body: Body }

  // The device client has already authenticated the envelope and checked its status.
  // Decode the typed page once, before acknowledging a relay response or moving the cursor.
  private func readPage<Body: Decodable & Sendable>(
    _ type: Body.Type, op: String, body: [String: DeviceJSON]
  ) async throws -> Body {
    try await client.send(op: op, body: body) { data in
      do { return try JSONDecoder().decode(Page<Body>.self, from: data).body }
      catch { throw DeviceClientError.invalidEnvelope("响应体解码失败") }
    }
  }

  /// 大页直接读解密后的正文，不再逐条拆成通用字典、重新编码，然后再读一次。
  private func page<Body: Decodable & Sendable>(
    _ type: Body.Type, op: String, body: [String: DeviceJSON], useCache: Bool = true, includeSync: Bool = false
  ) async throws -> Body {
    try await cachedRead(op: op, body: body, invalidateOnAnyRecordGone: true, useCache: useCache, includeSync: includeSync) { data in
      (try HubJSON.decoder().decode(Page<Body>.self, from: data).body, [])
    }
  }

  package func localSyncRecord(_ id: String) throws -> RawRecordsGetResult? {
    guard pendingRecords != nil else { return nil }
    try validateCacheWrite()
    guard try cache.hasSyncRecord(id) else { return nil }
    // A live detail already read by this viewer takes precedence over a preview.
    let key = Self.recordCacheKey(id: id, includeCorrections: true)
    if let data = rawCache.get(key), let row = try? JSONDecoder().decode(DeviceJSON.self, from: data) {
      return .init(records: [id: row], missing: [])
    }
    guard let row = try offlineRecords(ids: [id], includeSync: true)[id] else { return nil }
    return .init(records: [id: .object(row)], missing: [])
  }

  package func localSyncSearch(_ params: [String: DeviceJSON]) throws -> RecordPage? {
    guard let data = try localSearchBody(params) else { return nil }
    return try HubJSON.decoder().decode(RecordPage.self, from: data)
  }

  package func localSearchBody(_ params: [String: DeviceJSON]) throws -> Data? {
    guard pendingRecords != nil else { return nil }
    try validateCacheWrite()
    let offlineCursor = params["cursor"]?.stringValue?.hasPrefix("offline.") == true
    if !offlineCursor {
      guard params["cursor"] == nil else { return nil }
      let previews = Dictionary(try cache.syncRows().compactMap { row in
        row["id"]?.stringValue.map { ($0, row) }
      }, uniquingKeysWith: { _, last in last })
      guard !previews.isEmpty,
            try DesktopHistory.query(previews, op: "records.list", params: params)["records"]?.arrayValue?.isEmpty == false
      else { return nil }
    }
    let result = try DesktopHistory.query(offlineRecords(includeSync: true), op: "records.list", params: params)
    return try JSONEncoder().encode(result)
  }

  /// All projection, offline and withdrawal checks run before returning the
  /// original page to a native reader. Avoid a lossy second model conversion.
  package func recordPageBody(_ params: [String: DeviceJSON], useCache: Bool, includeSync: Bool) async throws -> Data {
    try await cachedRead(op: "records.list", body: params, invalidateOnAnyRecordGone: true,
                         useCache: useCache, includeSync: includeSync) { data in
      (try DeviceEnvelope.decodeResponse(data).bodyData, [])
    }
  }

  package func recordPage(_ params: [String: DeviceJSON], useCache: Bool, includeSync: Bool = false) async throws -> RecordPage {
    try await page(RecordPage.self, op: "records.list", body: params, useCache: useCache, includeSync: includeSync)
  }

  public func recordSources(from: String, to: String, includePrivate: Bool) async throws -> DeviceResponsePayload {
    var body: [String: DeviceJSON] = ["from": .string(from), "to": .string(to)]
    if includePrivate { body["include_private"] = .bool(true) }
    return try await cachedRead(op: "records.sources", body: body, invalidateOnAnyRecordGone: true, useCache: false)
  }

  public func projectEvidence(_ project: String) async throws -> DeviceResponsePayload {
    try await cachedRead(op: "project.evidence", body: ["project_id": .string(project)],
                         invalidateOnAnyRecordGone: true, useCache: false)
  }

  public func liveRecordRead(_ op: String, body: [String: DeviceJSON], timeout: TimeInterval?) async throws -> DeviceResponsePayload {
    _ = try await verifyHubIdentity()
    while true {
      let revision = correctionRevision, withdrawals = withdrawalRevision
      let result = try await client.send(op: op, body: body, timeout: timeout)
      try Task.checkCancellation()
      try validateCacheWrite()
      guard revision == correctionRevision else { throw CancellationError() }
      if withdrawals == withdrawalRevision { return result }
    }
  }

  public func decisionHistory(thread: String, fact: String?, record: String?, offset: Int?) async throws -> DeviceResponsePayload {
    var body: [String: DeviceJSON] = ["thread_id": .string(thread)]
    if let fact { body["fact_id"] = .string(fact) }
    if let record, let offset {
      body["record_id"] = .string(record)
      body["offset"] = .int(Int64(offset))
    }
    return try await cachedRead(op: fact == nil ? "decision.history" : "decision.history.get", body: body,
                                invalidateOnAnyRecordGone: true, useCache: false)
  }

  private func segmentQuery(from: String, to: String, device: String?, includePrivate: Bool) -> [String: DeviceJSON] {
    var body: [String: DeviceJSON] = ["from": .string(from), "to": .string(to)]
    if let device { body["device"] = .string(device) }
    // 本机 admin 带私密内容按需读（只在内存，不落盘）；参数进请求体，内存缓存键随之区分。
    if includePrivate { body["include_private"] = .bool(true) }
    return body
  }

  /// 按需调用 `history.segments`，结果缓存在内存 LRU。
  public func historySegments(from: String, to: String, device: String? = nil, includePrivate: Bool = false) async throws -> DeviceResponsePayload {
    let body = segmentQuery(from: from, to: to, device: device, includePrivate: includePrivate)
    return try await cachedRead(op: "history.segments", body: body, invalidateOnAnyRecordGone: true)
  }

  package func segmentPage(
    from: String, to: String, device: String?, includePrivate: Bool
  ) async throws -> (segments: [HistorySegment], conversations: [ConversationRef]) {
    struct Groups: Decodable { let segments: [HistorySegment]; let conversations: [ConversationRef]? }
    let body = segmentQuery(from: from, to: to, device: device, includePrivate: includePrivate)
    let groups = try await page(Groups.self, op: "history.segments", body: body)
    return (groups.segments, groups.conversations ?? [])
  }

  /// A conversation's readable text can change while its original records keep the same versions.
  public func conversationDetail(recordID: String, includePrivate: Bool = false) async throws -> DeviceResponsePayload {
    var body: [String: DeviceJSON] = ["record_id": .string(recordID), "detail_pages": .bool(true)]
    if includePrivate { body["include_private"] = .bool(true) }
    var pages = ConversationDetailPages()
    var retries = 0
    while true {
      try Task.checkCancellation()
      body["cursor"] = pages.cursor
      do {
        let response = try await cachedRead(op: "conversations.detail", body: body, extraRecordIDs: [recordID],
                                            invalidateOnAnyRecordGone: false, useCache: false)
        if let detail = try pages.append(response, recordID: recordID) { return detail }
      } catch let error as DeviceClientError {
        guard case .operationError(_, status: 409, _) = error, pages.cursor != nil, retries < 2 else { throw error }
        retries += 1
        pages = ConversationDetailPages()
      }
    }
  }

  /// 按需调用 `timeline.query`，结果缓存在内存 LRU。
  public func timelineQuery(_ params: [String: DeviceJSON]) async throws -> DeviceResponsePayload {
    try await cachedRead(op: "timeline.query", body: params, invalidateOnAnyRecordGone: true)
  }

  /// 按需调用 `timeline.locate`，结果缓存在内存 LRU 并绑定目标 `record_id`。
  public func timelineLocate(recordID: String, includePrivate: Bool = false) async throws -> DeviceResponsePayload {
    var body: [String: DeviceJSON] = ["record_id": .string(recordID)]
    if includePrivate { body["include_private"] = .bool(true) }
    return try await cachedRead(
      op: "timeline.locate",
      body: body,
      extraRecordIDs: [recordID],
      invalidateOnAnyRecordGone: false
    )
  }

  /// 按需调用 `days.active`，查询某自然月有内容的日期；历史月份走内存 LRU，当月可跳过缓存避免滞后。
  public func activeDays(month: String, includePrivate: Bool = false, useCache: Bool = true) async throws -> DeviceResponsePayload {
    var body: [String: DeviceJSON] = ["month": .string(month)]
    if includePrivate { body["include_private"] = .bool(true) }
    return try await cachedRead(
      op: "days.active",
      body: body,
      invalidateOnAnyRecordGone: true,
      useCache: useCache
    )
  }

  // MARK: - 内部辅助

  private static func recordCacheKey(id: String, includeCorrections: Bool, includePrivate: Bool = false) -> String {
    let corr = includeCorrections ? ":corr" : ""
    let priv = includePrivate ? ":priv" : ""
    return "record:\(id)\(corr)\(priv)"
  }

  private func cachedRead(
    op: String,
    body: [String: DeviceJSON],
    extraRecordIDs: Set<String> = [],
    invalidateOnAnyRecordGone: Bool,
    useCache: Bool = true
  ) async throws -> DeviceResponsePayload {
    try await cachedRead(op: op, body: body, extraRecordIDs: extraRecordIDs,
                         invalidateOnAnyRecordGone: invalidateOnAnyRecordGone, useCache: useCache) { data in
      let payload = try DeviceEnvelope.decodeResponse(data)
      return (payload, payload.body["record_ids"]?.arrayValue?.compactMap(\.stringValue) ?? [])
    }
  }

  private func cachedRead<Output: Sendable>(
    op: String,
    body: [String: DeviceJSON],
    extraRecordIDs: Set<String> = [],
    invalidateOnAnyRecordGone: Bool,
    useCache: Bool = true,
    includeSync: Bool = false,
    decode: @Sendable (Data) throws -> (Output, [String])
  ) async throws -> Output {
    _ = try await verifyHubIdentity()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let keyBytes = (try? encoder.encode(DeviceJSON.object(body))) ?? Data()
    let cacheKey = "\(op):\(String(decoding: keyBytes, as: UTF8.self))"

    if useCache, let data = rawCache.get(cacheKey), let (value, _) = try? decode(data) {
      return value
    }

    var payload: (value: Output, ids: [String], data: Data)
    var revision: UInt64
    var generation: UInt64
    var withdrawals: UInt64
    repeat {
      try Task.checkCancellation()
      revision = correctionRevision
      generation = projectionReadGeneration
      withdrawals = withdrawalRevision
      do {
        if pendingRecords != nil, op == "records.list", body["cursor"]?.stringValue?.hasPrefix("offline.") == true {
          throw DeviceClientError.transportError("offline")
        }
        payload = try await client.send(op: op, body: body) { data in
          let (value, ids) = try decode(data)
          return (value, ids, data)
        }
      } catch where ["records.list", "records.sources"].contains(op) && canUseOfflineRecords(error) {
        let result = try DesktopHistory.query(offlineRecords(includeSync: includeSync), op: op, params: body)
        return try decode(encoder.encode(DeviceJSON.object(["status": .int(200), "body": .object(result)]))).0
      } catch let error as DeviceClientError {
        if case .deviceRemoved = error {
          try await wipeAll(reason: .deviceRemoved)
        } else if !retireOnAccessLoss, case .operationError(_, status: 403, _) = error {
          try await wipeAll(reason: .roleDowngraded)
        }
        throw error
      }
      try validateCacheWrite()
    } while generation != projectionReadGeneration || withdrawals != withdrawalRevision ||
      ((op == "conversations.detail" || op == "project.evidence" || op == "decision.history" ||
        op == "decision.history.get") && revision != correctionRevision)
    if useCache {
      // 同一份已校验的响应供列表和通用调用者读取，原文仅进内存 LRU。
      rawCache.set(
        cacheKey,
        data: payload.data,
        recordIDs: extraRecordIDs.union(payload.ids),
        invalidateOnAnyRecordGone: invalidateOnAnyRecordGone
      )
    }
    return payload.value
  }

  private func withdraw(_ recordIDs: [String]) {
    guard !recordIDs.isEmpty else { return }
    withdrawalRevision &+= 1
    rawCache.evict(recordIDs: recordIDs)
  }

  private func withdrawAll() {
    writeGuard = nil
    withdrawalRevision &+= 1
    rawCache.clear()
  }

  private func validateCacheWrite() throws {
    try cache.checkActive()
    if retireOnAccessLoss { try client.validateCurrentIdentity() }
  }

  private func handleClientError(_ error: DeviceClientError, conflictRetries: inout Int) async throws -> Bool {
    switch error {
    case .deviceRemoved:
      try await wipeAll(reason: .deviceRemoved)
      return false
    case .operationError(_, status: 403, _):
      try await wipeAll(reason: .roleDowngraded)
      return false
    case .plaintextError(status: 403, _) where !retireOnAccessLoss:
      try await wipeAll(reason: .roleDowngraded)
      return false
    case .operationError(_, status: 409, _):
      conflictRetries += 1
      return conflictRetries <= 3
    default:
      return false
    }
  }

  private func wipeForReset(newEpoch: Int64) async throws {
    if deviceSession == nil { try cache.wipe() }
    withdrawAll()
    try cache.reset(toEpoch: newEpoch, hubID: client.hubID)
    await onWipe?(.serverReset(newEpoch: newEpoch))
  }

  private func wipeAll(reason: ProjectionWipeReason) async throws {
    writeGuard = nil
    stop()
    if retireOnAccessLoss && (reason == .deviceRemoved || reason == .roleDowngraded) {
      cache.retire()
      rawCache.retire()
      // The owner fences the session before removing the persisted cache shared by generations.
      await onWipe?(reason)
      return
    }
    try cache.wipe()
    rawCache.clear()
    await onWipe?(reason)
  }
}
