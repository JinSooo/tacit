import Foundation

struct PhoneChanges {
  var next: Int64
  var more: Bool
  var rows: [DeviceBody]

  init(_ response: DeviceBody, cursor: Int64) throws {
    guard let next = response["cursor"]?.intValue, let more = response["more"]?.boolValue,
          let rows = response["changes"]?.arrayValue, next >= cursor,
          next > cursor || (rows.isEmpty && !more) else { throw PhoneLinkError.invalidReply }
    var last = cursor
    var verified: [DeviceBody] = []
    for row in rows {
      guard let value = row.objectValue, let seq = value["seq"]?.intValue, seq > last && seq <= next,
            let kind = value["kind"]?.stringValue else { throw PhoneLinkError.invalidReply }
      switch kind {
      case "delete", "summary_exclusion":
        guard value["id"]?.stringValue?.isEmpty == false else { throw PhoneLinkError.invalidReply }
      case "participant_alias": _ = try PhoneAlias(value)
      case "correction":
        guard let record = value["record"]?.objectValue, record["corrects"]?.stringValue?.isEmpty == false,
              record["id"]?.stringValue?.isEmpty == false, record["body"]?.stringValue != nil,
              record["id"] != record["corrects"] else { throw PhoneLinkError.invalidReply }
      default: throw PhoneLinkError.unsupported
      }
      last = seq
      verified.append(value)
    }
    self.next = next
    self.more = more
    self.rows = verified
  }

  // deviceChanges reports the immediate parent of a correction and only
  // the withdrawn ID on a delete. Parents can be on an acknowledged page.
  func grouped(by ledger: PhoneLedger) throws -> [String: [DeviceBody]] {
    var parents: [String: String] = [:]
    for receipt in ledger.deliveries.values {
      if receipt.revision != receipt.root { parents[receipt.revision] = receipt.root }
      if let outstanding = receipt.outstanding { parents[outstanding.id] = receipt.root }
      for revision in receipt.revisions ?? [] { parents[revision] = receipt.root }
    }
    for row in rows {
      if let record = row["record"], let id = record["id"]?.stringValue, let parent = record["corrects"]?.stringValue {
        parents[id] = parent
      }
    }
    var updates: [String: [DeviceBody]] = [:]
    for row in rows {
      guard var id = row["id"]?.stringValue ?? row["record_id"]?.stringValue ?? row["record"]?["corrects"]?.stringValue
      else { throw PhoneLinkError.invalidReply }
      var seen = Set<String>()
      while let parent = parents[id] {
        guard seen.insert(id).inserted else { throw PhoneLinkError.invalidReply }
        id = parent
      }
      updates[id, default: []].append(row)
    }
    return updates
  }
}

struct PhoneCleanup {
  var cutoff: Date?
  var refs: Set<String>
  var ack: DeviceBody

  init(_ response: DeviceBody) throws {
    guard let deletions = response["delete_conversations"]?.arrayValue else { throw PhoneLinkError.invalidReply }
    ack = ["deleted": .array(deletions)]
    if let date = response["purge_before"], date != .null {
      guard let raw = date.stringValue, let parsed = DeviceProtocol.parseRFC3339(raw), parsed <= Date().addingTimeInterval(300)
      else { throw PhoneLinkError.invalidReply }
      cutoff = parsed
      ack["purged_at"] = date
    }
    refs = try Set(deletions.map {
      guard let ref = $0.stringValue, !ref.isEmpty, ref.count <= 512 else { throw PhoneLinkError.invalidReply }
      return ref
    })
  }
}

extension Library {
  // The hub will stop sending this request after acknowledgement. Include
  // complete deliveries already on disk, without imposing a permanent
  // time filter on recordings which have never reached this phone.
  func apply(_ cleanup: PhoneCleanup, binding: PhoneBinding) async throws {
    guard try binding.matches(PhoneBinding.load(vault)) else { throw LocalError.changed }
    var plan: WatchCut?
    if let cutoff = cleanup.cutoff, watchInbox != nil {
      plan = try await prepareWatchCut(.since(.distantPast), through: cutoff, checkedAt: .now)
    }
    do {
      try Task.checkCancellation()
      // Long recordings release the actor while their retained parts are
      // being prepared. Pairing and an earlier cleanup may have changed.
      guard try binding.matches(PhoneBinding.load(vault)) else { throw LocalError.changed }
      if plan != nil { try watchInbox?.finishErasure(vault) }
      try commitCleanup(cleanup, plan: plan)
    } catch {
      if let plan { try abandonWatchCut(plan) }
      throw error
    }
    if let plan {
      try abandonWatchCut(plan)
      try watchInbox?.finishErasure(vault)
    }
    try vault.checkpoint()
  }

  private func commitCleanup(_ cleanup: PhoneCleanup, plan: WatchCut?) throws {
    var revised: [Conversation] = []
    var unpublished = Set<UUID>()
    let now = Date()
    try withSwitchRemoval { handoffs in
      if let plan, let watchInbox {
        let inbox = try eraseWatchInbox(watchInbox, since: .distantPast, plan: plan)
        revised.append(contentsOf: inbox.kept)
        handoffs.events.formUnion(inbox.interruptions)
      }
      for var talk in talks {
        var changed = false
        var retained = [SpokenLine]()
        for j in talk.lines.indices {
          let line = talk.lines[j]
          guard line.hasAudio, (cleanup.cutoff.map { line.start < $0 } ?? false) ||
            cleanup.refs.contains(line.syncReference) else { continue }
          try SegmentLedger.requireUnlocked([line.id], vault: vault)
          // Keep the same samples on both sides of import. A targeted
          // removal still erases the entire explicitly named recording.
          if let cutoff = cleanup.cutoff, line.end > cutoff, talk.watchRecording != nil,
             !cleanup.refs.contains(line.syncReference) {
            for slice in try WatchAudioSlice.retaining(line, outside: Date.distantPast..<cutoff, at: now, days: days) {
              try slice.save(vault)
              retained.append(slice.kept)
            }
          }
          try vault.remove(line.audioKey)
          talk.lines[j].hasAudio = false
          changed = true
        }
        if changed {
          let event = talk.watchInterruption
          let first = talk.lines.first?.id
          talk.removeExpiredClips(unpublished: &unpublished)
          if !retained.isEmpty {
            talk.lines.append(contentsOf: retained)
            talk.lines.sort { $0.start < $1.start }
          }
          handoffs.includeLoss(of: event, first: first, in: talk)
          talk.recheckAfterCut()
          if talk.lines.isEmpty { try vault.remove(talk.key); continue }
          try vault.put(talk, talk.key)
        }
        revised.append(talk)
      }
      try StorageLedger.forgetUnpublished(unpublished, in: vault)
      if let cutoff = cleanup.cutoff {
        for key in try vault.keys("take/") {
          let take = try vault.require(Take.self, key)
          pendingSwitch?.observe(take)
          guard take.start < cutoff else { continue }
          try handoffs.include(take, in: vault, pending: pendingSwitch)
          try vault.remove(key)
        }
      }
    }
    talks = revised
    if let cutoff = cleanup.cutoff { discardQueuedReminders(before: cutoff) }
  }

  func apply(_ changes: PhoneChanges, binding: PhoneBinding) throws {
    guard try PhoneBinding.load(vault)?.device == binding.device else { throw LocalError.changed }
    let key = PhoneLedger.key(binding.hub)
    var ledger = try PhoneLedger.load(vault, binding.hub)
    var revised: [Conversation] = []
    var affected = Set<UUID>()
    let updates = try changes.grouped(by: ledger)
    let removals = changes.rows.filter { $0["kind"] == .string("delete") }
    let deletes = Set(removals.compactMap { $0["id"]?.stringValue })
    let refs = Set(removals.filter { $0["source"] != .string("manual.correction") }.compactMap { $0["source_ref"]?.stringValue })
    var withdrawn = ledger.withdrawn ?? []
    withdrawn.formUnion(removals.filter { $0["source"] == .string("manual.correction") }.compactMap { $0["id"]?.stringValue })
    try withSwitchRemoval { handoffs in
      for var talk in talks {
        var changed = false
        for j in talk.lines.indices {
          var line = talk.lines[j]
          let targets = updates[line.recordID] ?? []
          let removed = deletes.contains(line.recordID) || (!refs.isEmpty && refs.contains(line.syncReference))
          guard removed || !targets.isEmpty else { continue }
          try SegmentLedger.requireUnlocked([line.id], vault: vault)
          if removed {
            try vault.remove(SegmentCapture.key(line.id))
            affected.insert(line.id)
            ledger.deliveries[line.id] = nil
            try vault.remove(line.audioKey)
            changed = true
            continue
          }
          if targets.contains(where: { $0["kind"] == .string("correction") || $0["kind"] == .string("delete") }) {
            let prior = ledger.deliveries[line.id]
            var versions = try PhoneVersions.load(vault, key, line: line, in: talk, receipt: prior)
            if let delivery = try versions.apply(targets, to: &line, in: talk, receipt: prior, withdrawn: &withdrawn) {
              try versions.save(vault, key, id: line.id)
              ledger.deliveries[line.id] = delivery
              talk.lines[j] = line
              changed = true
            }
          }
          for item in targets {
            if item["kind"] == .string("participant_alias") {
              if try talk.receiveAlias(PhoneAlias(item), line: line, ledger: &ledger) { changed = true }
            }
            if item["kind"] == .string("summary_exclusion") {
              if talk.excludedFromSummary != true {
                for index in talk.lines.indices { talk.lines[index].speechReading = nil }
              }
              talk.excludedFromSummary = true
              if var receipt = ledger.deliveries[line.id] {
                if receipt.revision == receipt.root && receipt.excluded && !receipt.rejected { receipt.confirmed = true }
                if receipt.original == nil && receipt.revision != receipt.root && !receipt.confirmed {
                  let previous = try PhoneVersions.load(vault, key, line: line, in: talk, receipt: receipt)
                  try previous.save(vault, key, id: line.id)
                  receipt.original = .init(zone: TimeZone.current.identifier, speaker: talk.originalSpeaker(for: line))
                }
                receipt.excluded = true
                receipt.protection = nil
                ledger.deliveries[line.id] = receipt
              }
              changed = true
            }
            if item["record"]?["sensitivity"] == .string("private") {
              talk.isPrivate = true
              changed = true
            }
          }
        }
        if changed {
          try vault.intelligenceErase([talk.id])
          if talk.lines.contains(where: { affected.contains($0.id) }) {
            handoffs.includeDeletion(in: talk, removing: affected)
            talk.activityDescription = nil
            talk.lines.removeAll { affected.contains($0.id) }
            talk.recheckAfterCut()
          }
          if talk.lines.isEmpty { try vault.remove(talk.key); continue }
          try vault.put(talk, talk.key)
        }
        revised.append(talk)
      }
      try StorageLedger.recordErasure(vault: vault, lineIDs: Array(affected))
      let messages = try eraseWeChat(wireIDs: deletes)
      for id in messages { ledger.deliveries[id] = nil }
      affected.formUnion(messages)
      try PhoneLedger.erased(affected, vault: vault, except: binding.hub)
      if !withdrawn.isEmpty { ledger.withdrawn = withdrawn }
      try vault.put(ledger, key)
    }
    talks = revised
    if !deletes.isEmpty { try vault.checkpoint() }
  }
}

private extension PhoneVersions {
  // Same order as the hub's newestCorrection, including independent siblings.
  func latest(except pending: String? = nil) -> String? {
    edits.lazy.filter { $0.key != pending }.max { lhs, rhs in
      if lhs.value.date == rhs.value.date { return lhs.key < rhs.key }
      return lhs.value.date < rhs.value.date
    }?.key
  }

  func version(_ id: String?, root: SpokenLine) -> SpokenLine {
    guard let id, let edit = edits[id] else { return root }
    var result = root
    result.textCorrection = edit.text
    result.speakerCorrection = edit.speaker
    return result
  }

  mutating func apply(_ rows: [DeviceBody], to line: inout SpokenLine, in talk: Conversation,
                      receipt: PhoneDelivery?, withdrawn: inout Set<String>) throws -> PhoneDelivery? {
    let root = original(line, in: talk, receipt: receipt)
    let pending = receipt.flatMap { !$0.confirmed && $0.revision != $0.root ? $0.revision : nil }
    let prior = latest(except: pending)
    let previous = version(prior, root: root)
    let attempted = version(pending, root: root)
    var outstanding = receipt?.outstanding
    var echoed = false
    var changed = false
    for row in rows {
      if row["kind"] == .string("delete"), let id = row["id"]?.stringValue {
        withdrawn.insert(id)
        if id == receipt?.revision || id == outstanding?.id { changed = true }
      }
      guard let record = row["record"], let id = record["id"]?.stringValue,
            let parent = record["corrects"]?.stringValue, let body = record["body"]?.stringValue else { continue }
      if id == pending { echoed = true }
      guard edits[id] == nil || id == pending else { continue }
      let extra = record["context"]?["extra"]
      let dependency = extra?["conversation_line_correction"] ?? extra?["conversation_speaker_correction"]
      let date = record["t_start"]?.stringValue.flatMap(DeviceProtocol.parseRFC3339) ?? Date()
      var edited = root
      edited.applyComputerText(RecordRedaction.string(body).text, in: talk)
      edits[id] = Edit(edited, parent: parent, expected: dependency?["expected_revision_id"]?.stringValue, date: date)
      changed = true
    }

    // A page can end between the parent deletion and the dependent deletes.
    // Forget all dependent text now and keep only IDs against stale deliveries.
    while true {
      let obsolete = edits.compactMap { id, edit in
        withdrawn.contains(id) || withdrawn.contains(edit.parent) || edit.expected.map(withdrawn.contains) == true ? id : nil
      }
      if obsolete.isEmpty { break }
      for id in obsolete { edits[id] = nil; withdrawn.insert(id) }
      changed = true
    }
    guard changed else { return nil }

    let active = latest(except: echoed ? nil : pending)
    if let pending, !echoed, !withdrawn.contains(pending) {
      if active == prior, var receipt {
        receipt.revisions = Set(edits.keys)
        return receipt
      }
      // Rebase only the unconfirmed local differences below. Never retry a
      // whole old payload that may still contain a withdrawn field.
      outstanding = .init(pending, line: attempted)
      edits[pending] = nil
    }
    let current = version(active, root: root)
    let resolved = echoed || pending.map(withdrawn.contains) == true
    let sent = resolved ? attempted : previous
    let matches = receipt?.fingerprint == line.syncFingerprint && (receipt?.confirmed == true || resolved)
    var keepText = !matches && !TranscriptLineVersion.exact(line.text, sent.text)
    var keepSpeaker = !matches && line.syncSpeaker != sent.syncSpeaker
    if let old = outstanding, withdrawn.contains(old.id) || edits[old.id] != nil {
      let local = PhoneDelivery.Attempt(old.id, line: line)
      keepText = keepText && old.text != local.text
      keepSpeaker = keepSpeaker && old.speaker != local.speaker
      outstanding = nil
    }
    if !keepText { line.textCorrection = current.textCorrection }
    if !keepSpeaker { line.speakerCorrection = current.speakerCorrection }
    if line.text?.contains("[已脱敏:") == true || sent.text?.contains("[已脱敏:") == true { line.playbackBlocked = true }
    line.speechReading = nil
    line.failed = false
    return PhoneDelivery(root: line.recordID, revision: active ?? line.recordID,
                         fingerprint: current.syncFingerprint, date: active.flatMap { edits[$0]?.date } ?? line.start,
                         confirmed: true, excluded: receipt?.excluded == true,
                         revisions: edits.isEmpty ? nil : Set(edits.keys), original: receipt?.original,
                         protection: receipt?.protection, outstanding: outstanding)
  }
}

extension SpokenLine {
  mutating func applyComputerText(_ body: String, in talk: Conversation) {
    speechReading = nil
    var content = body
    if body.hasPrefix("["), let close = body.firstIndex(of: "]"),
       let divider = body[close...].firstIndex(of: "：") {
      let label = String(body[body.index(after: close)..<divider]).trimmingCharacters(in: .whitespaces)
      if label == "我" { speakerCorrection = .me }
      else if label.hasPrefix("对方 "), let n = Int(label.dropFirst(3)) {
        // The corrected speaker can belong to a different voice group.
        speakerCorrection = talk.lines.first { !$0.me && $0.number == n }.map { talk.originalSpeaker(for: $0) }
          ?? .numbered(participant: "legacy:\(n)", number: n)
      } else { speakerCorrection = .other }
      content = String(body[body.index(after: divider)...])
    }
    if text?.contains("[已脱敏:") == true || body.contains("[已脱敏:") { playbackBlocked = true }
    textCorrection = content == originalText ? nil : content
    failed = false
  }
}
