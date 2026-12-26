import CollectorCore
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
