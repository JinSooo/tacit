import CryptoKit
import Foundation
import Security
import SQLite3
import Synchronization

enum LocalError: Error {
  case key, storage, damaged, missing, unavailable, changed, speech, unreadableTake
}

// Only random identifiers and the queue kind are visible to SQLite. Dates, speaker
// vectors, text and audio are sealed before the first write, including the WAL.
final class Vault: @unchecked Sendable {
  private let db: OpaquePointer
  private let key: SymmetricKey
  private let fileOwner: (any AnyObject & Sendable)?
  private let lock = NSRecursiveLock()
  private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

  static func open() throws -> Vault {
    var directory = URL.applicationSupportDirectory.appending(path: "LocalAudio", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [
      .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication
    ])
    var properties = URLResourceValues()
    properties.isExcludedFromBackup = true
    try directory.setResourceValues(properties)
    let file = directory.appending(path: "history.sqlite")
    let exists = FileManager.default.fileExists(atPath: file.path)
    return try Vault(file: file, key: deviceKey(create: !exists))
  }

  static func deviceKey(create: Bool, inboxGroup: String? = nil) throws -> SymmetricKey {
    var query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword, kSecAttrService: inboxGroup ?? Bundle.main.bundleIdentifier ?? "Tacit",
      kSecAttrAccount: inboxGroup == nil ? "local-audio-v1" : "incoming-media-v1"
    ]
    if let inboxGroup { query[kSecAttrAccessGroup] = inboxGroup }
    var result: CFTypeRef?
    var read = query
    read[kSecReturnData] = true
    let status = SecItemCopyMatching(read as CFDictionary, &result)
    if status == errSecSuccess, let bytes = result as? Data, bytes.count == 32 {
      return SymmetricKey(data: bytes)
    }
    // Never replace an inaccessible key or initialize over an existing database.
    guard create, status == errSecItemNotFound else { throw LocalError.key }
    let key = SymmetricKey(size: .bits256)
    var add = query
    add[kSecValueData] = key.withUnsafeBytes { Data($0) }
    add[kSecAttrAccessible] = inboxGroup == nil ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly : kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    let added = SecItemAdd(add as CFDictionary, nil)
    if let inboxGroup, added == errSecDuplicateItem { return try deviceKey(create: false, inboxGroup: inboxGroup) }
    guard added == errSecSuccess else { throw LocalError.key }
    return key
  }

  init(file: URL, key: SymmetricKey, retaining fileOwner: (any AnyObject & Sendable)? = nil) throws {
    self.key = key
    self.fileOwner = fileOwner
    var connection: OpaquePointer?
    guard sqlite3_open_v2(file.path, &connection, SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
          let connection else {
      sqlite3_close(connection)
      throw LocalError.storage
    }
    db = connection
    try execute("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY;")
    try execute("CREATE TABLE IF NOT EXISTS vault (id TEXT UNIQUE NOT NULL, value BLOB NOT NULL)")
    if let marker = try load(String.self, "version") {
      guard marker == "v1" else { throw LocalError.damaged }
    } else {
      guard try keys("").isEmpty else { throw LocalError.damaged }
      try put("v1", "version")
    }
  }

  deinit {
    // A restore scratch directory may remove the database, WAL and shared
    // memory on release. SQLite must finish with all three files first.
    withExtendedLifetime(fileOwner) { _ = sqlite3_close(db) }
  }

  private func execute(_ sql: String) throws {
    guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw LocalError.storage }
  }

  // The microphone's main-actor controls may need a journal marker while
  // an unrelated import owns the connection. Do not queue the UI behind it.
  func performIfAvailable(_ body: () throws -> Void) rethrows -> Bool {
    guard lock.try() else { return false }
    defer { lock.unlock() }
    try body()
    return true
  }

  // A wake-up only, not a lease. Callers must re-check both the current
  // recording intent and the lock before installing an audio input.
  @discardableResult
  func waitForCurrentAccess(until deadline: ContinuousClock.Instant? = nil) async -> Bool {
    await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async { [self] in
        if let deadline {
          let remaining = (deadline - .now) / .seconds(1)
          guard remaining > 0, lock.lock(before: Date().addingTimeInterval(remaining)) else {
            continuation.resume(returning: false)
            return
          }
        } else {
          lock.lock()
        }
        lock.unlock()
        continuation.resume(returning: true)
      }
    }
  }

  func transaction(_ body: () throws -> Void) throws {
    lock.lock()
    defer { lock.unlock() }
    try execute("BEGIN IMMEDIATE")
    do {
      try body()
      try execute("COMMIT")
    } catch {
      try? execute("ROLLBACK")
      throw error
    }
  }

  private func withPreparedStatement<T>(_ sql: String, _ body: (OpaquePointer) throws -> T) throws -> T {
    lock.lock()
    defer { lock.unlock() }
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { throw LocalError.storage }
    defer { sqlite3_finalize(stmt) }
    return try body(stmt)
  }

  private func bind(_ id: String, to stmt: OpaquePointer) throws {
    guard sqlite3_bind_text(stmt, 1, id, -1, transient) == SQLITE_OK else { throw LocalError.storage }
  }

  private func statement<T>(_ sql: String, _ id: String, _ body: (OpaquePointer) throws -> T) throws -> T {
    try withPreparedStatement(sql) { stmt in
      try bind(id, to: stmt)
      return try body(stmt)
    }
  }

  func keys(_ prefix: String, limit: Int = -1, offset: Int = 0, newestFirst: Bool = false) throws -> [String] {
    let order = newestFirst ? "DESC" : "ASC"
    return try statement("SELECT id FROM vault WHERE id GLOB ? ORDER BY rowid \(order) LIMIT \(limit) OFFSET \(offset)", prefix + "*") { stmt in
      var ids: [String] = []
      while true {
        switch sqlite3_step(stmt) {
        case SQLITE_ROW: ids.append(String(cString: sqlite3_column_text(stmt, 0)))
        case SQLITE_DONE: return ids
        default: throw LocalError.storage
        }
      }
    }
  }

  func put<T: Encodable>(_ value: T, _ id: String) throws {
    let encoder = PropertyListEncoder()
    #if !TACIT_SHARE_EXTENSION
    if id.hasPrefix("audio/") { encoder.userInfo[PCMDeflate.localRecording] = true }
    #endif
    let bytes = try encoder.encode([value])
    guard let sealed = try AES.GCM.seal(bytes, using: key, authenticating: Data(id.utf8)).combined else {
      throw LocalError.storage
    }
    try statement("INSERT INTO vault VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value", id) { stmt in
      let status = sealed.withUnsafeBytes { sqlite3_bind_blob(stmt, 2, $0.baseAddress, Int32($0.count), transient) }
      guard status == SQLITE_OK, sqlite3_step(stmt) == SQLITE_DONE else { throw LocalError.storage }
    }
  }

  private func sealedValue(_ stmt: OpaquePointer) throws -> Data? {
    switch sqlite3_step(stmt) {
    case SQLITE_DONE: return nil
    case SQLITE_ROW:
      guard let value = sqlite3_column_blob(stmt, 0) else { throw LocalError.damaged }
      return Data(bytes: value, count: Int(sqlite3_column_bytes(stmt, 0)))
    default: throw LocalError.storage
    }
  }

  private func decode<T: Decodable>(_ type: T.Type, _ id: String, _ bytes: Data) throws -> T {
    let data = try AES.GCM.open(AES.GCM.SealedBox(combined: bytes), using: key, authenticating: Data(id.utf8))
    guard let value = try PropertyListDecoder().decode([T].self, from: data).first else { throw LocalError.damaged }
    return value
  }

  func load<T: Decodable>(_ type: T.Type, _ id: String) throws -> T? {
    guard let bytes = try statement("SELECT value FROM vault WHERE id=?", id, sealedValue) else { return nil }
    return try decode(type, id, bytes)
  }

  // Reuse one statement per batch. Copy the blob before resetting the
  // cursor. Even a single oversized conversation must be returned whole.
  private func sealedPage(_ keys: ArraySlice<String>) throws -> [(String, Data)] {
    try withPreparedStatement("SELECT value FROM vault WHERE id=?") { stmt in
      var page = [(String, Data)]()
      var size = 0
      for id in keys.prefix(64) {
        try bind(id, to: stmt)
        guard let bytes = try sealedValue(stmt) else { throw LocalError.missing }
        guard sqlite3_reset(stmt) == SQLITE_OK else { throw LocalError.storage }
        page.append((id, bytes))
        size += bytes.count
        if size >= 1_048_576 { break }
      }
      return page
    }
  }

  // Keep SQLite on the caller. Workers decode a small batch of immutable
  // values without holding the connection lock or reordering the result.
  func readOrdered<T: Decodable & Sendable>(_ type: T.Type, keys: [String]) throws -> [T] {
    var values = [T]()
    values.reserveCapacity(keys.count)
    var pending = keys[...]
    while !pending.isEmpty {
      let rows = try sealedPage(pending)
      pending.removeFirst(rows.count)
      if rows.count < 8 {
        for (id, bytes) in rows { values.append(try decode(type, id, bytes)) }
        continue
      }
      let lanes = 3
      let chunks = Mutex([Int: Result<[T], Error>]())
      DispatchQueue.concurrentPerform(iterations: lanes) { lane in
        let start = rows.count * lane / lanes
        let end = rows.count * (lane + 1) / lanes
        let chunk = Result { try rows[start..<end].map { try self.decode(type, $0.0, $0.1) } }
        chunks.withLock { $0[lane] = chunk }
      }
      try chunks.withLock { chunks in
        for lane in 0..<lanes {
          guard let chunk = chunks[lane] else { throw LocalError.damaged }
          values += try chunk.get()
        }
      }
    }
    return values
  }

  // Only playback/analysis or rebuilding from a sealed source may skip a
  // missing or individually damaged recording or its progress marker.
  // Keep database and key failures fatal. Erasure still requires an exact read.
  func recording<T: Decodable>(_ type: T.Type, _ id: String) throws -> T? {
    do { return try load(type, id) }
    catch is DecodingError { return nil }
    catch CryptoKitError.authenticationFailure, CryptoKitError.incorrectParameterSize, LocalError.damaged { return nil }
  }

  func require<T: Decodable>(_ type: T.Type, _ id: String) throws -> T {
    guard let value = try load(type, id) else { throw LocalError.missing }
    return value
  }

  func remove(_ id: String) throws {
    try statement("DELETE FROM vault WHERE id=?", id) { stmt in
      guard sqlite3_step(stmt) == SQLITE_DONE else { throw LocalError.storage }
    }
  }

  func bytes(prefix: String) throws -> Int64 {
    try statement("SELECT COALESCE(SUM(length(value)),0) FROM vault WHERE id GLOB ?", prefix + "*") { stmt in
      guard sqlite3_step(stmt) == SQLITE_ROW else { throw LocalError.storage }
      return sqlite3_column_int64(stmt, 0)
    }
  }

  func storedBytes(_ id: String) throws -> Int64 {
    try statement("SELECT length(value) FROM vault WHERE id=?", id) { stmt in
      guard sqlite3_step(stmt) == SQLITE_ROW else { throw LocalError.storage }
      return sqlite3_column_int64(stmt, 0)
    }
  }

  // A plain digest in a SQLite key would disclose matches for known files.
  func mediaTag(_ value: Data) -> String {
    let message = Data("manual.media/".utf8) + value
    return Data(HMAC<SHA256>.authenticationCode(for: message, using: key)).base64EncodedString()
  }

  func compactStorage() throws {
    lock.lock()
    defer { lock.unlock() }
    try execute("VACUUM")
    try checkpoint()
  }

  func checkpoint() throws {
    lock.lock()
    defer { lock.unlock() }
    guard sqlite3_wal_checkpoint_v2(db, nil, SQLITE_CHECKPOINT_TRUNCATE, nil, nil) == SQLITE_OK else {
      throw LocalError.storage
    }
  }
}
