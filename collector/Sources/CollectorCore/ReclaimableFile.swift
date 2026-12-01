import Darwin
import Foundation

/// Physical allocation of an unshared regular file, without following symlinks.
public struct ReclaimableFile: Equatable, Sendable {
  public let bytes: Int64
  private let device: dev_t
  private let inode: ino_t
  private let size: off_t
  private let modifiedSeconds: Int
  private let modifiedNanoseconds: Int

  public static func read(_ url: URL) throws -> Self? {
    var info = stat()
    if lstat(url.path, &info) != 0 {
      let code = errno
      if code == ENOENT { return nil }
      throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
    }
    guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { throw POSIXError(.EINVAL) }
    return Self(bytes: Int64(info.st_blocks) * 512, device: info.st_dev, inode: info.st_ino, size: info.st_size,
      modifiedSeconds: info.st_mtimespec.tv_sec, modifiedNanoseconds: info.st_mtimespec.tv_nsec)
  }
}
