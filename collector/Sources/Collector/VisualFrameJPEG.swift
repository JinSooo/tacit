import Foundation

/// Recode only the Huffman prefixes of a newly captured AppKit JPEG. Coefficient
/// bits, quantization, sampling, restart boundaries and metadata stay intact.
/// No pixel decode or second lossy encode. Unknown layouts keep the original.
enum VisualFrameJPEG {
  static func forStorage(_ jpeg: Data) -> Data {
    guard let scan = Scan(Array(jpeg)) else { return jpeg }
    var frequencies = [Int](repeating: 0, count: 4 * 256)
    guard scan.walk(symbol: { key, _ in frequencies[key] += 1 }, marker: { _ in }) else { return jpeg }

    var writer = Writer(bytes: scan.header)
    writer.bytes.reserveCapacity(jpeg.count)
    var codes = [Code](repeating: Code(), count: frequencies.count)
    for (i, id) in tableIDs.enumerated() {
      let start = i * 256
      let symbols = (start..<start + 256).filter { frequencies[$0] > 0 }
        .sorted { frequencies[$0] > frequencies[$1] }
      guard let counts = lengthCounts(symbols.map { frequencies[$0] }) else { return jpeg }
      let size = 19 + symbols.count
      writer.bytes += [0xff, 0xc4, UInt8(size >> 8), UInt8(size & 255), id]
      writer.bytes += counts.dropFirst().map(UInt8.init)
      writer.bytes += symbols.map { UInt8($0 & 255) }
      var prefix = 0, index = 0
      for length in 1...16 {
        prefix <<= 1
        for _ in 0..<counts[length] {
          // Leave room for the original magnitude bits after the new prefix.
          let key = symbols[index], width = key & 15
          codes[key] = Code(bits: prefix << width, length: length + width)
          index += 1
          prefix += 1
        }
      }
    }
    writer.bytes += startOfScan
    guard scan.walk(symbol: { key, value in
      let code = codes[key]
      writer.put(code.bits | value, length: code.length)
    }, marker: { writer.marker($0) }), writer.bytes.count < jpeg.count else { return jpeg }
    return Data(writer.bytes)
  }

  private struct Code {
    var bits = 0
    var length = 0
  }

  /// JPEG reserves the all-ones prefix for padding. Add one dummy leaf,
  /// limit the tree to 16 bits, then remove the last (longest) code.
  private static func lengthCounts(_ weights: [Int]) -> [Int]? {
    guard !weights.isEmpty else { return nil }
    var nodes = (weights + [0]).map { (weight: $0, depths: [0]) }
    while nodes.count > 1 {
      let a = nodes.removeLast(), b = nodes.removeLast()
      let weight = a.weight + b.weight
      let index = nodes.firstIndex { $0.weight <= weight } ?? nodes.endIndex
      nodes.insert((weight, (a.depths + b.depths).map { $0 + 1 }), at: index)
    }
    var counts = [Int](repeating: 0, count: max(17, weights.count + 1))
    for depth in nodes[0].depths { counts[depth] += 1 }
    for depth in stride(from: counts.count - 1, through: 17, by: -1) {
      while counts[depth] > 0 {
        // Collapse the deepest pair and split a shallower leaf instead.
        guard counts[depth] >= 2, let donor = counts.prefix(depth - 1).lastIndex(where: { $0 > 0 })
        else { return nil }
        counts[depth] -= 2
        counts[depth - 1] += 1
        counts[donor] -= 1
        counts[donor + 1] += 2
      }
    }
    guard let reserved = counts.lastIndex(where: { $0 > 0 }) else { return nil }
    counts[reserved] -= 1
    return Array(counts.prefix(17))
  }

  // One baseline, interleaved 4:2:0 scan, with separate luma and chroma DC/AC tables.
  private static let tableIDs: [UInt8] = [0, 0x10, 1, 0x11]
  private static let startOfScan: [UInt8] = [0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]

  private struct Scan {
    let bytes: [UInt8]
    var header: [UInt8] = [0xff, 0xd8]
    var start = 2
    var units = 0
    var restart = 0
    // Index by the next 16 bits. Each entry contains the prefix length and symbol.
    var lookup = [UInt16](repeating: 0, count: 4 * 65536)

    init?(_ bytes: [UInt8]) {
      guard bytes.starts(with: header), bytes.suffix(2).elementsEqual([0xff, 0xd9]) else { return nil }
      self.bytes = bytes
      while start + 4 <= bytes.count {
        let tag = bytes[start + 1]
        let end = start + 2 + Int(bytes[start + 2]) * 256 + Int(bytes[start + 3])
        guard bytes[start] == 0xff, end >= start + 4, end <= bytes.count else { return nil }
        let data = Array(bytes[start + 4..<end])
        switch tag {
        case 0xc0:
          guard units == 0, data.count == 15, data[0] == 8,
                data.dropFirst(5).elementsEqual([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]) else { return nil }
          let height = Int(data[1]) * 256 + Int(data[2]), width = Int(data[3]) * 256 + Int(data[4])
          units = ((width + 15) / 16) * ((height + 15) / 16)
        case 0xc4:
          guard install(data) else { return nil }
        case 0xdd:
          guard data.count == 2 else { return nil }
          restart = Int(data[0]) * 256 + Int(data[1])
        case 0xda:
          guard units > 0, bytes[start..<end].elementsEqual(startOfScan) else { return nil }
          start = end
          return
        case 0xdb, 0xe0...0xef, 0xfe: break
        default: return nil
        }
        if tag != 0xc4 { header.append(contentsOf: bytes[start..<end]) }
        start = end
      }
      return nil
    }

    private mutating func install(_ data: [UInt8]) -> Bool {
      guard data.count > 17, let id = tableIDs.firstIndex(of: data[0]), lookup[id << 16] == 0 else { return false }
      var index = 17, prefix = 0
      for length in 1...16 {
        let span = 1 << (16 - length)
        for _ in 0..<data[length] {
          guard index < data.count, prefix + span < 65536 else { return false }
          let symbol = Int(data[index])
          if id % 2 == 0 {
            guard symbol <= 11 else { return false }
          } else {
            guard symbol == 0 || symbol == 0xf0 || (1...10).contains(symbol & 15) else { return false }
          }
          let entry = UInt16(length << 8 | symbol)
          for i in prefix..<prefix + span { lookup[id << 16 | i] = entry }
          index += 1
          prefix += span
        }
      }
      return index == data.count
    }

    /// Visit exactly the same symbols for counting and writing, without
    /// materializing a window's worth of coefficients between the two passes.
    func walk(symbol: (Int, Int) -> Void, marker: (UInt8) -> Void) -> Bool {
      var index = start, available = 0, bits: UInt64 = 0
      var nextRestart = 0xd0
      for unit in 1...units {
        for block in 0..<6 {
          let dc = block < 4 ? 0 : 2 // four Y blocks, then Cb and Cr
          var coefficient = 0
          while coefficient < 64 {
            // Up to 16 bits of prefix and 11 bits of coefficient magnitude.
            while available < 27 && index < bytes.count {
              let byte = bytes[index]
              if byte == 0xff {
                guard index + 1 < bytes.count, bytes[index + 1] == 0 else { break }
                index += 1
              }
              bits |= UInt64(byte) << (56 - available)
              index += 1
              available += 8
            }
            let table = coefficient == 0 ? dc : dc + 1
            let entry = Int(lookup[table << 16 | Int(bits >> 48)])
            let length = entry >> 8, value = entry & 255, width = value & 15
            guard length > 0, length + width <= available else { return false }
            symbol(table << 8 | value, Int((bits << length) >> (64 - width)))
            bits <<= length + width
            available -= length + width
            if coefficient > 0 && value == 0 { break } // end of block
            coefficient += 1 + (value >> 4) // leading zero run, always zero for DC
          }
          guard coefficient <= 64 else { return false }
        }
        if unit == units || (restart > 0 && unit % restart == 0) {
          let tag = UInt8(unit == units ? 0xd9 : nextRestart)
          guard available < 8, bits == UInt64.max << (64 - available),
                index + 1 < bytes.count, bytes[index] == 0xff, bytes[index + 1] == tag else { return false }
          marker(tag)
          index += 2
          available = 0
          bits = 0
          nextRestart = nextRestart == 0xd7 ? 0xd0 : nextRestart + 1
        }
      }
      return index == bytes.count
    }
  }

  private struct Writer {
    var bytes: [UInt8]
    var bits = 0
    var count = 0

    mutating func put(_ value: Int, length: Int) {
      bits = bits << length | value
      count += length
      while count >= 8 {
        count -= 8
        let byte = UInt8(truncatingIfNeeded: bits >> count)
        bytes.append(byte)
        if byte == 0xff { bytes.append(0) }
      }
    }

    mutating func marker(_ tag: UInt8) {
      if count > 0 { put((1 << (8 - count)) - 1, length: 8 - count) }
      bytes.append(0xff)
      bytes.append(tag)
    }
  }
}
