import CryptoKit
import Darwin
import Foundation

public enum DiagnosticOperation: String, Codable, Sendable {
  case upload = "sync.upload"
  case transcription = "audio.transcribe"
  case plugin = "plugin.run"
  case captureState = "capture.state"
}

public struct OperationContext: Codable, Equatable, Sendable {
  public let trace_key: String
  public let operation: DiagnosticOperation
  public let seq: Int

  public var json: DeviceJSON {
    .object(["trace_key": .string(trace_key), "operation": .string(operation.rawValue), "seq": .int(Int64(seq))])
  }

  static func audioAttempt(_ value: DeviceJSON?) -> DeviceJSON? {
    guard let fields = value?.objectValue, fields.count == 3,
          let key = fields["trace_key"]?.stringValue, OperationRecorder.isID(key),
          fields["operation"] == .string(DiagnosticOperation.transcription.rawValue),
          case .int(let seq) = fields["seq"], seq >= 3, seq <= 9_007_199_254_740_991 else { return nil }
    return value
  }
}

public struct OperationRecorder: Sendable {
  public static let publishOp = "operations.publish"

  public enum Phase: String, Codable, Sendable { case intent, accepted, attempt, state, error, result }
  public enum Outcome: String, Codable, Sendable { case running, succeeded, failed, cancelled, abandoned, unknown }
  public enum Status: String, Codable, Sendable {
    case queued, requeued, claimed, captured, processing, sending, acknowledged, recovered, skipped, interrupted
  }
  public enum Code: String, Codable, Sendable {
    case network, timeout, storage, storage_busy, invalid_input, permission, unknown, interrupted
  }

  public struct Attributes: Codable, Sendable {
    let status: Status?
    let record_count: Int?
    let duration_ms: Int?
    let accepted: Int?
    let duplicates: Int?
    let rejected: Int?
    let status_code: Int?
    let retryable: Bool?
    let error_code: Code?
    private(set) var control: CaptureStateObservation.Control?
    private(set) var target: String?
    private(set) var value: String?
    private(set) var source_ref: String?

    public init(status: Status? = nil, recordCount: Int? = nil, duration: TimeInterval? = nil,
                accepted: Int? = nil, duplicates: Int? = nil, rejected: Int? = nil,
                statusCode: Int? = nil, retryable: Bool? = nil, code: Code? = nil) {
      self.status = status
      self.record_count = recordCount
      self.duration_ms = duration.map { Int(max(0, min(86_400, $0)) * 1000) }
      self.accepted = accepted
      self.duplicates = duplicates
      self.rejected = rejected
      self.status_code = statusCode
      self.retryable = retryable
      self.error_code = code
    }

    fileprivate init(observation: CaptureStateObservation, key: SymmetricKey) {
      self.init()
      let field = observation.key
      control = field.control
      target = field.source?.target ?? "collector"
      value = observation.value
      if case .extensionSource(let id) = field.source {
        let input = Data("capture.state.source-ref\n\(id)".utf8)
        source_ref = DeviceProtocol.hexEncode(Data(HMAC<SHA256>.authenticationCode(for: input, using: key).prefix(16)))
      }
    }

    public static func failure(_ error: Error) -> Self {
      switch error {
      case DeviceClientError.hubBusy:
        return .init(statusCode: 503, retryable: true, code: .storage_busy)
      case DeviceClientError.deviceRemoved, DeviceClientError.invalidKey, DeviceClientError.keyStoreError:
        return .init(retryable: false, code: .permission)
      case DeviceClientError.operationError(_, let status, _), DeviceClientError.plaintextError(let status, _):
        return .init(statusCode: status, retryable: status == 429 || status >= 500,
                     code: status == 503 ? .storage_busy : (status == 401 || status == 403 ? .permission : .unknown))
      case DeviceClientError.envelopeTooLarge, DeviceClientError.invalidRequest:
        return .init(retryable: false, code: .invalid_input)
      case DeviceClientError.transportError(_, let code):
        return .init(retryable: true, code: code == .timedOut ? .timeout : .network)
      case let error as URLError:
        return .init(retryable: true, code: error.code == .timedOut ? .timeout : .network)
      case RemoteDeviceSession.Failure.awaitingReceipt, RemoteDeviceSession.Failure.journalFull:
        return .init(status: .requeued, retryable: true)
      case is RemoteSwitchWriteGate.Paused:
        return .init(status: .interrupted, retryable: true, code: .interrupted)
      default:
        return .init(code: .unknown)
      }
    }
  }

  struct Event: Codable, Sendable {
    let trace_key: String
    let operation: DiagnosticOperation
    let seq: Int
    let at_ms: Int64
    let phase: Phase
    let outcome: Outcome
    let attrs: Attributes?
  }

  struct Gap: Codable, Sendable {
    let id: String
    var from_ms: Int64
    var to_ms: Int64
    var dropped: Int
  }

  public struct Batch: Codable, Sendable {
    // Counts are used to validate receipts before removing a single event.
    fileprivate let events: [Event]
    fileprivate let gaps: [Gap]
    public var isEmpty: Bool { events.isEmpty && gaps.isEmpty }

    public func matches(_ data: Data) -> Bool {
      struct Receipt: Decodable { let accepted: Int; let gaps: Int }
      guard let receipt = try? JSONDecoder().decode(Receipt.self, from: data) else { return false }
      return receipt.accepted == events.count && receipt.gaps == gaps.count
    }
  }

  private struct Trace: Codable {
    let key: String
    var seq: Int
    var at: Int64
    var finished: Bool
  }

  private struct State: Codable {
    var traces: [String: Trace] = [:]
    var events: [Event] = []
    var gap: Gap?
    var sending: Batch?

    mutating func expire(before cutoff: Int64) -> Bool {
      let traceCount = traces.count, eventCount = events.count
      let expiredGap = gap.map { $0.from_ms <= cutoff } ?? false
      var changedBatch = false
      if let batch = sending {
        let fresh = Batch(events: batch.events.filter { $0.at_ms > cutoff },
                          gaps: batch.gaps.filter { $0.from_ms > cutoff })
        changedBatch = fresh.events.count != batch.events.count || fresh.gaps.count != batch.gaps.count
        if changedBatch { sending = fresh.isEmpty ? nil : fresh }
      }
      traces = traces.filter { $0.value.at > cutoff }
      events.removeAll { $0.at_ms <= cutoff }
      if expiredGap { gap = nil }
      return traceCount != traces.count || eventCount != events.count || changedBatch || expiredGap
    }

    mutating func trim() {
      if traces.count > 512 {
        let oldest = traces.sorted { a, b in
          if a.value.finished != b.value.finished { return a.value.finished }
          return a.value.at < b.value.at
        }
        for item in oldest.prefix(traces.count - 512) { traces.removeValue(forKey: item.key) }
      }
      let protected = sending?.events.count ?? 0
      while events.count > 512 {
        let event = events.remove(at: protected)
        var loss = gap ?? Gap(id: OperationRecorder.id(), from_ms: event.at_ms, to_ms: event.at_ms, dropped: 0)
        loss.from_ms = min(loss.from_ms, event.at_ms)
        loss.to_ms = max(loss.to_ms, event.at_ms)
        loss.dropped += 1
        gap = loss
      }
    }
  }

  // Keep FIFO order within one destination without making other bindings wait
  // for its disk writes. Workers in other processes use the directory lock.
  private final class Writer: @unchecked Sendable {
    let queue = DispatchQueue(label: "tacit.operation-outbox", qos: .utility)
    // Only the collector supplies these observations, and only on this serial queue.
    var captureBaseline: [CaptureStateObservation.Key: (value: String, at: Date)] = [:]
  }

  private final class Writers: @unchecked Sendable {
    private final class Entry {
      weak var writer: Writer?
      init(_ writer: Writer) { self.writer = writer }
    }

    private let lock = NSLock()
    private var entries: [URL: Entry] = [:]
    private var losses: [URL: Gap] = [:]

    func missed(_ file: URL, at: Int64, count: Int = 1) {
      lock.withLock {
        var gap = losses[file] ?? Gap(id: OperationRecorder.id(), from_ms: at, to_ms: at, dropped: 0)
        gap.from_ms = min(gap.from_ms, at)
        gap.to_ms = max(gap.to_ms, at)
        gap.dropped += count
        losses[file] = gap
      }
    }
    func loss(_ file: URL) -> Gap? { lock.withLock { losses[file] } }
    func savedLoss(_ file: URL) { lock.withLock { _ = losses.removeValue(forKey: file) } }

    func get(_ file: URL) -> Writer {
      lock.withLock {
        if let writer = entries[file]?.writer { return writer }
        entries = entries.filter { $0.value.writer != nil }
        let writer = Writer()
        entries[file] = Entry(writer)
        return writer
      }
    }
  }

  private static let writers = Writers()
  private static let limit = 512 * 1024
  private let directory: URL
  private let writer: Writer
  private let name: String
  public let scope: String
  private let readKey: @Sendable () -> SymmetricKey?

  public init?(directory: URL, scope: String, readKey: @escaping @Sendable () -> SymmetricKey?) {
    guard Self.isID(scope) else { return nil }
    self.directory = directory
    self.scope = scope
    self.readKey = readKey
    name = "operation-outbox-\(scope).enc"
    writer = Self.writers.get(directory.appendingPathComponent(name))
  }

  public static func scope(route: HubBinding.Route, device: String, identity: String) -> String {
    DeviceProtocol.hexEncode(Data(SHA256.hash(data: Data("\(route.generation)\n\(device)\n\(identity)".utf8)).prefix(16)))
  }

  public static func id() -> String { UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "") }

  static func isID(_ value: String) -> Bool {
    value.utf8.count == 32 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  public static func removeExpiredFiles(in directory: URL, at now: Date = Date()) {
    let cutoff = now.addingTimeInterval(-30 * 86_400).timeIntervalSince1970
    try? BindingFile.withDirectory(directory, missing: ()) { dir in
      guard flock(dir, LOCK_EX | LOCK_NB) == 0 else { return }
      defer { _ = flock(dir, LOCK_UN) }
      for name in try FileManager.default.contentsOfDirectory(atPath: directory.path) {
        let prefix = "operation-outbox-", suffix = ".enc"
        guard name.hasPrefix(prefix), name.hasSuffix(suffix),
              isID(String(name.dropFirst(prefix.count).dropLast(suffix.count))) else { continue }
        var info = stat()
        if fstatat(dir, name, &info, AT_SYMLINK_NOFOLLOW) == 0, info.st_mode & S_IFMT == S_IFREG,
           info.st_uid == getuid(), Double(info.st_mtimespec.tv_sec) < cutoff {
          _ = unlinkat(dir, name, 0)
        }
      }
    }
  }

  public func trace(_ operation: DiagnosticOperation, subject: String = OperationRecorder.id()) -> OperationTrace {
    precondition(operation != .captureState, "Capture state uses single-event observations")
    return OperationTrace(recorder: self, operation: operation, subject: subject)
  }

  public func recordCaptureState(_ observations: [CaptureStateObservation], at date: Date) {
    submit {
      let refresh = date.addingTimeInterval(-86_400)
      writer.captureBaseline = writer.captureBaseline.filter { $0.value.at > refresh }
      let changed = observations.filter { writer.captureBaseline[$0.key]?.value != $0.value }
      guard !changed.isEmpty else { return }
      let at = Int64(date.timeIntervalSince1970 * 1000)
      let saved: Void? = try? transaction { state, key in
        for observation in changed {
          state.events.append(Event(trace_key: Self.id(), operation: .captureState, seq: 1, at_ms: at,
                                    phase: .result, outcome: .succeeded, attrs: .init(observation: observation, key: key)))
        }
        state.trim()
        return ((), true)
      }
      if saved != nil {
        for observation in changed { writer.captureBaseline[observation.key] = (observation.value, date) }
      } else {
        Self.writers.missed(directory.appendingPathComponent(name), at: at, count: changed.count)
      }
    }
  }

  // The worker and host share the encrypted snapshot. Never wait for another process's file lock.
  private func transaction<T>(now: Date = Date(), _ change: (inout State, SymmetricKey) throws -> (T, Bool)) throws -> T? {
    guard let base = readKey() else { return nil }
    let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: base, info: Data(name.utf8), outputByteCount: 32)
    return try BindingFile.withDirectory(directory, missing: nil) { dir in
      // Lock the existing directory descriptor. Atomic snapshot replacement never invalidates the lock.
      guard flock(dir, LOCK_EX | LOCK_NB) == 0 else { return nil }
      defer { _ = flock(dir, LOCK_UN) }
      let aad = Data(name.utf8)
      var state = State()
      if let sealed = try BindingFile.read(name, in: directory, limit: Self.limit) {
        let plain = try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: key, authenticating: aad)
        state = try JSONDecoder().decode(State.self, from: plain)
      }
      let cutoff = Int64(now.timeIntervalSince1970 * 1000) - 30 * 86_400_000
      let expired = state.expire(before: cutoff)
      let file = directory.appendingPathComponent(name)
      let missed = Self.writers.loss(file)
      if let missed, missed.to_ms > cutoff {
        var gap = state.gap ?? Gap(id: missed.id, from_ms: max(missed.from_ms,cutoff+1), to_ms: missed.to_ms, dropped: 0)
        gap.from_ms = min(gap.from_ms,max(missed.from_ms,cutoff+1))
        gap.to_ms = max(gap.to_ms,missed.to_ms)
        gap.dropped += missed.dropped
        state.gap = gap
      }
      let (value, changed) = try change(&state, key)
      if (expired || changed || missed != nil), let sealed = try AES.GCM.seal(JSONEncoder().encode(state), using: key, authenticating: aad).combined {
        try BindingFile.write(sealed, named: name, in: directory, limit: Self.limit)
        if missed != nil { Self.writers.savedLoss(file) }
      }
      return value
    }
  }

  fileprivate func append(_ op: DiagnosticOperation, subject: String, date: Date, phase: Phase?,
                          outcome: Outcome, attrs: Attributes?) -> OperationContext? {
    enum AppendResult { case ignored, recorded(OperationContext) }
    let result: AppendResult? = try? transaction { state, key in
      // Queue identifiers stay local as keyed digests. The wire trace key is independently random.
      let input = Data("\(op.rawValue)\n\(subject)".utf8)
      let slot = DeviceProtocol.hexEncode(Data(HMAC<SHA256>.authenticationCode(for: input, using: key)))
      let at = Int64(date.timeIntervalSince1970 * 1000)
      var trace = state.traces[slot] ?? Trace(key: Self.id(), seq: 0, at: at, finished: false)
      guard !trace.finished, trace.seq == 0 || phase != nil else { return (.ignored, false) }
      func append(_ phase: Phase, _ outcome: Outcome, _ attrs: Attributes?) {
        trace.seq += 1
        state.events.append(Event(trace_key: trace.key, operation: op, seq: trace.seq,
                                  at_ms: at, phase: phase, outcome: outcome, attrs: attrs))
      }
      if trace.seq == 0 {
        append(.intent, .running, nil)
        append(.accepted, .running, .init(status: .queued))
      }
      if let phase { append(phase, outcome, attrs) }
      trace.at = max(trace.at, at)
      trace.finished = phase == .result
      state.traces[slot] = trace
      state.trim()
      return (.recorded(OperationContext(trace_key: trace.key, operation: op, seq: trace.seq)), true)
    }
    if case .recorded(let context) = result { return context }
    if result == nil { Self.writers.missed(directory.appendingPathComponent(name), at: Int64(date.timeIntervalSince1970 * 1000)) }
    return nil
  }

  public func batch(at now: Date = Date()) async -> Batch? {
    await withCheckedContinuation { continuation in
      writer.queue.async {
        let value = try? transaction(now: now) { state, _ in
          if let batch = state.sending { return (batch, false) }
          let batch = Batch(events: Array(state.events.prefix(64)), gaps: [state.gap].compactMap { $0 })
          guard !batch.isEmpty else { return (batch, false) }
          state.sending = batch
          state.gap = nil
          return (batch, true)
        }
        continuation.resume(returning: value)
      }
    }
  }

  public func acknowledge(_ batch: Batch) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      writer.queue.async {
        _ = try? transaction { state, _ in
          guard let sending = state.sending,
                sending.events.map({ "\($0.trace_key):\($0.seq)" }) == batch.events.map({ "\($0.trace_key):\($0.seq)" }),
                sending.gaps.map(\.id) == batch.gaps.map(\.id) else { return ((), false) }
          state.events.removeFirst(sending.events.count)
          state.sending = nil
          return ((), true)
        }
        continuation.resume()
      }
    }
  }

  public func drain() async {
    _ = await withCheckedContinuation { (continuation: CheckedContinuation<OperationContext?, Never>) in
      let reply = OperationTrace.AttemptReply(continuation)
      writer.queue.async { reply.complete(nil) }
      DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(150)) { reply.complete(nil) }
    }
  }

  fileprivate func submit(_ action: @escaping @Sendable () -> Void) { writer.queue.async(execute: action) }
}

public struct OperationTrace: Sendable {
  fileprivate let recorder: OperationRecorder
  fileprivate let operation: DiagnosticOperation
  fileprivate let subject: String

  public func queued(at: Date = Date()) { record(nil, at: at) }

  public func record(_ phase: OperationRecorder.Phase?, _ outcome: OperationRecorder.Outcome = .running,
                     _ attrs: OperationRecorder.Attributes? = nil, at: Date = Date()) {
    // Intent and acceptance are assigned by the recorder and final outcomes are reserved for results.
    guard phase != .intent, phase != .accepted else { return }
    recorder.submit { _ = recorder.append(operation, subject: subject, date: at, phase: phase, outcome: outcome, attrs: attrs) }
  }

  public func attempt(_ attrs: OperationRecorder.Attributes = .init(status: .sending)) async -> OperationContext? {
    let at = Date()
    return await withCheckedContinuation { continuation in
      let reply = AttemptReply(continuation)
      recorder.submit { reply.complete(recorder.append(operation, subject: subject, date: at, phase: .attempt, outcome: .running, attrs: attrs)) }
      // Optional correlation must never wait for a keychain, disk or stalled writer.
      DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(30)) { reply.complete(nil) }
    }
  }

  fileprivate final class AttemptReply: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<OperationContext?, Never>?
    init(_ continuation: CheckedContinuation<OperationContext?, Never>) { self.continuation = continuation }
    func complete(_ context: OperationContext?) {
      let next = lock.withLock { () -> CheckedContinuation<OperationContext?, Never>? in
        defer { continuation = nil }
        return continuation
      }
      next?.resume(returning: context)
    }
  }
}
