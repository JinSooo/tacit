import Darwin
import Foundation

/// Thread CPU time per collector subsystem, written to collector-status.json as `cpuMs`.
/// The idle-time CPU target is missed without a known cause (2026-12-14); these totals show where it goes.
/// Measures only work wrapped by the caller. Never call it on a real-time audio thread: it takes a lock.
enum CPUMeter {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var totals: [String: UInt64] = [:]

  static func now() -> UInt64 { clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) }

  static func add(_ key: String, since start: UInt64) {
    let spent = now() &- start
    lock.lock(); totals[key, default: 0] &+= spent; lock.unlock()
  }

  /// Milliseconds since launch, per subsystem.
  static func snapshot() -> [String: Int] {
    lock.lock(); defer { lock.unlock() }
    return totals.mapValues { Int($0 / 1_000_000) }
  }
}
