import Darwin
import Foundation

/// 普通 fsync 可能只写到设备缓存。文件系统不支持 F_FULLFSYNC 时仍请求普通同步。
public enum DurableFile {
  public static func sync(_ fd: Int32) -> Bool {
    fcntl(fd, F_FULLFSYNC) == 0 || fsync(fd) == 0
  }

  public static func syncDirectory(_ directory: URL) throws {
    let dir = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard dir >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    defer { close(dir) }
    guard sync(dir) else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
  }

  /// Publish only complete, owner-only files. A directory sync failure after rename
  /// means the new version is visible but its survival after power loss is unknown.
  public static func write(_ data: Data, to url: URL) throws {
    try write(data, to: url, synchronize: sync)
  }

  static func write(_ data: Data, to url: URL, synchronize: (Int32) -> Bool) throws {
    let dir = open(url.deletingLastPathComponent().path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard dir >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    defer { close(dir) }
    let temp = ".tacit-\(UUID().uuidString).tmp"
    let fd = openat(dir, temp, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    defer { close(fd) }
    var published = false
    defer { if !published { _ = unlinkat(dir, temp, 0) } }
    guard fchmod(fd, 0o600) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    try FileHandle(fileDescriptor: fd, closeOnDealloc: false).write(contentsOf: data)
    guard synchronize(fd) else { throw POSIXError(.EIO) }
    let name = url.lastPathComponent
    var info = stat()
    if fstatat(dir, name, &info, AT_SYMLINK_NOFOLLOW) == 0 {
      guard info.st_mode & S_IFMT == S_IFREG else { throw CocoaError(.fileWriteInvalidFileName) }
    } else if errno != ENOENT {
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
    guard renameat(dir, temp, dir, name) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    published = true
    guard synchronize(dir) else { throw POSIXError(.EIO) }
  }
}
