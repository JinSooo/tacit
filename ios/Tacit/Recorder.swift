import AVFoundation
import Foundation

// An open marker is advanced in the same commit as the samples. If the process is
// killed, the next launch can account for the time since the last durable frame.
struct RecordingJournal {
  let vault: Vault
  static let marker = "capture"
  static let gaps = "gaps"

  func begin(_ time: Date) throws {
    // The previous writer may have failed to seal or close when storage ran
    // out. Recover its durable timestamp before retrying in the same process.
    try recover(at: time)
    try vault.put(time, Self.marker)
  }

  func append(_ take: Take) throws {
    try vault.transaction {
      try vault.put(take, "take/\(UUID())")
      try vault.put(take.end, Self.marker)
      try finishGap(at: take.start)
    }
  }

  func stop(_ reason: CaptureGap.Reason?, at time: Date, writer: CaptureWriter? = nil) throws {
    // The writer can see a break before its retry reaches the main actor. Drain
    // outside the transaction so its final valid samples can commit first.
    let failure = try writer?.finish()
    try vault.transaction {
      let last = try vault.load(Date.self, Self.marker)
      if let cause = failure ?? reason {
        var gaps = try vault.load([CaptureGap].self, Self.gaps) ?? []
        if gaps.isEmpty || gaps.last?.end != nil {
          gaps.append(CaptureGap(id: UUID(), start: min(last ?? time, time), reason: cause))
          try vault.put(Array(gaps.suffix(100)), Self.gaps)
        }
      }
      if reason == nil { try finishGap(at: time) }
      try vault.remove(Self.marker)
    }
  }

  func recover(at time: Date, continuing: Bool = true) throws {
    if try vault.load(Date.self, Self.marker) != nil { try stop(.lost, at: time) }
    // Stop may have persisted before the journal was closed. With the mic
    // disabled there will be no next sample to close the previous gap.
    if !continuing { try finishGap(at: time) }
  }

  private func finishGap(at time: Date) throws {
    guard var gaps = try vault.load([CaptureGap].self, Self.gaps), !gaps.isEmpty,
          gaps.last?.end == nil else { return }
    let last = gaps.count - 1
    gaps[last].end = max(gaps[last].start, time)
    try vault.put(gaps, Self.gaps)
  }
}

enum MicrophoneStatus: Equatable {
  case off, starting, recording, denied, interrupted, speaker, listening, failed, silent, storage

  fileprivate var failureReason: CaptureGap.Reason {
    self == .storage ? .storage : self == .silent ? .silent : .lost
  }
}

// Audio-engine callbacks own their buffers for this call only. Copy one channel
// and bound the handoff. Resampling and all file I/O stay off the tap thread.
final class CaptureWriter: @unchecked Sendable {
  let id = UUID()
  private let session: UUID
  private let queue = DispatchQueue(label: "top.jinso.tacit.capture", qos: .userInitiated)
  private let capacity = DispatchSemaphore(value: 48)
  private let journal: RecordingJournal
  private let resampler: PCMResampler
  private let rate: Double
  private let event: @Sendable (UUID, MicrophoneStatus, Bool) -> Void
  private var samples: [Float] = []
  private var origin: Date?
  private var saved = 0
  private var lastSample: AVAudioFramePosition?
  private var closing = false
  private var silentFrames = 0
  private var failure: MicrophoneStatus?

  init(session: UUID, rate: Double, vault: Vault,
       event: @escaping @Sendable (UUID, MicrophoneStatus, Bool) -> Void) throws {
    self.session = session
    self.rate = rate
    self.event = event
    journal = RecordingJournal(vault: vault)
    resampler = try PCMResampler(rate: rate)
  }

  func accept(_ buffer: AVAudioPCMBuffer, at time: AVAudioTime) {
    let count = Int(buffer.frameLength)
    guard count > 0, let input = buffer.floatChannelData?.pointee,
          buffer.format.sampleRate == rate, buffer.stride == 1 else {
      queue.async { self.fail(.failed) }
      return
    }
    guard capacity.wait(timeout: .now()) == .success else {
      queue.async { self.fail(.storage) }
      return
    }
    let copied = Array(UnsafeBufferPointer(start: input, count: count))
    let timestamp = Date().addingTimeInterval(-Double(count) / rate)
    let first = time.isSampleTimeValid ? time.sampleTime : nil
    queue.async {
      defer { self.capacity.signal() }
      guard !self.closing, self.failure == nil else { return }
      if let first, let last = self.lastSample, first != last {
        self.fail(.failed)
        return
      }
      self.lastSample = first.map { $0 + Int64(count) }
      do {
        if self.origin == nil { self.origin = timestamp }
        try self.ingest(copied)
      } catch { self.fail(.storage) }
    }
  }

  // Zero-valued PCM is distinct from a quiet room. No amplitude threshold.
  private func ingest(_ input: [Float]) throws {
    guard input.allSatisfy(\.isFinite) else { fail(.failed); return }
    if input.allSatisfy({ $0 == 0 }) {
      silentFrames += input.count
      if Double(silentFrames) >= rate * 5 { fail(.silent) }
      return
    }
    // A dead input must never advance the durable progress marker. Preserve
    // short spans of digital silence only if valid frames actually follow.
    if silentFrames > 0 {
      samples.append(contentsOf: try resampler.convert(Array(repeating: 0, count: silentFrames)))
      silentFrames = 0
    }
    let mono = try resampler.convert(input)
    samples.append(contentsOf: mono)
    if samples.count >= PCM.rate * 2 {
      try commit()
      event(id, .recording, true)
    }
  }

  private func fail(_ status: MicrophoneStatus) {
    guard !closing, failure == nil else { return }
    failure = status
    event(id, status, false)
  }

  private func commit() throws {
    guard let origin, !samples.isEmpty else { return }
    let at = origin.addingTimeInterval(Double(saved) / Double(PCM.rate))
    try journal.append(Take(session: session, run: id, start: at, audio: PCM(samples)))
    saved += samples.count
    samples.removeAll(keepingCapacity: true)
  }

  @discardableResult
  func finish() throws -> CaptureGap.Reason? {
    try queue.sync {
      if !closing {
        closing = true
        samples.append(contentsOf: try resampler.finish())
      }
      try commit()
      return failure?.failureReason
    }
  }
}

@MainActor
final class Microphone {
  private let vault: Vault
  private let preferences: UserDefaults
  private let requestPermission: () async -> Bool
  private let audio = AVAudioSession.sharedInstance()
  private let journal: RecordingJournal
  private var engine: AVAudioEngine?
  private var writer: CaptureWriter?
  private var session = UUID()
  private var interrupted = false
  private var removing = false
  private var commitsSinceAnalysis = 0
  // Wall time belongs in the journal. Clock corrections must not leave a
  // stalled microphone reporting "Recording" or postpone recovery.
  private var lastProgress = ContinuousClock.now
  private var nextRetry = ContinuousClock.now
  private var delay: TimeInterval = 1
  private var observers: [NSObjectProtocol] = []
  private var monitor: Timer?
  private var player: AVAudioPlayerNode?
  private var playback: AVAudioEngine?
  private var playbackID: UUID?
  private var permissionTask: Task<Void, Never>?
  private var recordingSessionActive = false
  var activeRun: UUID? { writer?.id }
  var activeSession: UUID? { wanted ? session : nil }
  private(set) var wanted: Bool
  private(set) var status: MicrophoneStatus = .off
  var changed: ((MicrophoneStatus, Bool, UUID?) -> Void)?
  var pending: (() -> Void)?
  var cancelPendingPlayback: (() -> Void)?

  init(vault: Vault, preferences: UserDefaults = .standard,
       requestPermission: @escaping () async -> Bool = { await AVAudioApplication.requestRecordPermission() }) throws {
    self.vault = vault
    self.preferences = preferences
    self.requestPermission = requestPermission
    journal = RecordingJournal(vault: vault)
    wanted = preferences.bool(forKey: "recordingEnabled")
    do { try journal.recover(at: Date(), continuing: wanted) }
    catch LocalError.storage {
      // Keep the durable marker. The library can still be read and the user
      // can free space before foreground() or begin() retries recovery.
      status = .storage
    }
    watch()
  }

  private func emit(_ value: MicrophoneStatus) {
    status = value
    changed?(status, wanted, playbackID)
  }

  func enable() {
    guard !wanted, permissionTask == nil else { return }
    // Register the request before returning to the UI. Stop wins even if it
    // arrives before this task starts or while the permission sheet is open.
    permissionTask = Task { [weak self, requestPermission] in
      guard !Task.isCancelled else { return }
      let granted = await requestPermission()
      guard let self, !Task.isCancelled else { return }
      self.permissionTask = nil
      guard granted else { self.emit(.denied); return }
      self.wanted = true
      self.preferences.set(true, forKey: "recordingEnabled")
      self.foreground()
    }
    emit(.starting)
  }

  func disable() {
    permissionTask?.cancel()
    permissionTask = nil
    wanted = false
    preferences.set(false, forKey: "recordingEnabled")
    endPlayback(resume: false)
    session = UUID()
    stop(reason: nil, status: idleStatus)
  }

  private var idleStatus: MicrophoneStatus {
    AVAudioApplication.shared.recordPermission == .denied ? .denied : .off
  }

  func foreground() {
    guard permissionTask == nil else { return }
    guard wanted else {
      guard playback == nil else { return }
      if status == .storage {
        do { try journal.recover(at: Date(), continuing: false) }
        catch { return }
      }
      if status != idleStatus { emit(idleStatus) }
      return
    }
    interrupted = false
    nextRetry = .now
    tick()
  }

  private var loudspeaker: Bool {
    audio.isOtherAudioPlaying && audio.currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
  }

  private func tick() {
    guard wanted, !interrupted, !removing, playback == nil else { return }
    if AVAudioApplication.shared.recordPermission != .granted {
      if status != .denied { stop(reason: .interrupted, status: .denied) }
      return
    }
    if loudspeaker {
      if status != .speaker { stop(reason: .interrupted, status: .speaker) }
      return
    }
    if let engine {
      if !engine.isRunning || ContinuousClock.now - lastProgress > .seconds(8) {
        retry(.failed)
      }
    } else if ContinuousClock.now >= nextRetry { start() }
  }

  private func start() {
    emit(.starting)
    do {
      try audio.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .allowBluetoothA2DP, .defaultToSpeaker])
      try audio.setActive(true)
      recordingSessionActive = true
      let engine = AVAudioEngine()
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.sampleRate > 0, format.channelCount > 0, format.commonFormat == .pcmFormatFloat32,
            !format.isInterleaved else { throw LocalError.unavailable }
      let writer = try CaptureWriter(session: session, rate: format.sampleRate, vault: vault) { [weak self] id, status, committed in
        Task { @MainActor [weak self] in
          guard let self, self.activeRun == id else { return }
          if committed {
            self.lastProgress = .now
            self.delay = 1
            self.commitsSinceAnalysis += 1
            let first = self.status != .recording
            if first { self.emit(.recording) }
            if first || self.commitsSinceAnalysis >= 15 {
              if !first { self.commitsSinceAnalysis = 0 }
              self.pending?()
            }
          } else { self.retry(status) }
        }
      }
      try journal.begin(Date())
      self.writer = writer
      commitsSinceAnalysis = 0
      self.engine = engine
      lastProgress = .now
      input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak writer] buffer, time in
        writer?.accept(buffer, at: time)
      }
      engine.prepare()
      try engine.start()
    } catch { retry(.failed) }
  }

  private func retry(_ issue: MicrophoneStatus) {
    nextRetry = .now + .seconds(delay)
    delay = min(30, delay * 2)
    stop(reason: issue.failureReason, status: issue)
  }

  private func stop(reason: CaptureGap.Reason?, status: MicrophoneStatus) {
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
    let last = writer
    writer = nil
    if recordingSessionActive {
      try? audio.setActive(false, options: .notifyOthersOnDeactivation)
      recordingSessionActive = false
    }
    do {
      if last == nil, reason == nil {
        // A previous flush may have failed and left its durable marker behind.
        try journal.recover(at: Date(), continuing: false)
      } else {
        try journal.stop(reason, at: Date(), writer: last)
      }
      emit(status)
    } catch { emit(.storage) }
    pending?()
  }

  // Flush even the partial block before a time-range erase. No audio from a
  // previous input callback may re-enter the queue after the erase commits.
  func pauseForRemoval() throws {
    removing = true
    endPlayback(resume: false)
    if wanted && !interrupted {
      stop(reason: nil, status: .starting)
      guard status != .storage else { throw LocalError.storage }
    }
    session = UUID()
  }

  func resumeAfterRemoval() {
    removing = false
    tick()
  }

  func play(_ pcm: PCM, id: UUID) throws {
    endPlayback(resume: false)
    if wanted { stop(reason: .interrupted, status: .listening) }
    do {
      let samples = pcm.samples
      guard !samples.isEmpty,
            let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
            let data = buffer.floatChannelData?[0] else { throw LocalError.missing }
      buffer.frameLength = buffer.frameCapacity
      samples.withUnsafeBufferPointer { data.update(from: $0.baseAddress!, count: $0.count) }
      try audio.setCategory(.playback, options: .mixWithOthers)
      try audio.setActive(true)
      let engine = AVAudioEngine()
      let player = AVAudioPlayerNode()
      engine.attach(player)
      engine.connect(player, to: engine.mainMixerNode, format: format)
      self.playback = engine
      self.player = player
      playbackID = id
      try engine.start()
      player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self, weak player] _ in
        Task { @MainActor [weak self, weak player] in
          if let player, self?.player === player { self?.endPlayback() }
        }
      }
      player.play()
      emit(.listening)
    } catch {
      endPlayback()
      tick()
      throw error
    }
  }

  func endPlayback(resume: Bool = true) {
    // A route change can arrive while the library is still fetching the clip.
    cancelPendingPlayback?()
    guard playback != nil else { return }
    playbackID = nil
    player?.stop()
    player = nil
    playback?.stop()
    playback = nil
    try? audio.setActive(false, options: .notifyOthersOnDeactivation)
    emit(wanted ? .starting : idleStatus)
    if resume { tick() }
  }

  private func watch() {
    let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.tick() }
    }
    RunLoop.main.add(timer, forMode: .common)
    monitor = timer
    for name in [AVAudioSession.interruptionNotification, AVAudioSession.routeChangeNotification,
                 AVAudioSession.mediaServicesWereResetNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
        let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        MainActor.assumeIsolated { self?.receive(name, type: type, reason: reason) }
      })
    }
  }

  private func receive(_ name: Notification.Name, type: UInt?, reason: UInt?) {
    if name == AVAudioSession.interruptionNotification {
      if type == AVAudioSession.InterruptionType.began.rawValue {
        interrupted = true
        endPlayback(resume: false)
        if wanted { stop(reason: .interrupted, status: .interrupted) }
      } else if type == AVAudioSession.InterruptionType.ended.rawValue {
        interrupted = false
        tick()
      }
      return
    }
    if name == AVAudioSession.routeChangeNotification {
      guard let reason, let change = AVAudioSession.RouteChangeReason(rawValue: reason),
            [.oldDeviceUnavailable, .newDeviceAvailable, .noSuitableRouteForCategory].contains(change) else { return }
    } else { interrupted = false }
    endPlayback(resume: false)
    guard wanted, !interrupted else { return }
    stop(reason: .route, status: .starting)
    tick()
  }

  deinit {
    monitor?.invalidate()
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
  }
}
