import Foundation

public enum AudioTrack: String, Codable, Sendable { case mic, sys }
public enum AudioStatus: String, Codable, Sendable { case open, closed, waiting_me, skipped, done, failed }
public enum AudioError: Error { case invalidMetadata, invalidTransition, invalidPath, busy, keychain(Int32), codec(Int32) }

public struct AudioSegment: Codable, Hashable, Sendable {
  public var file: String
  public var track: AudioTrack
  public var t_start: String
  public var t_end: String
  public var dbfs: Double
  public init(file: String, track: AudioTrack, start: Date, end: Date, dbfs: Double) {
    self.file = file; self.track = track
    let formatter = ISO8601DateFormatter()
    formatter.timeZone = .current
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    t_start = formatter.string(from: start); t_end = formatter.string(from: end)
    self.dbfs = dbfs
  }

  public var coverageEnd: Date? {
    // Recordings saved before fractional timestamps occupied the entire persisted end second.
    AudioPolicy.date(t_end).map { t_end.contains(".") ? $0 : $0.addingTimeInterval(1) }
  }
}

public struct MeetingMicrophonePeriod: Codable, Equatable, Sendable {
  public let app: String
  public let start: Date
  public let end: Date

  public init(app: String, start: Date, end: Date) {
    self.app = app; self.start = start; self.end = end
  }

  func overlaps(start: Date, end: Date) -> Bool { start < self.end && self.start < end }
}

public struct AudioMetadata: Codable, Equatable, Sendable {
  public var id: String
  public var t_start: String
  public var t_end: String?
  public var segments: [AudioSegment]
  public var meeting_apps: [String]
  /// Missing in recordings captured before meeting times were tracked. An empty array means no observed meeting.
  public var meeting_periods: [MeetingMicrophonePeriod]?
  public private(set) var status: AudioStatus
  public var updated_at: String
  /// Last known activity of this capture, independent of transcription and recovery times.
  /// Old recordings have only their audio blocks. No migration or clock inference on reopen.
  fileprivate var captureActiveThrough: Date?

  /// A live recorder saves its exclusion before acknowledging a purge.
  /// A stranded open file, by itself, is not evidence of ongoing capture.
  package func needsCaptureProtection(before cutoff: Date) -> Bool {
    status == .open && (AudioPolicy.date(t_start) ?? .distantPast) < cutoff &&
      (captureActiveThrough ?? .distantPast) < cutoff
  }

  @discardableResult
  package mutating func noteCaptureActive(through date: Date) -> Bool {
    guard status == .open, date > (captureActiveThrough ?? .distantPast) else { return false }
    captureActiveThrough = date
    return true
  }

  package mutating func closeCapture(at date: Date) throws {
    try transition(to: .closed, at: date)
    captureActiveThrough = max(date, captureActiveThrough ?? .distantPast)
  }
  public private(set) var error: String?
  public private(set) var attempts: Int?
  /// Set by the worker when the hub explicitly accepts a nonempty transcript.
  public private(set) var saved_transcript_id: String?
  /// Written before unlinking segments so worker retries never read partly removed audio.
  public private(set) var removing_original_audio: Bool?
  /// The successful retry may cover only part of the retained conversation.
  public private(set) var manually_recovered: Bool?
  package var relisten: AudioRelistenIndex?

  public init(id: String = ULID.make(), start: Date) {
    self.id = id; t_start = LocalTime.iso(start); t_end = nil; segments = []; meeting_apps = []
    status = .open; updated_at = t_start
  }

  public var hasMeetingContext: Bool {
    guard let periods = meeting_periods else { return !meeting_apps.isEmpty }
    // An app may have opened its input entirely within a silence gap.
    return !periods.isEmpty && segments.contains(where: isMeeting)
  }
  public var hasTimedMeeting: Bool { meeting_periods != nil && hasMeetingContext }

  public func isMeeting(_ segment: AudioSegment) -> Bool {
    guard let meeting_periods else { return !meeting_apps.isEmpty }
    guard let start = AudioPolicy.date(segment.t_start), let end = segment.coverageEnd else { return false }
    return meeting_periods.contains { $0.overlaps(start: start, end: end) }
  }
  public mutating func transition(to next: AudioStatus, at date: Date, error: String? = nil) throws {
    let allowed: Bool
    switch status {
    case .open: allowed = next == .closed && t_end != nil
    case .closed, .waiting_me: allowed = [.waiting_me, .skipped, .done, .failed].contains(next)
    case .failed: allowed = (attempts ?? 0) < 3 && [.waiting_me, .skipped, .done, .failed].contains(next)
    case .skipped, .done: allowed = false
    }
    guard allowed, next != .failed || error != nil else { throw AudioError.invalidTransition }
    if next == .failed { attempts = (attempts ?? 0) + 1 }
    self.error = next == .failed ? error : nil; status = next; updated_at = LocalTime.iso(date)
  }

  public var canRecoverRecording: Bool {
    removing_original_audio != true && (status == .skipped || (status == .failed && attempts == 3))
  }

  /// An explicitly selected recovery completed. Automatic transitions retain their existing retry limit.
  public mutating func finishRecovery(at date: Date) throws {
    guard canRecoverRecording else { throw AudioError.invalidTransition }
    status = .done; error = nil; updated_at = LocalTime.iso(date); manually_recovered = true
  }

  public mutating func confirmSavedTranscript(_ recordID: String, receipt: DeliveryReceipt, hasSpeech: Bool) {
    if hasSpeech, receipt.accepted == 1 { recordSavedTranscript(recordID) }
  }

  /// The caller has read the matching nonempty transcript from the hub.
  public mutating func recordSavedTranscript(_ recordID: String) {
    if status == .done, AudioPolicy.validID(recordID) { saved_transcript_id = recordID }
  }

  public mutating func beginOriginalAudioRemoval() throws {
    guard status == .done, saved_transcript_id != nil, manually_recovered != true else { throw AudioError.invalidTransition }
    removing_original_audio = true
    relisten = nil
  }
  public func encoded() throws -> Data {
    try validate()
    // 未结束的 t_end 必须显式写 null，便于其他进程读取。
    let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
    let data = try encoder.encode(self)
    var json = try JSONSerialization.jsonObject(with: data) as! [String: Any]
    if t_end == nil { json["t_end"] = NSNull() }
    return try JSONSerialization.data(withJSONObject: json, options: [.sortedKeys])
  }
  public static func decode(_ data: Data) throws -> Self {
    let value = try JSONDecoder().decode(Self.self, from: data); try value.validate(); return value
  }
  public func validate() throws {
    guard (attempts.map { (0...3).contains($0) } ?? true), status != .failed || error != nil,
          saved_transcript_id.map({ status == .done && AudioPolicy.validID($0) }) ?? true,
          removing_original_audio != true || saved_transcript_id != nil,
          meeting_periods?.allSatisfy({ !$0.app.isEmpty && $0.start < $0.end }) ?? true,
          AudioPolicy.validID(id), let start = AudioPolicy.date(t_start), AudioPolicy.date(updated_at) != nil,
          status == .open ? t_end == nil : (AudioPolicy.date(t_end).map { $0 >= start } ?? false),
          segments.allSatisfy({ segment in
            segment.file.range(of: "^\(segment.track.rawValue)-[0-9]{4,}\\.enc$", options: .regularExpression) != nil &&
            segment.dbfs.isFinite && AudioPolicy.date(segment.t_start) != nil &&
            (AudioPolicy.date(segment.t_end).map { $0 >= AudioPolicy.date(segment.t_start)! } ?? false)
          }) else { throw AudioError.invalidMetadata }
  }
}

public enum AudioPolicy {
  public static func validID(_ id: String) -> Bool { id.range(of: "^[0-9A-HJKMNP-TV-Z]{26}$", options: .regularExpression) != nil }
  public static func date(_ text: String?) -> Date? {
    guard let text else { return nil }
    return LocalTime.fastRFC3339(text) ?? plain.date(from: text) ?? fractional.date(from: text)
  }
  // 格式器只作兜底；ISO8601DateFormatter 线程安全，复用避免每次初始化 ICU。
  private static let plain = ISO8601DateFormatter()
  private static let fractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter(); f.formatOptions.insert(.withFractionalSeconds); return f
  }()
  public static func shouldDelete(_ meta: AudioMetadata, now: Date, retentionDays: Int, purgeBefore: Date? = nil,
                                  preservingPending: Bool = false) -> Bool {
    guard meta.status != .open, let end = date(meta.t_end) else { return false }
    // Conversation timestamps may be rounded down to seconds. A later segment still belongs
    // to this recording, even if a delayed cleanup arrived in the same second.
    if let purgeBefore, end < purgeBefore, (meta.captureActiveThrough ?? .distantPast) < purgeBefore,
       meta.segments.allSatisfy({ ($0.coverageEnd ?? .distantFuture) < purgeBefore }) { return true }
    if preservingPending, [.closed, .waiting_me, .failed].contains(meta.status) { return false }
    return retentionDays > 0 && end < now.addingTimeInterval(-Double(retentionDays) * 86400)
  }
}

/// 两路共享的边界；用样本时间而不是 VAD 回调到达时间。
public struct ConversationBoundary {
  public private(set) var lastSpeechEnd: Date?
  public init() {}
  public func shouldClose(at date: Date) -> Bool { lastSpeechEnd.map { date.timeIntervalSince($0) >= 60 } ?? false }
  public mutating func observe(start: Date, end: Date) -> Bool {
    let split = shouldClose(at: start)
    lastSpeechEnd = max(lastSpeechEnd ?? end, end)
    return split
  }
  public mutating func reset() { lastSpeechEnd = nil }
}

public struct MicrophoneHealth {
  private var quietSince: Date?
  public private(set) var warning = false
  public init() {}
  public mutating func observe(dbfs: Double, start: Date, end: Date, enabled: Bool) {
    guard enabled, dbfs.isFinite, dbfs < -70 else { reset(); return }
    if quietSince == nil { quietSince = start }
    warning = end.timeIntervalSince(quietSince!) >= 600
  }
  public mutating func reset() { quietSince = nil; warning = false }
}

/// 麦克风在没人说话时的音量分布（按 2 dB 分桶累计秒数），只写进采集端状态文件供排查，用来定“低于底噪就不跑 VAD”的门槛。
/// 只累计 VAD 不在人声段里的缓冲；数字静音单独计，不混进底噪。
public struct MicrophoneLevelHistogram: Equatable {
  public private(set) var seconds: [Int: Double] = [:]
  public private(set) var silentSeconds = 0.0
  public init() {}
  public mutating func observe(dbfs: Double, duration: Double) {
    guard duration > 0, duration.isFinite else { return }
    guard dbfs.isFinite, dbfs > -150 else { silentSeconds += duration; return }
    let bucket = Int((min(dbfs, 0) / 2).rounded(.down)) * 2
    seconds[bucket, default: 0] += duration
  }
  /// 状态文件里的形式：键是桶下沿（"-64" 表示 [-64, -62)），值保留到 0.1 秒。
  public var json: [String: Any] {
    ["bucket_db": 2, "silent_seconds": (silentSeconds * 10).rounded() / 10,
     "seconds": Dictionary(uniqueKeysWithValues: seconds.map { (String($0.key), ($0.value * 10).rounded() / 10) })]
  }
}

/// 有没有录完、等着转写的对话。扫描全部 meta.json 很慢，最多每分钟扫一次；
/// 两次扫描之间沿用上次的结论，而不是当作"没有"——同一秒里会问两次（先决定要不要同步，同步回来再决定要不要启动转写），
/// 第二次问到时扫描还在冷却中，以前会答"没有"，转写进程就再也起不来。
public struct PendingWorkScan {
  public private(set) var lastScan = Date.distantPast
  public private(set) var found = false
  public init() {}
  public mutating func check(at now: Date, interval: TimeInterval = 60, scan: () -> Bool) -> Bool {
    if now.timeIntervalSince(lastScan) >= interval { lastScan = now; found = scan() }
    return found
  }
  /// 转写进程跑完以后，要重新扫一次才知道还有没有剩下的。
  public mutating func invalidate() { lastScan = .distantPast; found = false }
}
