import CollectorCore
import Foundation

/// A running CLI stays on one identity and never resolves a new session.
struct LinkedRecordingTarget: Sendable {
  let route: HubBinding.Route
  let deviceID: String
  let validate: @Sendable () throws -> Void
  let direct: @Sendable () async throws -> Bool
  let send: @Sendable ([String: DeviceJSON]) async throws -> DeviceResponsePayload
  var localOnly = false

  static func current(in viewer: AdaptiveViewerDataSource) async throws -> Self {
    guard let sync = viewer.activeSync else { throw NSHFailure.denied }
    guard let grant = await sync.recordingBackupSession else {
      guard let local = await sync.pendingRecordingControl else { throw NSHFailure.denied }
      return Self(route: local.route, deviceID: local.device, validate: {
        guard viewer.activeSync === sync else { throw NSHFailure.changed }
        try local.check()
      }, direct: { false }, send: { _ in throw NSHFailure.denied }, localOnly: true)
    }
    let session = grant.session
    let validate: @Sendable () throws -> Void = {
      guard viewer.activeSync === sync, grant.allowed() else { throw NSHFailure.changed }
      try session.validateRecordingBackup()
    }
    // Seal blocks on a separate actor so capture and sync can continue.
    let client = try await session.recordingBackupClient(validateViewer: validate)
    return Self(route: session.route, deviceID: session.link.device_id, validate: validate,
                direct: { try await session.hasDirectRecordingBackupRoute() },
                send: { try await client.send(op: "backup.transfer", body: $0) })
  }

  func check() throws {
    try Task.checkCancellation()
    try validate()
  }

  func transfer(_ payload: [String: DeviceJSON]) async throws -> [String: DeviceJSON] {
    try check()
    if localOnly {
      guard payload["action"]?.stringValue == "status" else { throw NSHFailure.denied }
      return ["status": .int(503), "body": .object([:])]
    }
    do {
      let reply = try await send(payload)
      guard reply.status != 401 && reply.status != 403 else { throw NSHFailure.denied }
      return ["status": .int(Int64(reply.status)), "body": .object(reply.body)]
    } catch DeviceClientError.deviceRemoved, DeviceClientError.operationError(_, 403, _),
            DeviceClientError.plaintextError(403, _), RemoteDeviceAccess.Failure.frozen {
      throw NSHFailure.denied
    } catch RemoteDeviceSession.Failure.unavailable, DeviceClientError.transportError, DeviceClientError.hubBusy,
            DeviceClientError.plaintextError(500...599, _) {
      try check()
      return ["status": .int(503), "body": .object([:])]
    }
  }
}

/// One owner for every reader window and the app timer. Stop takes precedence
/// but must reap the previous child before asking the CLI to persist the stop.
@MainActor final class LinkedRecordingBackup {
  typealias Resolve = @Sendable () async throws -> LinkedRecordingTarget
  typealias Copy = @MainActor @Sendable (String) throws -> Bool
  private let config: Config
  private let gate: RemoteSwitchWriteGate
  private let resolve: Resolve
  private var running: (request: LinkedRecordingRequest, job: Task<Data, Error>)?
  private weak var activeChild: LinkedRecordingCLI?
  private var revision = 0
  private var checking = false
  private var last: (route: HubBinding.Route, device: String, at: Date)?
  private var terminated = false

  init(config: Config, gate: RemoteSwitchWriteGate, resolve: @escaping Resolve) {
    self.config = config
    self.gate = gate
    self.resolve = resolve
  }

  func cancel(terminating: Bool = false) {
    terminated = terminated || terminating
    revision += 1
    last = nil
    running?.job.cancel()
  }

  // Called after the app has drained audio and capture. Do not depend on a
  // delayed SIGKILL still running once applicationWillTerminate returns.
  func finishTermination() {
    if terminated { activeChild?.forceQuit() }
  }

  private func register(_ child: LinkedRecordingCLI) throws {
    try Task.checkCancellation()
    guard !terminated else { throw NSHFailure.denied }
    activeChild = child
  }

  func tick(at now: Date = Date()) async {
    guard !terminated, !checking, running == nil, !gate.isPaused, !gate.isReturning else { return }
    checking = true
    defer { checking = false }
    let stamp = revision
    let target = try? await Self.scheduledTarget(in: config.dataDir, resolve: resolve)
    guard stamp == revision, !terminated, !Task.isCancelled else { return }
    guard let target else { last = nil; return }
    if let last, last.route == target.route, last.device == target.deviceID,
       (0..<900).contains(now.timeIntervalSince(last.at)) { return }
    last = (target.route, target.deviceID, now)
    _ = try? await start(LinkedRecordingRequest(scheduledOn: target.route), target: target, copy: { _ in false })
  }

  private nonisolated static func scheduledTarget(in directory: URL, resolve: Resolve) async throws -> LinkedRecordingTarget? {
    let file = directory.appendingPathComponent("linked-audio-backup.json")
    guard try FileManager.default.attributesOfItem(atPath: file.path)[.type] as? FileAttributeType == .typeRegular else {
      return nil
    }
    let target = try await resolve()
    try target.check()
    guard target.route.remote != nil, try await target.direct() else { return nil }
    return target
  }

  func perform(_ request: LinkedRecordingRequest, copy: @escaping Copy) async throws -> Data {
    guard request.action != .scheduled else { throw NSHFailure.invalid }
    return try await start(request, target: nil, copy: copy)
  }

  private func start(_ request: LinkedRecordingRequest, target: LinkedRecordingTarget?, copy: @escaping Copy) async throws -> Data {
    try Task.checkCancellation()
    guard !terminated, !gate.isPaused, !gate.isReturning, request.route.remote != nil else { throw NSHFailure.denied }
    let previous = running
    if let previous {
      guard request.route == previous.request.route else { throw NSHFailure.changed }
      guard request.action.stopping, !previous.request.action.stopping else { throw NSHFailure.busy }
      previous.job.cancel()
    }
    revision += 1
    let job = Task.detached(priority: .utility) { [config, gate, resolve] in
      if let previous { _ = await previous.job.result }
      try Task.checkCancellation()
      let pinned: LinkedRecordingTarget
      if let target { pinned = target } else { pinned = try await resolve() }
      guard pinned.route == request.route else { throw NSHFailure.changed }
      guard !pinned.localOnly || request.action == .status || request.action.stopping else { throw NSHFailure.denied }
      try gate.begin()
      defer { gate.end() }
      try pinned.check()
      let child = LinkedRecordingCLI()
      try await self.register(child)
      return try await withThrowingTaskGroup(of: Data.self) { group in
        group.addTask {
          try await child.run(config: config, request: request, target: pinned, copy: { secret in
            try pinned.check()
            return try copy(secret)
          })
        }
        // Check even when the child is silent or an HTTP reply is outstanding.
        group.addTask {
          while true {
            try await Task.sleep(for: .milliseconds(500))
            guard !gate.isPaused, !gate.isReturning else { throw NSHFailure.changed }
            try pinned.check()
          }
        }
        defer { group.cancelAll() }
        guard let data = try await group.next() else { throw NSHFailure.unavailable }
        try pinned.check()
        return data
      }
    }
    running = (request, job)
    defer { if running?.job == job { running = nil } }
    return try await withTaskCancellationHandler {
      do { return try await job.value }
      catch { throw (error as? NSHFailure) ?? NSHFailure.unavailable }
    } onCancel: { job.cancel() }
  }
}
