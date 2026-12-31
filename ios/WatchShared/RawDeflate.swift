import Foundation
import zlib

/// Raw DEFLATE for portable archives and lossless PCM. Require one complete
/// stream with exactly the caller-bounded output length, including on arm64_32.
enum RawDeflate {
  static func expand(_ bytes: Data, length: Int) -> Data? {
    guard length >= 0, length < Int.max, length < uInt.max, bytes.count <= uInt.max else { return nil }
    var z = z_stream()
    guard inflateInit2_(&z, -MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else {
      return nil
    }
    defer { inflateEnd(&z) }
    var output = Data(count: length + 1)
    let status = bytes.withUnsafeBytes { source in
      output.withUnsafeMutableBytes { target in
        z.next_in = UnsafeMutablePointer(mutating: source.bindMemory(to: UInt8.self).baseAddress)
        z.avail_in = uInt(source.count)
        z.next_out = target.bindMemory(to: UInt8.self).baseAddress
        z.avail_out = uInt(target.count)
        let result = inflate(&z, Z_FINISH)
        z.next_in = nil
        z.next_out = nil
        return result
      }
    }
    guard status == Z_STREAM_END, z.total_in == bytes.count, z.total_out == length else { return nil }
    output.removeLast()
    return output
  }
}
