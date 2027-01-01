import Darwin
import Foundation

/// A snapshot of this installation's data directory. Unlike ReclaimableFile,
/// these numbers include in-use data and never authorize a cleanup.
package struct LocalStorageUsage: Equatable, Sendable {
  package enum Category: String, CaseIterable, Sendable {
    case models, history, audio, remoteAudio, frames, imports, other

    static func classify(_ name: String, directory: Bool) -> Self {
      if directory {
        switch name {
        case "models": return .models
        case "audio": return .audio
        case "visual-frames": return .frames
        case "imported-media": return .imports
        default: return .other
        }
      }
      switch name {
      case "history.db", "history.db-wal", "history.db-shm", "history.db-journal": return .history
      default: return .other
      }
    }
  }

  private struct Identity: Hashable {
    let device: dev_t
    let inode: ino_t
  }

  private var sizes: [Category: Int64] = [:]
  package var total: Int64 { sizes.values.reduce(0, +) }
  package subscript(_ category: Category) -> Int64 { sizes[category, default: 0] }

  /// Nonisolated so a SwiftUI task can cancel the walk without blocking the main actor.
  package static func read(in root: URL) async throws -> Self {
    try scan(root)
  }

  private static func scan(_ root: URL) throws -> Self {
    try Task.checkCancellation()
    var info = stat()
    guard lstat(root.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else { throw POSIXError(.ENOTDIR) }
    let volume = info.st_dev
    var failed = false
    guard let entries = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [], errorHandler: { _, error in
      // An active recording or temporary file can disappear between entries.
      if (error as? CocoaError)?.code == .fileReadNoSuchFile { return true }
      failed = true
      return false
    }) else { throw POSIXError(.EIO) }

    var usage = Self()
    var linked: [Identity: (Category, Int64)] = [:]
    let priority = Dictionary(uniqueKeysWithValues: Category.allCases.enumerated().map { ($1, $0) })
    var category = Category.other
    var binding = false
    while let file = entries.nextObject() as? URL {
      try Task.checkCancellation()
      guard lstat(file.path, &info) == 0 else {
        if errno == ENOENT { continue }
        throw POSIXError(.EIO)
      }
      let type = info.st_mode & S_IFMT
      if info.st_dev != volume || type == S_IFLNK {
        if type == S_IFDIR { entries.skipDescendants() }
        continue
      }
      if entries.level == 1 {
        let name = file.lastPathComponent
        category = .classify(name, directory: type == S_IFDIR)
        binding = name.hasPrefix("remote-") && DeviceProtocol.isValidHubID(String(name.dropFirst("remote-".count)))
      } else if entries.level == 2, binding {
        // The audio a recorder kept while paired stays here after switching back.
        let name = file.lastPathComponent
        if type == S_IFDIR, let generation = Int(name.dropFirst("audio-generation-".count)),
           generation > 0, name == "audio-generation-\(generation)" {
          // These files stay on this Mac but are outside the local library's backup.
          category = .remoteAudio
        } else {
          category = .other
        }
      }
      guard type == S_IFREG else { continue }
      let allocated = Int64(info.st_blocks) * 512
      if info.st_nlink > 1 {
        // An alias outside the recording directory must not move its bytes
        // into Other just because directory traversal encountered it first.
        let id = Identity(device: info.st_dev, inode: info.st_ino)
        if let (previous, _) = linked[id], priority[previous]! <= priority[category]! { continue }
        linked[id] = (category, allocated)
      } else {
        usage.sizes[category, default: 0] += allocated
      }
    }
    guard !failed else { throw POSIXError(.EIO) }
    for (category, bytes) in linked.values { usage.sizes[category, default: 0] += bytes }
    return usage
  }
}
