import CryptoKit
import Foundation
import UniformTypeIdentifiers

enum MediaKind: String, Codable, CaseIterable, Sendable {
  case image, audio, video

  var extensions: [String] {
    switch self {
    case .image: ["jpg", "jpeg", "png", "webp", "heic", "heif"]
    case .audio: ["wav", "m4a", "mp3", "aac", "flac", "ogg", "opus"]
    case .video: ["mp4", "mov", "m4v", "webm"]
    }
  }

  static func matching(_ pathExtension: String) -> Self? {
    allCases.first { $0.extensions.contains(pathExtension.lowercased()) }
  }

  static var pickerTypes: [UTType] {
    [.image, .audio, .movie] + allCases.flatMap(\.extensions).compactMap { UTType(filenameExtension: $0) }
  }

  // Do not save a renamed text file, playlist or link as playable media.
  // A valid container can still lack a decoder on this device.
  static func accepts(_ ext: String, header: Data) -> Bool {
    func signature(_ string: String, at offset: Int = 0) -> Bool {
      header.dropFirst(offset).starts(with: string.utf8)
    }
    guard header.count >= 4 else { return false }
    switch ext {
    case "jpg", "jpeg": return header.starts(with: [0xff, 0xd8, 0xff])
    case "png": return header.starts(with: [137, 80, 78, 71, 13, 10, 26, 10])
    case "webp": return signature("RIFF") && signature("WEBP", at: 8)
    case "wav": return (signature("RIFF") || signature("RF64")) && signature("WAVE", at: 8)
    case "mp3", "aac": return signature("ID3") || (header[0] == 0xff && header[1] & 0xe0 == 0xe0)
    case "flac": return signature("fLaC")
    case "ogg", "opus": return signature("OggS")
    case "webm": return header.starts(with: [0x1a, 0x45, 0xdf, 0xa3])
    case "heic", "heif", "mov", "mp4", "m4v", "m4a":
      if ext == "mov", ["moov", "mdat", "wide", "free"].contains(where: { signature($0, at: 4) }) { return true }
      guard signature("ftyp", at: 4), header.count >= 12 else { return false }
      let image = ["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heif"].contains { signature($0, at: 8) }
      return image == (matching(ext) == .image)
    default: return false
    }
  }
}

enum MediaState: String, Codable, CaseIterable, Sendable {
  case saving, processing, ready, failed, rejected
  var saved: Bool { self == .processing || self == .ready || self == .failed }
  var canRetry: Bool { self == .failed }
}

enum MediaFailure: String, Error, Codable, Sendable {
  case unreadable, unsupported, tooLarge, storage, missingModel, recognition, resultStorage
  case unavailable, selfLink
}

struct MediaCue: Codable, Sendable, Equatable {
  enum Kind: String, Codable { case speech, ocr }
  let kind: Kind
  let atMS: Int
  var endMS: Int?
  let text: String
  // Later samples of the same caption, never an inferred time range. Old
  // records and single observations have only the original atMS.
  var repeatedAtMS: [Int]?

  enum CodingKeys: String, CodingKey {
    case kind, text, atMS = "at_ms", endMS = "end_ms", repeatedAtMS = "repeated_at_ms"
  }
}

// A credential can straddle two fields or successive frames. Keep the
// original field and cue boundaries, including empty optional fields.
enum MediaText {
  static func redacted(_ values: [String]) -> [String] {
    let fields = RecordRedaction.screenRead(values.map { [$0] }).map { $0.joined(separator: "\n") }
    let cleaned = fields.map(RecordRedaction.phone)
    guard fields.count > 1 else { return cleaned }
    let together = RecordRedaction.phone(fields.joined(separator: "\n"))
    if together == cleaned.joined(separator: "\n") { return cleaned }
    // Preserve unaffected timestamps when a replacement spans two cues.
    // Fall back to masking if a replacement itself consumed a line break.
    let lines = together.components(separatedBy: "\n")
    let counts = fields.map { $0.utf8.lazy.filter { $0 == 10 }.count + 1 }
    guard counts.reduce(0, +) == lines.count else {
      return values.map { $0.isEmpty ? "" : "[已脱敏:凭据]" }
    }
    var start = 0
    return counts.map { count in
      defer { start += count }
      return RecordRedaction.phone(lines[start..<(start + count)].joined(separator: "\n"))
    }
  }
}

struct MediaBatch: Codable, Sendable {
  let id: UUID
  let start: Date
  let title: String
  let body: String
  let isPrivate: Bool

  init(title: String = "", body: String = "", isPrivate: Bool = false, start: Date = Date()) {
    id = UUID()
    self.start = start
    let fields = MediaText.redacted([title, body].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) })
    self.title = fields[0]
    self.body = fields[1]
    self.isPrivate = isPrivate
  }
}

struct MediaItem: Identifiable, Codable, Sendable {
  static let source = "manual.media"
  let original: MediaOriginal
  let batch: MediaBatch
  let position: Int
  var state: MediaState = .processing
  var failure: MediaFailure?
  var durationMS: Int?
  var cues: [MediaCue] = []
  var linkedMedia: Set<UUID>?

  var id: UUID { original.id }
  var key: String { "media/item/" + id.uuidString }
  var title: String { batch.title.isEmpty ? original.name : batch.title }
  var excerpt: String { batch.body.isEmpty ? cues.first?.text ?? "" : batch.body }
  var start: Date { batch.start }

  func match(_ query: String) -> MediaHit? {
    func contains(_ value: String) -> Bool {
      value.range(of: query, options: [.literal, .caseInsensitive]) != nil
    }
    if let index = cues.firstIndex(where: { contains($0.text) }) {
      return MediaHit(id: id, cue: index, excerpt: cues[index].text)
    }
    guard let detail = [batch.body, original.name, batch.title].first(where: contains) else { return nil }
    return MediaHit(id: id, cue: nil, excerpt: detail == title ? excerpt : detail)
  }
}

struct MediaHit: Identifiable, Sendable, Equatable {
  let id: UUID
  let cue: Int?
  let excerpt: String
}

enum MediaSave: Equatable, Sendable {
  case added(UUID), linked(UUID), duplicate(UUID), removed
}

enum MediaDraft: Sendable {
  case staged(MediaOriginal), duplicate(UUID), removed
}

private enum MediaReceipt: Codable {
  case live(UUID), removed
}

// Keep large files out of the recording queue and bounded in memory. A staging
// marker owns all encrypted blocks until the manifest and receipt commit together.
struct MediaOriginal: Codable, Sendable {
  static let blockSize = 512 * 1024
  static let maxBytes = 8_589_934_592
  let id: UUID
  let name: String
  let ext: String
  let kind: MediaKind
  let size: Int
  fileprivate let receipt: String
  var type: UTType? { UTType(filenameExtension: ext) }

  private static func staging(_ id: UUID) -> String { "media/staging/" + id.uuidString }
  static func blocks(_ id: UUID) -> String { "media/blocks/" + id.uuidString + "/" }

  // Even the size preflight and tombstone lookup are scoped. There is no
  // observable duplicate, receipt or original shared across privacy levels.
  private static func prefix(size: Int, isPrivate: Bool, in vault: Vault) -> String {
    "media/receipt/" + vault.mediaTag(Data("size/\(isPrivate)/\(size)".utf8)) + "/"
  }

  static func prepare(_ url: URL, name: String? = nil, isPrivate: Bool, in vault: Vault) throws -> MediaDraft {
    guard url.isFileURL else { throw MediaFailure.unsupported }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    var error: NSError?
    var staged: Result<MediaDraft, Error>?
    NSFileCoordinator().coordinate(readingItemAt: url, options: .withoutChanges, error: &error) { file in
      staged = Result { try read(file, name: name ?? url.lastPathComponent, isPrivate: isPrivate, in: vault) }
    }
    guard let staged else { throw MediaFailure.unreadable }
    return try staged.get()
  }

  private static func read(_ file: URL, name: String, isPrivate: Bool, in vault: Vault) throws -> MediaDraft {
    let info = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
    guard info.isRegularFile == true, info.isSymbolicLink != true, let size = info.fileSize, size > 0 else {
      throw MediaFailure.unreadable
    }
    guard size <= maxBytes else { throw MediaFailure.tooLarge }
    let stream = try FileHandle(forReadingFrom: file)
    defer { try? stream.close() }
    return try prepare(size: size, name: name, isPrivate: isPrivate, in: vault) { range in
      if range.lowerBound == 0 { try stream.seek(toOffset: 0) }
      guard let block = try stream.read(upToCount: range.count) else { throw MediaFailure.unreadable }
      if range.upperBound == size, try stream.read(upToCount: 1)?.isEmpty == false { throw MediaFailure.unreadable }
      return block
    }
  }

  // A share-inbox copy comes from a second encrypted store. Never materialize
  // a decrypted file to hand it to the main application.
  static func prepare(size: Int, name: String, isPrivate: Bool, in vault: Vault,
                      readBlock: (Range<Int>) throws -> Data) throws -> MediaDraft {
    guard size > 0, size <= maxBytes else { throw MediaFailure.unreadable }
    let ext = (name as NSString).pathExtension.lowercased()
    guard let kind = MediaKind.matching(ext) else { throw MediaFailure.unsupported }
    // Bucket receipts by a keyed size tag. Most new files need one pass.
    // Same-size candidates are checked before any write, even when a large
    // duplicate would not fit in the remaining space.
    let prefix = prefix(size: size, isPrivate: isPrivate, in: vault)
    func scan(writing id: UUID?) throws -> String {
      var hash = SHA256()
      var offset = 0
      while offset < size {
        try Task.checkCancellation()
        let length = min(size - offset, blockSize)
        try autoreleasepool {
          let block = try readBlock(offset..<(offset + length))
          guard block.count == length else { throw MediaFailure.unreadable }
          if offset == 0, !MediaKind.accepts(ext, header: block) { throw MediaFailure.unsupported }
          hash.update(data: block)
          if let id { try vault.put(block, blocks(id) + String(offset / blockSize)) }
        }
        offset += length
      }
      return prefix + vault.mediaTag(Data(hash.finalize()))
    }
    if try !vault.keys(prefix, limit: 1).isEmpty {
      switch try vault.load(MediaReceipt.self, scan(writing: nil)) {
      case .live(let other): return .duplicate(other)
      case .removed: return .removed
      case nil: break
      }
    }
    let id = UUID()
    do {
      try vault.put(id, staging(id))
      let receipt = try scan(writing: id)
      return .staged(Self(id: id, name: RecordRedaction.phone((name as NSString).lastPathComponent),
                          ext: ext, kind: kind, size: size, receipt: receipt))
    } catch {
      try discard(id, in: vault)
      throw error
    }
  }

  func bytes(_ range: Range<Int>, in vault: Vault) throws -> Data {
    guard range.lowerBound >= 0, range.upperBound <= size else { throw LocalError.damaged }
    var data = Data()
    var cursor = range.lowerBound
    while cursor < range.upperBound {
      let index = cursor / Self.blockSize, start = index * Self.blockSize
      let block = try vault.require(Data.self, Self.blocks(id) + String(index))
      guard block.count == min(Self.blockSize, size - start) else { throw LocalError.damaged }
      let end = min(range.upperBound, start + block.count)
      data.append(block[(cursor - start)..<(end - start)])
      cursor = end
    }
    return data
  }

  fileprivate static func discard(_ id: UUID, in vault: Vault) throws {
    for key in try vault.keys(blocks(id)) { try vault.remove(key) }
    try vault.remove(staging(id))
  }

  static func reopen(_ vault: Vault) throws -> [MediaItem] {
    for key in try vault.keys("media/staging/") {
      if let id = UUID(uuidString: String(key.dropFirst("media/staging/".count))) {
        try discard(id, in: vault)
      }
    }
    return try vault.keys("media/item/").compactMap { try vault.recording(MediaItem.self, $0) }
      .sorted { $0.start == $1.start ? $0.position < $1.position : $0.start > $1.start }
  }

  fileprivate func insert(_ item: MediaItem, in vault: Vault) throws -> MediaSave {
    guard receipt.hasPrefix(Self.prefix(size: size, isPrivate: item.batch.isPrivate, in: vault)),
          try vault.load(UUID.self, Self.staging(id)) == id else { throw MediaFailure.unavailable }
    switch try vault.load(MediaReceipt.self, receipt) {
    case .live(let other): return .duplicate(other)
    case .removed: return .removed
    case nil:
      try vault.put(item, item.key)
      try vault.put(MediaReceipt.live(id), receipt)
      try vault.remove(Self.staging(id))
      return .added(id)
    }
  }

  fileprivate func discardIfStaged(in vault: Vault) throws {
    if try vault.load(UUID.self, Self.staging(id)) == id { try Self.discard(id, in: vault) }
  }
}

#if !TACIT_SHARE_EXTENSION
extension Library {
  // A new original, its receipt and the optional link are one commit.
  // A second import racing the first can still add its own link.
  func saveMedia(_ draft: MediaDraft, batch: MediaBatch, position: Int, to target: MediaTarget? = nil) throws -> MediaSave {
    var result = MediaSave.removed
    var added: MediaItem?
    var change: MediaLinkChange?
    do {
      try vault.transaction {
        guard target == nil || target?.isPrivate == batch.isPrivate else { throw MediaFailure.unavailable }
        switch draft {
        case .removed: return
        case .duplicate(let id): result = .duplicate(id)
        case .staged(let original):
          let item = MediaItem(original: original, batch: batch, position: position)
          result = try original.insert(item, in: vault)
          if result == .added(item.id) { added = item }
          else { try MediaOriginal.discard(original.id, in: vault) }
        }
        if case .duplicate(let id) = result {
          guard media.contains(where: { $0.id == id && $0.batch.isPrivate == batch.isPrivate }) else {
            throw MediaFailure.unavailable
          }
          if let target {
            change = try editLink(id, on: target, adding: true)
            if change != nil { result = .linked(id) }
          }
        } else if let added, let target {
          change = try editLink(added.id, on: target, adding: true)
        }
      }
    } catch {
      if case .staged(let original) = draft { try original.discardIfStaged(in: vault) }
      throw error
    }
    if let change { applyLink(change) }
    if let item = added {
      let insertion = media.firstIndex { $0.start < item.start || ($0.start == item.start && $0.position > position) }
      media.insert(item, at: insertion ?? media.count)
    }
    return result
  }

  func deleteMedia(_ id: UUID) throws {
    guard let index = media.firstIndex(where: { $0.id == id }) else { return }
    let item = media[index]
    var changes = [MediaLinkChange]()
    try vault.transaction {
      let owners = talks.filter { $0.linkedMedia?.contains(id) == true }.map(MediaTarget.init)
        + media.filter { $0.linkedMedia?.contains(id) == true }.map(MediaTarget.init)
      changes = try owners.compactMap { try editLink(id, on: $0, adding: false) }
      try vault.put(MediaReceipt.removed, item.original.receipt)
      try MediaOriginal.discard(id, in: vault)
      try vault.remove(item.key)
    }
    for change in changes { applyLink(change) }
    media.remove(at: index)
  }

  func retryMedia(_ id: UUID) throws {
    guard let index = media.firstIndex(where: { $0.id == id }), media[index].state.canRetry else {
      throw LocalError.changed
    }
    var item = media[index]
    item.state = .processing
    item.failure = nil
    try vault.put(item, item.key)
    media[index] = item
  }
}

extension Daybook {
  func mediaMatches(_ query: String) -> [MediaHit] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return needle.isEmpty ? [] : media.compactMap { $0.match(needle) }
  }
}
#endif
