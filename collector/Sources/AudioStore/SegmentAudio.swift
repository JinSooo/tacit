import CollectorCore
import CryptoKit
import Darwin
import Foundation

public enum SegmentCutError: Error, Equatable {
  case needsReview, invalidRange, wholePreviewRequired, conflict, blocked, damaged, insufficientSpace
}

/// All names here are local constants, validated legacy filenames, integers or UUIDs.
/// No path received from a peer is ever opened.
struct CutDisk {
  let directory: URL
  let key: SymmetricKey
  var checkpoint: (String) throws -> Void = { _ in }
  var volumeSpace: (URL) throws -> (bytes: Int64, block: Int64) = { directory in
    // URL resource values can keep the pre-unpack capacity for this URL.
    var volume = statfs()
    guard statfs(directory.path, &volume) == 0, volume.f_bsize > 0,
          let blocks = Int64(exactly: volume.f_bavail), blocks >= 0,
          blocks <= Int64.max / Int64(volume.f_bsize) else { throw SegmentCutError.insufficientSpace }
    let block = Int64(volume.f_bsize)
    return (blocks * block, block)
  }
  var id: String { directory.lastPathComponent }

  static func digest(_ data: Data) -> Data { Data(SHA256.hash(data: data)) }

  func seal(_ data: Data, _ purpose: String) throws -> Data {
    let aad = Data("tacit/audio-cut/1/\(id)/\(purpose)".utf8)
    guard let bytes = try AES.GCM.seal(data, using: key, authenticating: aad).combined else {
      throw SegmentCutError.damaged
    }
    return bytes
  }

  func openBox(_ data: Data, _ purpose: String) throws -> Data {
    try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key,
                     authenticating: Data("tacit/audio-cut/1/\(id)/\(purpose)".utf8))
  }

  func exists(_ url: URL) throws -> Bool {
    var s = stat()
    if lstat(url.path, &s) != 0 {
      if errno == ENOENT { return false }
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
    guard s.st_mode & S_IFMT != S_IFLNK else { throw AudioError.invalidPath }
    return true
  }

  func bytes(_ url: URL) throws -> Data {
    let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard fd >= 0 else { throw SegmentCutError.damaged }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? handle.close() }
    var s = stat()
    guard fstat(fd, &s) == 0, s.st_mode & S_IFMT == S_IFREG, s.st_nlink == 1,
          let data = try handle.readToEnd(), data.count == s.st_size else { throw SegmentCutError.damaged }
    return data
  }

  func sync(_ dir: URL) throws {
    let fd = open(dir.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw AudioError.invalidPath }
    defer { close(fd) }
    try checkpoint("beforeDirectorySync")
    // A plain fsync does not survive power loss on macOS: a VM power cut right
    // after "prepared" lost the rename. F_FULLFSYNC flushes the device cache too.
    guard fcntl(fd, F_FULLFSYNC) == 0 || fsync(fd) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    try checkpoint("afterDirectorySync")
  }

  // Only one writer under the recording lock. A crash can leave at most this
  // one unpublished ciphertext in each directory. Never follow a prior link.
  func publish(_ data: Data, to url: URL, temporary: URL? = nil, verify: ((URL) throws -> Void)? = nil) throws {
    let dir = url.deletingLastPathComponent()
    let temp = temporary ?? dir.appendingPathComponent(".cut-write")
    if try exists(temp) { try FileManager.default.removeItem(at: temp) }
    let fd = Darwin.open(temp.path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? handle.close() }
    try handle.write(contentsOf: data)
    try checkpoint("beforeFileSync")
    if fcntl(fd, F_FULLFSYNC) != 0 { try handle.synchronize() }
    try checkpoint("afterFileSync")
    try handle.close()
    try verify?(temp)
    try checkpoint("beforeRename")
    guard rename(temp.path, url.path) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    try checkpoint("afterRename")
    try sync(dir)
  }

  func folder(_ generation: Int, create: Bool = false) throws -> URL {
    guard generation > 0 else { throw SegmentCutError.damaged }
    let dir = directory.appendingPathComponent(".cut-\(generation)", isDirectory: true)
    if try !exists(dir) {
      guard create else { throw SegmentCutError.damaged }
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
      try sync(directory)
    }
    return dir
  }
}

struct CutTiming: Codable, Equatable {
  let configuration: String
  let input, leading, trailing, decoded: Int
  let startUs, endUs: Int64
  let ciphertext: Data

  func validSamples(_ samples: [Float], priming: Int?) throws -> [Float] {
    guard configuration == AudioCodec.configuration, leading == priming, startUs < endUs,
          decoded == samples.count, leading >= 0, leading < decoded, input > 0, input <= decoded - leading,
          trailing == decoded - leading - input, (0..<1024).contains(trailing) else { throw SegmentCutError.needsReview }
    return Array(samples[leading..<(leading + input)])
  }
}

extension AudioStore {
  /// Keep the original encrypted AAC and legacy transcription behavior. If the
  /// optional proof cannot be saved, recording still works but cutting must fail.
  package func capture(_ samples: [Float], file: String, meta: AudioMetadata, start: Date, end: Date) throws {
    try validateFile(file)
    let disk = try disk(for: meta)
    let dir = disk.directory
    // The capture queue is the sole writer. A previous rename may have
    // succeeded even if the subsequent directory sync returned an error.
    guard try !disk.exists(dir.appendingPathComponent(file)) else { throw AudioError.busy }
    let (aac, d) = try AudioCodec.encodeWithFrameCount(samples)
    try writeSegment(aac, file: file, meta: meta)
    guard let p = AudioCodec.measuredPriming else { return }
    do {
      let encrypted = try disk.bytes(dir.appendingPathComponent(file))
      // Round a shared boundary the same way on both blocks, without shortening the final block.
      let rounding: FloatingPointRoundingRule = .up
      let info = CutTiming(configuration: AudioCodec.configuration, input: samples.count, leading: p,
                           trailing: d - samples.count - p, decoded: d,
                           startUs: Int64((start.timeIntervalSince1970 * 1e6).rounded(rounding)),
                           endUs: Int64((end.timeIntervalSince1970 * 1e6).rounded(rounding)),
                           ciphertext: CutDisk.digest(encrypted))
      let bytes = try disk.seal(JSONEncoder().encode(info), "timing/" + file)
      try DurableFile.write(bytes, to: dir.appendingPathComponent(file + ".timing"))
    } catch { fputs("audio_timing_unavailable\n", stderr) }
  }

  func timing(_ file: String, on disk: CutDisk) throws -> CutTiming {
    try validateFile(file)
    guard let data = try? originalBytes(file + ".timing", on: disk),
          let info = try? JSONDecoder().decode(CutTiming.self, from: disk.openBox(data, "timing/" + file)),
          info.configuration == AudioCodec.configuration, info.leading == AudioCodec.measuredPriming,
          info.startUs < info.endUs, info.input > 0 else { throw SegmentCutError.needsReview }
    return info
  }

  /// Recover only a contiguous tail of a never edited recording. Each proof
  /// binds the recording ID, file, bytes and clock. Never publish a subset.
  func recoverCapturedSegments(_ files: [String], in meta: AudioMetadata) throws -> AudioMetadata {
    guard meta.status == .open, let began = AudioPolicy.date(meta.t_start) else { throw AudioError.invalidMetadata }
    let disk = try disk(for: meta)
    return try disk.locked {
      guard try !disk.exists(disk.stateURL), try !disk.exists(disk.fenceURL),
            try !disk.exists(disk.packURL) else { throw SegmentCutError.blocked }
      var result = meta, earliest = began
      var counts = Dictionary(grouping: meta.segments, by: \.track).mapValues(\.count)
      var tail: [(Date, AudioSegment)] = []
      for file in files.sorted(by: { $0.compare($1, options: .numeric) == .orderedAscending }) {
        guard let track = AudioTrack(rawValue: String(file.prefix(3))) else { throw AudioError.invalidMetadata }
        let next = counts[track, default: 0] + 1
        guard file == String(format: "%@-%04d.enc", track.rawValue, next) else { throw AudioError.invalidMetadata }
        let proof = try timing(file, on: disk)
        let bytes = try disk.bytes(disk.directory.appendingPathComponent(file))
        guard CutDisk.digest(bytes) == proof.ciphertext else { throw AudioError.invalidMetadata }
        let samples = try proof.validSamples(AudioCodec.decode(decryptSegment(bytes)), priming: AudioCodec.measuredPriming)
        let start = Date(timeIntervalSince1970: Double(proof.startUs) / 1_000_000)
        let end = Date(timeIntervalSince1970: Double(proof.endUs) / 1_000_000)
        earliest = min(start, earliest)
        tail.append((start, AudioSegment(file: file, track: track, start: start, end: end,
                                         dbfs: max(-160, WorkerLogic.dbfs(samples[...])))))
        counts[track] = next
      }
      if earliest < began {
        // A second track can arrive late. Older writers only persisted an
        // earlier start immediately when moving to another day's directory.
        let offset = meta.t_start.hasSuffix("Z") ? "GMT" : "GMT" + meta.t_start.suffix(6)
        guard let zone = TimeZone(identifier: String(offset)) else { throw AudioError.invalidMetadata }
        result.t_start = LocalTime.iso(earliest, timeZone: zone)
        guard result.t_start.prefix(10) == meta.t_start.prefix(10) else { throw AudioError.invalidMetadata }
      }
      result.segments += tail.sorted { $0.0 < $1.0 }.map(\.1)
      return result
    }
  }
}

struct CutBlock: Codable, Equatable {
  struct Part: Codable, Equatable {
    enum Kind: String, Codable { case zero, f32le }
    let startFrame, count, generation: Int
    let type: Kind
    let fileID: UUID?
    let ciphertext: Data?
  }

  let file: String
  let track: AudioTrack
  let timing: CutTiming
  let generation: Int
  let parts: [Part]
  var holes: [Range<Int>] {
    parts.filter { $0.type == .zero }.map { $0.startFrame..<($0.startFrame + $0.count) }
  }

  private static func purpose(_ file: String, _ track: AudioTrack, _ generation: Int,
                              _ start: Int, _ count: Int, _ id: UUID) -> String {
    "f32le/\(file)/\(track.rawValue)/\(generation)/\(start)/\(count)/\(id)"
  }

  static func write(_ samples: [Float], file: String, track: AudioTrack, timing: CutTiming, generation: Int,
                    removing: [Range<Int>], on disk: CutDisk) throws -> Self {
    guard samples.count == timing.input, !removing.isEmpty else { throw SegmentCutError.invalidRange }
    let folder = try disk.folder(generation, create: true)
    var parts: [Part] = []
    func retain(_ range: Range<Int>) throws {
      guard !range.isEmpty else { return }
      let id = UUID()
      let purpose = purpose(file, track, generation, range.lowerBound, range.count, id)
      // All supported Mac targets use little-endian IEEE 754 binary32.
      let data = samples[range].withUnsafeBytes { Data($0) }
      let encrypted = try disk.seal(data, purpose)
      try disk.publish(encrypted, to: folder.appendingPathComponent(id.uuidString))
      parts.append(.init(startFrame: range.lowerBound, count: range.count, generation: generation,
                         type: .f32le, fileID: id, ciphertext: CutDisk.digest(encrypted)))
    }
    var union: [Range<Int>] = []
    for range in removing.sorted(by: { $0.lowerBound < $1.lowerBound }) {
      guard !range.isEmpty, range.lowerBound >= 0, range.upperBound <= samples.count else { throw SegmentCutError.invalidRange }
      if let last = union.last, range.lowerBound <= last.upperBound {
        union[union.count - 1] = last.lowerBound..<max(last.upperBound, range.upperBound)
      } else { union.append(range) }
    }
    var cursor = 0
    for range in union {
      try retain(cursor..<range.lowerBound)
      parts.append(.init(startFrame: range.lowerBound, count: range.count, generation: generation,
                         type: .zero, fileID: nil, ciphertext: nil))
      cursor = range.upperBound
    }
    try retain(cursor..<samples.count)
    return Self(file: file, track: track, timing: timing, generation: generation, parts: parts)
  }

  func read(on disk: CutDisk) throws -> [Float] {
    // A block that is silent throughout has no files, and the next cut's purge removes its emptied folder.
    var folder: URL?
    guard timing.input > 0, file.hasPrefix(track.rawValue + "-") else { throw SegmentCutError.damaged }
    var samples: [Float] = []
    for part in parts {
      guard part.generation == generation, part.startFrame == samples.count, part.count > 0,
            part.count <= timing.input - samples.count else { throw SegmentCutError.damaged }
      switch part.type {
      case .zero:
        guard part.fileID == nil, part.ciphertext == nil else { throw SegmentCutError.damaged }
        samples.append(contentsOf: repeatElement(Float.zero, count: part.count))
      case .f32le:
        guard let id = part.fileID else { throw SegmentCutError.damaged }
        let dir = try folder ?? disk.folder(generation)
        folder = dir
        let bytes = try disk.bytes(dir.appendingPathComponent(id.uuidString))
        guard CutDisk.digest(bytes) == part.ciphertext else { throw SegmentCutError.damaged }
        let purpose = Self.purpose(file, track, generation, part.startFrame, part.count, id)
        let data = try disk.openBox(bytes, purpose)
        guard data.count == part.count * 4 else { throw SegmentCutError.damaged }
        var frames = [Float](repeating: 0, count: part.count)
        _ = frames.withUnsafeMutableBytes { data.copyBytes(to: $0) }
        samples.append(contentsOf: frames)
      }
    }
    guard samples.count == timing.input else { throw SegmentCutError.damaged }
    return samples
  }
}
