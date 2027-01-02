import CollectorCore
import CryptoKit
import Darwin
import Foundation

public struct SegmentMapping: Sendable {
  public struct Block: Sendable {
    public let file: String
    public let track: AudioTrack
    public let anchors: [SegmentRange.Anchor]
  }
  public let originID, originalRootID: String
  public let generation: Int
  public let fileVersion: Data
  public let blocks: [Block]
  public let lines: [SegmentLocator]
}

/// S authenticates the hub, linked members, revisions and this frozen plan.
/// Times use the same absolute microsecond clock returned by mapping().
public struct SegmentCutPlan: Codable, Equatable, Sendable {
  public let hub, opID, originID: String
  public let oldGeneration, newGeneration: Int
  public let fileVersion: Data
  public let cutUs: Range<Int64>
  public let lineIndices: Set<Int>
  public init(hub: String, opID: String, mapping: SegmentMapping, newGeneration: Int,
              cutUs: Range<Int64>, lineIndices: Set<Int>) {
    self.hub = hub; self.opID = opID; originID = mapping.originID
    oldGeneration = mapping.generation; self.newGeneration = newGeneration
    fileVersion = mapping.fileVersion; self.cutUs = cutUs; self.lineIndices = lineIndices
  }
}

public struct SegmentProgress: Codable, Equatable, Sendable {
  public enum Phase: String, Codable, Sendable {
    case staging, verified, prepared, blocked, switched, purging, cleaned, acked, aborted
  }
  public let hub, opID, originID: String
  public let oldGeneration, newGeneration: Int
  public fileprivate(set) var phase: Phase
  public fileprivate(set) var manifestVersion: Data?
  public fileprivate(set) var seq: Int64?
}

public enum SegmentDecision: Sendable {
  case unknown, aborted, committed(seq: Int64, manifestVersion: Data)
}

/// The authenticated commit supplies the complete surviving set for this
/// recording. Source references are opaque and never used as paths.
public struct SegmentPlaybackReference: Codable, Equatable, Sendable {
  public let recordID, sourceRef: String
  public let startUs, endUs: Int64
  public init(recordID: String, sourceRef: String, startUs: Int64, endUs: Int64) {
    self.recordID = recordID; self.sourceRef = sourceRef
    self.startUs = startUs; self.endUs = endUs
  }
}

/// Callbacks are synchronous barriers, not notifications. S must drain playback
/// and outbound buffers, then durably install and verify the matching text
/// generation. All callbacks must tolerate a retry after an ambiguous return.
public struct SegmentCutBarriers {
  let drain: (String) throws -> Void
  let install: (SegmentProgress) throws -> [SegmentPlaybackReference]
  let acknowledge: (SegmentProgress) throws -> Void
  public init(drain: @escaping (String) throws -> Void, install: @escaping (SegmentProgress) throws -> [SegmentPlaybackReference],
              acknowledge: @escaping (SegmentProgress) throws -> Void) {
    self.drain = drain; self.install = install; self.acknowledge = acknowledge
  }
}

struct CutManifest: Codable {
  var generation: Int
  var timings: [String: CutTiming]
  var blocks: [String: CutBlock]
  var lines: [SegmentLocator]

  func samples(_ file: String, on disk: CutDisk, decode: (Data) throws -> [Float] = AudioCodec.decode) throws -> [Float] {
    guard let timing = timings[file] else { throw SegmentCutError.damaged }
    if let block = blocks[file] {
      guard block.file == file, block.generation <= generation, block.timing == timing else { throw SegmentCutError.damaged }
      return try block.read(on: disk)
    }
    let data = try disk.bytes(disk.directory.appendingPathComponent(file))
    guard CutDisk.digest(data) == timing.ciphertext else { throw SegmentCutError.damaged }
    let aac = try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: disk.key)
    return try timing.validSamples(decode(aac), priming: AudioCodec.measuredPriming)
  }
}

struct CutHead: Codable, Equatable {
  let generation: Int
  let digest: Data
}

struct CutJournal: Codable {
  var playback: [SegmentPlaybackReference] = []
  // An existing local choice follows only the surviving, authenticated
  // pieces. It has no effect while the original is live or a cut is pending.
  var keptRemainder: KeptRemainder?
  var active: CutHead?
  var plan: SegmentCutPlan?
  var progress: SegmentProgress?
  var candidate: CutHead?
  var receipts: [String: SegmentProgress] = [:]
  /// A kept piece whose span is already cut out of `active`; its old audio is still being purged.
  var removing: String?
  /// Kept pieces removed on this device, so that a repeated request is acknowledged.
  var removed: [String]?
  var blocked: Bool { removing != nil || progress != nil && progress?.phase != .cleaned }
}

extension CutDisk {
  var stateURL: URL { directory.appendingPathComponent(".cut-state", isDirectory: false) }
  var fenceURL: URL { directory.appendingPathComponent(".cut-fence", isDirectory: false) }

  func locked<T>(exclusive: Bool = false, _ body: () throws -> T) throws -> T {
    let fd = Darwin.open(directory.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw AudioError.invalidPath }
    defer { close(fd) }
    guard flock(fd, (exclusive ? LOCK_EX : LOCK_SH) | LOCK_NB) == 0 else { throw AudioError.busy }
    defer { _ = flock(fd, LOCK_UN) } // A concurrent spawn can outlive close(fd).
    return try body()
  }

  func journal() throws -> CutJournal {
    guard try exists(stateURL) else {
      if try exists(fenceURL) { throw SegmentCutError.blocked }
      return CutJournal()
    }
    return try JSONDecoder().decode(CutJournal.self, from: openBox(bytes(stateURL), "state"))
  }

  func save(_ state: CutJournal) throws {
    try publish(seal(JSONEncoder().encode(state), "state"), to: stateURL)
    if try !exists(fenceURL) { try publish(Data(), to: fenceURL) }
    if let phase = state.progress?.phase { try checkpoint(phase.rawValue) }
    if state.removing != nil { try checkpoint("pieceSwitched") }
  }

  func manifest(_ head: CutHead) throws -> CutManifest {
    let data = try bytes(folder(head.generation).appendingPathComponent("manifest"))
    guard Self.digest(data) == head.digest else { throw SegmentCutError.damaged }
    let manifest = try JSONDecoder().decode(CutManifest.self, from: openBox(data, "manifest/\(head.generation)"))
    guard manifest.generation == head.generation else { throw SegmentCutError.damaged }
    return manifest
  }

  func readable() throws -> CutManifest? {
    let state = try journal()
    guard !state.blocked else { throw SegmentCutError.blocked }
    return try state.active.map(manifest)
  }

  func remove(_ url: URL) throws {
    if try exists(url) {
      try FileManager.default.removeItem(at: url)
      try sync(url.deletingLastPathComponent())
    }
  }
}

extension CutTiming {
  var anchors: [SegmentRange.Anchor] { [.init(startUs, 0), .init(endUs, input)] }
  func overlap(_ cut: Range<Int64>) throws -> Range<Int>? {
    guard startUs < endUs else { throw SegmentCutError.needsReview }
    let span = cut.clamped(to: startUs..<endUs)
    return span.isEmpty ? nil : try SegmentRange.frames(span, anchors: anchors)
  }
}

/// Only fields that identify the recording, its eligibility and its block clocks.
/// The encrypted document also contains mutable relisten work and a fresh nonce on each write.
private struct CutSourceIdentity: Encodable, Equatable {
  struct Block: Encodable, Equatable {
    let file, start, end: String
    let track: AudioTrack
  }
  let origin, start: String
  let end, root: String?
  let status: AudioStatus
  let removing, recovered: Bool
  let blocks: [Block]

  init(_ meta: AudioMetadata) {
    origin = meta.id
    start = meta.t_start
    end = meta.t_end
    root = meta.saved_transcript_id
    status = meta.status
    removing = meta.removing_original_audio == true
    recovered = meta.manually_recovered == true
    blocks = meta.segments.map { Block(file: $0.file, start: $0.t_start, end: $0.t_end, track: $0.track) }
  }
}

extension AudioStore {
  func disk(for meta: AudioMetadata) throws -> CutDisk {
    try CutDisk(directory: directory(for: meta), key: key)
  }

  /// Returns only positions, opaque identity and a version of authenticated
  /// inputs. A missing block or missing proof is never treated as expired.
  public func segmentMapping(for meta: AudioMetadata) throws -> SegmentMapping {
    let disk = try disk(for: meta)
    return try disk.locked {
      let state = try disk.journal()
      guard state.progress == nil, state.removing == nil else { throw SegmentCutError.blocked }
      return try source(meta, disk, state.active).mapping
    }
  }

  func cutMetadata(_ disk: CutDisk) throws -> AudioMetadata {
    let meta = try AudioMetadata.decode(documentData(at: disk.directory.appendingPathComponent("meta.json"), migrate: false))
    guard try directory(for: meta).standardizedFileURL == disk.directory.standardizedFileURL else { throw AudioError.invalidPath }
    return meta
  }

  func source(_ meta: AudioMetadata, _ disk: CutDisk, _ active: CutHead?) throws
    -> (mapping: SegmentMapping, manifest: CutManifest) {
    guard meta.status == .done, meta.removing_original_audio != true, !meta.segments.isEmpty,
          let rootID = meta.saved_transcript_id ?? (meta.manually_recovered == true ? meta.id : nil),
          Set(meta.segments.map(\.file)).count == meta.segments.count else { throw SegmentCutError.needsReview }
    // Keep the regular-file and single-link checks even though the envelope is not part of the version.
    _ = try disk.bytes(disk.directory.appendingPathComponent("meta.json"))
    let identity = CutSourceIdentity(meta)
    guard try CutSourceIdentity(cutMetadata(disk)) == identity else { throw SegmentCutError.conflict }
    var manifest = try active.map(disk.manifest) ?? CutManifest(generation: 0, timings: [:], blocks: [:],
                                                                lines: locators(on: disk, rootID: rootID))
    var blocks: [SegmentMapping.Block] = []
    for segment in meta.segments {
      let file = segment.file
      if active == nil { manifest.timings[file] = try timing(file, on: disk) }
      guard let info = manifest.timings[file] else { throw SegmentCutError.needsReview }
      if let converted = manifest.blocks[file] {
        guard converted.track == segment.track else { throw SegmentCutError.damaged }
        _ = try converted.read(on: disk)
      } else {
        let data = try originalBytes(file, on: disk)
        guard CutDisk.digest(data) == info.ciphertext else { throw SegmentCutError.conflict }
      }
      blocks.append(.init(file: file, track: segment.track, anchors: info.anchors))
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    // The authenticated manifest already covers each original and replacement ciphertext digest.
    let version = try CutDisk.digest(CutDisk.digest(encoder.encode(identity)) + encoder.encode(manifest))
    let mapping = SegmentMapping(originID: meta.id, originalRootID: rootID, generation: manifest.generation,
                                 fileVersion: version, blocks: blocks, lines: manifest.lines)
    return (mapping, manifest)
  }

  /// The frames of each block inside `cutUs`, and the lines that lie wholly inside them.
  func cutLines(_ cutUs: Range<Int64>, _ input: CutManifest) throws -> (frames: [String: Range<Int>], lines: Set<Int>) {
    let cuts = try input.timings.compactMapValues { try $0.overlap(cutUs) }
    var affected = Set<Int>()
    for line in input.lines {
      guard let cut = cuts[line.file], cut.overlaps(line.frames) else { continue }
      guard line.frames.clamped(to: cut) == line.frames else { throw SegmentCutError.needsReview }
      affected.insert(line.index)
    }
    return (cuts, affected)
  }

  private func ranges(_ plan: SegmentCutPlan, _ input: CutManifest) throws -> [String: Range<Int>] {
    let (cuts, affected) = try cutLines(plan.cutUs, input)
    guard !affected.isEmpty, affected == plan.lineIndices else { throw SegmentCutError.conflict }
    return cuts
  }

  @discardableResult
  func reserve(_ cuts: [String: Range<Int>], _ input: CutManifest, on disk: CutDisk) throws -> Int64 {
    let required = cuts.reduce(Int64(0)) { total, item in
      total + Int64((input.timings[item.key]!.input - item.value.count) * 4 + 8192)
    }
    guard try disk.volumeSpace(disk.directory).bytes >= required + 65536 else { throw SegmentCutError.insufficientSpace }
    return required + 65536
  }

  func stage(_ input: CutManifest, plan: SegmentCutPlan, disk: CutDisk) throws -> CutHead {
    let cuts = try ranges(plan, input)
    var output = input
    output.generation = plan.newGeneration
    output.lines.removeAll { plan.lineIndices.contains($0.index) }
    for file in cuts.keys.sorted() {
      guard let range = cuts[file], let timing = input.timings[file] else { throw SegmentCutError.damaged }
      let samples = try input.samples(file, on: disk)
      let holes = (input.blocks[file]?.holes ?? []) + [range]
      let track: AudioTrack = file.hasPrefix("mic-") ? .mic : .sys
      let block = try CutBlock.write(samples, file: file, track: track, timing: timing,
                                     generation: plan.newGeneration, removing: holes, on: disk)
      let restored = try block.read(on: CutDisk(directory: disk.directory, key: key))
      guard samples.count == restored.count, samples.indices.allSatisfy({
        restored[$0].bitPattern == (range.contains($0) ? 0 : samples[$0].bitPattern)
      }) else { throw SegmentCutError.damaged }
      output.blocks[file] = block
    }
    let encrypted = try disk.seal(JSONEncoder().encode(output), "manifest/\(output.generation)")
    try disk.publish(encrypted, to: disk.folder(output.generation).appendingPathComponent("manifest"))
    let head = CutHead(generation: output.generation, digest: CutDisk.digest(encrypted))
    let reopened = CutDisk(directory: disk.directory, key: key)
    let verified = try reopened.manifest(head)
    guard verified.lines == output.lines, verified.timings == output.timings, verified.blocks == output.blocks else {
      throw SegmentCutError.damaged
    }
    return head
  }

  public func prepareSegmentCut(_ plan: SegmentCutPlan, for meta: AudioMetadata,
                                barriers: SegmentCutBarriers) throws -> SegmentProgress {
    try prepare(plan, for: meta, barriers: barriers, on: disk(for: meta))
  }

  func prepare(_ plan: SegmentCutPlan, for meta: AudioMetadata, barriers: SegmentCutBarriers,
               on disk: CutDisk) throws -> SegmentProgress {
    guard meta.id == plan.originID, !plan.hub.isEmpty, !plan.opID.isEmpty, !plan.cutUs.isEmpty,
          plan.newGeneration > plan.oldGeneration else { throw SegmentCutError.conflict }
    let lease = try lockWorker()
    defer { lease.releaseWorkerLock() }
    return try disk.locked(exclusive: true) {
      var state = try disk.journal()
      guard state.receipts[plan.opID] == nil else { throw SegmentCutError.conflict }
      guard state.removing == nil else { throw SegmentCutError.blocked }
      if let current = state.progress {
        guard state.plan == plan, current.phase == .prepared, let candidate = state.candidate else {
          throw SegmentCutError.conflict
        }
        try verify(candidate, disk)
        guard try source(meta, disk, state.active).mapping.fileVersion == plan.fileVersion else {
          throw SegmentCutError.conflict
        }
        // A failed directory sync can leave the prepared rename visible. Prove durability again
        // before telling the hub it may commit, including after reopening the store.
        try disk.sync(disk.directory)
        return current
      }
      let (mapping, input) = try source(meta, disk, state.active)
      guard plan.fileVersion == mapping.fileVersion, plan.oldGeneration == mapping.generation else { throw SegmentCutError.conflict }
      let affected = try ranges(plan, input)
      let reserved = try reserve(affected, input, on: disk)
      if try unpackRecording(meta, on: disk, reserving: reserved) {
        // Other writes can consume the headroom while encrypted tracks are
        // restored. Decline before publishing a journal that blocks playback.
        try reserve(affected, input, on: disk)
      }
      if state.active == nil {
        // A lost or damaged receipt must never block an explicit erasure.
        state.keptRemainder = try? keepAfterCut(meta, on: disk)
      }
      state.plan = plan
      state.progress = SegmentProgress(hub: plan.hub, opID: plan.opID, originID: plan.originID,
                                       oldGeneration: plan.oldGeneration, newGeneration: plan.newGeneration, phase: .staging)
      try disk.save(state)
      try barriers.drain(meta.id)
      let candidate = try stage(input, plan: plan, disk: disk)
      state.candidate = candidate
      state.progress?.manifestVersion = candidate.digest
      state.progress?.phase = .verified
      try disk.save(state)
      guard try source(meta, disk, state.active).mapping.fileVersion == plan.fileVersion else { throw SegmentCutError.conflict }
      state.progress?.phase = .prepared
      try disk.save(state)
      return state.progress!
    }
  }

  func verify(_ head: CutHead, _ disk: CutDisk) throws {
    let manifest = try disk.manifest(head)
    for file in manifest.timings.keys { _ = try manifest.samples(file, on: disk) }
  }
}

extension AudioStore {
  public func resolveSegmentCut(_ request: SegmentProgress, decision: SegmentDecision, for meta: AudioMetadata,
                                barriers: SegmentCutBarriers) throws -> SegmentProgress {
    try resolve(request, decision: decision, barriers: barriers, on: disk(for: meta))
  }

  func resolve(_ request: SegmentProgress, decision: SegmentDecision, barriers: SegmentCutBarriers,
               on disk: CutDisk) throws -> SegmentProgress {
    let lease = try lockWorker()
    defer { lease.releaseWorkerLock() }
    return try disk.locked(exclusive: true) {
      var state = try disk.journal()
      if let receipt = state.receipts[request.opID] {
        guard receipt.hub == request.hub, receipt.originID == request.originID,
              receipt.newGeneration == request.newGeneration else { throw SegmentCutError.conflict }
        return receipt
      }
      guard var progress = state.progress, let plan = state.plan,
            progress.opID == request.opID, progress.originID == request.originID, progress.hub == request.hub,
            progress.newGeneration == request.newGeneration, progress.oldGeneration == request.oldGeneration else {
        throw SegmentCutError.conflict
      }
      func advance(_ phase: SegmentProgress.Phase) throws {
        progress.phase = phase
        state.progress = progress
        try disk.save(state)
      }
      func finish(_ phase: SegmentProgress.Phase) throws -> SegmentProgress {
        progress.phase = phase
        state.receipts[progress.opID] = progress
        state.progress = nil; state.candidate = nil; state.plan = nil
        try disk.save(state)
        return progress
      }
      if progress.seq == nil {
        switch decision {
        case .unknown: return progress
        case .aborted:
          try disk.remove(disk.directory.appendingPathComponent(".cut-\(plan.newGeneration)"))
          return try finish(.aborted)
        case let .committed(seq, version):
          guard progress.phase == .prepared, seq > 0, version == progress.manifestVersion,
                version == state.candidate?.digest else { throw SegmentCutError.conflict }
          progress.seq = seq
          try advance(.blocked)
        }
      } else if case .aborted = decision {
        throw SegmentCutError.conflict
      }
      if progress.phase == .blocked {
        try barriers.drain(disk.id)
        guard var head = state.candidate else { throw SegmentCutError.damaged }
        do { try verify(head, disk) }
        catch {
          // No writes to the original generation until this succeeds. A rebuilt
          // ciphertext has a fresh nonce; the prepared receipt stays immutable.
          let meta = try cutMetadata(disk)
          let (mapping, original) = try source(meta, disk, state.active)
          guard mapping.fileVersion == plan.fileVersion else { throw SegmentCutError.damaged }
          try disk.remove(disk.directory.appendingPathComponent(".cut-\(plan.newGeneration)"))
          head = try stage(original, plan: plan, disk: disk)
          state.candidate = head
        }
        state.active = head
        try advance(.switched)
        try disk.checkpoint("manifestSwapped")
      }
      guard let head = state.active, head.generation == progress.newGeneration else { throw SegmentCutError.damaged }
      if progress.phase == .switched {
        try verify(head, disk)
        let references = try barriers.install(progress)
        let original = try cutMetadata(disk)
        guard Set(references.map(\.recordID)).count == references.count,
              Set(references.map(\.sourceRef)).count == references.count,
              references.allSatisfy({ ref in
                AudioPolicy.validID(ref.recordID) && ref.recordID != original.saved_transcript_id &&
                !ref.sourceRef.isEmpty && ref.sourceRef != disk.id && ref.startUs < ref.endUs &&
                !(ref.startUs..<ref.endUs).overlaps(plan.cutUs)
              }) else { throw SegmentCutError.conflict }
        state.playback = references
        try disk.checkpoint("textSwapped")
        try advance(.purging)
      }
      if progress.phase == .purging {
        try verify(head, disk)
        try forgetVoices(recording: disk.id)
        try purge(disk.manifest(head), disk)
        try verify(head, disk)
        try advance(.cleaned)
      }
      guard progress.phase == .cleaned else { throw SegmentCutError.damaged }
      try disk.checkpoint("beforeAck")
      try barriers.acknowledge(progress)
      return try finish(.acked)
    }
  }

  func purge(_ active: CutManifest, _ disk: CutDisk) throws {
    guard try !disk.exists(disk.packURL), try !disk.exists(disk.packWork) else { throw SegmentCutError.blocked }
    let dir = disk.directory
    let manager = FileManager.default
    for file in active.blocks.keys.sorted() {
      try validateFile(file)
      try disk.remove(dir.appendingPathComponent(file))
      try disk.remove(dir.appendingPathComponent(file + ".timing"))
      try disk.checkpoint("firstFile")
    }
    let retained = Set(active.blocks.values.flatMap { $0.parts.compactMap { $0.fileID?.uuidString } })
    for item in try manager.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
      let name = item.lastPathComponent
      if name == disk.retentionURL.lastPathComponent || name == "speakers.json" || name == "meeting-progress.enc" ||
          name == ".cut-lines" || (name.hasPrefix("retry-") && name.hasSuffix(".json")) {
        try disk.remove(item)
      } else if name.hasPrefix(".cut-"), let generation = Int(name.dropFirst(5)), generation < active.generation {
        let folder = try disk.folder(generation)
        for url in try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
          where !retained.contains(url.lastPathComponent) {
          try disk.remove(url)
        }
        if try manager.contentsOfDirectory(atPath: folder.path).isEmpty { try disk.remove(folder) }
      }
    }
    var meta = try cutMetadata(disk)
    // The old inventory is unsafe as soon as the replacement can be published, even on a failed directory sync.
    recordRelistenRemoval([meta.id])
    if meta.relisten != nil {
      meta.relisten = nil
      try disk.publish(encryptedDocument(meta.encoded(), name: "meta.json"), to: dir.appendingPathComponent("meta.json"))
    }
    try disk.sync(dir)
  }

  /// S calls this before allowing sync, playback or export. A decision already
  /// persisted locally resumes offline. Never wait for a network reply under flock.
  @discardableResult
  public func recoverSegmentCuts(decide: (SegmentProgress) throws -> SegmentDecision,
                                 barriers: SegmentCutBarriers) throws -> [SegmentProgress] {
    var results: [SegmentProgress] = []
    var failure: Error?
    for dir in try cutDirectories(includeUnpublished: true) {
      let disk = CutDisk(directory: dir, key: key)
      do {
        try disk.locked(exclusive: true) {
          try disk.remove(dir.appendingPathComponent(".cut-write"))
        }
        try? removePieces([], on: disk)
        guard let progress = try disk.journal().progress else { continue }
        let decision: SegmentDecision = try progress.seq == nil ? decide(progress) : .unknown
        results.append(try resolve(progress, decision: decision, barriers: barriers, on: disk))
      } catch {
        // Keep the failed recording fenced. Report the failure after unrelated recordings have recovered.
        if failure == nil { failure = error }
      }
    }
    if let failure { throw failure }
    return results
  }

  /// 窗口开着时每秒查一次。5000 段录音逐个查三个文件约占一个核的 9%（2026-12-17 实测），
  /// 所以按文件夹的变更时间沿用上次结果。录音多时，先批量核对一天里每个文件夹的属性。
  func cutDirectories(includeUnpublished: Bool = false) throws -> [URL] {
    let manager = FileManager.default
    let previous = cutScanLock.withLock { cutScans }
    var scans: [String: CutScan] = [:], dirs: [URL] = []
    for day in try manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
      where day.lastPathComponent.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil {
      let name = day.lastPathComponent
      guard let stamp = try folderStamp(day) else { continue }
      var scan: CutScan
      let unchanged: Bool
      if let known = previous[name], known.stamp == stamp {
        scan = known
        unchanged = known.matchesDirectories(in: day)
      } else {
        let known = Dictionary((previous[name]?.recordings ?? []).map { ($0.name, $0) }, uniquingKeysWith: { $1 })
        let entries = try manager.contentsOfDirectory(at: day, includingPropertiesForKeys: nil)
        scan = CutScan(stamp: stamp, recordings: entries.compactMap { directory in
          let id = directory.lastPathComponent
          guard AudioPolicy.validID(id) else { return nil }
          return known[id] ?? .init(directory: directory, name: id)
        })
        unchanged = false
      }
      for i in scan.recordings.indices {
        let dir = scan.recordings[i].directory
        guard let stamp = unchanged ? scan.recordings[i].stamp : try folderStamp(dir) else { continue }
        if scan.recordings[i].stamp != stamp {
          #if DEBUG
          countCutFolderCheck()
          #endif
          // 先取记号再看文件：看的同时有变化，下次记号对不上会重看。
          let disk = CutDisk(directory: dir, key: key)
          // A marker that cannot be inspected is never evidence of absence. Let the locked reader
          // reject it on that recording. Directory identities above still have to be verified.
          do {
            scan.recordings[i].published = try disk.exists(disk.stateURL) || disk.exists(disk.fenceURL)
            scan.recordings[i].unpublished = try disk.exists(dir.appendingPathComponent(".cut-write", isDirectory: false))
          } catch {
            dirs.append(dir)
            scan.recordings[i].stamp = nil
            continue
          }
          scan.recordings[i].stamp = stamp
        }
        if scan.recordings[i].published || (includeUnpublished && scan.recordings[i].unpublished) { dirs.append(dir) }
      }
      scans[name] = scan
    }
    cutScanLock.withLock { cutScans = scans }
    return dirs
  }

  /// 列出后被删掉的返回 nil；换成链接或别的类型照旧报错。
  private func folderStamp(_ url: URL) throws -> FileStamp? {
    do { return try stamp(url, type: S_IFDIR) }
    catch let error as POSIXError where error.code == .ENOENT { return nil }
  }
}
