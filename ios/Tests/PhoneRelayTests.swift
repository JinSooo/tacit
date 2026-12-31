import Foundation
import XCTest
@testable import Tacit

/// The real phone recorder writes synthetic PCM to its own vault. The other
/// end uses the production watch protocol with a deterministic in-memory link.
@MainActor private final class WatchPeer {
  var source = WristHandoff()
  var receives = [RecordingRelay]()
  var delay: Duration = .zero
  var losesConfirmation = false
  var postCommitReads = true
  var restartBeforeCommit = false
  var loseRequest = false
  var available = true
  var didTake = false
  weak var phone: PhoneRelay?
  var loseVerification = false
  var loseResult = false
  var verified = false

  func request(_ message: RecordingRelay) async -> RecordingRelay? {
    // Encode and decode in each direction, just as WCSession does.
    let request = RecordingRelay.read(message.packet)
    receives.append(request)
    guard available else { return .unavailable }
    if case .take = request, loseRequest { return nil }
    if case .take = request, restartBeforeCommit { source.started(charging: false) }
    if didTake, !postCommitReads { return nil }
    let response = await request.deliver { question in
      guard let phone else { return nil }
      let proof = RecordingRelay.read(phone.answer(RecordingRelay.read(question.packet)).packet)
      if case .verified = proof { verified = true }
      return loseVerification ? nil : proof
    } apply: { source.answer($0) }
    if response == .accepted { didTake = true }
    if case .take = request, loseResult { return nil }
    if delay > .zero { try? await Task.sleep(for: delay) }
    if case .take = request, response == .accepted && losesConfirmation { return nil }
    return RecordingRelay.read(response.packet)
  }
}

@MainActor final class PhoneRelayTests: XCTestCase {
  func testResumeRequiresCurrentActionForegroundAndUnexpiredEventExactlyOnce() throws {
    let now = ContinuousClock.now
    let id = UUID()
    var alert = RecordingAlert(id, offersResume: true, now: now)
    alert.receive(id: alert.identifier, action: "default")
    alert.receive(id: "old", action: RecordingAlert.action)
    XCTAssertNil(alert.consume(active: true))
    alert.receive(id: alert.identifier, action: RecordingAlert.action)
    XCTAssertNil(alert.consume(active: false))
    XCTAssertEqual(alert.consume(active: true), id)
    alert.receive(id: alert.identifier, action: RecordingAlert.action)
    XCTAssertNil(alert.consume(active: true))
    var expired = RecordingAlert(id, offersResume: true, now: now)
    expired.receive(id: expired.identifier, action: RecordingAlert.action, now: now + .seconds(88))
    XCTAssertNil(expired.consume(active: true, now: now + .seconds(90)))
    var failure = RecordingAlert(id, offersResume: false)
    failure.receive(id: failure.identifier, action: RecordingAlert.action)
    XCTAssertNil(failure.consume(active: true))
  }

  private func setupPeer() async throws -> (PhoneAudioFixture, WatchPeer, WristOffer) {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    let peer = WatchPeer()
    peer.phone = f.phone.relay
    peer.source.started(charging: false)
    f.phone.relay.unlocked = { true }
    f.phone.relay.exchange = { await peer.request($0) }
    f.phone.relay.setActive(true)
    try await f.until { f.phone.relay.offer != nil }
    return (f, peer, try XCTUnwrap(f.phone.relay.offer))
  }

  func testReservationExpiresOrBecomesInvalidAndCanOnlyReleaseItsRecording() throws {
    let time = ContinuousClock.now
    var source = WristHandoff()
    source.started(charging: false)
    let first = try XCTUnwrap(source.offer)
    guard case let .reserved(old) = source.answer(.reserve(first), now: time) else { return XCTFail() }
    XCTAssertEqual(source.answer(.take(old), now: time + .seconds(12)), .unavailable)
    XCTAssertEqual(source.offer, first)
    guard case let .reserved(next) = source.answer(.reserve(first)) else { return XCTFail() }
    source.update(.charging)
    XCTAssertEqual(source.answer(.take(next)), .unavailable)
    XCTAssertEqual(source.answer(.reserve(first)), .unavailable)
    let charging = try XCTUnwrap(source.offer)
    guard case let .reserved(valid) = source.answer(.reserve(charging)) else { return XCTFail() }
    XCTAssertEqual(source.answer(.take(valid)), .accepted)
    XCTAssertEqual(source.answer(.take(valid)), .accepted)
    XCTAssertNil(source.offer)
    source.started(charging: false)
    XCTAssertEqual(source.offer?.returningFrom, first.session)
    XCTAssertEqual(source.answer(.take(valid)), .unavailable)
    source.update(.interrupted, now: time)
    let expired = try XCTUnwrap(source.offer)
    XCTAssertEqual(source.answer(.reserve(expired), now: time + .seconds(91)), .unavailable)
    XCTAssertNil(source.offer)
    XCTAssertEqual(RecordingRelay.read(Data(repeating: 1, count: 5_000)), .unavailable)
    XCTAssertEqual(RecordingRelay.read(Data()), .unavailable)
  }

  func testFirstDurablePhoneSamplesThenStopWatchAndReturnOnNewWatchCapture() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.take(source)
    try await f.until { f.audio.running }
    XCTAssertFalse(peer.didTake)
    XCTAssertEqual(peer.source.offer, source)
    XCTAssertFalse(f.preferences.bool(forKey: "recordingEnabled"))
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone }
    XCTAssertTrue(peer.didTake)
    XCTAssertFalse(try f.takes().isEmpty)
    XCTAssertEqual(f.phone.status, .recording)
    XCTAssertFalse(f.preferences.bool(forKey: "recordingEnabled"))
    peer.source.started(charging: false)
    relay.changed(peer.source.offer)
    try await f.until { !f.audio.running }
    XCTAssertFalse(f.phone.enabled)
    XCTAssertEqual(relay.offer, peer.source.offer)
    XCTAssertEqual(f.audio.activations, 1)
  }

  func testNewWatchTapAndLateReceiptNeverStopAnIndependentPhoneSession() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.take(source)
    try await f.until { f.audio.running }
    peer.delay = .milliseconds(90)
    try f.audio.feed(0..<5)
    try await f.until { peer.didTake }
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    f.phone.setRecording(true)
    try await f.until { f.audio.activations == 2 }
    peer.source.started(charging: false)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer == peer.source.offer }
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(relay.phase, .idle)
    f.phone.setRecording(false)
  }

  func testRevocationBeatsEitherAReservationReplyOrTheFirstSample() async throws {
    for opened in [false, true] {
      let (f, peer, source) = try await setupPeer()
      let relay = f.phone.relay
      var release = false
      relay.exchange = { message in
        let result = await peer.request(message)
        if case .reserve = message, !opened {
          while !release && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(10)) }
        }
        if case .inspect = message { try? await Task.sleep(for: .milliseconds(250)) }
        return result
      }
      relay.take(source)
      try await f.until { opened ? f.audio.running : peer.receives.contains(.reserve(source)) }
      peer.source.stopped()
      relay.changed(nil)
      release = true
      try await Task.sleep(for: .milliseconds(100))
      XCTAssertEqual(f.audio.activations, opened ? 1 : 0)
      XCTAssertFalse(f.audio.running)
      XCTAssertEqual(relay.phase, .idle)
      XCTAssertTrue(try f.takes().isEmpty)
      XCTAssertFalse(peer.didTake)
      f.phone.setRecording(false)
    }
  }

  func testReadDetectingAChangedSourceCancelsBeforeWritingPhoneAudio() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.take(source)
    try await f.until { f.audio.running }
    peer.source.started(charging: false)
    relay.refresh()
    try await f.until { relay.offer == peer.source.offer }
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(relay.phase, .idle)
    XCTAssertTrue(try f.takes().isEmpty)
    f.phone.setRecording(false)
  }

  func testUnresolvedAfterWatchRestartCannotStopTheOnlyRemainingMic() async throws {
    let (f, peer, source) = try await setupPeer()
    peer.losesConfirmation = true
    peer.postCommitReads = false
    let relay = f.phone.relay
    relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .unconfirmed }
    XCTAssertTrue(peer.didTake)
    peer.source = WristHandoff()
    peer.postCommitReads = true
    relay.refresh()
    try await Task.sleep(for: .milliseconds(100))
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(relay.phase, .unconfirmed)
    XCTAssertNil(f.phone.error)
    f.phone.setRecording(false)
    XCTAssertFalse(f.audio.running)
  }

  func testStoppingWhileUnconfirmedDoesNotRestoreTheStaleWatchOffer() async throws {
    let (f, peer, source) = try await setupPeer()
    peer.losesConfirmation = true
    peer.postCommitReads = false
    let relay = f.phone.relay
    relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .unconfirmed }
    XCTAssertTrue(peer.didTake)
    f.phone.setRecording(false)
    XCTAssertFalse(f.audio.running)
    XCTAssertNil(relay.offer)
    XCTAssertTrue(relay.needsWatchCheck)
    XCTAssertEqual(relay.phase, .idle)
    peer.postCommitReads = true
    relay.refresh()
    try await Task.sleep(for: .milliseconds(120))
    XCTAssertNil(relay.offer)
    XCTAssertFalse(relay.needsWatchCheck)
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(f.audio.activations, 1)
  }

  func testResolveRemembersBothOutcomesWithoutRedeemingAnOldPermitTwice() throws {
    var watch = WristHandoff()
    watch.started(charging: false)
    let first = try XCTUnwrap(watch.offer)
    guard case let .reserved(pending) = watch.answer(.reserve(first)) else { return XCTFail() }
    watch.update(.charging)
    XCTAssertEqual(watch.answer(.resolve(pending)), .declined)
    XCTAssertEqual(watch.answer(.resolve(pending)), .declined)
    XCTAssertEqual(watch.answer(.take(pending)), .unavailable)
    let next = try XCTUnwrap(watch.offer)
    guard case let .reserved(used) = watch.answer(.reserve(next)) else { return XCTFail() }
    XCTAssertEqual(watch.answer(.take(used)), .accepted)
    watch.started(charging: false)
    let returned = try XCTUnwrap(watch.offer)
    XCTAssertEqual(watch.answer(.resolve(used)), .accepted)
    XCTAssertEqual(watch.answer(.take(used)), .unavailable)
    XCTAssertEqual(watch.answer(.resolve(UUID())), .unavailable)
    XCTAssertEqual(watch.offer, returned)
  }

  func testRecoveryWindowCanBeCancelledWithoutStartingEitherMicrophone() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed != nil }
    peer.source.update(.interrupted)
    relay.changed(peer.source.offer)
    try await f.until { relay.awaitingRecovery }
    let paused = try XCTUnwrap(relay.offer)
    XCTAssertFalse(relay.canContinueOnPhone(paused))
    relay.cancel()
    XCTAssertFalse(relay.awaitingRecovery)
    XCTAssertNil(relay.armed)
    XCTAssertEqual(relay.offer?.state, .interrupted)
    XCTAssertTrue(relay.canContinueOnPhone(paused))
    relay.refresh()
    try await Task.sleep(for: .milliseconds(120))
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertFalse(peer.didTake)
  }

  func testContinueOnPhoneRequiresTheCurrentInterruptionAndStartsJustOnce() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    XCTAssertFalse(relay.canContinueOnPhone(source))
    peer.source.update(.interrupted)
    let old = try XCTUnwrap(peer.source.offer)
    relay.changed(old)
    try await f.until { relay.canContinueOnPhone(old) }
    relay.setActive(false, background: true)
    XCTAssertFalse(relay.canContinueOnPhone(old))
    relay.take(old)
    relay.setActive(true)
    XCTAssertFalse(relay.canContinueOnPhone(old))
    relay.take(old)
    try await f.until { relay.canContinueOnPhone(old) }
    relay.unlocked = { false }
    XCTAssertFalse(relay.canContinueOnPhone(old))
    relay.take(old)
    relay.unlocked = { true }
    peer.source.update(.recording)
    peer.source.update(.interrupted)
    let current = try XCTUnwrap(peer.source.offer)
    relay.changed(current)
    relay.take(old)
    try await f.until { relay.canContinueOnPhone(current) }
    relay.take(old)
    XCTAssertFalse(peer.receives.contains(.reserve(old)))
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertNil(relay.armed)
    relay.take(current)
    XCTAssertEqual(relay.phase, .checking(armOnly: false))
    XCTAssertFalse(relay.canContinueOnPhone(current))
    relay.take(current)
    try await f.until { f.audio.running }
    XCTAssertEqual(peer.receives.filter { $0 == .reserve(current) }.count, 1)
    XCTAssertFalse(peer.didTake)
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone }
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertTrue(peer.didTake)
    f.phone.setRecording(false)
  }

  func testAnUnarmedWatchIsUnknownUntilReadAndAStopCanBeatTheTap() async throws {
    let (f, peer, _) = try await setupPeer()
    let relay = f.phone.relay
    peer.source.update(.interrupted)
    let paused = try XCTUnwrap(peer.source.offer)
    relay.changed(paused)
    try await f.until { relay.canContinueOnPhone(paused) }
    peer.available = false
    relay.refresh()
    try await f.until { relay.needsWatchCheck }
    XCTAssertNil(relay.offer)
    XCTAssertNil(relay.liveWatchState)
    relay.take(paused)
    XCTAssertFalse(peer.receives.contains(.reserve(paused)))
    peer.available = true
    relay.refresh()
    try await f.until { relay.canContinueOnPhone(paused) }
    XCTAssertFalse(relay.needsWatchCheck)
    relay.disconnected()
    XCTAssertTrue(relay.needsWatchCheck)
    XCTAssertFalse(relay.canContinueOnPhone(paused))
    relay.refresh()
    try await f.until { relay.canContinueOnPhone(paused) }
    // The watch stopped, but its push has not reached the phone yet.
    peer.source.stopped()
    relay.take(paused)
    try await f.until { relay.phase == .idle && relay.offer == nil }
    XCTAssertTrue(peer.receives.contains(.reserve(paused)))
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertFalse(relay.needsWatchCheck)
    XCTAssertNotNil(f.phone.error)
  }

  func testLostLiveReadRechecksTheSameForegroundEventOnce() async throws {
    for state in [WristOffer.State.interrupted, .charging] {
      let (f, peer, source) = try await setupPeer()
      let relay = f.phone.relay
      relay.arm(source)
      try await f.until { relay.armed == source.session }
      peer.source.update(state)
      let event = try XCTUnwrap(peer.source.offer)
      var reads = 0
      relay.exchange = { message in
        let result = await peer.request(message)
        if message == .inspect {
          reads += 1
          if reads == 1 { return nil }
        }
        return result
      }
      relay.changed(event)
      try await f.until(timeout: .seconds(2)) { relay.awaitingRecovery || f.audio.running }
      XCTAssertEqual(reads, 2)
      XCTAssertEqual(relay.offer, event)
      XCTAssertEqual(relay.awaitingRecovery, state == .interrupted)
      XCTAssertEqual(f.audio.activations, state == .charging ? 1 : 0)
      XCTAssertFalse(peer.didTake)
      f.phone.setRecording(false)
    }
  }

  func testLostResolutionRechecksThePermitWithoutAnotherTakeOrStart() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    peer.losesConfirmation = true
    var resolutions = [UUID]()
    relay.exchange = { message in
      let result = await peer.request(message)
      if case let .resolve(permit) = message {
        resolutions.append(permit)
        if resolutions.count == 1 { return nil }
      }
      return result
    }
    relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .unconfirmed && resolutions.count == 1 }
    XCTAssertTrue(peer.didTake)
    XCTAssertTrue(f.audio.running)
    try await f.until(timeout: .seconds(2)) { relay.phase == .phone }
    XCTAssertEqual(resolutions.count, 2)
    XCTAssertEqual(Set(resolutions).count, 1)
    XCTAssertEqual(peer.receives.filter { if case .take = $0 { true } else { false } }.count, 1)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertTrue(f.audio.running)
    f.phone.setRecording(false)
  }

  func testDelayedRecheckNeverOverridesRevocationOrANewerRead() async throws {
    enum Change: CaseIterable { case cancel, background, disconnect, lock, reset, stop, replace, denied }
    for change in Change.allCases {
      let (f, peer, source) = try await setupPeer()
      let relay = f.phone.relay
      relay.arm(source)
      try await f.until { relay.armed == source.session }
      peer.source.update(.charging)
      let charging = try XCTUnwrap(peer.source.offer)
      var reads = 0
      var held: CheckedContinuation<Void, Never>?
      var returned = false
      relay.exchange = { message in
        let result = await peer.request(message)
        if message == .inspect {
          reads += 1
          if reads == 1 { return nil }
          if reads == 2 {
            await withCheckedContinuation { held = $0 }
            returned = true
          }
        }
        return result
      }
      relay.changed(charging)
      try await f.until { held != nil }
      XCTAssertNil(relay.liveWatchState)
      XCTAssertNil(relay.offer, "The old watch input must not be shown as live during a failed read")
      XCTAssertTrue(relay.checkingWatchStatus)
      XCTAssertEqual(relay.armed, source.session)
      switch change {
      case .cancel: relay.cancel()
      case .background:
        relay.setActive(false, background: true)
        relay.setActive(true)
      case .disconnect:
        relay.disconnected()
        relay.refresh()
      case .lock: relay.unlocked = { false }
      case .reset: f.mic.receive(.reset)
      case .stop:
        peer.source.stopped()
        relay.changed(nil)
      case .replace:
        peer.source.started(charging: false)
        relay.changed(peer.source.offer)
      case .denied: f.audio.permission = .denied
      }
      held?.resume()
      held = nil
      try await f.until { returned && relay.phase == .idle }
      if change == .lock { relay.unlocked = { true }; relay.refresh() }
      if change == .stop || change == .replace { try await f.until { relay.armed == nil } }
      if change == .background || change == .disconnect || change == .lock {
        try await f.until { relay.offer == charging }
      }
      XCTAssertEqual(f.audio.activations, 0, String(describing: change))
      XCTAssertFalse(peer.didTake)
      XCTAssertFalse(relay.awaitingRecovery)
      if change != .denied { XCTAssertFalse(peer.receives.contains(.reserve(charging))) }
      f.phone.setRecording(false)
    }
  }

  func testRepeatedHintDoesNotExtendTheOriginalDeadline() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    peer.source.update(.charging)
    let event = try XCTUnwrap(peer.source.offer)
    var reads = 0
    relay.exchange = { message in
      let result = await peer.request(message)
      if message == .inspect {
        reads += 1
        try? await Task.sleep(for: .seconds(2))
        if reads == 1 { return nil }
      }
      return result
    }
    relay.changed(event)
    try await f.until { reads == 2 }
    relay.changed(event)
    try await f.until { relay.offer == event }
    XCTAssertEqual(reads, 2)
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertEqual(relay.phase, .idle)
    XCTAssertFalse(peer.receives.contains(.reserve(event)))
    relay.cancel()
  }

  func testLostReconnectReadRestoresOnlyStatusAndPersistentLossStopsRetrying() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    relay.disconnected()
    peer.source.update(.charging)
    let event = try XCTUnwrap(peer.source.offer)
    var reads = 0
    relay.exchange = { message in
      let result = await peer.request(message)
      if message == .inspect {
        reads += 1
        if reads != 2 { return nil }
      }
      return result
    }
    relay.refresh()
    try await f.until { relay.offer == event }
    XCTAssertEqual(reads, 2)
    XCTAssertEqual(relay.armed, source.session)
    relay.changed(event)
    // The stale offer disappears on the first failure. Count from the end
    // of the second read so a third scheduled read cannot hide in the wait.
    try await f.until { reads == 4 && relay.offer == nil && !relay.checkingWatchStatus }
    try await Task.sleep(for: .milliseconds(450))
    XCTAssertEqual(reads, 4)
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertFalse(peer.didTake)
    relay.cancel()
  }

  func testDelayedResolutionCannotStopANewIndependentPhoneRecording() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    peer.loseRequest = true
    var queries = 0
    var held: CheckedContinuation<Void, Never>?
    var returned = false
    relay.exchange = { message in
      let result = await peer.request(message)
      if case .resolve = message {
        queries += 1
        if queries == 1 { return nil }
        if queries == 2 {
          XCTAssertEqual(result, .declined)
          await withCheckedContinuation { held = $0 }
          returned = true
        }
      }
      return result
    }
    relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { held != nil }
    XCTAssertEqual(relay.phase, .unconfirmed)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    f.phone.setRecording(true)
    try await f.until { f.audio.activations == 2 }
    held?.resume()
    held = nil
    try await f.until { returned }
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(relay.phase, .idle)
    XCTAssertNil(f.phone.error)
    XCTAssertFalse(peer.didTake)
    f.phone.setRecording(false)
  }

  func testAChargingHintBeforeTheFirstReconnectReadCannotTriggerRecording() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    relay.disconnected()
    peer.source.update(.charging)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer == peer.source.offer }
    try await Task.sleep(for: .milliseconds(120))
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertEqual(relay.armed, source.session)
    XCTAssertEqual(relay.phase, .idle)
    f.phone.setRecording(false)
  }

  func testMissingReplyKeepsPhoneRecordingButNeverPromisesAStop() async throws {
    let (f, peer, source) = try await setupPeer()
    peer.losesConfirmation = true
    peer.postCommitReads = false
    f.phone.relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { f.phone.relay.phase == .unconfirmed }
    XCTAssertTrue(f.audio.running)
    XCTAssertTrue(peer.didTake)
    peer.postCommitReads = true
    f.phone.relay.refresh()
    try await f.until { f.phone.relay.phase == .phone }
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertEqual(peer.receives.filter { if case .take = $0 { true } else { false } }.count, 1)
    f.phone.setRecording(false)
    XCTAssertEqual(f.phone.relay.phase, .idle)
  }

  func testUnreachableBeforeDispatchCancelsTheTentativeMicWithoutWaitingForReconnection() async throws {
    let (f, peer, source) = try await setupPeer()
    f.phone.relay.take(source)
    try await f.until { f.audio.running }
    peer.available = false
    try f.audio.feed(0..<4)
    try await f.until { !f.audio.running }
    XCTAssertFalse(peer.didTake)
    XCTAssertEqual(f.phone.relay.phase, .idle)
    XCTAssertEqual(peer.source.offer, source)
    XCTAssertFalse(f.phone.enabled)
    XCTAssertNotNil(f.phone.error)
  }

  func testDisconnectionAtFirstDurableSampleKeepsOnlyAnInterruptedWatchHandoff() async throws {
    enum Change: CaseIterable { case disconnected, expired, stopped, liveWatch, locked, unpaired, beforeSave }
    for change in Change.allCases {
      let (f, peer, _) = try await setupPeer()
      let relay = f.phone.relay
      if change != .liveWatch { peer.source.update(.interrupted) }
      let source = try XCTUnwrap(peer.source.offer)
      relay.changed(source)
      try await f.until { relay.offer == source }
      relay.take(source)
      try await f.until { f.audio.running }
      let changed = f.mic.changed
      var delivered = false
      f.mic.changed = { status, wanted, playback in
        changed?(status, wanted, playback)
        guard status == .recording, !delivered else { return }
        delivered = true
        XCTAssertEqual(relay.phase, .starting)
        if change == .expired || change == .stopped {
          if change == .expired { peer.source.expireInterruption() }
          else { peer.source.stopped() }
          relay.changed(nil)
          return
        }
        peer.available = false
        if change == .locked { relay.unlocked = { false } }
        if change == .unpaired { relay.unavailable() } else { relay.disconnected() }
      }
      if change == .beforeSave {
        relay.disconnected()
      } else {
        try f.audio.feed(0..<5)
        try await f.until { delivered }
      }
      try await f.until { relay.phase != .starting }
      f.mic.changed = changed
      if change == .expired || change == .stopped {
        try await f.until { peer.receives.contains { if case .resolve = $0 { true } else { false } } }
      }
      let keep = change == .disconnected || change == .expired
      XCTAssertEqual(f.audio.running, keep, String(describing: change))
      XCTAssertEqual(relay.phase, keep ? .unconfirmed : .idle)
      XCTAssertNil(relay.liveWatchState)
      XCTAssertFalse(peer.receives.contains { if case .take = $0 { true } else { false } })
      if f.audio.running {
        let before = try XCTUnwrap(f.mic.savedThrough)
        try f.audio.feed(5..<15)
        try await f.until { (f.mic.savedThrough ?? .distantPast) > before }
        if change == .disconnected {
          peer.available = true
          relay.refresh()
          try await f.until { relay.liveWatchState == .interrupted }
        }
        XCTAssertTrue(f.audio.running)
        XCTAssertEqual(f.audio.activations, 1)
        XCTAssertFalse(peer.didTake)
      }
      XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
      f.phone.setRecording(false)
      XCTAssertFalse(f.audio.running)
    }
  }

  func testResolvingALostReplyAcrossNaturalExpiryCannotStopTheOnlyRecorder() async throws {
    let (f, peer, _) = try await setupPeer()
    let relay = f.phone.relay
    let time = ContinuousClock.now
    peer.source.update(.interrupted, now: time)
    let source = try XCTUnwrap(peer.source.offer)
    relay.changed(source)
    try await f.until { relay.offer == source }
    var replies = [RecordingRelay]()
    relay.exchange = { message in
      switch message {
      case .reserve: return peer.source.answer(message, now: time + .seconds(87))
      case .take: return nil
      case .resolve:
        let result = peer.source.answer(message, now: time + .milliseconds(replies.isEmpty ? 89_900 : 90_200))
        replies.append(result)
        return replies.count == 1 ? nil : result
      default: return await peer.request(message)
      }
    }
    relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { replies.count >= 2 }
    XCTAssertEqual(replies, [.stillInterrupted(source.revision), .stillInterrupted(source.revision)])
    XCTAssertNil(peer.source.offer)
    XCTAssertEqual(relay.phase, .unconfirmed)
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    f.phone.setRecording(false)
  }

  func testFirstResolutionAfterExpiryCannotRedeemOrSurviveExplicitRevocation() throws {
    let time = ContinuousClock.now
    var source = WristHandoff()
    source.started(charging: false)
    source.update(.interrupted, now: time)
    let event = try XCTUnwrap(source.offer)
    guard case let .reserved(permit) = source.answer(.reserve(event), now: time + .seconds(88)) else { return XCTFail() }
    let late = time + .seconds(91)
    XCTAssertEqual(source.answer(.inspect, now: late), .changed(nil))
    XCTAssertEqual(source.answer(.reserve(event), now: late), .unavailable)
    XCTAssertEqual(source.answer(.take(permit), now: late), .unavailable)
    XCTAssertEqual(source.answer(.resolve(permit), now: late), .stillInterrupted(event.revision))
    XCTAssertEqual(source.answer(.resolve(UUID()), now: late), .unavailable)
    var restarted = source
    restarted.started(charging: false)
    XCTAssertEqual(restarted.answer(.resolve(permit)), .declined)
    source.stopped()
    XCTAssertEqual(source.answer(.resolve(permit)), .declined)
  }

  func testUnreachableDuringAnInterruptionKeepsTheOnlyDurableInput() async throws {
    let (f, peer, _) = try await setupPeer()
    let relay = f.phone.relay
    peer.source.update(.interrupted)
    let paused = try XCTUnwrap(peer.source.offer)
    relay.changed(paused)
    try await f.until { relay.offer == paused }
    relay.take(paused)
    try await f.until { f.audio.running }
    peer.available = false
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .unconfirmed || relay.phase == .idle }
    XCTAssertEqual(relay.phase, .unconfirmed)
    XCTAssertTrue(f.audio.running)
    XCTAssertFalse(peer.didTake)
    XCTAssertEqual(peer.source.offer, paused)
    XCTAssertNil(relay.liveWatchState)
    XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    guard f.audio.running else { return }
    try await f.until { peer.receives.contains { if case .resolve = $0 { true } else { false } } }
    let firstQuery = try XCTUnwrap(peer.receives.last)
    peer.available = true
    try await f.until { peer.receives.last == .inspect && relay.liveWatchState == .interrupted }
    XCTAssertEqual(peer.receives.filter { $0 == firstQuery }.count, 2)
    XCTAssertEqual(peer.receives.filter { if case .take = $0 { true } else { false } }.count, 1)
    peer.source.update(.recording)
    relay.changed(peer.source.offer)
    try await f.until { relay.liveWatchState == .recording }
    XCTAssertEqual(relay.phase, .unconfirmed)
    relay.disconnected()
    XCTAssertNil(relay.liveWatchState)
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    f.phone.setRecording(false)
  }

  func testLostRequestWithLiveWatchClosesTheProvisionalPhoneAndRetiresThePermit() async throws {
    let (f, peer, source) = try await setupPeer()
    peer.loseRequest = true
    let relay = f.phone.relay
    relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<4)
    try await f.until { peer.receives.contains { if case .take = $0 { true } else { false } } }
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertFalse(f.audio.running)
    XCTAssertFalse(peer.didTake)
    XCTAssertEqual(relay.phase, .idle)
    XCTAssertEqual(peer.source.offer, source)
    XCTAssertNotNil(f.phone.error)
    // A request that arrives very late must not stop the remaining watch.
    let late = try XCTUnwrap(peer.receives.first { if case .take = $0 { true } else { false } })
    XCTAssertEqual(peer.source.answer(late), .unavailable)
    f.phone.setRecording(false)
  }

  func testLeavingDuringLiveReservationCannotOpenMicOnReturn() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    peer.delay = .milliseconds(80)
    relay.take(source)
    try await f.until { peer.receives.contains(.reserve(source)) }
    relay.setActive(false)
    relay.setActive(true)
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertFalse(peer.didTake)
    XCTAssertEqual(relay.phase, .idle)
    f.phone.setRecording(false)
  }

  func testGrantArrivingBeforeSceneReactivatesIsNotLostButBackgroundCancelsIt() async throws {
    for reallyLeft in [false, true] {
      var sheet: CheckedContinuation<Bool, Never>?
      let f = try PhoneAudioFixture(self, wanted: false)
      f.audio.permissionDecision = { [weak audio = f.audio] in
        let allowed = await withCheckedContinuation { sheet = $0 }
        if allowed { audio?.permission = .granted }
        return allowed
      }
      f.audio.permission = .undetermined
      await f.phone.loadLocalRecords()
      let relay = f.phone.relay
      let peer = WatchPeer()
      peer.source.started(charging: false)
      relay.unlocked = { true }
      peer.phone = relay
      relay.exchange = { await peer.request($0) }
      relay.setActive(true)
      try await f.until { relay.offer != nil }
      relay.take(try XCTUnwrap(relay.offer))
      try await f.until { sheet != nil }
      relay.setActive(false)
      if reallyLeft { relay.setActive(false, background: true) }
      sheet?.resume(returning: true)
      sheet = nil
      try await Task.sleep(for: .milliseconds(80))
      XCTAssertEqual(f.audio.activations, 0)
      relay.setActive(true)
      try await f.until(timeout: .seconds(1)) { reallyLeft ? relay.phase == .idle : f.audio.running }
      XCTAssertEqual(f.audio.activations, reallyLeft ? 0 : 1)
      XCTAssertFalse(peer.didTake)
      f.phone.setRecording(false)
    }
  }

  func testRecoveryReturnsToTheSameWatchBeforeAutoHandoffDeadline() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    peer.source.update(.interrupted)
    let interruption = peer.source.offer
    relay.changed(interruption)
    try await f.until { relay.offer == interruption }
    peer.source.update(.recording)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer == peer.source.offer }
    try await Task.sleep(for: .milliseconds(7100))
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertEqual(relay.armed, source.session)
    XCTAssertFalse(peer.didTake)
    // A delayed packet from the old pause is never consent for another one.
    relay.changed(interruption)
    try await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(relay.offer, peer.source.offer)
    relay.cancel()
  }

  func testPersistentInterruptionCanUseOnlyTheAuthorizedForegroundPhone() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed != nil }
    let start = ContinuousClock.now
    peer.source.update(.interrupted)
    relay.changed(peer.source.offer)
    try await f.until(timeout: .seconds(10)) { f.audio.running }
    XCTAssertGreaterThanOrEqual(start.duration(to: .now), .seconds(7))
    XCTAssertFalse(peer.didTake)
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone }
    XCTAssertTrue(peer.didTake)
    f.phone.setRecording(false)
  }

  func testRecoveringOnAnOldChargerRequiresANewEdge() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    relay.setActive(false, background: true)
    peer.source.update(.charging)
    peer.source.update(.interrupted)
    relay.setActive(true)
    try await f.until { relay.offer?.state == .interrupted }
    peer.source.update(.charging)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer == peer.source.offer }
    try await Task.sleep(for: .milliseconds(100))
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertEqual(relay.phase, .idle)
    XCTAssertEqual(relay.armed, source.session)
    guard !f.audio.running else { f.phone.setRecording(false); return }
    peer.source.update(.recording)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer?.state == .recording }
    peer.source.update(.charging)
    relay.changed(peer.source.offer)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone }
    XCTAssertEqual(f.audio.activations, 1)
    f.phone.setRecording(false)
  }

  func testInFlightCommitRechecksThePhoneAfterUserStopOrAudioInterruption() async throws {
    for stop in ["user", "interruption", "still live"] {
      let (f, peer, source) = try await setupPeer()
      let relay = f.phone.relay
      var held: CheckedContinuation<Void, Never>?
      var delivered = false
      relay.exchange = { message in
        if case .resolve = message, !delivered { return nil }
        if case .take = message {
          // The OS can deliver a packet even after Swift task cancellation.
          await withCheckedContinuation { held = $0 }
          let result = await peer.request(message)
          delivered = true
          return result
        }
        return await peer.request(message)
      }
      relay.take(source)
      try await f.until { f.audio.running }
      try f.audio.feed(0..<5)
      try await f.until { held != nil }
      XCTAssertEqual(relay.phase, .confirming)
      XCTAssertFalse(peer.didTake)
      if stop == "user" { f.phone.setRecording(false) }
      if stop == "interruption" { f.mic.receive(.interrupted); f.mic.receive(.ended(resume: false)) }
      XCTAssertEqual(f.audio.running, stop == "still live", stop)
      held?.resume()
      held = nil
      try await f.until { delivered }
      XCTAssertEqual(peer.didTake, stop == "still live", stop)
      XCTAssertEqual(peer.source.offer, stop == "still live" ? nil : source, stop)
      XCTAssertEqual(relay.phase, stop == "still live" ? .phone : .idle, stop)
      f.phone.setRecording(false)
    }
  }

  func testRouteChangeBeforeFirstCheckpointCannotSubstituteAnotherOnset() async throws {
    let (f, peer, _) = try await setupPeer()
    let relay = f.phone.relay
    peer.source.update(.interrupted)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer == peer.source.offer }
    let interrupted = try XCTUnwrap(relay.offer)
    relay.take(interrupted)
    try await f.until { f.audio.running }
    let first = try XCTUnwrap(f.mic.activeRun)
    try f.audio.feed(0..<2)
    f.mic.receive(.route(.oldDeviceUnavailable))
    await f.mic.waitForSave()
    XCTAssertNotEqual(first, f.mic.activeRun)
    XCTAssertEqual(try f.takes().first?.run, first)
    if f.audio.running { try f.audio.feed(0..<5) }
    try await f.until { relay.phase != .starting && relay.phase != .confirming }
    XCTAssertFalse(peer.didTake)
    XCTAssertEqual(peer.source.offer, interrupted)
    XCTAssertFalse(f.audio.running)
    XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    XCTAssertTrue(try f.takes().contains { $0.run == first && $0.audio.seconds == 0.5 })
    f.phone.setRecording(false)
  }

  func testPhoneOnlyVouchesForTheCurrentUnlockedLiveInput() async throws {
    enum Change: CaseIterable { case background, lock, route, engine, speaker, permission, badPacket, none }
    for change in Change.allCases {
      let (f, peer, source) = try await setupPeer()
      let relay = f.phone.relay
      var held: CheckedContinuation<Void, Never>?
      var sent: UUID?
      relay.exchange = { message in
        if case let .take(token) = message {
          sent = token
          await withCheckedContinuation { held = $0 }
        }
        return await peer.request(message)
      }
      relay.take(source)
      try await f.until { f.audio.running }
      try f.audio.feed(0..<5)
      try await f.until { held != nil }
      let token = try XCTUnwrap(sent)
      XCTAssertEqual(relay.answer(.verify(UUID())), .declined)
      XCTAssertEqual(relay.answer(.inspect), .declined)
      XCTAssertEqual(relay.answer(.verify(token)), .verified(token))
      switch change {
      case .background: relay.setActive(false, background: true)
      case .lock: relay.unlocked = { false }
      case .route: f.audio.routeChanged = true
      case .engine: f.audio.running = false
      case .speaker: f.audio.playingOutLoud = true
      case .permission: f.audio.permission = .denied
      case .badPacket:
        // Reject the callback before its asynchronous failure can reach
        // the main actor. AVAudioEngine itself is still running.
        f.audio.rate = 16_000
        try f.audio.feed(5..<6)
        XCTAssertTrue(f.audio.running)
        XCTAssertEqual(f.mic.status, .recording)
        XCTAssertEqual(relay.answer(.verify(token)), .declined)
      case .none: break
      }
      held?.resume()
      held = nil
      try await f.until { relay.phase != .confirming }
      XCTAssertEqual(peer.didTake, change == .none, String(describing: change))
      XCTAssertEqual(f.audio.running, change == .none)
      XCTAssertEqual(relay.answer(.verify(token)), .declined)
      f.phone.setRecording(false)
    }
  }

  func testUnconfirmedInterruptedSwitchPreservesTheOnlyLivePhoneInput() async throws {
    for lostResult in [false, true] {
      let (f, peer, _) = try await setupPeer()
      let relay = f.phone.relay
      peer.source.update(.interrupted)
      let source = try XCTUnwrap(peer.source.offer)
      relay.changed(source)
      try await f.until { relay.offer == source }
      peer.loseVerification = true
      peer.loseResult = lostResult
      relay.take(source)
      try await f.until { f.audio.running }
      try f.audio.feed(0..<5)
      try await f.until { peer.verified && relay.phase != .confirming }
      if lostResult {
        try await f.until { peer.receives.contains { if case .resolve = $0 { true } else { false } } }
      }
      XCTAssertFalse(peer.didTake)
      XCTAssertEqual(peer.source.offer, source)
      XCTAssertEqual(relay.phase, .unconfirmed)
      XCTAssertFalse(f.preferences.bool(forKey: "recordingEnabled"))
      XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
      XCTAssertTrue(f.audio.running)
      guard f.audio.running else { continue }
      let before = try XCTUnwrap(f.mic.savedThrough)
      try f.audio.feed(5..<15)
      try await f.until { (f.mic.savedThrough ?? .distantPast) > before }
      relay.refresh()
      f.phone.setRecording(false)
      XCTAssertFalse(f.audio.running)
      XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    }
  }

  func testPhoneOnlyFallbackCannotOutliveForegroundPermissionOrTheSameWatchPause() async throws {
    enum Change: CaseIterable { case lock, unlockAfterRefusal, lostRefusal, background, denied, stopped, replaced, stillPaused }
    for change in Change.allCases {
      let (f, peer, _) = try await setupPeer()
      let relay = f.phone.relay
      peer.source.update(.interrupted)
      let source = try XCTUnwrap(peer.source.offer)
      relay.changed(source)
      try await f.until { relay.offer == source }
      var held: CheckedContinuation<Void, Never>?
      relay.exchange = { [weak relay] message in
        if case .take = message { await withCheckedContinuation { held = $0 } }
        let reply = await peer.request(message)
        if case .take = message, change == .unlockAfterRefusal || change == .lostRefusal {
          // The phone rejected the live question. Unlock before the watch
          // response arrives; the rejection must remain final for this try.
          XCTAssertFalse(peer.verified)
          relay?.unlocked = { true }
        }
        return reply
      }
      peer.loseVerification = change != .unlockAfterRefusal
      peer.loseResult = change == .lostRefusal
      relay.take(source)
      try await f.until { f.audio.running }
      try f.audio.feed(0..<5)
      try await f.until { held != nil }
      switch change {
      case .lock, .unlockAfterRefusal, .lostRefusal: relay.unlocked = { false }
      case .background: relay.setActive(false, background: true)
      case .denied: f.audio.permission = .denied
      case .stopped: peer.source.stopped()
      case .replaced:
        peer.source.started(charging: false)
        peer.source.update(.interrupted)
      case .stillPaused: break
      }
      held?.resume()
      held = nil
      try await f.until { relay.phase != .confirming }
      XCTAssertFalse(peer.didTake)
      XCTAssertEqual(f.audio.running, change == .stillPaused, String(describing: change))
      XCTAssertEqual(relay.phase, change == .stillPaused ? .unconfirmed : .idle, String(describing: change))
      XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
      f.phone.setRecording(false)
    }
  }

  func testExpiredInspectCannotCloseAnImmediateRetry() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    var held: CheckedContinuation<Void, Never>?
    var returned = false
    relay.exchange = { message in
      if case .inspect = message, !returned {
        await withCheckedContinuation { held = $0 }
        returned = true
        return nil
      }
      return await peer.request(message)
    }
    relay.take(source)
    try await f.until { f.audio.running }
    relay.refresh()
    try await f.until { held != nil }
    relay.cancel()
    XCTAssertFalse(f.audio.running)
    XCTAssertFalse(f.phone.canAcceptWatch)
    relay.take(source)
    XCTAssertEqual(relay.phase, .idle, "A saving phone may not reserve the watch")
    await f.mic.waitForSave()
    XCTAssertTrue(f.phone.canAcceptWatch)
    relay.take(source)
    try await f.until { f.audio.running }
    XCTAssertEqual(f.audio.activations, 2)
    held?.resume()
    held = nil
    try await f.until { returned }
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(relay.phase, .starting)
    guard f.audio.running else { return }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone }
    XCTAssertTrue(peer.didTake)
    f.phone.setRecording(false)
  }

  func testLiveChargingSignalSurvivesConcurrentReadWithoutStartingTwice() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed != nil }
    peer.source.update(.charging)
    relay.changed(peer.source.offer)
    relay.refresh()
    try await f.until(timeout: .seconds(1)) { f.audio.running }
    guard f.audio.running else { return }
    relay.changed(peer.source.offer)
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone }
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    f.phone.setRecording(false)
  }

  func testInterruptedHandoffRecordsTheOnsetOnlyAfterPositiveConfirmation() async throws {
    let (f, peer, _) = try await setupPeer()
    peer.source.update(.interrupted)
    let relay = f.phone.relay
    relay.changed(peer.source.offer)
    try await f.until { relay.offer?.state == .interrupted }
    let interrupted = try XCTUnwrap(relay.offer)
    relay.take(interrupted)
    try await f.until { f.audio.running }
    XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    peer.losesConfirmation = true
    peer.postCommitReads = false
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .unconfirmed }
    XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
    peer.postCommitReads = true
    relay.refresh()
    try await f.until { relay.phase == .phone && (try? WatchContinuation.saved(in: f.vault).count) == 1 }
    let record = try XCTUnwrap(WatchContinuation.saved(in: f.vault).first)
    let first = try XCTUnwrap(f.takes().first)
    XCTAssertEqual(record.event, interrupted.revision)
    XCTAssertEqual(record.session, first.session)
    XCTAssertEqual(record.start.timeIntervalSince(first.start), 0, accuracy: 0.0001)
    f.phone.setRecording(false)
  }

  func testStoppedOrReplacedSourceRejectsCommitAndNeverStopsTheNewWatch() async throws {
    let (f, peer, source) = try await setupPeer()
    peer.restartBeforeCommit = true
    f.phone.relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { f.phone.relay.phase == .idle }
    XCTAssertFalse(f.audio.running)
    XCTAssertNotNil(peer.source.offer)
    XCTAssertNotEqual(peer.source.offer?.session, source.session)
    XCTAssertFalse(peer.didTake)
    XCTAssertNotNil(f.phone.error)
  }

  func testConsentIsSessionScopedAndOnlyAConfirmedLiveChangeCanStartThePhone() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    XCTAssertFalse(f.audio.running)
    let stale = WristOffer(session: source.session, state: .charging)
    let before = peer.receives.count
    relay.changed(stale)
    try await f.until { peer.receives.count > before }
    XCTAssertFalse(f.audio.running)
    peer.source.update(.charging)
    relay.changed(peer.source.offer)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone }
    XCTAssertNil(relay.armed)
    f.phone.setRecording(false)
    peer.source.started(charging: true)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer == peer.source.offer }
    XCTAssertEqual(f.audio.activations, 1)
  }

  func testNoAutomaticStartOnBackgroundEventUnlockReconnectionOrRelaunch() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed != nil }
    relay.setActive(false)
    peer.source.update(.charging)
    relay.changed(peer.source.offer)
    relay.setActive(true)
    try await Task.sleep(for: .milliseconds(50))
    relay.changed(peer.source.offer)
    try await Task.sleep(for: .milliseconds(50))
    XCTAssertEqual(f.audio.activations, 0)
    relay.unavailable()
    XCTAssertNil(relay.armed)
    relay.changed(peer.source.offer)
    try await f.until { relay.offer != nil }
    XCTAssertEqual(f.audio.activations, 0)
    let restarted = try Microphone(vault: f.vault, preferences: f.preferences, device: f.audio)
    restarted.foreground()
    XCTAssertFalse(restarted.wanted)
    XCTAssertNil(Phone().relay.armed)
    XCTAssertEqual(f.audio.activations, 0)
  }

  func testExplicitChargingActionRechecksLiveWatchEvenIfItsFirstReplyWasLost() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    relay.setActive(false, background: true)
    peer.available = false
    peer.source.update(.charging)
    let event = try XCTUnwrap(peer.source.offer)
    relay.changed(event)
    try await f.until { relay.offer == nil }
    // Notification action and scene activation can arrive in either order.
    // A foreground refresh has not yet returned a current offer.
    peer.available = true
    peer.delay = .milliseconds(20)
    relay.setActive(true)
    relay.resumeFromReminder(event.revision)
    relay.refresh()
    try await Task.sleep(for: .milliseconds(220))
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(f.audio.activations, 1)
    guard f.audio.running else { return }
    try f.audio.feed(0..<4)
    try await f.until { relay.phase == .phone }
    XCTAssertTrue(peer.didTake)
    f.phone.setRecording(false)
  }

  func testStaleChargingActionAfterAStopOrNewRecordingCannotStartTheMic() async throws {
    for replaced in [false, true] {
      let (f, peer, source) = try await setupPeer()
      let relay = f.phone.relay
      relay.arm(source)
      try await f.until { relay.armed == source.session }
      relay.setActive(false, background: true)
      peer.source.update(.charging)
      let event = try XCTUnwrap(peer.source.offer)
      relay.changed(event)
      try await Task.sleep(for: .milliseconds(40))
      peer.source.stopped()
      if replaced { peer.source.started(charging: true) }
      relay.setActive(true)
      relay.resumeFromReminder(event.revision)
      try await f.until { relay.armed == nil }
      XCTAssertEqual(f.audio.activations, 0)
      XCTAssertFalse(peer.didTake)
      XCTAssertFalse(peer.receives.contains(.reserve(event)))
    }
  }

  func testBriefDisconnectionDoesNotActAsARecordingEventOrTransferConsent() async throws {
    let (f, peer, source) = try await setupPeer()
    let relay = f.phone.relay
    relay.arm(source)
    try await f.until { relay.armed != nil }
    relay.disconnected()
    XCTAssertNil(relay.offer)
    XCTAssertEqual(relay.armed, source.session)
    peer.source.update(.charging)
    relay.refresh()
    try await f.until { relay.offer == peer.source.offer }
    XCTAssertFalse(f.audio.running)
    peer.source.started(charging: true)
    relay.changed(peer.source.offer)
    try await f.until { relay.armed == nil }
    XCTAssertEqual(f.audio.activations, 0)
    XCTAssertFalse(peer.didTake)
  }

  func testCancelWhileReservingAndJustAfterOpeningWins() async throws {
    let (f, peer, source) = try await setupPeer()
    peer.delay = .milliseconds(100)
    f.phone.relay.take(source)
    try await f.until { peer.receives.contains(.reserve(source)) }
    f.phone.relay.cancel()
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertEqual(f.audio.activations, 0)
    peer.delay = .zero
    f.phone.relay.take(source)
    try await f.until { f.audio.running }
    f.phone.setRecording(false)
    try await Task.sleep(for: .milliseconds(100))
    XCTAssertFalse(peer.didTake)
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(peer.source.offer, source)
  }

  func testBusyJournalRechecksTakeoverBeforeActivatingEitherInput() async throws {
    for action in ["continue", "cancel", "lock", "background", "reset", "interruption"] {
      let (f, peer, source) = try await setupPeer()
      let release = await f.holdVault(for: self)
      let relay = f.phone.relay
      relay.take(source)
      try await f.until { peer.receives.contains(.reserve(source)) }
      XCTAssertEqual(f.audio.activations, 0)
      XCTAssertEqual(peer.source.offer, source)
      XCTAssertFalse(peer.didTake)
      if action == "cancel" { relay.cancel() }
      if action == "lock" { relay.unlocked = { false } }
      if action == "background" { relay.setActive(false) }
      if action == "reset" { f.mic.receive(.reset) }
      if action == "interruption" { f.mic.receive(.interrupted) }
      if action == "reset" || action == "interruption" {
        XCTAssertEqual(relay.phase, .idle, action)
        f.mic.receive(.ended(resume: true))
      }
      let expired = await f.vault.waitForCurrentAccess(until: .now + .milliseconds(30))
      XCTAssertFalse(expired)
      release.signal()
      if action == "continue" {
        try await f.until { f.audio.running }
        XCTAssertEqual(f.audio.activations, 1)
        XCTAssertFalse(peer.didTake)
        try f.audio.feed(0..<5)
        try await f.until { relay.phase == .phone }
        XCTAssertTrue(peer.didTake)
        XCTAssertFalse(try f.takes().isEmpty)
        f.phone.setRecording(false)
      } else {
        try await f.until { relay.phase == .idle || f.audio.running }
        await f.vault.waitForCurrentAccess()
        f.mic.foreground()
        XCTAssertEqual(relay.phase, .idle, action)
        XCTAssertEqual(f.audio.activations, 0, action)
        XCTAssertFalse(peer.didTake)
        XCTAssertEqual(peer.source.offer, source)
        f.phone.setRecording(false)
      }
      await f.mic.waitForSave()
    }
  }

  func testDeniedInputStorageFailureAndBackgroundingDoNotStopWatch() async throws {
    for fault in ["denied", "disk", "moved", "speaker", "offline"] {
      let (f, peer, source) = try await setupPeer()
      if fault == "denied" { f.audio.permission = .denied }
      if fault == "disk" { try f.simulateFullDisk(true) }
      if fault == "speaker" { f.audio.playingOutLoud = true }
      if fault == "offline" { peer.available = false }
      f.phone.relay.take(source)
      if fault == "moved" || fault == "disk" {
        try await f.until { f.audio.running }
        if fault == "moved" { f.phone.relay.setActive(false) }
        else { try f.audio.feed(0..<5) }
      }
      try await f.until { f.phone.relay.phase == .idle }
      if fault == "disk" {
        await f.mic.waitForSave()
        try f.simulateFullDisk(false)
        f.phone.resume()
        await f.mic.waitForSave()
      }
      XCTAssertFalse(f.audio.running, fault)
      XCTAssertFalse(peer.didTake, fault)
      XCTAssertEqual(peer.source.offer, source, fault)
      XCTAssertFalse(f.preferences.bool(forKey: "recordingEnabled"), fault)
    }
  }
}

extension RecordingRenderTests {
  @MainActor func testContinueAnInterruptedWatchAndShowOnlyKnownInputs() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    let relay = f.phone.relay
    let peer = WatchPeer()
    peer.phone = relay
    peer.source.started(charging: false)
    relay.exchange = { await peer.request($0) }
    relay.unlocked = { true }
    relay.setActive(true)
    try await f.until { relay.offer != nil }
    let source = try XCTUnwrap(relay.offer)
    relay.arm(source)
    try await f.until { relay.armed == source.session }
    relay.setActive(false, background: true)
    peer.source.update(.interrupted)
    let paused = try XCTUnwrap(peer.source.offer)
    relay.setActive(true)
    try await f.until { relay.canContinueOnPhone(paused) }
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(relay.armed, paused.session)
    try await render(Timeline(), phone: f.phone, name: "relay-continue-armed")
    let narrow = CGSize(width: 320, height: 568)
    try await render(Timeline(), phone: f.phone, name: "relay-continue-armed-large", size: narrow, type: .accessibility2)
    peer.loseVerification = true
    relay.take(paused)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .unconfirmed && relay.liveWatchState == .interrupted }
    try await render(Timeline(), phone: f.phone, name: "relay-phone-watch-paused", size: narrow,
                     dark: true, stationaryBelow: 208) { save in
      peer.source.update(.recording)
      relay.changed(peer.source.offer)
      try await f.until { relay.liveWatchState == .recording }
      save("relay-both-recording")
      relay.disconnected()
      try await Task.sleep(for: .milliseconds(100))
      save("relay-phone-watch-unknown")
      XCTAssertNil(relay.liveWatchState)
      XCTAssertTrue(f.audio.running)
      f.phone.setRecording(false)
    }
  }
}
