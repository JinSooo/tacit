import CryptoKit
import Foundation
import UniformTypeIdentifiers

/// One encrypted database per selection. The extension can never open the
/// phone's history. Only a closed, atomically published directory is consumed.
struct MediaInbox: Sendable {
  struct Entry: Codable, Sendable {
    let original: MediaOriginal
    let batch: MediaBatch
    let position: Int
  }

  let directory: URL
  let key: SymmetricKey

  // Serialize the short publication and inventory operations across extension
  // processes. A crash releases the directory lock. Copying, opening SQLite
  // and importing a large file never run under it.
  private func withPublicationLock<T>(_ body: () throws -> T) throws -> T {
    let fd = Darwin.open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_EXLOCK)
    guard fd >= 0 else { throw LocalError.storage }
    defer { Darwin.close(fd) }
    return try body()
  }

  // Old deliveries have just a UUID. Keep using that same UUID to authenticate
  // the encrypted manifest, independent of the directory's queue position.
  private static func delivery(_ name: String) -> (id: String, order: UInt64)? {
    let parts = name.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
    guard let id = parts.first.map(String.init), UUID(uuidString: id)?.uuidString == id else { return nil }
    if parts.count == 1 { return (id, 0) }
    guard let order = UInt64(parts[1]), order > 0, String(order) == parts[1] else { return nil }
    return (id, order)
  }

  static func shared(create: Bool) throws -> MediaInbox? {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "TacitMediaGroup") as? String,
          let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      if create { throw LocalError.unavailable }
      return nil
    }
    let root = container.appending(path: "Incoming", directoryHint: .isDirectory)
    let exists = FileManager.default.fileExists(atPath: root.path)
    if !exists && !create { return nil }
    // A missing key must not be replaced while any old deliveries exist.
    let empty = exists ? try FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty : true
    if empty && !create { return nil }
    return try MediaInbox(directory: root, key: Vault.deviceKey(create: create && empty, inboxGroup: group))
  }

  func stage(_ url: URL, name: String, batch: MediaBatch, position: Int) throws {
    let fm = FileManager.default
    let protection: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.complete]
    try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: protection)
    var root = directory, properties = URLResourceValues()
    properties.isExcludedFromBackup = true
    try root.setResourceValues(properties)
    let id = UUID().uuidString
    let working = root.appending(path: ".writing-" + id, directoryHint: .isDirectory)
    try fm.createDirectory(at: working, withIntermediateDirectories: false, attributes: protection)
    do {
      try autoreleasepool {
        let vault = try Vault(file: working.appending(path: "incoming.sqlite"), key: key)
        guard case .staged(let original) = try MediaOriginal.prepare(url, name: name, isPrivate: batch.isPrivate, in: vault)
        else { throw MediaFailure.storage }
        try vault.put(Entry(original: original, batch: batch, position: position), "share/" + id)
        try vault.checkpoint()
      }
      try withPublicationLock {
        // The rename publishes both the payload and its order. No counter to
        // recover after an interruption or to keep once the queue is empty.
        let names = try fm.contentsOfDirectory(atPath: root.path)
        let last = names.lazy.compactMap { Self.delivery($0)?.order }.max() ?? 0
        guard last < UInt64.max else { throw MediaFailure.storage }
        let final = root.appending(path: "\(id).\(last + 1)", directoryHint: .isDirectory)
        try fm.moveItem(at: working, to: final)
      }
    } catch {
      try? fm.removeItem(at: working)
      throw error
    }
  }

  static func representation(_ provider: NSItemProvider) -> UTType? {
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }.filter {
      $0.conforms(to: .image) || $0.conforms(to: .movie) || $0.conforms(to: .audio) || $0.conforms(to: .video)
        || MediaKind.matching($0.preferredFilenameExtension ?? "") != nil
    }
    return types.first { MediaKind.matching($0.preferredFilenameExtension ?? "") != nil } ?? types.first
  }

  static func fileName(_ supplied: String, url: URL, type: UTType) -> String {
    let supplied = (supplied as NSString).lastPathComponent as NSString
    let ext = [url.pathExtension, type.preferredFilenameExtension ?? "", supplied.pathExtension]
      .first { MediaKind.matching($0) != nil } ?? url.pathExtension
    let base = MediaKind.matching(supplied.pathExtension) == nil ? String(supplied) : supplied.deletingPathExtension
    return base + "." + ext
  }

  static func kind(_ provider: NSItemProvider) -> MediaKind? {
    guard let type = representation(provider) else { return nil }
    if type.conforms(to: .image) { return .image }
    if type.conforms(to: .audio) { return .audio }
    if type.conforms(to: .movie) || type.conforms(to: .video) { return .video }
    return MediaKind.matching(type.preferredFilenameExtension ?? "")
  }

  @MainActor
  func accept(_ provider: NSItemProvider, name: String, batch: MediaBatch, position: Int) async throws {
    guard let type = Self.representation(provider) else { throw MediaFailure.unsupported }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      provider.loadInPlaceFileRepresentation(forTypeIdentifier: type.identifier) { url, _, _ in
        continuation.resume(with: Result {
          guard let url else { throw MediaFailure.unreadable }
          try stage(url, name: Self.fileName(name, url: url, type: type), batch: batch, position: position)
        })
      }
    }
  }

  #if !TACIT_SHARE_EXTENSION
  static func sharedSnapshot() async throws -> (MediaInbox, [String])? {
    guard let inbox = try shared(create: false) else { return nil }
    return (inbox, try inbox.pending())
  }

  func pending(now: Date = Date()) throws -> [String] {
    let fm = FileManager.default
    let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey, .creationDateKey, .contentModificationDateKey]
    let files = try withPublicationLock {
      try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys))
    }
    var ready: [(name: String, order: UInt64, created: Date)] = []
    for file in files {
      let name = file.lastPathComponent
      if let delivery = Self.delivery(name) {
        let info = try file.resourceValues(forKeys: keys)
        guard info.isDirectory == true, info.isSymbolicLink != true else { continue }
        // Opening a legacy SQLite database for retry can change the folder's
        // modification date. Its creation date survives that retry.
        ready.append((name, delivery.order, info.creationDate ?? info.contentModificationDate ?? .distantPast))
      }
      // The OS can end a share before the completion handler runs. Never
      // expire a successfully published item, including one we cannot read.
      if name.hasPrefix(".writing-"), UUID(uuidString: String(name.dropFirst(9))) != nil,
         let info = try? file.resourceValues(forKeys: keys), info.isDirectory == true, info.isSymbolicLink != true,
         let modified = info.contentModificationDate, now.timeIntervalSince(modified) > 86_400 {
        try? fm.removeItem(at: file)
      }
    }
    return ready.sorted { ($0.order, $0.created, $0.name) < ($1.order, $1.created, $1.name) }.map(\.name)
  }

  func intake(_ id: String, into library: Library) async throws -> MediaSave {
    guard let delivery = Self.delivery(id) else { throw LocalError.damaged }
    let folder = directory.appending(path: id, directoryHint: .isDirectory)
    let url = folder.appending(path: "incoming.sqlite")
    let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
    guard info.isRegularFile == true, info.isSymbolicLink != true else { throw LocalError.damaged }
    let (entry, draft) = try autoreleasepool {
      let handoff = try Vault(file: url, key: key)
      let entry = try handoff.require(Entry.self, "share/" + delivery.id)
      let file = entry.original
      let name = (file.name as NSString).pathExtension.lowercased() == file.ext ? file.name : file.name + "." + file.ext
      let draft = try MediaOriginal.prepare(size: file.size, name: name, isPrivate: entry.batch.isPrivate, in: library.vault) {
        try file.bytes($0, in: handoff)
      }
      return (entry, draft)
    }
    let result = try await library.saveMedia(draft, batch: entry.batch, position: entry.position)
    // The normal receipt or tombstone covers a crash between these operations.
    try FileManager.default.removeItem(at: folder)
    return result
  }
  #endif
}
