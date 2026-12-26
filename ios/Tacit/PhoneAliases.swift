import Foundation

// Each iPhone utterance is sent as one numbered line. Names remain scoped to
// this conversation. The per-computer ledger stores revisions, never names.
struct PhoneAlias {
  var record: String
  var number: Int
  var revision: String
  var name: String?

  init(_ row: DeviceBody) throws {
    guard let record = row["record_id"]?.stringValue, segmentULID(record),
          row["line_index"] == .int(0),
          let participant = row["participant"]?.stringValue,
          let number = Int(participant), number > 0, String(number) == participant,
          let revision = row["alias_revision"]?.stringValue, segmentULID(revision),
          let raw = row["name"] else { throw PhoneLinkError.invalidReply }
    if raw != .null {
      guard let value = raw.stringValue, !value.isEmpty, TranscriptEdit.validName(value) == value
      else { throw PhoneLinkError.invalidReply }
      name = value
    }
    self.record = record
    self.number = number
    self.revision = revision
  }
}

struct PhoneAliasWrite {
  let key: String
  let revision: String
  let talk: UUID
  let participant: String
  let number: Int
  let wire: DeviceBody
}

extension Conversation {
  func aliasKey(_ number: Int) -> String { "\(id.uuidString)/\(number)" }

  // If a local name has not made it to the computer, preserve the edit. The
  // incoming revision becomes the expected version for the next attempt.
  mutating func receiveAlias(_ change: PhoneAlias, line: SpokenLine, ledger: inout PhoneLedger) -> Bool {
    guard isPrivate != true, line.recordID == change.record,
          case .numbered(let participant, let number) = effectiveSpeaker(for: line),
          number == change.number else { return false }
    let key = aliasKey(number)
    let local = localAliasRevisions?[participant]
    let pending = local != nil && local != ledger.aliasVersions?[key]
    ledger.aliasVersions = (ledger.aliasVersions ?? [:]).merging([key: change.revision]) { _, new in new }
    ledger.blockedAliases?[key] = nil
    guard !pending || local == change.revision else { return false }
    var names = speakerNames ?? [:]
    names[participant] = change.name
    speakerNames = names.isEmpty ? nil : names
    localAliasRevisions?[participant] = nil
    return true
  }

  func summaryAliases(_ ledger: PhoneLedger) -> DeviceBody? {
    var versions = DeviceBody()
    for line in transcript {
      guard case .numbered(let participant, let number) = effectiveSpeaker(for: line) else { continue }
      let confirmed = ledger.aliasVersions?[aliasKey(number)]
      if let edit = localAliasRevisions?[participant], edit != confirmed { return nil }
      if speakerNames?[participant] != nil && confirmed == nil { return nil }
      if let confirmed { versions[line.recordID] = .array([.string(confirmed)]) }
    }
    return versions
  }
}

extension Library {
  func pendingAliases(for binding: PhoneBinding) throws -> [PhoneAliasWrite] {
    let ledger = try PhoneLedger.load(vault, binding.hub)
    var writes = [PhoneAliasWrite]()
    var visited = Set<String>()
    for talk in try unlockedTalks() where talk.isPrivate != true && talk.localAliasRevisions?.isEmpty == false {
      for line in talk.transcript {
        guard case .numbered(let participant, let number) = talk.effectiveSpeaker(for: line),
              let edit = talk.localAliasRevisions?[participant],
              let sent = ledger.deliveries[line.id], sent.confirmed, !sent.rejected else { continue }
        let key = talk.aliasKey(number)
        let expected = ledger.aliasVersions?[key]
        guard expected != edit, ledger.blockedAliases?[key] != edit, visited.insert(key).inserted else { continue }
        let wire: DeviceBody = [
          "v": .int(1), "record_id": .string(sent.root), "revision_id": .string(sent.revision),
          "line_index": .int(0), "alias_revision": .string(edit),
          "expected_alias_revision": expected.map(DeviceJSON.string) ?? .null,
          "name": .string(talk.speakerNames?[participant] ?? "")
        ]
        writes.append(.init(key: key, revision: edit, talk: talk.id, participant: participant, number: number, wire: wire))
        if writes.count == 20 { return writes }
      }
    }
    return writes
  }

  func finishAlias(_ write: PhoneAliasWrite, reply: DeviceBody?, binding: PhoneBinding) throws {
    guard binding.matches(try PhoneBinding.load(vault)) else { throw LocalError.changed }
    guard talks.contains(where: { $0.id == write.talk && $0.localAliasRevisions?[write.participant] != nil }) else { return }
    var ledger = try PhoneLedger.load(vault, binding.hub)
    if let reply {
      guard reply["alias_revision"] == .string(write.revision),
            reply["participant"] == .string(String(write.number)),
            reply["name"] == (write.wire["name"] == .string("") ? DeviceJSON.null : write.wire["name"])
      else { throw PhoneLinkError.invalidReply }
      ledger.aliasVersions = (ledger.aliasVersions ?? [:]).merging([write.key: write.revision]) { _, new in new }
      ledger.blockedAliases?[write.key] = nil
    } else {
      ledger.blockedAliases = (ledger.blockedAliases ?? [:]).merging([write.key: write.revision]) { _, new in new }
    }
    try vault.put(ledger, PhoneLedger.key(binding.hub))
  }
}

extension PhoneChannel {
  func sendAliases(_ library: Library) async throws {
    for write in try await library.pendingAliases(for: binding) {
      let reply: DeviceBody?
      do { reply = try await send("conversation.alias.set", write.wire) }
      catch DeviceClientError.operationError(_, let status, _) where [400, 403, 409].contains(status) {
        // Refused names stay local. A stale line or denied name must not
        // disable timeline viewing or stop unrelated text deliveries.
        reply = nil
      }
      try await library.finishAlias(write, reply: reply, binding: binding)
    }
  }
}
