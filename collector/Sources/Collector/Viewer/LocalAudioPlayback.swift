import AVFoundation
import AudioStore
import Observation

/// Plays a local selection in order and invalidates pending reads when the selection changes.
@MainActor @Observable final class LocalAudioPlayback<Selection: Equatable, Clip: Identifiable>: NSObject, AVAudioPlayerDelegate {
  private(set) var selection: Selection?
  private(set) var clip: Clip.ID?
  @ObservationIgnored private var player: AVAudioPlayer?
  @ObservationIgnored private var queue: [Clip] = []
  @ObservationIgnored private var fetch: ((Clip) async throws -> Data)?
  @ObservationIgnored private var generation = UUID()
  @ObservationIgnored private var loading: Task<Void, Never>?

  var isPlaying: Bool { player?.isPlaying == true }
  var elapsed: TimeInterval { player?.currentTime ?? 0 }
  var duration: TimeInterval { player?.duration ?? 0 }
  @ObservationIgnored private var paused = false

  func pause() { paused = true; player?.pause() }
  func resume() {
    guard paused else { return }
    paused = false
    if let player, !player.play() { stop() }
  }
  @ObservationIgnored private var total = 0
  @ObservationIgnored private var skipped = 0
  @ObservationIgnored private var lastError: Error?
  @ObservationIgnored private var report: ((_ skipped: Int, _ total: Int, _ error: Error?) -> Void)?

  /// 放不了的片段跳过、接着放下一段；放完后有跳过的才回报。
  func play(_ clips: [Clip], selection: Selection,
            fetch: @escaping (Clip) async throws -> Data,
            skipped report: @escaping (_ skipped: Int, _ total: Int, _ error: Error?) -> Void) {
    stop()
    self.selection = selection
    self.fetch = fetch
    self.report = report
    total = clips.count
    queue = clips
    next()
  }

  func stop() {
    generation = UUID()
    paused = false
    loading?.cancel()
    loading = nil
    player?.stop()
    player = nil
    queue = []
    selection = nil
    clip = nil
    fetch = nil
    report = nil
    skipped = 0
    lastError = nil
  }

  private func finish() {
    let (skipped, total, error, report) = (skipped, total, lastError, report)
    stop()
    if skipped > 0 { report?(skipped, total, error) }
  }

  private func next() {
    guard !queue.isEmpty, let fetch else { finish(); return }
    let current = queue.removeFirst()
    clip = current.id
    let attempt = generation
    loading = Task {
      do {
        let bytes = try await fetch(current)
        guard attempt == generation else { return }
        let next = try AVAudioPlayer(data: bytes)
        next.delegate = self
        guard paused || next.play() else { throw RecordingRecoveryError.unavailable }
        player = next
      } catch {
        // 放不了的片段（已过期、正在处理）跳过，接着放下一段。
        guard attempt == generation else { return }
        skipped += 1
        lastError = error
        self.next()
      }
    }
  }

  nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    Task { @MainActor in
      guard self.player === player else { return }
      self.next()
    }
  }
}
