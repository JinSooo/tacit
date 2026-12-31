import CryptoKit
import Darwin
import Foundation

// Same authenticated index, manifest and blocks as an iPhone cloud backup.
// Only the private staging directory can be written. A user-selected backup
// is read-only, and only the names derived by the repository are opened.
private struct StorageFolderObjects: StorageRemote {
  let root: URL
  let writing: Bool

  private func item(_ name: String) throws -> URL {
    guard name.storageMatches("tacit-ios-v1-[a-f0-9]{32}-(index|(block|point)-[a-f0-9]{64})") else {
      throw StorageError.invalid
    }
    return root.appendingPathComponent(name, isDirectory: false)
  }

  static func read(_ file: URL, limit: Int) throws -> StorageRemoteObject {
    let fd = Darwin.open(file.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else {
      if errno == EACCES || errno == EPERM { throw StorageError.access }
      throw StorageError.invalid
    }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? handle.close() }
    var info = stat()
    guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1,
          info.st_size >= 28, info.st_size <= limit else { throw StorageError.invalid }
    var data = Data()
    while data.count < info.st_size {
      guard let part = try handle.read(upToCount: Int(info.st_size) - data.count), !part.isEmpty else {
        throw StorageError.invalid
      }
      data.append(part)
    }
    guard (try handle.read(upToCount: 1))?.isEmpty != false else { throw StorageError.changed }
    return StorageRemoteObject(data: data, tag: nil, size: info.st_size, version: nil)
  }

  func get(_ name: String, limit: Int) async throws -> StorageRemoteObject? {
    try Task.checkCancellation()
    let url = try item(name)
    if writing {
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      return try Self.read(url, limit: limit)
    }
    var result: Result<StorageRemoteObject, Error>?
    var error: NSError?
    NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &error) { file in
      result = Result { try Self.read(file, limit: limit) }
    }
    if let error {
      if (error as? CocoaError)?.code == .fileReadNoSuchFile { throw StorageError.invalid }
      throw error
    }
    guard let result else { throw StorageError.invalid }
    return try result.get()
  }

  func put(_ name: String, _ data: Data, match: String?, create: Bool, beforeWrite: @Sendable () throws -> Void) async throws {
    guard writing, create, match == nil else { throw StorageError.changed }
    try beforeWrite()
    try data.write(to: item(name), options: [.withoutOverwriting, .completeFileProtection])
  }

  func head(_ name: String) async throws -> StorageRemoteObject? { throw StorageError.unsupported }
  func remove(_ name: String, prior: StorageRemoteObject) async throws { throw StorageError.unsupported }
  func removable(_ object: StorageRemoteObject) -> Bool { false }
}

final class StorageScratch: Sendable {
  let url = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
  init() throws {
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false,
      attributes: [.protectionKey: FileProtectionType.complete])
  }
  deinit { try? FileManager.default.removeItem(at: url) }

  func audioVault() throws -> Vault {
    try Vault(file: url.appending(path: "clips.sqlite"), key: SymmetricKey(size: .bits256), retaining: self)
  }
}

// The key is never persisted. A failed read or cancelled confirmation can
// discard this vault without touching the recording library or its ledger.
final class StorageStagedAudio: Sendable {
  private let vault: Vault
  let ids: Set<UUID>

  fileprivate init(vault: Vault, ids: Set<UUID>) {
    self.vault = vault
    self.ids = ids
  }

  func bytes(_ id: UUID) throws -> Data { try vault.require(Data.self, id.uuidString) }
}

struct StoragePreparedRestore: Sendable {
  let payload: StoragePayload
  let audio: StorageStagedAudio?

  init(_ payload: StoragePayload) {
    self.payload = payload
    audio = nil
  }

  fileprivate init(_ payload: StoragePayload, audio: StorageStagedAudio) {
    self.payload = payload
    self.audio = audio
  }

  var summary: StorageSummary {
    let text = payload.summary
    return StorageSummary(records: text.records, lines: text.lines, audio: audio?.ids.count ?? text.audio,
                          first: text.first, last: text.last)
  }

  func restore(into library: Library) async throws -> StorageImportResult {
    try Task.checkCancellation()
    return try await library.storageRestore(payload, staged: audio)
  }
}

enum StorageFolder {
  // Capture only the identity of the directory we created. A renamed or
  // substituted folder must neither be published nor recursively removed.
  private struct Identity: Equatable {
    let device: dev_t
    let inode: ino_t

    init?(_ url: URL) {
      var info = stat()
      guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else { return nil }
      device = info.st_dev
      inode = info.st_ino
    }
  }

  struct Pending {
    let directory: URL
    private let identity: Identity
    private let destination: URL
    private let files: [(name: String, length: Int, digest: SHA256.Digest)]
    private let index: (name: String, bytes: Data)
    private let plan: StorageCloudPlan

    fileprivate init(scratch: URL, parent: URL, plan: StorageCloudPlan) throws {
      let manager = FileManager.default
      let name = "Tacit-iPhone-" + UUID().uuidString
      let pending = parent.appending(path: name + ".partial", directoryHint: .isDirectory)
      let items = try manager.contentsOfDirectory(at: scratch, includingPropertiesForKeys: nil)
      let indexes = items.filter { $0.lastPathComponent.hasSuffix("-index") }
      guard indexes.count == 1, let catalog = indexes.first else { throw StorageError.invalid }
      // Keep the encrypted index inside the sandbox until final verification.
      self.index = (catalog.lastPathComponent, try Data(contentsOf: catalog))
      self.destination = parent.appending(path: name, directoryHint: .isDirectory)
      self.directory = pending
      self.plan = plan
      try manager.createDirectory(at: pending, withIntermediateDirectories: false)
      guard let created = Identity(pending) else { throw StorageError.unavailable }
      self.identity = created
      do {
        self.files = try items.filter { $0 != catalog }.map { url in
          try Task.checkCancellation()
          return try autoreleasepool {
            let bytes = try Data(contentsOf: url)
            let item = pending.appendingPathComponent(url.lastPathComponent)
            try plan.checkAudioWindow()
            try manager.moveItem(at: url, to: item)
            return (url.lastPathComponent, bytes.count, SHA256.hash(data: bytes))
          }
        }
      } catch {
        if Identity(pending) == created { try? manager.removeItem(at: pending) }
        throw error
      }
    }

    func discard() {
      if Identity(directory) == identity { try? FileManager.default.removeItem(at: directory) }
    }

    // Serialize only the final check and publication with library edits.
    // This does not hold the recording vault's transaction lock over file I/O.
    func publish(from library: isolated Library) throws -> URL {
      let coordinator = NSFileCoordinator()
      var result: Result<URL, Error>?
      var error: NSError?
      coordinator.coordinate(writingItemAt: directory, options: .forMoving,
                             writingItemAt: destination, options: [], error: &error) { pending, target in
        result = Result {
          guard Identity(pending) == identity else { throw StorageError.changed }
          for file in files {
            try Task.checkCancellation()
            try autoreleasepool {
              let url = pending.appendingPathComponent(file.name)
              let bytes = try StorageFolderObjects.read(url, limit: file.length).data
              guard bytes.count == file.length, SHA256.hash(data: bytes) == file.digest else {
                throw StorageError.changed
              }
            }
          }
          try Task.checkCancellation()
          try library.storageVerifyCloud(plan)
          let url = pending.appendingPathComponent(index.name)
          try index.bytes.write(to: url, options: .withoutOverwriting)
          guard try StorageFolderObjects.read(url, limit: index.bytes.count).data == index.bytes,
                Identity(pending) == identity else { throw StorageError.changed }
          try Task.checkCancellation()
          try FileManager.default.moveItem(at: pending, to: target)
          coordinator.item(at: pending, didMoveTo: target)
          return target
        }
      }
      if let error { throw error }
      guard let result else { throw StorageError.unavailable }
      return try result.get()
    }
  }

  static func prepare(in parent: URL, key: StorageRecoveryKey, library: Library) async throws -> Pending {
    let scratch = try StorageScratch()
    let plan = try await library.storageCloudPlan()
    let repository = StorageCloudRepository(remote: StorageFolderObjects(root: scratch.url, writing: true), secret: key)
    _ = try await repository.save(plan, from: library)
    try Task.checkCancellation()
    var result: Result<Pending, Error>?
    var error: NSError?
    NSFileCoordinator().coordinate(writingItemAt: parent, options: [], error: &error) { target in
      result = Result { try Pending(scratch: scratch.url, parent: target, plan: plan) }
    }
    if let error { throw error }
    guard let result else { throw StorageError.unavailable }
    return try result.get()
  }

  static func save(in parent: URL, key: StorageRecoveryKey, library: Library) async throws -> URL {
    let scoped = parent.startAccessingSecurityScopedResource()
    defer { if scoped { parent.stopAccessingSecurityScopedResource() } }
    let pending = try await prepare(in: parent, key: key, library: library)
    defer { pending.discard() }
    return try await pending.publish(from: library)
  }

  static func inspect(_ folder: URL, key: StorageRecoveryKey, library: Library) async throws -> StoragePreparedRestore {
    let scoped = folder.startAccessingSecurityScopedResource()
    defer { if scoped { folder.stopAccessingSecurityScopedResource() } }
    let values = try folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
    guard values.isDirectory == true, values.isSymbolicLink != true else { throw StorageError.invalid }
    let repository = StorageCloudRepository(remote: StorageFolderObjects(root: folder, writing: false), secret: key)
    let points = try await repository.points()
    guard points.count == 1, let point = points.first else { throw StorageError.invalid }
    let check = { (source: UUID, generation: Int) async throws in
      try Task.checkCancellation()
      try await library.storageCheckRecovery(source: source, generation: generation)
    }
    let payload = try await repository.load(point, check: check)
    let vault = try StorageScratch().audioVault()
    var ids = Set<UUID>()
    try await repository.readAudio(point, text: payload, check: check) { id, pcm in
      try Task.checkCancellation()
      guard ids.insert(id).inserted else { throw StorageError.invalid }
      try vault.put(pcm, id.uuidString)
    }
    return StoragePreparedRestore(payload, audio: StorageStagedAudio(vault: vault, ids: ids))
  }
}
