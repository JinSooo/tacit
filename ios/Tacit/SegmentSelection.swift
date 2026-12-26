import Foundation

struct SegmentOptions {
  let rows: [SpokenLine]
  let canRemoveAllRows: Bool
}

struct SegmentPreview {
  let owner: SegmentDestination
  let talk: UUID
  let first: UUID
  let last: UUID
  let rows: [SpokenLine]
  let copies: [String]
  let unverified: [String]
  let expires: Date
  let commit: SegmentCommit
}

extension Library {
  func segmentOptions(talk id: UUID) throws -> SegmentOptions {
    guard let binding = try PhoneBinding.load(vault) else { throw PhoneLinkError.notConnected }
    let owner = SegmentDestination(binding)
    guard try SegmentLedger.load(vault, owner).confirmed == nil else { throw LocalError.changed }
    let scene = try segmentScene(id, owner: owner)
    let rows = scene.roots.filter { $0.talkID == id }.map(\.line)
    guard !rows.isEmpty else { throw LocalError.changed }
    return SegmentOptions(rows: rows, canRemoveAllRows: rows.count < scene.roots.count)
  }

  func segmentSelection(talk id: UUID, from first: UUID, through last: UUID, owner: SegmentDestination)
    throws -> (SegmentScene, [SegmentRoot], DeviceBody) {
    try segmentBinding(owner)
    let scene = try segmentScene(id, owner: owner)
    let rows = scene.roots.filter { $0.talkID == id }
    guard let from = rows.firstIndex(where: { $0.id == first }),
          let through = rows.firstIndex(where: { $0.id == last }), from <= through,
          through - from + 1 < scene.roots.count else { throw LocalError.changed }
    let selected = Array(rows[from...through])
    let start = SegmentCapture.iso(scene.epoch, zoneOffset: TimeZone.current.secondsFromGMT(
      for: Date(timeIntervalSince1970: Double(scene.epoch) / 1_000_000)))
    let request: DeviceBody = [
      "op": .string(ULID.make(Date())), "scope": .string("own"), "date": .string(String(start.prefix(10))),
      "segment": .string(scene.origin), "start": .string(start), "members": .array(scene.roots.map { .string($0.root) }),
      "first": selected[0].anchor, "last": selected[selected.count - 1].anchor
    ]
    return (scene, selected, request)
  }

  func segmentOffer(_ op: String, owner: SegmentDestination) throws {
    try segmentBinding(owner)
    var state = try SegmentLedger.load(vault, owner)
    guard state.confirmed == nil, state.pending == nil else { throw LocalError.changed }
    state.offered = op
    try state.save(vault)
  }

  func segmentConfirm(_ preview: SegmentPreview) throws {
    let (_, selected, request) = try segmentSelection(talk: preview.talk, from: preview.first, through: preview.last,
                                                      owner: preview.owner)
    var original = preview.commit.request
    original["op"] = request["op"]
    let current = selected.map(\.line)
    guard original == request, current.count == preview.rows.count,
          zip(current, preview.rows).allSatisfy({
            $0.id == $1.id && TranscriptLineVersion.exact($0.effectiveText, $1.effectiveText)
          }), preview.expires > Date() else { throw LocalError.changed }
    var state = try SegmentLedger.load(vault, preview.owner)
    guard state.confirmed == nil, state.offered == preview.commit.op else { throw LocalError.changed }
    if let pending = state.pending {
      guard pending.op == preview.commit.op, pending.cut == preview.commit.cut,
            pending.ticket == preview.commit.planMac, pending.appliedSequence == nil else { throw LocalError.changed }
    }
    state.confirmed = preview.commit
    state.lastResult = nil
    try state.save(vault)
  }
}

extension PhoneChannel {
  func segmentPreview(_ library: Library, talk: UUID, first: UUID, last: UUID) async throws -> SegmentPreview {
    let owner = SegmentDestination(binding)
    let (scene, selected, request) = try await library.segmentSelection(talk: talk, from: first, through: last, owner: owner)
    guard let op = request["op"]?.stringValue else { throw LocalError.damaged }
    try await library.segmentOffer(op, owner: owner)
    let response = try await send("audio.cut.preview", ["v": .int(1), "request": .object(request)])
    guard response["op"] == .string(op), response["state"] == .string("preview"),
          let mac = response["planMac"]?.stringValue, segmentToken(mac),
          let expiry = response["expires"]?.intValue, let values = response["targets"]?.arrayValue,
          let copies = response["copies"]?.arrayValue, let names = response["devices"]?.objectValue,
          response["deleted_count"] == .int(Int64(selected.count)), values.count == selected.count
    else { throw PhoneLinkError.invalidReply }
    let cut = try SegmentSpan(response["cut"])
    guard try scene.targets(cut).map(\.root) == selected.map(\.root) else { throw PhoneLinkError.invalidReply }
    for root in selected {
      guard let target = values.first(where: { $0["root"] == .string(root.root) })?.objectValue
      else { throw PhoneLinkError.invalidReply }
      try root.verifyTarget(target, owner: owner, generation: scene.generation)
    }
    var linked: [String] = []
    var unverified: [String] = []
    for copy in copies {
      guard let target = copy["target"]?.stringValue, let role = copy["role"]?.stringValue,
            ["viewer", "backup", "unverified"].contains(role) else { throw PhoneLinkError.invalidReply }
      let name = names[target]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
      let label = name.flatMap { $0.isEmpty ? nil : $0 } ?? words("另一台设备", "Another device")
      if role == "unverified" { unverified.append(label) }
      else { linked.append(label) }
    }
    return SegmentPreview(owner: owner, talk: talk, first: first, last: last, rows: selected.map(\.line), copies: linked,
                          unverified: unverified, expires: Date(timeIntervalSince1970: Double(expiry) / 1000),
                          commit: SegmentCommit(op: op, request: request, planMac: mac, cut: cut))
  }

  // Available only before confirmation. A committed response never rolls back
  // or authorizes local cleanup without its dedicated delivery page.
  func segmentCancel(_ preview: SegmentPreview, library: Library) async throws {
    let owner = SegmentDestination(binding)
    guard owner == preview.owner, try SegmentLedger.load(vault, owner).confirmed?.op != preview.commit.op
    else { throw LocalError.changed }
    let reply = try await send("audio.cut.cancel", ["v": .int(1), "op": .string(preview.commit.op)])
    guard reply["op"] == .string(preview.commit.op), let phase = reply["state"]?.stringValue,
          ["cancelled", "expired"].contains(phase) else { throw PhoneLinkError.invalidReply }
    try await library.segmentAbort(preview.commit.op, outcome: phase, owner: owner, connection: owner)
  }
}
