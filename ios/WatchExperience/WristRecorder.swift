import AVFoundation
import Observation
#if os(iOS)
@testable import Tacit
#elseif os(watchOS)
import WatchKit
#endif

@MainActor
protocol WristInput: AnyObject {
  var running: Bool { get }
  var routeChanged: Bool { get }
  var permissionDenied: Bool { get }
  var permissionGranted: Bool { get }
  var audioSession: AVAudioSession? { get }
  func requestPermission() async -> Bool
  func start(box: WristOutbox, recipient: Data?, resumedFrom: UUID?,
             event: @escaping @Sendable (UUID, WristWriter.Event) -> Void) throws -> WristWriter
  func stop()
  func stopForInterruption(canResume: @escaping () -> Bool)
}

extension WristInput {
  // A negative denied check can't distinguish an undetermined permission.
  var permissionGranted: Bool { false }
  var audioSession: AVAudioSession? { nil }
  func stopForInterruption(canResume: @escaping () -> Bool) { stop() }
}

@MainActor
final class WristMicrophone: WristInput {
  private let session = AVAudioSession.sharedInstance()
  private var engine: AVAudioEngine?
  private var ports = [String]()
  private var format: AVAudioFormat?
  private var canResume: (() -> Bool)?
  var audioSession: AVAudioSession? { session }
  var permissionDenied: Bool { AVAudioApplication.shared.recordPermission == .denied }
  var permissionGranted: Bool { AVAudioApplication.shared.recordPermission == .granted }
  var running: Bool { engine?.isRunning == true && permissionGranted }
  private var canOpen: Bool {
    #if os(watchOS)
    guard WKApplication.shared().applicationState == .active else { return false }
    #endif
    return permissionGranted && !Task.isCancelled && (canResume?() ?? true)
  }
  // Keep only the active input identity in memory. Connecting an accessory
  // that changes just the output must not end an otherwise healthy capture.
  var routeChanged: Bool {
    guard let engine, let format else { return false }
    return !session.isInputAvailable || session.currentRoute.inputs.map(\.uid) != ports ||
      engine.inputNode.outputFormat(forBus: 0) != format
  }

  func requestPermission() async -> Bool {
    // Only an explicit tap may select a new microphone after an interruption.
    canResume = nil
    ports = []
    if permissionGranted { return true }
    return await AVAudioApplication.requestRecordPermission()
  }

  func start(box: WristOutbox, recipient: Data?, resumedFrom: UUID?,
             event: @escaping @Sendable (UUID, WristWriter.Event) -> Void) throws -> WristWriter {
    do {
      guard canOpen else { throw WristWriter.Issue.interrupted }
      try session.setCategory(.playAndRecord, mode: .default, policy: .default, options: [])
      try session.setActive(true)
      let engine = AVAudioEngine()
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      let previous = ports
      ports = session.currentRoute.inputs.map(\.uid)
      guard canResume == nil || previous == ports else { throw WristWriter.Issue.interrupted }
      guard session.isInputAvailable, !ports.isEmpty, format.channelCount > 0,
            format.commonFormat == .pcmFormatFloat32, !format.isInterleaved
      else { throw WristWriter.Issue.input }
      self.format = format
      let channels = format.channelCount
      let writer = try WristWriter(box: box, start: Date(), recipient: recipient, rate: format.sampleRate,
                                  resumedFrom: resumedFrom, event: event)
      if #available(watchOS 27, iOS 27, *) {
        try input.installAudioTap(onBus: 0, bufferSize: 2048, format: nil) { [weak writer] buffer, time in
          buffer.withUnsafeAudioBufferList { list in
            let channel = list.pointee.mBuffers.mData?.assumingMemoryBound(to: Float.self)
            let valid = buffer.stride == 1 && buffer.format.commonFormat == .pcmFormatFloat32 &&
              !buffer.format.isInterleaved && buffer.format.channelCount == channels
            writer?.accept(valid ? channel : nil, count: buffer.frameLength, rate: buffer.format.sampleRate,
                           at: time.isSampleTimeValid ? time.sampleTime : nil)
          }
        }
      } else {
        input.installTap(onBus: 0, bufferSize: 2048, format: nil) { [weak writer] buffer, time in
          let valid = buffer.stride == 1 && !buffer.format.isInterleaved && buffer.format.channelCount == channels
          writer?.accept(valid ? buffer.floatChannelData?.pointee : nil,
                         count: Int(buffer.frameLength), rate: buffer.format.sampleRate,
                         at: time.isSampleTimeValid ? time.sampleTime : nil)
        }
      }
      self.engine = engine
      engine.prepare()
      // setActive and prepare are synchronous and may outlast the deadline.
      guard canOpen, !routeChanged else { throw WristWriter.Issue.interrupted }
      try engine.start()
      canResume = nil
      return writer
    } catch {
      stop()
      if error is CocoaError || error as? WristWriter.Issue == .storage || error is WristTransfer.Failure {
        throw WristWriter.Issue.storage
      }
      throw error as? WristWriter.Issue ?? .input
    }
  }

  private func detach() {
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
    format = nil
  }

  // The system already deactivated this session. Keep the input identity
  // for comparison after reactivation, when a route is available again.
  func stopForInterruption(canResume: @escaping () -> Bool) {
    detach()
    self.canResume = canResume
  }

  func stop() {
    detach()
    canResume = nil
    ports = []
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }
}

@MainActor @Observable
final class WristRecorder {
  enum Phase: Equatable { case idle, requesting, starting, recording, saving }
  enum Problem: Equatable {
    case denied, input, interrupted, storage, locked, thermal

    init(_ issue: WristWriter.Issue) {
      switch issue {
      case .input: self = .input
      case .storage: self = .storage
      case .interrupted: self = .interrupted
      }
    }
  }

  private(set) var phase = Phase.idle {
    didSet { if phase == .recording, oldValue != .recording { onFirstSave?() } }
  }
  @ObservationIgnored var onFirstSave: (() -> Void)?
  @ObservationIgnored var onCheckpoint: (() -> Void)?
  private(set) var problem: Problem?
  private(set) var frames: Int64 = 0
  private(set) var lastSaved: UUID?
  private(set) var interruption: UUID?
  // A local continuation can outlive the phone's handoff window. A normal
  // cut is still a delivery target, but never a predecessor for a new writer.
  var interruptedRecording: UUID? {
    guard problem != nil, problem != .denied, interruption != nil else { return nil }
    return lastSaved
  }
  private(set) var active: UUID?
  private struct Resume {
    enum Stage { case waiting, permitted, requested }
    let token = UUID()
    let deadline: ContinuousClock.Instant
    var stage = Stage.waiting
  }
  private var resume: Resume?
  var resumeToken: UUID? { resume?.token }
  // A manual tap and an approved automatic resume both have to wait for
  // draft recovery and audio output. Only the still-current request may
  // proceed, even if the user cancels and taps again during the same wait.
  @ObservationIgnored private var pendingTap: UUID?
  var pendingInput: UUID? { pendingTap ?? (resume?.stage == .requested ? resume?.token : nil) }
  var onResumeRequested: ((UUID) -> Void)?
  var deferTransfers: Bool { thermalState().rawValue >= ProcessInfo.ThermalState.serious.rawValue }
  var foreground = false {
    didSet {
      if !foreground {
        // A dispatched request may already be waiting for the Courier's
        // draft scanner. Don't replay it if the user leaves and returns.
        if resume?.stage == .requested || (phase == .starting && writer == nil) { stop(reason: .interrupted) }
        return
      }
      requestResumeIfReady()
      guard phase == .idle else { return }
      if input.permissionDenied { problem = .denied }
      else if problem == .denied { problem = nil }
    }
  }
  var onDeliveryChange: (() -> Void)?
  @ObservationIgnored private let input: WristInput
  @ObservationIgnored private let thermalState: () -> ProcessInfo.ThermalState
  @ObservationIgnored private let now: @Sendable () -> ContinuousClock.Instant
  @ObservationIgnored private var expiry: Task<Void, Never>?
  @ObservationIgnored private var resumedAt: ContinuousClock.Instant?
  @ObservationIgnored private var recipient: Data?
  @ObservationIgnored private var directory: URL?
  @ObservationIgnored private var precedingFrames: Int64 = 0
  @ObservationIgnored private var opening: UUID?
  @ObservationIgnored private var writer: WristWriter?
  @ObservationIgnored private var monitor: Task<Void, Never>?
  @ObservationIgnored private var progress = ContinuousClock.now
  @ObservationIgnored private var observers = [NSObjectProtocol]()

  init(input: WristInput, thermalState: @escaping () -> ProcessInfo.ThermalState = { ProcessInfo.processInfo.thermalState },
       now: @escaping @Sendable () -> ContinuousClock.Instant = { .now }) {
    self.input = input
    self.thermalState = thermalState
    self.now = now
    let center = NotificationCenter.default
    // Foundation requires reading the initial state before subscribing.
    _ = thermalState()
    observers.append(center.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification,
                                        object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self else { return }
        if self.thermalState() == .critical || (self.resume != nil && self.deferTransfers) {
          let wasWaiting = self.phase == .idle && self.resume != nil
          self.stop(reason: .thermal)
          if wasWaiting { return } // stop already published the interrupted state
        }
        self.onDeliveryChange?()
      }
    })
    for name in WristInterruption.notifications(for: input.audioSession) {
      observers.append(center.addObserver(forName: name, object: input.audioSession, queue: .main) { [weak self] note in
        guard let event = WristInterruption(note) else { return }
        MainActor.assumeIsolated { self?.interrupted(event) }
      })
    }
    for name in [AVAudioSession.routeChangeNotification, AVAudioSession.mediaServicesWereLostNotification,
                 AVAudioSession.mediaServicesWereResetNotification] {
      observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
        MainActor.assumeIsolated {
          guard let self else { return }
          if name == AVAudioSession.routeChangeNotification {
            if self.resume != nil {
              // A category update can be part of our own reactivation.
              if note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
                   == AVAudioSession.RouteChangeReason.categoryChange.rawValue, !self.input.routeChanged { return }
            } else {
              guard self.writer != nil, !self.input.running || self.input.routeChanged else { return }
            }
          }
          self.stop(reason: .interrupted)
        }
      })
    }
  }

  deinit {
    monitor?.cancel()
    expiry?.cancel()
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
  }

  // User intent stays in memory and is valid for one attempt only. The
  // deadline includes suspension, writer finalization and the Courier's scan.
  private static let resumeLimit: Duration = .seconds(15)
  private static let progressLimit: Duration = .seconds(6)

  func interrupted(_ event: WristInterruption) {
    switch event {
    case .unavailable:
      stop(reason: .interrupted)
    case .began:
      if let resume {
        // Never extend a deadline on duplicate begins. A new interruption
        // after permission invalidates even a request already sent to Courier.
        if resume.stage != .waiting { stop(reason: .interrupted) }
        return
      }
      let time = now()
      // AVAudioSession supplies no interruption ID. Bound a burst of repeated
      // begin/end pairs even if a new writer managed to save a first packet.
      let settled = resumedAt.map { time - $0 >= Self.resumeLimit } ?? true
      guard phase == .recording, frames > precedingFrames, time - progress <= Self.progressLimit,
            settled, onResumeRequested != nil
      else { stop(reason: .interrupted); return }
      let pending = Resume(deadline: time + Self.resumeLimit)
      // An already inactive audio session may temporarily have no route.
      // Hard disconnects are reported separately, and the microphone checks
      // that the same input returned before it opens.
      if let reason = resumeBlocker(pending, checkRoute: input.running) { stop(reason: reason); return }
      resume = pending
      expiry = Task { [weak self] in
        do { try await Task.sleep(until: pending.deadline, clock: .continuous) } catch { return }
        guard let self, self.resumeToken == pending.token else { return }
        self.stop(reason: .interrupted)
      }
      finish(reason: .interrupted)
    case .ended(let shouldResume):
      guard let resume else { return }
      guard shouldResume else { stop(reason: .interrupted); return }
      guard resume.stage == .waiting else { return }
      self.resume?.stage = .permitted
      requestResumeIfReady()
    }
  }

  private func resumeBlocker(_ pending: Resume, checkRoute: Bool = true) -> Problem? {
    if now() >= pending.deadline || (checkRoute && input.routeChanged) { return .interrupted }
    if input.permissionDenied { return .denied }
    if !input.permissionGranted { return .interrupted }
    if deferTransfers { return .thermal }
    return nil
  }

  private func requestResumeIfReady() {
    guard let resume else { return }
    if let reason = resumeBlocker(resume) { stop(reason: reason); return }
    guard phase == .idle, foreground, resume.stage == .permitted else { return }
    guard let onResumeRequested else { stop(reason: .interrupted); return }
    self.resume?.stage = .requested
    onResumeRequested(resume.token)
  }

  func cancelResume() {
    guard resume != nil else { return }
    expiry?.cancel()
    expiry = nil
    resume = nil
  }

  /// Revoking the input also withdraws the offer for this recording. The
  /// companion's own permission is never a substitute for that consent.
  func mayShareRecording() -> Bool {
    guard input.permissionDenied || !input.permissionGranted else { return true }
    if phase == .recording || phase == .starting || resume != nil { stop(reason: .denied) }
    if phase == .idle { problem = .denied }
    return false
  }

  private var inputFailure: Problem? {
    if thermalState() == .critical { return .thermal }
    if !input.running || input.routeChanged || now() - progress > Self.progressLimit { return .interrupted }
    return nil
  }

  /// A returning watch may retire the iPhone input. Check now rather than
  /// trusting the state left by the previous one-second monitor tick.
  var hasLiveInput: Bool {
    phase == .recording && frames > precedingFrames && inputFailure == nil && writer?.acceptsInput == true
  }

  func prepareInput(resuming token: UUID?) -> UUID? {
    guard foreground, phase == .idle else { return nil }
    if let token { return pendingInput == token ? token : nil }
    guard resume == nil else { return nil }
    let tap = UUID()
    pendingTap = tap
    phase = .starting
    return tap
  }

  /// Only a foreground tap may ask for permission. An automatic request must
  /// return through the Courier after any concurrent draft repair has exited.
  func start(box: WristOutbox?, recipient: Data?, resuming token: UUID? = nil, resumedFrom: UUID? = nil,
             prepared request: UUID? = nil) async {
    if let request, pendingInput != request || token != resumeToken { return }
    if let pendingTap {
      guard request == pendingTap else { return }
      self.pendingTap = nil
      phase = .idle
    }
    guard phase == .idle else { return }
    if let token {
      guard let resume, resume.token == token, resume.stage == .requested else { return }
      guard foreground, !Task.isCancelled, directory == box?.root, self.recipient == recipient else {
        stop(reason: box == nil ? .locked : .interrupted)
        return
      }
      if let reason = resumeBlocker(resume) { stop(reason: reason); return }
    } else {
      guard foreground, !Task.isCancelled else { return }
      cancelResume()
    }
    guard let box else { problem = .locked; return }
    problem = nil
    let attempt = token ?? UUID()
    if token == nil {
      frames = 0
      // Keep the verified predecessor if opening the input fails. A retry
      // still belongs to the same phone, even after an authenticated ACK.
      if resumedFrom == nil {
        lastSaved = nil
        interruption = nil
      }
      guard thermalState() != .critical else { problem = .thermal; return }
      guard !box.lowSpace else { problem = .storage; return }
      phase = .requesting
      opening = attempt
      let firstRequest = !input.permissionGranted && !input.permissionDenied
      let allowed = await input.requestPermission()
      // The first permission callback can precede dismissal of the system
      // sheet. A stop, interruption or background transition revokes this
      // tap immediately. A later foreground launch cannot reuse it.
      if firstRequest, allowed, !foreground {
        let until = ContinuousClock.now + .seconds(1)
        while !foreground && opening == attempt && .now < until {
          do { try await Task.sleep(for: .milliseconds(25)) } catch { break }
        }
      }
      guard opening == attempt else { return }
      guard allowed, foreground, !Task.isCancelled else {
        opening = nil
        problem = allowed ? .interrupted : .denied
        phase = .idle
        return
      }
    } else { opening = attempt }
    defer { opening = nil }
    guard thermalState() != .critical else { stop(reason: .thermal); return }
    guard !box.lowSpace else { stop(reason: .storage); return }
    self.recipient = recipient
    directory = box.root
    precedingFrames = frames
    phase = .starting
    do {
      let current = try input.start(box: box, recipient: recipient, resumedFrom: resumedFrom) { [weak self, now] id, event in
        // Don't count a callback that sat on the main queue throughout
        // suspension as fresh audio when the app wakes.
        let writtenAt = now()
        Task { @MainActor in
          guard let self, self.active == id, self.phase != .saving else { return }
          switch event {
          case .saved(let count):
            let total = self.precedingFrames + count
            guard total > self.frames else { return }
            self.progress = writtenAt
            self.frames = total
            if self.phase == .recording { self.onCheckpoint?() }
            else { self.phase = .recording }
          case .sealed:
            self.onDeliveryChange?()
          case .failed(let reason):
            self.stop(reason: Problem(reason))
          }
        }
      }
      active = current.id
      writer = current
      if opening != attempt { stop(reason: problem); return }
      guard foreground, !Task.isCancelled, input.running, !input.routeChanged,
            token == resumeToken else { stop(reason: .interrupted); return }
      if let resume, let reason = resumeBlocker(resume) { stop(reason: reason); return }
      cancelResume()
      progress = now()
      resumedAt = token == nil ? nil : progress
      monitor = Task { [weak self] in
        while !Task.isCancelled {
          do { try await Task.sleep(for: .seconds(1)) } catch { return }
          guard let self, self.active == current.id else { return }
          guard self.mayShareRecording() else { return }
          if let reason = self.inputFailure {
            self.stop(reason: reason)
            return
          }
        }
      }
    } catch {
      cancelResume()
      phase = .idle
      let failure = Problem(error as? WristWriter.Issue ?? .input)
      if opening == attempt || failure == .storage { problem = failure }
      onDeliveryChange?()
    }
  }

  func endCapture() {
    stop()
    if phase == .idle, problem == .interrupted || problem == .input { problem = nil }
  }

  func stop(reason: Problem? = nil) {
    if reason == nil { interruption = nil }
    if resume != nil {
      cancelResume()
      problem = reason
      if phase == .idle { onDeliveryChange?() }
    }
    if pendingTap != nil || phase == .requesting {
      pendingTap = nil
      opening = nil
      problem = reason
      phase = .idle
      return
    }
    if phase == .starting, writer == nil {
      // A stop can arrive inside input.start(). Invalidate the opening
      // independently of the reason, which is nil for a deliberate stop.
      opening = nil
      problem = reason
      return
    }
    finish(reason: reason)
  }

  private func finish(reason: Problem?) {
    guard let writer, phase == .recording || phase == .starting else { return }
    phase = .saving
    problem = reason
    monitor?.cancel()
    if let token = resumeToken {
      input.stopForInterruption { [weak self] in
        guard let self, let resume = self.resume, resume.token == token, resume.stage == .requested,
              self.phase == .starting, self.foreground, self.problem == nil else { return false }
        return self.now() < resume.deadline && !self.deferTransfers
      }
    } else {
      input.stop()
    }
    self.writer = nil
    Task {
      do {
        let saved = try await writer.finish(interrupted: reason != nil)
        // An empty restart leaves both values intact. A new file replaces
        // both, even if all its samples were written during this drain.
        if let id = saved.lastSaved {
          lastSaved = id
          interruption = problem == nil ? nil : saved.interruption
        }
        frames = precedingFrames + saved.frames
        // A writer failure can race the system interruption while draining
        // queued samples. Never use a previous segment to qualify this one.
        if let issue = saved.issue {
          cancelResume()
          problem = Problem(issue)
        } else if saved.lastSaved == nil || saved.frames == 0 {
          cancelResume()
          if lastSaved == nil { problem = problem ?? .input }
        }
      } catch {
        cancelResume()
        interruption = nil
        problem = .storage
      }
      active = nil
      phase = .idle
      onDeliveryChange?()
      requestResumeIfReady()
    }
  }
}
