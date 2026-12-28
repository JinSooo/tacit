import CollectorCore
import Foundation

/// `audio.cut.register` from docs/contracts.md 6.15. Positions only: no text,
/// names or paths. Times are integer microseconds relative to the root's start.
public struct SegmentRegistration: Encodable, Equatable, Sendable {
  public struct Line: Encodable, Equatable, Sendable {
    public let line: Int
    public let span: [Int64]
  }
  public struct Track: Encodable, Equatable, Sendable {
    public let id: String
    public let anchors: [[Int64]]
  }
  public var v = 1
  public var capability = "audio_cut_v1"
  public let origin, root: String
  public let generation: Int
  public let manifest, start: String
  public let span: [Int64]
  public let lines: [Line]
  public let tracks: [Track]

  public func json() throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return try encoder.encode(self)
  }
}

extension SegmentRange {
  /// The inverse of `frames`: the exact time of a frame boundary, rounded inward
  /// so that mapping the line back with outward rounding returns the same frames.
  static func micros(_ frame: Int, anchors: [Anchor], roundUp: Bool) throws -> Int64 {
    for (a, b) in zip(anchors, anchors.dropFirst()) where a.frame <= frame && frame <= b.frame {
      guard a.us < b.us, a.frame < b.frame else { throw SegmentCutError.needsReview }
      let product = Int64(frame - a.frame).multipliedFullWidth(by: b.us - a.us)
      let (q, r) = Int64(b.frame - a.frame).dividingFullWidth(product)
      let (value, overflow) = a.us.addingReportingOverflow(q + (roundUp && r != 0 ? 1 : 0))
      guard !overflow else { throw SegmentCutError.needsReview }
      return value
    }
    throw SegmentCutError.needsReview
  }

  /// Same arithmetic as the hub: whole seconds plus at most six fraction digits.
  static func exactMicros(_ text: String) -> Int64? {
    let pattern = try! NSRegularExpression(pattern: #"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$"#)
    let source = text as NSString
    guard let match = pattern.firstMatch(in: text, range: NSRange(location: 0, length: source.length)),
          let whole = AudioPolicy.date(source.substring(with: match.range(at: 1)) + source.substring(with: match.range(at: 3)))
    else { return nil }
    let digits = match.range(at: 2).location == NSNotFound ? "" : source.substring(with: match.range(at: 2))
    guard !digits.dropFirst(6).contains(where: { $0 != "0" }) else { return nil }
    let fraction = Int64(String(digits.prefix(6)).padding(toLength: 6, withPad: "0", startingAt: 0)) ?? 0
    let seconds = whole.timeIntervalSince1970
    guard seconds == seconds.rounded(), abs(seconds) < 9e12 else { return nil }
    return Int64(seconds) * 1_000_000 + fraction
  }
}

extension AudioStore {
  private func registeredURL(_ meta: AudioMetadata) throws -> URL {
    try directory(for: meta).appendingPathComponent(".cut-registered")
  }

  /// Builds the registration for a finished, accepted original root. Old recordings
  /// without proofs and replaced generations are never registered.
  public func segmentRegistration(for meta: AudioMetadata) throws -> SegmentRegistration {
    let mapping = try segmentMapping(for: meta)
    guard mapping.generation == 0, AudioPolicy.validID(mapping.originID), AudioPolicy.validID(mapping.originalRootID),
          let end = meta.t_end, let start = SegmentRange.exactMicros(meta.t_start),
          let finish = SegmentRange.exactMicros(end), start <= finish,
          let lastBlock = mapping.blocks.compactMap({ $0.anchors.last?.us }).max() else { throw SegmentCutError.needsReview }
    // Metadata ends at a whole second. Include even blocks with no transcribed line.
    let span = max(finish, lastBlock) - start
    var tracks: [SegmentRegistration.Track] = []
    var blocks: [String: SegmentMapping.Block] = [:]
    for (index, block) in mapping.blocks.enumerated() {
      guard block.anchors.count >= 2 else { throw SegmentCutError.needsReview }
      blocks[block.file] = block
      tracks.append(.init(id: "\(block.track.rawValue)-\(index)",
                          anchors: block.anchors.map { [$0.us - start, Int64($0.frame)] }))
    }
    // The hub sees only time intervals. Check actual track identity here,
    // before discarding the file-to-line mapping.
    var trackEnd: [AudioTrack: Int64] = [:]
    let lines = try mapping.lines.sorted { $0.index < $1.index }.map { line -> SegmentRegistration.Line in
      guard let block = blocks[line.file], !line.frames.isEmpty else { throw SegmentCutError.needsReview }
      let anchors = block.anchors
      let lower = try SegmentRange.micros(line.frames.lowerBound, anchors: anchors, roundUp: true) - start
      let upper = try SegmentRange.micros(line.frames.upperBound, anchors: anchors, roundUp: false) - start
      guard (trackEnd[block.track] ?? 0) <= lower, lower < upper, upper <= span else { throw SegmentCutError.needsReview }
      trackEnd[block.track] = upper
      return .init(line: line.index, span: [lower, upper])
    }
    guard !lines.isEmpty, Set(lines.map(\.line)).count == lines.count else { throw SegmentCutError.needsReview }
    return SegmentRegistration(origin: mapping.originID, root: mapping.originalRootID, generation: mapping.generation,
                               manifest: SegmentDeleteSync.Entry.proof(mapping.fileVersion), start: String(start),
                               span: [0, span], lines: lines, tracks: tracks)
  }

  /// Done recordings with line proofs that the hub has not accepted yet.
  public func segmentRegistrationPending(_ meta: AudioMetadata) -> Bool {
    guard meta.status == .done, meta.saved_transcript_id != nil || meta.manually_recovered == true,
          let dir = try? directory(for: meta), let registered = try? registeredURL(meta) else { return false }
    let manager = FileManager.default
    return manager.fileExists(atPath: dir.appendingPathComponent(".cut-lines").path) &&
      !manager.fileExists(atPath: registered.path)
  }

  /// Written after the hub's 200, or after a final rejection, so that it is not retried.
  public func markSegmentRegistered(_ meta: AudioMetadata) throws {
    try DurableFile.write(Data(), to: registeredURL(meta))
  }

  /// Recordings that still hold a durable lock, with the receipt prepared for the hub.
  public func pendingSegmentCuts() throws -> [(meta: AudioMetadata, progress: SegmentProgress)] {
    try pendingSegmentCuts(skippingDamaged: false)
  }

  /// Polling can service each readable journal independently. Never infer that
  /// an origin is absent from this list: it also omits fenced, unreadable items.
  package func pendingSegmentCuts(skippingDamaged: Bool) throws -> [(meta: AudioMetadata, progress: SegmentProgress)] {
    let directories = try cutDirectories()
    return try directories.compactMap { dir in
      let disk = CutDisk(directory: dir, key: key)
      do {
        guard let progress = try disk.journal().progress else { return nil }
        guard progress.originID == disk.id else { throw SegmentCutError.conflict }
        return (try cutMetadata(disk), progress)
      } catch where skippingDamaged { return nil }
    }
  }

  private func recordingDays() throws -> [URL] {
    try rejectLink(root)
    return try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).filter { day in
      guard day.lastPathComponent.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil else { return false }
      _ = try stamp(day, type: S_IFDIR)
      return true
    }
  }

  /// A missing journal, a busy recording or a damaged file is not an expired directory.
  private func recordingDisk(origin: String) throws -> CutDisk? {
    guard AudioPolicy.validID(origin) else { throw SegmentCutError.conflict }
    var found: CutDisk?
    for day in try recordingDays() {
      let dir = day.appendingPathComponent(origin, isDirectory: true)
      do { _ = try stamp(dir, type: S_IFDIR) }
      catch let error as POSIXError where error.code == .ENOENT { continue }
      guard found == nil else { throw SegmentCutError.conflict }
      found = CutDisk(directory: dir, key: key)
    }
    return found
  }

  /// A different origin must not start a second preparation or masquerade as
  /// an expired recording. Even a damaged journal can have a named commit.
  private func deliveryDisk(origin: String, opID: String) throws -> CutDisk? {
    guard AudioPolicy.validID(opID) else { throw SegmentCutError.conflict }
    let target = try recordingDisk(origin: origin)
    for dir in try cutDirectories() where dir.lastPathComponent != origin {
      let disk = CutDisk(directory: dir, key: key)
      if let state = try? disk.journal() {
        guard state.progress?.opID != opID, state.receipts[opID] == nil else { throw SegmentCutError.conflict }
      } else if try disk.exists(dir.appendingPathComponent(Self.commitName(opID))) {
        throw SegmentCutError.blocked
      }
    }
    return target
  }

  /// Only the authenticated recorder path may look behind a preparation fence.
  package func prepareSegmentCut(_ request: SegmentDeleteSync.Preparation, hub: String, device: String,
                                 barriers: SegmentCutBarriers) throws -> SegmentProgress {
    guard let task = request.prepare.first, let disk = try deliveryDisk(origin: task.origin, opID: request.op) else {
      throw SegmentCutError.needsReview
    }
    let (meta, plan) = try disk.locked {
      let state = try disk.journal()
      guard state.removing == nil else { throw SegmentCutError.blocked }
      if let progress = state.progress {
        guard progress.phase == .prepared, progress.seq == nil, progress.opID == request.op,
              progress.hub == hub, progress.originID == task.origin,
              let candidate = state.candidate, progress.manifestVersion == candidate.digest else {
          throw SegmentCutError.conflict
        }
      }
      let meta = try cutMetadata(disk)
      let mapping = try source(meta, disk, state.active).mapping
      return (meta, try request.plan(hub: hub, device: device, mapping: mapping))
    }
    // Under the worker and recording locks, prepare rechecks the full frozen plan,
    // the source version and all candidate audio before reusing a proof.
    return try prepareSegmentCut(plan, for: meta, barriers: barriers)
  }

  /// nil means the recording itself is gone, never merely hidden from a scan.
  package func segmentCutDelivery(_ opID: String, origin: String) throws -> (AudioMetadata, SegmentProgress)? {
    guard let disk = try deliveryDisk(origin: origin, opID: opID) else { return nil }
    return try disk.locked {
      let state = try disk.journal()
      guard state.removing == nil, let progress = state.progress ?? state.receipts[opID],
            progress.opID == opID, progress.originID == origin, state.progress != nil || progress.phase == .acked
      else { throw SegmentCutError.blocked }
      return (try cutMetadata(disk), progress)
    }
  }

  /// A finished operation keeps its receipt so that a lost acknowledgement can be resent.
  public func segmentCutReceipt(_ opID: String, for meta: AudioMetadata) throws -> SegmentProgress? {
    try disk(for: meta).journal().receipts[opID]
  }

  /// The authenticated commit's surviving fragments, kept with the recording so that
  /// a restart can install them before the network answers again. IDs and times only.
  public struct SegmentCutCommit: Codable, Equatable, Sendable {
    public let root: String
    public let references: [SegmentPlaybackReference]
    public init(root: String, references: [SegmentPlaybackReference]) {
      self.root = root; self.references = references
    }
  }

  private func cutDisk(origin: String) throws -> CutDisk {
    guard let disk = try recordingDisk(origin: origin),
          try disk.exists(disk.stateURL) || disk.exists(disk.fenceURL) ||
              disk.exists(disk.directory.appendingPathComponent(".cut-write")) else {
      throw SegmentCutError.blocked
    }
    return disk
  }

  private static func commitName(_ opID: String) throws -> String {
    guard opID.range(of: "^[0-9A-Za-z-]{1,64}$", options: .regularExpression) != nil else { throw SegmentCutError.conflict }
    return ".cut-commit-" + opID
  }

  public func saveSegmentCutCommit(_ commit: SegmentCutCommit, opID: String, origin: String) throws {
    let disk = try cutDisk(origin: origin)
    let name = try Self.commitName(opID)
    try disk.publish(disk.seal(JSONEncoder().encode(commit), name), to: disk.directory.appendingPathComponent(name))
  }

  public func segmentCutCommit(_ opID: String, origin: String) throws -> SegmentCutCommit? {
    let disk = try cutDisk(origin: origin)
    let name = try Self.commitName(opID)
    let url = disk.directory.appendingPathComponent(name)
    guard try disk.exists(url) else { return nil }
    return try JSONDecoder().decode(SegmentCutCommit.self, from: disk.openBox(disk.bytes(url), name))
  }

  public func removeSegmentCutCommit(_ opID: String, origin: String) throws {
    let disk = try cutDisk(origin: origin)
    try disk.remove(disk.directory.appendingPathComponent(Self.commitName(opID)))
  }

  /// The recording that the hub's preparation names, if this Mac recorded it.
  public func segmentCutRecording(origin: String) throws -> AudioMetadata? {
    guard AudioPolicy.validID(origin) else { return nil }
    return try conversations(readOnly: true).first { $0.id == origin }
  }
}
