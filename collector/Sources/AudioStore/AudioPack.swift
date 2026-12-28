import CollectorCore
import CryptoKit
import Darwin
import Foundation

extension CutDisk {
  var packURL: URL { directory.appendingPathComponent("audio.pack", isDirectory: false) }
  var packWork: URL { directory.appendingPathComponent(".audio-pack-work", isDirectory: false) }
  func discardPackWork() throws {
    if try ReclaimableFile.read(packWork) != nil { try remove(packWork) }
  }
}

/// Original encrypted files, an authenticated JSON directory bound to the recording,
/// then its byte count (UInt32 big endian). No audio is re-encoded or re-encrypted.
/// Keep within the original-media backup reader's single-file limit.
struct AudioPack {
  static let limit = 64 * 1024 * 1024
  static let indexLimit = 4 * 1024 * 1024
  static let purpose = "pack-v1"
  struct Entry: Codable {
    let name: String
    let bytes: Int
    let digest: Data
  }
  struct Location {
    let offset, bytes: Int
    let digest: Data
  }
  typealias Index = [String: Location]
  let index: Index
  private let handle: FileHandle

  // Long playback and retry scans open many clips in order. Cache one directory
  // only, never a descriptor, plaintext, or the contents of a deleted recording.
  final class Cache {
    private let lock = NSLock()
    private var last: (String, AudioStore.FileStamp, Index)?
    func read(_ id: String, stamp: AudioStore.FileStamp, load: () throws -> Index) rethrows -> Index {
      try lock.withLock {
        if let last, last.0 == id, last.1 == stamp { return last.2 }
        let result = try load()
        last = (id, stamp, result)
        return result
      }
    }
  }

  init?(_ disk: CutDisk, cache: Cache? = nil, at path: URL? = nil) throws {
    let fd = open((path ?? disk.packURL).path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else {
      if errno == ENOENT { return nil }
      throw AudioError.invalidPath
    }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
          info.st_size > 4, info.st_size <= Self.limit else { throw SegmentCutError.damaged }
    let stamp = AudioStore.FileStamp(device: info.st_dev, inode: info.st_ino, size: info.st_size,
      modified: .init(info.st_mtimespec), changed: .init(info.st_ctimespec))
    func load() throws -> Index {
      let end = Int(info.st_size) - 4
      try file.seek(toOffset: UInt64(end))
      guard let tail = try file.read(upToCount: 4), tail.count == 4 else { throw SegmentCutError.damaged }
      let length = tail.reduce(0) { $0 * 256 + Int($1) }
      guard length >= 28, length <= Self.indexLimit, end > length else { throw SegmentCutError.damaged }
      try file.seek(toOffset: UInt64(end - length))
      guard let box = try file.read(upToCount: length), box.count == length else { throw SegmentCutError.damaged }
      let entries = try JSONDecoder().decode([Entry].self, from: disk.openBox(box, Self.purpose))
      var result: Index = [:], offset = 0
      for entry in entries {
        guard entry.name.wholeMatch(of: #/(?:mic|sys)-[0-9]{4,12}\.enc(?:\.timing)?/#) != nil,
              result[entry.name] == nil, entry.bytes >= 28, entry.bytes <= end - length - offset,
              entry.digest.count == 32 else { throw SegmentCutError.damaged }
        result[entry.name] = Location(offset: offset, bytes: entry.bytes, digest: entry.digest)
        offset += entry.bytes
      }
      guard offset == end - length else { throw SegmentCutError.damaged }
      for name in result.keys where name.hasSuffix(".timing") {
        guard result[String(name.dropLast(7))] != nil else { throw SegmentCutError.damaged }
      }
      return result
    }
    index = try cache?.read(disk.id, stamp: stamp, load: load) ?? load()
    handle = file
  }

  func read(_ name: String) throws -> Data {
    guard let item = index[name] else { throw SegmentCutError.damaged }
    return try autoreleasepool {
      try handle.seek(toOffset: UInt64(item.offset))
      guard let data = try handle.read(upToCount: item.bytes), data.count == item.bytes,
            CutDisk.digest(data) == item.digest else { throw SegmentCutError.damaged }
      return data
    }
  }

  func validate(_ meta: AudioMetadata) throws {
    let files = Set(index.keys.filter { !$0.hasSuffix(".timing") })
    guard files.count == meta.segments.count, files == Set(meta.segments.map(\.file)) else {
      throw SegmentCutError.conflict
    }
  }
}

extension AudioStore {
  func originalBytes(_ name: String, on disk: CutDisk) throws -> Data {
    if let pack = try AudioPack(disk, cache: packCache) { return try pack.read(name) }
    return try disk.bytes(disk.directory.appendingPathComponent(name))
  }

  private enum PackSkip: Error { case noSavings }

  /// The recording lock excludes capture, a cut or a second writer throughout.
  /// Only the published file can be authoritative. A failed write leaves all
  /// originals in place, and a partially completed unlink is safe to resume.
  private func createPack(_ meta: AudioMetadata, on disk: CutDisk) throws {
    var payload = Data(), entries: [AudioPack.Entry] = []
    var occupied: Int64 = 0
    func append(_ name: String) throws -> Data {
      let url = disk.directory.appendingPathComponent(name, isDirectory: false)
      guard let size = try ReclaimableFile.read(url),
            try stamp(url).size <= AudioPack.limit - payload.count else { throw PackSkip.noSavings }
      let data = try disk.bytes(url)
      payload.append(data)
      occupied += size.bytes
      entries.append(.init(name: name, bytes: data.count, digest: CutDisk.digest(data)))
      return data
    }
    for segment in meta.segments {
      try autoreleasepool {
        let name = segment.file
        try validateFile(name)
        let bytes = try append(name)
        _ = try decryptSegment(bytes)
        if try disk.exists(disk.directory.appendingPathComponent(name + ".timing", isDirectory: false)) {
          let proof = try append(name + ".timing")
          let timing = try JSONDecoder().decode(CutTiming.self, from: disk.openBox(proof, "timing/" + name))
          guard timing.ciphertext == CutDisk.digest(bytes) else { throw SegmentCutError.conflict }
        }
      }
    }
    let box = try disk.seal(JSONEncoder().encode(entries), AudioPack.purpose)
    guard box.count <= AudioPack.indexLimit else { throw PackSkip.noSavings }
    payload.append(box)
    withUnsafeBytes(of: UInt32(box.count).bigEndian) { payload.append(contentsOf: $0) }
    guard payload.count <= AudioPack.limit, payload.count < occupied else { throw PackSkip.noSavings }
    // Avoid a write and a full device flush on every catch-up pass when
    // rounding the new file up to a filesystem block would erase the saving.
    var volume = statfs()
    if statfs(disk.directory.path, &volume) == 0, volume.f_bsize > 0 {
      let block = Int64(volume.f_bsize)
      if occupied % block == 0 && occupied - Int64(payload.count) < block { throw PackSkip.noSavings }
    }
    try disk.publish(payload, to: disk.packURL, temporary: disk.packWork) { url in
      guard let allocation = try ReclaimableFile.read(url), allocation.bytes < occupied else { throw PackSkip.noSavings }
      guard let candidate = try AudioPack(disk, at: url) else { throw SegmentCutError.damaged }
      try candidate.validate(meta)
      for name in candidate.index.keys { _ = try candidate.read(name) }
    }
  }

  @discardableResult
  func packRecording(on disk: CutDisk) throws -> Bool {
    try disk.locked(exclusive: true) {
      guard try !disk.exists(disk.stateURL), try !disk.exists(disk.fenceURL),
            try !disk.exists(disk.directory.appendingPathComponent("pending-transcript.enc")) else { return false }
      let meta = try readMetadata(at: disk.directory, readOnly: true)
      guard meta.status == .done || meta.status == .skipped, meta.removing_original_audio != true,
            meta.t_end != nil, let first = meta.segments.first else { return false }
      try disk.discardPackWork()
      let existing = try disk.exists(disk.packURL)
      if !existing {
        if meta.segments.count == 1 {
          try validateFile(first.file)
          guard try disk.exists(disk.directory.appendingPathComponent(first.file + ".timing")) else { return false }
        }
        defer { try? disk.discardPackWork() }
        do { try createPack(meta, on: disk) } catch PackSkip.noSavings { return false }
        try disk.checkpoint("packPublished")
      }
      guard let pack = try AudioPack(disk) else { throw SegmentCutError.damaged }
      try pack.validate(meta)
      var copies: [(URL, ReclaimableFile)] = []
      // Keep the first original until last so a background pass can find unfinished work cheaply.
      for name in pack.index.keys.filter({ $0 != first.file }) + [first.file] {
        try autoreleasepool {
          let data = try pack.read(name)
          let url = disk.directory.appendingPathComponent(name, isDirectory: false)
          if let identity = try ReclaimableFile.read(url) {
            guard try disk.bytes(url) == data else { throw SegmentCutError.conflict }
            copies.append((url, identity))
          } else if !existing { throw SegmentCutError.conflict }
        }
      }
      guard !copies.isEmpty else { return false }
      // A prior process may have stopped just after rename and before the directory flush.
      if existing { try disk.sync(disk.directory) }
      for (url, identity) in copies {
        try autoreleasepool {
          guard try ReclaimableFile.read(url) == identity else { throw SegmentCutError.conflict }
          try FileManager.default.removeItem(at: url)
          try disk.checkpoint("packRemovedCopy")
        }
      }
      try disk.sync(disk.directory)
      return true
    }
  }

  /// Called under the exclusive recording lock before the first cut, or to
  /// downgrade. Never leave a hidden, uncut copy behind after committing a cut.
  @discardableResult
  func unpackRecording(_ meta: AudioMetadata, on disk: CutDisk, reserving reserved: Int64 = 65536) throws -> Bool {
    try disk.discardPackWork()
    guard let pack = try AudioPack(disk) else { return false }
    guard meta.removing_original_audio != true, try !disk.exists(disk.stateURL),
          try !disk.exists(disk.fenceURL) else { throw SegmentCutError.blocked }
    try pack.validate(meta)
    // Allow for every missing file's allocation while the pack still exists.
    // Don't count on APFS reclaiming space immediately after unlink.
    let (capacity, block) = try disk.volumeSpace(disk.directory)
    guard let source = try ReclaimableFile.read(disk.packURL) else { throw SegmentCutError.insufficientSpace }
    var remaining = capacity - reserved
    for (name, item) in pack.index where try !disk.exists(disk.directory.appendingPathComponent(name)) {
      let allocation = (Int64(item.bytes) + block - 1) / block * block
      guard remaining >= allocation else { throw SegmentCutError.insufficientSpace }
      remaining -= allocation
    }
    // publish can throw after rename. Track the temp inode before publication.
    // If unlink succeeded but the final directory sync failed, the loose files
    // are now the only copy and must survive.
    var restored = [URL: ReclaimableFile]()
    defer {
      try? disk.discardPackWork()
      if (try? ReclaimableFile.read(disk.packURL)) == source {
        for (url, file) in restored where (try? ReclaimableFile.read(url)) == file {
          try? disk.remove(url)
        }
      }
    }
    for name in pack.index.keys {
      try autoreleasepool {
        let url = disk.directory.appendingPathComponent(name, isDirectory: false)
        let data = try pack.read(name)
        if try !disk.exists(url) {
          try disk.publish(data, to: url, temporary: disk.packWork) { temporary in
            guard let file = try ReclaimableFile.read(temporary) else { throw SegmentCutError.damaged }
            restored[url] = file
          }
          try disk.checkpoint("packRestoredCopy")
        }
        guard try disk.bytes(url) == data else { throw SegmentCutError.conflict }
      }
    }
    try disk.sync(disk.directory)
    try disk.remove(disk.packURL)
    return true
  }
}

extension AudioStore {
  /// Caller holds the worker lease. Inspect new completions first and a bounded
  /// slice of older recordings so a restart never requires a full-library rewrite.
  package func packAfterWork(new: [AudioMetadata], history: [AudioMetadata], eligible: (AudioMetadata) -> Bool) {
    let deadline = ProcessInfo.processInfo.systemUptime + 0.35
    let offset = history.indices.randomElement() ?? 0
    let older = (0..<min(64, history.count)).map { history[(offset + $0) % history.count] }
    for meta in new.reversed() + older {
      guard ProcessInfo.processInfo.systemUptime < deadline else { break }
      guard meta.status == .done || meta.status == .skipped, meta.removing_original_audio != true,
            let first = meta.segments.first, eligible(meta) else { continue }
      do {
        try validateFile(first.file)
        let disk = try disk(for: meta)
        guard try disk.exists(disk.directory.appendingPathComponent(first.file, isDirectory: false)) else { continue }
        _ = try autoreleasepool { try packRecording(on: disk) }
      } catch AudioError.busy { continue }
      catch { fputs("audio_pack_deferred\n", stderr) }
    }
  }

  /// A Mac keeps each remote binding's recording generations on the same
  /// device, even after the user switches back to local mode or another Hub.
  package static func unpackAudio(dataDirectory: URL, key: SymmetricKey? = nil) throws -> (changed: Int, speakers: Int, failed: Int) {
    let fm = FileManager.default
    func children(_ directory: URL) throws -> [URL] {
      guard try fm.attributesOfItem(atPath: directory.path)[.type] as? FileAttributeType == .typeDirectory else {
        throw AudioError.invalidPath
      }
      return try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    }
    let local = try children(dataDirectory)
    var roots = local.filter { $0.lastPathComponent == "audio" }
    for binding in local {
      let name = binding.lastPathComponent
      guard name.hasPrefix("remote-"), DeviceProtocol.isValidHubID(String(name.dropFirst("remote-".count))) else { continue }
      for generation in try children(binding) {
        let name = generation.lastPathComponent
        guard let id = Int(name.dropFirst("audio-generation-".count)), id > 0,
              name == "audio-generation-\(id)" else { continue }
        roots += try children(generation).filter { $0.lastPathComponent == "audio" }
      }
    }
    guard !roots.isEmpty else { throw AudioError.invalidPath }
    var deviceKey = key
    var total = (changed: 0, speakers: 0, failed: 0)
    for root in roots {
      guard let store = try openExisting(dataDirectory: root.deletingLastPathComponent(), key: deviceKey) else {
        throw AudioError.invalidPath
      }
      deviceKey = store.key
      let result = try store.rearrangeAudio(unpack: true)
      total.changed += result.changed
      total.speakers += result.speakers
      total.failed += result.failed
    }
    return total
  }

  /// Explicit local maintenance. Reverting to a version without pack support
  /// requires this worker to restore the original layout first.
  package func rearrangeAudio(unpack: Bool) throws -> (changed: Int, speakers: Int, failed: Int) {
    let lease = try lockWorker()
    defer { lease.releaseWorkerLock() }
    var changed = 0, speakers = 0, failed = 0
    // This synchronous CLI has no run loop to drain Foundation temporaries.
    // Bound their lifetime even when traversing years of retained recordings.
    let history = try autoreleasepool {
      try conversations(readOnly: true) { _ in if unpack { failed += 1 } }
    }
    for meta in history {
      autoreleasepool {
        do {
          let disk = try disk(for: meta)
          let updated: Bool
          if unpack {
            updated = try disk.locked(exclusive: true) {
              _ = try disk.readable()
              return try unpackRecording(readMetadata(at: disk.directory, readOnly: true), on: disk)
            }
          } else {
            updated = try packRecording(on: disk)
          }
          if updated { changed += 1 }
          if try disk.locked(exclusive: true, {
            if unpack { _ = try disk.readable() }
            let current = try readMetadata(at: disk.directory, readOnly: true)
            if !unpack {
              guard current.status == .done || current.status == .skipped, current.removing_original_audio != true,
                    try !disk.exists(disk.directory.appendingPathComponent("pending-transcript.enc")) else { return false }
            }
            return try rearrangeSpeakers(on: disk, unpack: unpack)
          }) { speakers += 1 }
        } catch { failed += 1 }
      }
    }
    return (changed, speakers, failed)
  }
}
