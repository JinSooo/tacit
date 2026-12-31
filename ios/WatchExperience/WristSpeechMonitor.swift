import Foundation
import Synchronization
#if os(iOS)
@testable import Tacit
#endif

/// Hypothetical retention only. All counts are in 16 kHz frames, never
/// microphone time, elapsed wall time, or a decision to edit the recording.
struct WristSpeechEstimate: Equatable, Sendable {
  private(set) var totalFrames: Int64 = 0
  private(set) var speechFrames: Int64 = 0
  private(set) var uncertainFrames: Int64 = 0
  private(set) var unexaminedFrames: Int64 = 0
  private(set) var estimatedKeptFrames: Int64 = 0
  var estimatedKeptDuration: TimeInterval { Double(estimatedKeptFrames) / Double(WristTransfer.rate) }

  private var quietRun: Int64 = 0
  private static let padding = Int64(3 * WristTransfer.rate)

  // Leave three seconds at each edge of every uninterrupted quiet run.
  // This also covers start/stop and joins pauses of at most six seconds
  // without storing ranges or counting overlapping context twice.
  fileprivate mutating func add(_ activity: WristSpeechDetector.Activity, frames: Int64) {
    totalFrames += frames
    switch activity {
    case .background:
      estimatedKeptFrames += min(frames, max(0, 2 * Self.padding - quietRun))
      quietRun += frames
      return
    case .speech: speechFrames += frames
    case .uncertain: uncertainFrames += frames
    case .unexamined: unexaminedFrames += frames
    }
    estimatedKeptFrames += frames
    quietRun = 0
  }
}

/// Retain only the unfinished analysis window between encrypted packets.
final class WristSpeechStream {
  private let detector = WristSpeechDetector()
  private var frame = [Int16](repeating: 0, count: WristSpeechDetector.frameSize)
  private var used = 0
  private var estimate = WristSpeechEstimate()

  func accept(_ pcm: Data, at first: Int64) {
    if first != estimate.totalFrames + Int64(used / 2) {
      finishPrefix(at: first)
      detector.reset()
    }
    var offset = pcm.startIndex
    while offset < pcm.endIndex {
      let count = min(frame.count * 2 - used, pcm.endIndex - offset)
      _ = frame.withUnsafeMutableBytes { bytes in
        pcm.copyBytes(to: UnsafeMutableRawBufferPointer(rebasing: bytes[used..<(used + count)]),
                      from: offset..<(offset + count))
      }
      used += count
      offset += count
      if used == frame.count * 2 {
        estimate.add(detector.classify(frame), frames: Int64(frame.count))
        used = 0
      }
    }
  }

  func finish(at frames: Int64) -> WristSpeechEstimate {
    finishPrefix(at: frames)
    return estimate
  }

  private func finishPrefix(at frames: Int64) {
    if used > 0 {
      estimate.add(.uncertain, frames: Int64(used / 2))
      used = 0
    }
    // Recovery can authenticate a packet even if write() threw. Include it
    // as unknown, just like a packet missed while the analyzer was busy.
    if frames < estimate.totalFrames { estimate = WristSpeechEstimate() }
    if frames > estimate.totalFrames { estimate.add(.unexamined, frames: frames - estimate.totalFrames) }
  }
}

/// Only the serial utility queue touches the stream. Never wait for room on
/// the writer, and never let evaluation delay delivery indefinitely on stop.
final class WristSpeechMonitor: @unchecked Sendable {
  static var localEvaluation: WristSpeechMonitor? {
    // No production consumer or physical-watch energy budget yet.
    #if DEBUG
    return WristSpeechMonitor()
    #else
    return nil
    #endif
  }

  private let queue: DispatchQueue
  private let inFlight = Atomic(0)
  private lazy var stream = WristSpeechStream()

  init(target: DispatchQueue? = nil) {
    queue = DispatchQueue(label: "top.jinso.tacit.watch.speech", qos: .utility, target: target)
  }

  func observe(_ pcm: Data, endingAt end: Int64) {
    // Only the writer produces packets. The utility queue can only lower
    // this count. Avoid even a timed semaphore wait across QoS classes.
    guard inFlight.load(ordering: .relaxed) < 4 else { return }
    inFlight.wrappingAdd(1, ordering: .relaxed)
    queue.async(qos: .utility, flags: .enforceQoS) { [self] in
      defer { inFlight.wrappingSubtract(1, ordering: .relaxed) }
      stream.accept(pcm, at: end - Int64(pcm.count / 2))
    }
  }

  func finish(at frames: Int64) async -> WristSpeechEstimate? {
    guard frames > 0 else { return nil }
    return await withCheckedContinuation { continuation in
      let sent = Atomic(false)
      let reply: @Sendable (WristSpeechEstimate) -> Void = { value in
        if !sent.exchange(true, ordering: .relaxed) { continuation.resume(returning: value) }
      }
      queue.async { reply(self.stream.finish(at: frames)) }
      DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(50)) {
        var fallback = WristSpeechEstimate()
        fallback.add(.unexamined, frames: frames)
        reply(fallback)
      }
    }
  }
}
