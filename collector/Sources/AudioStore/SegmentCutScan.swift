import CollectorCore
import Darwin
import Foundation

extension AudioStore.CutScan {
  /// The viewer polls once a second. For a busy day, compare the same directory
  /// attributes in batches. A different order, a partial read or a mismatch
  /// falls back to lstat for the entire day. No journal or audio is read here.
  func matchesDirectories(in day: URL) -> Bool {
    guard recordings.count >= 32 else { return false }
    let fd: Int32 = day.withUnsafeFileSystemRepresentation { path in
      guard let path else { return -1 }
      return Darwin.open(path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    }
    guard fd >= 0 else { return false }
    defer { Darwin.close(fd) }

    var attributes = attrlist()
    attributes.bitmapcount = UInt16(ATTR_BIT_MAP_COUNT)
    attributes.commonattr = attrgroup_t(ATTR_CMN_RETURNED_ATTRS) | attrgroup_t(ATTR_CMN_NAME)
    attributes.commonattr |= attrgroup_t(ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME)
    attributes.commonattr |= attrgroup_t(ATTR_CMN_CHGTIME | ATTR_CMN_FILEID)
    attributes.dirattr = attrgroup_t(ATTR_DIR_DATALENGTH)

    return withUnsafeTemporaryAllocation(byteCount: 64 * 1024, alignment: 8) { buffer in
      var next = 0
      while true {
        let count = getattrlistbulk(fd, &attributes, buffer.baseAddress!, buffer.count, 0)
        if count < 0 { return false }
        if count == 0 { return next == recordings.count }
        var offset = 0
        for _ in 0..<count {
          guard buffer.count - offset >= MemoryLayout<UInt32>.size else { return false }
          let length = Int(buffer.loadUnaligned(fromByteOffset: offset, as: UInt32.self))
          guard length >= MemoryLayout<UInt32>.size, length <= buffer.count - offset else { return false }
          let bytes = UnsafeRawBufferPointer(rebasing: UnsafeRawBufferPointer(buffer)[offset..<(offset + length)])
          guard matches(bytes, attributes, next: &next) else { return false }
          offset += length
        }
      }
    }
  }

  /// getattrlistbulk(2) packs the requested fields in attribute order, with
  /// four-byte alignment even for timestamps. Check the returned mask first.
  private func matches(_ bytes: UnsafeRawBufferPointer, _ attributes: attrlist, next: inout Int) -> Bool {
    var index = MemoryLayout<UInt32>.size
    func read<T: BitwiseCopyable>(_ type: T.Type) -> T? {
      guard MemoryLayout<T>.size <= bytes.count - index else { return nil }
      defer { index += MemoryLayout<T>.size }
      return bytes.loadUnaligned(fromByteOffset: index, as: type)
    }
    guard let mask = read(attribute_set_t.self), mask.commonattr == attributes.commonattr else { return false }
    let reference = index
    guard let ref = read(attrreference_t.self), let device = read(dev_t.self), let type = read(fsobj_type_t.self),
          let modified = read(timespec.self), let changed = read(timespec.self), let inode = read(ino_t.self),
          mask.dirattr == 0 || mask.dirattr == attributes.dirattr else { return false }
    let size = mask.dirattr == 0 ? nil : read(off_t.self)
    let start = reference + Int(ref.attr_dataoffset), end = start + Int(ref.attr_length) - 1
    guard start >= index, start < end, end < bytes.count, bytes[end] == 0 else { return false }
    let name = bytes[start..<end]
    guard next < recordings.count, recordings[next].name.utf8.elementsEqual(name) else {
      // Apply the same filter as cutDirectories. A Finder file must not
      // advance the cursor. Unknown bytes or an unexpected ID force a rescan.
      guard let other = String(bytes: name, encoding: .utf8) else { return false }
      return !AudioPolicy.validID(other)
    }
    guard let stamp = recordings[next].stamp, type == VDIR.rawValue, device == stamp.device,
          inode == stamp.inode, size == stamp.size,
          stamp.modified == .init(modified), stamp.changed == .init(changed) else { return false }
    next += 1
    return true
  }
}
