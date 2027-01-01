import Darwin
import Foundation

/// Lock the stable parent of all model installs. The data root has its own
/// independent outbox lock which the worker needs throughout transcription.
package final class TranscriptionModelUse: Sendable {
  private let directory: FileHandle

  package init(in dataDirectory: URL) throws {
    // Existing installs may reach the data directory through a symlink.
    // Readers lock the resolved directory, so cleanup through its physical
    // path is also blocked. Cleanup itself still requires O_NOFOLLOW_ANY.
    let path = dataDirectory.appendingPathComponent("models").path
    let flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC
    var fd = open(path, flags)
    if fd < 0, errno == ENOENT {
      // A first download needs the same lock before any preset exists.
      guard mkdir(path, 0o700) == 0 || errno == EEXIST else { throw POSIXError(.EIO) }
      fd = open(path, flags)
    }
    guard fd >= 0 else { throw POSIXError(.EIO) }
    directory = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    while flock(fd, LOCK_SH) != 0 {
      guard errno == EINTR else { throw POSIXError(.EIO) }
    }
  }

  package func release() {
    _ = flock(directory.fileDescriptor, LOCK_UN)
    try? directory.close()
  }
}
