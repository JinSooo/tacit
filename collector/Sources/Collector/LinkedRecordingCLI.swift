import CollectorCore
import Darwin
import Foundation

struct LinkedRecordingRequest: Sendable {
  enum Action: String, Sendable {
    case status, prepare, enable, run, stop, scheduled
    case archiveEnable = "archive-enable"
    case archiveDisable = "archive-disable"
    var stopping: Bool { self == .stop || self == .archiveDisable }
  }
  let action: Action
  let route: HubBinding.Route
  let slot: String?
  let archiveSession: String?

  init(_ args: [String: Any], on route: HubBinding.Route) throws {
    guard route.remote != nil else { throw NSHFailure.denied }
    guard args.keys.allSatisfy({ ["action", "generation", "slot", "archive_session"].contains($0) }),
          let name = args["action"] as? String, let action = Action(rawValue: name), action != .scheduled,
          let value = args["generation"] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
          let generation = value as? Int else { throw NSHFailure.invalid }
    guard generation == route.generation else { throw NSHFailure.changed }
    let slot = args["slot"] as? String
    if action == .prepare || action == .enable || action == .archiveEnable {
      guard let slot, Self.validSlot(slot) else { throw NSHFailure.invalid }
    } else if args["slot"] != nil { throw NSHFailure.invalid }
    if let session = args["archive_session"] {
      guard action == .archiveEnable, let value = session as? String, Self.validSession(value) else { throw NSHFailure.invalid }
      archiveSession = value
    } else { archiveSession = nil }
    self.action = action
    self.route = route
    self.slot = slot
  }

  init(scheduledOn route: HubBinding.Route) {
    action = .scheduled
    self.route = route
    slot = nil
    archiveSession = nil
  }

  static func validSlot(_ value: String) -> Bool {
    value.wholeMatch(of: #/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/#) != nil
  }

  static func validSession(_ value: String) -> Bool {
    value.wholeMatch(of: #/[0-9a-f]{64}/#) != nil
  }

  func opening(device: String) throws -> [String: DeviceJSON] {
    guard let remote = route.remote else { throw NSHFailure.denied }
    var first: [String: DeviceJSON] = [
      "action": .string(action.rawValue), "generation": .int(Int64(route.generation)),
      "hub_id": .string(remote.hub_id), "device_id": .string(device),
    ]
    first["slot"] = slot.map(DeviceJSON.string)
    first["archive_session"] = archiveSession.map(DeviceJSON.string)
    return first
  }
}

/// One child per operation. Only the blocking pipe and process calls use the
/// utility queue. A slow recording must not hold a Swift executor or a sync lock.
final class LinkedRecordingCLI: @unchecked Sendable {
  typealias Object = [String: DeviceJSON]
  private static let limit = 8 * 1024 * 1024
  private static let newline = Data([10])
  private let queue = DispatchQueue(label: "tacit.linked-recordings", qos: .utility)
  private let process = Process()
  private let exited = DispatchGroup()
  private let input = Pipe()
  private let output = Pipe()
  private var unread = Data()
  private let lock = NSLock()
  private var cancelled = false
  private var launched = false
  private let deadline = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
  private let idleTimeout: TimeInterval

  init(idleTimeout: TimeInterval = 300) {
    self.idleTimeout = idleTimeout
    deadline.setEventHandler { [weak self] in self?.cancel() }
    deadline.resume()
  }

  deinit { deadline.cancel() }

  private func io<T>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result(catching: work)) }
    }
  }

  private func launch(_ config: Config) throws {
    guard !lock.withLock({ cancelled }), let repo = config.repo else { throw NSHFailure.unavailable }
    process.executableURL = URL(fileURLWithPath: config.bun)
    process.arguments = ["--no-install", repo + "/hub/src/cli.ts", "backup", "linked", "--data-dir", config.dataDir.path]
    process.currentDirectoryURL = URL(fileURLWithPath: repo)
    process.environment = ProcessInfo.processInfo.environment.merging(["RA_DATA_DIR": config.dataDir.path]) { _, value in value }
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    // launch and cleanup can run on different GCD threads. Waiting on the
    // current thread's run loop with waitUntilExit() can miss a fast exit.
    exited.enter()
    process.terminationHandler = { [exited] _ in exited.leave() }
    do { try process.run() }
    catch { exited.leave(); throw error }
    let stopped = lock.withLock { launched = true; return cancelled }
    if stopped {
      // Cancelled during launch, before any protocol input. On quit the
      // parent may exit before a delayed kill can run.
      forceQuit()
      throw CancellationError()
    }
  }

  func forceQuit() {
    let started = lock.withLock { cancelled = true; return launched }
    if started && process.isRunning { kill(process.processIdentifier, SIGKILL) }
  }

  private func cancel() {
    let stop = lock.withLock {
      guard !cancelled else { return false }
      cancelled = true
      return launched
    }
    if stop { terminate() }
  }

  private func terminate() {
    guard process.isRunning else { return }
    process.terminate()
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.5) { [process] in
      if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
  }

  private func close() {
    deadline.cancel()
    try? input.fileHandleForWriting.close()
    try? output.fileHandleForReading.close()
    exited.wait()
  }

  private func write(_ value: Object) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    var data = try encoder.encode(value)
    guard data.count <= Self.limit, !lock.withLock({ cancelled }) else { throw NSHFailure.unavailable }
    data.append(10)
    deadline.schedule(deadline: .now() + idleTimeout)
    guard FrozenHistoryCommands.writeInput(data, to: input.fileHandleForWriting.fileDescriptor) else {
      throw NSHFailure.unavailable
    }
  }

  // On macOS read(upToCount:) can wait for the whole buffer, deadlocking
  // a child which already sent a short line and is waiting for our reply.
  // One read(2) returns the available bytes. Scan each block only once.
  private func readLine() throws -> Data {
    let fd = output.fileHandleForReading.fileDescriptor
    var line = Data()
    while true {
      if unread.isEmpty {
        var block = Data(count: 64 * 1024)
        let count = block.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else { throw NSHFailure.unavailable }
        unread = block.prefix(count)
      }
      let lf = unread.range(of: Self.newline)?.lowerBound
      let prefix = unread[..<(lf ?? unread.endIndex)]
      guard line.count + prefix.count <= Self.limit else { throw NSHFailure.unavailable }
      line.append(prefix)
      if let lf {
        unread = unread[unread.index(after: lf)...]
        return line
      }
      unread = Data()
    }
  }

  private func finish() throws {
    deadline.schedule(deadline: .now() + min(idleTimeout, 5))
    try input.fileHandleForWriting.close()
    guard unread.isEmpty, (try output.fileHandleForReading.read(upToCount: 1))?.isEmpty != false else {
      throw NSHFailure.unavailable
    }
    exited.wait()
    guard !lock.withLock({ cancelled }), process.terminationReason == .exit, process.terminationStatus == 0 else {
      throw NSHFailure.unavailable
    }
  }

  func run(config: Config, request: LinkedRecordingRequest, target: LinkedRecordingTarget,
           copy: @escaping @MainActor @Sendable (String) throws -> Bool) async throws -> Data {
    try await withTaskCancellationHandler {
      do {
        try target.check()
        guard request.route == target.route else { throw NSHFailure.changed }
        let opening = try request.opening(device: target.deviceID)
        try await io { [self] in
          try launch(config)
          try target.check()
          try write(opening)
        }
        while true {
          try Task.checkCancellation()
          let line = try await io { try self.readLine() }
          try target.check()
          let message = try JSONDecoder().decode([String: Object].self, from: line)
          guard message.count == 1 else { throw NSHFailure.unavailable }
          if let result = message["result"] {
            try await io { try self.finish() }
            try target.check()
            let data: Data
            if target.localOnly {
              guard request.action == .status || request.action.stopping, let enabled = result["enabled"]?.boolValue,
                    result["secret"] == nil else { throw NSHFailure.denied }
              var local: Object = ["enabled": .bool(enabled), "available": .bool(false)]
              local["archive_enabled"] = result["archive_enabled"]
              if let issue = result["issue"] { local["issue"] = issue }
              data = try await Self.publicResult(local, request: request, copy: copy)
            } else {
              data = try await Self.publicResult(result, request: request, copy: copy)
            }
            try await io { self.close() }
            return data
          }
          guard !request.action.stopping, let payload = message["send"], let action = payload["action"]?.stringValue,
                RemoteDeviceSession.recordingBackupActions.contains(action), payload["secret"] == nil else {
            throw NSHFailure.unavailable
          }
          let reply = try await target.transfer(payload)
          try target.check()
          try await io { try self.write(reply) }
        }
      } catch {
        cancel()
        try? await io { self.close() }
        throw (error as? NSHFailure) ?? NSHFailure.unavailable
      }
    } onCancel: { self.cancel() }
  }

  private static func publicResult(_ result: Object, request: LinkedRecordingRequest,
                                   copy: @MainActor @Sendable (String) throws -> Bool) async throws -> Data {
    guard result["enabled"]?.boolValue != nil, result["available"]?.boolValue != nil else {
      throw NSHFailure.unavailable
    }
    var fields = result
    let key = fields.removeValue(forKey: "secret")
    for (name, value) in fields {
      switch name {
      case "enabled", "available": break
      case "archive_available", "archive_enabled": guard value.boolValue != nil else { throw NSHFailure.unavailable }
      case "archive_session" where value.stringValue.map(LinkedRecordingRequest.validSession) == true: break
      case "archive_last":
        guard let stamp = value.stringValue, stamp.utf8.count == 24, stamp.hasSuffix("Z"),
              (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(stamp)) != nil
        else { throw NSHFailure.unavailable }
      case "library_backup":
        guard request.action == .status, let report = value.objectValue,
              ["off", "drive", "cloud", "folder"].contains(report["target"]?.stringValue ?? ""),
              report.allSatisfy({ field, item in
                switch field {
                case "target": return true
                case "last": return item.stringValue?.utf8.count == 24
                case "records": return (item.intValue ?? -1) >= 0
                case "problem": return item.boolValue == true
                default: return false
                }
              }) else { throw NSHFailure.unavailable }
      case "file", "last": guard value.stringValue != nil else { throw NSHFailure.unavailable }
      case "slot" where value.stringValue.map(LinkedRecordingRequest.validSlot) == true: break
      case "recordings", "pending", "archive_count": guard (value.intValue ?? -1) >= 0 else { throw NSHFailure.unavailable }
      case "issue", "archive_issue":
        guard ["waiting", "changed", "empty", "failed", "busy"].contains(value.stringValue ?? "") else { throw NSHFailure.unavailable }
      default: throw NSHFailure.unavailable
      }
    }
    if let key {
      guard request.action == .prepare, let secret = key.stringValue, !secret.isEmpty,
            fields["slot"] == nil || fields["slot"]?.stringValue == request.slot,
            !fields.values.contains(where: { $0.stringValue?.contains(secret) == true }) else {
        throw NSHFailure.unavailable
      }
      try Task.checkCancellation()
      guard try await copy(secret) else { throw NSHFailure.unavailable }
      fields["copied"] = .bool(true)
    }
    return try JSONEncoder().encode(fields)
  }
}
