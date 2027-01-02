import Foundation
import CryptoKit
import Darwin
import Security
import CollectorCore

extension FileHandle {
  // A concurrent spawn may still hold a copy until exec, even with O_CLOEXEC.
  // Closing our descriptor alone would leave the next worker seeing a stale lock.
  package func releaseWorkerLock() {
    _ = flock(fileDescriptor, LOCK_UN)
    try? close()
  }
}

/// 采集端和 worker 共用；不会把解密后的音频写到临时文件。
public final class AudioStore {
  public let root: URL
  /// 每份文档都要核对它在录音库里面，规范化一次路径不便宜，根目录的只算一遍。
  private let rootComponents: [String]
  let key: SymmetricKey
  private let fm = FileManager.default
  let packCache = AudioPack.Cache()
  #if DEBUG
  private let recoveryReadLock = NSLock()
  private var recoveryReadCount = 0
  var recoverySegmentReads: Int { recoveryReadLock.withLock { recoveryReadCount } }
  private let scanCountLock = NSLock()
  private var scanCounts = (metadata: 0, cut: 0)
  /// 从磁盘读了几份 meta.json；测试据此确认同一轮没有把全部录音重读一遍。
  package var metadataReads: Int { scanCountLock.withLock { scanCounts.metadata } }
  /// 逐个查了几个录音文件夹有没有单段删除的文件。
  var cutFolderChecks: Int { scanCountLock.withLock { scanCounts.cut } }
  func countCutFolderCheck() { scanCountLock.withLock { scanCounts.cut += 1 } }
  #endif
  public init(dataDirectory: URL, key: SymmetricKey? = nil) throws {
    root = dataDirectory.appendingPathComponent("audio", isDirectory: true)
    self.key = try key ?? Self.loadKey()
    try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    rootComponents = root.standardizedFileURL.pathComponents
    try rejectLink(root)
  }
  /// Only for an explicit request to inspect saved audio when the collector has no open store.
  /// Do not create or migrate a key, or create a directory.
  public static func openExisting(dataDirectory: URL, allowLegacyKey: Bool = true) throws -> AudioStore? {
    try openExisting(dataDirectory: dataDirectory, allowLegacyKey: allowLegacyKey, key: nil)
  }

  /// The supplied key lets offline tools open synthetic data without accessing the Keychain.
  package static func openExisting(dataDirectory: URL, allowLegacyKey: Bool = true, key: SymmetricKey?) throws -> AudioStore? {
    let root = dataDirectory.appendingPathComponent("audio", isDirectory: true)
    guard FileManager.default.fileExists(atPath: root.path) else { return nil }
    guard let key = try key ?? readKey(migrate: false) ?? (allowLegacyKey ? readLegacy().map({ SymmetricKey(data: $0.data) }) : nil) else {
      throw AudioError.keychain(errSecItemNotFound)
    }
    return try AudioStore(existingRoot: root, key: key)
  }

  private init(existingRoot: URL, key: SymmetricKey) throws {
    root = existingRoot
    rootComponents = existingRoot.standardizedFileURL.pathComponents
    self.key = key
    try rejectLink(root)
  }
  private static let service = SecurityCLI.service, legacyService = SecurityCLI.legacyService, account = "audio-key-hex", legacyAccount = "audio-key"
  /// 用系统 security 命令读写（和 hub 的数据库密钥一样）：钥匙串只认 /usr/bin/security，
  /// 自签名的 app 重新构建后不用再授权，也不会因为授权框没人点而卡住录音线程。（2026-11-09 确认）
  public static func loadKey() throws -> SymmetricKey {
    if let key = try readKey() { return key }
    // 旧版用 SecItem 存二进制密钥，只认具体构建：迁移一次（这次会弹授权框），之后只用 security。
    let legacy = try readLegacy()
    let key = legacy.map { SymmetricKey(data: $0.data) } ?? SymmetricKey(size: .bits256)
    let hex = key.withUnsafeBytes { $0.map { String(format: "%02x", $0) }.joined() }
    // 经 `security -i` 从标准输入写入，密钥不进进程参数；退出码不可靠，以读回为准。
    let added = try security(["-i"], stdin: SecurityCLI.addGenericPasswordCommand(service: service, account: account, hexValue: hex)).status
    guard let stored = try readKey() else { throw AudioError.keychain(added == 0 ? -3 : added) }
    let same = stored.withUnsafeBytes { a in key.withUnsafeBytes { b in a.elementsEqual(b) } }
    if let legacy, same {
      SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: legacy.service, kSecAttrAccount as String: legacyAccount] as CFDictionary)
    }
    return stored
  }
  public static func existingDiagnosticKey() -> SymmetricKey? { try? readKey(migrate: false) }

  public func operationRecorder(directory: URL, scope: String,
                                attemptWaitMilliseconds: Int = OperationRecorder.defaultAttemptWaitMilliseconds) -> OperationRecorder? {
    OperationRecorder(directory: directory, scope: scope, attemptWaitMilliseconds: attemptWaitMilliseconds) { [key] in key }
  }

  private static func readKey(migrate: Bool = true) throws -> SymmetricKey? {
    let result = try SecurityCLI.findGenericPassword(account: account, service: service,
      legacyService: legacyService, runner: { arguments, stdin in
        guard migrate || stdin == nil else { return (0, "") }
        return try security(arguments, stdin: stdin)
      })
    let (status, text) = result
    if status == 44 { return nil }
    guard status == 0, text.count == 64, text.allSatisfy(\.isHexDigit) else { throw AudioError.keychain(status) }
    var bytes: [UInt8] = []; var i = text.startIndex
    while i < text.endIndex { let j = text.index(i, offsetBy: 2); bytes.append(UInt8(text[i..<j], radix: 16)!); i = j }
    return SymmetricKey(data: bytes)
  }
  private static func readLegacy() throws -> (service: String, data: Data)? {
    for candidate in [service, legacyService] {
      let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: candidate,
        kSecAttrAccount as String: legacyAccount, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
      var result: CFTypeRef?
      let status = SecItemCopyMatching(query as CFDictionary, &result)
      if status == errSecItemNotFound { continue }
      guard status == errSecSuccess, let data = result as? Data, data.count == 32 else { throw AudioError.keychain(status) }
      return (candidate, data)
    }
    return nil
  }
  /// 10 秒没返回就放弃，交给调用方报错并稍后重试，不无限等待。
  private static func security(_ arguments: [String], stdin: Data? = nil) throws -> (status: Int32, text: String) {
    do { return try SecurityCLI.run(arguments, stdin: stdin) }
    catch let failure as SecurityCLI.Failure { throw AudioError.keychain(failure.status) }
  }

  public func directory(for meta: AudioMetadata) throws -> URL {
    try meta.validate()
    return try directory(forValidated: meta)
  }
  private func directory(forValidated meta: AudioMetadata) throws -> URL {
    let day = String(meta.t_start.prefix(10))
    guard day.range(of: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", options: .regularExpression) != nil else { throw AudioError.invalidPath }
    let parent = root.appendingPathComponent(day, isDirectory: true)
    let dir = parent.appendingPathComponent(meta.id, isDirectory: true)
    try rejectLink(parent); try rejectLink(dir)
    return dir
  }
  /// 两路的首个人声段可能乱序返回；跨午夜时保持同一 ULID，移动整个 open 目录。
  public func moveOpenConversation(from old: AudioMetadata, to new: AudioMetadata) throws {
    guard old.status == .open, new.status == .open, old.id == new.id else { throw AudioError.invalidTransition }
    let source = try directory(for: old), target = try directory(for: new)
    guard source != target else { return try writeMetadata(new) }
    try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try fm.moveItem(at: source, to: target)
    do { try writeMetadata(new) }
    catch { try? fm.moveItem(at: target, to: source); throw error }
  }
  public func writeMetadata(_ meta: AudioMetadata) throws {
    let dir = try directory(for: meta)
    try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try writePrivateData(try meta.encoded(), to: dir.appendingPathComponent("meta.json"))
  }
  /// Update a closed conversation without recreating a directory removed during transcription.
  public func updateMetadata(_ meta: AudioMetadata) throws {
    let dir = try directory(for: meta)
    try writePrivateData(try meta.encoded(), to: dir.appendingPathComponent("meta.json"))
  }

  private var relistenStopFile: URL { root.appendingPathComponent(".relisten-disabled") }

  package var allowsRelisten: Bool { !fm.fileExists(atPath: relistenStopFile.path) }

  // 只有采集进程当前采用的库才需跟踪。同步回复可能已经排队，撤销必须在清理返回前可见。
  private var removedRelistenIDs: Set<String>?
  package func beginTrackingRelistenRemovals() {
    cacheLock.withLock { removedRelistenIDs = [] }
  }
  func recordRelistenRemoval(_ ids: Set<String>) {
    guard !ids.isEmpty else { return }
    cacheLock.withLock { removedRelistenIDs?.formUnion(ids) }
  }
  package func takeRelistenRemovals() -> Set<String> {
    cacheLock.withLock {
      guard let ids = removedRelistenIDs, !ids.isEmpty else { return [] }
      removedRelistenIDs = []
      return ids
    }
  }

  package func setRelistenAllowed(_ allowed: Bool) throws {
    guard allowed != allowsRelisten else { return }
    if allowed { try fm.removeItem(at: relistenStopFile) }
    else { try atomic(Data(), to: relistenStopFile) }
  }

  package func clearRelistenIndices() throws {
    var cleared = Set<String>()
    defer { recordRelistenRemoval(cleared) }
    for var meta in try conversations(readOnly: true) where meta.relisten != nil {
      meta.relisten = nil
      // rename 后的目录同步仍可能失败。此后不能再根据旧盘点重听。
      cleared.insert(meta.id)
      try updateMetadata(meta)
    }
  }
  public func readMetadata(at directory: URL, readOnly: Bool = false) throws -> AudioMetadata {
    #if DEBUG
    scanCountLock.withLock { scanCounts.metadata += 1 }
    #endif
    // 不写 isDirectory 时，拼路径会多查一次磁盘；全部录音盘点一遍要拼上万次。
    let file = directory.appendingPathComponent("meta.json", isDirectory: false)
    try rejectLink(directory); try rejectLink(file)
    let meta = try AudioMetadata.decode(readPrivateData(at: file, migrate: !readOnly))
    let expected = try self.directory(forValidated: meta) // decode already validated every segment.
    guard expected.path == directory.path || expected.standardizedFileURL == directory.standardizedFileURL else { throw AudioError.invalidPath }
    guard !readOnly else { return meta }
    let cache = directory.appendingPathComponent("speakers.json", isDirectory: false)
    // 只为迁移旧版留下的明文。已加密的不在这里解密：一份约 45 KB，每段声音结束都要对全部录音做一遍。
    if fm.fileExists(atPath: cache.path), try !isEncryptedDocument(cache) { _ = try readPrivateData(at: cache) }
    return meta
  }
  private struct InventoryDay {
    struct Entry {
      let directory: URL, file: URL, path: String
      var noJournal: FileStamp?
      init(_ dir: URL) {
        directory = dir
        file = dir.appendingPathComponent("meta.json", isDirectory: false)
        path = dir.standardizedFileURL.path
      }
    }
    let stamp: FileStamp
    var entries: [Entry]
  }
  private var inventory: [String: InventoryDay] = [:]

  private func inventoryDay(_ day: URL, previous: InventoryDay?) throws -> InventoryDay? {
    guard let stamp = try inventoryDirectoryStamp(day) else { return nil }
    if let previous, previous.stamp == stamp { return previous }
    let children = try fm.contentsOfDirectory(at: day, includingPropertiesForKeys: nil)
    return InventoryDay(stamp: stamp, entries: children.map(InventoryDay.Entry.init))
  }

  public func conversations(readOnly: Bool = false) throws -> [AudioMetadata] {
    try conversations(readOnly: readOnly, onBlocked: { _ in })
  }

  /// Normal readers must hide an unresolved cut. Offline downgrade must also report it.
  func conversations(readOnly: Bool, onBlocked: (URL) -> Void) throws -> [AudioMetadata] {
    let previous = cacheLock.withLock { inventory }
    var days: [String: InventoryDay] = [:]
    var result: [AudioMetadata] = [], seen: Set<String> = []
    try rejectLink(root)
    for day in try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
      let name = day.lastPathComponent
      guard var listing = try inventoryDay(day, previous: previous[name]) else { continue }
      for i in listing.entries.indices {
        let entry = listing.entries[i]
        guard let stamp = try inventoryDirectoryStamp(entry.directory) else { continue }
        // Only absence is cacheable. A published journal can change in place,
        // even while the directory is unchanged. A damaged fence stays hidden.
        if entry.noJournal != stamp {
          let disk = CutDisk(directory: entry.directory, key: key)
          do {
            if try disk.exists(disk.stateURL) {
              guard try !disk.journal().blocked else { onBlocked(entry.directory); continue }
            } else {
              guard try !disk.exists(disk.fenceURL) else { onBlocked(entry.directory); continue }
              listing.entries[i].noJournal = stamp
            }
          } catch { onBlocked(entry.directory); continue }
        }
        // The first encrypted segment can reach disk before meta.json. Keep
        // its directory intact and withhold deletion receipts until a later
        // scan can authenticate the metadata. Other conversations can resume.
        guard let snapshot = try cachedMetadata(at: entry.directory, key: entry.path, readOnly: readOnly, file: entry.file) else {
          // A crash between mkdir and the first write can leave only an
          // empty directory. A failed listing is not proof that it is empty.
          if (try? fm.contentsOfDirectory(atPath: entry.directory.path).isEmpty) != true {
            onBlocked(entry.directory)
          }
          continue
        }
        result.append(snapshot.meta)
        seen.insert(entry.path)
      }
      days[name] = listing
    }
    cacheLock.withLock {
      inventory = days
      metaCache = metaCache.filter { seen.contains($0.key) }
    }
    return result
  }
  /// 采集端定期盘点全部对话。逐个解密上千份 meta.json 是空闲时的主要 CPU 开销（2026-11-18 实测），
  /// 采集端的原子写入会换 inode。变更时间也能发现保留了修改时间的原地改写。
  struct FileStamp: Equatable, Encodable {
    let device: dev_t
    let inode: ino_t
    let size: off_t
    let modified: FileTime
    let changed: FileTime
  }
  struct FileTime: Equatable, Encodable {
    let seconds: Int
    let nanoseconds: Int
    init(_ time: timespec) { seconds = time.tv_sec; nanoseconds = time.tv_nsec }
  }
  /// 一天里每段录音有没有单段删除的文件。文件夹里新增、替换或删除文件都会改它的修改时间，没变就沿用上次的结果。
  struct CutScan {
    struct Recording {
      let directory: URL
      let name: String
      var stamp: FileStamp?
      var published = false, unpublished = false
    }
    let stamp: FileStamp
    var recordings: [Recording]
  }
  var cutScans: [String: CutScan] = [:]
  let cutScanLock = NSLock()
  struct MetadataSnapshot {
    fileprivate let stamp: FileStamp
    let meta: AudioMetadata
    fileprivate var recoveryVersion: String?
  }
  private var metaCache: [String: MetadataSnapshot] = [:]
  private let cacheLock = NSLock()
  private var recoveryListingCache: [URL: (stamp: FileStamp, fingerprint: String, decoded: Bool)] = [:]
  // Only the last selection and its expiry window, protected by recoveryListingLock.
  private var recoveryDays: [String: InventoryDay] = [:]
  private let recoveryListingLock = NSLock()

  func stamp(_ url: URL, type: mode_t = S_IFREG) throws -> FileStamp {
    let info = try fileInfo(url)
    guard info.st_mode & S_IFMT == type else { throw AudioError.invalidPath }
    return fileStamp(info)
  }

  private func inventoryDirectoryStamp(_ url: URL) throws -> FileStamp? {
    let info: stat
    do { info = try fileInfo(url) }
    catch let error as POSIXError where error.code == .ENOENT { return nil }
    guard info.st_mode & S_IFMT != S_IFLNK else { throw AudioError.invalidPath }
    return info.st_mode & S_IFMT == S_IFDIR ? fileStamp(info) : nil
  }

  private func fileInfo(_ url: URL) throws -> stat {
    var info = stat()
    guard url.withUnsafeFileSystemRepresentation({ lstat($0, &info) }) == 0 else {
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
    return info
  }

  private func fileStamp(_ info: stat) -> FileStamp {
    return .init(device: info.st_dev, inode: info.st_ino, size: info.st_size,
                 modified: .init(info.st_mtimespec), changed: .init(info.st_ctimespec))
  }

  /// Retain only authenticated fingerprints from the last listing. Explicit playback and retry
  /// read the original files directly, including any segments needed to check microphone echo.
  func withRecoveryListing<T>(_ scan: ((URL, Bool) -> String?) throws -> T) rethrows -> T {
    try recoveryListingLock.withLock {
      var current: [URL: (stamp: FileStamp, fingerprint: String, decoded: Bool)] = [:]
      defer { recoveryListingCache = current }
      return try scan { url, requirePlayable in
        let disk = CutDisk(directory: url.deletingLastPathComponent(), key: key)
        guard let packed = try? disk.exists(disk.packURL) else { return nil }
        let source = packed ? disk.packURL : url
        guard let before = try? stamp(source) else { return nil }
        if let hit = recoveryListingCache[url], hit.stamp == before, !requirePlayable || hit.decoded {
          current[url] = hit
          return hit.fingerprint
        }
        guard let audio = try? readRecoverySegment(at: url) else { return nil }
        // A failed decoder can itself be the reason retries ran out. Don't invite the
        // reader to rescue corrupt audio. Ordinary daily listings still only authenticate.
        if requirePlayable {
          guard let samples = try? AudioCodec.decode(audio.data), samples.count > WorkerLogic.aacPriming else { return nil }
        }
        if (try? stamp(source)) == before { current[url] = (before, audio.fingerprint, requirePlayable) }
        return audio.fingerprint
      }
    }
  }
  func recoveryMetadata(from: Date, to: Date, expiring: DateInterval?) throws -> [MetadataSnapshot] {
    // The directory date is the clock at capture. Include neighboring dates after a time-zone change.
    func directories(_ from: Date, _ to: Date) -> ClosedRange<String> {
      let utc = TimeZone(secondsFromGMT: 0)!
      let first = String(LocalTime.iso(from.addingTimeInterval(-86400), timeZone: utc).prefix(10))
      let last = String(LocalTime.iso(to.addingTimeInterval(86400), timeZone: utc).prefix(10))
      return first...last
    }
    let selected = directories(from, to)
    // The deadline follows the end, the directory follows the start. Allow for an
    // overnight recording without walking the intervening weeks of a long retention.
    let due = expiring.map { directories($0.start.addingTimeInterval(-86400), $0.end) }
    try rejectLink(root)
    var result: [MetadataSnapshot] = []
    var days: [String: InventoryDay] = [:]
    for name in try fm.contentsOfDirectory(atPath: root.path) {
      guard selected.contains(name) || due?.contains(name) == true else { continue }
      let day = root.appendingPathComponent(name, isDirectory: true)
      guard let listing = try? inventoryDay(day, previous: recoveryDays[name]) else { continue }
      days[name] = listing
      // A day stamp covers membership only. A writer can replace a recording
      // or its metadata without changing the day directory.
      for entry in listing.entries {
        guard (try? inventoryDirectoryStamp(entry.directory)) != nil else { continue }
        if let snapshot = try? cachedMetadata(at: entry.directory, key: entry.path, readOnly: true, file: entry.file) {
          result.append(snapshot)
        }
      }
    }
    recoveryDays = days
    return result
  }

  // The snapshot was validated when decoded. Still check both directories
  // for symlink changes on every listing, including a metadata cache hit.
  func directory(for snapshot: MetadataSnapshot) throws -> URL {
    try directory(forValidated: snapshot.meta)
  }

  func recoveryVersion(of snapshot: MetadataSnapshot, in directory: URL) throws -> String {
    if let version = snapshot.recoveryVersion { return version }
    let version = Self.fingerprint(try snapshot.meta.encoded())
    let path = directory.standardizedFileURL.path
    cacheLock.withLock {
      // A concurrent inventory may already have read a replacement.
      if metaCache[path]?.stamp == snapshot.stamp { metaCache[path]?.recoveryVersion = version }
    }
    return version
  }

  private func cachedMetadata(at dir: URL, key: String, readOnly: Bool, file: URL? = nil) throws -> MetadataSnapshot? {
    let file = file ?? dir.appendingPathComponent("meta.json", isDirectory: false)
    let before: FileStamp
    do { before = try stamp(file) }
    catch let error as POSIXError where error.code == .ENOENT { return nil }
    // 可写的那一遍还要迁移旧明文，总是重读；读完留给同一进程后面的只读盘点。
    cacheLock.lock(); let hit = readOnly ? metaCache[key] : nil; cacheLock.unlock()
    if let hit, hit.stamp == before { return hit }
    let snapshot = MetadataSnapshot(stamp: before, meta: try readMetadata(at: dir, readOnly: readOnly))
    // 读的同时被替换时不缓存，下次重读。
    if (try? stamp(file)) == before { cacheLock.withLock { metaCache[key] = snapshot } }
    return snapshot
  }
  public func writeSegment(_ aac: Data, file: String, meta: AudioMetadata) throws {
    try validateFile(file)
    let dir = try directory(for: meta)
    try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let disk = CutDisk(directory: dir, key: key)
    try disk.locked {
      try requireLegacy(dir)
      guard try !disk.exists(disk.packURL) else { throw SegmentCutError.blocked }
      let sealed = try AES.GCM.seal(aac, using: key)
      guard let data = sealed.combined else { throw AudioError.invalidMetadata }
      try atomic(data, to: dir.appendingPathComponent(file))
    }
  }
  public func readSegment(_ file: String, meta: AudioMetadata) throws -> Data {
    try validateFile(file)
    let disk = try disk(for: meta)
    return try disk.locked {
      try requireLegacy(disk.directory)
      return try decryptSegment(originalBytes(file, on: disk))
    }
  }

  public func readRecoveryClip(_ clip: RecoverableRecording.Clip, in meta: AudioMetadata) throws -> Data {
    try validateFile(clip.id)
    guard let audio = try? readRecoverySegment(at: directory(for: meta).appendingPathComponent(clip.id)),
          audio.fingerprint == clip.fingerprint else { throw RecordingRecoveryError.expired }
    return audio.data
  }

  func readRecoverySegment(at url: URL) throws -> (fingerprint: String, data: Data) {
    try rejectLink(url)
    try requireLegacy(url.deletingLastPathComponent())
    #if DEBUG
    recoveryReadLock.withLock { recoveryReadCount += 1 }
    #endif
    let disk = CutDisk(directory: url.deletingLastPathComponent(), key: key)
    let encrypted = try originalBytes(url.lastPathComponent, on: disk)
    let data = try decryptSegment(encrypted)
    return (Data(SHA256.hash(data: encrypted)).base64EncodedString(), data)
  }

  func decryptSegment(_ encrypted: Data) throws -> Data {
    try AES.GCM.open(AES.GCM.SealedBox(combined: encrypted), using: key)
  }

  package func containsSegment(_ segment: AudioSegment, in meta: AudioMetadata) -> Bool {
    guard let disk = try? disk(for: meta) else { return false }
    return (try? disk.locked {
      if let active = try disk.readable() {
        guard active.timings[segment.file] != nil else { return false }
        if let block = active.blocks[segment.file] {
          let ids = block.parts.compactMap(\.fileID)
          if ids.isEmpty { return true }
          let folder = try disk.folder(block.generation)
          return ids.allSatisfy { (try? stamp(folder.appendingPathComponent($0.uuidString))) != nil }
        }
      }
      if let pack = try AudioPack(disk, cache: packCache) { return pack.index[segment.file] != nil }
      return (try? stamp(disk.directory.appendingPathComponent(segment.file))) != nil
    }) == true
  }

  public struct SavedAudioPreview: Sendable {
    fileprivate struct Conversation: Sendable {
      let directory: URL
      let metadata: ReclaimableFile
      let segments: [String: ReclaimableFile]
      let speakers: ReclaimableFile?
      let hasSpeakerMapping: Bool
      let legacyRecordID: String?
    }
    fileprivate let root: URL
    fileprivate let conversations: [String: Conversation]
    public let unverified: [AudioMetadata]
    public let awaitingSampleCheck: Bool
    public var legacyIDs: Set<String> {
      Set(conversations.compactMap { $0.value.legacyRecordID == nil ? nil : $0.key })
    }
    public var bytes: Int64 {
      conversations.values.flatMap { $0.segments.values }.reduce(0) { $0 + $1.bytes }
    }
    public var needsSampleCheck: Bool { conversations.values.contains(where: \.hasSpeakerMapping) }
  }

  /// Outstanding speaker samples need the original. Without a current hub reply, keep
  /// any conversations mapped to hub speakers since they can have an outstanding request.
  public func previewSavedAudio(pendingSamples: Set<String>?, legacyRecords: [String: String] = [:]) throws -> SavedAudioPreview {
    try rejectLink(root)
    var selected: [String: SavedAudioPreview.Conversation] = [:]
    var unverified: [AudioMetadata] = []
    var awaitingSampleCheck = false
    for meta in try conversations(readOnly: true) where meta.status == .done && meta.manually_recovered != true {
      let dir = try directory(for: meta)
      guard canReclaimOriginal(meta) else { continue }
      guard let metadata = try ReclaimableFile.read(dir.appendingPathComponent("meta.json")) else { continue }
      // Verify the metadata associated with that exact file. It may have changed during inventory.
      guard try readMetadata(at: dir, readOnly: true) == meta else { continue }
      var segments: [String: ReclaimableFile] = [:]
      for name in try audioFiles(meta) {
        if let file = try ReclaimableFile.read(dir.appendingPathComponent(name)) { segments[name] = file }
      }
      guard !segments.isEmpty else { continue }
      let legacyRecordID = meta.saved_transcript_id == nil ? legacyRecords[meta.id] : nil
      if meta.saved_transcript_id == nil {
        unverified.append(meta)
        guard let legacyRecordID, AudioPolicy.validID(legacyRecordID) else { continue }
      }
      let speakers = try ReclaimableFile.read(dir.appendingPathComponent("speakers.json"))
      let hasSpeakerMapping = try hasSpeakerMapping(meta)
      if hasSpeakerMapping && pendingSamples == nil { awaitingSampleCheck = true }
      guard Self.canRemoveSavedAudio(meta, hasSpeakerMapping: hasSpeakerMapping, pendingSamples: pendingSamples) else { continue }
      selected[meta.id] = .init(directory: dir, metadata: metadata, segments: segments, speakers: speakers,
                               hasSpeakerMapping: hasSpeakerMapping, legacyRecordID: legacyRecordID)
    }
    return SavedAudioPreview(root: root, conversations: selected, unverified: unverified, awaitingSampleCheck: awaitingSampleCheck)
  }

  /// A worker can also be launched as a separate process. Hold the same lock across
  /// its reads and unlinking so a surviving process cannot read audio mid-removal.
  public func lockWorker() throws -> FileHandle {
    try rejectLink(root)
    let fd = open(root.appendingPathComponent(".worker.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw AudioError.invalidPath }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { throw AudioError.invalidPath }
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { throw AudioError.busy }
    return handle
  }

  public func removeSavedAudio(_ preview: SavedAudioPreview, pendingSamples: Set<String>?,
                               legacyRecords: [String: String] = [:]) throws -> Int64 {
    guard preview.root == root else { throw AudioError.invalidPath }
    guard preview.bytes > 0 else { return 0 }
    let lease = try lockWorker()
    defer { lease.releaseWorkerLock() }
    var removed: Int64 = 0
    var cleared = Set<String>()
    defer { recordRelistenRemoval(cleared) } // 后续删除文件失败，也不能再重听已撤掉索引的录音。
    for (id, item) in preview.conversations {
      let metadataURL = item.directory.appendingPathComponent("meta.json")
      guard try ReclaimableFile.read(metadataURL) == item.metadata,
            try ReclaimableFile.read(item.directory.appendingPathComponent("speakers.json")) == item.speakers else { continue }
      var meta = try readMetadata(at: item.directory, readOnly: true)
      // A keep can be confirmed after the space estimate was displayed.
      guard canReclaimOriginal(meta) else { continue }
      if let recordID = item.legacyRecordID, legacyRecords[id] == recordID { meta.recordSavedTranscript(recordID) }
      guard meta.id == id, meta.status == .done, meta.saved_transcript_id != nil,
            try Self.canRemoveSavedAudio(meta, hasSpeakerMapping: hasSpeakerMapping(meta), pendingSamples: pendingSamples)
      else { continue }
      // Fence the worker before deleting any file. Keep all metadata, speaker state and text.
      // Even an unpublished pack can contain every original. Require the exact
      // physical files in the preview, including interrupted layout changes.
      var currentFiles: [String: ReclaimableFile] = [:]
      for name in try audioFiles(meta) {
        currentFiles[name] = try ReclaimableFile.read(item.directory.appendingPathComponent(name))
      }
      guard !currentFiles.isEmpty, currentFiles == item.segments else { continue }
      // 预览及身份都已通过。写入抛错也可能已经换掉索引，等下一轮盘点再决定是否重听。
      cleared.insert(id)
      if meta.removing_original_audio != true {
        try meta.beginOriginalAudioRemoval()
        try updateMetadata(meta)
      }
      for (name, identity) in currentFiles.sorted(by: { $0.key != "audio.pack" && $1.key == "audio.pack" }) {
        try fm.removeItem(at: item.directory.appendingPathComponent(name))
        removed += identity.bytes
      }
    }
    return removed
  }

  private static func canRemoveSavedAudio(_ meta: AudioMetadata, hasSpeakerMapping: Bool, pendingSamples: Set<String>?) -> Bool {
    if meta.removing_original_audio == true { return true }
    if let pendingSamples { return !pendingSamples.contains(meta.id) }
    return !hasSpeakerMapping
  }

  private func hasSpeakerMapping(_ meta: AudioMetadata) throws -> Bool {
    if meta.removing_original_audio == true { return false }
    let speakers = try directory(for: meta).appendingPathComponent("speakers.json")
    guard try ReclaimableFile.read(speakers) != nil else { return false }
    struct SampleMapping: Decodable { let hub: [DeviceJSON] }
    let mappings = try JSONDecoder().decode(SampleMapping.self, from: readPrivateData(at: speakers, migrate: false))
    return !mappings.hub.isEmpty
  }

  /// 调用者必须确保 worker 没在处理这些目录；open 对话始终保留。
  @discardableResult public func cleanup(now: Date, retentionDays: Int, purgeBefore: Date? = nil, deleting: [String] = [],
                                         preservingPending: Bool = false) throws -> [String] {
    try cleanup(now: now, retentionDays: retentionDays, purgeBefore: purgeBefore, deleting: deleting,
                preservingPending: preservingPending, checkpoint: { _ in })
  }

  func cleanup(now: Date, retentionDays: Int, purgeBefore: Date? = nil, deleting: [String] = [],
               preservingPending: Bool = false, checkpoint: @escaping (String) throws -> Void) throws -> [String] {
    try cleanupForSync(now: now, retentionDays: retentionDays, purgeBefore: purgeBefore, deleting: deleting,
                       preservingPending: preservingPending, checkpoint: checkpoint).deleted
  }

  /// 逐条清理和按日期清除分别确认。暂时不可见的原声在取消删段后仍可能重新出现。
  package func cleanupForSync(now: Date, retentionDays: Int, purgeBefore: Date? = nil, deleting: [String] = [],
                              preservingPending: Bool = false, checkpoint: @escaping (String) throws -> Void = { _ in })
    throws -> (deleted: [String], purgeComplete: Bool) {
    guard (0...365).contains(retentionDays) else { throw AudioError.invalidMetadata }
    // 认不出的引用留在后台等下次，不能让整轮清理失败、连带别的删除也一直做不了。
    let originals = deleting.filter(AudioPolicy.validID)
    let fragments = Set(deleting.filter { $0.hasPrefix("cut-") && AudioPolicy.validID(String($0.dropFirst(4))) })
    var deleted: [String] = []
    defer { recordRelistenRemoval(Set(deleted)) }
    var processingError: Error?
    var blocked = Set<String>(), purgeComplete = true
    func deferRecording(_ dir: URL) {
      guard blocked.insert(dir.lastPathComponent).inserted, let purgeBefore, purgeComplete else { return }
      // 只读已校验的起止信息。文件损坏或没有可靠结束时间时保留请求，绝不解除封锁。
      let disk = CutDisk(directory: dir, key: key)
      guard let meta = try? cutMetadata(disk), AudioPolicy.date(meta.t_end) != nil,
            !AudioPolicy.shouldDelete(meta, now: now, retentionDays: 0, purgeBefore: purgeBefore) else {
        purgeComplete = false
        return
      }
    }
    // 删过一段后，留下的几段各有一个 cut- 引用。几段都要删时连整段录音一起删；只删其中几段时当场切掉这几段的声音，
    // 做不成（录音正忙、读不了）就留着等下一轮，不影响别的删除。
    var whole: [String: Set<String>] = [:]
    var held = Set<String>(), removed = Set<String>()
    for dir in try cutDirectories() {
      var disk = CutDisk(directory: dir, key: key)
      disk.checkpoint = checkpoint
      try? removePieces(fragments, on: disk)
      guard let journal = try? disk.journal(), journal.progress == nil, journal.removing == nil else {
        deferRecording(dir); continue
      }
      removed.formUnion(fragments.intersection(journal.removed ?? []))
      let kept = Set(journal.playback.map(\.sourceRef))
      let asked = kept.intersection(fragments)
      if asked.isEmpty { continue }
      if kept.isSubset(of: fragments) { whole[disk.id] = asked } else { held.formUnion(asked) }
    }
    let all = try conversations(readOnly: true, onBlocked: deferRecording)
    for meta in all {
      if meta.status == .open {
        if purgeBefore.map({ meta.needsCaptureProtection(before: $0) }) == true ||
            (try? unlistedAudio(in: meta).isEmpty) != true {
          deferRecording(try directory(for: meta))
        }
        continue
      }
      let explicit = originals.contains(meta.id) || whole[meta.id] != nil ||
        AudioPolicy.shouldDelete(meta, now: now, retentionDays: 0, purgeBefore: purgeBefore)
      if explicit || AudioPolicy.shouldDelete(meta, now: now, retentionDays: retentionDays, preservingPending: preservingPending) {
        let disk = try disk(for: meta)
        try disk.locked(exclusive: true) {
          guard let current = try? disk.journal(), current.progress == nil, current.removing == nil else {
            deferRecording(disk.directory); return
          }
          if !explicit {
            // An unreadable receipt is not permission to remove the only copy.
            let kept = try? keptOriginal(meta, on: disk)
            if kept != false {
              if kept == nil { deferRecording(disk.directory) }
              // A damaged cache must not block other explicit deletions.
              do { try expireProcessingData(meta, on: disk) }
              catch { processingError = processingError ?? error }
              return
            }
          }
          try fm.removeItem(at: disk.directory); deleted.append(meta.id)
        }
      }
    }
    if let processingError { throw processingError }
    for (id, refs) in whole where !deleted.contains(id) { held.formUnion(refs) }
    // 哪段录音都不再带着的 cut- 引用，声音已随整段录音删掉；有录音读不了或正在切时不能这样断定。
    let gone = (blocked.isEmpty ? fragments.subtracting(held) : Set(whole.filter { deleted.contains($0.key) }.values.joined()))
      .union(removed)
    // 已不在本机的目录也可以确认删除，仍在录的不能 ack。
    let absent = originals.filter { id in !blocked.contains(id) && !all.contains { $0.id == id && $0.status == .open } }
    // A record can outlive its audio. Only explicit record deletion revokes a taught voice.
    for reference in absent { try forgetVoices(recording: reference) }
    return (Array(Set(deleted + gone + absent)), purgeComplete)
  }
  package func unlistedAudio(in meta: AudioMetadata) throws -> [String] {
    let dir = try directory(for: meta)
    let listed = Set(meta.segments.map(\.file))
    let names = Set(try fm.contentsOfDirectory(atPath: dir.path))
    guard !names.contains("audio.pack") else { throw AudioError.invalidMetadata }
    // A proof without its clip can be the only evidence of a missing last
    // segment. A gap in the middle is also caught by the sequence check.
    for proof in names where proof.hasSuffix(".enc.timing") {
      guard names.contains(String(proof.dropLast(".timing".count))) else { throw AudioError.invalidMetadata }
    }
    let pending = names.filter { !listed.contains($0) && isSegmentFile($0) }
    // Metadata-only stores still close previously indexed conversations
    // during a hub switch. Never append a new tail across a missing clip.
    guard pending.isEmpty || listed.isSubset(of: names) else { throw AudioError.invalidMetadata }
    return Array(pending)
  }

  public func recoverInterrupted() throws {
    for var meta in try conversations() where meta.status == .open {
      // Capture publishes a clip, its timing proof, then the revised index.
      // Only startup can finish that last step. Leave any uncertain case open.
      guard let pending = try? unlistedAudio(in: meta) else { continue }
      if !pending.isEmpty {
        guard let recovered = try? recoverCapturedSegments(pending, in: meta) else { continue }
        meta = recovered
      }
      guard let end = meta.segments.compactMap({ AudioPolicy.date($0.t_end) }).max() else {
        // Never recursively remove an apparently empty recording directory.
        let dir = try directory(for: meta)
        if try fm.contentsOfDirectory(atPath: dir.path) == ["meta.json"] {
          try fm.removeItem(at: dir.appendingPathComponent("meta.json"))
          _ = Darwin.rmdir(dir.path)
        }
        continue
      }
      meta.t_end = LocalTime.iso(end); try meta.transition(to: .closed, at: Date()); try writeMetadata(meta)
    }
  }
  static let documentHeader = Data("RAAE1".utf8)
  private func validateDocument(_ url: URL) throws {
    let name = url.lastPathComponent
    // Foundation may shorten /private/tmp to /tmp only for existing paths.
    // Normalize the existing directory on both initial writes and later reads.
    let base = rootComponents, parts = url.deletingLastPathComponent().standardizedFileURL.pathComponents + [name]
    let recovery = name.hasPrefix("retry-") && name.hasSuffix(".json")
      && UUID(uuidString: String(name.dropFirst(6).dropLast(5))) != nil
    guard (["meta.json", "speakers.json", "offline-voice.enc", "pending-transcript.enc", "meeting-progress.enc"].contains(name) || recovery), parts.count > base.count,
          Array(parts.prefix(base.count)) == base else { throw AudioError.invalidPath }
    // contentsOfDirectory 返回的 URL 可能带 baseURL；按绝对路径组件检查，不能靠相对 URL 循环退父级。
    for length in stride(from: parts.count, through: base.count, by: -1) {
      try rejectLink(path: NSString.path(withComponents: Array(parts.prefix(length))))
    }
  }
  /// 旧 JSON 首次读取时原位加密，任何解密/JSON 校验失败均保留原文件并报错。
  public func readPrivateData(at url: URL, migrate: Bool = true) throws -> Data {
    let dir = url.deletingLastPathComponent()
    if try CutDisk(directory: dir, key: key).journal().blocked { throw SegmentCutError.blocked }
    return try documentData(at: url, migrate: migrate)
  }
  private func isEncryptedDocument(_ url: URL) throws -> Bool {
    try validateDocument(url)
    let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    defer { close(fd) }
    var head = [UInt8](repeating: 0, count: Self.documentHeader.count)
    return read(fd, &head, head.count) == head.count && Data(head) == Self.documentHeader
  }
  func documentData(at url: URL, migrate: Bool) throws -> Data {
    try validateDocument(url)
    let data = try Data(contentsOf: url)
    if data.starts(with: Self.documentHeader) {
      let payload = try openDocument(data, name: url.lastPathComponent)
      return url.lastPathComponent == SpeakerStorage.name ? try SpeakerStorage.decode(payload) : payload
    }
    // No plaintext predecessor exists for recognition checkpoints.
    guard url.lastPathComponent != "meeting-progress.enc" else { throw AudioError.invalidMetadata }
    _ = try JSONSerialization.jsonObject(with: data)
    if migrate { try writePrivateData(data, to: url) }
    return data
  }
  public func writePrivateData(_ data: Data, to url: URL) throws {
    try validateDocument(url)
    let disk = CutDisk(directory: url.deletingLastPathComponent(), key: key)
    try disk.locked {
      let state = try disk.journal()
      guard !state.blocked else { throw SegmentCutError.blocked }
      if state.active != nil {
        guard url.lastPathComponent == "meta.json", try AudioMetadata.decode(data).removing_original_audio == true else {
          throw SegmentCutError.blocked
        }
      }
      let payload = url.lastPathComponent == SpeakerStorage.name ? SpeakerStorage.encode(data) : data
      try atomic(encryptedDocument(payload, name: url.lastPathComponent), to: url)
    }
  }
  func openDocument(_ data: Data, name: String) throws -> Data {
    guard data.starts(with: Self.documentHeader) else { throw AudioError.invalidMetadata }
    return try AES.GCM.open(AES.GCM.SealedBox(combined: data.dropFirst(Self.documentHeader.count)), using: key,
                            authenticating: Data(name.utf8))
  }
  func encryptedDocument(_ data: Data, name: String) throws -> Data {
    let box = try AES.GCM.seal(data, using: key, authenticating: Data(name.utf8))
    guard let encrypted = box.combined else { throw AudioError.invalidMetadata }
    return Self.documentHeader + encrypted
  }
  private func isSegmentFile(_ file: String) -> Bool {
    file.range(of: "^(mic|sys)-[0-9]{4,}\\.enc$", options: .regularExpression) != nil
  }
  func validateFile(_ file: String) throws {
    guard isSegmentFile(file) else { throw AudioError.invalidPath }
  }
  func rejectLink(_ url: URL) throws { try rejectLink(path: url.path) }
  private func rejectLink(path: String) throws {
    // 每轮盘点都要重新检查目录，不能信任上次盘点的类型。只查链接本身，避免逐项构造完整属性字典。
    var info = stat()
    if lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFLNK { throw AudioError.invalidPath }
  }
  private func atomic(_ data: Data, to url: URL) throws {
    try rejectLink(url)
    try DurableFile.write(data, to: url)
  }
}


extension AudioStore {
  // A previous sync is sufficient for a local preview only. Never replay a cleanup,
  // a sample request or a remote action from this file.
  public func saveOfflineVoice(_ data: Data, device: String) throws {
    let url = root.appendingPathComponent("offline-voice.enc")
    guard let input = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let voice = input["voiceprint"] as? [String: Any],
          let days = input["retention_days"] as? Int, (0...365).contains(days) else {
      if fm.fileExists(atPath: url.path) { try fm.removeItem(at: url) }
      return
    }
    let safe: [String: Any] = ["device": device, "voiceprint": voice.filter { ["vector", "threshold"].contains($0.key) },
                               "retention_days": days, "delete_conversations": [], "sample_requests": []]
    try writePrivateData(JSONSerialization.data(withJSONObject: safe), to: url)
  }

  public func offlineVoice(device: String) throws -> Data? {
    let url = root.appendingPathComponent("offline-voice.enc")
    guard fm.fileExists(atPath: url.path), try isEncryptedDocument(url) else { return nil }
    let data = try readPrivateData(at: url, migrate: false)
    guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          object["device"] as? String == device else { return nil }
    return data
  }

  public func pendingTranscript(_ meta: AudioMetadata, device: String) throws -> [String: DeviceJSON]? {
    guard meta.status == .closed || meta.status == .failed || meta.status == .waiting_me else { return nil }
    let url = try directory(for: meta).appendingPathComponent("pending-transcript.enc")
    guard fm.fileExists(atPath: url.path), try isEncryptedDocument(url) else { return nil }
    let row = try JSONDecoder().decode([String: DeviceJSON].self, from: readPrivateData(at: url, migrate: false))
    guard row["id"] == .string(meta.id), row["device"] == .string(device), row["t_start"] == .string(meta.t_start),
          row["source"] == .string("mac.audio") else { return nil }
    return row
  }

  public func savePendingTranscript(_ record: [String: Any], for meta: AudioMetadata) throws {
    guard record["id"] as? String == meta.id, let body = record["body"] as? String,
          let title = record["title"] as? String else { throw AudioError.invalidMetadata }
    var safe = record.filter { ["id", "device", "source", "kind", "sensitivity", "t_start", "t_end"].contains($0.key) }
    safe["title"] = RecordRedaction.string(title).text
    safe["body"] = RecordRedaction.string(body).text
    let url = try directory(for: meta).appendingPathComponent("pending-transcript.enc")
    try writePrivateData(JSONSerialization.data(withJSONObject: safe), to: url)
  }

  package func clearMeetingProgress(_ meta: AudioMetadata) throws {
    let url = try directory(for: meta).appendingPathComponent("meeting-progress.enc")
    try validateDocument(url)
    if fm.fileExists(atPath: url.path) { try fm.removeItem(at: url) }
  }

  public func clearPendingTranscript(_ meta: AudioMetadata) throws {
    let url = try directory(for: meta).appendingPathComponent("pending-transcript.enc")
    try validateDocument(url)
    if fm.fileExists(atPath: url.path) { try fm.removeItem(at: url) }
  }
}
