import CryptoKit
import Foundation

struct StorageCloudPoint: Codable, Hashable, Identifiable {
  let id: String
  let created: Date
  let lines: Int
  let audio: Int
}

private struct StorageCloudIndex: Codable, Equatable {
  let version = 1
  let source: UUID
  let generation: Int
  var points: [StorageCloudPoint]
  var pending: [StorageRetired] = []

  enum CodingKeys: String, CodingKey { case version, source, generation, points, pending }

  init(source: UUID, generation: Int, points: [StorageCloudPoint] = [], pending: [StorageRetired] = []) {
    self.source = source
    self.generation = generation
    self.points = points
    self.pending = pending
  }

  init(from decoder: Decoder) throws {
    let data = try decoder.container(keyedBy: CodingKeys.self)
    guard try data.decode(Int.self, forKey: .version) == version else { throw StorageError.invalid }
    source = try data.decode(UUID.self, forKey: .source)
    generation = try data.decode(Int.self, forKey: .generation)
    points = try data.decode([StorageCloudPoint].self, forKey: .points)
    pending = try data.decode([StorageRetired].self, forKey: .pending)
  }
}

private struct StorageManifest: Codable {
  let stamp: StorageStamp
  let records: [[String]]
  let hasMessages: Bool
  let audioRows: Int
}

private struct StorageCloudClip: Codable {
  let id: UUID
  let pcm: Data
}

struct StorageCloudUsage {
  let versions: Int
  let bytes: Int64
}

private struct StorageRetired: Codable, Equatable {
  let name: String
  let tag: String
  let size: Int64
  let version: String?

  var object: StorageRemoteObject { StorageRemoteObject(data: Data(), tag: tag, size: size, version: version) }
}

struct StorageCloudCleanup: Equatable {
  let keep: Int
  let versions: Int
  let bytes: Int64
  fileprivate let catalog: StorageRemoteObject
  fileprivate let victims: [StorageRetired]
}

struct StorageCloudRepository {
  private static let indexLimit = 8 * 1024 * 1024
  private static let blockSize = 1024 * 1024
  private static let recordLimit = StorageArchive.fileLimit
  private let remote: any StorageRemote
  private let prefix: String
  private let identity: SymmetricKey
  private let cipher: SymmetricKey

  init(remote: any StorageRemote, secret: StorageRecoveryKey) {
    self.remote = remote
    identity = secret.derived("tacit-ios-cloud-backup/v1/identity")
    cipher = secret.derived("tacit-ios-cloud-backup/v1/encryption")
    let namespace = HMAC<SHA256>.authenticationCode(for: Data("namespace".utf8), using: identity).storageHex
    prefix = "tacit-ios-v1-\(namespace.prefix(32))-"
  }

  private var indexName: String { prefix + "index" }

  private func objectID(_ kind: String, _ bytes: Data) -> String {
    let hash = SHA256.hash(data: bytes).storageHex
    return HMAC<SHA256>.authenticationCode(for: Data("\(kind)/\(hash)".utf8), using: identity).storageHex
  }

  private func open(_ name: String, _ encrypted: Data) throws -> Data {
    do {
      return try AES.GCM.open(AES.GCM.SealedBox(combined: encrypted), using: cipher, authenticating: Data(name.utf8))
    } catch { throw StorageError.invalid }
  }

  private func seal(_ name: String, _ data: Data) throws -> Data {
    guard let encrypted = try AES.GCM.seal(data, using: cipher, authenticating: Data(name.utf8)).combined else {
      throw StorageError.invalid
    }
    return encrypted
  }

  private func readIndex() async throws -> (StorageCloudIndex, StorageRemoteObject)? {
    guard let encrypted = try await remote.get(indexName, limit: Self.indexLimit + 28) else { return nil }
    let plain = try open(indexName, encrypted.data)
    let index = try JSONDecoder().decode(StorageCloudIndex.self, from: plain)
    guard index.generation >= 0, index.generation < Int.max, index.points.count <= 100_000,
          Set(index.points.map(\.id)).count == index.points.count,
          index.points.allSatisfy({ $0.id.storageMatches("[a-f0-9]{64}") && $0.lines >= 0 && $0.audio >= 0 &&
            $0.audio <= $0.lines && $0.created.timeIntervalSince1970.isFinite }),
          Set(index.pending.map(\.name)).count == index.pending.count,
          index.pending.allSatisfy({ $0.name.hasPrefix(prefix) &&
            String($0.name.dropFirst(prefix.count)).storageMatches("(block|point)-[a-f0-9]{64}") &&
            $0.tag.storageStrongTag && $0.size >= 28 &&
            ($0.version?.storageMatches("[A-Za-z0-9_-]{1,256}") ?? true) }) else { throw StorageError.invalid }
    return (index, encrypted)
  }

  private func publish(_ index: StorageCloudIndex, prior: StorageRemoteObject?,
                       beforeWrite: @Sendable () throws -> Void = {}) async throws -> StorageRemoteObject {
    let bytes = try StorageArchive.json(index)
    guard bytes.count <= Self.indexLimit else { throw StorageError.tooLarge }
    let encrypted = try seal(indexName, bytes)
    guard try await remote.get(indexName, limit: Self.indexLimit + 28) == prior else { throw StorageError.changed }
    try await remote.put(indexName, encrypted, match: prior?.tag, create: prior == nil, beforeWrite: beforeWrite)
    guard let stored = try await remote.get(indexName, limit: Self.indexLimit + 28), stored.data == encrypted else {
      throw StorageError.changed
    }
    return stored
  }

  private func saveObject(_ kind: String, _ bytes: Data,
                          beforeWrite: @Sendable () throws -> Void) async throws -> (id: String, uploaded: Int64) {
    try Task.checkCancellation()
    let id = objectID(kind, bytes)
    let name = prefix + kind + "-" + id
    if let existing = try await remote.get(name, limit: bytes.count + 28) {
      guard try open(name, existing.data) == bytes else { throw StorageError.invalid }
      return (id, 0)
    }
    let encrypted = try seal(name, bytes)
    try await remote.put(name, encrypted, match: nil, create: true, beforeWrite: beforeWrite)
    guard try await remote.get(name, limit: encrypted.count)?.data == encrypted else { throw StorageError.changed }
    return (id, Int64(encrypted.count))
  }

  private func readObject(_ kind: String, _ id: String, limit: Int) async throws -> (Data, StorageRemoteObject) {
    try Task.checkCancellation()
    guard id.storageMatches("[a-f0-9]{64}") else { throw StorageError.invalid }
    let name = prefix + kind + "-" + id
    guard let stored = try await remote.get(name, limit: limit + 28) else { throw StorageError.invalid }
    let plain = try open(name, stored.data)
    guard objectID(kind, plain) == id else { throw StorageError.invalid }
    return (plain, stored)
  }

  private func manifest(_ point: StorageCloudPoint, index: StorageCloudIndex) async throws -> (StorageManifest, StorageRemoteObject) {
    let (bytes, object) = try await readObject("point", point.id, limit: Self.indexLimit)
    let manifest = try JSONDecoder().decode(StorageManifest.self, from: bytes)
    guard manifest.stamp.source == index.source, manifest.stamp.generation == index.generation,
          manifest.stamp.created == point.created, manifest.records.count <= 100_000,
          manifest.audioRows >= 0, manifest.audioRows < manifest.records.count,
          manifest.audioRows <= point.audio, (point.audio == 0) == (manifest.audioRows == 0),
          manifest.records.allSatisfy({ !$0.isEmpty && $0.count <= Self.recordLimit / Self.blockSize &&
            $0.allSatisfy { $0.storageMatches("[a-f0-9]{64}") } })
    else { throw StorageError.invalid }
    return (manifest, object)
  }

  func points() async throws -> [StorageCloudPoint] { try await readIndex()?.0.points ?? [] }

  func validate(_ point: StorageCloudPoint, check: (UUID, Int) async throws -> Void) async throws {
    guard let (index, _) = try await readIndex(), index.points.contains(point) else { throw StorageError.changed }
    try await check(index.source, index.generation)
  }

  func revoke(source: UUID, generation: Int) async throws {
    guard let (current, prior) = try await readIndex() else { return }
    guard source == current.source, generation >= current.generation else { throw StorageError.changed }
    if generation != current.generation {
      let next = StorageCloudIndex(source: source, generation: generation, pending: current.pending)
      _ = try await publish(next, prior: prior)
    }
  }

  func save(_ plan: StorageCloudPlan, from library: Library) async throws -> (point: StorageCloudPoint, uploaded: Int64) {
    let payload = plan.text
    try payload.check(allowAudio: false)
    guard !payload.isEmpty else { throw StorageError.empty }
    let checkWindow: @Sendable () throws -> Void = { try plan.checkAudioWindow() }
    try checkWindow()
    let stamp = payload.stamp
    try await revoke(source: stamp.source, generation: stamp.generation)
    let prior = try await readIndex()
    let current = prior?.0 ?? StorageCloudIndex(source: stamp.source, generation: stamp.generation)
    guard current.source == stamp.source, current.generation == stamp.generation else { throw StorageError.changed }

    var refs: [[String]] = []
    var uploaded: Int64 = 0
    let encoder = PropertyListEncoder()
    encoder.outputFormat = .binary
    func saveRow(_ bytes: Data) async throws {
      guard bytes.count <= Self.recordLimit else { throw StorageError.tooLarge }
      var row: [String] = []
      for offset in stride(from: 0, to: bytes.count, by: Self.blockSize) {
        let block = bytes.subdata(in: offset..<min(offset + Self.blockSize, bytes.count))
        let result = try await saveObject("block", block, beforeWrite: checkWindow)
        row.append(result.id)
        uploaded += result.uploaded
      }
      refs.append(row)
    }
    var textLimit = StorageArchive.fileLimit
    func saveText<T: Encodable>(_ row: T) async throws {
      let bytes = try encoder.encode(row)
      guard bytes.count <= textLimit else { throw StorageError.tooLarge }
      textLimit -= bytes.count
      try await saveRow(bytes)
    }
    for record in payload.records { try await saveText(record) }
    if let messages = payload.messages { try await saveText(messages) }
    let textRows = refs.count
    let lines = Dictionary(uniqueKeysWithValues: payload.records.flatMap(\.lines).map { ($0.id, $0) })
    guard Set(plan.audio).count == plan.audio.count else { throw StorageError.invalid }
    var group: [StorageCloudClip] = []
    var groupBytes = 0
    for id in plan.audio {
      try Task.checkCancellation()
      guard let line = lines[id] else { throw StorageError.invalid }
      let pcm = try await library.storageCloudClip(id)
      try line.checkAudio(pcm)
      if !group.isEmpty && (groupBytes + pcm.count > Self.blockSize || group.count == 256) {
        try await saveRow(encoder.encode(group))
        group.removeAll(keepingCapacity: true)
        groupBytes = 0
      }
      group.append(StorageCloudClip(id: id, pcm: pcm))
      groupBytes += pcm.count
    }
    if !group.isEmpty { try await saveRow(encoder.encode(group)) }
    guard refs.count <= 100_000 else { throw StorageError.tooLarge }
    let manifest = try StorageArchive.json(StorageManifest(stamp: stamp, records: refs, hasMessages: payload.messages != nil,
                                                          audioRows: refs.count - textRows))
    guard manifest.count <= Self.indexLimit else { throw StorageError.tooLarge }
    let result = try await saveObject("point", manifest, beforeWrite: checkWindow)
    let summary = payload.summary
    let point = StorageCloudPoint(id: result.id, created: stamp.created, lines: summary.lines, audio: plan.audio.count)
    var index = current
    index.points.removeAll { $0.id == point.id }
    index.points.insert(point, at: 0)
    let used = Set(refs.joined().map { prefix + "block-" + $0 } + [prefix + "point-" + point.id])
    index.pending.removeAll { used.contains($0.name) }
    try await library.storageVerifyCloud(plan)
    let stored = try await publish(index, prior: prior?.1, beforeWrite: checkWindow)
    try await library.storageVerifyCloud(plan)
    return (point, uploaded + result.uploaded + stored.size)
  }

  private func readRow(_ refs: [String], limit: Int) async throws -> Data {
    var record = Data()
    for (i, id) in refs.enumerated() {
      let (piece, _) = try await readObject("block", id, limit: Self.blockSize)
      guard !piece.isEmpty, piece.count <= limit - record.count,
            i == refs.count - 1 || piece.count == Self.blockSize else { throw StorageError.tooLarge }
      record.append(piece)
    }
    return record
  }

  // Inspecting and restoring text does not download a week of voice clips.
  func load(_ point: StorageCloudPoint, check: (UUID, Int) async throws -> Void) async throws -> StoragePayload {
    guard let (index, prior) = try await readIndex(), index.points.contains(point) else { throw StorageError.changed }
    try await check(index.source, index.generation)
    let (manifest, _) = try await manifest(point, index: index)
    var records: [StorageRecord] = []
    var remaining = StorageArchive.fileLimit
    let decoder = PropertyListDecoder()
    var messages: [WeChatEntry]?
    let rows = manifest.records.dropLast(manifest.audioRows)
    for (row, refs) in rows.enumerated() {
      let data = try await readRow(refs, limit: remaining)
      remaining -= data.count
      if manifest.hasMessages && row == rows.count - 1 {
        messages = try decoder.decode([WeChatEntry].self, from: data)
      } else { records.append(try decoder.decode(StorageRecord.self, from: data)) }
    }
    let payload = StoragePayload(stamp: manifest.stamp, records: records, messages: messages)
    try payload.check(allowAudio: false)
    guard payload.summary.lines == point.lines, point.audio <= point.lines - (messages?.count ?? 0),
          try await remote.get(indexName, limit: Self.indexLimit + 28) == prior else { throw StorageError.changed }
    try await check(index.source, index.generation)
    return payload
  }

  func readAudio(_ point: StorageCloudPoint, text: StoragePayload, check: (UUID, Int) async throws -> Void,
                 emit: (UUID, Data) throws -> Void) async throws {
    guard let (index, prior) = try await readIndex(), index.points.contains(point) else { throw StorageError.changed }
    try await check(index.source, index.generation)
    let (manifest, _) = try await manifest(point, index: index)
    guard manifest.stamp == text.stamp else { throw StorageError.changed }
    try text.check(allowAudio: false)
    var lines = Dictionary(uniqueKeysWithValues: text.records.flatMap(\.lines).map { ($0.id, $0) })
    var count = 0
    for refs in manifest.records.suffix(manifest.audioRows) {
      let data = try await readRow(refs, limit: 5 * Self.blockSize)
      let clips = try PropertyListDecoder().decode([StorageCloudClip].self, from: data)
      guard !clips.isEmpty, clips.count <= 256 else { throw StorageError.invalid }
      for clip in clips {
        guard let line = lines.removeValue(forKey: clip.id) else { throw StorageError.invalid }
        try line.checkAudio(clip.pcm)
        try emit(clip.id, clip.pcm)
        count += 1
      }
    }
    guard count == point.audio, try await remote.get(indexName, limit: Self.indexLimit + 28) == prior
    else { throw StorageError.changed }
    try await check(index.source, index.generation)
  }

  private func references(_ points: [StorageCloudPoint], index: StorageCloudIndex) async throws -> Set<String> {
    var names = Set<String>()
    for point in points {
      let (manifest, _) = try await manifest(point, index: index)
      names.insert(prefix + "point-" + point.id)
      for block in manifest.records.joined() { names.insert(prefix + "block-" + block) }
    }
    return names
  }

  func usage() async throws -> StorageCloudUsage {
    guard let (index, raw) = try await readIndex() else { return StorageCloudUsage(versions: 0, bytes: 0) }
    let names = try await references(index.points, index: index)
    var bytes = raw.size
    for name in names {
      guard let object = try await remote.head(name), object.size >= 28 else { throw StorageError.invalid }
      bytes += object.size
    }
    guard try await remote.get(indexName, limit: Self.indexLimit + 28) == raw else { throw StorageError.changed }
    return StorageCloudUsage(versions: index.points.count, bytes: bytes)
  }

  func preview(keep: Int) async throws -> StorageCloudCleanup {
    guard (1...100_000).contains(keep), let (index, prior) = try await readIndex(), !index.points.isEmpty
    else { throw StorageError.empty }
    let retained = try await references(Array(index.points.prefix(keep)), index: index)
    let removed = try await references(Array(index.points.dropFirst(keep)), index: index).subtracting(retained)
    var victims = [StorageRetired]()
    let pending = Dictionary(uniqueKeysWithValues: index.pending.map { ($0.name, $0) })
    for name in removed.union(pending.keys).subtracting(retained).sorted() {
      guard let object = try await remote.head(name) else {
        if removed.contains(name) { throw StorageError.invalid }
        continue
      }
      guard remote.removable(object), let tag = object.tag, object.size >= 28 else { throw StorageError.unsupported }
      if let old = pending[name], old.object != object { throw StorageError.changed }
      victims.append(StorageRetired(name: name, tag: tag, size: object.size, version: object.version))
    }
    guard try await remote.get(indexName, limit: Self.indexLimit + 28) == prior else { throw StorageError.changed }
    return StorageCloudCleanup(keep: keep, versions: max(0, index.points.count - keep),
                               bytes: victims.reduce(0) { $0 + $1.size }, catalog: prior, victims: victims)
  }

  func cleanup(_ approved: StorageCloudCleanup, check: (UUID, Int) async throws -> Void) async throws -> Int64 {
    guard try await preview(keep: approved.keep) == approved,
          let (index, prior) = try await readIndex(), prior == approved.catalog else { throw StorageError.changed }
    if approved.versions == 0 && approved.victims.isEmpty { return 0 }
    guard prior.tag != nil else { throw StorageError.unsupported }
    try await check(index.source, index.generation)
    let retained = Array(index.points.prefix(approved.keep))
    // A catalog entry counts as retained only after all of its contents can be read and authenticated.
    for point in retained {
      let payload = try await load(point, check: check)
      try await readAudio(point, text: payload, check: check) { _, _ in }
    }
    let reduced = StorageCloudIndex(source: index.source, generation: index.generation,
                                    points: retained, pending: approved.victims)
    try await check(index.source, index.generation)
    let published = try await publish(reduced, prior: prior)
    var bytes: Int64 = 0
    for victim in approved.victims {
      try await check(index.source, index.generation)
      guard try await remote.get(indexName, limit: Self.indexLimit + 28) == published,
            try await remote.head(victim.name) == victim.object else { throw StorageError.changed }
      try await remote.remove(victim.name, prior: victim.object)
      bytes += victim.size
    }
    var finished = reduced
    finished.pending = []
    _ = try await publish(finished, prior: published)
    return bytes
  }
}

struct StorageCloudProfile: Codable, Equatable {
  let account: StorageAccount
  let secret: String
  var last: Date?
  var failedAttempt: Date?
  var uploadedMonth = ""
  var uploaded: Int64 = 0

  var currentUploads: Int64 { uploadedMonth == Self.month ? uploaded : 0 }

  mutating func record(_ bytes: Int64, at date: Date) {
    failedAttempt = nil
    uploaded = currentUploads + bytes
    uploadedMonth = Self.month
    last = date
  }

  private static var month: String {
    let parts = Calendar(identifier: .gregorian).dateComponents([.year, .month], from: Date())
    return "\(parts.year ?? 0)-\(parts.month ?? 0)"
  }
}

// One foreground owner, also used by optional scheduling and erasure hooks.
actor StorageCloud {
  static let shared = StorageCloud()
  private static let profileKey = "storage/cloud"
  private var busy = false

  func profile(_ library: Library) throws -> StorageCloudProfile? {
    try library.vault.load(StorageCloudProfile.self, Self.profileKey)
  }

  func stop(_ library: Library) throws {
    guard !busy else { throw StorageError.busy }
    try library.vault.remove(Self.profileKey)
  }

  private func exclusive<T>(_ operation: () async throws -> T) async throws -> T {
    guard !busy else { throw StorageError.busy }
    busy = true
    defer { busy = false }
    return try await operation()
  }

  private func repository(_ profile: StorageCloudProfile) throws -> StorageCloudRepository {
    try StorageCloudRepository(remote: StorageHTTP(profile.account), secret: StorageRecoveryKey(profile.secret))
  }

  func backup(_ library: Library, configured: StorageCloudProfile? = nil) async throws -> StorageCloudProfile {
    try await exclusive {
      let existing = try profile(library)
      guard var profile = configured ?? existing, existing == nil || profile == existing else { throw StorageError.changed }
      let store = try repository(profile)
      let initial = try await library.storageGeneration()
      try await store.revoke(source: initial.source, generation: initial.generation)
      let plan = try await library.storageCloudPlan()
      do {
        let result = try await store.save(plan, from: library)
        profile.record(result.uploaded, at: result.point.created)
        try library.vault.put(profile, Self.profileKey)
        return profile
      } catch {
        // Deletion may have happened while a network request suspended this task.
        // Do not let a partially completed backup authorize that older generation.
        if let latest = try? await library.storageGeneration(), latest.generation > initial.generation {
          try? await store.revoke(source: latest.source, generation: latest.generation)
        }
        throw error
      }
    }
  }

  func scheduledBackup(_ library: Library) async {
    let now = Date()
    guard !busy, var profile = try? profile(library), let last = profile.last,
          now.timeIntervalSince(last) >= 86_400,
          now.timeIntervalSince(profile.failedAttempt ?? .distantPast) >= 3600 else { return }
    do { _ = try await backup(library) }
    catch {
      guard !busy, !Task.isCancelled, (try? self.profile(library)) == profile else { return }
      profile.failedAttempt = now
      try? library.vault.put(profile, Self.profileKey)
    }
  }

  func revokeAfterErasure(_ library: Library) async throws {
    try await exclusive {
      guard let profile = try profile(library) else { return }
      let local = try await library.storageGeneration()
      try await repository(profile).revoke(source: local.source, generation: local.generation)
    }
  }

  func points(_ profile: StorageCloudProfile) async throws -> [StorageCloudPoint] {
    try await exclusive { try await repository(profile).points() }
  }

  func inspect(_ profile: StorageCloudProfile, point: StorageCloudPoint, library: Library) async throws -> StoragePayload {
    try await exclusive {
      try await repository(profile).load(point) { source, generation in
        try await self.check(library, source: source, generation: generation, strict: false)
      }
    }
  }

  func restore(_ profile: StorageCloudProfile, point: StorageCloudPoint, library: Library) async throws -> StorageImportResult {
    try await exclusive {
      let payload = try await repository(profile).load(point) { source, generation in
        try await self.check(library, source: source, generation: generation, strict: false)
      }
      return try await library.storageRestore(payload)
    }
  }

  func audioArchive(_ profile: StorageCloudProfile, point: StorageCloudPoint, library: Library) async throws -> StorageWaveFile {
    try await exclusive {
      let store = try repository(profile)
      let check = { (source: UUID, generation: Int) async throws in
        try await self.check(library, source: source, generation: generation, strict: false)
      }
      let payload = try await store.load(point, check: check)
      let allowed = try await library.storageAudioForExport(payload)
      let archive = try StorageWaveArchive()
      try await store.readAudio(point, text: payload, check: check) { id, pcm in
        if allowed.contains(id) { try archive.append(pcm) }
      }
      let file = try archive.finish()
      try await store.validate(point, check: check)
      guard try await library.storageAudioForExport(payload) == allowed else { throw StorageError.changed }
      return file
    }
  }

  private func check(_ library: Library, source: UUID, generation: Int, strict: Bool) async throws {
    if strict {
      let local = try await library.storageGeneration()
      guard local.source == source, local.generation == generation else { throw StorageError.changed }
    } else {
      try await library.storageCheckRecovery(source: source, generation: generation)
    }
  }

  func usage(_ library: Library) async throws -> StorageCloudUsage {
    try await exclusive {
      guard let profile = try profile(library) else { throw StorageError.empty }
      let local = try await library.storageGeneration()
      let repository = try repository(profile)
      try await repository.revoke(source: local.source, generation: local.generation)
      return try await repository.usage()
    }
  }

  func preview(_ library: Library, keep: Int) async throws -> StorageCloudCleanup {
    try await exclusive {
      guard let profile = try profile(library) else { throw StorageError.empty }
      let local = try await library.storageGeneration()
      let repository = try repository(profile)
      try await repository.revoke(source: local.source, generation: local.generation)
      return try await repository.preview(keep: keep)
    }
  }

  func cleanup(_ library: Library, approved: StorageCloudCleanup) async throws -> Int64 {
    try await exclusive {
      guard let profile = try profile(library) else { throw StorageError.empty }
      return try await repository(profile).cleanup(approved) { source, generation in
        try await self.check(library, source: source, generation: generation, strict: true)
      }
    }
  }
}
