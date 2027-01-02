import Foundation

typealias SegmentErasureHook = @Sendable (Vault, Set<UUID>) throws -> Void

struct SegmentCommit: Codable, Equatable {
  let op: String
  let request: DeviceBody
  let planMac: String
  let cut: SegmentSpan

  var wire: DeviceBody {
    ["v": .int(1), "request": .object(request), "planMac": .string(planMac), "cut": cut.wire]
  }
}

struct SegmentPreparation: Codable, Equatable {
  struct Root: Codable, Equatable {
    let id: UUID
    let root: String
    let manifest: String
  }

  let op: String
  let origin: String
  let epoch: Int64
  let generation: Int64
  let ticket: String
  let cut: SegmentSpan
  let roots: [Root]
  var appliedSequence: Int64?

  var proofs: DeviceJSON {
    .array(roots.map {
      .object(["root": .string($0.root), "generation": .int(generation),
               "manifest": .string($0.manifest), "proof": .string($0.manifest)])
    })
  }

  func verifyReceipt(_ entry: DeviceBody) throws {
    guard entry["op"] == .string(op), let values = entry["roots"]?.arrayValue, values.count == roots.count
    else { throw PhoneLinkError.invalidReply }
    var seen = Set<String>()
    for value in values {
      guard let root = value["root"]?.stringValue, seen.insert(root).inserted,
            let expected = roots.first(where: { $0.root == root }),
            value["origin"] == .string(origin), value["epoch"] == .string(String(epoch)),
            value["generation"] == .int(generation), value["proof"] == .string(expected.manifest),
            value["versions"] == .array([.string(root)]), value["fragments"] == .array([])
      else { throw PhoneLinkError.invalidReply }
    }
  }
}

struct SegmentLedger: Codable {
  let owner: SegmentDestination
  var ingested: [UUID: Data] = [:]
  var registered: [UUID: String] = [:]
  var generations: [String: Int64] = [:]
  var recorder: Int64 = 0
  var viewer: Int64 = 0
  var pending: SegmentPreparation?
  var offered: String?
  var confirmed: SegmentCommit?
  var lastResult: Result?

  struct Result: Codable {
    let op: String
    let outcome: String
  }

  static func load(_ vault: Vault, _ owner: SegmentDestination) throws -> Self {
    let state = try vault.load(Self.self, owner.key) ?? Self(owner: owner)
    guard state.owner == owner else { throw LocalError.damaged }
    return state
  }

  func save(_ vault: Vault) throws { try vault.put(self, owner.key) }

  // Consult while serving old text or PCM, and before ordinary edit, erase,
  // retention or upload paths touch the prepared roots. The journal survives a
  // relaunch and a same-hub re-pair. Only an authenticated decision releases it.
  static func lockedLines(_ vault: Vault) throws -> Set<UUID> {
    var ids = Set<UUID>()
    for key in try vault.keys("segment/device/") {
      let state = try vault.require(Self.self, key)
      if let pending = state.pending, pending.appliedSequence == nil {
        ids.formUnion(pending.roots.map(\.id))
      }
    }
    return ids
  }

  static func requireUnlocked(_ ids: Set<UUID>, vault: Vault) throws {
    guard try lockedLines(vault).isDisjoint(with: ids) else { throw LocalError.changed }
  }
}

extension Library {
  func segmentBinding(_ owner: SegmentDestination) throws {
    guard let binding = try PhoneBinding.load(vault), SegmentDestination(binding) == owner else { throw LocalError.changed }
  }

  func segmentScene(_ talkID: UUID, owner: SegmentDestination, requireRegistration: Bool = true,
                    now: Date = Date()) throws -> SegmentScene {
    let state = try SegmentLedger.load(vault, owner)
    let outbox = try PhoneLedger.load(vault, owner.hub)
    guard let talk = talks.first(where: { $0.id == talkID }), let first = talk.lines.first,
          let capture = try vault.load(SegmentCapture.self, SegmentCapture.key(first.id)), capture.valid
    else { throw LocalError.missing }

    let audioKeys = Set(try vault.keys("audio/"))
    var roots: [SegmentRoot] = []
    let groups = try talks.filter { group in
      guard let line = group.lines.first else { return false }
      return try vault.load(SegmentCapture.self, SegmentCapture.key(line.id))?.scene == capture.scene
    }
    for group in groups {
      guard group.isPrivate != true, group.lines.count == group.transcript.count,
            now.timeIntervalSince(group.end) > 600 else { throw LocalError.changed }
      for line in group.lines {
        guard line.canPlay, audioKeys.contains(line.audioKey), !line.failed,
              line.textCorrection == nil, line.speakerCorrection == nil,
              let evidence = try vault.load(SegmentCapture.self, SegmentCapture.key(line.id)),
              evidence.valid, evidence.scene == capture.scene, evidence.epoch == capture.epoch,
              let delivery = outbox.deliveries[line.id], delivery.confirmed, !delivery.rejected,
              delivery.root == line.recordID, delivery.revision == delivery.root,
              let fresh = line.upload(talk: group, device: owner.device, existing: nil, now: now),
              segmentSingleLine(fresh.wire["body"]?.stringValue), fresh.delivery.fingerprint == delivery.fingerprint,
              state.ingested[line.id] == delivery.fingerprint
        else { throw LocalError.changed }
        let root = SegmentRoot(line: line, talkID: group.id, capture: evidence)
        if requireRegistration, state.registered[root.id] != root.manifest { throw LocalError.changed }
        roots.append(root)
      }
    }
    // A raw take from the same capture session can still contribute new lines.
    let sessions = Set(groups.map(\.session))
    for key in try vault.keys("take/") {
      let take = try vault.require(Take.self, key)
      if sessions.contains(take.session) { throw LocalError.changed }
    }
    roots.sort { $0.span.from < $1.span.from }
    guard roots.count > 1, Set(roots.map(\.root)).count == roots.count,
          zip(roots, roots.dropFirst()).allSatisfy({ $0.span.until <= $1.span.from })
    else { throw LocalError.changed }
    return SegmentScene(roots: roots, generation: state.generations[capture.origin, default: 0])
  }

  func segmentRegistrations(_ owner: SegmentDestination) throws -> [SegmentRoot] {
    try segmentBinding(owner)
    let state = try SegmentLedger.load(vault, owner)
    var seen = Set<UUID>()
    var roots: [SegmentRoot] = []
    for talk in talks {
      guard let first = talk.lines.first, let capture = try vault.load(SegmentCapture.self, SegmentCapture.key(first.id)),
            seen.insert(capture.scene).inserted, state.generations[capture.origin, default: 0] == 0,
            let scene = try? segmentScene(talk.id, owner: owner, requireRegistration: false) else { continue }
      roots += scene.roots.filter { state.registered[$0.id] != $0.manifest }
    }
    return roots
  }

  func segmentRegistered(_ root: SegmentRoot, owner: SegmentDestination) throws {
    try segmentBinding(owner)
    guard let scene = try? segmentScene(root.talkID, owner: owner, requireRegistration: false),
          scene.generation == 0, scene.roots.contains(where: { $0.id == root.id && $0.manifest == root.manifest })
    else { return }
    var state = try SegmentLedger.load(vault, owner)
    state.registered[root.id] = root.manifest
    try state.save(vault)
    touch()
  }

  func segmentPrepare(_ decision: DeviceBody, owner: SegmentDestination) throws -> SegmentPreparation {
    try segmentBinding(owner)
    guard decision["state"] == .string("preview"), let op = decision["op"]?.stringValue,
          segmentULID(op), let tasks = decision["prepare"]?.arrayValue, let first = tasks.first,
          let origin = first["origin"]?.stringValue, let ticket = first["ticket"]?.stringValue,
          let root = first["root"]?.stringValue, segmentToken(ticket),
          let group = talks.first(where: { $0.lines.contains(where: { $0.recordID == root }) }) else {
      throw PhoneLinkError.invalidReply
    }
    let state = try SegmentLedger.load(vault, owner)
    let scene = try segmentScene(group.id, owner: owner)
    let cut = try SegmentSpan(first["cut"])
    let selected = try scene.targets(cut)
    guard scene.origin == origin, tasks.count == selected.count else { throw PhoneLinkError.invalidReply }
    let roots = try selected.map { item in
      guard let task = tasks.first(where: { $0["root"] == .string(item.root) })?.objectValue,
            task["ticket"] == .string(ticket), task["origin"] == .string(origin),
            task["epoch"] == .string(String(scene.epoch)), task["cut"] == cut.wire, task["keep"] == .array([])
      else { throw PhoneLinkError.invalidReply }
      try item.verifyTarget(task, owner: owner, generation: scene.generation)
      let audio = try vault.require(PCM.self, item.line.audioKey)
      guard audio.bytes.count == item.capture.frames * 2, SegmentCapture.digest(audio) == item.capture.audioDigest
      else { throw LocalError.damaged }
      return SegmentPreparation.Root(id: item.id, root: item.root, manifest: item.manifest)
    }
    let prepared = SegmentPreparation(op: op, origin: origin, epoch: scene.epoch, generation: scene.generation,
                                      ticket: ticket, cut: cut, roots: roots)
    guard state.pending == nil || state.pending == prepared else { throw LocalError.changed }
    var updated = state
    updated.pending = prepared
    try updated.save(vault)
    if state.pending == nil { touch() }
    return prepared
  }

  func segmentApply(_ entry: DeviceBody, seq: Int64, owner: SegmentDestination, connection: SegmentDestination,
                    erase: SegmentErasureHook) throws {
    try segmentBinding(connection)
    var state = try SegmentLedger.load(vault, owner)
    guard entry["target"] == .string(owner.device), entry["role"] == .string("recorder"),
          entry["seq"] == .int(seq), var prepared = state.pending else { throw LocalError.changed }
    try prepared.verifyReceipt(entry)
    if prepared.appliedSequence == seq {
      try vault.checkpoint()
      return
    }
    guard prepared.appliedSequence == nil, state.recorder + 1 == seq,
          state.generations[prepared.origin, default: 0] == prepared.generation else { throw LocalError.changed }

    let ids = Set(prepared.roots.map(\.id))
    let rootIDs = Dictionary(uniqueKeysWithValues: prepared.roots.map { ($0.id, $0.root) })
    var updatedTalks: [Conversation] = []
    var removedTalkKeys: [String] = []
    var affected = Set<UUID>()
    var retained: [Conversation] = []
    var handoffs = WatchContinuation.Removal()
    for var talk in talks {
      guard talk.lines.contains(where: { ids.contains($0.id) }) else {
        updatedTalks.append(talk)
        continue
      }
      affected.insert(talk.id)
      if let first = talk.lines.first, ids.contains(first.id) { handoffs.lostHeads.insert(talk.id) }
      // Retain each contiguous group independently. Keep the leftmost surviving
      // group's local identity and drop the affected scene's aliases and voice cache.
      var groups: [[SpokenLine]] = [[]]
      for line in talk.lines {
        if let expected = rootIDs[line.id] {
          guard line.recordID == expected else { throw LocalError.changed }
          if groups.last?.isEmpty == false { groups.append([]) }
        } else {
          groups[groups.count - 1].append(line)
        }
      }
      groups.removeAll(where: \.isEmpty)
      if groups.isEmpty {
        removedTalkKeys.append(talk.key)
        continue
      }
      let wasAdmitted = talk.admitted
      talk.lines = groups[0]
      talk.speakerNames = nil
      talk.remembered = nil
      talk.localAliasRevisions = nil
      talk.activityDescription = nil
      talk.recheckAfterCut()
      retained.append(talk)
      for lines in groups.dropFirst() {
        var remaining = Conversation(id: UUID(), session: talk.session, lines: lines, admitted: wasAdmitted,
                                     isPrivate: talk.isPrivate, excludedFromSummary: talk.excludedFromSummary, pinned: talk.pinned)
        remaining.recheckAfterCut()
        retained.append(remaining)
      }
      updatedTalks += retained.suffix(groups.count)
    }

    prepared.appliedSequence = seq
    state.pending = prepared
    state.generations[prepared.origin] = prepared.generation + 1
    for id in ids {
      state.ingested.removeValue(forKey: id)
      state.registered.removeValue(forKey: id)
    }
    try withSwitchRemoval(handoffs) { _ in
      try segmentBinding(connection)
      try vault.intelligenceErase(affected)
      try erase(vault, ids)
      try PhoneLedger.erased(ids, vault: vault, except: owner.hub)
      for id in ids {
        try vault.remove("audio/\(id)")
        try vault.remove(SegmentCapture.key(id))
      }
      for key in removedTalkKeys { try vault.remove(key) }
      for talk in retained { try vault.put(talk, talk.key) }
      try state.save(vault)
    }
    talks = updatedTalks
    try vault.checkpoint()
  }

  func segmentAbort(_ op: String, outcome: String, owner: SegmentDestination, connection: SegmentDestination) throws {
    try segmentBinding(connection)
    var state = try SegmentLedger.load(vault, owner)
    if state.pending?.op == op {
      guard state.pending?.appliedSequence == nil else { throw LocalError.changed }
      state.pending = nil
      touch()
    }
    if state.offered == op { state.offered = nil }
    if state.confirmed?.op == op {
      state.confirmed = nil
      state.lastResult = .init(op: op, outcome: outcome)
    }
    try state.save(vault)
  }

  func segmentAcknowledge(_ op: String, seq: Int64, role: String, owner: SegmentDestination,
                          connection: SegmentDestination) throws {
    try segmentBinding(connection)
    var state = try SegmentLedger.load(vault, owner)
    if role == "recorder" {
      guard state.recorder + 1 == seq, state.pending?.op == op, state.pending?.appliedSequence == seq
      else { throw LocalError.changed }
      state.recorder = seq
      state.pending = nil
      if state.offered == op { state.offered = nil }
      if state.confirmed?.op == op {
        state.confirmed = nil
        state.lastResult = .init(op: op, outcome: "cleaned")
      }
    } else {
      guard role == "viewer", state.viewer + 1 == seq else { throw LocalError.changed }
      state.viewer = seq
    }
    try state.save(vault)
  }
}

func segmentULID(_ value: String) -> Bool {
  value.utf8.count == 26 && value.allSatisfy { ULID.alphabet.contains($0) }
}

func segmentToken(_ value: String) -> Bool {
  value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}
