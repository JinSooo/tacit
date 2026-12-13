#if SEGMENT_DELETE_PREVIEW
import AudioStore
import CollectorCore
import Foundation

/// Anything on screen that still holds an old version: playing audio, an open
/// line or name draft, a share preview. Owners register while they exist.
@MainActor final class SegmentCutWithdrawal {
  enum Kind: String, Sendable { case playback, draft, share }

  final class Hold {
    fileprivate let id = UUID()
    fileprivate weak var owner: SegmentCutWithdrawal?
    fileprivate init(owner: SegmentCutWithdrawal) { self.owner = owner }
    @MainActor func cancel() { owner?.holds[id] = nil }
  }

  private struct Entry {
    let kind: Kind
    let roots: Set<String>
    let origins: Set<String>
    let withdraw: @MainActor () -> Void
  }

  static let shared = SegmentCutWithdrawal()
  private var holds: [UUID: Entry] = [:]

  var count: Int { holds.count }

  func hold(_ kind: Kind, roots: Set<String>, origins: Set<String> = [], withdraw: @escaping @MainActor () -> Void) -> Hold {
    let hold = Hold(owner: self)
    holds[hold.id] = Entry(kind: kind, roots: roots, origins: origins, withdraw: withdraw)
    return hold
  }

  /// Calls every matching owner. Holds stay registered until their owner goes away,
  /// because a new playback of a fenced recording is refused by storage anyway.
  @discardableResult
  func withdraw(_ kinds: Set<Kind> = [.playback, .draft, .share], roots: Set<String> = [], origins: Set<String> = [],
                all: Bool = false) -> [Kind] {
    let matched = holds.values.filter { entry in
      kinds.contains(entry.kind) && (all || !entry.roots.isDisjoint(with: roots) || !entry.origins.isDisjoint(with: origins))
    }
    for entry in matched { entry.withdraw() }
    return matched.map(\.kind)
  }

  /// Storage barriers run on a background queue and should not return before the owners
  /// have stopped. A main thread that is itself waiting for audio work gets a bounded wait:
  /// storage is already fenced, so a late stop can only end audio that was already decoded.
  nonisolated static func synchronously(_ work: @escaping @MainActor () -> Void) {
    if Thread.isMainThread { MainActor.assumeIsolated(work); return }
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.main.async {
      MainActor.assumeIsolated(work)
      done.signal()
    }
    _ = done.wait(timeout: .now() + 2)
  }
}

/// docs/contracts.md 6.14 and 6.15 on this Mac: recorder preparation and replacement,
/// viewer withdrawal. Requests carry `capability: "audio_cut_v1"`; nothing runs in a
/// release build because this file is compiled only with SEGMENT_DELETE_PREVIEW.
final class SegmentCutSync: @unchecked Sendable {
  struct Link: Sendable {
    let device: String
    let hub: String
    /// Returns the reply body. A refusal throws `Refusal` with the hub's error code.
    let send: @Sendable (String, [String: DeviceJSON]) async throws -> Data
  }
  struct Refusal: Error, Equatable {
    let status: Int
    let code: String?
  }
  struct Dependencies: Sendable {
    var link: @Sendable () async -> Link?
    var store: @Sendable () -> AudioStore?
    /// Drops queued uploads of these record versions.
    var withdrawUploads: @Sendable (Set<String>) throws -> Void
    /// Clears the viewer cache and widget snapshot. Drafts, playback and share are withdrawn first.
    var withdrawViewer: @Sendable () async throws -> Void
    /// After a recording's text is replaced: read caches of the old version.
    var installed: @Sendable (_ root: String) -> Void = { _ in }
    var stateFile: URL
    var preparationFailed: @Sendable (String) -> Void = { fputs("segment cut preparation failed: \($0)\n", stderr) }
  }

  private let deps: Dependencies
  private let queue = DispatchQueue(label: "tacit.segment-cut", qos: .utility)
  private let lock = NSLock()
  private var running = false
  private var reportedPrepared: Set<String> = []

  init(_ deps: Dependencies) { self.deps = deps }

  // MARK: Barriers

  /// Startup and every resolve use the same barriers. Drain stops playback of the
  /// recording before files change. Install withdraws drafts, share previews and
  /// playback of the replaced root, then hands storage the committed fragments.
  static func barriers(_ storage: AudioStore, installed: @escaping @Sendable (String) -> Void = { _ in }) -> SegmentCutBarriers {
    SegmentCutBarriers(drain: { origin in
      SegmentCutWithdrawal.synchronously { SegmentCutWithdrawal.shared.withdraw([.playback], origins: [origin]) }
    }, install: { progress in
      guard let commit = try storage.segmentCutCommit(progress.opID, origin: progress.originID) else {
        throw SegmentCutError.blocked
      }
      SegmentCutWithdrawal.synchronously {
        SegmentCutWithdrawal.shared.withdraw(roots: [commit.root, progress.originID], origins: [progress.originID])
      }
      installed(commit.root)
      return commit.references
    }, acknowledge: { _ in
      // The hub hears "cleaned" after this returns. A lost reply is resent from the receipt.
    })
  }

  /// Startup, before scans, uploads, playback or sharing use this storage. Only
  /// decisions already on disk are applied; unknown ones stay fenced until a pull.
  @discardableResult
  static func recover(_ storage: AudioStore, installed: @escaping @Sendable (String) -> Void = { _ in }) -> [SegmentProgress] {
    (try? storage.recoverSegmentCuts(decide: { _ in .unknown }, barriers: barriers(storage, installed: installed))) ?? []
  }

  // MARK: Polling

  /// Recovery must precede the first pass. A new installation may acquire its first store later.
  @discardableResult
  func startPolling(interval: @escaping @Sendable () async -> Duration) -> Task<Void, Never> {
    if let store = deps.store() { Self.recover(store, installed: deps.installed) }
    return Task.detached(priority: .utility) { [self] in
      while !Task.isCancelled {
        await tick()
        try? await Task.sleep(for: await interval())
      }
    }
  }

  /// One pass over both roles. Overlapping calls return at once.
  func tick() async {
    guard lock.withLock({ () -> Bool in
      if running { return false }
      running = true
      return true
    }) else { return }
    defer { lock.withLock { running = false } }
    guard let link = await deps.link() else { return }
    if let store = deps.store() { await recorder(link, store) }
    await viewer(link)
  }

  private func storage<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result(catching: work)) }
    }
  }

  private func pull(_ link: Link, role: String, after: Int64, pending: String? = nil) async throws -> (SegmentDeleteSync, [String: DeviceJSON]) {
    var body: [String: DeviceJSON] = ["v": .int(1), "capability": .string("audio_cut_v1"), "role": .string(role),
                                      "after": .int(after)]
    if let pending { body["pending"] = .string(pending) }
    let data = try await link.send("audio.cut.pull", body)
    let raw = try JSONDecoder().decode([String: DeviceJSON].self, from: data)
    return (try JSONDecoder().decode(SegmentDeleteSync.self, from: data), raw)
  }

  @discardableResult
  private func progress(_ link: Link, role: String, _ fields: [String: DeviceJSON]) async throws -> String? {
    var body = fields
    body["v"] = .int(1)
    body["capability"] = .string("audio_cut_v1")
    body["role"] = .string(role)
    let data = try await link.send("audio.cut.progress", body)
    return try JSONDecoder().decode([String: DeviceJSON].self, from: data)["phase"]?.stringValue
  }

  // MARK: Recorder

  private func recorder(_ link: Link, _ store: AudioStore) async {
    var cursor = cursors(link).recorder
    let local = (try? await storage { try store.pendingSegmentCuts() }) ?? []
    for item in local where item.progress.hub == link.hub && item.progress.seq == nil {
      guard let (page, raw) = try? await pull(link, role: "recorder", after: cursor, pending: item.progress.opID) else { continue }
      cursor = await handle(page, raw: raw, link: link, store: store, cursor: cursor)
    }
    for _ in 0..<20 {
      guard let (page, raw) = try? await pull(link, role: "recorder", after: cursor) else { return }
      let next = await handle(page, raw: raw, link: link, store: store, cursor: cursor)
      guard next > cursor, page.head > next else { break }
      cursor = next
    }
  }

  /// Returns the new cursor: the last contiguous sequence that this Mac reported cleaned.
  private func handle(_ page: SegmentDeleteSync, raw: [String: DeviceJSON], link: Link, store: AudioStore,
                      cursor: Int64) async -> Int64 {
    if let decision = page.decision { await decide(decision, link: link, store: store) }
    guard let entry = page.entry, entry.seq == cursor + 1, entry.target == link.device, entry.role == "recorder" else { return cursor }
    let phase = raw["entry"]?.objectValue?["phase"]?.stringValue ?? "pending"
    guard await apply(entry, phase: phase, link: link, store: store) else { return cursor }
    saveCursor(link, recorder: entry.seq)
    return entry.seq
  }

  private func decide(_ decision: SegmentDeleteSync.Preparation, link: Link, store: AudioStore) async {
    switch decision.state {
    case "cancelled", "expired":
      // Only an authenticated terminal state releases a local lock.
      _ = try? await storage {
        for item in try store.pendingSegmentCuts() where item.progress.opID == decision.op && item.progress.seq == nil {
          _ = try store.resolveSegmentCut(item.progress, decision: .aborted, for: item.meta, barriers: Self.barriers(store))
        }
      }
    case "preview":
      guard let task = decision.prepare.first, !lock.withLock({ reportedPrepared.contains(decision.op) }) else { return }
      do {
        let device = link.device, hub = link.hub
        let (prepared, mapping) = try await storage { () throws -> (SegmentProgress, SegmentMapping) in
          guard let meta = try store.segmentCutRecording(origin: task.origin) else { throw SegmentCutError.needsReview }
          let mapping = try store.segmentMapping(for: meta)
          let plan = try decision.plan(hub: hub, device: device, mapping: mapping)
          return (try store.prepareSegmentCut(plan, for: meta, barriers: Self.barriers(store)), mapping)
        }
        guard prepared.phase == .prepared, let manifest = prepared.manifestVersion else { return }
        try await progress(link, role: "recorder", [
          "op": .string(decision.op), "phase": .string("prepared"), "ticket": .string(task.ticket),
          "proofs": .array([.object(["root": .string(task.root), "manifest": .string(task.manifest),
                                     "generation": .int(Int64(mapping.generation)),
                                     "proof": .string(SegmentDeleteSync.Entry.proof(manifest))])]),
        ])
        lock.withLock { _ = reportedPrepared.insert(decision.op) }
      } catch {
        // 6.14 has no error receipt before commit. Keep retrying, without logging identifiers or server text.
        let category: String
        switch error {
        case SegmentCutError.conflict: category = "conflict"
        case let refusal as Refusal where refusal.status == 409: category = "conflict"
        default: category = Self.code(error)
        }
        deps.preparationFailed(category)
      }
    default: break
    }
  }

  private func apply(_ entry: SegmentDeleteSync.Entry, phase start: String, link: Link, store: AudioStore) async -> Bool {
    var phase = start
    func report(_ next: String, error: String? = nil) async throws {
      var fields: [String: DeviceJSON] = ["op": .string(entry.op), "seq": .int(entry.seq), "receipt": .string(entry.receipt),
                                          "phase": .string(error == nil ? next : phase)]
      if let error { fields["error_code"] = .string(error) }
      let confirmed = try await progress(link, role: "recorder", fields)
      if error == nil { phase = confirmed ?? next }
    }
    guard let row = entry.roots?.first, entry.roots?.count == 1 else {
      try? await report(phase, error: "needs_review")
      return false
    }
    do {
      let device = link.device, hub = link.hub
      let local = try await storage { () throws -> (AudioMetadata, SegmentProgress, Bool)? in
        if let item = try store.pendingSegmentCuts().first(where: { $0.progress.opID == entry.op }) {
          return (item.meta, item.progress, false)
        }
        guard let meta = try store.segmentCutRecording(origin: row.origin),
              let receipt = try store.segmentCutReceipt(entry.op, for: meta), receipt.phase == .acked else { return nil }
        return (meta, receipt, true)
      }
      guard let (meta, prepared, finished) = local else {
        try? await report(phase, error: "needs_review")
        return false
      }
      if !finished {
        let root = meta.saved_transcript_id ?? meta.id
        let (decision, references) = try entry.commit(device: device, hub: hub, root: root, prepared: prepared)
        try await storage {
          try store.saveSegmentCutCommit(.init(root: root, references: references), opID: entry.op, origin: meta.id)
        }
        if phase == "pending" { try await report("blocked") }
        guard entry.target == device, entry.roots?.allSatisfy({ $0.versions.contains($0.root) }) == true else {
          throw SegmentCutError.conflict
        }
        try deps.withdrawUploads(Set(entry.roots?.flatMap(\.versions) ?? []))
        let installed = deps.installed
        let done = try await storage {
          try store.resolveSegmentCut(prepared, decision: decision, for: meta, barriers: Self.barriers(store, installed: installed))
        }
        guard done.phase == .acked else { return false }
        try? await storage { try store.removeSegmentCutCommit(entry.op, origin: meta.id) }
      } else if phase == "pending" {
        try await report("blocked")
      }
      if phase == "blocked" { try await report("switched") }
      if phase == "switched" { try await report("cleaned") }
      return phase == "cleaned"
    } catch let refusal as Refusal {
      _ = refusal
      return false
    } catch {
      try? await report(phase, error: Self.code(error))
      return false
    }
  }

  static func code(_ error: Error) -> String {
    switch error {
    case SegmentCutError.insufficientSpace, SegmentCutError.damaged: "storage"
    case AudioError.busy, SegmentCutError.blocked: "busy"
    case is CocoaError, is POSIXError: "storage"
    default: "needs_review"
    }
  }

  // MARK: Viewer

  private func viewer(_ link: Link) async {
    var cursor = cursors(link).viewer
    for _ in 0..<20 {
      guard let (page, raw) = try? await pull(link, role: "viewer", after: cursor) else { return }
      guard let entry = page.entry, entry.seq == cursor + 1 else { return }
      // Viewers receive a reset page only: no roots, proofs or text.
      guard entry.role == "viewer", entry.target == link.device, entry.reset == true, entry.roots == nil else { return }
      var phase = raw["entry"]?.objectValue?["phase"]?.stringValue ?? "pending"
      do {
        func report(_ next: String) async throws {
          phase = try await progress(link, role: "viewer", ["op": .string(entry.op), "seq": .int(entry.seq),
                                                            "receipt": .string(entry.receipt), "phase": .string(next)]) ?? next
        }
        if phase == "pending" { try await report("blocked") }
        if phase == "blocked" {
          try await deps.withdrawViewer()
          try await report("switched")
        }
        if phase == "switched" { try await report("cleaned") }
      } catch {
        if !(error is Refusal) {
          _ = try? await progress(link, role: "viewer", ["op": .string(entry.op), "seq": .int(entry.seq),
            "receipt": .string(entry.receipt), "phase": .string(phase), "error_code": .string(Self.code(error))])
        }
        return
      }
      guard phase == "cleaned" else { return }
      saveCursor(link, viewer: entry.seq)
      cursor = entry.seq
      guard page.head > cursor else { return }
    }
  }

  // MARK: Cursors

  private struct Cursor: Codable { var recorder: Int64 = 0; var viewer: Int64 = 0 }

  private func cursorKey(_ link: Link) -> String { link.hub + "|" + link.device }

  private func cursors(_ link: Link) -> Cursor {
    lock.withLock {
      guard let data = try? Data(contentsOf: deps.stateFile),
            let all = try? JSONDecoder().decode([String: Cursor].self, from: data) else { return Cursor() }
      return all[cursorKey(link)] ?? Cursor()
    }
  }

  private func saveCursor(_ link: Link, recorder: Int64? = nil, viewer: Int64? = nil) {
    lock.withLock {
      var all = (try? Data(contentsOf: deps.stateFile)).flatMap { try? JSONDecoder().decode([String: Cursor].self, from: $0) } ?? [:]
      var cursor = all[cursorKey(link)] ?? Cursor()
      if let recorder { cursor.recorder = max(cursor.recorder, recorder) }
      if let viewer { cursor.viewer = max(cursor.viewer, viewer) }
      all[cursorKey(link)] = cursor
      if let data = try? JSONEncoder().encode(all) { try? PrivateFile.write(data, to: deps.stateFile) }
    }
  }
}
#endif
