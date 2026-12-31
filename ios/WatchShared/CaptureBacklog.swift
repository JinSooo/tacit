import Synchronization

/// The audio tap can deliver much shorter buffers than requested. Reserve
/// space for copied mono samples, not a fixed number of callbacks. The
/// serial writer releases the space after conversion and durable writes.
final class CaptureBacklog: Sendable {
  // At most 2 MiB of Float payload and 512 queued jobs per input, even if
  // buffers alternate between single frames and large callbacks.
  private static let limit = 512 * 1024
  private let used = Atomic(0)

  func reserve(_ frames: Int) -> Bool {
    guard frames > 0, frames <= Self.limit else { return false }
    // Only account for space here. The serial queue publishes the samples.
    let charge = max(1024, frames)
    if used.wrappingAdd(charge, ordering: .relaxed).newValue <= Self.limit { return true }
    used.wrappingSubtract(charge, ordering: .relaxed)
    return false
  }

  func release(_ frames: Int) {
    used.wrappingSubtract(max(1024, frames), ordering: .relaxed)
  }
}
