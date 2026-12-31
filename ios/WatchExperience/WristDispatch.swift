import Foundation
#if os(iOS)
@testable import Tacit
#endif

/// Saved in the encrypted journal *before* a WC call. If the process dies in
/// between, a small inquiry can distinguish an absent file from a lost ACK.
struct WristDispatch: Codable {
  enum Submission {
    case file(Data), inquiry(Data)
  }

  private(set) var due: Date?
  // Optional for journals from before the scheduling instant was recorded.
  private var scheduledAt: Date?
  private(set) var rejectedDays: Int?
  private(set) var removedOnPhone: Bool?
  private(set) var failed = false
  private var sent = 0
  private var checks = 0
  private var token: UUID?
  private var missing = false
  private var lastSentPolicy: Int?
  // Also survives relaunches while an expired delivery is being reconciled.
  private var checkingRetention: Bool?
  var submitted: Bool { sent > 0 }
  var waitingForPhone: Bool { checks > 0 && !failed }

  private static let probeIntervals: [TimeInterval] = [3600, 6 * 3600, 24 * 3600]

  mutating func prepare(_ memo: WristManifest, recipient: Data, retention: Int?, at now: Date,
                        manual: Bool, fileSlot: Bool) throws -> Submission? {
    guard removedOnPhone != true else { return nil }
    if manual && (rejectedDays != nil || checkingRetention == true) {
      // Until a fresh inquiry says the phone wants this recording, even
      // repeated manual checks may send only the small receipt request.
      self = Self()
      checkingRetention = true
      lastSentPolicy = retention
      sent = 1
      due = now
    } else if let rejectedDays {
      guard let retention, retention != rejectedDays, retention != lastSentPolicy, (0...36500).contains(retention),
            retention == 0 || now.timeIntervalSince(memo.start) <= Double(retention) * 86400 else { return nil }
      self = Self()
    } else if manual { self = Self() }
    if sent > 0 {
      guard let due else { return nil }
      let rolledBack = (scheduledAt?.timeIntervalSince(now) ?? 0) > 1
      guard due <= now || rolledBack || due.timeIntervalSince(now) > 86_400 else { return nil }
    }
    guard fileSlot || (sent > 0 && !missing) else { return nil }

    let envelope = try WristEnvelope(memo, recipient: recipient)
    scheduledAt = now
    if sent == 0 || missing {
      sent += 1
      lastSentPolicy = retention
      token = nil
      checks = 0
      missing = false
      failed = false
      due = now.addingTimeInterval(15 * 60)
      return .file(try PropertyListEncoder().encode(envelope))
    }
    let inquiry = WristInquiry(token: UUID(), envelope: envelope)
    token = inquiry.token
    due = now.addingTimeInterval(Self.probeIntervals[checks])
    checks = min(checks + 1, Self.probeIntervals.count - 1)
    return .inquiry(try PropertyListEncoder().encode(inquiry))
  }

  mutating func transportFailed(at now: Date) {
    guard sent > 0, rejectedDays == nil, due != nil else { return }
    failed = true
    scheduledAt = now
    due = now.addingTimeInterval(15 * 60)
  }

  mutating func receive(_ receipt: WristReceipt, at now: Date) throws {
    guard removedOnPhone != true else { return }
    switch receipt.outcome {
    case .saved: break
    case .removed:
      // This is a refusal, not a successful save. Keep the watch original
      // for the user and never retry over the iPhone's explicit deletion.
      self = Self()
      removedOnPhone = true
    case .expired:
      guard let days = receipt.retention, (1...36500).contains(days) else { throw WristTransfer.Failure.damaged }
      if let inquiry = receipt.inquiry {
        guard inquiry == token else { return }
      } else if let lastSentPolicy, days != lastSentPolicy, due != nil, !missing {
        // An unbound file refusal can arrive after an inquiry under a new
        // policy. Keep the inquiry alive in case the saved reply was lost.
        checkingRetention = true
        return
      }
      checkingRetention = nil
      rejectedDays = days
      scheduledAt = nil
      due = nil
      token = nil
    case .retry:
      guard rejectedDays == nil, due != nil else { return }
      failed = true
      scheduledAt = now
      due = now.addingTimeInterval(3600)
    case .missing:
      guard let token, receipt.inquiry == token, rejectedDays == nil else { throw WristTransfer.Failure.damaged }
      self.token = nil
      checkingRetention = nil
      // A permanently bad file must not drain the watch battery.
      missing = sent < 3
      failed = true
      scheduledAt = missing ? now : nil
      due = missing ? now : nil
    }
  }
}
