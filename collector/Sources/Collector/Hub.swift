import Foundation
import CollectorCore
import AudioStore

struct Config {
  var dataDir: URL
  var device = "mac"
  /// 命令行或 collector.json 指定的端口；没指定时每次都现读中枢的 hub.json，
  /// 设置页改端口后中枢重启到新端口，采集端继续重试待发送记录。
  var fixedPort: String?
  var hubURL: URL { URL(string: "http://127.0.0.1:\(fixedPort ?? Config.hubPort(dataDir) ?? "47823")")! }
  var repo: String?
  var bun: String
  var pluginInterval: TimeInterval = 300

  /// 命令行参数优先，其次是数据目录下的 collector.json；端口再其次读中枢的 hub.json（设置页改端口写在这里），都没有用 47823。
  static func load() -> Config {
    let args = CommandLine.arguments
    func arg(_ name: String) -> String? {
      guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
      return args[i + 1]
    }
    let home = FileManager.default.homeDirectoryForCurrentUser
    let dataDir = URL(fileURLWithPath: arg("--data-dir") ?? home.appendingPathComponent("Library/Application Support/\(LegacyMigration.dataDirName)").path)
    var file: [String: Any] = [:]
    if let d = try? Data(contentsOf: dataDir.appendingPathComponent("collector.json")),
       let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { file = j }
    // 应用包自带运行目录和 bun 时始终用自带的，首次打开还没写 collector.json 也能运行。
    let bundled = Bundled.current
    var c = Config(dataDir: dataDir, fixedPort: arg("--port") ?? Self.environmentPort ?? (file["port"] as? Int).map(String.init),
                   repo: arg("--repo") ?? bundled?.runtime ?? file["repo"] as? String,
                   bun: arg("--bun") ?? bundled?.bun ?? file["bun"] as? String ?? home.appendingPathComponent(".bun/bin/bun").path)
    if let d = arg("--device") ?? file["device"] as? String { c.device = d }
    if let i = arg("--plugin-interval").flatMap(Double.init) { c.pluginInterval = i }
    return c
  }

  static func hubPort(_ dataDir: URL) -> String? {
    guard let d = try? Data(contentsOf: dataDir.appendingPathComponent("hub.json")),
          let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
          let p = j["port"] as? Int, (1024...65535).contains(p) else { return nil }
    return String(p)
  }

  private static var environmentPort: String? {
    guard let raw = ProcessInfo.processInfo.environment["RA_PORT"]?.trimmingCharacters(in: .whitespacesAndNewlines),
          let port = Int(raw), (1...65535).contains(port) else { return nil }
    return String(port)
  }

  func writeHubPort(_ port: Int) throws {
    guard allowsLocalHub, fixedPort == nil, ProcessInfo.processInfo.environment["RA_PORT"] == nil,
          (1024...65535).contains(port) else { throw HubError.needsLocalHub }
    let file = dataDir.appendingPathComponent("hub.json")
    var fields: [String: Any]
    do {
      let data = try Data(contentsOf: file)
      guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw CocoaError(.fileReadCorruptFile)
      }
      fields = object
    } catch CocoaError.fileReadNoSuchFile {
      fields = [:]
    }
    fields["port"] = port
    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try PrivateFile.write(JSONSerialization.data(withJSONObject: fields, options: [.prettyPrinted, .sortedKeys]), to: file)
  }

  func hubRoute() throws -> HubBinding.Route { try HubBinding.read(from: dataDir).route }

  var allowsLocalHub: Bool {
    guard let route = try? hubRoute() else { return false }
    return route.remote == nil
  }

  var token: String? {
    guard allowsLocalHub else { return nil }
    return (try? String(contentsOf: dataDir.appendingPathComponent("token"), encoding: .utf8))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

/// 先在独立 I/O 队列脱敏、加密保存，再发送；成功确认后删除本机待发送副本。
final class HubClient: @unchecked Sendable {
  let config: Config
  let queue: OutboundQueue
  private var buffers: [HubBinding.Route?: OutboxBuffer] = [:]
  private var retiredStatus: [HubBinding.Route?: OutboxStatus] = [:]
  private let writeGate: RemoteSwitchWriteGate?
  private let upload: CollectorUpload
  private let operations: OperationPublishing?
  private let openOutbox: (URL) throws -> OutboxStore
  private var inFlight = false
  private let lock = NSLock()
  private var networkError: String?
  private var uploadFailure: UploadResponseFailure.Category?
  private var networkRoute: HubBinding.Route?
  private var storageError: String?
  private var memoryRetryCount = 0
  private var outboxSaveFailed = false
  private var batchRejected = false
  private var storedCount = 0
  private var peak = 0
  private var diskStatus = OutboxStatus()
  /// Discards already followed by a successful delivery; the menu keeps the lifetime count.
  private var droppedBeforeDelivery = 0
  /// The discard count when the batch in flight left; discards during the request stay unsettled.
  private var droppedAtSend = 0
  var outboxStatus: OutboxStatus { lock.lock(); defer { lock.unlock() }; return diskStatus }
  var queuePeak: Int { lock.lock(); defer { lock.unlock() }; return peak }
  private var pendingWrites = 0
  private let io = DispatchQueue(label: "tacit.outbox", qos: .utility)
  var lastError: String? { deliveryIssue.message }
  var deliveryIssue: (message: String?, category: UploadResponseFailure.Category?) {
    lock.withLock {
      if let storageError { return (storageError, nil) }
      return (networkError, uploadFailure)
    }
  }
  struct CaptureDelivery {
    let pending: Int
    let issue: CaptureSaveIssue?
    let diagnostic: String?
  }

  var captureDelivery: CaptureDelivery {
    lock.withLock {
      let issue: CaptureSaveIssue?
      if outboxSaveFailed || batchRejected { issue = .saveFailed }
      else if memoryRetryCount > 0 { issue = .retryingInMemory }
      // A refused request keeps its records on disk, but may never go through on its own.
      // Once the full queue has discarded its oldest records, waiting is no longer the whole story.
      else if networkError != nil, storedCount > 0 {
        issue = diskStatus.dropped > droppedBeforeDelivery ? .saveFailed : uploadFailure == nil ? .encryptedOnDisk : .refusedOnDisk
      }
      else if networkError != nil || storageError != nil { issue = .unavailable }
      else { issue = nil }
      return CaptureDelivery(pending: storedCount + pendingWrites, issue: issue, diagnostic: storageError ?? networkError)
    }
  }

  var pendingCount: Int { lock.lock(); defer { lock.unlock() }; return storedCount + pendingWrites }
  private var sentCount = 0
  private var rejectedCount = 0
  private var remoteSent: (route: HubBinding.Route, count: Int)?
  var sent: Int {
    let route = try? config.hubRoute()
    return lock.withLock {
      guard let route, route.remote != nil else { return sentCount }
      return remoteSent?.route == route ? remoteSent?.count ?? 0 : 0
    }
  }
  var rejected: Int { lock.withLock { rejectedCount } }
  private var deliveryMetrics = HubDeliveryMetrics()
  var hubBusy: Int { lock.lock(); defer { lock.unlock() }; return deliveryMetrics.hubBusy }
  private let onHealthEvent: (@Sendable () -> Void)?

  init(config: Config, deviceSession: HostDeviceSession? = nil,
       writeGate: RemoteSwitchWriteGate? = nil, diagnostics: Bool = false, onHealthEvent: (@Sendable () -> Void)? = nil,
       openOutbox: @escaping (URL) throws -> OutboxStore = {
         // 远端代次的待发目录给信箱 journal 预留空间，二者合计不超过 1 GiB。
         let reserve = $0.lastPathComponent.hasPrefix("outbox-") && !$0.lastPathComponent.hasSuffix("-local")
           && $0.lastPathComponent != "outbox-unassigned" ? Int64(RemoteRelayJournal.reservedBytes) : 0
         return try OutboxStore(dataDirectory: $0, byteLimit: OutboxStore.defaultByteLimit - reserve, preservePending: reserve > 0)
       },
       onLinked: (@Sendable (LocalDeviceLink) -> Void)? = nil) {
    self.config = config
    self.onHealthEvent = onHealthEvent
    self.writeGate = writeGate
    self.openOutbox = openOutbox
    upload = CollectorUpload(config: config, deviceSession: deviceSession, diagnostics: diagnostics, onLinked: onLinked)
    operations = diagnostics ? deviceSession.map { OperationPublishing(config: config, session: $0, writeGate: writeGate) } : nil
    queue = OutboundQueue()
    io.async { [self] in retryOutbox() }
  }

  private func buffer(for route: HubBinding.Route?) -> OutboxBuffer {
    if let buffer = buffers[route] { return buffer }
    let directory = Self.outboxDirectory(in: config.dataDir, for: route)
    let buffer = OutboxBuffer(memory: route == .local ? queue : OutboundQueue()) { [openOutbox] in
      try openOutbox(directory)
    }
    buffers[route] = buffer
    return buffer
  }

  static func outboxDirectory(in root: URL, for route: HubBinding.Route?) -> URL {
    switch route {
    case .some(.local): root
    case .some(let route):
      root.appendingPathComponent("outbox-\(route.generation)-\(route.remote?.hub_id ?? "local")", isDirectory: true)
    case .none: root.appendingPathComponent("outbox-unassigned", isDirectory: true)
    }
  }

  private func retryOutbox() {
    _ = buffer(for: try? config.hubRoute())
    for buffer in buffers.values { buffer.retry(at: ProcessInfo.processInfo.systemUptime) }
    publishOutbox()
  }

  private func publishOutbox(writesCompleted: Int = 0) {
    let route = try? config.hubRoute()
    for (retired, buffer) in buffers where retired != route && buffer.count == 0 && !buffer.status.degraded {
      let status = buffer.status
      if status.dropped > 0 || status.quarantined > 0 { retiredStatus[retired] = status }
      buffers.removeValue(forKey: retired)
    }
    var statuses = retiredStatus
    for (route, buffer) in buffers { statuses[route] = buffer.status }
    let status = statuses.values.reduce(into: OutboxStatus(degraded: false)) { total, status in
      total = OutboxStatus(bytes: total.bytes + status.bytes, dropped: total.dropped + status.dropped,
                            degraded: total.degraded || status.degraded, quarantined: total.quarantined + status.quarantined)
    }
    lock.lock()
    let newDrops = status.dropped > diskStatus.dropped
    let newQuarantine = status.quarantined > diskStatus.quarantined
    let becameDegraded = status.degraded && !diskStatus.degraded
    diskStatus = status
    storedCount = buffers[route]?.count ?? 0
    memoryRetryCount = buffers.values.reduce(0) { $0 + $1.memory.count }
    outboxSaveFailed = status.quarantined > 0 || buffers.values.contains {
      $0.hasStorageError && $0.memory.count == 0
    }
    peak = max(peak, buffers.values.map(\.queuePeak).max() ?? 0)
    pendingWrites -= writesCompleted
    if status.degraded {
      storageError = "待发送记录无法安全保存，请检查磁盘空间和数据目录；暂时只在内存中重试。"
    } else if buffers.values.contains(where: \.hasStorageError) {
      storageError = "有待发送记录无法安全保存或恢复。"
    } else {
      storageError = status.quarantined > 0 ? "已隔离 \(status.quarantined) 条损坏的待发送记录。" : nil
    }
    lock.unlock()
    if newDrops { DiagnosticLog.shared.record(.outboxDropped(total: status.dropped)) }
    if status.degraded { DiagnosticLog.shared.record(.outboxDegraded) }
    if newDrops || newQuarantine || becameDegraded { onHealthEvent?() }
  }

  func enqueue(_ records: [Record], retrying: Bool = false, onQueued: ((Set<String>) -> Void)? = nil) {
    guard !records.isEmpty else { onQueued?([]); return }
    lock.lock(); pendingWrites += records.count; lock.unlock()
    io.async { [self] in
      let buffer = buffer(for: try? config.hubRoute())
      let uptime = ProcessInfo.processInfo.systemUptime
      if retrying {
        buffer.retry(records, at: uptime)
      } else {
        buffer.retry(at: uptime)
        buffer.enqueue(records, at: uptime)
      }
      publishOutbox(writesCompleted: records.count)
      if let onQueued { onQueued(buffer.persistedIDs(records.map(\.id))) }
    }
  }

  func flush() {
    if let operations { Task(priority: .utility) { await operations.flush() } }
    Task {
      do { try writeGate?.begin() } catch { return }
      defer { writeGate?.end() }
      await upload.prepare()
    }
    io.async { [self] in
      retryOutbox()
      sendNext()
    }
  }

  private func sendNext() {
    let observed = try? config.hubRoute()
    if observed != networkRoute {
      networkRoute = observed
      lock.withLock { networkError = nil; uploadFailure = nil; batchRejected = false }
    }
    guard let route = observed else {
      lock.withLock { networkError = "后台连接配置无法读取，待发送记录已保留。" }
      return
    }
    guard !inFlight else { return }
    if route.remote != nil {
      let queued = buffer(for: route).count
      if queued > 0 || RemoteDeviceSession.hasJournal(in: config.dataDir, for: route) {
        sendRemote(on: route, queued: queued)
      }
      return
    }
    let batch = buffer(for: route).batch(limit: CollectorUpload.batchLimit)
    publishOutbox()
    guard !batch.isEmpty else { return }
    do { try writeGate?.begin() } catch { return }
    inFlight = true
    lock.withLock { droppedAtSend = diskStatus.dropped }

    Task { [weak self, writeGate] in
      guard let self else { writeGate?.end(); return }
      do {
        let delivery = try await upload.send(batch, on: route) { ids in
          try await self.onIO { try self.buffer(for: route).markSubmitted(ids) }
        }
        let records = delivery.records
        guard let receipt = DeliveryReceipt.decode(delivery.body, batchCount: records.count) else {
          delivery.trace?.record(.error, .running, .init(retryable: true, code: .unknown))
          finish(on: route, error: "后台未确认完整接收，待发送记录已保留。", done: nil)
          return
        }
        // 明确拒收只记数量，不把中枢返回的正文写入日志。
        let bad = receipt.rejected.count
        if bad > 0 {
          NSLog("tacit: hub 拒收 %d 条", bad)
          for rejection in receipt.rejected {
            let record = records[rejection.index]
            if record.source == "mac.screen", record.context?.extra?["visual_frame"] == .integer(1) {
              try FrameVault(root: config.dataDir).remove(record.id)
            }
          }
        }
        finish(on: route, error: nil, done: (delivery.route, Set(records.map(\.id)), records.count - bad, bad),
               trace: delivery.trace, receipt: receipt)
      } catch DeviceClientError.hubBusy, DeviceClientError.operationError(_, 503, _), DeviceClientError.plaintextError(503, _) {
        finish(on: route, error: nil, done: nil, status: 503)
      } catch DeviceClientError.operationError(_, let status, _), DeviceClientError.plaintextError(let status, _) {
        finish(on: route, rejectedStatus: status)
      } catch RemoteDeviceAccess.Failure.frozen, DeviceClientError.deviceRemoved, DeviceClientError.invalidKey, DeviceClientError.keyStoreError, LocalDeviceLink.Failure.keyUnavailable {
        let backend = route.remote == nil ? "本机后台" : "远端后台"
        finish(on: route, error: "\(backend)连接凭据不可用，待发送记录已保留。", done: nil)
      } catch CollectorUpload.Failure.noToken {
        finish(on: route, error: startupDeliveryError("找不到后台服务的访问凭证，请重启 Tacit"), done: nil)
      } catch CollectorUpload.Failure.batchTooLarge, DeviceClientError.envelopeTooLarge {
        finish(on: route, rejectedStatus: 413)
      } catch {
        finish(on: route, error: startupDeliveryError("连不上后台服务"), done: nil)
      }
    }
  }

  private func startupDeliveryError(_ error: String) -> String? {
    let activity = AppSetup.activity
    return LocalBackendPreparation.deliveryError(error, preparing: activity == .running,
                                                 inStartupGrace: HubAPI.inStartupGrace(), setupFailed: activity.failure != nil)
  }

  private func sendRemote(on route: HubBinding.Route, queued: Int) {
    // 与本机路径一致：切换进行中不发；finish() 负责 end()。
    do { try writeGate?.begin() } catch { return }
    inFlight = true
    lock.withLock { droppedAtSend = diskStatus.dropped }
    Task { [weak self, writeGate] in
      guard let self else { writeGate?.end(); return }
      do {
        guard let (session, recorder) = try await upload.tracedRemoteSession(for: route) else {
          throw RemoteDeviceSession.Failure.unavailable
        }
        let delivery: RemoteDeviceSession.CaptureDelivery
        if let completed = try await session.completedCapture() {
          delivery = completed
        } else {
          let excluding = try await session.reservedCaptureIDs()
          let unresolved = try await session.unknownCaptureOutcomes()
          let unresolvedMessage = unresolved == 0 ? nil : "有 \(unresolved) 条已移出待发队列的记录发送结局未知。"
          guard queued > 0 else {
            finish(on: route, error: unresolvedMessage, done: nil)
            return
          }
          let limits = try await session.captureBatchLimits()
          let (batch, queued) = await withCheckedContinuation { continuation in
            self.io.async {
              let buffer = self.buffer(for: route)
              let batch = buffer.eligibleBatch(limit: limits.count, excluding: excluding.union(limits.requiresDirect)) {
                session.captureRecordFits($0, budget: limits.bytes)
              }
              continuation.resume(returning: (batch, buffer.count))
            }
          }
          guard !batch.isEmpty else {
            var message: String?
            if queued > excluding.count { message = "待发送队列中有记录需要直连上传。" }
            finish(on: route, error: unresolvedMessage ?? message, done: nil)
            return
          }
          // “已交给传输”标记由 sendCapture 按实际打包的记录 ID 在任何网络 I/O 前写入。
          delivery = try await session.sendCapture(batch)
        }
        let trace = delivery.ids.first.flatMap { recorder?.trace(.upload, subject: $0) }
        if let status = delivery.rejectedStatus {
          trace?.record(.error, .running, .failure(DeviceClientError.operationError(op: "ingest", status: status, message: nil)))
          if let nonce = delivery.nonce { try await session.releaseRejectedCapture(nonce: nonce, status: status) }
          finish(on: route, rejectedStatus: status)
          return
        }
        guard let receipt = DeliveryReceipt.decode(delivery.body, batchCount: delivery.ids.count) else {
          trace?.record(.error, .running, .init(retryable: true, code: .unknown))
          finish(on: route, error: "后台未确认完整接收，待发送记录已保留。", done: nil)
          return
        }
        let rejected = receipt.rejected.count
        let done = (route, Set(delivery.ids), delivery.ids.count - rejected, rejected)
        finish(on: route, error: nil, done: done, relay: delivery.nonce.map { (session, $0) }, trace: trace, receipt: receipt)
      } catch RemoteDeviceSession.Failure.awaitingReceipt, is RemoteSwitchWriteGate.Paused {
        finish(on: route, error: nil, done: nil)
      } catch DeviceClientError.envelopeTooLarge {
        finish(on: route, rejectedStatus: 413)
      } catch DeviceClientError.operationError(_, let status, _), DeviceClientError.plaintextError(let status, _) {
        finish(on: route, rejectedStatus: status)
      } catch {
        finish(on: route, error: "远端后台暂不可用，待发送记录已保留。", done: nil)
      }
    }
  }

  private func finish(on route: HubBinding.Route, rejectedStatus: Int) {
    // A busy service clears on its own, on the relayed route as on the direct one.
    if rejectedStatus == 503 { return finish(on: route, error: nil, done: nil, status: 503) }
    let failure = UploadResponseFailure(status: rejectedStatus)
    finish(on: route, error: failure.message, done: nil, failureCategory: failure.category)
  }

  private func finish(on route: HubBinding.Route, error: String?, done: (HubBinding.Route, Set<String>, Int, Int)?, status: Int? = nil,
                      relay: (RemoteDeviceSession, String)? = nil, failureCategory: UploadResponseFailure.Category? = nil,
                      trace: OperationTrace? = nil, receipt: DeliveryReceipt? = nil) {
    io.async { [self] in
      var acknowledged = done
      if let done {
        do { try buffer(for: done.0).acknowledge(done.1, at: ProcessInfo.processInfo.systemUptime) }
        catch {
          acknowledged = nil
          trace?.record(.error, .running, .init(retryable: true, code: .storage))
        }
        if acknowledged != nil, let receipt {
          trace?.record(.result, done.2 > 0 ? .succeeded : .failed,
                        .init(status: .acknowledged, accepted: receipt.accepted, duplicates: receipt.duplicates,
                              rejected: receipt.rejected.count))
        }
      }
      let current = (try? config.hubRoute()) == route
      lock.lock()
      let previousError = networkError
      if current, let status { deliveryMetrics.received(status: status) }
      inFlight = false
      if current { networkError = error; uploadFailure = failureCategory }
      if current, error == nil, acknowledged != nil { droppedBeforeDelivery = max(droppedBeforeDelivery, droppedAtSend) }
      if let done = acknowledged {
        if done.0.remote == nil { sentCount += done.2 }
        else if current { remoteSent = (done.0, (remoteSent?.route == done.0 ? remoteSent?.count ?? 0 : 0) + done.2) }
        if current { batchRejected = done.3 > 0 }
        rejectedCount += done.3
      }
      lock.unlock()
      publishOutbox()
      if current && ((error != nil && previousError == nil) || status == 503) { onHealthEvent?() }
      if acknowledged != nil, let (session, nonce) = relay {
        // The journal's durable receipt remains recoverable even if this last
        // confirmation or the later mailbox DELETE fails.
        inFlight = true
        Task {
          let confirmed = (try? await session.confirmCapture(nonce: nonce)) != nil
          self.io.async {
            self.inFlight = false
            self.writeGate?.end()
            if confirmed || !current { self.sendNext() }
          }
        }
      } else {
        writeGate?.end()
        if acknowledged != nil || !current { sendNext() }
      }
    }
  }
  private func onIO<T>(_ action: @escaping () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
      io.async { continuation.resume(with: Result(catching: action)) }
    }
  }

  func mayImportHistory(on route: HubBinding.Route) async -> Bool {
    guard let session = try? await upload.remoteSession(for: route),
          let limits = try? await session.captureBatchLimits(),
          let reserved = try? await session.reservedCaptureIDs(), reserved.isEmpty,
          (try? await session.completedCapture()) == nil else { return false }
    return (try? await onIO { [self] in
      guard try config.hubRoute() == route, !inFlight else { return false }
      let active = buffer(for: route)
      if active.count == 0 { return true }
      return active.eligibleBatch(limit: 1, excluding: limits.requiresDirect) {
        session.captureRecordFits($0, budget: limits.bytes)
      }.isEmpty
    }) ?? false
  }

  func settleForSwitch() async throws -> Bool {
    try await onIO { [self] in
      retryOutbox()
      let active = buffer(for: try config.hubRoute())
      guard active.isPersisted else { throw RemoteSwitch.Failure.outboxNotPersisted }
      return !inFlight
    }
  }

  func switchBackPendingCount(on route: HubBinding.Route) async throws -> Int {
    try await onIO { [self] in
      guard route.remote != nil, try config.hubRoute() == route else { throw HubBinding.Failure.changed }
      let active = buffer(for: route)
      guard active.isPersisted else { throw RemoteSwitch.Failure.outboxNotPersisted }
      return try active.switchableCount(onlyUnsubmitted: true)
    }
  }

  func publishSwitch(previousLocal: HubBinding.Route?, from: HubBinding.Route, to: HubBinding.Route,
                     commit: @escaping () throws -> Void) async throws {
    try await onIO { [self] in
      guard try config.hubRoute() == from, from != to else { throw HubBinding.Failure.changed }
      retryOutbox()
      let source = buffer(for: from)
      guard source.isPersisted else { throw RemoteSwitch.Failure.outboxNotPersisted }
      let target = buffer(for: to)
      let now = ProcessInfo.processInfo.systemUptime
      target.retry(at: now)
      defer { publishOutbox() }
      try target.discardSwitchCopies()
      if let previousLocal {
        let oldLocal = buffer(for: previousLocal)
        oldLocal.retry(at: now)
        try oldLocal.copyForSwitch(to: target, onlyUnsubmitted: false)
      }
      try source.copyForSwitch(to: target, onlyUnsubmitted: previousLocal != nil)
      // Capture enqueues already scheduled on this queue were copied above. Later enqueues
      // run after commit and read the published generation before choosing their buffer.
      do { try commit() } catch {
        // 没发布成功：撤掉刚复制到目标代次的硬链副本，免得重复计入容量、密文滞留。
        try? target.discardSwitchCopies()
        throw error
      }
    }
  }

  func finishSwitchToRemote(from local: HubBinding.Route, to remote: HubBinding.Route) async throws {
    try await onIO { [self] in
      guard try config.hubRoute() == remote else { throw HubBinding.Failure.changed }
      let now = ProcessInfo.processInfo.systemUptime
      let source = buffer(for: local), target = buffer(for: remote)
      for item in [source, target] { item.retry(at: now) }
      defer { publishOutbox() }
      try source.removeSwitchCopies(in: target, onlyUnsubmitted: false)
    }
  }

  func finishSwitchBack(previousLocal: HubBinding.Route, remote: HubBinding.Route,
                        local: HubBinding.Route) async throws {
    try await onIO { [self] in
      let target = buffer(for: local)
      let oldLocal = buffer(for: previousLocal)
      let oldRemote = buffer(for: remote)
      let now = ProcessInfo.processInfo.systemUptime
      for item in [target, oldLocal, oldRemote] { item.retry(at: now) }
      defer { publishOutbox() }
      try oldLocal.removeSwitchCopies(in: target, onlyUnsubmitted: false)
      try oldRemote.removeSwitchCopies(in: target, onlyUnsubmitted: true)
    }
  }

}

/// 定时运行内置和已安装的插件。第三方插件由 runner 在只读沙箱内启动。
/// runner 通过本地 HTTP 或设备通道把记录交给 hub，数据库只由 hub 打开。
/// 所有运行排在一个串行队列里：常规增量、单个"立即运行"和维护导入互不并发，同一插件不会同时跑两份。
final class PluginScheduler {
  struct Outcome {
    var sessionReceipt: SessionImportReceipt?
    let ok: Bool; let accepted: Int; let at: Date
    /// 读的时候才按当前显示语言写出来：切换语言后，没再运行的来源也不留旧语言的字。
    private let render: () -> String
    var text: String { render() }
    init(ok: Bool, accepted: Int, text: @autoclosure @escaping () -> String, at: Date) {
      self.ok = ok; self.accepted = accepted; self.render = text; self.at = at
    }
  }
  let config: Config
  var plugins: [String] { DataSourceCatalog.plugins.map(\.id) + installedExtensions().map(\.id) }
  private var active = Set<String>()
  private var process: Process?
  private var stopReason: OperationRecorder.Code?
  private let settings: SettingsStore
  private var sessions: SessionCapture
  private var globalPause: GlobalCapturePause
  var sessionCapture: SessionCapture { lock.withLock { sessions } }

  private static func readsHistory(_ name: String) -> Bool {
    name == "browser" || name == "agent-sessions" || name.hasPrefix("ext-")
  }

  // Called under lock. Resuming a source must not revive requests from the cancelled run.
  private func stopCurrent(_ reason: OperationRecorder.Code = .interrupted) {
    guard stopReason == nil else { return }
    stopReason = reason
    if let process, process.isRunning { process.terminate() }
  }

  func updateGlobalPause(_ pause: GlobalCapturePause) {
    lock.withLock {
      if pause.until != nil, let current, Self.readsHistory(current) { stopCurrent() }
      pause.save(to: settings)
      globalPause = pause
    }
  }

  func setSessionEnabled(_ source: String, _ on: Bool) {
    let refresh = lock.withLock {
      guard AgentTools.session(source: source) != nil, sessions.enabled(source) != on else { return false }
      sessions.set(source, enabled: on, preferences: settings)
      if current == "agent-sessions" {
        stopCurrent()
        return true
      }
      return on
    }
    if refresh { run(["agent-sessions"], since: nil) }
  }
  func setActive(_ id: String, _ on: Bool) {
    lock.lock(); defer { lock.unlock() }
    if on { active.insert(id) } else { active.remove(id); if current == id { stopCurrent() } }
  }
  private func canRun(_ id: String) -> Bool { lock.withLock { canLaunch(id) } }
  // Called under lock, including immediately before spawning the reader.
  private func canLaunch(_ id: String) -> Bool {
    active.contains(id) && (!Self.readsHistory(id) || globalPause.until == nil) && isEnabled(id)
  }
  func installedExtensions() -> [ExtensionPlugin] {
    let root = config.dataDir.appendingPathComponent("extensions")
    return ((try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [])
      .filter { $0.lastPathComponent.hasPrefix("ext-") }
      .compactMap { url in
        guard let data = try? Data(contentsOf: url.appendingPathComponent("installed.json")),
              let plugin = try? JSONDecoder().decode(ExtensionPlugin.self, from: data),
              plugin.id == url.lastPathComponent else { return nil }
        return plugin
      }
      .sorted { $0.id < $1.id }
  }
  func manage(_ request: PluginRequest) async throws -> PluginResponse {
    let config = self.config
    if request.action == "prepare", request.id == nil, request.source?.hasPrefix("/") != true {
      throw HubError(message: L10n.Settings.pluginManifestNote, status: 0)
    }
    let writeGate = self.writeGate
    let queue = ["install", "configure", "uninstall"].contains(request.action) ? jobs : DispatchQueue.global(qos: .utility)
    return try await withCheckedThrowingContinuation { continuation in
      queue.async {
        do {
          try writeGate?.begin()
          defer { writeGate?.end() }
          if request.needsLocalBackend && !config.allowsLocalHub {
            throw HubError(message: L10n.Settings.pluginDeletionNeedsLocalBackend, status: 0)
          }
          guard let repo = config.repo else { throw HubError(message: L10n.Settings.installFolderMissing, status: 0) }
          let p = Process(), output = Pipe(), input = Pipe()
          p.executableURL = URL(fileURLWithPath: config.bun)
          p.arguments = ["\(repo)/hub/src/cli.ts", "plugins"]
          var env = ProcessInfo.processInfo.environment; env["RA_DATA_DIR"] = config.dataDir.path; p.environment = env
          var command = request
          command.hub = request.needsLocalBackend ? config.hubURL.absoluteString : nil
          let data = try JSONEncoder().encode(command)
          p.standardOutput = output; p.standardInput = input; p.standardError = FileHandle.nullDevice
          try p.run()
          input.fileHandleForWriting.write(data); try? input.fileHandleForWriting.close()
          let response = output.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
          let result = try JSONDecoder().decode(PluginResponse.self, from: response)
          continuation.resume(returning: result)
        } catch { continuation.resume(throwing: error) }
      }
    }
  }
  /// 由注册表提供：停用的插件不运行。
  var isEnabled: (String) -> Bool = { _ in true }
  private var last: [String: Outcome] = [:]
  private var current: String?
  private var regularQueued = false
  private let lock = NSLock()
  private let jobs = DispatchQueue(label: "tacit.plugins", qos: .utility)
  private let deviceSession: HostDeviceSession?
  private let writeGate: RemoteSwitchWriteGate?
  private let diagnosticRecorder: ((String) -> OperationRecorder?)?

  init(config: Config, deviceSession: HostDeviceSession? = nil, writeGate: RemoteSwitchWriteGate? = nil,
       settings: SettingsStore = UserDefaults.standard, globalPause: GlobalCapturePause = .init(),
       diagnosticRecorder: ((String) -> OperationRecorder?)? = nil) {
    self.config = config
    self.deviceSession = deviceSession
    self.writeGate = writeGate
    self.settings = settings
    self.sessions = SessionCapture(preferences: settings)
    self.globalPause = globalPause
    self.diagnosticRecorder = diagnosticRecorder
  }

  var available: Bool { config.repo != nil && FileManager.default.isExecutableFile(atPath: config.bun) }

  /// 常规增量：已有一轮在排队时不再重复排。
  func runAll() {
    guard available else { return }
    lock.lock(); if regularQueued { lock.unlock(); return }; regularQueued = true; lock.unlock()
    let queuedAt = Date()
    jobs.async {
      self.lock.lock(); self.regularQueued = false; self.lock.unlock()
      for p in self.plugins where self.canRun(p) { _ = self.run(p, since: nil, queuedAt: queuedAt) }
    }
  }

  /// 指定插件运行一次（立即运行、同步、导入）。完成回调在后台线程，参数是每个插件的结果。
  func run(_ names: [String], since: Date?, completion: (([String: Outcome]) -> Void)? = nil) {
    enqueue(names, since: since, tool: nil, completion: completion)
  }

  private func enqueue(_ names: [String], since: Date?, tool: (source: String, route: HubBinding.Route)?,
                       completion: (([String: Outcome]) -> Void)?) {
    guard available else { completion?([:]); return }
    let queuedAt = Date()
    jobs.async {
      var results: [String: Outcome] = [:]
      for p in names where self.canRun(p) { results[p] = self.run(p, since: since, queuedAt: queuedAt, tool: tool) }
      completion?(results)
    }
  }

  private func resolveConnection(on route: HubBinding.Route) throws -> HostDeviceSession.Connection? {
    guard let deviceSession else {
      if route.remote != nil { throw RemoteDeviceAccess.Failure.unavailable }
      return nil
    }
    let done = DispatchSemaphore(value: 0)
    var resolved: Result<HostDeviceSession.Connection?, Error>?
    Task {
      do { resolved = .success(try await deviceSession.connection(for: route)) }
      catch { resolved = .failure(error) }
      done.signal()
    }
    done.wait()
    return try resolved?.get()
  }

  func importRecentSession(_ source: String) async -> SessionImportReceipt? {
    guard available, let route = try? config.hubRoute(), lock.withLock({
      canLaunch("agent-sessions") && sessions.importPauses(for: source) != nil
    }) else { return nil }
    return await withCheckedContinuation { completion in
      enqueue(["agent-sessions"], since: PluginImport.since(.reimportRecent), tool: (source, route)) { outcomes in
        completion.resume(returning: outcomes["agent-sessions"]?.sessionReceipt)
      }
    }
  }

  private func run(_ name: String, since: Date?, queuedAt: Date, tool: (source: String, route: HubBinding.Route)? = nil) -> Outcome {
    // The full scan and the one-tool receipt have different scopes.
    func finish(_ value: Outcome) -> Outcome { tool == nil ? set(name, value) : value }
    do { try writeGate?.begin() }
    catch { return Outcome(ok: false, accepted: 0, text: L10n.Settings.switchingBackend, at: Date()) }
    defer { writeGate?.end() }
    guard let repo = config.repo else { return Outcome(ok: false, accepted: 0, text: L10n.Settings.repoMissing, at: Date()) }
    lock.lock(); current = name; lock.unlock()
    defer { lock.withLock { current = nil; process = nil; stopReason = nil } }
    guard let route = try? config.hubRoute(), tool == nil || tool?.route == route else {
      return finish(Outcome(ok: false, accepted: 0, text: L10n.Settings.backendDeviceUnavailable, at: Date()))
    }
    let connection: HostDeviceSession.Connection?
    do {
      connection = try resolveConnection(on: route)
    } catch {
      if let diagnosticRecorder, let scope = OperationPublishing.pairedScope(config: config, route: route) {
        let trace = diagnosticRecorder(scope)?.trace(.plugin)
        trace?.queued(at: queuedAt)
        trace?.record(.result, .failed, .failure(error))
      }
      return finish(Outcome(ok: false, accepted: 0, text: L10n.Settings.backendDeviceUnavailable, at: Date()))
    }
    let recorder: OperationRecorder?
    if let diagnosticRecorder, let connection {
      recorder = diagnosticRecorder(connection.diagnosticScope)
    } else if let diagnosticRecorder, let token = config.token {
      recorder = diagnosticRecorder(OperationRecorder.scope(route: route, device: config.device, identity: token))
    } else {
      recorder = nil
    }
    let trace = recorder?.trace(.plugin)
    trace?.queued(at: queuedAt)
    trace?.record(.state, .running, .init(status: .claimed))
    let p = Process()
    p.executableURL = URL(fileURLWithPath: config.bun)
    if let connection {
      if name.hasPrefix("ext-") {
        p.arguments = ["\(repo)/hub/src/cli.ts", "plugin-run", name, "--transport", "stdio", "--device", connection.deviceID] + PluginImport.arguments(plugin: name, since: since)
      } else {
        p.arguments = ["\(repo)/hub/src/cli.ts", "run-plugin", name, "--transport", "stdio", "--device", connection.deviceID,
                       "--", config.bun, "\(repo)/plugins/\(name)/main.ts"] + PluginImport.arguments(plugin: name, since: since)
      }
    } else if name.hasPrefix("ext-") {
      p.arguments = ["\(repo)/hub/src/cli.ts", "plugin-run", name, "--hub", config.hubURL.absoluteString] + PluginImport.arguments(plugin: name, since: since)
    } else {
      p.arguments = ["\(repo)/hub/src/cli.ts", "run-plugin", name, "--hub", config.hubURL.absoluteString,
                     "--", config.bun, "\(repo)/plugins/\(name)/main.ts"] + PluginImport.arguments(plugin: name, since: since)
    }
    var env = ProcessInfo.processInfo.environment
    env["RA_DATA_DIR"] = config.dataDir.path
    env["RA_CAPTURE_PAUSES"] = nil
    env["RA_EXTENSION_PAUSES"] = nil
    env["RA_SESSION_PAUSES"] = nil
    if name == "agent-sessions" {
      env["LC_ALL"] = AppLanguage.current == .zh ? "zh_CN.UTF-8" : "en_US.UTF-8"
    }
    let out = Pipe()
    let input = connection == nil ? nil : Pipe()
    if let input { p.standardInput = input }
    p.standardOutput = out; p.standardError = FileHandle.nullDevice
    let started = Date()
    lock.lock()
    guard stopReason == nil, canLaunch(name) else {
      lock.unlock()
      trace?.record(.result, .cancelled, .init(status: .skipped))
      return Outcome(ok: true, accepted: 0, text: L10n.Settings.disabledOrPaused, at: Date())
    }
    do {
      if Self.readsHistory(name) {
        guard let intervals = globalPause.intervals else { throw CocoaError(.fileReadCorruptFile) }
        env["RA_CAPTURE_PAUSES"] = String(decoding: try JSONEncoder().encode(intervals), as: UTF8.self)
      }
      if name == "agent-sessions" {
        let pauses: [String: [Int64]]
        if let tool {
          guard let scoped = sessions.importPauses(for: tool.source) else { throw CancellationError() }
          pauses = scoped
        } else { pauses = sessions.pauses }
        env["RA_SESSION_PAUSES"] = String(decoding: try JSONEncoder().encode(pauses), as: UTF8.self)
      } else if name.hasPrefix("ext-") {
        // Only the trusted plugin-run process consumes these. The sandbox builds its own environment.
        let times = try SourceToggles(store: settings).extensionPauses(name)
        guard times.count.isMultiple(of: 2) else { throw CocoaError(.fileReadCorruptFile) }
        env["RA_EXTENSION_PAUSES"] = String(decoding: try JSONEncoder().encode(times), as: UTF8.self)
      }
      p.environment = env
      try p.run(); process = p; lock.unlock()
      trace?.record(.state, .running, .init(status: .processing))
    } catch {
      lock.unlock()
      trace?.record(.result, .failed, .init(code: .unknown))
      return finish(Outcome(ok: false, accepted: 0, text: L10n.Settings.failedToStart, at: Date()))
    }
    let timer = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.lock.withLock {
        guard self.process === p, self.stopReason == nil, p.isRunning else { return }
        trace?.record(.error, .running, .init(code: .timeout))
        self.stopCurrent(.timeout)
      }
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + PluginImport.timeout(since: since), execute: timer)
    let summary: String
    if let connection, let deviceSession, let input {
      try? input.fileHandleForReading.close()
      try? out.fileHandleForWriting.close()
      let readHandle = out.fileHandleForReading
      let writeHandle = input.fileHandleForWriting
      let channel = StdioLineChannel(readFD: readHandle.fileDescriptor, writeFD: writeHandle.fileDescriptor)
      let proxyDone = DispatchSemaphore(value: 0)
      var lastLine = ""
      Task.detached(priority: .utility) {
        defer {
          try? readHandle.close()
          try? writeHandle.close()
          proxyDone.signal()
        }
        lastLine = await PluginProxy.serve(
          channel: channel,
          deviceID: connection.deviceID,
          allowedSources: PluginProxy.allowedSources(for: name)
        ) { op, body in
          func checkRun() throws {
            guard self.lock.withLock({ self.process === p && self.stopReason == nil }) else { throw CancellationError() }
          }
          var request = body
          let count = body["records"]?.arrayValue?.count
          if let trace {
            try checkRun()
            if let context = await trace.attempt(.init(status: .sending, recordCount: count)) {
              request["operation_context"] = context.json
            }
          }
          // A pause can arrive while reading the pipe or awaiting the trace context.
          try checkRun()
          do {
            guard let reply = try await deviceSession.send(op: op, body: request, on: connection.route, diagnosticScope: recorder?.scope) else {
              throw DeviceClientError.deviceRemoved(message: nil)
            }
            if let count, let receipt = DeliveryReceipt.decode(reply.bodyData, batchCount: count) {
              trace?.record(.state, .running, .init(status: .acknowledged, accepted: receipt.accepted,
                                                    duplicates: receipt.duplicates, rejected: receipt.rejected.count))
            }
            return reply
          } catch {
            trace?.record(.error, .running, .failure(error))
            throw error
          }
        }
      }
      proxyDone.wait()
      p.waitUntilExit(); timer.cancel()
      summary = lastLine
    } else {
      let data = out.fileHandleForReading.readDataToEndOfFile()
      p.waitUntilExit(); timer.cancel()
      summary = String(data: data, encoding: .utf8)?.split(separator: "\n").last.map(String.init) ?? ""
    }
    let stopped = lock.withLock { stopReason }
    let ok = p.terminationStatus == 0 && stopped == nil
    var accepted: Int?, failure: String?, warnings: [String] = []
    var receipt: SessionImportReceipt?
    if let d = summary.data(using: .utf8), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
      accepted = j["accepted"] as? Int; failure = j["failure"] as? String
      warnings = j["warnings"] as? [String] ?? []
      let scan = j["sessionTools"] as? [String: String]
      if let tool, let accepted, accepted >= 0, stopped == nil {
        receipt = SessionImportReceipt(accepted: accepted, duplicates: max(0, j["duplicates"] as? Int ?? 0),
                                       failed: !ok || failure != nil || scan == nil, skippedLines: !warnings.isEmpty,
                                       scan: scan?[tool.source])
      }
      if name == "agent-sessions", ok, failure == nil, let scan {
        lock.withLock {
          guard stopReason == nil else { return }
          sessions.recordScan(scan, only: tool?.source)
        }
      }
    }
    let cancelled = stopped == .interrupted
    let outcome: OperationRecorder.Outcome = ok ? .succeeded : (cancelled ? .cancelled : .failed)
    trace?.record(.result, outcome, .init(duration: Date().timeIntervalSince(started),
                                          accepted: accepted.flatMap { $0 >= 0 ? $0 : nil },
                                          code: stopped ?? (ok ? nil : .unknown)))
    let exitStatus = p.terminationStatus, elapsed = Date().timeIntervalSince(started)
    var result = Outcome(ok: ok, accepted: accepted ?? 0, text: PluginImport.outcomeText(
      ok: ok, exitStatus: exitStatus, accepted: accepted, elapsed: elapsed, failure: cancelled ? "interrupted" : failure, warnings: warnings), at: Date())
    result.sessionReceipt = receipt
    return finish(result)
  }

  private func set(_ name: String, _ v: Outcome) -> Outcome { lock.lock(); last[name] = v; lock.unlock(); return v }
  func outcome(_ name: String) -> Outcome? { lock.lock(); defer { lock.unlock() }; return last[name] }
  func isRunning(_ name: String) -> Bool { lock.lock(); defer { lock.unlock() }; return current == name }
  /// collector-status.json 用。
  func status() -> [String: String] { lock.lock(); defer { lock.unlock() }; return last.mapValues(\.text) }
}

extension HubClient {
  /// A committed segment cut withdraws queued uploads of the replaced versions.
  func withdrawQueuedVersions(_ ids: Set<String>) throws {
    guard !ids.isEmpty else { return }
    try io.sync {
      try buffer(for: try? config.hubRoute()).acknowledge(ids, at: ProcessInfo.processInfo.systemUptime)
    }
  }
}
