#if os(watchOS)
import AVFoundation
import Observation
import WatchKit

/// One explicit tap owns the session, including the time spent choosing a route.
/// The courier excludes capture while opening playback and waits before starting input.
@MainActor @Observable
final class WristPlayback {
  private(set) var active: UUID?
  private(set) var preparing = false
  private(set) var elapsed: TimeInterval = 0
  private(set) var failed = false
  @ObservationIgnored var onEnded: () -> Void = {}

  // The same memo can be tapped again. Its UUID alone cannot identify late callbacks.
  private final class Attempt {
    let reader: WristPlaybackReader
    let output: WristPlaybackOutput
    var activated = false
    var queued = [Int]()
    var atEnd = false
    var progress = ContinuousClock.now

    init(_ id: UUID, box: WristOutbox, output: WristPlaybackOutput) {
      reader = WristPlaybackReader(id, box: box)
      self.output = output
    }
  }

  @ObservationIgnored private let makeOutput: @MainActor () -> WristPlaybackOutput
  @ObservationIgnored private let foreground: @MainActor () -> Bool
  @ObservationIgnored private var current: Attempt?
  @ObservationIgnored private var loading: Task<Void, Never>?
  @ObservationIgnored private var monitor: Task<Void, Never>?
  @ObservationIgnored private var handoffs = 0
  @ObservationIgnored private var inactive: NSObjectProtocol?

  convenience init() {
    self.init(makeOutput: { WristPlaybackAudio() }, foreground: { WKApplication.shared().applicationState == .active })
  }

  init(makeOutput: @escaping @MainActor () -> WristPlaybackOutput, foreground: @escaping @MainActor () -> Bool) {
    self.makeOutput = makeOutput
    self.foreground = foreground
    inactive = NotificationCenter.default.addObserver(forName: WKApplication.willResignActiveNotification,
                                                       object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.stop() }
    }
  }

  isolated deinit {
    if let inactive { NotificationCenter.default.removeObserver(inactive) }
    stop()
  }

  func play(_ id: UUID, box: WristOutbox) {
    guard handoffs == 0, foreground(), !Task.isCancelled, active != id else { return }
    // Snapshot the listening route at the tap, before any async read or
    // previous picker's dismissal. No session is activated until PCM verifies.
    let attempt = Attempt(id, box: box, output: makeOutput())
    stop()
    current = attempt
    active = id
    preparing = true
    fill()
  }

  func stop() {
    finish(failed: false)
    elapsed = 0
  }

  /// The route picker has no cancellation API. An accepted, withdrawn request
  /// must release the session before the microphone changes its category.
  func stopAndWait() async {
    handoffs += 1
    defer { handoffs -= 1 }
    stop()
    await loading?.value
  }

  private func finish(failed: Bool) {
    let previous = current
    current = nil
    loading?.cancel()
    monitor?.cancel()
    monitor = nil
    if let previous, previous.activated { previous.output.stop() }
    active = nil
    preparing = false
    self.failed = failed
    if previous != nil { onEnded() }
  }

  // One read or activation at a time, even when taps supersede each other.
  // Never read past three half-second buffers until the device plays one.
  private static let capacity = 3

  private func fill() {
    guard loading == nil, let attempt = current, !attempt.atEnd, attempt.queued.count < Self.capacity else { return }
    loading = Task { [weak self, attempt] in
      defer {
        self?.loading = nil
        self?.fill()
      }
      do {
        let chunk = try await attempt.reader.next()
        guard self?.current === attempt, !Task.isCancelled else { return }
        guard self?.foreground() == true else { self?.stop(); return }
        let output = attempt.output
        if !attempt.activated {
          do {
            let activated = try await output.activate { [weak self, weak attempt] in
              guard let attempt, self?.current === attempt else { return }
              self?.finish(failed: true)
            }
            guard activated, self?.current === attempt, !Task.isCancelled else { throw CancellationError() }
            attempt.activated = true
          } catch {
            output.stop()
            throw error
          }
          // Even a one-frame memo may have been removed while the system
          // displayed its route picker. Do not start from a buffered copy.
          try await attempt.reader.checkSource()
        }
        guard let self, current === attempt else { return }
        guard foreground() else { stop(); return }
        attempt.queued.append(chunk.end)
        attempt.atEnd = chunk.last
        try output.schedule(chunk.buffer) { [weak self, weak attempt, end = chunk.end] in
          guard let attempt, self?.current === attempt else { return }
          self?.played(through: end, in: attempt)
        }
        if preparing && (chunk.last || attempt.queued.count == Self.capacity) {
          try output.start { self.current === attempt && self.foreground() }
          guard current === attempt else { return }
          preparing = false
          watchProgress(in: attempt)
        }
      } catch {
        if self?.current === attempt { self?.finish(failed: true) }
      }
    }
  }

  private func played(through end: Int, in attempt: Attempt) {
    guard let index = attempt.queued.firstIndex(of: end) else { return }
    guard foreground() else { stop(); return }
    guard attempt.output.running else { finish(failed: true); return }
    // A later completion proves every preceding buffer played, even if
    // callbacks from different queues reached the main actor out of order.
    attempt.queued.removeFirst(index + 1)
    attempt.progress = .now
    elapsed = Double(end) / Double(WristTransfer.rate)
    if attempt.atEnd && attempt.queued.isEmpty { finish(failed: false) }
    else { fill() }
  }

  private func watchProgress(in attempt: Attempt) {
    attempt.progress = .now
    monitor = Task { [weak self, weak attempt] in
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
        guard let self, let attempt, current === attempt else { return }
        guard foreground() else { stop(); return }
        if !attempt.output.running || ContinuousClock.now - attempt.progress > .seconds(6) {
          finish(failed: true)
          return
        }
      }
    }
  }
}

/// File access and authentication stay off the main actor and the render thread.
/// Keep at most one decrypted packet between calls, independent of memo length.
private actor WristPlaybackReader {
  private let id: UUID
  private let box: WristOutbox
  private var source: (audio: WristManifest, handle: FileHandle)?
  private var cursor = WristManifest.Cursor()
  private var pending = Data()
  private var position = 0

  init(_ id: UUID, box: WristOutbox) {
    self.id = id
    self.box = box
  }

  func checkSource() throws {
    try Task.checkCancellation()
    guard let source else { throw WristTransfer.Failure.damaged }
    // A file handle can remain readable after the last directory entry is gone.
    try source.audio.checkFile(box.file(id))
  }

  func next() throws -> sending (buffer: AVAudioPCMBuffer, end: Int, last: Bool) {
    try Task.checkCancellation()
    if source == nil {
      let file = box.file(id)
      let entry = try box.load(id)
      guard entry.finished else { throw WristTransfer.Failure.damaged }
      try entry.audio.checkFile(file)
      source = (entry.audio, try FileHandle(forReadingFrom: file))
    } else { try checkSource() }
    guard let (audio, handle) = source, position < audio.frames else { throw WristTransfer.Failure.damaged }
    let count = min(WristTransfer.rate / 2, audio.frames - position)
    guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(WristTransfer.rate), channels: 1),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
          let output = buffer.floatChannelData?[0] else { throw WristTransfer.Failure.inaccessible }
    buffer.frameLength = AVAudioFrameCount(count)
    var written = 0
    while written < count {
      try Task.checkCancellation()
      if pending.isEmpty {
        guard let packet = try audio.readBlock(handle, cursor: &cursor) else { throw WristTransfer.Failure.damaged }
        pending = packet
      }
      let frames = min(pending.count / 2, count - written)
      pending.withUnsafeBytes { bytes in
        for index in 0..<frames {
          let value = bytes.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)
          output[written + index] = Float(Int16(littleEndian: value)) / 32_768
        }
      }
      pending.removeFirst(frames * 2)
      written += frames
    }
    position += count
    let last = position == audio.frames
    if last {
      guard pending.isEmpty, try audio.readBlock(handle, cursor: &cursor) == nil else {
        throw WristTransfer.Failure.damaged
      }
      try handle.close()
    }
    return (buffer, position, last)
  }
}
#endif
