import Compression
import Foundation

// Same lossless payload as Android. Only finished local recordings opt in.
// Take checkpoints and portable archives keep their original representation.
enum PCMDeflate {
  static let localRecording = CodingUserInfoKey(rawValue: "localRecording")!
  private static let maxBytes = PCM.rate * 31 * 2

  static func pack(_ pcm: Data) -> Data? {
    let size = pcm.count
    guard (4096...maxBytes).contains(size), size.isMultiple(of: 2) else { return nil }
    let count = size / 2
    var lanes = [UInt8](repeating: 0, count: size)
    pcm.withUnsafeBytes { bytes in
      var previous: UInt16 = 0
      for i in 0..<count {
        let value = UInt16(littleEndian: bytes.loadUnaligned(fromByteOffset: i * 2, as: UInt16.self))
        let delta = value &- previous
        lanes[i] = UInt8(truncatingIfNeeded: delta)
        lanes[count + i] = UInt8(delta >> 8)
        previous = value
      }
    }
    var result = Data(count: size)
    let length = result.withUnsafeMutableBytes { (target: UnsafeMutableRawBufferPointer) -> Int in
      target.storeBytes(of: UInt32(size).littleEndian, as: UInt32.self)
      return compression_encode_buffer(target.bindMemory(to: UInt8.self).baseAddress! + 4, size - 4,
                                       lanes, size, nil, COMPRESSION_ZLIB)
    }
    guard length > 0, length + 4 < size else { return nil }
    result.count = length + 4
    return result
  }

  static func unpack(_ packed: Data) throws -> Data {
    guard (5..<maxBytes).contains(packed.count) else { throw LocalError.damaged }
    let size = Int(UInt32(littleEndian: packed.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }))
    guard (4096...maxBytes).contains(size), size.isMultiple(of: 2), size > packed.count,
          let lanes = try? StorageZIP.expand(packed.dropFirst(4), length: size) else { throw LocalError.damaged }
    var pcm = Data(count: size)
    pcm.withUnsafeMutableBytes { (target: UnsafeMutableRawBufferPointer) in
      lanes.withUnsafeBytes { (source: UnsafeRawBufferPointer) in
        var value: UInt16 = 0
        for i in 0..<(size / 2) {
          value &+= UInt16(source[i]) | UInt16(source[size / 2 + i]) << 8
          target.storeBytes(of: value.littleEndian, toByteOffset: i * 2, as: UInt16.self)
        }
      }
    }
    return pcm
  }
}
