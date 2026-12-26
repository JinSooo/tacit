import CryptoKit
import Foundation

enum StorageError: Error {
  case invalid, key, tooLarge, changed, address, access, unavailable, unsupported, busy, empty, legacyOnly, recording
}

struct StorageRecoveryKey {
  private static let prefix = "TACIT_IOS_BACKUP_V1="
  let key: SymmetricKey

  init() { key = SymmetricKey(size: .bits256) }

  init(_ text: String) throws {
    let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard value.hasPrefix(Self.prefix), value.count == Self.prefix.count + 43 else { throw StorageError.key }
    let encoded = String(value.dropFirst(Self.prefix.count))
    let base64 = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    guard let data = Data(base64Encoded: base64 + "="), data.count == 32 else { throw StorageError.key }
    key = SymmetricKey(data: data)
    guard self.text == value else { throw StorageError.key }
  }

  var text: String {
    Self.prefix + key.withUnsafeBytes { Data($0) }.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  func derived(_ context: String) -> SymmetricKey {
    HKDF<SHA256>.deriveKey(inputKeyMaterial: key, info: Data(context.utf8), outputByteCount: 32)
  }
}

struct StorageLine: Codable, Equatable {
  let id: UUID
  let start: Date
  let duration: TimeInterval
  let text: String
  let mine: Bool
  let number: Int?
  var pcm: Data?
  var speakerName: String? = nil
  var original: String? = nil
  var importedID: String? = nil

  var recordID: String {
    importedID ?? SpokenLine.wireID(at: start, key: id.uuidString)
  }

  func checkAudio(_ bytes: Data) throws {
    guard !bytes.isEmpty, bytes.count.isMultiple(of: 2), bytes.count <= 4 * 1024 * 1024,
          Double(bytes.count / 2) <= ceil((duration + 1) * Double(PCM.rate)) else { throw StorageError.invalid }
  }

  static func redact(_ text: String) -> String {
    let filtered = RecordRedaction.string(text).text
    return filtered.replacingOccurrences(of: #"TACIT_(?:IOS_BACKUP_V1|PHONE_V1_SECRET)=[A-Za-z0-9_-]{43}"#,
                                         with: "[已脱敏:备份密钥]", options: .regularExpression)
  }
}

// This allowlist intentionally has no place for authentication settings, pending
// takes, derived voice data, pairing state, clipboard data, or cached remote content.
struct StorageRecord: Codable, Equatable {
  let id: UUID
  let session: UUID
  var isPrivate: Bool
  var excluded: Bool
  let pinned: Bool
  var lines: [StorageLine]
  var activityDescription: String? = nil
}

struct StorageStamp: Codable, Equatable {
  let source: UUID
  let generation: Int
  let created: Date
  let removed: [UUID]
}

struct StoragePayload: Codable {
  enum CodingKeys: String, CodingKey { case version, stamp, records, messages }
  // Import preview only. Never add skipped rows to the backup format.
  var skippedLegacy = 0
  let version: Int
  let stamp: StorageStamp
  let records: [StorageRecord]
  let messages: [WeChatEntry]?
  var isEmpty: Bool { records.isEmpty && (messages ?? []).isEmpty }

  init(stamp: StorageStamp, records: [StorageRecord], messages: [WeChatEntry]? = nil) {
    self.messages = messages?.isEmpty == false ? messages : nil
    version = 1
    self.stamp = stamp
    self.records = records
  }

  var summary: StorageSummary {
    let all = records.flatMap(\.lines)
    let times = all.map(\.start) + (messages ?? []).map(\.start)
    return StorageSummary(records: records.count, lines: times.count, audio: all.filter { $0.pcm != nil }.count,
                          first: times.min(), last: times.max())
  }

  @discardableResult func check(allowAudio: Bool) throws -> Int {
    guard version == 1, stamp.generation >= 0, stamp.generation < Int.max,
          stamp.created.timeIntervalSince1970.isFinite, records.count <= 100_000,
          Set(stamp.removed).count == stamp.removed.count else { throw StorageError.invalid }
    let removed = Set(stamp.removed)
    var talks = Set<UUID>()
    var ids = Set<UUID>()
    var size = 0
    var wires = Set<String>()
    if let messages {
      guard messages.count <= 100_000 else { throw StorageError.tooLarge }
      var refs = Set<String>()
      for entry in messages {
        guard segmentULID(entry.wireID), entry.sourceRef.storageMatches("wxf:[a-f0-9]{24}"),
              !entry.body.isEmpty, entry.body.utf8.count <= 256_000,
              entry.chat.utf8.count <= 8192, entry.sender.utf8.count <= 8192,
              entry.start.timeIntervalSince1970.isFinite, !removed.contains(entry.id),
              wires.insert(entry.wireID).inserted, ids.insert(entry.id).inserted,
              refs.insert(entry.sourceRef).inserted else { throw StorageError.invalid }
        size += entry.body.utf8.count + entry.chat.utf8.count + entry.sender.utf8.count
        guard size <= StorageArchive.contentLimit else { throw StorageError.tooLarge }
      }
    }
    for record in records {
      guard talks.insert(record.id).inserted, !record.lines.isEmpty else { throw StorageError.invalid }
      if let activity = record.activityDescription {
        guard TranscriptEdit.validText(activity) != nil else { throw StorageError.invalid }
        size += activity.utf8.count
      }
      var last = Date.distantPast
      var names = [Int: String]()
      for line in record.lines {
        if let wire = line.importedID {
          guard segmentULID(wire), wires.insert(wire).inserted else { throw StorageError.invalid }
        }
        if let original = line.original {
          guard !original.isEmpty, original.utf8.count <= SpokenLine.textByteLimit else { throw StorageError.invalid }
          size += original.utf8.count
        }
        if let name = line.speakerName {
          guard let number = line.number, !line.mine, !name.isEmpty, TranscriptEdit.validName(name) == name,
                names[number] == nil || names[number] == name else { throw StorageError.invalid }
          names[number] = name
          size += name.utf8.count
        }
        guard ids.insert(line.id).inserted, !removed.contains(line.id),
              line.start.timeIntervalSince1970.isFinite, line.start >= last,
              line.duration.isFinite, line.duration > 0, line.duration <= 86_400,
              line.number.map({ (1...100_000).contains($0) }) ?? true,
              !line.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              line.text.utf8.count <= SpokenLine.textByteLimit else { throw StorageError.invalid }
        last = line.start
        size += line.text.utf8.count
        if let bytes = line.pcm {
          guard allowAudio else { throw StorageError.invalid }
          try line.checkAudio(bytes)
          size += bytes.count
        }
        guard size <= StorageArchive.contentLimit else { throw StorageError.tooLarge }
      }
    }
    return size
  }
}

struct StorageSummary: Equatable {
  let records: Int
  let lines: Int
  let audio: Int
  let first: Date?
  let last: Date?
}

enum StorageArchive {
  // Limit authenticated in-memory files on older phones; never publish a partial backup.
  static let contentLimit = 64 * 1024 * 1024
  static let fileLimit = 80 * 1024 * 1024
  private static let encryptedHeader = Data("TACIT-IOS-BACKUP-1\n".utf8)
  static func json<T: Encodable>(_ value: T, pretty: Bool = false) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = pretty ? [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes] : [.sortedKeys, .withoutEscapingSlashes]
    return try encoder.encode(value)
  }

  static func seal(_ payload: StoragePayload, key: StorageRecoveryKey) throws -> Data {
    try payload.check(allowAudio: true)
    let encoder = PropertyListEncoder()
    encoder.outputFormat = .binary
    let bytes = try encoder.encode(payload)
    guard bytes.count <= fileLimit - encryptedHeader.count - 28 else { throw StorageError.tooLarge }
    let box = try AES.GCM.seal(bytes, using: key.derived("tacit-ios-local-backup/v1"), authenticating: encryptedHeader)
    guard let combined = box.combined else { throw StorageError.invalid }
    return encryptedHeader + combined
  }

  static func open(_ bytes: Data, key: StorageRecoveryKey?) throws -> StoragePayload {
    guard bytes.count <= fileLimit else { throw StorageError.tooLarge }
    do {
      if let key {
        guard bytes.starts(with: encryptedHeader), bytes.count >= encryptedHeader.count + 28 else {
          throw StorageError.invalid
        }
        let box = try AES.GCM.SealedBox(combined: Data(bytes.dropFirst(encryptedHeader.count)))
        let plain = try AES.GCM.open(box, using: key.derived("tacit-ios-local-backup/v1"), authenticating: encryptedHeader)
        let payload = try PropertyListDecoder().decode(StoragePayload.self, from: plain)
        try payload.check(allowAudio: true)
        return payload
      }
      return try readPhoneExport(bytes)
    } catch let problem as StorageError { throw problem }
    catch { throw StorageError.invalid }
  }

  static func read(_ source: URL) throws -> Data {
    let scoped = source.startAccessingSecurityScopedResource()
    defer { if scoped { source.stopAccessingSecurityScopedResource() } }
    var failure: NSError?
    var result: Result<Data, Error>?
    NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &failure) { file in
      result = Result {
        let info = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard info.isRegularFile == true, let expected = info.fileSize, expected > 0 else { throw StorageError.invalid }
        guard expected <= fileLimit else { throw StorageError.tooLarge }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var bytes = Data()
        while let block = try handle.read(upToCount: 1024 * 1024), !block.isEmpty {
          guard block.count <= fileLimit - bytes.count else { throw StorageError.tooLarge }
          bytes.append(block)
        }
        guard bytes.count == expected else { throw StorageError.changed }
        return bytes
      }
    }
    if let failure { throw failure }
    guard let result else { throw StorageError.invalid }
    return try result.get()
  }
}

extension Sequence where Element == UInt8 {
  var storageHex: String {
    let digits = Array("0123456789abcdef".utf8)
    return String(decoding: flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 15)]] }, as: UTF8.self)
  }
}
