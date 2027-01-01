import AVFoundation
import Foundation
import Synchronization
import UIKit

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

  @discardableResult
  func append(_ take: Take) throws -> [CaptureGap]? {
    var closed: [CaptureGap]?
    try vault.transaction {
      try vault.put(take, "take/\(UUID())")
      try vault.put(take.end, Self.marker)
      closed = try finishGap(at: take.start)
    }
    return closed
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

  @discardableResult
  private func finishGap(at time: Date) throws -> [CaptureGap]? {
    guard var gaps = try vault.load([CaptureGap].self, Self.gaps), !gaps.isEmpty,
          gaps.last?.end == nil else { return nil }
    let last = gaps.count - 1
    gaps[last].end = max(gaps[last].start, time)
    try vault.put(gaps, Self.gaps)
    return gaps
  }
}

enum MicrophoneStatus: Equatable {
  case off, starting, recording, saving, denied, interrupted, paused, speaker, listening, failed, silent, storage

  fileprivate var failureReason: CaptureGap.Reason {
    self == .storage ? .storage : self == .silent ? .silent : .lost
  }
}

// Audio-engine callbacks own their buffers for this call only. Copy one channel
// and bound the handoff. Resampling and all file I/O stay off the tap thread.
final class CaptureWriter: @unchecked Sendable {
  struct Checkpoint: Sendable {
    let frames: Int
    let end: Date
    let committedAt: ContinuousClock.Instant
    let closedGaps: [CaptureGap]?
  }

  let id = UUID()
  private let session: UUID
  private let queue = DispatchQueue(label: "top.jinso.tacit.capture", qos: .userInitiated)
  private let backlog = CaptureBacklog()
  private let handoffs = DispatchGroup()
  private let rejected = Atomic(false)
  var acceptsInput: Bool { !rejected.load(ordering: .acquiring) }
  private let journal: RecordingJournal
  private let resampler: PCMResampler
  private let rate: Double
  private let event: @Sendable (UUID, MicrophoneStatus, Checkpoint?) -> Void
  private var samples: [Float] = []
  private var origin: Date?
  private var closedGaps: [CaptureGap]?
  private var saved = 0
  private var lastSample: AVAudioFramePosition?
  private var closing = false
  private var silentFrames = 0
  private var failure: MicrophoneStatus?

  init(session: UUID, rate: Double, vault: Vault,
       event: @escaping @Sendable (UUID, MicrophoneStatus, Checkpoint?) -> Void) throws {
    self.session = session
    self.rate = rate
    self.event = event
    journal = RecordingJournal(vault: vault)
    resampler = try PCMResampler(rate: rate)
  }

  func accept(_ buffer: AVAudioPCMBuffer, at time: AVAudioTime, endingAt end: Date? = nil) {
    accept(buffer.floatChannelData?.pointee, count: Int(buffer.frameLength),
           format: buffer.format, stride: buffer.stride, at: time, endingAt: end)
  }

  #if compiler(>=6.4)
  @available(iOS 27, *)
  func accept(_ buffer: AVReadOnlyAudioPCMBuffer, at time: AVAudioTime, endingAt end: Date? = nil) {
    buffer.withUnsafeAudioBufferList { list in
      let channel = list.pointee.mBuffers
      let enough = Int(channel.mDataByteSize) / MemoryLayout<Float>.size >= buffer.frameLength
      let input = enough ? channel.mData?.assumingMemoryBound(to: Float.self) : nil
      accept(input, count: buffer.frameLength, format: buffer.format, stride: buffer.stride, at: time, endingAt: end)
    }
  }
  #endif

  private func reject(_ issue: MicrophoneStatus) {
    // The same stalled writer can reject hundreds of callbacks. Enqueue a
    // single fault behind the accepted prefix, never an unbounded fault queue.
    guard !rejected.exchange(true, ordering: .releasing) else { return }
    queue.async { self.fail(issue) }
  }

  private func accept(_ input: UnsafePointer<Float>?, count: Int, format: AVAudioFormat, stride: Int,
                      at time: AVAudioTime, endingAt end: Date?) {
    handoffs.enter()
    defer { handoffs.leave() }
    guard acceptsInput else { return }
    guard count > 0, let input, format.sampleRate == rate, format.commonFormat == .pcmFormatFloat32,
          stride == 1 else { reject(.failed); return }
    guard backlog.reserve(count) else { reject(.storage); return }
    let copied = Array(UnsafeBufferPointer(start: input, count: count))
    let timestamp = (end ?? Date()).addingTimeInterval(-Double(count) / rate)
    let first = time.isSampleTimeValid ? time.sampleTime : nil
    queue.async {
      defer { self.backlog.release(count) }
      guard !self.closing, self.failure == nil else { return }
      if let first, let last = self.lastSample, first != last {
        self.fail(.failed)
        return
      }
      self.lastSample = first.map { $0 + Int64(count) }
      do {
        if self.origin == nil { self.origin = timestamp }
        try self.ingest(copied)
      } catch LocalError.storage { self.fail(.storage) }
      catch { self.fail(.failed) }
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
    // Save the onset quickly. Subsequent checkpoints keep the existing
    // two-second cadence. Never report progress before the SQLite commit.
    let target = saved == 0 ? PCM.rate * 3 / 4 : PCM.rate * 2
    if samples.count >= target {
      try commit()
      if let origin {
        let end = origin.addingTimeInterval(Double(saved) / Double(PCM.rate))
        event(id, .recording, Checkpoint(frames: saved, end: end, committedAt: .now, closedGaps: closedGaps))
      }
    }
  }

  private func fail(_ status: MicrophoneStatus) {
    guard !closing, failure == nil else { return }
    failure = status
    rejected.store(true, ordering: .releasing)
    event(id, status, nil)
  }

  private func commit() throws {
    guard let origin, !samples.isEmpty else { return }
    let at = origin.addingTimeInterval(Double(saved) / Double(PCM.rate))
    // Keep the matching journal for the first accepted callback, even if
    // the main actor receives a later checkpoint first.
    if let gaps = try journal.append(Take(session: session, run: id, start: at, audio: PCM(samples))) {
      closedGaps = gaps
    }
    saved += samples.count
    samples.removeAll(keepingCapacity: true)
  }

  func closeInput() { rejected.store(true, ordering: .releasing) }

  @discardableResult
  func finish() throws -> CaptureGap.Reason? {
    // A tap may still be copying the last packet when the route stops. Let
    // that bounded handoff enqueue before draining the serial writer.
    closeInput()
    handoffs.wait()
    return try queue.sync {
      if !closing {
        closing = true
        do { samples.append(contentsOf: try resampler.finish()) }
        catch { failure = failure ?? .failed }
      }
      try commit()
      return failure?.failureReason
    }
  }
}

// Stopping the input also ends the app's background audio entitlement.
// Ask for time to finish the accepted prefix. On expiration the journal
// still identifies the last committed sample for recovery on next launch.
@MainActor private final class RecordingSaveWindow {
  private var id = UIBackgroundTaskIdentifier.invalid

  init() {
    id = UIApplication.shared.beginBackgroundTask(withName: "Finish recording") { [weak self] in self?.end() }
  }

  func end() {
    guard id != .invalid else { return }
    let current = id
    id = .invalid
    UIApplication.shared.endBackgroundTask(current)
  }
}

@MainActor
final class Microphone {
  private let preferences: UserDefaults
  private let requestPermission: () async -> Bool
  private let audio: any PhoneAudioDevice
  private let journal: RecordingJournal
  private var writer: CaptureWriter?
  private var session = UUID()
  private enum Interruption { case none, waiting, foregroundRetry }
  private var interruption = Interruption.none
  private var interrupted: Bool { interruption == .waiting }
  private var removing = false
  private var needsResume: Bool {
    didSet { preferences.set(needsResume, forKey: "recordingNeedsResume") }
  }
  private var nextAnalysisFrame = 0
  private var lastProgress = ContinuousClock.now
  private var nextRetry = ContinuousClock.now
  private var delay: TimeInterval = 1
  private var observers: [NSObjectProtocol] = []
  private var monitor: Timer?
  private var playbackID: UUID?
  private var stopMedia: (() -> Void)?
  private var requestedOutputs: [String]?
  private var outputToken: UUID?
  private var betweenClips = false
  private var permissionTask: Task<Void, Never>?
  private var waitingForJournal = false

  // One retired writer can hold a partial block when SQLite runs out of
  // space. Never start a second writer, or erase past it, until it is sealed.
  private struct Seal: Sendable {
    let session: UUID
    let writer: CaptureWriter?
    let reason: CaptureGap.Reason?
    let time: Date
    var userStopped: Date?

    func write(to journal: RecordingJournal) throws {
      if writer == nil, reason == nil {
        try journal.recover(at: time, continuing: false)
      } else {
        try journal.stop(reason, at: time, writer: writer)
      }
      if let userStopped { try journal.recover(at: userStopped, continuing: false) }
    }

    // A writer may be waiting on another SQLite transaction. Avoid blocking
    // either the main actor or one of Swift's cooperative executor threads.
    func drain(to journal: RecordingJournal) async throws {
      try await withCheckedThrowingContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async {
          continuation.resume(with: Result { try write(to: journal) })
        }
      }
    }
  }
  private var unsealed: Seal?
  private var saving: Task<Void, Never>?
  var hasPendingSave: Bool { saving != nil || unsealed != nil }
  func waitForSave() async {
    while let saving { await saving.value }
  }
  var activeRun: UUID? { writer?.id ?? unsealed?.writer?.id }
  var activeSession: UUID? { unsealed?.session ?? (wanted ? session : nil) }
  private var playing: Bool { playbackID != nil || betweenClips }
  private(set) var wanted: Bool
  private(set) var status: MicrophoneStatus = .off
  private(set) var savedThrough: Date?
  private(set) var savedFrom: Date?
  var input: AVAudioSession.Port? { writer == nil ? nil : audio.input }
  var changed: ((MicrophoneStatus, Bool, UUID?) -> Void)?
  var gapsClosed: (([CaptureGap]) -> Void)?
  var pending: (() -> Void)?
  var cancelPendingPlayback: (() -> Void)?
  var cancelPendingRelay: (() -> Void)?
  var playedToEnd: ((UUID) -> Bool)?

  init(vault: Vault, preferences: UserDefaults = .standard, device: (any PhoneAudioDevice)? = nil,
       requestPermission: @escaping () async -> Bool = { await AVAudioApplication.requestRecordPermission() }) throws {
    self.preferences = preferences
    self.requestPermission = requestPermission
    audio = device ?? SystemPhoneAudio()
    journal = RecordingJournal(vault: vault)
    wanted = preferences.bool(forKey: "recordingEnabled")
    needsResume = wanted && preferences.bool(forKey: "recordingNeedsResume")
    if needsResume { status = .paused }
    do { try journal.recover(at: Date(), continuing: wanted) }
    catch LocalError.storage { status = .storage }
    audio.configurationChanged = { [weak self] in self?.routeChanged() }
    watch()
  }

  private func emit(_ value: MicrophoneStatus) {
    status = value
    changed?(value, wanted, playbackID)
  }

  var needsPermissionPrompt: Bool { audio.permission == .undetermined }

  /// Asking for access is not an instruction to open the input. The session
  /// on the watch may have ended while the system sheet was on screen.
  func allowRelay() async -> Bool {
    guard !wanted, permissionTask == nil, !removing, !playing, status == .off else { return false }
    if audio.permission == .undetermined {
      _ = await requestPermission()
    }
    if audio.permission == .denied, !wanted, status == .off { emit(.denied) }
    return audio.permission == .granted
  }

  /// This takeover lasts only for the running app. Do not restore it after a
  /// relaunch as a permanent change to the user's normal microphone setting.
  func startRelay(session: UUID) -> Bool {
    guard !wanted, status == .off, unsealed == nil, writer == nil, !playing, !removing,
          !interrupted, permissionTask == nil, audio.permission == .granted,
          !audio.playingOutLoud else { return false }
    self.session = session
    needsResume = false
    wanted = true
    foreground()
    return writer != nil
  }

  /// A route switch can keep the session but seal the writer. Only the
  /// original uninterrupted run can attest to the takeover's first sample.
  func confirmsRelay(run: UUID) -> Bool {
    guard let writer, writer.id == run else { return false }
    return wanted && status == .recording && savedThrough != nil &&
      !interrupted && !needsResume && !removing && !playing && audio.permission == .granted &&
      audio.running && !audio.routeChanged && !audio.playingOutLoud &&
      .now - lastProgress <= .seconds(8) && writer.acceptsInput
  }

  func enable() {
    guard !wanted, permissionTask == nil, !removing, !hasPendingSave else { return }
    endPlayback(resume: false)
    // Register before returning to the UI. An immediate Stop wins even if
    // the permission sheet is still visible or its result arrives later.
    permissionTask = Task { [weak self, requestPermission] in
      guard !Task.isCancelled else { return }
      let granted = await requestPermission()
      guard let self, !Task.isCancelled else { return }
      self.permissionTask = nil
      guard granted else { self.emit(.denied); return }
      self.needsResume = false
      self.wanted = true
      self.preferences.set(true, forKey: "recordingEnabled")
      self.foreground()
    }
    emit(.starting)
  }

  func disable() {
    guard wanted || saving == nil else { return }
    permissionTask?.cancel()
    permissionTask = nil
    wanted = false
    preferences.set(false, forKey: "recordingEnabled")
    needsResume = false
    interruption = .none
    if unsealed != nil, unsealed?.userStopped == nil { unsealed?.userStopped = Date() }
    endPlayback(resume: false)
    stop(reason: nil, status: idleStatus)
    session = UUID()
  }

  private var idleStatus: MicrophoneStatus {
    audio.permission == .denied ? .denied : .off
  }

  /// Only an explicit action clears a system request to remain paused.
  func resume() {
    guard !playing, !removing else { return }
    // Retry saving and Resume recording can both resolve a fault. Only the
    // latter is consent to record after the system requested a pause.
    if status == .paused { needsResume = false }
    foreground()
  }

  func foreground() {
    guard permissionTask == nil, !playing else { return }
    nextRetry = .now
    if interrupted { interruption = .foregroundRetry }
    guard saving == nil else { return }
    guard wanted else {
      if status == .storage {
        stop(reason: nil, status: idleStatus)
        return
      }
      if status != idleStatus { emit(idleStatus) }
      return
    }
    // A legacy interruption may never deliver a matching end. Activation
    // still has to pass the system's priority, permission and route checks.
    tick()
  }

  func tick(at now: ContinuousClock.Instant = .now) {
    guard !removing, permissionTask == nil, saving == nil else { return }
    if playing {
      if stopMedia != nil {
        if audio.routeChanged || requestedOutputs != audio.accessoryOutputs { endPlayback() }
      } else if !betweenClips && (!audio.running || audio.routeChanged) { endPlayback() }
      return
    }
    if let unsealed {
      if now >= nextRetry { retrySaving(unsealed) }
      return
    }
    guard wanted else { return }
    if needsResume { if status != .paused { emit(.paused) }; return }
    guard !interrupted else { return }
    if audio.permission != .granted {
      if status != .denied { stop(reason: .interrupted, status: .denied) }
      return
    }
    if audio.playingOutLoud {
      if status != .speaker { stop(reason: .interrupted, status: .speaker) }
      return
    }
    if writer != nil {
      if !audio.running || audio.routeChanged { routeChanged() }
      else if now - lastProgress > .seconds(8) { retry(.failed) }
    } else if now >= nextRetry { start() }
  }

  private func start() {
    emit(.starting)
    do {
      // Obtain a durable marker before activating the session. A delayed
      // wake-up is never permission to bypass a Stop, a reset or a route
      // change that happened while the library was busy.
      guard try journal.vault.performIfAvailable({ try journal.begin(Date()) }) else {
        guard !waitingForJournal else { return }
        waitingForJournal = true
        Task { [weak self, vault = journal.vault] in
          await vault.waitForCurrentAccess()
          guard let self else { return }
          self.waitingForJournal = false
          self.tick()
        }
        return
      }
      let rate = try audio.prepareInput()
      // Activation itself can reroute another app's playback to the speaker.
      guard !audio.playingOutLoud else { stop(reason: .interrupted, status: .speaker); return }
      let writer = try CaptureWriter(session: session, rate: rate, vault: journal.vault) { [weak self] id, state, checkpoint in
        Task { @MainActor [weak self] in
          guard let self, self.writer?.id == id else { return }
          guard let checkpoint else { self.retry(state); return }
          self.committed(checkpoint)
        }
      }
      self.writer = writer
      nextAnalysisFrame = 0
      lastProgress = .now
      try audio.startInput(writer)
    } catch LocalError.storage { retry(.storage) }
    catch {
      let issue = error as NSError
      let busy = issue.domain == NSOSStatusErrorDomain &&
        [AVAudioSession.ErrorCode.insufficientPriority, .cannotInterruptOthers, .cannotStartRecording]
          .contains { $0.rawValue == issue.code }
      retry(busy ? .interrupted : .failed)
    }
  }

  private func committed(_ checkpoint: CaptureWriter.Checkpoint) {
    guard checkpoint.committedAt >= lastProgress else { return }
    // The session can change while a database write is in flight. Apply
    // current capture policy before presenting that write as live progress.
    guard audio.permission == .granted, !audio.playingOutLoud else { tick(); return }
    guard audio.running, !audio.routeChanged else { routeChanged(); return }
    guard ContinuousClock.now - checkpoint.committedAt <= .seconds(8) else { retry(.failed); return }
    lastProgress = checkpoint.committedAt
    if savedFrom == nil {
      savedFrom = checkpoint.end.addingTimeInterval(-Double(checkpoint.frames) / Double(PCM.rate))
      if let gaps = checkpoint.closedGaps { gapsClosed?(gaps) }
    }
    savedThrough = checkpoint.end
    delay = 1
    emit(.recording)
    if checkpoint.frames >= nextAnalysisFrame {
      nextAnalysisFrame = checkpoint.frames + PCM.rate * 30
      pending?()
    }
  }

  private func backOff() {
    nextRetry = .now + .seconds(delay)
    delay = min(30, delay * 2)
  }

  private func retry(_ issue: MicrophoneStatus) {
    backOff()
    stop(reason: issue == .interrupted ? .interrupted : issue.failureReason, status: issue)
  }

  private func retrySaving(_ last: Seal) {
    nextRetry = .now
    save(last, window: RecordingSaveWindow(), status: .saving)
  }

  private func save(_ last: Seal, window: RecordingSaveWindow, status: MicrophoneStatus) {
    // The retired run stays visible to deletion and processing until the final
    // transaction. Never use an eventual retry time as the user's stop time.
    unsealed = last
    saving = Task {
      defer { window.end() }
      do {
        try await last.drain(to: journal)
        if last.userStopped == nil, let stopped = unsealed?.userStopped {
          let end = Seal(session: last.session, writer: nil, reason: nil, time: stopped)
          try await end.drain(to: journal)
        }
        unsealed = nil
        saving = nil
        if !wanted { emit(idleStatus) }
        else if interrupted && !needsResume { emit(.interrupted) }
        else if !playing && !removing { tick() }
      } catch {
        saving = nil
        backOff()
        emit(.storage)
      }
      pending?()
    }
    emit(status)
  }

  private func stop(reason: CaptureGap.Reason?, status: MicrophoneStatus) {
    // A second interruption or a manual Stop can arrive while the old
    // writer drains. Keep its identity and honor the latest user intent.
    guard saving == nil else {
      emit(wanted ? status : .saving)
      return
    }
    let window = writer == nil ? nil : RecordingSaveWindow()
    audio.stop()
    savedThrough = nil
    savedFrom = nil
    if let unsealed { retrySaving(unsealed); return }
    let last = Seal(session: session, writer: writer, reason: reason, time: Date())
    writer = nil
    if let window, let retired = last.writer {
      retired.closeInput()
      save(last, window: window, status: reason == nil ? .saving : status)
      return
    }
    do {
      // This marker-only close is also used after an interruption when
      // there is no writer left. Fall back to the same asynchronous drain.
      guard try journal.vault.performIfAvailable({ try last.write(to: journal) }) else {
        save(last, window: RecordingSaveWindow(), status: reason == nil ? .saving : status)
        return
      }
      emit(status)
    } catch {
      unsealed = last
      backOff()
      emit(.storage)
    }
    pending?()
  }

  // Flush the partial block before a time-range erase. A retry must not
  // reintroduce the recording once the deletion commits.
  func pauseForRemoval() async throws {
    removing = true
    endPlayback(resume: false)
    await waitForSave()
    if let unsealed {
      retrySaving(unsealed)
      await waitForSave()
      guard self.unsealed == nil else { throw LocalError.storage }
    }
    if !wanted, status == .storage { emit(idleStatus) }
    if writer != nil {
      // The recorder is still requested. Close this interval only after the
      // replacement input actually saves samples, including a failed erase.
      stop(reason: .interrupted, status: .starting)
      await waitForSave()
      guard unsealed == nil else { throw LocalError.storage }
    }
    session = UUID()
  }

  func resumeAfterRemoval() {
    removing = false
    tick()
  }

  // A tap on a different sentence stops the current one immediately. Keep
  // capture suspended while the selected audio is being read and verified.
  func replacePlayback() {
    requestedOutputs = audio.accessoryOutputs
    guard playing else { return }
    stopMedia?()
    stopMedia = nil
    betweenClips = true
    outputToken = nil
    playbackID = nil
    audio.stop()
    emit(.listening)
  }

  private func beginPlayback(_ id: UUID?) async throws -> UUID? {
    guard !removing, permissionTask == nil, !interrupted, saving == nil else { throw LocalError.unavailable }
    // Headphones can disappear while the library is busy, or while changing
    // categories. A route notification may arrive after the first sample.
    guard requestedOutputs == audio.accessoryOutputs else { throw PlaybackError.outputChanged }
    let token = UUID()
    if writer != nil || unsealed != nil {
      // Hold the input closed until this request either starts playback or
      // loses its token to a stop, route loss, deletion or another selection.
      betweenClips = true
      outputToken = token
      if let unsealed { retrySaving(unsealed) }
      else { stop(reason: .interrupted, status: .starting) }
      await waitForSave()
      guard outputToken == token else { return nil }
      outputToken = nil
      betweenClips = false
      guard unsealed == nil else { throw LocalError.storage }
      guard requestedOutputs == audio.accessoryOutputs else {
        tick()
        throw PlaybackError.outputChanged
      }
    }
    outputToken = token
    playbackID = id
    betweenClips = id == nil
    do {
      try audio.prepareOutput()
      guard requestedOutputs == audio.accessoryOutputs else { throw PlaybackError.outputChanged }
      return token
    } catch {
      endPlayback()
      throw error
    }
  }

  // AVPlayer owns the decoder. The recorder still owns session activation,
  // the capture pause, route loss, interruption and resumption.
  func prepareMediaPlayback(stop: @escaping () -> Void) async throws -> Bool {
    guard let token = try await beginPlayback(nil), outputToken == token else { return false }
    stopMedia = stop
    emit(.listening)
    return true
  }

  func play(_ pcm: PCM, id: UUID) async throws {
    guard pcm.hasFrames else { throw LocalError.missing }
    guard let token = try await beginPlayback(id) else { return }
    do {
      try audio.play(pcm) { [weak self] in
        guard let self, self.outputToken == token else { return }
        self.outputToken = nil
        // Only a natural end may advance a queue. A stop, lost route or late
        // completion must never play a private sentence out of the speaker.
        if self.audio.running, !self.audio.routeChanged, self.playedToEnd?(id) == true {
          self.betweenClips = true
          self.playbackID = nil
          self.emit(.listening)
        } else { self.endPlayback() }
      }
      emit(.listening)
    } catch {
      endPlayback()
      throw error
    }
  }

  func endPlayback(resume: Bool = true) {
    requestedOutputs = nil
    cancelPendingPlayback?()
    guard playing else { return }
    stopMedia?()
    stopMedia = nil
    playbackID = nil
    outputToken = nil
    betweenClips = false
    audio.stop()
    // Losing the playback token does not retire the queued input. The
    // outstanding write still owns the vault, even after a manual Stop.
    if hasPendingSave { emit(saving == nil ? .storage : .saving) }
    else { emit(wanted ? (needsResume ? .paused : .starting) : idleStatus) }
    if resume { tick() }
  }

  private func watch() {
    let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.tick() }
    }
    RunLoop.main.add(timer, forMode: .common)
    monitor = timer
    for name in PhoneAudioEvent.notifications {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
        guard let event = PhoneAudioEvent(note) else { return }
        MainActor.assumeIsolated { self?.receive(event) }
      })
    }
  }

  private func invalidatePendingInput() {
    cancelPendingRelay?()
    guard let permissionTask else { return }
    // Keep the system permission decision, but never turn it into a start
    // after a call or media reset invalidated the original tap.
    permissionTask.cancel()
    self.permissionTask = nil
    emit(idleStatus)
  }

  func receive(_ event: PhoneAudioEvent) {
    switch event {
    case .interrupted:
      invalidatePendingInput()
      guard !interrupted else { return }
      // Cancel playback unconditionally. Only a recording in progress needs
      // a resumption recommendation. A later user tap starts a new session.
      if wanted { interruption = .waiting }
      endPlayback(resume: false)
      if wanted { stop(reason: .interrupted, status: needsResume ? .paused : .interrupted) }
    case .ended(let resume):
      // A foreground retry can precede the recommendation. Keep listening
      // for that decision even if reactivation briefly succeeded.
      guard interruption != .none || status == .interrupted else { return }
      interruption = .none
      guard wanted, !needsResume else { return }
      if !resume {
        needsResume = true
        endPlayback(resume: false)
        if writer != nil { stop(reason: .interrupted, status: .paused) }
        else if unsealed == nil { emit(.paused) }
      } else {
        nextRetry = .now
        tick()
      }
    case .reset:
      invalidatePendingInput()
      interruption = .none
      needsResume = wanted
      endPlayback(resume: false)
      if wanted { stop(reason: .interrupted, status: .paused) }
      else if status == .starting { emit(idleStatus) }
    case .route(let reason):
      if reason == .oldDeviceUnavailable || reason == .noSuitableRouteForCategory || audio.routeChanged {
        routeChanged()
      } else if reason == .newDeviceAvailable, writer == nil, !playing {
        // Newly available hardware may help a blocked input. It need not be
        // the selected route and must not split an unchanged live recording.
        tick()
      }
    }
  }

  private func routeChanged() {
    endPlayback(resume: false)
    guard wanted, !interrupted, !needsResume, !removing else { return }
    if writer != nil { stop(reason: .route, status: .starting) }
    tick()
  }

  deinit {
    monitor?.invalidate()
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
  }
}
