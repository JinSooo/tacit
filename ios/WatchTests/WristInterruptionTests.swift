import AVFoundation
import CryptoKit
import os
import XCTest
@testable import Tacit_Watch

/// The real serial writer and encrypted outbox, with synthetic samples and no
/// audio session, permission dialog, or microphone in the watchOS test host.
@MainActor
private final class InterruptedInput: WristInput {
  var running = false
  var routeChanged = false
  var permissionGranted = true
  var permissionDenied = false
  var heat = ProcessInfo.ThermalState.nominal
  private nonisolated let stamp = OSAllocatedUnfairLock(initialState: ContinuousClock.now)
  nonisolated var time: ContinuousClock.Instant {
    get { stamp.withLock { $0 } }
    set { stamp.withLock { $0 = newValue } }
  }
  var requested = [UUID]()
  var requests = 0
  var starts = 0
  var stops = 0
  var onRequest: (() async -> Void)?
  var activating: (() -> Void)?
  var onStart: (() -> Void)?
  var startupFailure: WristWriter.Issue?
  var segmentFrames = WristWriter.segmentFrames
  private var canResume: (() -> Bool)?
  var writer: WristWriter?
  var event: (@Sendable (UUID, WristWriter.Event) -> Void)?

  func requestPermission() async -> Bool {
    requests += 1
    canResume = nil
    await onRequest?()
    return permissionGranted
  }

  func start(box: WristOutbox, recipient: Data?, resumedFrom: UUID?,
             event: @escaping @Sendable (UUID, WristWriter.Event) -> Void) throws -> WristWriter {
    starts += 1
    if let startupFailure { throw startupFailure }
    if let canResume {
      XCTAssertTrue(canResume())
      activating?()
      guard canResume() else { throw WristWriter.Issue.interrupted }
    }
    let writer = try WristWriter(box: box, start: Date(), recipient: recipient, rate: 16_000,
                                 segmentFrames: segmentFrames, resumedFrom: resumedFrom, event: event)
    self.writer = writer
    self.event = event
    running = true
    onStart?()
    return writer
  }

  func send(_ frames: Int = 4_000, at sample: Int64 = 0) {
    let voice = [Float](repeating: 0.125, count: frames)
    writer?.accept(voice, count: frames, rate: 16_000, at: sample)
  }

  func stop() {
    stops += 1
    writer = nil
    running = false
  }

  func stopForInterruption(canResume: @escaping () -> Bool) {
    stop()
    self.canResume = canResume
  }
}

final class WristInterruptionTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private var box: WristOutbox { WristOutbox(root: root, deviceKey: key) }

  override func setUpWithError() throws { _ = try WristTransfer.directory(root) }
  override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

  @MainActor private func wait(file: StaticString = #filePath, line: UInt = #line,
                               _ condition: () -> Bool) async throws {
    for _ in 0..<150 {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    XCTFail("Expected recorder transition", file: file, line: line)
  }

  @MainActor private func makeRecorder(_ input: InterruptedInput) -> WristRecorder {
    let recorder = WristRecorder(input: input, thermalState: { input.heat }, now: { input.time })
    recorder.onResumeRequested = { input.requested.append($0) }
    recorder.foreground = true
    return recorder
  }

  @MainActor private func recording(_ input: InterruptedInput, in outbox: WristOutbox? = nil,
                                    recipient: Data? = nil) async throws -> WristRecorder {
    let recorder = makeRecorder(input)
    await recorder.start(box: outbox ?? box, recipient: recipient)
    input.send()
    try await wait { recorder.phase == .recording }
    XCTAssertGreaterThan(recorder.frames, 0)
    return recorder
  }

  @MainActor private func request(_ recorder: WristRecorder) async throws -> UUID {
    recorder.interrupted(.began)
    recorder.interrupted(.ended(shouldResume: true))
    try await wait { recorder.phase == .idle }
    return try XCTUnwrap(recorder.resumeToken)
  }

  private func legacy(_ type: AVAudioSession.InterruptionType,
                      reason: UInt? = nil, options: UInt? = nil) -> Notification {
    var info = [AVAudioSessionInterruptionTypeKey: type.rawValue]
    info[AVAudioSessionInterruptionReasonKey] = reason
    info[AVAudioSessionInterruptionOptionKey] = options
    return Notification(name: AVAudioSession.interruptionNotification, userInfo: info)
  }

  @MainActor func testFirstRecordingSurvivesPermissionSheetButNotLeavingForHome() async throws {
    for left in [false, true] {
      let input = InterruptedInput()
      input.permissionGranted = false
      let recorder = makeRecorder(input)
      let courier = WatchCourier(recorder: recorder, box: box, session: nil)
      var reply: CheckedContinuation<Void, Never>?
      input.onRequest = { await withCheckedContinuation { reply = $0 } }
      courier.press()
      try await wait { reply != nil }
      courier.setActive(false)
      if left { courier.setActive(false, background: true) }
      input.permissionGranted = true
      reply?.resume()
      try await Task.sleep(for: .milliseconds(70))
      XCTAssertFalse(input.running)
      courier.setActive(true)
      try await Task.sleep(for: .milliseconds(170))
      XCTAssertEqual(input.starts, left ? 0 : 1)
      XCTAssertEqual(input.running, !left)
      recorder.stop()
      try await wait { recorder.phase == .idle }
    }
  }

  @MainActor func testReadOnlyReconnectCannotAnnounceChargingAsANewEvent() throws {
    let link = WristLink(session: nil)
    var plugged = false
    var hints = [WristOffer?]()
    link.announce = { hints.append($0) }
    link.isCharging = { plugged }
    link.saved()
    XCTAssertEqual(hints.count, 1)
    let source = try XCTUnwrap(hints[0])
    plugged = true
    link.setActive(true)
    XCTAssertEqual(hints.count, 1)
    guard case let .changed(charging?) = link.answer(.inspect) else { return XCTFail() }
    XCTAssertEqual(charging.state, .charging)
    XCTAssertFalse(charging.canTrigger)
    XCTAssertEqual(charging.session, source.session)
    XCTAssertEqual(hints.count, 1)
    XCTAssertEqual(link.answer(.reserve(source)), .unavailable)
    link.setActive(true)
    XCTAssertEqual(hints.count, 1)
    plugged = false
    link.setActive(true)
    XCTAssertEqual(hints.count, 2)
    XCTAssertEqual(hints.last??.state, .recording)
    link.end()
  }

  @MainActor func testRevocationClosesBothLiveAndInterruptedHandoffWindows() async throws {
    for waiting in [false, true] {
      let input = InterruptedInput()
      let recorder = makeRecorder(input)
      let courier = WatchCourier(recorder: recorder, box: box, session: nil)
      courier.link.isCharging = { false }
      courier.press()
      try await wait { input.running }
      input.send(18_000)
      try await wait { recorder.phase == .recording }
      if waiting {
        recorder.interrupted(.began)
        try await wait { recorder.phase == .idle }
        XCTAssertNotNil(recorder.resumeToken)
      }
      guard case let .changed(current?) = courier.link.answer(.inspect),
            case let .reserved(permit) = courier.link.answer(.reserve(current)) else { return XCTFail() }
      input.permissionGranted = false
      input.permissionDenied = true
      XCTAssertEqual(courier.link.answer(.take(permit)), .unavailable)
      XCTAssertEqual(courier.link.answer(.reserve(current)), .unavailable)
      XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
      try await wait { recorder.phase == .idle }
      XCTAssertFalse(courier.link.onPhone)
      XCTAssertNil(recorder.resumeToken)
      XCTAssertEqual(recorder.problem, .denied)
      XCTAssertFalse(input.running)
      recorder.interrupted(.ended(shouldResume: true))
      XCTAssertEqual(input.starts, 1)
      XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    }
  }

  @MainActor func testCheckingThePhoneCannotReleaseAStaleOrReplacedWatchRecording() async throws {
    enum Reply: CaseIterable { case missing, wrong, expired, cancelled, restarted, stopped, verified }
    for outcome in Reply.allCases {
      let link = WristLink(session: nil)
      link.isCharging = { false }
      var releases = 0
      link.relinquish = { releases += 1 }
      link.saved()
      guard case let .changed(source?) = link.answer(.inspect),
            case let .reserved(token) = link.answer(.reserve(source)) else { return XCTFail() }
      let message = RecordingRelay.take(token)
      let response = await message.deliver { request in
        XCTAssertEqual(request, .verify(token))
        switch outcome {
        case .missing: return nil
        case .wrong: return .verified(UUID())
        case .expired: try? await Task.sleep(for: RelayRequest.verificationWindow + .milliseconds(20))
        case .cancelled: XCTAssertEqual(link.answer(.resolve(token)), .declined)
        case .restarted: link.end(); link.saved()
        case .stopped: link.end()
        case .verified: break
        }
        return .verified(token)
      } apply: { link.answer($0) }
      let transferred = outcome == .verified
      XCTAssertEqual(response == .accepted, transferred)
      XCTAssertEqual(link.onPhone, transferred)
      XCTAssertEqual(releases, transferred ? 1 : 0)
      if transferred {
        XCTAssertEqual(link.answer(.inspect), .transferred(source.session))
      } else if outcome == .stopped {
        XCTAssertEqual(link.answer(.inspect), .changed(nil))
      } else if outcome == .restarted {
        guard case let .changed(other?) = link.answer(.inspect) else { return XCTFail() }
        XCTAssertNotEqual(other.session, source.session)
      } else {
        XCTAssertEqual(link.answer(.inspect), .changed(source))
      }
      // A duplicate, including one delayed beyond cancellation, cannot
      // cause a second physical stop or affect the replacement recording.
      let repeated = await message.deliver { _ in .verified(token) } apply: { link.answer($0) }
      XCTAssertEqual(repeated == .accepted, transferred)
      XCTAssertEqual(releases, transferred ? 1 : 0)
    }
  }

  @MainActor func testReturningWatchCannotRetirePhoneWithDeadInputBeforeTheNextMonitorTick() async throws {
    enum Fault: CaseIterable { case engine, route, stale, thermal, badPacket }
    for fault in Fault.allCases {
      let input = InterruptedInput()
      let recorder = makeRecorder(input)
      let courier = WatchCourier(recorder: recorder, box: box, session: nil)
      courier.link.isCharging = { false }
      courier.setActive(true)
      courier.press()
      try await wait { input.running }
      input.send()
      try await wait { recorder.phase == .recording }
      guard case let .changed(origin?) = courier.link.answer(.inspect),
            case let .reserved(permit) = courier.link.answer(.reserve(origin)) else { return XCTFail() }
      XCTAssertEqual(courier.link.answer(.take(permit)), .accepted)
      try await wait { recorder.phase == .idle }
      courier.press()
      try await wait { input.running }
      input.send()
      try await wait { recorder.phase == .recording }
      guard case let .changed(returned?) = courier.link.answer(.inspect) else { return XCTFail() }
      XCTAssertEqual(returned.returningFrom, origin.session)
      switch fault {
      case .engine: input.running = false
      case .route: input.routeChanged = true
      case .stale: input.time += .seconds(30)
      case .thermal: input.heat = .critical
      case .badPacket:
        let writer = try XCTUnwrap(input.writer)
        writer.accept(nil, count: 100, rate: 16_000, at: 4_000)
      }
      XCTAssertEqual(recorder.phase, .recording)
      XCTAssertEqual(courier.link.answer(.inspect), .unavailable, String(describing: fault))
      XCTAssertEqual(courier.link.answer(.reserve(returned)), .unavailable)
      recorder.stop()
      try await wait { recorder.phase == .idle }
    }
  }

  @MainActor func testDismissalRetiresTheOfferWithoutInventingAStopOrAReceipt() throws {
    enum Change: CaseIterable { case stop, revoked, newRecording }
    for change in Change.allCases {
      let link = WristLink(session: nil)
      link.isCharging = { false }
      link.saved()
      let event = UUID()
      link.paused(canResume: true, waiting: true, event: event)
      guard case let .changed(offer?) = link.answer(.inspect),
            case let .reserved(permit) = link.answer(.reserve(offer)) else { return XCTFail() }
      link.expireInterruption(UUID())
      XCTAssertEqual(link.answer(.inspect), .changed(offer))
      link.expireInterruption(event)
      XCTAssertFalse(link.interrupted)
      XCTAssertEqual(link.answer(.inspect), .changed(nil))
      XCTAssertEqual(link.answer(.reserve(offer)), .unavailable)
      XCTAssertEqual(link.answer(.take(permit)), .unavailable)
      XCTAssertEqual(link.answer(.resolve(permit)), .stillInterrupted(event))
      XCTAssertFalse(link.onPhone)
      switch change {
      case .stop: link.end()
      case .revoked: link.hasConsent = { false }
      case .newRecording: link.saved()
      }
      XCTAssertEqual(link.answer(.resolve(permit)), .declined)
      XCTAssertEqual(link.answer(.take(permit)), .unavailable)
      XCTAssertFalse(link.onPhone)
      link.end()
    }
  }

  @MainActor func testResumingOnTheSameChargerAdvertisesOnlyManualHandoff() throws {
    let link = WristLink(session: nil)
    link.isCharging = { true }
    link.saved()
    guard case let .changed(first?) = link.answer(.inspect) else { return XCTFail() }
    XCTAssertFalse(first.canTrigger)
    link.paused(canResume: true, waiting: true, event: UUID())
    guard case let .changed(paused?) = link.answer(.inspect) else { return XCTFail() }
    XCTAssertTrue(paused.canTrigger)
    link.saved()
    guard case let .changed(resumed?) = link.answer(.inspect) else { return XCTFail() }
    XCTAssertEqual(resumed.state, .charging)
    XCTAssertEqual(first.session, resumed.session)
    XCTAssertNotEqual(first.revision, resumed.revision)
    XCTAssertFalse(resumed.canTrigger)
    guard case .reserved = link.answer(.reserve(resumed)) else { return XCTFail() }
  }

  @MainActor func testPhoneCanObserveAnExplicitStopWhileTheFinalBlockDrains() throws {
    let link = WristLink(session: nil)
    link.isCharging = { false }
    link.saved()
    guard case let .changed(.some(source)) = link.answer(.inspect) else { return XCTFail() }
    guard case let .reserved(id) = link.answer(.reserve(source)) else { return XCTFail() }
    XCTAssertEqual(link.answer(.inspect, ready: false), .unavailable)
    link.end()
    XCTAssertEqual(link.answer(.inspect, ready: false), .changed(nil))
    XCTAssertEqual(link.answer(.take(id), ready: false), .unavailable)
    XCTAssertEqual(link.answer(.reserve(source), ready: false), .unavailable)
    XCTAssertEqual(link.answer(.take(id)), .unavailable)
    XCTAssertFalse(link.onPhone)
  }

  @MainActor func testLosingForegroundInsideActivationDoesNotLeaveAnOpenMic() async throws {
    let input = InterruptedInput()
    let recorder = WristRecorder(input: input, thermalState: { .nominal })
    recorder.foreground = true
    input.onStart = { [weak recorder] in recorder?.foreground = false }
    await recorder.start(box: box, recipient: nil)
    XCTAssertEqual(input.starts, 1)
    XCTAssertFalse(input.running)
    XCTAssertEqual(input.stops, 1)
    recorder.stop()
    try await wait { recorder.phase == .idle }
    XCTAssertTrue(try box.pending().entries.isEmpty)
  }
}

extension WristInterruptionTests {
  @MainActor func testLegacyEarlyEndWaitsForDurableCloseAndACourierRoundTrip() async throws {
    let input = InterruptedInput()
    let recorder = try await recording(input)
    let first = try XCTUnwrap(recorder.active)
    let oldCallback = try XCTUnwrap(input.event)
    input.send(373, at: 4_000)
    let begin = legacy(.began, reason: AVAudioSession.InterruptionReason.default.rawValue)
    let end = legacy(.ended, options: AVAudioSession.InterruptionOptions.shouldResume.rawValue)
    let center = NotificationCenter.default
    center.post(end) // no matching begin
    XCTAssertNil(recorder.resumeToken)
    center.post(begin)
    let token = try XCTUnwrap(recorder.resumeToken)
    center.post(begin)
    XCTAssertEqual(recorder.phase, .saving)
    XCTAssertFalse(input.running)
    XCTAssertEqual(input.stops, 1)
    center.post(end)
    center.post(end)
    XCTAssertTrue(input.requested.isEmpty)
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(input.requested, [token])
    XCTAssertEqual(recorder.lastSaved, first)
    XCTAssertEqual(recorder.problem, .interrupted)
    XCTAssertNil(recorder.active)
    XCTAssertEqual(input.starts, 1)
    let original = try box.load(first)
    XCTAssertTrue(original.finished)
    XCTAssertTrue(original.audio.interrupted)
    XCTAssertEqual(try original.audio.read(box.file(first)).frames, 4_373)
    recorder.foreground = true
    center.post(end)
    await recorder.start(box: box, recipient: nil, resuming: UUID())
    XCTAssertEqual(input.requested, [token])
    XCTAssertEqual(input.starts, 1)
    XCTAssertEqual(recorder.resumeToken, token)

    // Only the exact token returned by Courier may activate the next writer.
    await recorder.start(box: box, recipient: nil, resuming: token)
    XCTAssertNil(recorder.resumeToken)
    XCTAssertEqual(recorder.phase, .starting)
    XCTAssertNil(recorder.problem)
    XCTAssertEqual(input.requests, 1)
    XCTAssertEqual(input.starts, 2)
    let second = try XCTUnwrap(recorder.active)
    XCTAssertNotEqual(second, first)
    oldCallback(first, .failed(.storage))
    oldCallback(first, .saved(frames: 99_999))
    input.send(5_000)
    try await wait { recorder.phase == .recording }
    // Only committed samples count here. The final packet is still open.
    XCTAssertGreaterThan(recorder.frames, 4_373)
    XCTAssertLessThanOrEqual(recorder.frames, 9_373)
    XCTAssertTrue(input.running)
    recorder.stop()
    try await wait { recorder.phase == .idle }
    let after = try box.load(second)
    XCTAssertFalse(after.audio.interrupted)
    XCTAssertEqual(try after.audio.read(box.file(second)).frames, 5_000)
    XCTAssertEqual(recorder.frames, 9_373)
    XCTAssertEqual(recorder.lastSaved, second)
    XCTAssertEqual(try box.pending().entries.count, 2)
    center.post(end)
    await recorder.start(box: box, recipient: nil, resuming: token)
    XCTAssertEqual(input.starts, 2)
    XCTAssertEqual(input.requests, 1)
  }

  @MainActor func testSystemRecommendationAndActiveSceneAreBothRequiredInEitherOrder() async throws {
    guard #available(watchOS 27, *) else { throw XCTSkip("Lifecycle notifications require watchOS 27") }
    let begin = try XCTUnwrap(WristInterruption(source: .system, reason: .default))
    let end = WristInterruption(recommendation: .shouldResume)
    for activeFirst in [false, true] {
      let input = InterruptedInput()
      let recorder = try await recording(input)
      recorder.foreground = false
      XCTAssertTrue(input.running)
      recorder.interrupted(end) // also possible after an unrelated activation failure
      recorder.interrupted(begin)
      try await wait { recorder.phase == .idle }
      let token = try XCTUnwrap(recorder.resumeToken)
      if activeFirst { recorder.foreground = true } else { recorder.interrupted(end) }
      XCTAssertTrue(input.requested.isEmpty)
      await recorder.start(box: box, recipient: nil, resuming: token)
      XCTAssertFalse(input.running)
      if activeFirst { recorder.interrupted(end) } else { recorder.foreground = true }
      XCTAssertEqual(input.requested, [token])
      XCTAssertFalse(input.running)
      await recorder.start(box: box, recipient: nil, resuming: token)
      XCTAssertTrue(input.running)
      XCTAssertEqual(input.requests, 1)
      recorder.stop()
      try await wait { recorder.phase == .idle }
      XCTAssertNil(recorder.problem, "Stopping before the first resumed packet is not an input failure")
    }
  }

  func testOnlyOrdinarySystemInterruptionsAndExplicitRecommendationsQualify() throws {
    XCTAssertEqual(WristInterruption(legacy(.began)), .began)
    XCTAssertEqual(WristInterruption(legacy(.ended)), .ended(shouldResume: false))
    XCTAssertEqual(WristInterruption(legacy(.ended, options: 0)), .ended(shouldResume: false))
    XCTAssertEqual(WristInterruption(legacy(.ended, options: 3)), .ended(shouldResume: true))
    for reason in [AVAudioSession.InterruptionReason.builtInMicMuted.rawValue,
                   AVAudioSession.InterruptionReason.routeDisconnected.rawValue, 1, UInt.max] {
      XCTAssertEqual(WristInterruption(legacy(.began, reason: reason)), .unavailable)
    }
    XCTAssertNil(WristInterruption(Notification(name: AVAudioSession.interruptionNotification)))
    guard #available(watchOS 27, *) else { return }
    XCTAssertEqual(WristInterruption.notifications(for: AVAudioSession.sharedInstance()),
                   [AVAudioSession.didBecomeInactiveNotification, AVAudioSession.resumptionRecommendationNotification])
    XCTAssertNil(WristInterruption(source: .app, reason: nil))
    XCTAssertEqual(WristInterruption(source: .system, reason: nil), .unavailable)
    XCTAssertEqual(WristInterruption(source: .system, reason: .routeDisconnected), .unavailable)
    XCTAssertEqual(WristInterruption(source: .system, reason: .builtInMicMuted), .unavailable)
    XCTAssertEqual(WristInterruption(recommendation: .shouldNotResume), .ended(shouldResume: false))
    XCTAssertEqual(WristInterruption(recommendation: nil), .ended(shouldResume: false))
    XCTAssertNil(WristInterruption(Notification(name: AVAudioSession.didBecomeActiveNotification)))
    XCTAssertEqual(WristInterruption(Notification(name: AVAudioSession.didBecomeInactiveNotification)), .unavailable)
    XCTAssertEqual(WristInterruption(Notification(name: AVAudioSession.resumptionRecommendationNotification)),
                   .ended(shouldResume: false))
  }

  @MainActor func testEmptyStartupAndTailOnlyFinalizationNeverArmAResume() async throws {
    for tail in [0, 300] {
      let input = InterruptedInput()
      let recorder = makeRecorder(input)
      await recorder.start(box: box, recipient: nil)
      if tail > 0 { input.send(tail) }
      XCTAssertEqual(recorder.phase, .starting)
      recorder.interrupted(.began)
      recorder.interrupted(.ended(shouldResume: true))
      try await wait { recorder.phase == .idle }
      XCTAssertNil(recorder.resumeToken)
      XCTAssertTrue(input.requested.isEmpty)
      XCTAssertEqual(recorder.frames, Int64(tail))
      XCTAssertEqual(recorder.lastSaved == nil, tail == 0)
      XCTAssertFalse(input.running)
    }
  }
}

extension WristInterruptionTests {
  @MainActor func testStopWhileAwaitingConsentSupersedesTheLateGrantEvenAfterAnotherTap() async throws {
    let input = InterruptedInput()
    let recorder = makeRecorder(input)
    var reply: CheckedContinuation<Void, Never>?
    input.onRequest = { await withCheckedContinuation { reply = $0 } }
    let first = Task { await recorder.start(box: box, recipient: nil) }
    try await wait { reply != nil }
    XCTAssertEqual(recorder.phase, .requesting)
    recorder.stop()
    recorder.interrupted(.ended(shouldResume: true))
    XCTAssertEqual(recorder.phase, .idle)
    XCTAssertNil(recorder.resumeToken)
    input.onRequest = nil
    await recorder.start(box: box, recipient: nil)
    let id = try XCTUnwrap(recorder.active)
    reply?.resume()
    await first.value
    XCTAssertEqual(input.requests, 2)
    XCTAssertEqual(input.starts, 1)
    XCTAssertEqual(recorder.active, id)
    XCTAssertTrue(input.requested.isEmpty)
    recorder.stop()
    try await wait { recorder.phase == .idle }
  }

  @MainActor func testStopWhileSavingOrAwaitingRecommendationIsFinal() async throws {
    for whileSaving in [false, true] {
      let input = InterruptedInput()
      let recorder = try await recording(input)
      recorder.interrupted(.began)
      let token = try XCTUnwrap(recorder.resumeToken)
      if whileSaving {
        recorder.interrupted(.ended(shouldResume: true))
        XCTAssertEqual(recorder.phase, .saving)
      } else {
        try await wait { recorder.phase == .idle }
      }
      recorder.stop()
      try await wait { recorder.phase == .idle }
      XCTAssertNil(recorder.resumeToken)
      XCTAssertNil(recorder.problem)
      recorder.interrupted(.ended(shouldResume: true))
      recorder.foreground = true
      await recorder.start(box: box, recipient: nil, resuming: token)
      XCTAssertTrue(input.requested.isEmpty)
      XCTAssertEqual(input.starts, 1)
      XCTAssertFalse(input.running)
      XCTAssertTrue(try box.load(XCTUnwrap(recorder.lastSaved)).audio.interrupted)
    }
  }

  @MainActor func testDeclineAndUnpairedOrRepeatedRecommendationsNeverRearm() async throws {
    let input = InterruptedInput()
    let recorder = try await recording(input)
    recorder.interrupted(.ended(shouldResume: true))
    recorder.interrupted(.began)
    let token = try XCTUnwrap(recorder.resumeToken)
    try await wait { recorder.phase == .idle }
    XCTAssertTrue(input.requested.isEmpty)
    NotificationCenter.default.post(legacy(.ended))
    recorder.interrupted(.ended(shouldResume: true))
    await recorder.start(box: box, recipient: nil, resuming: token)
    XCTAssertNil(recorder.resumeToken)
    XCTAssertTrue(input.requested.isEmpty)
    XCTAssertFalse(input.running)
    XCTAssertEqual(input.starts, 1)
  }

  @MainActor func testHandOffLeavingForegroundAndNewInterruptionRevokeACourierRequest() async throws {
    enum Change: CaseIterable { case handOff, stop, leave, declined, beganAgain, expired, cancelledTask }
    for change in Change.allCases {
      let input = InterruptedInput()
      let recorder = try await recording(input)
      let token = try await request(recorder)
      XCTAssertEqual(input.requested, [token])
      switch change {
      case .handOff: recorder.cancelResume()
      case .stop: recorder.stop()
      case .leave: recorder.foreground = false
      case .declined: recorder.interrupted(.ended(shouldResume: false))
      case .beganAgain: recorder.interrupted(.began)
      case .expired: input.time += .seconds(15)
      case .cancelledTask:
        let attempt = Task { await recorder.start(box: box, recipient: nil, resuming: token) }
        attempt.cancel()
        await attempt.value
      }
      await recorder.start(box: box, recipient: nil, resuming: token)
      recorder.foreground = true
      recorder.interrupted(.ended(shouldResume: true))
      await recorder.start(box: box, recipient: nil, resuming: token)
      XCTAssertNil(recorder.resumeToken, "\(change)")
      XCTAssertEqual(input.requested, [token], "\(change)")
      XCTAssertEqual(input.requests, 1, "\(change)")
      XCTAssertEqual(input.starts, 1, "\(change)")
      XCTAssertFalse(input.running, "\(change)")
    }
  }

  @MainActor func testOldCourierRequestCannotBeUsedAfterRelaunchOrForADifferentRecording() async throws {
    let input = InterruptedInput()
    let recorder = try await recording(input)
    let old = try await request(recorder)
    let nextInput = InterruptedInput()
    let relaunched = makeRecorder(nextInput)
    relaunched.interrupted(.ended(shouldResume: true))
    await relaunched.start(box: box, recipient: nil, resuming: old)
    XCTAssertEqual(nextInput.requests, 0)
    XCTAssertFalse(nextInput.running)
    await recorder.start(box: box, recipient: nil)
    XCTAssertEqual(recorder.frames, 0)
    XCTAssertNil(recorder.lastSaved)
    input.send()
    try await wait { recorder.phase == .recording }
    let next = try await request(recorder)
    XCTAssertNotEqual(next, old)
    await recorder.start(box: box, recipient: nil, resuming: old)
    XCTAssertFalse(input.running)
    XCTAssertEqual(recorder.resumeToken, next)
    await recorder.start(box: box, recipient: nil, resuming: next)
    XCTAssertTrue(input.running)
    XCTAssertEqual(input.requests, 2)
    XCTAssertEqual(input.starts, 3)
    recorder.stop()
    try await wait { recorder.phase == .idle }
  }

  @MainActor func testSuspendedOrStalledCaptureDoesNotGainANewDeadlineOnWake() async throws {
    for beforeBegin in [true, false] {
      let input = InterruptedInput()
      let recorder = try await recording(input)
      recorder.foreground = false
      if beforeBegin {
        input.time += .seconds(7) // beyond the existing audio progress watchdog
      } else {
        recorder.interrupted(.began)
        XCTAssertNotNil(recorder.resumeToken)
        input.time += .seconds(14)
      }
      recorder.interrupted(.began)
      input.time += .seconds(1)
      recorder.interrupted(.ended(shouldResume: true))
      recorder.foreground = true
      try await wait { recorder.phase == .idle }
      XCTAssertNil(recorder.resumeToken)
      XCTAssertTrue(input.requested.isEmpty)
      XCTAssertEqual(input.starts, 1)
      XCTAssertFalse(input.running)
    }
  }

  @MainActor func testAQueuedSaveFromBeforeSuspensionDoesNotMakeAStaleSessionFresh() async throws {
    let input = InterruptedInput()
    let recorder = try await recording(input)
    let event = try XCTUnwrap(input.event)
    event(try XCTUnwrap(recorder.active), .saved(frames: 4_001))
    // The writer has emitted the event, but MainActor hasn't processed it.
    input.time += .seconds(30)
    try await wait { recorder.frames == 4_001 }
    recorder.interrupted(.began)
    recorder.interrupted(.ended(shouldResume: true))
    try await wait { recorder.phase == .idle }
    XCTAssertNil(recorder.resumeToken)
    XCTAssertTrue(input.requested.isEmpty)
    XCTAssertFalse(input.running)
  }

  @MainActor func testAnImmediateRepeatCannotLoopButALaterInterruptionCanResume() async throws {
    for later in [false, true] {
      let input = InterruptedInput()
      let recorder = try await recording(input)
      let first = try await request(recorder)
      await recorder.start(box: box, recipient: nil, resuming: first)
      input.send()
      try await wait { recorder.phase == .recording }
      if later {
        input.time += .seconds(16)
        // Supply more than one complete packet, including converter buffering.
        input.send(20_000, at: 4_000)
        try await wait { recorder.frames > 8_000 }
        XCTAssertEqual(recorder.phase, .recording)
      }
      recorder.interrupted(.began)
      recorder.interrupted(.ended(shouldResume: true))
      try await wait { recorder.phase == .idle }
      XCTAssertFalse(input.running)
      if later {
        let next = try XCTUnwrap(recorder.resumeToken)
        XCTAssertNotEqual(first, next)
        XCTAssertEqual(input.requested, [first, next])
        await recorder.start(box: box, recipient: nil, resuming: next)
        XCTAssertTrue(input.running)
        XCTAssertEqual(input.requests, 1)
        recorder.stop()
        try await wait { recorder.phase == .idle }
      } else {
        XCTAssertNil(recorder.resumeToken)
        XCTAssertEqual(input.requested, [first])
        XCTAssertEqual(input.starts, 2)
      }
    }
  }
}

extension WristInterruptionTests {
  @MainActor func testRechecksConsentStorageRecipientAndHeatAfterCourierDelay() async throws {
    enum Change: CaseIterable { case denied, undetermined, lowSpace, unavailable, switchedPhone, movedBox, hot, route }
    for change in Change.allCases {
      let input = InterruptedInput()
      var target: WristOutbox? = box
      var recipient = Data(repeating: 1, count: 32)
      let recorder = try await recording(input, recipient: recipient)
      let token = try await request(recorder)
      XCTAssertEqual(input.requested, [token])
      let original = try XCTUnwrap(recorder.lastSaved)
      let problem: WristRecorder.Problem
      switch change {
      case .denied, .undetermined:
        input.permissionGranted = false
        input.permissionDenied = change == .denied
        problem = change == .denied ? .denied : .interrupted
      case .lowSpace:
        target?.disk.freeBytes = { _ in 32 }
        problem = .storage
      case .unavailable:
        target = nil
        problem = .locked
      case .switchedPhone:
        recipient = Data(repeating: 2, count: 32)
        problem = .interrupted
      case .movedBox:
        target = WristOutbox(root: root.appending(path: "other"), deviceKey: key)
        problem = .interrupted
      case .hot:
        input.heat = .serious
        problem = .thermal
      case .route:
        input.routeChanged = true
        problem = .interrupted
      }
      await recorder.start(box: target, recipient: recipient, resuming: token)
      XCTAssertNil(recorder.resumeToken, "\(change)")
      XCTAssertEqual(recorder.problem, problem, "\(change)")
      XCTAssertEqual(recorder.frames, 4_000)
      XCTAssertEqual(recorder.lastSaved, original)
      XCTAssertEqual(input.requests, 1)
      XCTAssertEqual(input.starts, 1)
      XCTAssertFalse(input.running)
      XCTAssertEqual(try box.load(original).recipient, Data(repeating: 1, count: 32))
    }
  }

  @MainActor func testHardFailuresWhileSavingOrWaitingBeatALateRecommendation() async throws {
    let route = Notification(name: AVAudioSession.routeChangeNotification,
                             userInfo: [AVAudioSessionRouteChangeReasonKey:
                                         AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
    let heat = Notification(name: ProcessInfo.thermalStateDidChangeNotification)
    for event in [route, heat, Notification(name: AVAudioSession.mediaServicesWereLostNotification),
                  Notification(name: AVAudioSession.mediaServicesWereResetNotification)] {
      for saving in [true, false] {
        let input = InterruptedInput()
        let recorder = try await recording(input)
        recorder.interrupted(.began)
        if !saving { try await wait { recorder.phase == .idle } }
        let token = try XCTUnwrap(recorder.resumeToken)
        if event.name == heat.name { input.heat = .critical }
        NotificationCenter.default.post(event)
        input.heat = .nominal
        recorder.interrupted(.ended(shouldResume: true))
        try await wait { recorder.phase == .idle }
        await recorder.start(box: box, recipient: nil, resuming: token)
        XCTAssertEqual(recorder.problem, event.name == heat.name ? .thermal : .interrupted)
        XCTAssertEqual(input.starts, 1)
        XCTAssertTrue(input.requested.isEmpty)
        XCTAssertFalse(input.running)
        XCTAssertNil(recorder.resumeToken)
      }
    }
  }

  @MainActor func testWriteFailureDuringFinalDrainKeepsAuthenticatedPrefixAndAbortsResume() async throws {
    var outbox = box
    outbox.disk.write = { handle, packet in
      guard try handle.offset() == 0 else { throw CocoaError(.fileWriteOutOfSpace) }
      try handle.write(contentsOf: packet)
      try handle.synchronize()
    }
    let input = InterruptedInput()
    let recorder = try await recording(input, in: outbox)
    input.send(250, at: 4_000)
    recorder.interrupted(.began)
    let token = try XCTUnwrap(recorder.resumeToken)
    recorder.interrupted(.ended(shouldResume: true))
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .storage)
    XCTAssertNil(recorder.resumeToken)
    XCTAssertTrue(input.requested.isEmpty)
    let entry = try outbox.load(XCTUnwrap(recorder.lastSaved))
    XCTAssertTrue(entry.audio.interrupted)
    XCTAssertEqual(try entry.audio.read(outbox.file(entry.id)).frames, 4_000)
    await recorder.start(box: box, recipient: nil, resuming: token)
    XCTAssertEqual(input.starts, 1)
  }

  @MainActor func testFailedResumeDoesNotRetryOrForgetTheSavedPart() async throws {
    let input = InterruptedInput()
    let recorder = try await recording(input)
    let token = try await request(recorder)
    let first = try XCTUnwrap(recorder.lastSaved)
    input.startupFailure = .input
    await recorder.start(box: box, recipient: nil, resuming: token)
    XCTAssertNil(recorder.resumeToken)
    XCTAssertEqual(recorder.phase, .idle)
    XCTAssertEqual(recorder.problem, .input)
    input.startupFailure = nil
    recorder.interrupted(.ended(shouldResume: true))
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil, resuming: token)
    XCTAssertFalse(input.running)
    XCTAssertEqual(input.requests, 1)
    XCTAssertEqual(input.starts, 2)
    XCTAssertEqual(input.requested, [token])
    XCTAssertEqual(recorder.lastSaved, first)
    XCTAssertEqual(recorder.frames, 4_000)
  }

  @MainActor func testCancellationInsideResumedStartAlwaysClosesTheNewWriter() async throws {
    for handOff in [false, true] {
      let input = InterruptedInput()
      let recorder = try await recording(input)
      let token = try await request(recorder)
      let first = try XCTUnwrap(recorder.lastSaved)
      input.onStart = { [weak recorder] in
        if handOff { recorder?.cancelResume() } else { recorder?.stop() }
      }
      await recorder.start(box: box, recipient: nil, resuming: token)
      try await wait { recorder.phase == .idle }
      XCTAssertNil(recorder.resumeToken)
      XCTAssertEqual(input.starts, 2)
      XCTAssertEqual(input.stops, 2)
      XCTAssertFalse(input.running)
      if !handOff { XCTAssertNil(recorder.problem, "An explicit stop must not trigger an interruption alert") }
      XCTAssertEqual(recorder.lastSaved, first)
      XCTAssertEqual(recorder.frames, 4_000)
      XCTAssertTrue(try box.load(first).audio.interrupted)
    }
  }

  @MainActor func testActivationCrossingDeadlineOrHandOffDoesNotReachEngineStart() async throws {
    for expired in [false, true] {
      let input = InterruptedInput()
      let recorder = try await recording(input)
      let token = try await request(recorder)
      input.activating = { [weak input, weak recorder] in
        if expired { input?.time += .seconds(15) } else { recorder?.cancelResume() }
      }
      input.onStart = { XCTFail("Activation authorization was revoked before engine.start") }
      await recorder.start(box: box, recipient: nil, resuming: token)
      XCTAssertEqual(input.starts, 2)
      XCTAssertEqual(input.stops, 1)
      XCTAssertEqual(input.requests, 1)
      XCTAssertFalse(input.running)
      XCTAssertNil(recorder.resumeToken)
      XCTAssertEqual(recorder.phase, .idle)
      XCTAssertEqual(recorder.problem, .interrupted)
    }
  }

  @MainActor func testExpiryAloneClearsPendingIntentAndPublishesTheInterruption() async throws {
    let input = InterruptedInput()
    // Deliver the single deadline task late, as on wake from suspension.
    input.time = .now - .seconds(16)
    let recorder = try await recording(input)
    var terminal = 0
    recorder.onDeliveryChange = { [weak recorder] in
      if recorder?.phase == .idle, recorder?.resumeToken == nil { terminal += 1 }
    }
    recorder.interrupted(.began)
    XCTAssertNotNil(recorder.resumeToken)
    try await wait { recorder.phase == .idle && recorder.resumeToken == nil }
    XCTAssertEqual(terminal, 1)
    recorder.interrupted(.ended(shouldResume: true))
    XCTAssertTrue(input.requested.isEmpty)
    XCTAssertEqual(recorder.problem, .interrupted)
    XCTAssertFalse(input.running)
  }
}

extension WristInterruptionTests {
  @MainActor private func capturing(_ input: InterruptedInput, in live: WristOutbox,
                                    recipient: Data? = nil) async throws -> WatchCourier {
    let recorder = makeRecorder(input)
    let courier = WatchCourier(recorder: recorder, box: live, session: nil)
    courier.link.isCharging = { false }
    await recorder.start(box: live, recipient: recipient)
    input.send()
    try await wait { recorder.phase == .recording }
    return courier
  }

  @MainActor func testAResumingWatchWithNoSavedSamplesCannotDismissThePhonesOnlyLiveInput() async throws {
    let input = InterruptedInput()
    let courier = try await capturing(input, in: box)
    let recorder = courier.recorder, link = courier.link
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle && link.interrupted }
    guard case .changed(let offer?) = link.answer(.inspect), offer.state == .interrupted,
          case .reserved(let permit) = link.answer(.reserve(offer)) else { return XCTFail() }
    recorder.interrupted(.ended(shouldResume: true))
    try await wait { input.running && recorder.phase == .starting }
    let reply = await RecordingRelay.take(permit).deliver { request in
      XCTAssertEqual(request, .verify(permit))
      return .verified(permit)
    } apply: { message in
      link.answer(message, ready: recorder.phase == .idle || recorder.phase == .recording)
    }
    XCTAssertEqual(reply, .stillInterrupted(offer.revision))
    XCTAssertEqual(link.answer(.take(UUID()), ready: false), .unavailable)
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(link.answer(.take(permit)), .unavailable, "The original permit can never stop a later input")
    XCTAssertFalse(link.onPhone)
    XCTAssertEqual(link.answer(.resolve(permit)), .stillInterrupted(offer.revision))
    link.end()
    XCTAssertEqual(link.answer(.resolve(permit)), .declined)
  }

  @MainActor func testManualResumeAfterHandoffExpiryStillBelongsToTheFirstPhone() async throws {
    for acknowledged in [false, true] {
      let live = box
      let input = InterruptedInput()
      let courier = try await capturing(input, in: live)
      let recorder = courier.recorder
      recorder.interrupted(.unavailable)
      try await wait { recorder.phase == .idle && courier.link.interrupted }
      let prior = try XCTUnwrap(recorder.lastSaved)
      let phone = Curve25519.KeyAgreement.PrivateKey()
      let other = Curve25519.KeyAgreement.PrivateKey()
      guard case .file(let packet) = try live.prepare(for: prior, recipient: phone.publicKey.rawRepresentation,
                                                       retention: 7) else { return XCTFail() }
      let original = try WristTransfer.decode(WristEnvelope.self, from: packet).open(using: phone)
      if acknowledged { XCTAssertTrue(try live.receive(original.receipt(.saved))) }
      // The 90-second dismissal calls end() without stopping the recorder.
      courier.link.end()
      XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
      XCTAssertEqual(recorder.problem, .interrupted)
      XCTAssertNil(recorder.resumeToken)
      courier.press()
      try await wait { input.running }
      input.send()
      try await wait { recorder.phase == .recording }
      courier.press()
      try await wait { recorder.phase == .idle }
      let next = try XCTUnwrap(recorder.lastSaved)
      XCTAssertEqual(try live.load(next).audio.resumedFrom, prior)
      do {
        if case .file(let data) = try live.prepare(for: next, recipient: other.publicKey.rawRepresentation, retention: 7) {
          let leaked = try WristTransfer.decode(WristEnvelope.self, from: data).open(using: other)
          let audio = try leaked.read(live.file(next))
          XCTFail("Replacement phone decrypted \(audio.frames) resumed frames (ACK: \(acknowledged))")
        } else { XCTFail("Expected a changed phone") }
        continue
      } catch WristTransfer.Failure.changedPhone {}
      guard case .file(let data) = try live.prepare(for: next, recipient: phone.publicKey.rawRepresentation,
                                                     retention: 7) else { return XCTFail() }
      let resumed = try WristTransfer.decode(WristEnvelope.self, from: data).open(using: phone)
      XCTAssertEqual(resumed.resumedFrom, prior)
      XCTAssertEqual(try resumed.read(live.file(next)).frames, 4_000)
    }
  }

  @MainActor func testEmptyAutomaticReturnAndFailedTapKeepTheVerifiedPredecessor() async throws {
    let live = box
    let input = InterruptedInput()
    let courier = try await capturing(input, in: live)
    let recorder = courier.recorder
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle && courier.link.interrupted }
    let prior = try XCTUnwrap(recorder.lastSaved)
    let event = try XCTUnwrap(live.load(prior).audio.interruption)
    recorder.interrupted(.ended(shouldResume: true))
    try await wait { input.running }
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.lastSaved, prior)
    XCTAssertEqual(recorder.interruption, event)
    XCTAssertNil(recorder.resumeToken)
    input.startupFailure = .input
    courier.press()
    try await wait { input.starts == 3 && recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .input)
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    input.startupFailure = nil
    courier.press()
    try await wait { input.running }
    input.send()
    try await wait { recorder.phase == .recording }
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(try live.load(XCTUnwrap(recorder.lastSaved)).audio.resumedFrom, prior)
  }

  @MainActor func testUnverifiedResumedCloseCannotReuseThePriorInterruption() async throws {
    var live = box
    let failing = OSAllocatedUnfairLock(initialState: false)
    let write = live.disk.writeMetadata
    live.disk.writeMetadata = { data, url in
      if failing.withLock({ $0 }) { throw CocoaError(.fileWriteOutOfSpace) }
      try write(data, url)
    }
    let input = InterruptedInput()
    let courier = try await capturing(input, in: live)
    let recorder = courier.recorder
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle && courier.link.interrupted }
    let prior = try XCTUnwrap(recorder.lastSaved)
    XCTAssertNotNil(try live.load(prior).audio.interruption)
    recorder.interrupted(.ended(shouldResume: true))
    try await wait { input.running }
    input.send()
    try await wait { recorder.phase == .recording }
    guard case let .changed(current?) = courier.link.answer(.inspect),
          case let .reserved(permit) = courier.link.answer(.reserve(current)) else { return XCTFail() }
    failing.withLock { $0 = true }
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .storage)
    XCTAssertNil(recorder.interruption)
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    XCTAssertEqual(courier.link.answer(.take(permit)), .unavailable)
    await courier.receiveBackground()
    failing.withLock { $0 = false }
    let entries = try live.pending().entries
    XCTAssertEqual(entries.compactMap(\.audio.resumedFrom), [prior])
    XCTAssertEqual(entries.map(\.audio.frames), [4_000, 4_000])
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
  }

  @MainActor func testDeletingAfterExpiryOrExplicitlyCancellingAllowsANewRecordingInOneTap() async throws {
    for deleting in [true, false] {
      let live = box
      let input = InterruptedInput()
      let courier = try await capturing(input, in: live)
      let recorder = courier.recorder
      recorder.interrupted(.began)
      try await wait { recorder.phase == .idle && courier.link.interrupted }
      let prior = try XCTUnwrap(recorder.lastSaved)
      if deleting {
        recorder.interrupted(.ended(shouldResume: false))
        await courier.receiveBackground()
        courier.link.end()
        try courier.removeLocalCopy(prior)
        XCTAssertFalse(FileManager.default.fileExists(atPath: live.folder(prior).path))
      } else {
        XCTAssertNotNil(recorder.resumeToken)
        courier.press()
        XCTAssertTrue(try live.load(prior).audio.interrupted)
      }
      XCTAssertNil(recorder.problem)
      XCTAssertNil(recorder.resumeToken)
      recorder.interrupted(.ended(shouldResume: true))
      XCTAssertFalse(input.running)
      courier.press()
      try await wait { input.starts == 2 }
      XCTAssertTrue(input.running)
      guard input.running else { return }
      input.send()
      try await wait { recorder.phase == .recording }
      courier.press()
      try await wait { recorder.phase == .idle }
      XCTAssertNil(try live.load(XCTUnwrap(recorder.lastSaved)).audio.resumedFrom)
    }
  }

  @MainActor func testInterruptedResumeWithOnlyADrainedTailReplacesTheOldPermitAndRevision() async throws {
    let live = box
    let input = InterruptedInput()
    let courier = try await capturing(input, in: live)
    let recorder = courier.recorder
    var announcements = [WristOffer?]()
    courier.link.announce = { announcements.append($0) }
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle && courier.link.interrupted }
    let prior = try XCTUnwrap(recorder.lastSaved)
    guard case let .changed(first?) = courier.link.answer(.inspect),
          case let .reserved(old) = courier.link.answer(.reserve(first)) else { return XCTFail() }
    XCTAssertEqual(first.revision, try live.load(prior).audio.interruption)
    recorder.interrupted(.ended(shouldResume: true))
    try await wait { input.running }
    input.send(300)
    XCTAssertEqual(recorder.phase, .starting)
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle }
    let tail = try live.load(XCTUnwrap(recorder.lastSaved)).audio
    XCTAssertEqual(tail.resumedFrom, prior)
    XCTAssertEqual(try tail.read(live.file(tail.id)).frames, 300)
    XCTAssertNil(recorder.resumeToken)
    guard case let .changed(second?) = courier.link.answer(.inspect) else { return XCTFail() }
    XCTAssertEqual(second.session, first.session)
    XCTAssertEqual(second.state, .interrupted)
    XCTAssertEqual(second.revision, try XCTUnwrap(tail.interruption))
    XCTAssertNotEqual(second.revision, first.revision)
    XCTAssertEqual(announcements, [first, second])
    XCTAssertEqual(courier.link.answer(.take(old)), .unavailable)
    XCTAssertEqual(courier.link.answer(.reserve(first)), .unavailable)
    guard case let .reserved(current) = courier.link.answer(.reserve(second)) else { return XCTFail() }
    XCTAssertEqual(courier.link.answer(.take(current)), .accepted)
    XCTAssertEqual(input.starts, 2)
  }

  @MainActor func testFailedFirstPacketAfterPublishedCutCannotOfferOrResumeTheOrdinaryFile() async throws {
    var live = box
    let writes = OSAllocatedUnfairLock(initialState: 0)
    let write = live.disk.write
    live.disk.write = { handle, packet in
      let second = writes.withLock { count in count += 1; return count == 2 }
      if second { throw CocoaError(.fileWriteOutOfSpace) }
      try write(handle, packet)
    }
    let input = InterruptedInput()
    input.segmentFrames = 4_000
    let phone = Curve25519.KeyAgreement.PrivateKey()
    let recipient = phone.publicKey.rawRepresentation
    let courier = try await capturing(input, in: live, recipient: recipient)
    let recorder = courier.recorder
    let original = try XCTUnwrap(recorder.active)
    guard case let .changed(active?) = courier.link.answer(.inspect),
          case let .reserved(old) = courier.link.answer(.reserve(active)) else { return XCTFail() }
    // One following frame seals the first file but cannot fill the next packet.
    input.send(1, at: 4_000)
    try await wait { courier.copies.contains { $0.id == original } }
    guard case .file(let data) = try live.prepare(for: original, recipient: recipient, retention: 7, recording: true)
    else { return XCTFail() }
    let published = try WristTransfer.decode(WristEnvelope.self, from: data).open(using: phone)
    XCTAssertFalse(published.interrupted)
    input.send(3_999, at: 4_001)
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .storage)
    XCTAssertEqual(recorder.lastSaved, original)
    XCTAssertNil(recorder.interruption)
    XCTAssertNil(try live.load(original).audio.interruption)
    XCTAssertEqual(try published.read(live.file(original)).frames, 4_000)
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    XCTAssertFalse(courier.link.interrupted)
    XCTAssertEqual(courier.link.answer(.take(old)), .unavailable)
    courier.press()
    try await wait { input.starts == 2 }
    XCTAssertTrue(input.running, "The published ordinary cut cannot be used as a resume source")
    guard input.running else { return }
    input.send()
    try await wait { recorder.phase == .recording }
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertNil(try live.load(XCTUnwrap(recorder.lastSaved)).audio.resumedFrom)
  }
}

#if WRIST_ENDURANCE && targetEnvironment(simulator)
extension WristInterruptionTests {
  /// Accelerated file tests can't exercise the wall-clock watchdog or the
  /// resume lease. Keep the real clock, using synthetic input and storage only.
  @MainActor func testPacedInputSurvivesDimResumeAndRealWindowExpiry() async throws {
    let input = InterruptedInput()
    let recorder = WristRecorder(input: input, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil)
    courier.link.isCharging = { false }
    courier.setActive(true)
    let size = 320 // 20 ms at 16 kHz
    func feed(seconds: Int, dim: Bool) async throws -> Duration {
      let begin = ContinuousClock.now
      var first: Duration?
      for index in 0..<(seconds * 50) {
        try await Task.sleep(until: begin + .milliseconds(20 * (index + 1)), clock: .continuous)
        _ = try XCTUnwrap(input.writer, "Input unexpectedly closed at packet \(index)")
        input.send(size, at: Int64(index * size))
        if first == nil, recorder.phase == .recording { first = .now - begin }
        if dim, index == 50 { courier.setActive(false) }
      }
      return try XCTUnwrap(first)
    }

    courier.press()
    try await wait { input.running }
    let initial = try await feed(seconds: 8, dim: true)
    XCTAssertEqual(recorder.phase, .recording)
    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle && courier.link.interrupted }
    let first = try XCTUnwrap(recorder.lastSaved)
    try await Task.sleep(for: .milliseconds(350))
    recorder.interrupted(.ended(shouldResume: true))
    try await Task.sleep(for: .milliseconds(450))
    XCTAssertFalse(input.running)
    XCTAssertEqual(input.starts, 1)
    let permitted = ContinuousClock.now
    courier.setActive(true)
    try await wait { input.running }
    let reopening = ContinuousClock.now - permitted
    let again = try await feed(seconds: 17, dim: false)
    XCTAssertLessThan(reopening + again, .seconds(6))
    XCTAssertEqual(input.starts, 2)
    XCTAssertEqual(input.requests, 1)

    recorder.interrupted(.began)
    try await wait { recorder.phase == .idle }
    XCTAssertNotNil(recorder.resumeToken)
    let second = try XCTUnwrap(recorder.lastSaved)
    XCTAssertNotEqual(first, second)
    XCTAssertEqual(try box.load(second).audio.resumedFrom, first)
    for (id, seconds) in [(first, 8), (second, 17)] {
      let item = try box.load(id)
      XCTAssertTrue(item.audio.interrupted)
      var actual = Data()
      try item.audio.read(box.file(id)) { actual.append($0) }
      let expected = [Int16](repeating: 4096, count: seconds * WristTransfer.rate)
      XCTAssertTrue(actual == expected.withUnsafeBytes { Data($0) })
    }
    courier.setActive(false)
    try await Task.sleep(for: .milliseconds(15_200))
    XCTAssertNil(recorder.resumeToken)
    recorder.interrupted(.ended(shouldResume: true))
    courier.setActive(true)
    try await Task.sleep(for: .milliseconds(250))
    XCTAssertFalse(input.running)
    XCTAssertEqual(input.starts, 2)
    XCTAssertEqual(try box.pending().entries.count, 2)
    print("[wrist-paced] synthetic=25s initial=\(initial) foregroundToSaved=\(reopening + again) lateStarts=0")
  }
}
#endif
