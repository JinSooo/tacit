import CollectorCore
import Compression
import Foundation

/// The cache contains long arrays of decimal floats. Compress the serialized
/// bytes before encryption, preserving the entire JSON including older fields.
enum SpeakerStorage {
  static let name = "speakers.json"
  // Inside the existing authenticated envelope. A JSON document cannot start this way.
  static let magic = Data([0, 83, 80, 90, 1])
  private static let limit = 8 * 1024 * 1024

  static func encode(_ json: Data) -> Data {
    guard json.count > 4096, json.count <= limit else { return json }
    let capacity = json.count - 4096
    var deflated = Data(count: capacity)
    let size = deflated.withUnsafeMutableBytes { output in
      json.withUnsafeBytes { input in
        compression_encode_buffer(output.baseAddress!, capacity, input.baseAddress!, json.count, nil, COMPRESSION_ZLIB)
      }
    }
    guard size > 0 else { return json }
    var data = magic
    withUnsafeBytes(of: UInt32(json.count).bigEndian) { data.append(contentsOf: $0) }
    data.append(deflated.prefix(size))
    guard (try? decode(data)) == json else { return json }
    return data
  }

  static func decode(_ data: Data) throws -> Data {
    guard data.starts(with: magic) else { return data }
    let body = data.dropFirst(magic.count)
    let length = body.prefix(4).reduce(0) { $0 * 256 + Int($1) }
    guard body.count > 4, length > 4096, length <= limit else { throw AudioError.invalidMetadata }
    var result = Data(count: length + 1)
    let n = result.withUnsafeMutableBytes { output in
      body.dropFirst(4).withUnsafeBytes { input in
        compression_decode_buffer(output.baseAddress!, length + 1, input.baseAddress!, input.count, nil, COMPRESSION_ZLIB)
      }
    }
    guard n == length else { throw AudioError.invalidMetadata }
    result.removeLast()
    return result
  }
}

extension AudioStore {
  /// Only offline maintenance rewrites an existing cache. Read back and verify
  /// the new encrypted file before the atomic rename. Never stage plaintext.
  func rearrangeSpeakers(on disk: CutDisk, unpack: Bool) throws -> Bool {
    let url = disk.directory.appendingPathComponent(SpeakerStorage.name, isDirectory: false)
    guard let before = try ReclaimableFile.read(url), try stamp(url).size <= 9 * 1024 * 1024 else { return false }
    if !unpack {
      guard try !disk.exists(disk.stateURL), try !disk.exists(disk.fenceURL) else { return false }
    }
    let original = try disk.bytes(url)
    guard original.starts(with: Self.documentHeader) else { return false }
    let bytes = try openDocument(original, name: SpeakerStorage.name)
    guard bytes.starts(with: SpeakerStorage.magic) == unpack else { return false }
    let json = try SpeakerStorage.decode(bytes)
    let next = unpack ? json : SpeakerStorage.encode(json)
    guard next != bytes else { return false }
    let encrypted = try encryptedDocument(next, name: SpeakerStorage.name)
    defer { try? disk.discardPackWork() }
    try disk.publish(encrypted, to: url, temporary: disk.packWork) { temporary in
      let actual = try self.openDocument(disk.bytes(temporary), name: SpeakerStorage.name)
      guard try SpeakerStorage.decode(actual) == json, try ReclaimableFile.read(url) == before else {
        throw SegmentCutError.conflict
      }
    }
    return true
  }
}
