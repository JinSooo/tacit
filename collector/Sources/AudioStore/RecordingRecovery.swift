import CollectorCore
import CryptoKit
import Foundation

public struct RecoverableRecording: Sendable, Identifiable {
  public let id: String
  public let start: String
  public let end: String
  public let reason: AudioStatus
  public let version: String
  public let clips: [Clip]

  public struct Clip: Codable, Sendable, Identifiable {
    public let segment: AudioSegment
    public let fingerprint: String
    public var id: String { segment.file }
  }

  public func request(for clips: [Clip]) -> RecordingRecoveryRequest {
    .init(id: id, start: start, version: version, clips: clips, nonce: UUID())
  }
}

public struct RecordingRecoveryRequest: Codable, Sendable {
  public let id: String
  public let start: String
  public let version: String
  public let clips: [RecoverableRecording.Clip]
  public let nonce: UUID

  public var locator: String { "\(start.prefix(10))/\(id)/\(nonce.uuidString)" }
}

public enum RecordingRecoveryError: Error {
  case expired, unavailable, noSpeech, pending, unconfirmedSelection
}

extension AudioStore {
  public func recoverableRecordings(from: Date, to: Date, retentionDays: Int,
                                    purgeBefore: Date?, deleting: [String]) throws -> [RecoverableRecording] {
    try withRecoveryListing { listingFingerprint in
      try recoveryMetadata(from: from, to: to).compactMap { meta in
        guard try isLegacy(directory(for: meta)), let start = AudioPolicy.date(meta.t_start), start >= from, start < to,
              let end = meta.t_end, meta.canRecoverRecording, !deleting.contains(meta.id),
              !AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: retentionDays, purgeBefore: purgeBefore) else { return nil }
        let retained = try recoveryFingerprints(in: meta, read: listingFingerprint)
        let clips = recoveryEligible(meta, retained: Set(retained.keys)).map {
          RecoverableRecording.Clip(segment: $0, fingerprint: retained[$0.file]!)
        }
        guard !clips.isEmpty else { return nil }
        return .init(id: meta.id, start: meta.t_start, end: end, reason: meta.status,
                     version: Self.fingerprint(try meta.encoded()), clips: clips)
      }
      .sorted { AudioPolicy.date($0.start)! < AudioPolicy.date($1.start)! }
    }
  }

  /// Checks the confirmed metadata before model preparation. Clip bytes are verified in resolveRecovery.
  public func recoveryMetadata(for request: RecordingRecoveryRequest) throws -> AudioMetadata {
    let directory = try recoveryDirectory(day: String(request.start.prefix(10)), id: request.id)
    guard try isLegacy(directory), let meta = try? readMetadata(at: directory, readOnly: true), meta.canRecoverRecording,
          Self.fingerprint(try meta.encoded()) == request.version, !request.clips.isEmpty,
          Set(request.clips.map(\.id)).count == request.clips.count else { throw RecordingRecoveryError.expired }
    return meta
  }

  /// Returns the still-retained context for local echo/speaker analysis and the exact clips approved for transcription.
  public func resolveRecovery(_ request: RecordingRecoveryRequest) throws -> (original: AudioMetadata, context: AudioMetadata, selected: [String: RecoverableRecording.Clip]) {
    let meta = try recoveryMetadata(for: request)
    let retained = try recoveryFingerprints(in: meta) { try? readRecoverySegment(at: $0).fingerprint }
    let available = recoveryEligible(meta, retained: Set(retained.keys))
    var selected: [String: RecoverableRecording.Clip] = [:]
    for clip in request.clips {
      guard available.contains(clip.segment), retained[clip.id] == clip.fingerprint else {
        throw RecordingRecoveryError.expired
      }
      selected[clip.id] = clip
    }
    var context = meta
    context.segments = meta.segments.filter { retained[$0.file] != nil }
    return (meta, context, selected)
  }

  /// 试听一个片段只核对这一段：其余片段看文件在不在来判断能不能放，不逐个解密。
  /// 一场录音可能有几百段，整场核对一遍要几秒，每点一下都这样就像卡住（2026-12-07）。
  /// 转写仍走 resolveRecovery，逐段核对。
  public func resolveRecoveryPlayback(_ request: RecordingRecoveryRequest) throws -> (meta: AudioMetadata, clip: RecoverableRecording.Clip) {
    let meta = try recoveryMetadata(for: request)
    guard request.clips.count == 1, let clip = request.clips.first else { throw RecordingRecoveryError.expired }
    // 能不能放只取决于这一段在不在、和它重叠的会议声音在不在；连播几百段时不必每段都把整场的文件查一遍。
    guard let start = AudioPolicy.date(clip.segment.t_start), let end = AudioPolicy.date(clip.segment.t_end) else {
      throw RecordingRecoveryError.expired
    }
    let directory = try self.directory(for: meta)
    let relevant = meta.segments.filter { segment in
      segment == clip.segment || segment.track == .sys
        && start < AudioPolicy.date(segment.t_end)! && AudioPolicy.date(segment.t_start)! < end
    }
    let pack = try AudioPack(CutDisk(directory: directory, key: key), cache: packCache)
    let present = Set(relevant.map(\.file).filter {
      if let pack { return pack.index[$0] != nil }
      return FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path)
    })
    guard recoveryEligible(meta, retained: present).contains(clip.segment) else { throw RecordingRecoveryError.expired }
    return (meta, clip)
  }

  public func saveRecoveryRequest(_ request: RecordingRecoveryRequest) throws {
    let url = try recoveryRequestURL(request.locator)
    try writePrivateData(JSONEncoder().encode(request), to: url)
  }

  public func takeRecoveryRequest(_ locator: String) throws -> RecordingRecoveryRequest {
    let url = try recoveryRequestURL(locator)
    guard let request = try? JSONDecoder().decode(RecordingRecoveryRequest.self, from: readPrivateData(at: url, migrate: false)),
          request.locator == locator, !request.clips.isEmpty else { throw RecordingRecoveryError.expired }
    try FileManager.default.removeItem(at: url)
    return request
  }

  public func discardRecoveryRequest(_ locator: String) {
    if let url = try? recoveryRequestURL(locator) { try? FileManager.default.removeItem(at: url) }
  }

  private func recoveryEligible(_ meta: AudioMetadata, retained: Set<String>) -> [AudioSegment] {
    let missingSystem = meta.segments.filter { $0.track == .sys && !retained.contains($0.file) }
    return meta.segments.filter { clip in
      guard retained.contains(clip.file), clip.track == .mic || meta.isMeeting(clip) else { return false }
      // Without the overlapping system clip, a microphone echo could be mistaken for speech.
      guard clip.track == .mic else { return true }
      let start = AudioPolicy.date(clip.t_start)!, end = AudioPolicy.date(clip.t_end)!
      return !missingSystem.contains { start < AudioPolicy.date($0.t_end)! && AudioPolicy.date($0.t_start)! < end }
    }
    .sorted { ($0.t_start, $0.file) < ($1.t_start, $1.file) }
  }

  private func recoveryFingerprints(in meta: AudioMetadata, read: (URL) -> String?) throws -> [String: String] {
    let directory = try self.directory(for: meta)
    var retained: [String: String] = [:]
    for segment in meta.segments {
      if let fingerprint = read(directory.appendingPathComponent(segment.file)) {
        retained[segment.file] = fingerprint
      }
    }
    return retained
  }

  func recoveryDirectory(day: String, id: String) throws -> URL {
    guard day.range(of: "^\\d{4}-\\d{2}-\\d{2}$", options: .regularExpression) != nil,
          AudioPolicy.validID(id) else { throw RecordingRecoveryError.expired }
    let parent = root.appendingPathComponent(day, isDirectory: true)
    guard let info = try? parent.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
          info.isDirectory == true, info.isSymbolicLink != true else { throw RecordingRecoveryError.expired }
    return parent.appendingPathComponent(id, isDirectory: true)
  }

  private func recoveryRequestURL(_ locator: String) throws -> URL {
    let parts = locator.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 3, let nonce = UUID(uuidString: String(parts[2])),
          nonce.uuidString == parts[2] else { throw RecordingRecoveryError.expired }
    return try recoveryDirectory(day: String(parts[0]), id: String(parts[1]))
      .appendingPathComponent("retry-\(nonce.uuidString).json")
  }

  private static func fingerprint(_ bytes: Data) -> String {
    Data(SHA256.hash(data: bytes)).base64EncodedString()
  }
}
