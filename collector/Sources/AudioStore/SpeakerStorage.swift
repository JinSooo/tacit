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
