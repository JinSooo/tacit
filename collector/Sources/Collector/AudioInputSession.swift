import CollectorCore
import Foundation

protocol AudioInput: AnyObject {
  func start() throws
  /// Returns only after all callbacks and the final partial batch have been delivered.
  func stop()
}

protocol AudioFrameSink: AnyObject {
  var activeSpeechStart: Date? { get }
  func accept(_ samples: [Float], rate: Double, host: UInt64) throws
  func flush() throws
}

extension AudioPipeline: AudioFrameSink {}
extension Microphone: AudioInput {}
@available(macOS 14.2, *)
extension SystemTap: AudioInput {}

struct AudioInputReport: Equatable, Sendable {
  enum Phase: String, Sendable {
    case off, starting, idle, receiving, preparing, denied, unsupported, blocked, unavailable, stalled, overloaded, processing, silent
    var interrupted: Bool {
      switch self {
      case .off, .starting, .idle, .receiving, .preparing: false
      default: true
      }
    }
  }
  var phase: Phase = .off
  var interruptedAt: Date?
  var recoveredAt: Date?
  var json: [String: Any] {
    var object: [String: Any] = ["state": phase.rawValue]
    if let interruptedAt { object["interrupted_at"] = LocalTime.iso(interruptedAt) }
    if let recoveredAt { object["recovered_at"] = LocalTime.iso(recoveredAt) }
    return object
  }
}

struct AudioCaptureReport: Equatable, Sendable {
  var mic = AudioInputReport()
  var sys = AudioInputReport()
  var interrupted: Bool { mic.phase.interrupted || sys.phase.interrupted }
  var json: [String: Any] { ["mic": mic.json, "sys": sys.json] }
}

/// The I/O queue never waits for the coordinator. Only one delivery is scheduled
/// per batch of pending packets. stop() can drain the very same packets inline.
final class CaptureBuffer: @unchecked Sendable {
  struct Packet {
    let data: [Float]
    let rate: Double
    let host: UInt64
  }
  static let capacity = 20
  private let lock = NSLock()
  private let notify: (CaptureBuffer) -> Void
  private var packets = [Packet]()
  private var failure: AudioInputReport.Phase?
  private var finished = false
  private var heartbeat = false
  init(notify: @escaping (CaptureBuffer) -> Void) { self.notify = notify }

  // Empty system playback is suppressed before batching. Its valid Core Audio
  // callbacks still distinguish silence from a broken tap.
  func heardCallback() { lock.withLock { heartbeat = true } }
  func takeHeartbeat() -> Bool {
    lock.withLock { defer { heartbeat = false }; return heartbeat }
  }
  func append(_ data: [Float], rate: Double, host: UInt64) {
    guard !data.isEmpty else { return }
    let signal = lock.withLock {
      guard !finished, failure == nil else { return false }
      guard packets.count < Self.capacity else { failure = .overloaded; return false }
      packets.append(Packet(data: data, rate: rate, host: host))
      return packets.count == 1
    }
    if signal { notify(self) }
  }
  func fail() {
    let signal = lock.withLock {
      guard !finished, failure == nil else { return false }
      failure = .unavailable
      return packets.isEmpty
    }
    if signal { notify(self) }
  }
  func take(finishing: Bool) -> ([Packet], AudioInputReport.Phase?) {
    lock.withLock {
      if finishing { finished = true }
      defer { packets = [] }
      return (packets, failure)
    }
  }
}

/// All methods run on the audio coordinator's serial queue. Each input has
/// its own crash marker, retry clock, backlog and identity.
final class AudioInputSession: @unchecked Sendable {
  typealias Phase = AudioInputReport.Phase
  let track: AudioTrack
  private let queue: DispatchQueue
  private let protection: RecordingStartGuard
  private let clock: () -> Date
  private var input: (any AudioInput)?
  private var buffer: CaptureBuffer?
  private(set) var sink: (any AudioFrameSink)?
  private(set) var report = AudioInputReport()
  private var retryAt = Date.distantPast
  private var failures = 0
  private var started = Date.distantPast
  private var received: Date?
  private var expectingSince: Date?
  private var zerosSince: Date?
  private var triedSilenceRecovery = false
  var changed: (() -> Void)?
  var running: Bool { input != nil }
  var blocked: Bool { protection.blocked }
  var speechActive: Bool { sink?.activeSpeechStart != nil }

  init(track: AudioTrack, queue: DispatchQueue, directory: URL, clock: @escaping () -> Date = Date.init) {
    self.track = track
    self.queue = queue
    self.clock = clock
    protection = RecordingStartGuard(dataDirectory: directory, track: track)
    protection.prepareAutomaticRetry()
  }

  func allowManualStart() throws {
    guard !running else { return }
    try protection.allowManualRetry()
    failures = 0
    retryAt = .distantPast
  }

  func canStart(at now: Date) -> Bool {
    !running && !blocked && (now >= retryAt || retryAt.timeIntervalSince(now) > 60)
  }

  func start(at now: Date, prepare: (CaptureBuffer) throws -> (any AudioInput, any AudioFrameSink)) {
    guard canStart(at: now) else {
      if blocked { suspend(.blocked, at: now) }
      return
    }
    let incoming = CaptureBuffer { [weak self] box in
      guard let self else { return }
      self.queue.async { [weak self] in
        guard let self, self.buffer === box else { return }
        if let error = self.drain(finishing: false) { self.fail(error, at: self.clock()) }
      }
    }
    do {
      try protection.attempt {
        let (source, pipeline) = try prepare(incoming)
        buffer = incoming
        sink = pipeline
        input = source
        started = now
        try source.start()
      }
      // Keep the interruption visible until the first actual callback.
      if report.interruptedAt == nil || report.recoveredAt != nil { setPhase(.starting, at: now) }
    } catch {
      fail(.unavailable, at: now)
    }
  }

  func tick(at now: Date, expectingFrames: Bool) {
    guard let buffer else { return }
    if buffer.takeHeartbeat() { didReceive(at: now) }
    if expectingFrames {
      if expectingSince == nil { expectingSince = track == .mic ? started : now }
      let last = max(received ?? started, expectingSince ?? started)
      if now.timeIntervalSince(last) >= 5 {
        fail(.stalled, at: now, since: last)
        return
      }
    } else {
      expectingSince = nil
      if track == .sys, now.timeIntervalSince(received ?? started) >= 5, !report.phase.interrupted {
        setPhase(.idle, at: now)
      }
    }
    // A silent room is valid. Only exact digital zeros get one reopen, never
    // a retry loop while a user has muted their microphone.
    if track == .mic, let zerosSince, now.timeIntervalSince(zerosSince) >= 15 {
      if !triedSilenceRecovery {
        triedSilenceRecovery = true
        fail(.silent, at: now, since: zerosSince)
      } else { setPhase(.silent, at: now, since: zerosSince) }
    }
  }

  private func didReceive(at now: Date) {
    received = now
    if now.timeIntervalSince(started) >= 5 { failures = 0 }
    if track == .mic, triedSilenceRecovery, zerosSince != nil { return }
    setPhase(.receiving, at: now)
  }

  private func setPhase(_ phase: Phase, at now: Date, since: Date? = nil) {
    var next = report
    next.phase = phase
    if phase.interrupted, next.interruptedAt == nil || next.recoveredAt != nil {
      next.interruptedAt = since ?? now
      next.recoveredAt = nil
    } else if phase == .receiving, let from = next.interruptedAt, next.recoveredAt == nil {
      next.recoveredAt = max(from, now)
    }
    guard next != report else { return }
    report = next
    changed?()
  }

  private func drain(finishing: Bool) -> Phase? {
    guard let buffer, let sink else { return nil }
    let (packets, error) = buffer.take(finishing: finishing)
    guard !packets.isEmpty else { return error }
    let cpu = CPUMeter.now()
    defer { CPUMeter.add("audio.pipeline", since: cpu) }
    do {
      for packet in packets {
        try sink.accept(packet.data, rate: packet.rate, host: packet.host)
        if finishing { continue }
        let now = clock()
        if track == .mic {
          if packet.data.allSatisfy({ $0 == 0 }) {
            if zerosSince == nil { zerosSince = now }
          } else {
            zerosSince = nil
            triedSilenceRecovery = false
          }
        }
        didReceive(at: now)
      }
      return error
    } catch { return .processing }
  }

  private func fail(_ phase: Phase, at now: Date, since: Date? = nil) {
    let stopped = finish()
    retryAt = now.addingTimeInterval(Double(min(60, 1 << min(failures, 6))))
    failures = min(6, failures + 1)
    setPhase(stopped ?? phase, at: now, since: since)
  }

  private func finish() -> Phase? {
    input?.stop()
    let problem = drain(finishing: true)
    defer {
      input = nil
      sink = nil
      buffer = nil
      received = nil
      expectingSince = nil
      if !triedSilenceRecovery { zerosSince = nil }
    }
    do { try sink?.flush() } catch { return .processing }
    return problem
  }

  func enforceMicrophoneAccess(_ access: CaptureStateObservation.Permission, at now: Date) -> Bool {
    if access == .granted { return true }
    let phase: Phase = access == .undetermined ? .preparing : .denied
    // A reopened input still reports its previous interruption until audio
    // arrives. Another denial in that interval must stop the actual device.
    if running || report.phase != phase { suspend(phase, at: now) }
    return false
  }

  func suspend(_ phase: Phase, at now: Date) {
    let error = finish()
    failures = 0
    retryAt = .distantPast
    zerosSince = nil
    triedSilenceRecovery = false
    if phase == .off { report = AudioInputReport() }
    setPhase(error ?? phase, at: now)
  }

  @discardableResult
  func reconfigure(at now: Date) -> Bool {
    let problem = finish()
    if let problem { setPhase(problem, at: now) }
    failures = 0
    retryAt = .distantPast
    triedSilenceRecovery = false
    zerosSince = nil
    return problem == nil
  }
}
