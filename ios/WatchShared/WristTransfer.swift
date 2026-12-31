import CryptoKit
import Foundation

/// Only property-list data crosses WatchConnectivity. Audio, timestamps and the
/// per-recording key are never written to WC metadata in clear text.
enum WristTransfer {
  static let phoneKey = "tacit.wrist.recipient.v1"
  static let fileKey = "tacit.wrist.audio.v1"
  static let receiptKey = "tacit.wrist.receipt.v1"
  static let inquiryKey = "tacit.wrist.inquiry.v1"
  static let retentionKey = "tacit.wrist.retention.v1"
  static let rate = 16_000
  static let maxBlock = rate * 2 // one second of mono, little-endian Int16
  static let maxMetadata = 4096

  enum Failure: Error {
    case damaged, inaccessible, changedPhone, storage
  }

  static func directory(_ url: URL) throws -> URL {
    var folder = url
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [
      .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication
    ])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
    return folder
  }

  static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
    guard (1...maxMetadata).contains(data.count) else { throw Failure.damaged }
    return try PropertyListDecoder().decode(type, from: data)
  }
}

struct WristManifest: Codable {
  let id: UUID
  let start: Date
  private let secret: Data
  var blocks = 0
  var frames = 0
  // Only new, desktop-bound copies on the watch use variable-size packets.
  // An absent count means the original fixed-overhead PCM representation.
  var localBytes: UInt64?
  var interrupted = false
  // Only the first file of a resumed capture carries this opaque reference.
  // The HPKE envelope covers it. Legacy recordings omit the field.
  var resumedFrom: UUID?
  // Opaque, single-use handoff revision. No time, file UUID or recording key
  // needs to be exposed to interactive WatchConnectivity messages.
  var interruption: UUID?

  init(id: UUID = UUID(), start: Date) {
    self.id = id
    self.start = start
    secret = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
  }

  var duration: TimeInterval { Double(frames) / Double(WristTransfer.rate) }
  private var key: SymmetricKey { SymmetricKey(data: secret) }

  mutating func markInterrupted() {
    interrupted = true
    interruption = interruption ?? UUID()
  }

  func check() throws {
    // A v1 day still fits in an arm64_32 frame count, but its ciphertext
    // needs a 64-bit file offset. Do not multiply two native Ints here.
    let overhead: UInt64 = localBytes == nil ? 32 : 33
    guard secret.count == 32, start.timeIntervalSince1970.isFinite,
          blocks > 0, frames >= blocks, (frames - 1) / WristTransfer.rate < blocks,
          UInt64(frames) <= UInt64(Int64.max) / 2,
          UInt64(blocks) <= (UInt64(Int64.max) - UInt64(frames) * 2) / overhead
    else { throw WristTransfer.Failure.damaged }
    if let localBytes {
      guard localBytes >= UInt64(blocks) * 35,
            localBytes <= UInt64(frames) * 2 + UInt64(blocks) * overhead else { throw WristTransfer.Failure.damaged }
    }
  }

  func checkFile(_ file: URL) throws {
    try check()
    // URLResourceValues.fileSize is a cached, native-width Int. Read current
    // attributes, including the framing and authentication tag of every block.
    let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
    let expected = localBytes ?? (UInt64(frames) * 2 + UInt64(blocks) * 32)
    guard attributes[.type] as? FileAttributeType == .typeRegular,
          let size = attributes[.size] as? NSNumber,
          size.uint64Value == expected else { throw WristTransfer.Failure.damaged }
  }

  private func context(_ index: Int) -> Data {
    let format = localBytes == nil ? WristTransfer.fileKey : "tacit.wrist.local.v1"
    return Data("\(format)/\(id)/\(index)".utf8)
  }

  func seal(_ pcm: Data) throws -> Data {
    guard !pcm.isEmpty, pcm.count <= WristTransfer.maxBlock, pcm.count.isMultiple(of: 2)
    else { throw WristTransfer.Failure.damaged }
    var content = pcm
    if localBytes != nil {
      // Seal the codec byte together with the samples. A short or noisy packet
      // that does not benefit from lossless coding stays verbatim.
      let packed = PCMDelta.pack(pcm, maxBytes: WristTransfer.maxBlock)
      content = Data([packed == nil ? 0 : 1])
      content.append(packed ?? pcm)
    }
    guard let box = try AES.GCM.seal(content, using: key, authenticating: context(blocks)).combined
    else { throw WristTransfer.Failure.damaged }
    var prefix = UInt32(box.count)
    if localBytes != nil {
      // A local packet is at most 32,029 bytes. Store the complement in the
      // spare half so a damaged length cannot look like a torn final write.
      guard let length = UInt16(exactly: box.count) else { throw WristTransfer.Failure.damaged }
      prefix |= UInt32(~length) << 16
    }
    var packet = withUnsafeBytes(of: prefix.bigEndian) { Data($0) }
    packet.append(box)
    return packet
  }

  struct Cursor: Codable, Equatable {
    var frames = 0
    var blocks = 0
    // Only the phone persists a cursor. Local watch readers always start at zero.
    private enum CodingKeys: CodingKey { case frames, blocks }
    fileprivate var localOffset: UInt64?
    var offset: UInt64 { localOffset ?? (UInt64(frames) * 2 + UInt64(blocks) * 32) }
  }

  /// Both live recovery and a resumable phone import authenticate the same
  /// block framing. A normal reader must also ask for EOF after the last PCM.
  func readBlock(_ stream: FileHandle, cursor: inout Cursor, recovering: Bool = false) throws -> Data? {
    guard let size = try stream.read(upToCount: 4), !size.isEmpty else {
      guard recovering || (cursor.frames == frames && cursor.blocks == blocks && cursor.localOffset == localBytes)
      else { throw WristTransfer.Failure.damaged }
      return nil
    }
    if recovering && size.count != 4 { return nil }
    guard size.count == 4 else { throw WristTransfer.Failure.damaged }
    let prefix = UInt32(bigEndian: size.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) })
    let length: Int
    if localBytes != nil {
      let stored = UInt16(truncatingIfNeeded: prefix)
      guard prefix >> 16 == UInt32(~stored), (31...(WristTransfer.maxBlock + 29)).contains(Int(stored))
      else { throw WristTransfer.Failure.damaged }
      length = Int(stored)
    } else {
      guard let size = Int(exactly: prefix), (30...(WristTransfer.maxBlock + 28)).contains(size), size.isMultiple(of: 2)
      else { throw WristTransfer.Failure.damaged }
      length = size
    }
    let sealed = try stream.read(upToCount: length) ?? Data()
    if recovering && sealed.count < length {
      // Phone-compatible v1 lengths have no redundant copy. A damaged
      // header can describe an otherwise complete final packet as a torn
      // write. Do not truncate authenticated audio, or erase the only file
      // when there is no verified prefix and a packet could still fit.
      if localBytes == nil, sealed.count >= 30 {
        guard cursor.blocks > 0, (try? open(sealed, index: cursor.blocks)) == nil
        else { throw WristTransfer.Failure.damaged }
      }
      return nil
    }
    guard sealed.count == length, recovering || cursor.blocks < blocks else { throw WristTransfer.Failure.damaged }
    let content = try open(sealed, index: cursor.blocks)
    let pcm: Data
    if localBytes != nil {
      switch content.first {
      case 0 where content.count % 2 == 1:
        pcm = Data(content.dropFirst())
      case 1:
        guard let samples = PCMDelta.unpack(content.dropFirst(), maxBytes: WristTransfer.maxBlock)
        else { throw WristTransfer.Failure.damaged }
        pcm = samples
      default: throw WristTransfer.Failure.damaged
      }
    } else { pcm = content }
    guard cursor.frames <= (recovering ? Int.max : frames) - pcm.count / 2,
          cursor.blocks < Int.max else { throw WristTransfer.Failure.damaged }
    if localBytes != nil { cursor.localOffset = cursor.offset + UInt64(4 + length) }
    cursor.frames += pcm.count / 2
    cursor.blocks += 1
    return pcm
  }

  private func open(_ sealed: Data, index: Int) throws -> Data {
    try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: key, authenticating: context(index))
  }

  /// Authentication covers the recording and sequence number. A finalised
  /// stream must match both counts exactly, including the last partial second.
  @discardableResult
  func read(_ file: URL, recovering: Bool = false, consume: (Data) throws -> Void = { _ in }) throws -> WristManifest {
    if !recovering { try check() }
    let stream = try FileHandle(forReadingFrom: file)
    defer { try? stream.close() }
    var cursor = Cursor()
    while let pcm = try readBlock(stream, cursor: &cursor, recovering: recovering) {
      try consume(pcm)
    }
    var result = self
    result.frames = cursor.frames
    result.blocks = cursor.blocks
    if recovering {
      // Only a still-open draft can have an incomplete write. Never skip a
      // packet with a bad tag or repair an already finalised recording.
      guard result.blocks >= blocks, result.frames >= frames, cursor.offset >= (localBytes ?? 0)
      else { throw WristTransfer.Failure.damaged }
      if localBytes != nil { result.localBytes = cursor.offset }
      let consumed = try stream.offset()
      guard try stream.seekToEnd() == consumed else { throw WristTransfer.Failure.damaged }
      if consumed > cursor.offset {
        let handle = try FileHandle(forWritingTo: file)
        defer { try? handle.close() }
        try handle.truncate(atOffset: cursor.offset)
        try handle.synchronize()
      }
      if result.frames > 0 { result.markInterrupted() }
    }
    return result
  }

  /// Receipt proofs are stable across HPKE retries. Do not retain the audio
  /// key or any recording metadata in the phone's deduplication ledger.
  func receipt(_ outcome: WristReceipt.Outcome, inquiry: UUID? = nil, retention: Int? = nil) -> WristReceipt {
    let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: key, info: Data(WristTransfer.receiptKey.utf8), outputByteCount: 32)
    let input = Data("\(id)/\(frames)/\(blocks)/\(outcome.rawValue)/\(inquiry?.uuidString ?? "")/\(retention ?? -1)".utf8)
    return WristReceipt(id: id, outcome: outcome, proof: Data(HMAC<SHA256>.authenticationCode(for: input, using: key)),
                        inquiry: inquiry, retention: retention)
  }
}

struct WristReceipt: Codable, Equatable {
  enum Outcome: String, Codable { case saved, expired, retry, missing, removed }
  let id: UUID
  let outcome: Outcome
  let proof: Data
  var inquiry: UUID?
  var retention: Int?
}

/// No audio is sent to ask about a lost receipt. Only a fresh, matching
/// missing response may authorise an automatic retransmission.
struct WristInquiry: Codable {
  let token: UUID
  let envelope: WristEnvelope
}

struct WristEnvelope: Codable {
  let id: UUID
  private let encapsulated: Data
  private let sealed: Data

  init(_ manifest: WristManifest, recipient: Data) throws {
    guard manifest.localBytes == nil else { throw WristTransfer.Failure.changedPhone }
    try manifest.check()
    id = manifest.id
    var sender = try HPKE.Sender(recipientKey: Curve25519.KeyAgreement.PublicKey(rawRepresentation: recipient),
                                 ciphersuite: .Curve25519_SHA256_ChachaPoly, info: Data(WristTransfer.fileKey.utf8))
    encapsulated = sender.encapsulatedKey
    sealed = try sender.seal(PropertyListEncoder().encode(manifest), authenticating: Data(id.uuidString.utf8))
  }

  func open(using key: Curve25519.KeyAgreement.PrivateKey) throws -> WristManifest {
    var recipient = try HPKE.Recipient(privateKey: key, ciphersuite: .Curve25519_SHA256_ChachaPoly,
                                      info: Data(WristTransfer.fileKey.utf8), encapsulatedKey: encapsulated)
    let manifest = try WristTransfer.decode(WristManifest.self,
      from: recipient.open(sealed, authenticating: Data(id.uuidString.utf8)))
    guard manifest.id == id, manifest.localBytes == nil else { throw WristTransfer.Failure.damaged }
    try manifest.check()
    return manifest
  }
}
