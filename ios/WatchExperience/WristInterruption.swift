import AVFoundation

/// A recommendation alone is not evidence that this recorder was interrupted.
/// In particular watchOS 27 may also send one after a failed activation.
enum WristInterruption: Equatable {
  case began
  case ended(shouldResume: Bool)
  case unavailable

  static func notifications(for session: AVAudioSession?) -> [Notification.Name] {
    // Pick one source of truth. Inputs without an AVAudioSession can send
    // legacy value notifications, never system-created context objects.
    if #available(watchOS 27, iOS 27, *), session != nil {
      return [AVAudioSession.didBecomeInactiveNotification, AVAudioSession.resumptionRecommendationNotification]
    }
    return [AVAudioSession.interruptionNotification]
  }

  init?(_ note: Notification) {
    let info = note.userInfo ?? [:]
    if #available(watchOS 27, iOS 27, *) {
      if note.name == AVAudioSession.didBecomeInactiveNotification {
        guard let context = info[AVAudioSession.deactivationContextKey] as? AVAudioSession.DeactivationContext
        else { self = .unavailable; return }
        self.init(source: context.source, reason: context.interruptionContext?.reason)
        return
      }
      if note.name == AVAudioSession.resumptionRecommendationNotification {
        let context = info[AVAudioSession.resumptionContextKey] as? AVAudioSession.ResumptionContext
        self.init(recommendation: context?.recommendation)
        return
      }
    }
    guard note.name == AVAudioSession.interruptionNotification,
          let type = info[AVAudioSessionInterruptionTypeKey] as? UInt else { return nil }
    switch AVAudioSession.InterruptionType(rawValue: type) {
    case .began:
      if let reason = info[AVAudioSessionInterruptionReasonKey],
         reason as? UInt != AVAudioSession.InterruptionReason.default.rawValue {
        self = .unavailable
      } else {
        self = .began
      }
    case .ended:
      let options = AVAudioSession.InterruptionOptions(rawValue: info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
      self = .ended(shouldResume: options.contains(.shouldResume))
    default: return nil
    }
  }

  // AVFAudio constructs both context objects. Keep the decision testable
  // without manufacturing system notifications or opening an audio session.
  @available(watchOS 27, iOS 27, *)
  init?(source: AVAudioSession.DeactivationSource, reason: AVAudioSession.InterruptionReason?) {
    guard source != .app else { return nil }
    self = source == .system && reason == .default ? .began : .unavailable
  }

  @available(watchOS 27, iOS 27, *)
  init(recommendation: AVAudioSession.ResumptionRecommendation?) {
    self = .ended(shouldResume: recommendation == .shouldResume)
  }
}
