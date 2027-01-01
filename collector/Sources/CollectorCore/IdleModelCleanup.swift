import CryptoKit
import Darwin
import Foundation

/// A confirmation is for one installed copy, not for a path or a byte total.
package struct IdleModelCleanup: Sendable {
  package struct Preview: Equatable, Sendable {
    package let quality: TranscriptionQuality
    package let name: String
    package let folderName: String
    package let incomplete: Bool
    package var detached: Bool { folderName.hasPrefix(".removing-") }
    package var bytes: Int64 { files.reduce(0) { $0 + $1.allocated } }
    fileprivate let directory: Identity
    fileprivate let files: [File]
    fileprivate let staging: Set<String>
  }

  package enum Outcome: Sendable { case removed, changed, failed, partial }

  private let directory: URL
  private let presets: [TranscriptionQuality.Model]

  package init(in directory: URL) {
    self.init(in: directory, presets: [TranscriptionQuality.precise, .high].compactMap(\.model))
  }

  init(in directory: URL, presets: [TranscriptionQuality.Model]) {
    self.directory = directory
    self.presets = presets
  }

  static func eligible(_ quality: TranscriptionQuality, selected: TranscriptionQuality, busy: Bool) -> Bool {
    (quality == .precise || quality == .high) && quality != selected && !busy
  }

  package func previews() -> [Preview] {
    withModels { models, selected in
      let names = Self.entries(in: models) ?? []
      let leftovers = names.filter { $0.hasPrefix(".removing-") }.sorted()
      return presets.flatMap { model in
        ([model.directory] + leftovers).compactMap { name in
          inspect(model, named: name, models: models, selected: selected) { preview, _ in preview }
        }
      }
    } ?? []
  }

  package func remove(_ confirmed: Preview) -> Outcome {
    guard let model = presets.first(where: { $0.quality == confirmed.quality.rawValue }) else { return .changed }
    let name = confirmed.folderName
    func recheck<T>(_ body: (Int32, Int32) -> T) -> T? {
      withModels { models, selected in
        inspect(model, named: name, models: models, selected: selected) { current, folder -> T? in
          current == confirmed ? body(models, folder) : nil
        }
      }
    }
    // Only hash after confirmation and outside the lock. A new worker or
    // preference change during this potentially long read wins the race.
    guard recheck({ _, _ in true }) == true else { return .changed }
    let path = directory.appendingPathComponent("models").appendingPathComponent(name)
    for file in confirmed.files {
      guard file.matchesDigest(at: path.appendingPathComponent(file.name)) else { return .failed }
    }
    return recheck { models, folder in
      removeVerified(confirmed, named: name, models: models, folder: folder)
    } ?? .changed
  }

  private static let directoryFlags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW

  private func withModels<T>(_ body: (Int32, TranscriptionQuality) -> T?) -> T? {
    let root = open(directory.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY)
    guard root >= 0 else { return nil }
    defer { close(root) }
    let models = openat(root, "models", Self.directoryFlags)
    guard models >= 0 else { return nil }
    defer { close(models) }
    guard flock(models, LOCK_EX | LOCK_NB) == 0 else { return nil }
    defer { _ = flock(models, LOCK_UN) }
    guard let selected = try? CloudTranscriptionSettings.storedQuality(in: root) else { return nil }
    return body(models, selected)
  }

  private func inspect<T>(_ model: TranscriptionQuality.Model, named name: String, models: Int32,
                          selected: TranscriptionQuality, _ body: (Preview, Int32) -> T?) -> T? {
    guard let quality = TranscriptionQuality(rawValue: model.quality),
          let catalog = quality.model, catalog.directory == model.directory,
          catalog.files.map(\.file) == model.files.map(\.file) else { return nil }
    // A process can exit after detach. Never restore over a reinstallation.
    // Earlier versions used a bare UUID; require an unambiguous weight name for those.
    let legacy = name.hasPrefix(".removing-") && UUID(uuidString: String(name.dropFirst(".removing-".count))) != nil
    let prefix = ".removing-\(model.quality)-"
    if name == model.directory {
      guard Self.eligible(quality, selected: selected, busy: false) else { return nil }
    } else {
      // Selection protects the active installation. A previous removal has its own
      // directory and file identities, even after the same quality is reinstalled.
      guard legacy || (name.hasPrefix(prefix) && UUID(uuidString: String(name.dropFirst(prefix.count))) != nil)
        else { return nil }
      guard Self.independentInstall(model, in: models) else { return nil }
    }
    let folder = openat(models, name, Self.directoryFlags)
    guard folder >= 0 else { return nil }
    defer { close(folder) }
    // On case-insensitive volumes openat can resolve a differently named user folder.
    var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    var info = stat()
    guard fcntl(folder, F_GETPATH, &path) == 0, String(cString: path).hasSuffix("/models/" + name),
          fstat(folder, &info) == 0, let names = Self.entries(in: folder) else { return nil }
    // A killed downloader can leave its own directory. Never enter it or
    // count its unverified bytes in the user's confirmation.
    let staging = names.subtracting(model.files.map(\.file))
    guard staging.allSatisfy({ Self.isStagingDirectory($0, in: folder) }),
          !legacy || names.contains(where: { $0.hasSuffix(".safetensors") }) else { return nil }
    var files: [File] = []
    for spec in model.files where names.contains(spec.file) {
      guard let file = File(spec, in: folder) else { return nil }
      files.append(file)
    }
    let preview = Preview(quality: quality, name: model.name, folderName: name, incomplete: files.count != model.files.count,
                          directory: Identity(info), files: files, staging: staging)
    guard preview.bytes > 0 else { return nil }
    return body(preview, folder)
  }

  // An active preset or one of its files may be a link back into the detached copy.
  // Check without following links, both before and after hashing the confirmed files.
  private static func independentInstall(_ model: TranscriptionQuality.Model, in models: Int32) -> Bool {
    let installed = openat(models, model.directory, directoryFlags)
    guard installed >= 0 else { return errno == ENOENT }
    defer { close(installed) }
    return model.files.allSatisfy { file in
      var info = stat()
      if fstatat(installed, file.file, &info, AT_SYMLINK_NOFOLLOW) != 0 { return errno == ENOENT }
      return info.st_mode & S_IFMT == S_IFREG
    }
  }

  private func removeVerified(_ preview: Preview, named name: String, models: Int32, folder: Int32) -> Outcome {
    // Detach the directory atomically. A concurrent install at the public
    // path can never become the target of an unlink. Never recursively delete.
    let temporary = ".removing-\(preview.quality.rawValue)-\(UUID().uuidString)"
    guard renameatx_np(models, name, models, temporary, UInt32(RENAME_EXCL)) == 0 else { return .failed }
    var changed = false
    func restore() -> Outcome {
      let restored = renameatx_np(models, temporary, models, name, UInt32(RENAME_EXCL)) == 0
      return changed || !restored ? .partial : .failed
    }
    var info = stat()
    guard fstatat(models, temporary, &info, AT_SYMLINK_NOFOLLOW) == 0, Identity(info) == preview.directory,
          Self.entries(in: folder) == preview.staging.union(preview.files.map(\.name)),
          preview.files.allSatisfy({ $0.unchanged(in: folder) }) else { return restore() }
    for file in preview.files {
      guard file.unchanged(in: folder), unlinkat(folder, file.name, 0) == 0 else { return restore() }
      changed = true
    }
    if !preview.staging.isEmpty {
      return renameatx_np(models, temporary, models, name, UInt32(RENAME_EXCL)) == 0 ? .removed : .partial
    }
    guard unlinkat(models, temporary, AT_REMOVEDIR) == 0 else { return restore() }
    return .removed
  }

  private static func isStagingDirectory(_ name: String, in folder: Int32) -> Bool {
    guard name.wholeMatch(of: #/(\.download-[a-f0-9]{32}|\.(download|tied)-[A-Za-z0-9]{6})/#) != nil else { return false }
    var info = stat()
    return fstatat(folder, name, &info, AT_SYMLINK_NOFOLLOW) == 0 && info.st_mode & S_IFMT == S_IFDIR
  }

  private static func entries(in folder: Int32) -> Set<String>? {
    let fd = openat(folder, ".", directoryFlags)
    guard fd >= 0 else { return nil }
    guard let stream = fdopendir(fd) else { close(fd); return nil }
    defer { closedir(stream) }
    var names = Set<String>()
    while true {
      errno = 0
      guard let entry = readdir(stream) else { return errno == 0 ? names : nil }
      let name = withUnsafeBytes(of: entry.pointee.d_name) {
        String(decoding: $0.prefix(Int(entry.pointee.d_namlen)), as: UTF8.self)
      }
      if name != "." && name != ".." { names.insert(name) }
    }
  }

  fileprivate struct Identity: Equatable, Sendable {
    let device: dev_t
    let inode: ino_t
    init(_ info: stat) { device = info.st_dev; inode = info.st_ino }
  }

  fileprivate struct File: Equatable, Sendable {
    let name, digest: String
    let identity: Identity
    let size, allocated: Int64
    let seconds, nanoseconds: Int

    init?(_ spec: TranscriptionQuality.Model.File, in folder: Int32) {
      var info = stat()
      guard fstatat(folder, spec.file, &info, AT_SYMLINK_NOFOLLOW) == 0,
            info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
            info.st_flags & UInt32(UF_IMMUTABLE | SF_IMMUTABLE | UF_APPEND | SF_APPEND) == 0,
            let expected = spec.digest(for: info.st_size) else { return nil }
      name = spec.file
      digest = expected
      identity = Identity(info)
      size = info.st_size
      allocated = info.st_blocks * 512
      seconds = info.st_ctimespec.tv_sec
      nanoseconds = info.st_ctimespec.tv_nsec
    }

    private func matches(_ info: stat) -> Bool {
      info.st_mode & S_IFMT == S_IFREG && info.st_nlink == 1 && Identity(info) == identity &&
        size == info.st_size && allocated == info.st_blocks * 512 &&
        seconds == info.st_ctimespec.tv_sec && nanoseconds == info.st_ctimespec.tv_nsec
    }

    func unchanged(in folder: Int32) -> Bool {
      var info = stat()
      return fstatat(folder, name, &info, AT_SYMLINK_NOFOLLOW) == 0 && matches(info)
    }

    func matchesDigest(at url: URL) -> Bool {
      let fd = open(url.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW_ANY)
      guard fd >= 0 else { return false }
      defer { close(fd) }
      var info = stat()
      guard fstat(fd, &info) == 0, matches(info) else { return false }
      var hash = SHA256()
      var buffer = [UInt8](repeating: 0, count: 1 << 20)
      var remaining = size
      while remaining > 0 {
        let count = read(fd, &buffer, min(buffer.count, Int(remaining)))
        guard count > 0 else { return false }
        buffer.withUnsafeBytes { hash.update(bufferPointer: UnsafeRawBufferPointer(rebasing: $0[..<count])) }
        remaining -= Int64(count)
      }
      return hash.finalize().map { String(format: "%02x", $0) }.joined() == digest
    }
  }
}
