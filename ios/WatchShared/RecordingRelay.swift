import Foundation
import WatchConnectivity

/// Live control messages travel only across the currently paired WC session.
/// Nothing here can start a microphone. Never enqueue a command in the file
/// outbox, user info, application context, or a persistent preferences store.
struct WristOffer: Codable, Equatable, Sendable {
  enum State: String, Codable, Sendable { case recording, charging, interrupted }

  // Random per user gesture. Neither value identifies a file or a device.
  let session: UUID
  let revision: UUID
  let state: State
  let returningFrom: UUID?
  // A resumption or a status read can rediscover an old charger. Only an
  // observed transition during capture is eligible for automatic handoff.
  let chargeBegan: Bool
  var canTrigger: Bool { state == .interrupted || (state == .charging && chargeBegan) }

  init(session: UUID, state: State, returningFrom: UUID? = nil, revision: UUID = UUID(), chargeBegan: Bool = false) {
    self.session = session
    self.revision = revision
    self.state = state
    self.returningFrom = returningFrom
    self.chargeBegan = chargeBegan
  }
}

enum RecordingRelay: Codable, Equatable, Sendable {
  case changed(WristOffer?)
  case transferred(UUID)
  case inspect
  case reserve(WristOffer)
  case reserved(UUID)
  case take(UUID)
  case verify(UUID)
  case verified(UUID)
  case resolve(UUID)
  case accepted
  case declined
  case stillInterrupted(UUID)
  case unavailable

  var packet: Data {
    (try? PropertyListEncoder().encode(self)) ?? Data()
  }

  static func read(_ data: Data) -> Self {
    (try? WristTransfer.decode(Self.self, from: data)) ?? .unavailable
  }

  /// An outbound cancellation can be queued *behind* a request to stop.
  /// Check back on the reverse channel after delivery, then re-evaluate
  /// the watch reservation synchronously. Never retry a stop on a timer.
  @MainActor func deliver(askPhone: (RecordingRelay) async -> RecordingRelay?,
                          apply: (RecordingRelay) -> RecordingRelay) async -> RecordingRelay {
    if case let .take(token) = self {
      let deadline = ContinuousClock.now + RelayRequest.verificationWindow
      guard await askPhone(.verify(token)) == .verified(token), .now < deadline else {
        return apply(.resolve(token))
      }
    }
    return apply(self)
  }
}

/// The watch grants at most one short reservation for its current state.
/// The phone may redeem it only after the first committed samples. A changed
/// input, a new tap or a returning watch invalidates even an in-flight request.
struct WristHandoff {
  private(set) var offer: WristOffer?
  private(set) var transferred: UUID?
  private var pending: (id: UUID, until: ContinuousClock.Instant)?
  private var accepted: UUID?
  private var declined: UUID?
  private var interruption: (permit: UUID, event: UUID)?
  private var expiry: ContinuousClock.Instant?

  var hasInterruptedPermit: Bool { interruption != nil }

  mutating func started(charging: Bool) {
    offer = WristOffer(session: UUID(), state: charging ? .charging : .recording, returningFrom: transferred)
    invalidate()
    transferred = nil
  }

  mutating func update(_ state: WristOffer.State, now: ContinuousClock.Instant = .now, revision: UUID = UUID(),
                       fromCheckpoint: Bool = true) {
    guard let current = offer, state != current.state else { return }
    let pluggedIn = fromCheckpoint && current.state == .recording && state == .charging
    offer = WristOffer(session: current.session, state: state, returningFrom: current.returningFrom,
                       revision: revision, chargeBegan: pluggedIn)
    invalidate()
    // Never leave permission for a stopped recording open indefinitely.
    if state == .interrupted { expiry = now + .seconds(90) }
  }

  private mutating func invalidate() {
    if let pending { declined = pending.id }
    pending = nil
    interruption = nil
    expiry = nil
  }

  // Expiry prevents any new takeover. It does not mean the watch recovered
  // or the user cancelled. Keep only the last interrupted permit's answer.
  mutating func expireInterruption() {
    guard offer?.state == .interrupted else { return }
    let receipt = interruption
    stopped()
    interruption = receipt
  }

  mutating func stopped() {
    offer = nil
    transferred = nil
    invalidate()
  }

  mutating func answer(_ message: RecordingRelay, now: ContinuousClock.Instant = .now) -> RecordingRelay {
    if let expiry, now >= expiry { expireInterruption() }
    switch message {
    case .inspect:
      if let transferred { return .transferred(transferred) }
      return .changed(offer)
    case .reserve(let expected):
      guard let offer, expected == offer else { return .unavailable }
      let token = UUID()
      if let pending { declined = pending.id }
      pending = (token, now + .seconds(12))
      interruption = offer.state == .interrupted ? (token, offer.revision) : nil
      return .reserved(token)
    case .take(let token):
      if accepted == token, transferred != nil { return .accepted }
      guard let offer, let pending, pending.id == token, now < pending.until else { return .unavailable }
      self.pending = nil
      stopped()
      accepted = token
      transferred = offer.session
      return .accepted
    case .resolve(let token):
      // No second stop command. Atomically retire an undelivered permit
      // before telling the iPhone that it can close its provisional input.
      if accepted == token { return .accepted }
      if pending?.id == token {
        declined = token
        pending = nil
      }
      // Only a known, unused permit can justify stopping the iPhone.
      // A restarted watch has no evidence about a previous process.
      guard declined == token else { return .unavailable }
      if let interruption, interruption.permit == token { return .stillInterrupted(interruption.event) }
      return .declined
    default: return .unavailable
    }
  }
}

/// Interactive messages can fail without an application-level answer. Bound
/// each wait; a late response must never apply to a later tap.
@MainActor
final class RelayRequest {
  static let verificationWindow = Duration.milliseconds(1_500)
  private var pending: CheckedContinuation<RecordingRelay?, Never>?
  private var timeout: Task<Void, Never>?

  static func send(_ message: RecordingRelay, via session: WCSession) async -> RecordingRelay? {
    // A failed preflight is a definitive non-send. A missing reply after
    // dispatch needs reconciliation because the watch could have stopped.
    guard session.activationState == .activated, session.isReachable else { return .unavailable }
    let limit: Duration
    if case .verify = message { limit = verificationWindow } else { limit = .seconds(3) }
    let request = RelayRequest()
    return await withCheckedContinuation { continuation in
      request.pending = continuation
      request.timeout = Task {
        do { try await Task.sleep(for: limit) } catch { return }
        request.finish(nil)
      }
      session.sendMessageData(message.packet) { data in
        let response = RecordingRelay.read(data)
        Task { @MainActor in request.finish(response) }
      } errorHandler: { _ in
        Task { @MainActor in request.finish(nil) }
      }
    }
  }

  private func finish(_ reply: RecordingRelay?) {
    guard let pending else { return }
    self.pending = nil
    timeout?.cancel()
    timeout = nil
    pending.resume(returning: reply)
  }
}
