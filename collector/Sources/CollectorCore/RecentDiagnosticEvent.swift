import Foundation

// Wire IDs are checked against packages/diagnostics/button-ids.json in the shared tests.
public enum DiagnosticButton: String, CaseIterable, Codable, Sendable {
  case pauseCapture = "capture.pause"
  case resumeCapture = "capture.resume"
  case organizeNow = "summary.run"
  case openRecentDeletion = "recent_delete.open"
  case confirmRecentDeletion = "recent_delete.confirm"
  case openSegmentRewrite = "segment.rewrite.open"
  case confirmSegmentRewrite = "segment.rewrite.confirm"
  case openSegmentDeletion = "segment.delete.open"
  case confirmSegmentDeletion = "segment.delete.confirm"
  case retry
  case pair = "device.pair"
  case disconnect = "device.disconnect"
  case testModel = "model.test"
  case checkUpdate = "update.check"
  case openReport = "report.open"
  case openReportOnGitHub = "report.github"
  case copyReport = "report.copy"
}

public enum RecentDiagnosticEvent: Equatable, Sendable {
  public static let retention: TimeInterval = 7 * 86_400
  public static let capabilityOp = "operations.capabilities"
  public static let capabilityPath = "v1/operations/capabilities"

  public enum RecordingState: String, Codable, Sendable {
    case started, stopped, systemMuted = "system_muted", resumed

    /// Accept only actual transitions. A read failure is a separate event and does not
    /// masquerade as an ordinary stop, which still marks the end of the session.
    public func follows(_ previous: Self?) -> Bool {
      switch (previous, self) {
      case (nil, .started), (.stopped, .started), (.started, .systemMuted), (.resumed, .systemMuted),
           (.systemMuted, .resumed), (.started, .stopped), (.resumed, .stopped), (.systemMuted, .stopped):
        return true
      default:
        return false
      }
    }
  }

  public enum ReadFailure: String, Codable, Sendable {
    case readFailed = "read_failed", deviceLost = "device_lost", permission, unknown
  }

  public enum SyncResult: String, Codable, Sendable {
    case succeeded, waiting, skipped, revoked, failed

    var outcome: OperationRecorder.Outcome {
      switch self {
      case .succeeded: .succeeded
      case .waiting: .unknown
      case .skipped, .revoked: .cancelled
      case .failed: .failed
      }
    }
  }

  case recordingState(RecordingState)
  case readFailure(ReadFailure)
  case syncResult(SyncResult)
  case button(DiagnosticButton)

  public struct Capabilities: Decodable, Sendable {
    private let recent_events: Int?
    public var supportsRecentEvents: Bool { recent_events == 1 }
  }

  var operation: DiagnosticOperation {
    switch self {
    case .recordingState: .recordingState
    case .readFailure: .recordingReadFailure
    case .syncResult: .syncResult
    case .button: .button
    }
  }

  var outcome: OperationRecorder.Outcome {
    switch self {
    case .recordingState, .button: .succeeded
    case .readFailure: .failed
    case .syncResult(let result): result.outcome
    }
  }

  static func hasExpiredEvent(in body: [String: DeviceJSON]?, at date: Date) -> Bool {
    let cutoff = Int64((date.timeIntervalSince1970 - retention) * 1000)
    return body?["events"]?.arrayValue?.contains { wire in
      guard let fields = wire.objectValue, let name = fields["operation"]?.stringValue,
            DiagnosticOperation(rawValue: name)?.isRecent == true, case .int(let at) = fields["at_ms"] else { return false }
      return at <= cutoff
    } ?? false
  }

  init?(operation: DiagnosticOperation, attrs: [String: DeviceJSON]) {
    guard attrs.count == 1 else { return nil }
    switch operation {
    case .recordingState:
      guard let value = attrs["recording_state"]?.stringValue.flatMap(RecordingState.init(rawValue:)) else { return nil }
      self = .recordingState(value)
    case .recordingReadFailure:
      guard let value = attrs["error_code"]?.stringValue.flatMap(ReadFailure.init(rawValue:)) else { return nil }
      self = .readFailure(value)
    case .syncResult:
      guard let value = attrs["sync_result"]?.stringValue.flatMap(SyncResult.init(rawValue:)) else { return nil }
      self = .syncResult(value)
    case .button:
      guard let value = attrs["button_id"]?.stringValue.flatMap(DiagnosticButton.init(rawValue:)) else { return nil }
      self = .button(value)
    default:
      return nil
    }
  }

}
