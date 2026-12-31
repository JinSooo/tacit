import CryptoKit
import Foundation
import os
import Security
#if os(iOS)
@testable import Tacit
#endif

/// Each memo is a directory with an encrypted journal and one append-only
/// ciphertext file. Its first write needs no phone, network, or speech model.
struct WristOutbox: Sendable {
  let root: URL
  let deviceKey: SymmetricKey
  var disk = Disk()
  private(set) var destinationRequired = false
  // An ACK may retire the previous file while the live recorder is paused.
  // Retain only its verified destination for that one in-memory resume.
  private let pause = OSAllocatedUnfairLock<(id: UUID, deliveredTo: Data?, scene: UUID?)?>(initialState: nil)

  struct Disk: Sendable {
    var freeBytes: @Sendable (URL) -> UInt64? = { folder in
      let info = try? FileManager.default.attributesOfFileSystem(forPath: folder.path)
      return (info?[.systemFreeSize] as? NSNumber)?.uint64Value
    }
    var write: @Sendable (FileHandle, Data) throws -> Void = { handle, packet in
      try handle.write(contentsOf: packet)
      try handle.synchronize()
    }
    var writeMetadata: @Sendable (Data, URL) throws -> Void = { data, url in
      try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
  }

  // Allow room for queued buffers, converter tail and the atomic journal.
  // This is an early warning only. A write can still fail at any time.
  var lowSpace: Bool { disk.freeBytes(root).map { $0 < 8 * 1024 * 1024 } ?? false }

  static func open(root directory: URL = URL.applicationSupportDirectory.appending(path: "WristAudio"),
                   account: String = "watch-audio-v1") throws -> WristOutbox {
    let root = try WristTransfer.directory(directory)
    let files = try FileManager.default.contentsOfDirectory(atPath: root.path)
    var box = try WristOutbox(root: root, deviceKey: deviceKey(account: account, create: files.isEmpty))
    // An upgrade may already have lost the old choice. Check only small,
    // authenticated journals at open, never recordings or the hot capture path.
    // A previous recipient proves a choice was made, not which peer to use.
    box.destinationRequired = files.contains(box.destinationMarker.lastPathComponent) ||
      files.contains(box.destinationFile.lastPathComponent) || files.contains { name in
        guard let id = UUID(uuidString: name), let entry = try? box.load(id) else { return false }
        return WristComputer.keptOnWatch(entry.recipient)
      }
    // The in-memory check also works when the disk is too full to backfill.
    if box.destinationRequired { try? box.requireDestination() }
    return box
  }

  private static func deviceKey(account: String, create: Bool) throws -> SymmetricKey {
    var query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: Bundle.main.bundleIdentifier ?? "Tacit Watch",
      kSecAttrAccount: account
    ]
    var read = query
    read[kSecReturnData] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(read as CFDictionary, &result)
    if status == errSecSuccess, let bytes = result as? Data, bytes.count == 32 {
      return SymmetricKey(data: bytes)
    }
    guard status == errSecItemNotFound, create else { throw WristTransfer.Failure.inaccessible }
    let key = SymmetricKey(size: .bits256)
    query[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    query[kSecValueData] = key.withUnsafeBytes { Data($0) }
    guard SecItemAdd(query as CFDictionary, nil) == errSecSuccess else { throw WristTransfer.Failure.inaccessible }
    return key
  }

  struct Entry: Codable {
    var audio: WristManifest
    var recipient: Data?
    // Offline cuts and resumed writers share a binding. Older journals omit it.
    var recording: UUID?
    // Direct transfers keep a scene across rolls but acknowledge each file separately.
    var scene: UUID?
    var finished = false
    var dispatch = WristDispatch()
    var upload: WristUpload?
    var expired: Bool { dispatch.rejectedDays != nil }
    var id: UUID { audio.id }
  }

  func folder(_ id: UUID) -> URL { root.appending(path: id.uuidString, directoryHint: .isDirectory) }
  func file(_ id: UUID) -> URL { folder(id).appending(path: "voice.sealed") }
  private func journal(_ id: UUID) -> URL { folder(id).appending(path: "memo.sealed") }

  private func write(_ value: some Encodable, to url: URL, context: String) throws {
    let bytes = try PropertyListEncoder().encode(value)
    guard let box = try AES.GCM.seal(bytes, using: deviceKey, authenticating: Data(context.utf8)).combined
    else { throw WristTransfer.Failure.storage }
    try disk.writeMetadata(box, url)
  }

  private func read<T: Decodable>(_ type: T.Type, from url: URL, context: String) throws -> T {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    guard let packet = try handle.read(upToCount: WristTransfer.maxMetadata + 29),
          packet.count <= WristTransfer.maxMetadata + 28 else { throw WristTransfer.Failure.damaged }
    let box = try AES.GCM.SealedBox(combined: packet)
    let bytes = try AES.GCM.open(box, using: deviceKey, authenticating: Data(context.utf8))
    return try WristTransfer.decode(type, from: bytes)
  }

  func save(_ entry: Entry) throws {
    try write(entry, to: journal(entry.id), context: entry.id.uuidString)
  }

  private var destinationFile: URL { root.appending(path: "destination.sealed") }
  private var destinationMarker: URL { root.appending(path: "destination.required") }
  private struct Destination: Codable { var computer: WristComputer? }

  // Absence means the default phone only until a destination has been
  // chosen. This empty marker stores no identity, address or credential.
  // A disconnect explicitly writes an authenticated nil destination.
  private func requireDestination() throws {
    if !FileManager.default.fileExists(atPath: destinationMarker.path) {
      try disk.writeMetadata(Data(), destinationMarker)
    }
  }

  func computer(previouslySelected: Bool = false) throws -> WristComputer? {
    let file = destinationFile
    do {
      let value = try read(Destination.self, from: file, context: file.lastPathComponent).computer
      try value?.validate()
      return value
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
      guard !destinationRequired && !previouslySelected else { throw WristTransfer.Failure.damaged }
      do { _ = try FileManager.default.attributesOfItem(atPath: destinationMarker.path) }
      catch let missing as CocoaError where missing.code == .fileReadNoSuchFile || missing.code == .fileNoSuchFile {
        return nil
      }
      throw WristTransfer.Failure.damaged
    } catch is CryptoKitError, is DecodingError, is WristComputer.Failure {
      // Permission failures and inaccessible storage still propagate.
      throw WristTransfer.Failure.damaged
    }
  }

  func select(_ computer: WristComputer?) throws {
    try computer?.validate()
    try requireDestination()
    try write(Destination(computer: computer), to: destinationFile, context: destinationFile.lastPathComponent)
  }

  func setUpload(_ upload: WristUpload, id: UUID, for computer: WristComputer) throws {
    var entry = try load(id)
    guard entry.finished, entry.recipient == computer.recipient, try self.computer() == computer
    else { throw WristComputer.Failure.changed }
    entry.upload = upload
    try save(entry)
  }

  /// The watch holds the sole original. Purge only acknowledged, finished
  /// files and only under a current policy from the exact enrolled computer.
  func cleanPublished(_ entries: [Entry], computer: WristComputer, policy: WristComputer.Policy, now: Date) throws {
    guard try self.computer() == computer, (0...365).contains(policy.retention_days),
          Capture.idleSnapshot(root) != nil else { throw WristComputer.Failure.changed }
    let explicit = policy.purge_before.flatMap(DeviceProtocol.parseRFC3339)
    let cutoff = policy.retention_days > 0 ? now.addingTimeInterval(-Double(policy.retention_days) * 86400) : nil
    for copy in entries where copy.finished && copy.upload?.state == .ready && copy.recipient == computer.recipient {
      let end = copy.audio.start.addingTimeInterval(copy.audio.duration)
      guard end <= (cutoff ?? .distantPast) || end <= (explicit ?? .distantPast) else { continue }
      let fresh = try load(copy.id)
      guard fresh.finished, fresh.upload?.state == .ready, fresh.recipient == computer.recipient,
            fresh.audio.start == copy.audio.start, fresh.audio.frames == copy.audio.frames else { continue }
      try FileManager.default.removeItem(at: folder(copy.id))
      pause.withLock { saved in
        guard saved?.id == fresh.id else { return }
        saved?.deliveredTo = fresh.recipient
        saved?.scene = fresh.scene ?? fresh.id
      }
    }
  }

  func load(_ id: UUID) throws -> Entry {
    var entry = try read(Entry.self, from: journal(id), context: id.uuidString)
    guard entry.id == id else { throw WristTransfer.Failure.damaged }
    if let recording = entry.recording {
      let url = binding(recording)
      let phone = try read(Binding.self, from: url, context: url.lastPathComponent).recipient
      guard entry.recipient == nil || entry.recipient == phone else { throw WristTransfer.Failure.damaged }
      entry.recipient = phone
    }
    guard entry.audio.localBytes == nil || WristComputer.keptOnWatch(entry.recipient) else { throw WristTransfer.Failure.damaged }
    return entry
  }

  // An authenticated, explicitly unbound record must exist before the
  // first cut is published. A missing or locked file can never mean "new".
  private struct Binding: Codable { let recipient: Data? }
  private func binding(_ id: UUID) -> URL { root.appending(path: "\(id).phone") }

  fileprivate func startBinding(_ id: UUID) throws {
    let url = binding(id)
    try write(Binding(recipient: nil), to: url, context: url.lastPathComponent)
  }

  func trackInterruption(_ id: UUID?) {
    pause.withLock { $0 = id.map { ($0, nil, nil) } }
  }

  fileprivate func destination(resuming id: UUID) throws -> (recipient: Data?, recording: UUID?, scene: UUID?) {
    if let saved = pause.withLock({ $0 }), saved.id == id, let recipient = saved.deliveredTo {
      return (recipient, nil, saved.scene)
    }
    var previous = try load(id)
    guard previous.finished, previous.audio.interrupted else { throw WristTransfer.Failure.damaged }
    // A recovered or legacy single file may still be explicitly unbound.
    // Link it before creating the new draft. Never replace an existing group
    // or change a submitted file's manifest, receipt state or ciphertext.
    if previous.recipient == nil, previous.recording == nil {
      let group = UUID()
      try startBinding(group)
      previous.recording = group
      try save(previous)
    }
    return (previous.recipient, previous.recording, previous.scene ?? (WristComputer.keptOnWatch(previous.recipient) ? id : nil))
  }

  private func bind(_ recording: UUID, to recipient: Data) throws {
    let url = binding(recording)
    let lock = try FileHandle(forReadingFrom: url)
    defer { try? lock.close() }
    guard flock(lock.fileDescriptor, LOCK_EX | LOCK_NB) == 0 else { throw WristTransfer.Failure.inaccessible }
    // Reopen by path under the lock. Another process may already have
    // atomically replaced the unbound file before we acquired its lock.
    if let phone = try read(Binding.self, from: url, context: url.lastPathComponent).recipient {
      guard phone == recipient else { throw WristTransfer.Failure.changedPhone }
    } else {
      try write(Binding(recipient: recipient), to: url, context: url.lastPathComponent)
    }
  }

  /// A damaged memo stays on disk without blocking later recordings.
  struct Inventory: Sendable {
    var entries = [Entry]()
    var damaged = [UUID]()
    var unreadable: Int { damaged.count }
  }

  // A previous scene can still be completing an idle scan when a new
  // courier opens the same outbox. The guard must span *all* file cuts,
  // including the empty first draft and the time between two journals.
  final class Capture {
    private struct Activity {
      var active = [UUID: URL]()
      var generation: UInt64 = 0
    }
    private static let activity = OSAllocatedUnfairLock(initialState: Activity())
    private let id = UUID()

    init(_ box: WristOutbox) {
      Self.activity.withLock {
        $0.generation &+= 1
        $0.active[id] = box.root
      }
    }
    deinit { Self.activity.withLock { $0.active[id] = nil } }

    fileprivate static func idleSnapshot(_ root: URL) -> UInt64? {
      activity.withLock { $0.active.values.contains(root) ? nil : $0.generation }
    }
  }

  func pending(recoverDrafts: Bool = true) throws -> Inventory {
    var entries = [Entry]()
    var damaged = [UUID]()
    let before = recoverDrafts ? Capture.idleSnapshot(root) : nil
    let names = try FileManager.default.contentsOfDirectory(atPath: root.path)
    // Writers that start after this snapshot only create fresh UUIDs.
    // No disk access or decryption is ever performed under the lock.
    let repair = before != nil && before == Capture.idleSnapshot(root)
    for name in names {
      try Task.checkCancellation()
      guard let id = UUID(uuidString: name) else { continue }
      do {
        var entry = try load(id)
        if !entry.finished {
          // The serial writer can advance to a new UUID while this scan runs.
          // Never recover, truncate or remove any open draft during capture.
          guard repair, let recovered = try recover(entry) else { continue }
          entry = recovered
        }
        try entry.audio.checkFile(file(id))
        entries.append(entry)
      } catch is CancellationError { throw CancellationError() }
      catch {
        // A new segment directory can appear before its initial journal.
        if repair || FileManager.default.fileExists(atPath: journal(id).path) { damaged.append(id) }
      }
    }
    // A background scan skips drafts. Only collect unused bindings after
    // an exhaustive idle scan, never by rescanning the queue on each ACK.
    if repair, damaged.isEmpty, before == Capture.idleSnapshot(root) {
      let used = Set(entries.compactMap(\.recording))
      for name in names where name.hasSuffix(".phone") {
        try Task.checkCancellation()
        let url = root.appending(path: name)
        guard let id = UUID(uuidString: url.deletingPathExtension().lastPathComponent), !used.contains(id) else { continue }
        // A binding is one file. Never recursively remove an unexpected directory.
        _ = unlink(url.path)
      }
    }
    return Inventory(entries: entries.sorted { $0.audio.start < $1.audio.start }, damaged: damaged)
  }

  fileprivate func recover(_ draft: Entry) throws -> Entry? {
    guard !draft.finished else { throw WristTransfer.Failure.damaged }
    var entry = draft
    entry.audio = try draft.audio.read(file(draft.id), recovering: true) { _ in try Task.checkCancellation() }
    try Task.checkCancellation()
    if entry.audio.frames == 0 {
      try FileManager.default.removeItem(at: folder(draft.id))
      return nil
    }
    // A complete packet can survive a failed synchronize(). Confirm it
    // before publishing a recovered file to WatchConnectivity.
    let handle = try FileHandle(forWritingTo: file(entry.id))
    defer { try? handle.close() }
    try handle.synchronize()
    entry.finished = true
    try save(entry)
    return entry
  }

  func prepare(for id: UUID, recipient: Data, retention: Int?, at now: Date = .now,
               manual: Bool = false, fileSlot: Bool = true, recording: Bool = false) throws -> WristDispatch.Submission? {
    var entry = try load(id)
    guard entry.finished, recipient.count == 32, !WristComputer.keptOnWatch(entry.recipient)
    else { throw WristTransfer.Failure.changedPhone }
    if let phone = entry.recipient {
      guard phone == recipient else { throw WristTransfer.Failure.changedPhone }
    } else {
      // Never adopt a phone discovered halfway through offline capture.
      guard !recording else { return nil }
      _ = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: recipient)
      entry.recipient = recipient
      if let group = entry.recording { try bind(group, to: recipient) }
      else if !fileSlot { try save(entry) }
    }
    guard let submission = try entry.dispatch.prepare(entry.audio, recipient: recipient, retention: retention,
                                                       at: now, manual: manual, fileSlot: fileSlot) else { return nil }
    try save(entry)
    return submission
  }

  func transportFailed(_ id: UUID, at now: Date = .now) throws {
    var entry = try load(id)
    entry.dispatch.transportFailed(at: now)
    try save(entry)
  }

  /// Only reachable through explicit destructive confirmation in the outbox.
  func removeLocalCopy(_ id: UUID, excluding active: UUID?) throws {
    guard active == nil else { throw WristTransfer.Failure.inaccessible }
    try FileManager.default.removeItem(at: folder(id))
  }

  @discardableResult
  func receive(_ receipt: WristReceipt, at now: Date = .now) throws -> Bool {
    var entry = try load(receipt.id)
    guard entry.finished, let recipient = entry.recipient, recipient.count == 32,
          entry.audio.receipt(receipt.outcome, inquiry: receipt.inquiry, retention: receipt.retention) == receipt
    else { throw WristTransfer.Failure.damaged }
    guard entry.dispatch.removedOnPhone != true else { return false }
    guard entry.dispatch.submitted else { throw WristTransfer.Failure.damaged }
    if receipt.outcome == .saved {
      try FileManager.default.removeItem(at: folder(entry.id))
      pause.withLock { if $0?.id == receipt.id { $0?.deliveredTo = recipient } }
      return true
    }
    try entry.dispatch.receive(receipt, at: now)
    try save(entry)
    return false
  }
}

/// Owned by the microphone's serial writer. Never expose this stream to
/// WatchConnectivity until finish() has durably closed it.
final class WristDraft {
  private let box: WristOutbox
  private let handle: FileHandle
  private(set) var entry: WristOutbox.Entry

  init(box: WristOutbox, start: Date, recipient: Data?, recording: UUID? = nil, scene: UUID? = nil, resumedFrom: UUID? = nil) throws {
    self.box = box
    entry = WristOutbox.Entry(audio: WristManifest(start: start), recipient: recipient, recording: recording)
    if let resumedFrom {
      // A phone discovered during a pause is not a new recording destination.
      (entry.recipient, entry.recording, entry.scene) = try box.destination(resuming: resumedFrom)
      entry.audio.resumedFrom = resumedFrom
    } else if WristComputer.keptOnWatch(recipient) {
      entry.scene = scene ?? entry.id
    }
    // Pin the representation before the first write, after resolving a resume.
    if WristComputer.keptOnWatch(entry.recipient) { entry.audio.localBytes = 0 }
    let folder = try WristTransfer.directory(box.folder(entry.id))
    do {
      try Data().write(to: box.file(entry.id), options: .completeFileProtectionUntilFirstUserAuthentication)
      try box.save(entry)
      handle = try FileHandle(forWritingTo: box.file(entry.id))
    } catch {
      try? FileManager.default.removeItem(at: folder) // no samples were accepted
      throw error
    }
  }

  func append(_ pcm: Data) throws {
    guard !entry.finished, entry.audio.frames <= Int.max - pcm.count / 2,
          entry.audio.blocks < Int.max else { throw WristTransfer.Failure.damaged }
    let packet = try entry.audio.seal(pcm)
    try box.disk.write(handle, packet)
    entry.audio.localBytes? += UInt64(packet.count)
    entry.audio.blocks += 1
    entry.audio.frames += pcm.count / 2
  }

  func finish(interrupted: Bool, continuing: Bool = false) throws -> WristManifest? {
    try handle.close()
    if entry.audio.frames == 0 { return try box.recover(entry)?.audio }
    var finished = entry
    if continuing || interrupted, finished.recipient == nil, finished.recording == nil {
      try box.startBinding(finished.id)
      finished.recording = finished.id
    }
    finished.finished = true
    if interrupted { finished.audio.markInterrupted() }
    try box.save(finished)
    entry = finished
    return entry.audio
  }

  /// A failed write may have left a whole packet, a partial packet, or
  /// nothing at all. Never append again until the prefix has been verified.
  func recover() throws -> WristManifest? {
    try? handle.close()
    return try box.recover(entry)?.audio
  }
}
