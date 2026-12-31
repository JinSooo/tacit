import Observation
import WatchKit
import WatchConnectivity

/// Companion availability and handoff are optional. Capture and file receipts
/// always work without these live messages, including with an older iPhone.
@MainActor @Observable
final class WristLink {
  private var handoff = WristHandoff()
  private var interruption: UUID?
  private let session: WCSession?
  private let reminder: RecordingReminder?
  @ObservationIgnored private var nextPowerCheck = ContinuousClock.now
  @ObservationIgnored private var dismissal: Task<Void, Never>?
  @ObservationIgnored var resume: (() -> Void)?
  @ObservationIgnored var relinquish: (() -> Void)?
  @ObservationIgnored var announce: (WristOffer?) -> Void
  @ObservationIgnored var hasConsent: () -> Bool = { true }
  @ObservationIgnored var hasLiveInput: () -> Bool = { true }
  @ObservationIgnored var isCharging: () -> Bool = {
    let state = WKInterfaceDevice.current().batteryState
    return state == .charging || state == .full
  }

  private(set) var onPhone = false
  var interrupted: Bool { interruption != nil }

  init(session: WCSession?) {
    self.session = session
    announce = { offer in
      guard let session, session.activationState == .activated, session.isReachable,
            session.isCompanionAppInstalled else { return }
      session.sendMessageData(RecordingRelay.changed(offer).packet, replyHandler: nil, errorHandler: { _ in })
    }
    reminder = session == nil ? nil : RecordingReminder()
    reminder?.install(button: words("继续录音", "Resume recording"))
    reminder?.resume = { [weak self] token in
      guard let self, token == interruption else { return }
      resume?()
    }
    reminder?.foregroundAlert = { WKInterfaceDevice.current().play(.notification) }
  }

  private func words(_ zh: String, _ en: String) -> String {
    Bundle.main.preferredLocalizations.first?.hasPrefix("zh") == true ? zh : en
  }

  func setActive(_ active: Bool) {
    reminder?.foreground = active
    if active { checkBattery(from: .activation) }
  }

  func willStart() {
    // Preserve the return token until new audio is durable. A failed start
    // must be able to show its own warning immediately.
    onPhone = false
  }

  func stopLocalInput() {
    // Before the first durable packet, cancelling a return to the watch
    // leaves the iPhone in charge. Only saved() can retire that handoff.
    guard handoff.transferred == nil else { return }
    end()
  }

  /// Called on the first persisted sample, not on engine activation.
  func saved() {
    guard hasConsent() else { end(); return }
    dismissal?.cancel()
    let recovering = interruption != nil
    interruption = nil
    reminder?.clear()
    if session != nil {
      WKInterfaceDevice.current().isBatteryMonitoringEnabled = true
      if !recovering { reminder?.askOnce() }
    }
    if recovering, handoff.offer != nil {
      handoff.update(isCharging() ? .charging : .recording)
    } else {
      handoff.started(charging: isCharging())
    }
    signal()
    nextPowerCheck = .now + .seconds(15)
  }

  /// Coalesce with the writer's checkpoint instead of keeping a second timer
  /// running throughout the day.
  func checkpoint() {
    guard session != nil, .now >= nextPowerCheck else { return }
    nextPowerCheck = .now + .seconds(15)
    checkBattery(from: .checkpoint)
  }

  private enum PowerRead { case activation, checkpoint, query }

  private func checkBattery(from origin: PowerRead) {
    guard let offer = handoff.offer else { return }
    guard hasConsent() else { end(); return }
    guard offer.state != .interrupted else { return }
    let state: WristOffer.State = isCharging() ? .charging : .recording
    if state != offer.state {
      handoff.update(state, fromCheckpoint: origin == .checkpoint)
      // After a wake or a reconnect, charging can be old news. Only a
      // live writer checkpoint can initiate a switch. An unplug on wake
      // can still withdraw an obsolete charging notification.
      if origin == .checkpoint || (origin == .activation && state == .recording) { signal() }
    }
  }

  private func stopMonitoring() {
    if session != nil { WKInterfaceDevice.current().isBatteryMonitoringEnabled = false }
  }

  func paused(canResume: Bool, waiting: Bool, event: UUID?) {
    guard hasConsent() else { end(); return }
    guard let offer = handoff.offer else { return }
    let title = words("手表录音已中断", "Watch recording interrupted")
    let warning = words("请在手表上查看原因。", "Check the status on your watch.")
    guard let id = event else {
      // Keep the local warning, but no phone may claim an unverified gap.
      end()
      reminder?.schedule(offer.revision, title: title, body: warning, after: 1, offersResume: false)
      return
    }
    var next = handoff
    if offer.state == .interrupted {
      guard offer.revision != id else { return }
      // A short return can first reach disk during the next interruption.
      // Advance through that recording privately, revoking the old permit
      // without announcing a live microphone that has already stopped.
      next.update(.recording)
    }
    next.update(.interrupted, revision: id)
    handoff = next
    stopMonitoring()
    interruption = id
    let body = canResume ? words("点「继续录音」接着录。", "Tap Resume recording to continue.") : warning
    reminder?.schedule(id, title: title, body: body, after: waiting ? 16 : (canResume ? 8 : 1), offersResume: canResume)
    signal()
    dismissal?.cancel()
    dismissal = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(90)) } catch { return }
      self?.expireInterruption(id)
    }
  }

  func expireInterruption(_ id: UUID) {
    guard interruption == id else { return }
    finish(expired: true)
  }

  func end() { finish(expired: false) }

  private func finish(expired: Bool) {
    stopMonitoring()
    dismissal?.cancel()
    reminder?.clear()
    interruption = nil
    onPhone = false
    let notify = handoff.offer != nil
    if expired && hasConsent() { handoff.expireInterruption() }
    else { handoff.stopped() }
    if notify { signal() }
  }

  private func signal() { announce(handoff.offer) }

  func answer(_ message: RecordingRelay, ready: Bool = true) -> RecordingRelay {
    if case .resolve = message {
      if (handoff.hasInterruptedPermit || handoff.offer?.state == .interrupted) && !hasConsent() { end() }
      return handoff.answer(message)
    }
    // An engine in .starting has not saved any new audio. Retire the
    // reservation without stopping either input. The phone checks that the
    // returned interruption still matches its own authorized live session.
    if !ready, case let .take(permit) = message, handoff.offer?.state == .interrupted {
      if !hasConsent() { end() }
      return handoff.answer(.resolve(permit))
    }
    // The watch publishes a deliberate stop immediately, before its last
    // encrypted block drains. An inspect during that drain must be able to
    // clear the phone's consent, but cannot reserve or redeem a recording.
    guard ready || (message == .inspect && handoff.offer == nil) else { return .unavailable }
    // A read after a reconnect can discover a charger, but it did not
    // observe a fresh charging edge. Don't convert this read into a push.
    checkBattery(from: .query)
    let before = handoff.offer
    if let before, before.state != .interrupted, !hasLiveInput() { return .unavailable }
    let answer = handoff.answer(message)
    if answer == .accepted, before != nil {
      onPhone = true
      stopMonitoring()
      reminder?.clear()
      interruption = nil
      dismissal?.cancel()
      relinquish?()
    }
    return answer
  }
}
