import Compression
import Darwin
import Foundation

package enum WeChatForwardArchive {
  private static let textLimit = 16 * 1024 * 1024
  private static let transcriptNames: Set<String> = ["聊天记录.txt", "Chat History.txt", "聊天記錄.txt"]
  private static let localSignature: UInt32 = 0x04034B50
  private static let centralSignature: UInt32 = 0x02014B50
  private static let endSignature: UInt32 = 0x06054B50
  private static let gb18030 = String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(
    CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)))

  private enum Failure: Error { case invalidArchive }

  private struct Entry {
    let name: String
    let rawName: Data
    let flags: UInt16
    let method: UInt16
    let crc: UInt32
    let packed: Int
    let unpacked: Int
    let offset: Int
    let zip64: Bool

    var components: [Substring] { name.split(omittingEmptySubsequences: false) { $0 == "/" || $0 == "\\" } }
  }

  /// Holds the file open so a temporary archive can be parsed even after its path is removed.
  package struct Input: Sendable {
    private let file: FileHandle
    private let size: Int

    package init?(_ url: URL) {
      // File URLs may point at a pipe or device. Avoid blocking and only read regular files.
      let descriptor = open(url.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
      guard descriptor >= 0 else { return nil }
      var info = stat()
      guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= 26 else {
        close(descriptor)
        return nil
      }
      file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
      size = Int(info.st_size)
    }

    package func read(zone: TimeZone = .current) -> [WeChatForwardMessage]? {
      try? WeChatForwardArchive.read(file, size: size, zone: zone)
    }
  }

  package static func read(_ url: URL, zone: TimeZone = .current) -> [WeChatForwardMessage]? {
    Input(url)?.read(zone: zone)
  }

  private static func read(_ file: FileHandle, size: Int, zone: TimeZone) throws -> [WeChatForwardMessage]? {
    guard try bytes(file, at: 0, count: 4).u32(0) == localSignature else { return nil }
    let tailStart = max(0, size - (22 + Int(UInt16.max)))
    let tail = try bytes(file, at: tailStart, count: size - tailStart)
    guard let end = stride(from: tail.count - 22, through: 0, by: -1).first(where: {
      tail.u32($0) == endSignature && $0 + 22 + Int(tail.u16($0 + 20)) == tail.count
    }) else { return nil }

    let count = Int(tail.u16(end + 10))
    let directorySize = Int(tail.u32(end + 12))
    let directory = Int(tail.u32(end + 16))
    let directoryEnd = tailStart + end
    guard tail.u16(end + 4) == 0, tail.u16(end + 6) == 0, tail.u16(end + 8) == count,
          count > 0, count < Int(UInt16.max), directorySize < Int(UInt32.max), directory < Int(UInt32.max),
          directory >= 4, directorySize == directoryEnd - directory, count <= directorySize / 46 else { return nil }

    let entries = try textEntries(file, at: directory, end: directoryEnd, count: count)
    let exact = entries.first { $0.components.count == 1 && transcriptNames.contains($0.name) }
      ?? entries.first { $0.components.last.map { transcriptNames.contains(String($0)) } == true }
    if let exact { return try transcript(file, entry: exact, directory: directory, zone: zone) }

    var best: [WeChatForwardMessage]?
    for entry in entries {
      if let messages = try? transcript(file, entry: entry, directory: directory, zone: zone),
         messages.count > (best?.count ?? 0) { best = messages }
    }
    return best
  }

  private static func textEntries(_ file: FileHandle, at start: Int, end: Int, count: Int) throws -> [Entry] {
    var offset = start
    var entries: [Entry] = []
    for _ in 0..<count {
      guard offset + 46 <= end else { throw Failure.invalidArchive }
      let header = try bytes(file, at: offset, count: 46)
      guard header.u32(0) == centralSignature else { throw Failure.invalidArchive }
      let nameLength = Int(header.u16(28))
      let extraLength = Int(header.u16(30))
      let fields = offset + 46
      offset = fields + nameLength + extraLength + Int(header.u16(32))
      guard offset <= end else { throw Failure.invalidArchive }

      let rawName = try bytes(file, at: fields, count: nameLength)
      let flags = header.u16(8)
      guard let name = decode(rawName, utf8Only: flags & 0x0800 != 0),
            name.lowercased().hasSuffix(".txt") else { continue }
      let extra = try bytes(file, at: fields + nameLength, count: extraLength)
      let packed = header.u32(20), unpacked = header.u32(24), local = header.u32(42)
      let zip64 = [packed, unpacked, local].contains(UInt32.max) || hasZip64(extra)
      guard header.u16(34) == 0 || zip64 else { throw Failure.invalidArchive }
      entries.append(Entry(name: name, rawName: rawName, flags: flags, method: header.u16(10),
                           crc: header.u32(16), packed: Int(packed), unpacked: Int(unpacked),
                           offset: Int(local), zip64: zip64))
    }
    guard offset == end else { throw Failure.invalidArchive }
    return entries
  }

  private static func transcript(_ file: FileHandle, entry: Entry, directory: Int,
                                 zone: TimeZone) throws -> [WeChatForwardMessage]? {
    // Bits 0, 6 and 13 indicate encryption or masked local-header fields.
    guard !entry.zip64, entry.flags & 0x2041 == 0, entry.unpacked <= textLimit,
          entry.offset + 30 <= directory, entry.method == 0 || entry.method == 8 else { return nil }
    let local = try bytes(file, at: entry.offset, count: 30)
    let nameLength = Int(local.u16(26)), extraLength = Int(local.u16(28))
    let fields = entry.offset + 30
    let start = fields + nameLength + extraLength
    guard local.u32(0) == localSignature, local.u16(6) == entry.flags, local.u16(8) == entry.method,
          local.u32(18) != UInt32.max, local.u32(22) != UInt32.max,
          start <= directory, entry.packed <= directory - start, nameLength == entry.rawName.count,
          try bytes(file, at: fields, count: nameLength) == entry.rawName,
          try !hasZip64(bytes(file, at: fields + nameLength, count: extraLength)) else { return nil }

    let data: Data
    if entry.method == 0 {
      guard entry.packed == entry.unpacked else { return nil }
      data = try bytes(file, at: start, count: entry.packed)
    } else {
      data = try inflate(file, at: start, packed: entry.packed, unpacked: entry.unpacked)
    }
    guard crc32(data) == entry.crc, let text = decode(data) else { return nil }
    return WeChatForward.parse(text, zone: zone)
  }

  private static func inflate(_ file: FileHandle, at offset: Int, packed: Int, unpacked: Int) throws -> Data {
    let streamPointer = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
    defer { streamPointer.deallocate() }
    guard compression_stream_init(streamPointer, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK
      else { throw Failure.invalidArchive }
    defer { compression_stream_destroy(streamPointer) }

    var result = Data()
    result.reserveCapacity(unpacked)
    let chunkSize = 64 * 1024
    let output = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer { output.deallocate() }
    var consumed = 0
    while consumed < packed {
      let input = try bytes(file, at: offset + consumed, count: min(chunkSize, packed - consumed))
      consumed += input.count
      let isLast = consumed == packed
      let done = try input.withUnsafeBytes { (source: UnsafeRawBufferPointer) in
        streamPointer.pointee.src_ptr = source.bindMemory(to: UInt8.self).baseAddress!
        streamPointer.pointee.src_size = source.count
        repeat {
          let remaining = streamPointer.pointee.src_size
          streamPointer.pointee.dst_ptr = output
          // Allow one extra byte so any expansion past the announced size fails immediately.
          let room = min(chunkSize, unpacked - result.count + 1)
          streamPointer.pointee.dst_size = room
          let status = compression_stream_process(streamPointer, isLast ? Int32(COMPRESSION_STREAM_FINALIZE.rawValue) : 0)
          let written = room - streamPointer.pointee.dst_size
          guard written <= unpacked - result.count else { throw Failure.invalidArchive }
          result.append(output, count: written)
          if status == COMPRESSION_STATUS_END {
            guard isLast, streamPointer.pointee.src_size == 0, result.count == unpacked else { throw Failure.invalidArchive }
            return true
          }
          guard status == COMPRESSION_STATUS_OK,
                written > 0 || streamPointer.pointee.src_size < remaining else { throw Failure.invalidArchive }
        } while streamPointer.pointee.src_size > 0 || isLast
        return false
      }
      if done { return result }
    }
    throw Failure.invalidArchive
  }

  private static func hasZip64(_ extra: Data) -> Bool {
    var index = 0
    while index + 4 <= extra.count {
      if extra.u16(index) == 0x0001 { return true }
      index += 4 + Int(extra.u16(index + 2))
    }
    return false
  }

  private static func decode(_ data: Data, utf8Only: Bool = false) -> String? {
    String(data: data, encoding: .utf8) ?? (utf8Only ? nil : String(data: data, encoding: gb18030))
  }

  private static func bytes(_ file: FileHandle, at offset: Int, count: Int) throws -> Data {
    guard count > 0 else { return Data() }
    try file.seek(toOffset: UInt64(offset))
    guard let data = try file.read(upToCount: count), data.count == count else { throw Failure.invalidArchive }
    return data
  }

  private static let crcTable: [UInt32] = (0..<256).map { index in
    (0..<8).reduce(UInt32(index)) { crc, _ in (crc >> 1) ^ ((crc & 1) == 0 ? 0 : 0xEDB88320) }
  }

  private static func crc32(_ data: Data) -> UInt32 {
    ~data.reduce(UInt32.max) { crc, byte in (crc >> 8) ^ crcTable[Int((crc ^ UInt32(byte)) & 0xFF)] }
  }
}

private extension Data {
  func u16(_ offset: Int) -> UInt16 {
    UInt16(self[offset]) | (UInt16(self[offset + 1]) << 8)
  }

  func u32(_ offset: Int) -> UInt32 {
    UInt32(u16(offset)) | (UInt32(u16(offset + 2)) << 16)
  }
}
