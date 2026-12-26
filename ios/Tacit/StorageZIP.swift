import Foundation
import zlib

// ZIP32 with stored entries for the phone export and streaming WAV export.
struct StorageZIPIndex {
  private var directory = Data()
  private(set) var count: UInt16 = 0
  private var offset: UInt32 = 0

  mutating func header(_ path: String, bytes: Data) throws -> Data {
    try Task.checkCancellation()
    let name = Data(path.utf8)
    guard count < UInt16.max - 1, name.count < UInt16.max, bytes.count < UInt32.max else { throw StorageError.tooLarge }
    count += 1
    let size = UInt32(bytes.count)
    let crc = Self.checksum(bytes)
    var header = Data()
    header.storageAppend(UInt32(0x04034b50))
    header.storageAppend(UInt16(20))
    Self.appendEntry(to: &header, crc: crc, size: size, name: name)
    header.storageAppend(UInt16(0))
    header.append(name)

    directory.storageAppend(UInt32(0x02014b50))
    directory.storageAppend(UInt16(20))
    directory.storageAppend(UInt16(20))
    Self.appendEntry(to: &directory, crc: crc, size: size, name: name)
    directory.storageAppend(UInt16(0))
    directory.storageAppend(UInt16(0))
    directory.storageAppend(UInt16(0))
    directory.storageAppend(UInt16(0))
    directory.storageAppend(UInt32(0))
    directory.storageAppend(offset)
    directory.append(name)
    let next = Int(offset) + header.count + bytes.count
    guard next + directory.count + 22 < Int(UInt32.max) else { throw StorageError.tooLarge }
    offset = UInt32(next)
    return header
  }

  func finish() throws -> Data {
    guard count > 0 else { throw StorageError.empty }
    var end = Data()
    end.storageAppend(UInt32(0x06054b50))
    end.storageAppend(UInt16(0))
    end.storageAppend(UInt16(0))
    end.storageAppend(count)
    end.storageAppend(count)
    end.storageAppend(UInt32(directory.count))
    end.storageAppend(offset)
    end.storageAppend(UInt16(0))
    return directory + end
  }

  static func checksum(_ bytes: Data) -> UInt32 {
    bytes.withUnsafeBytes { UInt32(crc32(0, $0.bindMemory(to: UInt8.self).baseAddress, uInt(bytes.count))) }
  }

  private static func appendEntry(to bytes: inout Data, crc: UInt32, size: UInt32, name: Data) {
    bytes.storageAppend(UInt16(0))
    bytes.storageAppend(UInt16(0))
    bytes.storageAppend(UInt16(0))
    bytes.storageAppend(UInt16(33))
    bytes.storageAppend(crc)
    bytes.storageAppend(size)
    bytes.storageAppend(size)
    bytes.storageAppend(UInt16(name.count))
  }
}

extension Data {
  mutating func storageAppend<T: FixedWidthInteger>(_ number: T) {
    Swift.withUnsafeBytes(of: number.littleEndian) { append(contentsOf: $0) }
  }
}

// Read only the files in a phone export. Nothing from the archive becomes a
// filesystem path. Bound both individual lengths and total expanded bytes.
enum StorageZIP {
  static func read(_ data: Data, consume: (String, Data) throws -> Void) throws {
    guard data.count <= StorageArchive.fileLimit, data.count >= 22 else { throw StorageError.invalid }
    func u16(_ i: Int) -> Int {
      Int(data.withUnsafeBytes { UInt16(littleEndian: $0.loadUnaligned(fromByteOffset: i, as: UInt16.self)) })
    }
    func u32(_ i: Int) -> Int {
      Int(data.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: i, as: UInt32.self)) })
    }
    let end = data.count - 22
    guard u32(end) == 0x06054b50, u32(end + 4) == 0, u16(end + 20) == 0,
          u16(end + 8) == u16(end + 10), (1..<65535).contains(u16(end + 10)) else { throw StorageError.invalid }
    let directory = u32(end + 16)
    guard directory + u32(end + 12) == end else { throw StorageError.invalid }
    var cursor = directory, priorEnd = 0, remaining = StorageArchive.fileLimit
    var seen = Set<String>()
    for _ in 0..<u16(end + 10) {
      try Task.checkCancellation()
      guard cursor + 46 <= end, u32(cursor) == 0x02014b50, u16(cursor + 34) == 0 else { throw StorageError.invalid }
      let flags = u16(cursor + 8), method = u16(cursor + 10), crc = u32(cursor + 16)
      let packed = u32(cursor + 20), length = u32(cursor + 24), nameSize = u16(cursor + 28)
      let local = u32(cursor + 42), nameStart = cursor + 46
      cursor = nameStart + nameSize + u16(cursor + 30) + u16(cursor + 32)
      guard cursor <= end, local == priorEnd, local + 30 <= directory,
            flags & ~0x80e == 0, method == 0 || method == 8, (1...64).contains(nameSize),
            u32(local) == 0x04034b50, u16(local + 6) == flags, u16(local + 8) == method,
            u16(local + 26) == nameSize else { throw StorageError.invalid }
      let first = local + 30, start = first + nameSize + u16(local + 28)
      guard start + packed <= directory, length <= remaining else { throw StorageError.tooLarge }
      let name = data.subdata(in: nameStart..<(nameStart + nameSize))
      guard name == data.subdata(in: first..<(first + nameSize)),
            let path = String(data: name, encoding: .ascii), seen.insert(path).inserted,
            ["records.jsonl", "manifest.json", "README.md", "days/"].contains(path)
              || path.storageMatches(#"days/[0-9]{4}-[0-9]{2}-[0-9]{2}\.md"#) else { throw StorageError.invalid }
      priorEnd = start + packed
      var sizes = local + 14
      if flags & 8 != 0 {
        // java.util.zip writes sizes after each deflated entry.
        guard priorEnd + 12 <= directory else { throw StorageError.invalid }
        sizes = priorEnd + (u32(priorEnd) == 0x08074b50 ? 4 : 0)
        priorEnd = sizes + 12
      }
      guard priorEnd <= directory, u32(sizes) == crc, u32(sizes + 4) == packed, u32(sizes + 8) == length,
            method != 0 || packed == length else { throw StorageError.invalid }
      let compressed = data.subdata(in: start..<(start + packed))
      let bytes = try method == 0 ? compressed : expand(compressed, length: length)
      guard Int(StorageZIPIndex.checksum(bytes)) == crc else { throw StorageError.invalid }
      remaining -= length
      try consume(path, bytes)
    }
    guard cursor == end, priorEnd == directory else { throw StorageError.invalid }
  }

  // Raw DEFLATE with an exact, caller-bounded size. Also used for sealed local PCM.
  static func expand(_ bytes: Data, length: Int) throws -> Data {
    var z = z_stream()
    guard inflateInit2_(&z, -MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else {
      throw StorageError.invalid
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
    guard status == Z_STREAM_END, z.total_in == bytes.count, z.total_out == length else { throw StorageError.invalid }
    output.removeLast()
    return output
  }
}
