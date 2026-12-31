import Observation
import UIKit

/// A user may switch now, or opt in for this watch recording only. A missing
/// connection never means "the watch stopped". No instruction survives a
/// relaunch and no incoming message alone grants microphone permission.
@MainActor @Observable
final class PhoneRelay {
  typealias Exchange = @MainActor (RecordingRelay) async -> RecordingRelay?
  enum Phase: Equatable { case idle, checking(armOnly: Bool), starting, confirming, phone, unconfirmed }
  private(set) var phase = Phase.idle
  private var checking: Bool {
    if case .checking = phase { return true }
    return false
  }
  private(set) var offer: WristOffer?
  private(set) var armed: UUID?
  private(set) var active = false
  private(set) var awaitingRecovery = false
  private(set) var needsWatchCheck = false
  private weak var phone: Phone?
  private weak var mic: Microphone?
  private var owner: UUID?
  private var unresolved: UUID?
  private var reservation: (permit: UUID, run: UUID)?
  private var liveReading = false
  private struct Boundary {
    let library: Library
    let event: UUID
    let session: UUID
    var firstSample: (run: UUID, start: Date)?
  }
  private var boundary: Boundary?
  private var action: UUID?
  private var refreshID: UUID?
  private var trigger: (source: WristOffer, until: ContinuousClock.Instant)?
  private var requestingPermission = false
  private var reminder: RecordingReminder?
  private var notice: UUID?
  private var choice: (revision: UUID, until: ContinuousClock.Instant)?
  @ObservationIgnored private var operation: Task<Void, Never>?
  @ObservationIgnored private var recoveryDelay: Task<Void, Never>?
  @ObservationIgnored var exchange: Exchange = { _ in nil }
  @ObservationIgnored var unlocked: () -> Bool = {
    UIApplication.shared.applicationState == .active && UIApplication.shared.isProtectedDataAvailable
  }

  func connect(to phone: Phone, microphone: Microphone) {
    self.phone = phone
    mic = microphone
    microphone.cancelPendingRelay = { [weak self] in
      guard let self else { return }
      // Before the first phone sample, a stale reservation must not survive
      // an input reset, even if the old permission or vault wait resolves.
      if self.checking || self.phase == .starting || self.awaitingRecovery ||
         self.trigger != nil || self.choice != nil {
        self.cancel()
      }
    }
  }

  func install(_ transport: @escaping Exchange) {
    exchange = transport
    if reminder == nil {
      let alerts = RecordingReminder()
      alerts.install(button: words("用 iPhone 继续", "Continue on iPhone"))
      alerts.foreground = active
      alerts.resume = { [weak self] revision in self?.resumeFromReminder(revision) }
      reminder = alerts
    }
    refresh()
  }

  func resumeFromReminder(_ revision: UUID) {
    // A notification action often reaches the app before the scene's first
    // status read. Require a new live answer even if the old read succeeded.
    guard active, phase == .idle, armed != nil, notice == revision else { return }
    choice = (revision, .now + .seconds(4))
    refresh()
  }

  func setActive(_ active: Bool, background: Bool = false) {
    self.active = active
    reminder?.foreground = active
    if active { refresh() }
    else {
      refreshID = nil
      liveReading = false
      trigger = nil
      choice = nil
      stopWaiting()
      // A system sheet can briefly make the scene inactive. A real background
      // transition always cancels outstanding consent, including that sheet.
      if phase == .starting || (checking && (!requestingPermission || background)) { cancel() }
    }
  }

  func cancel() {
    let tentative = phase == .starting
    let outstanding = unresolved ?? (phase == .confirming ? reservation?.permit : nil)
    refreshID = nil
    if phase == .confirming || phase == .unconfirmed {
      // The old offer only proves that the watch was recording *before*
      // this attempt. Stop on the phone must never redisplay it as live.
      offer = nil
      liveReading = false
      needsWatchCheck = true
    }
    action = nil
    operation?.cancel()
    stopWaiting()
    requestingPermission = false
    forgetConsent()
    owner = nil
    unresolved = nil
    reservation = nil
    forgetBoundary()
    phase = .idle
    if tentative, mic?.wanted == true { mic?.disable() }
    if let outstanding {
      // Cancel a late, unredeemed request if possible. The user has stopped
      // locally, so even a positive reply here must never reopen either mic.
      Task { [weak self, exchange] in
        _ = await exchange(.resolve(outstanding))
        if let self, self.needsWatchCheck, self.phase == .idle { self.refresh() }
      }
    } else if needsWatchCheck && active { refresh() }
  }

  private func forgetBoundary() {
    guard let boundary else { return }
    self.boundary = nil
    Task { await boundary.library.cancelSwitch(event: boundary.event, session: boundary.session) }
  }

  private func stopWaiting() {
    recoveryDelay?.cancel()
    recoveryDelay = nil
    awaitingRecovery = false
  }

  private func invalidateIfChanged(_ current: WristOffer?) {
    guard current != offer else { return }
    stopWaiting()
    // The same empty hint is sent for natural expiry and an explicit stop.
    // Only the watch's answer for this permit can distinguish the two.
    if phase == .starting, current == nil {
      finishStartWithoutWatch()
      if unresolved != nil { refresh() }
    } else if checking || phase == .starting { cancel() }
  }

  private func forgetConsent() {
    armed = nil
    trigger = nil
    choice = nil
    notice = nil
    reminder?.clear()
  }

  private func loseOffer() {
    // Losing sight of a known watch is not evidence of a stop. An armed
    // session already has its own offline row with a cancellation action.
    if phase == .idle, offer != nil, armed == nil { needsWatchCheck = true }
    offer = nil
  }

  func disconnected() {
    refreshID = nil
    liveReading = false
    trigger = nil
    if choice != nil { reminderUnavailable() }
    stopWaiting()
    if checking { cancel() }
    if phase == .starting { finishStartWithoutWatch() }
    loseOffer()
  }

  // The recorder may have committed before begin() wakes up. A lost link
  // cannot prove a recovery on an interrupted watch. Reconcile this permit
  // on reconnect without ever sending a stop command.
  private func finishStartWithoutWatch() {
    guard active, unlocked(), let source = offer, source.state == .interrupted,
          let boundary, boundary.event == source.revision, let reservation,
          mic?.activeSession == boundary.session, mic?.confirmsRelay(run: reservation.run) == true,
          let start = mic?.savedFrom else { cancel(); return }
    action = nil
    operation?.cancel()
    self.boundary?.firstSample = (reservation.run, start)
    owner = source.session
    unresolved = reservation.permit
    self.reservation = nil
    phase = .unconfirmed
  }

  func unavailable() {
    // A changed or unpaired companion must not inherit a pending start.
    if phase == .starting { cancel() }
    disconnected()
    forgetConsent()
    needsWatchCheck = false
  }

  /// A push is only a hint. Ask the live watch to confirm the exact revision
  /// before either microphone can be changed, also on return from background.
  func changed(_ hint: WristOffer?) {
    guard active || armed != nil || owner != nil else { return }
    // A repeated hint cannot restart the same four-second window.
    if let trigger, trigger.source == hint, active, unlocked() { return }
    // A hint can invalidate a pending start immediately. Only an independent
    // live reply can authorize one, before or after a permission dialog.
    invalidateIfChanged(hint)
    trigger = nil
    if active, unlocked(), liveReading, let hint, offer?.session == hint.session,
       armed == hint.session, hint.canTrigger,
       hint != offer, phase == .idle {
      trigger = (hint, .now + .seconds(4))
    } else if !active, let hint, armed == hint.session, hint.state != .recording {
      offer = hint
      notifyIfNeeded(hint)
    }
    refresh()
  }

  func refresh() {
    guard phone != nil, active || armed != nil || owner != nil else { return }
    let id = UUID()
    refreshID = id
    let permit = unresolved
    let query = permit.map(RecordingRelay.resolve) ?? .inspect
    Task { [weak self, exchange] in
      guard self?.refreshID == id else { return }
      var response = await exchange(query)
      guard let self, self.refreshID == id else { return }
      // Retry only a live read or reconciliation of this very permit. Never
      // resend a reservation or stop request, or renew an event's deadline.
      if self.canRecheck(response) {
        self.liveReading = false
        if self.phase == .idle, !self.awaitingRecovery { self.loseOffer() }
        do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
        guard self.refreshID == id else { return }
        if self.active, self.unlocked() {
          response = await exchange(query)
          guard self.refreshID == id else { return }
        }
      }
      self.refreshID = nil
      if let permit {
        guard self.phase == .unconfirmed, self.unresolved == permit else { return }
        if response == .accepted { self.confirmed() }
        else if response == .declined { self.rejected() }
        else if case let .stillInterrupted(event) = response { self.phoneOnly(after: event) }
        else { return }
        self.refresh()
        return
      }
      let event = self.trigger
      let choice = self.choice
      self.trigger = nil
      self.choice = nil
      if case let .transferred(session) = response {
        if self.owner == session, self.phase == .unconfirmed { self.confirmed() }
        self.observe(nil, triggered: false)
        return
      }
      guard case let .changed(live) = response else {
        // A failed read does not say which device owns the recording.
        self.liveReading = false
        self.stopWaiting()
        if self.checking || self.phase == .starting { self.disconnected() }
        if self.phase == .idle { self.loseOffer() }
        if choice != nil { self.reminderUnavailable() }
        return
      }
      let triggered = event.map { $0.source == live && .now < $0.until } ?? false
      self.observe(live, triggered: choice == nil && triggered)
      guard let choice, self.phase == .idle else { return }
      guard let live, live.state == .charging, live.revision == choice.revision,
            self.armed == live.session, .now < choice.until, self.mayBegin(live) else {
        self.reminderUnavailable()
        return
      }
      self.take(live)
    }
  }

  private func canRecheck(_ response: RecordingRelay?) -> Bool {
    guard active, unlocked(), !checking, phase != .starting, phase != .confirming else { return false }
    // A timeout follows dispatch. An unavailable session may simply mean
    // this phone has no companion, so only retry it for a known watch.
    return response == nil || (response == .unavailable &&
      (offer != nil || armed != nil || owner != nil || unresolved != nil || needsWatchCheck))
  }

  private func reminderUnavailable() {
    choice = nil
    if active, phase == .idle {
      phone?.error = words("无法接力，请查看手表当前的录音状态。",
                           "Couldn’t take over. Check the current recording on your watch.")
    }
  }

  private func observe(_ live: WristOffer?, triggered: Bool) {
    invalidateIfChanged(live)
    needsWatchCheck = false
    liveReading = live != nil && active && unlocked()
    if notice != nil, notice != live?.revision {
      notice = nil
      reminder?.clear()
    }
    offer = live
    if armed != nil && armed != live?.session { forgetConsent() }
    if let live, let owner, live.returningFrom == owner, live.state != .interrupted,
       phase == .phone || phase == .unconfirmed {
      // The user started a new recording on that watch and its first samples
      // now exist. Only retire the mic this same handoff opened.
      cancel()
      mic?.disable()
      return
    }
    guard let live, live.canTrigger, armed == live.session, phase == .idle else { return }
    guard triggered, active, unlocked() else {
      if !active { notifyIfNeeded(live) }
      return
    }
    if live.state == .charging {
      take(live, automatically: true)
    } else {
      // Let watchOS return the input to the original recording first.
      stopWaiting()
      awaitingRecovery = true
      recoveryDelay = Task { [weak self] in
        do { try await Task.sleep(for: .seconds(7)) } catch { return }
        self?.awaitingRecovery = false
        self?.take(live, automatically: true)
      }
    }
  }

  private func notifyIfNeeded(_ live: WristOffer) {
    // The watch itself issues the single interruption alert. Do not mirror a
    // second one back to the same wrist from the paired phone.
    guard live.state == .charging, live.chargeBegan, notice != live.revision, phase == .idle else { return }
    notice = live.revision
    reminder?.schedule(live.revision, title: words("手表正在充电", "Watch is charging"),
      body: words("可在 iPhone 上接着录。", "You can continue recording on iPhone."), after: 1)
  }

  func arm(_ source: WristOffer) {
    guard source.state == .recording else { return }
    authorize(source, armOnly: true, automatically: false)
  }

  var checkingWatchStatus: Bool { active && phase == .idle && offer == nil && refreshID != nil }

  var liveWatchState: WristOffer.State? {
    // Before a lost receipt is resolved, the offer can be from *before*
    // the phone started. It says nothing about who is recording now.
    guard liveReading, refreshID == nil, unresolved == nil, active, unlocked() else { return nil }
    return offer?.state
  }

  func canContinueOnPhone(_ source: WristOffer) -> Bool {
    liveWatchState == .interrupted && phase == .idle && !awaitingRecovery && mayBegin(source)
  }

  func take(_ source: WristOffer, automatically: Bool = false) {
    if automatically, armed != source.session || !source.canTrigger { return }
    if !automatically, source.state == .interrupted, !canContinueOnPhone(source) { return }
    authorize(source, armOnly: false, automatically: automatically)
  }

  private func authorize(_ source: WristOffer, armOnly: Bool, automatically: Bool) {
    guard phase == .idle, offer == source, active, unlocked(), phone?.canAcceptWatch == true, let mic else { return }
    // The reservation does its own live read. A previous inspection no
    // longer owns the right to cancel this attempt or any later retry.
    refreshID = nil
    trigger = nil
    choice = nil
    stopWaiting()
    let id = UUID()
    action = id
    phase = .checking(armOnly: armOnly)
    operation = Task { [weak self, weak mic] in
      guard let self, let mic, self.action == id else { return }
      if !automatically {
        self.requestingPermission = mic.needsPermissionPrompt
        let granted = await mic.allowRelay()
        guard self.action == id else { return }
        // The OS can report a grant before dismissing the system sheet.
        // Never reserve the watch while inactive. Entering the background
        // invalidates the action even if a grant arrives immediately after.
        if granted, self.requestingPermission {
          let deadline = ContinuousClock.now + .seconds(1)
          while (!self.active || !self.unlocked()) && .now < deadline {
            do { try await Task.sleep(for: .milliseconds(30)) } catch { return }
            guard self.action == id else { return }
          }
        }
        self.requestingPermission = false
        guard granted else { self.cancel(); return }
      }
      guard self.mayBegin(source) else { self.cancel(); return }
      let reservedAt = ContinuousClock.now
      let response = await self.exchange(armOnly ? .inspect : .reserve(source))
      guard self.action == id else { return }
      guard self.mayBegin(source) else { self.cancel(); return }
      if armOnly, response == .changed(source) {
        self.armed = source.session
        self.phase = .idle
        self.action = nil
        self.reminder?.askOnce()
        return
      }
      guard !armOnly, case let .reserved(permit) = response else {
        self.cancel()
        self.refresh()
        self.phone?.error = words("未能确认手表的录音状态，请在手表上查看。", "Check the recording on your watch. It couldn’t be confirmed.")
        return
      }
      await self.begin(source, id: id, permit: permit, requestedAt: reservedAt, mic: mic)
    }
  }

  private func mayBegin(_ source: WristOffer) -> Bool {
    active && unlocked() && offer == source && phone?.canAcceptWatch == true
  }

  /// Called by the paired watch just before it relinquishes this recording.
  /// A delayed request must not stop the watch after a local stop, route
  /// change, interruption or lock. A verification never opens a microphone.
  func answer(_ question: RecordingRelay) -> RecordingRelay {
    guard case let .verify(token) = question, phase == .confirming,
          let reservation, reservation.permit == token
    else { return .declined }
    guard active, unlocked(), mic?.confirmsRelay(run: reservation.run) == true else {
      // A local refusal is final even if the reply is lost or the phone
      // unlocks before the watch reports that it is still interrupted.
      rejected()
      return .declined
    }
    return .verified(token)
  }

  private func confirmed() {
    unresolved = nil
    phase = .phone
    offer = nil
    guard let boundary else { return }
    self.boundary = nil
    Task {
      guard let phone, phone.library === boundary.library, let start = boundary.firstSample?.start else {
        await boundary.library.cancelSwitch(event: boundary.event, session: boundary.session)
        return
      }
      do {
        // Removal and confirmation share the library actor. Only a committed
        // deletion of this onset may retire its pending event.
        try await boundary.library.confirmSwitch(WatchContinuation(event: boundary.event,
                                                                   session: boundary.session, start: start))
        await phone.refresh()
      } catch { phone.report(error) }
    }
  }

  private func rejected() {
    unresolved = nil
    reservation = nil
    cancel()
    mic?.disable()
    phone?.error = words("手表未确认接力，iPhone 已停录。请查看手表。", "Handoff wasn’t confirmed. iPhone stopped recording. Check your watch.")
  }

  /// The watch retired an unused permit, but still reports the *same*
  /// interruption. Preserve this already-authorized live phone input.
  /// No takeover receipt, gap or authority to end a later recording follows.
  private func phoneOnly(after event: UUID) {
    guard active, unlocked(), let boundary, boundary.event == event, let first = boundary.firstSample,
          mic?.activeSession == boundary.session, mic?.confirmsRelay(run: first.run) == true
    else { rejected(); return }
    unresolved = nil
    owner = nil
    forgetBoundary()
    phase = .unconfirmed
  }

  private func begin(_ source: WristOffer, id: UUID, permit: UUID,
                     requestedAt: ContinuousClock.Instant, mic: Microphone) async {
    let session = UUID()
    if source.state == .interrupted, let library = phone?.library {
      // Enroll before starting input. A synchronized erase must never beat
      // registration of the earliest phone samples, even under actor load.
      await library.beginSwitch(event: source.revision, session: session)
      guard action == id else {
        await library.cancelSwitch(event: source.revision, session: session)
        return
      }
      boundary = Boundary(library: library, event: source.revision, session: session)
    }
    // A busy import must not hold up the controls or manufacture a failed
    // takeover. The original deadline and the watch reservation still apply.
    let ready = await phone?.library?.vault.waitForCurrentAccess(until: requestedAt + .seconds(6))
    guard action == id else { return }
    // Leave at least the first-sample deadline in the 12 s watch reservation.
    guard ready == true, mayBegin(source), .now - requestedAt < .seconds(6) else {
      cancel()
      refresh()
      return
    }
    forgetConsent()
    phase = .starting
    let started = mic.startRelay(session: session)
    let run = mic.activeRun
    if started, let run { reservation = (permit, run) }
    let deadline = ContinuousClock.now + .seconds(6)
    while started && mic.status == .starting && mic.activeRun == run && .now < deadline {
      do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
    }
    guard action == id else { return }
    guard started, active, unlocked(), offer == source, let run, mic.confirmsRelay(run: run),
          mic.activeSession == session, let start = mic.savedFrom else {
      cancel()
      phone?.error = words("iPhone 未能接力，请查看手表录音。", "iPhone couldn’t take over. Check the watch recording.")
      return
    }
    phase = .confirming
    owner = source.session
    boundary?.firstSample = (run, start)
    let reply = await exchange(.take(permit))
    guard action == id else { return }
    reservation = nil
    action = nil
    if reply == .accepted {
      confirmed()
    } else if case let .stillInterrupted(event) = reply {
      phoneOnly(after: event)
    } else if reply == nil || (reply == .unavailable && source.state == .interrupted) {
      // A missing reply can follow a successful takeover. Even a definite
      // non-send leaves no known recorder on an already interrupted watch.
      // Keep the authorized phone input while resolving only this permit.
      phase = .unconfirmed
      unresolved = permit
    } else {
      rejected()
    }
    refresh()
  }
}
