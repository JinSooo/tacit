import CryptoKit
import Foundation
import UIKit
import WatchConnectivity

/// Only sealed data is staged. WC deletes its URL on return from the delegate,
/// so the move and publication of the encrypted header must both be synchronous.
struct WatchInbox: Sendable {
  enum ErasureIssue: Error { case unreadableDelivery }
  let root: URL
  let available: @MainActor @Sendable () -> Bool
  private static let publication = NSLock()
  static let cleanupKey = "watch/erasure-cleanup"
  static let local = WatchInbox(root: URL.applicationSupportDirectory.appending(path: "WatchInbox"),
                                available: { UIApplication.shared.isProtectedDataAvailable })

  func stage(_ source: URL, metadata: Data) throws {
    _ = try WristTransfer.decode(WristEnvelope.self, from: metadata)
    Self.publication.lock()
    defer { Self.publication.unlock() }
    let root = try WristTransfer.directory(root)
    let draft = try WristTransfer.directory(root.appending(path: UUID().uuidString + ".incoming"))
    let file = draft.appending(path: "voice.sealed")
    var moved = false
    do {
      // Persist the envelope first. A crash after the move leaves a complete,
      // identifiable local recording for either recovery or time-range erasure.
      try metadata.write(to: draft.appending(path: "envelope"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      try FileManager.default.moveItem(at: source, to: file)
      moved = true
      try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                             ofItemAtPath: file.path)
      try FileManager.default.moveItem(at: draft, to: draft.deletingPathExtension().appendingPathExtension("ready"))
    } catch {
      if !moved { try? FileManager.default.removeItem(at: draft) }
      throw error
    }
  }

  func files(_ suffix: String) throws -> [URL] {
    do {
      return try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
        .filter { $0.pathExtension == suffix && UUID(uuidString: $0.deletingPathExtension().lastPathComponent) != nil }
    } catch CocoaError.fileReadNoSuchFile { return [] }
  }

  // Snapshot only locally delivered files, not inquiries or a time window
  // that would suppress recordings which have never reached this iPhone.
  func readyFiles() throws -> [URL] {
    try Self.publication.withLock { try recoverFiles() }
  }

  // The deletion preview must not open, publish or discard a staged recording.
  func hasDeliveredAudio() throws -> Bool {
    try Self.publication.withLock {
      try !files("ready").isEmpty || !files("incoming").isEmpty
    }
  }

  static func header(in directory: URL) throws -> WristEnvelope {
    let url = directory.appending(path: "envelope")
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let metadata = try file.read(upToCount: WristTransfer.maxMetadata + 1) ?? Data()
    guard (1...WristTransfer.maxMetadata).contains(metadata.count) else { throw ErasureIssue.unreadableDelivery }
    return try WristTransfer.decode(WristEnvelope.self, from: metadata)
  }

  func delivered() throws -> [(URL, WristEnvelope)] {
    try Self.publication.withLock {
      try recoverFiles().map { directory in
        do {
          return (directory, try Self.header(in: directory))
        } catch {
          // Without its envelope we cannot establish whether the sealed
          // file overlaps the requested time. Never report a partial erase.
          throw ErasureIssue.unreadableDelivery
        }
      }
    }
  }

  private func recoverFiles() throws -> [URL] {
    for draft in try files("incoming") {
      let file = draft.appending(path: "voice.sealed")
      let items = try FileManager.default.contentsOfDirectory(atPath: draft.path)
      guard items.contains(file.lastPathComponent) else {
        try FileManager.default.removeItem(at: draft)
        continue
      }
      try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                             ofItemAtPath: file.path)
      try FileManager.default.moveItem(at: draft, to: draft.deletingPathExtension().appendingPathExtension("ready"))
    }
    return try files("ready")
  }

  func discard(_ url: URL) throws {
    Self.publication.lock()
    defer { Self.publication.unlock() }
    do { try FileManager.default.removeItem(at: url) }
    catch CocoaError.fileNoSuchFile {}
  }

  // The deletion and this list of random staging directory IDs commit in
  // one transaction. A crash before unlink resumes on the next library open.
  func finishErasure(_ vault: Vault) throws {
    guard let ids = try vault.load([UUID].self, Self.cleanupKey) else { return }
    for id in ids { try discard(root.appending(path: id.uuidString + ".ready")) }
    try vault.remove(Self.cleanupKey)
  }

  func stageInquiry(_ data: Data) throws {
    let inquiry = try WristTransfer.decode(WristInquiry.self, from: data)
    let destination = try WristTransfer.directory(root).appending(path: inquiry.token.uuidString + ".check")
    try data.write(to: destination, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  // A saved, removed or expired receipt can be issued without reading the file.
  // Neither that receipt nor matching names, lengths or timestamps prove
  // what an unidentified directory contains. Authenticate all packets of
  // an exact duplicate, off the library actor and outside the staging lock.
  // An inquiry carries a new envelope but no file. In that case authenticate
  // every candidate separately against the original recording's manifest.
  private func retireResends(of directory: URL?, envelope: WristEnvelope, receipt: WristReceipt, in library: Library,
                             incomplete: [URL]) async throws {
    let file = directory?.appending(path: "voice.sealed")
    var verified = false
    for other in incomplete where other != directory {
      let copy = other.appending(path: "voice.sealed")
      let manager = FileManager.default
      guard let attributes = try? manager.attributesOfItem(atPath: copy.path),
            attributes[.type] as? FileAttributeType == .typeRegular else { continue }
      if let file, !manager.contentsEqual(atPath: file.path, andPath: copy.path) { continue }
      if !verified {
        let manifest = try await library.verifiedWatchManifest(envelope, receipt: receipt)
        do {
          try manifest.checkFile(copy)
          try manifest.read(copy) { _ in try Task.checkCancellation() }
        } catch is CryptoKitError { continue }
        catch WristTransfer.Failure.damaged { continue }
        // Only identical copies of a supplied file can share verification.
        verified = file != nil
      }
      if receipt.outcome == .expired { _ = try await library.verifiedWatchManifest(envelope, receipt: receipt) }
      guard await available() else { throw LocalError.unavailable }
      try discard(other)
    }
  }

  func receive(_ directory: URL, in library: Library, incomplete: [URL]? = nil) async throws -> WristReceipt {
    guard await available() else { throw LocalError.unavailable }
    let receipt: WristReceipt
    let envelope: WristEnvelope
    let isInquiry = directory.pathExtension == "check"
    if isInquiry {
      let inquiry = try WristTransfer.decode(WristInquiry.self, from: Data(contentsOf: directory))
      envelope = inquiry.envelope
      receipt = try await library.checkWatch(inquiry)
    } else {
      envelope = try Self.header(in: directory)
      receipt = try await library.receiveWatch(envelope, file: directory.appending(path: "voice.sealed"))
    }
    if receipt.outcome == .saved || receipt.outcome == .removed || receipt.outcome == .expired {
      let peers = if let incomplete { incomplete } else { try await library.unreadableWatchHeaders(in: readyFiles()) }
      try await retireResends(of: isInquiry ? nil : directory, envelope: envelope, receipt: receipt,
                              in: library, incomplete: peers)
    }
    guard await available() else { throw LocalError.unavailable }
    try discard(directory)
    return receipt
  }

  // Once the encrypted file is on this phone, importing it only needs the
  // local key. The active WCSession may now refer to a different watch, or
  // none at all. An absent reply is recoverable through the receipt ledger.
  @MainActor func drain(in library: Library, link: WatchLink, saved: () async -> Void,
                        invalid: () -> Void) async throws {
    guard available() else { return }
    var pending = try readyFiles()
    let incomplete = await library.unreadableWatchHeaders(in: pending)
    // A later file or receipt probe in the same drain can establish the
    // identity of an incomplete delivery. Don't put up an obsolete alert.
    var unresolved = [URL]()
    defer {
      if !unresolved.isEmpty, available(),
         unresolved.contains(where: { FileManager.default.fileExists(atPath: $0.path) }) {
        invalid()
      }
    }
    if let resume = try WatchImport.checkpoint(library.vault)?.folder,
       let index = pending.firstIndex(where: { $0.deletingPathExtension().lastPathComponent == resume.uuidString }) {
      pending.swapAt(0, index)
    }
    pending += try files("check")
    for url in pending {
      guard available() else { return }
      if url.pathExtension == "check" && !link.connected() { continue }
      let receipt: WristReceipt
      do {
        receipt = try await receive(url, in: library, incomplete: incomplete)
      } catch {
        // Losing the lock, a full disk or a transient read failure must
        // never turn a recoverable original into a corrupt-file discard.
        guard available() else { return }
        switch error {
        case LocalError.unavailable: return
        case CocoaError.fileReadNoSuchFile, CocoaError.fileNoSuchFile:
          // A partial delivery can be repaired or superseded by a resend.
          // Keep its sealed audio while the envelope is absent.
          unresolved.append(url)
          continue
        case WristTransfer.Failure.damaged:
          try discard(url)
          invalid()
          continue
        case ErasureIssue.unreadableDelivery, is DecodingError, is CryptoKitError:
          // A local key or journal can fail too. Keep this item for retry
          // and allow unrelated arrivals and receipt queries through.
          unresolved.append(url)
          continue
        default: throw error
        }
      }
      if receipt.outcome == .saved && url.pathExtension == "ready" { await saved() }
      guard available() else { return }
      if link.connected() { try link.reply(receipt) }
    }
    guard available(), link.connected() else { return }
    let key = try await library.watchPublicKey()
    let retention = await library.days
    guard available(), link.connected() else { return }
    try link.configure(key, retention)
  }
}

@MainActor
struct WatchLink {
  let connected: () -> Bool
  let reply: (WristReceipt) throws -> Void
  let configure: (Data, Int) throws -> Void
}

@MainActor
final class WatchReceiver: NSObject, WCSessionDelegate {
  static let shared = WatchReceiver()
  private weak var phone: Phone?
  private var processing = false
  private var dirty = false
  private var retry: Task<Void, Never>?

  var hasCompanion: Bool {
    guard WCSession.isSupported(), WCSession.default.activationState == .activated else { return false }
    return WCSession.default.isPaired && WCSession.default.isWatchAppInstalled
  }

  func start() {
    guard NSClassFromString("XCTestCase") == nil else { return }
    NotificationCenter.default.addObserver(self, selector: #selector(wake),
      name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  func connect(_ phone: Phone) {
    self.phone = phone
    phone.relay.install { [weak self] message in
      guard let self, self.hasCompanion else { return .unavailable }
      return await RelayRequest.send(message, via: .default)
    }
    if WCSession.isSupported(), WCSession.default.activationState == .notActivated { WCSession.default.activate() }
    wake()
  }

  func retentionChanged(_ phone: Phone) {
    guard self.phone === phone else { return }
    wake()
  }

  @objc private func wake() {
    dirty = true
    guard !processing, let phone, let library = phone.library, UIApplication.shared.isProtectedDataAvailable else { return }
    processing = true
    retry?.cancel()
    Task {
      defer {
        processing = false
        if dirty { wake() }
      }
      dirty = false
      let link = WatchLink(connected: { self.hasCompanion }, reply: { receipt in
        let packet = try PropertyListEncoder().encode(receipt)
        WCSession.default.transferUserInfo([WristTransfer.receiptKey: packet])
      }, configure: { key, retention in
        let session = WCSession.default
        if session.applicationContext[WristTransfer.phoneKey] as? Data != key ||
            session.applicationContext[WristTransfer.retentionKey] as? Int != retention {
          try session.updateApplicationContext([WristTransfer.phoneKey: key, WristTransfer.retentionKey: retention])
        }
      })
      do {
        try await WatchInbox.local.drain(in: library, link: link) {
          await phone.refresh()
          phone.schedule()
        } invalid: {
          if phone.error == nil {
            phone.error = words("有一段手表录音未能接收，请在手表上查看。", "Couldn’t receive a recording. Check it on your watch.")
          }
        }
      } catch {
        retry = Task {
          do { try await Task.sleep(for: .seconds(60)) } catch { return }
          wake()
        }
      }
    }
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
    if state == .activated { Task { @MainActor in wake(); phone?.relay.refresh() } }
  }

  nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
    Task { @MainActor in
      phone?.relay.unavailable()
      wake()
      phone?.relay.refresh()
    }
  }
  nonisolated func sessionDidBecomeInactive(_ session: WCSession) {
    Task { @MainActor in phone?.relay.unavailable() }
  }
  nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor in
      if !hasCompanion { phone?.relay.unavailable() }
      else if session.isReachable { phone?.relay.refresh() }
      else { phone?.relay.disconnected() }
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessageData data: Data) {
    guard case let .changed(source) = RecordingRelay.read(data) else { return }
    Task { @MainActor in
      if hasCompanion { phone?.relay.changed(source) }
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessageData data: Data,
                           replyHandler: @escaping (Data) -> Void) {
    let question = RecordingRelay.read(data)
    Task { @MainActor in
      guard hasCompanion, session === WCSession.default, let phone else {
        replyHandler(RecordingRelay.unavailable.packet)
        return
      }
      replyHandler(phone.relay.answer(question).packet)
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    guard let data = userInfo[WristTransfer.inquiryKey] as? Data else { return }
    do {
      try WatchInbox.local.stageInquiry(data)
      Task { @MainActor in wake() }
    } catch { /* The watch retains the recording and its retry deadline. */ }
  }

  nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
    guard let metadata = file.metadata?[WristTransfer.fileKey] as? Data else { return }
    do {
      try WatchInbox.local.stage(file.fileURL, metadata: metadata)
      Task { @MainActor in wake() }
    } catch {
      // No success signal on staging failure. No raw file paths in diagnostics.
      Task { @MainActor in
        if let phone, phone.error == nil {
          phone.error = words("手表录音未存到 iPhone，请检查储存空间。", "Watch recording not saved. Check iPhone storage.")
        }
      }
    }
  }
}
