import Foundation
import CryptoKit

// Store delivery identities, never a second copy of the text. One encrypted ledger
// per hub keeps receipts and pending deletions scoped to their original destination.
struct PhoneDelivery: Codable, Equatable {
  var root: String
  var revision: String
  var fingerprint: Data
  var date: Date
  var confirmed = false
  var excluded = false
  var rejected = false
  var ambiguousEdit: Bool?

  // Older receipts have only a head. Index the other IDs so a later page
  // can address a parent or withdraw a revision without downloading the root.
  var revisions: Set<String>?
  var original: Original?
  var protection: Protection?
  var outstanding: Attempt?

  struct Original: Codable, Equatable {
    let zone: String
    let speaker: TranscriptSpeaker
  }

  enum Protection: String, Codable { case sending, rejected }

  // An earlier upload can be deleted on the next sync page before the
  // phone gets its receipt. Retain the identity of each field, not its text.
  struct Attempt: Codable, Equatable {
    let id: String
    let text: Data
    let speaker: String

    init(_ id: String, line: SpokenLine) {
      self.id = id
      text = Data(SHA256.hash(data: Data((line.text ?? "").utf8)))
      speaker = line.syncSpeaker
    }
  }
}

struct PhoneLedger: Codable {
  var deliveries: [UUID: PhoneDelivery] = [:]
  var deleted: Set<String> = []
  var aliasVersions: [String: String]?
  var blockedAliases: [String: String]?
  var withdrawn: Set<String>?

  static func key(_ hub: String) -> String {
    "outbox/" + DeviceProtocol.hexEncode(Data(SHA256.hash(data: Data(hub.utf8))))
  }

  static func load(_ vault: Vault, _ hub: String) throws -> Self {
    try vault.load(Self.self, key(hub)) ?? Self()
  }

  // Called in the same SQLite transaction as the real erasure. An upload may be
  // in flight, so even unconfirmed roots require an eventual delete receipt.
  static func erased(_ ids: Set<UUID>, vault: Vault, except origin: String? = nil) throws {
    guard !ids.isEmpty else { return }
    for key in try vault.keys("outbox/") {
      var ledger = try vault.require(Self.self, key)
      var changed = false
      for id in ids {
        if let sent = ledger.deliveries.removeValue(forKey: id) {
          try vault.remove(PhoneVersions.key(key, id))
          if key != origin.map(Self.key) { ledger.deleted.insert(sent.root) }
          changed = true
        }
      }
      if changed { try vault.put(ledger, key) }
    }
  }
}

struct PhoneUpload {
  var id: UUID
  var delivery: PhoneDelivery
  var wire: DeviceBody
  // Replaying the immutable root must not replace the latest correction's
  // identity, fingerprint or receipt, even if the acknowledgement gets lost.
  var protecting: PhoneDelivery?
  var versions: PhoneVersions?

  var pending: PhoneDelivery { protecting ?? delivery }
}

// Separate sealed rows only for lines with edits. The unedited speech result
// stays in the conversation. A pre-pairing edit may itself be the hub's root.
struct PhoneVersions: Codable {
  struct Edit: Codable {
    let parent: String
    let expected: String?
    let date: Date
    let text: String?
    let speaker: TranscriptSpeaker?

    init(_ line: SpokenLine, parent: String, expected: String? = nil, date: Date) {
      self.parent = parent
      self.expected = expected
      self.date = date
      text = line.textCorrection.map { RecordRedaction.string($0).text }
      speaker = line.speakerCorrection
    }
  }

  var firstText: String?
  var firstSpeaker: TranscriptSpeaker?
  var edits: [String: Edit] = [:]

  static func key(_ ledger: String, _ id: UUID) -> String { "phone-versions/\(id)/\(ledger)" }

  static func load(_ vault: Vault, _ ledger: String, line: SpokenLine, in talk: Conversation, receipt: PhoneDelivery?) throws -> Self {
    if let saved = try vault.load(Self.self, key(ledger, line.id)) { return saved }
    var versions = Self()
    // Older receipts contain one combined fingerprint. A local speaker edit
    // alone must not make the withdrawn text look like a new local edit.
    if let receipt, receipt.original == nil {
      var sent = line
      if sent.syncFingerprint != receipt.fingerprint {
        var seen = Set<String>()
        let speakers: [TranscriptSpeaker?] = [nil, .me, .other] + talk.lines.compactMap {
          $0.number == nil ? nil : talk.originalSpeaker(for: $0)
        }
        for speaker in speakers {
          sent.speakerCorrection = speaker
          if seen.insert(sent.syncSpeaker).inserted && sent.syncFingerprint == receipt.fingerprint { break }
        }
      }
      guard sent.syncFingerprint == receipt.fingerprint else { return versions }
      if receipt.revision == receipt.root {
        versions.firstText = sent.textCorrection.map { RecordRedaction.string($0).text }
        versions.firstSpeaker = sent.speakerCorrection
      } else {
        // A lost receipt can still be followed by a withdrawal. The caller
        // excludes pending IDs when choosing the last confirmed version.
        versions.edits[receipt.revision] = Edit(sent, parent: receipt.root, date: receipt.date)
      }
    }
    return versions
  }

  func save(_ vault: Vault, _ ledger: String, id: UUID) throws {
    let key = Self.key(ledger, id)
    if firstText == nil && firstSpeaker == nil && edits.isEmpty { try vault.remove(key) }
    else { try vault.put(self, key) }
  }

  func original(_ line: SpokenLine, in talk: Conversation, receipt: PhoneDelivery?) -> SpokenLine {
    var result = line
    result.textCorrection = firstText
    result.speakerCorrection = receipt?.original?.speaker ?? firstSpeaker
    if result.speakerCorrection == talk.originalSpeaker(for: line) { result.speakerCorrection = nil }
    return result
  }
}

extension SpokenLine {
  // Stable across retries, restoration and re-pairing. Use the ULID timestamp
  // followed by 80 bits derived from the original random local identifier.
  var recordID: String {
    importedID ?? Self.wireID(at: start, key: id.uuidString)
  }

  static func wireID(at start: Date, key: String) -> String {
    let digest = SHA256.hash(data: Data(key.utf8))
    var bytes = Array(repeating: UInt8.zero, count: 16)
    let millis = UInt64(max(0, min(start.timeIntervalSince1970 * 1000, 281_474_976_710_655)))
    for i in 0..<6 { bytes[i] = UInt8(truncatingIfNeeded: millis >> ((5 - i) * 8)) }
    bytes.replaceSubrange(6..., with: Array(digest).prefix(10))
    var result = "", bits = 2, buffer = 0
    for byte in bytes {
      buffer = buffer << 8 | Int(byte)
      bits += 8
      while bits >= 5 {
        bits -= 5
        result.append(ULID.alphabet[(buffer >> bits) & 31])
      }
      buffer &= (1 << bits) - 1
    }
    return result
  }

  var syncReference: String {
    DeviceProtocol.hexEncode(Data(SHA256.hash(data: Data(("ios.audio/" + id.uuidString).utf8))))
  }

  var syncSpeaker: String {
    switch speakerCorrection {
    case .me: return "我"
    case .other: return "对方"
    case .numbered(_, let value): return "对方 \(value)"
    case nil: break
    }
    if me { return "我" }
    if let number { return "对方 \(number)" }
    return "对方"
  }

  var syncFingerprint: Data { Data(SHA256.hash(data: Data((syncSpeaker + "\n" + (text ?? "")).utf8))) }

  var syncText: String { syncText(in: .current) }

  private func syncText(in zone: TimeZone) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let parts = calendar.dateComponents([.hour, .minute, .second], from: start)
    let clock = String(format: "%02d:%02d:%02d", parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0)
    return "[\(clock)] \(syncSpeaker)：\(RecordRedaction.string(text ?? "").text)"
  }

  func upload(talk: Conversation, device: String, existing: PhoneDelivery?, now: Date,
              zone: TimeZone = .current) -> PhoneUpload? {
    guard !failed, talk.isPrivate != true, let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    let excluded = talk.excludedFromSummary == true || existing?.excluded == true
    let fingerprint = syncFingerprint
    var receipt: PhoneDelivery
    if var prior = existing {
      let needsCorrection = prior.confirmed && prior.ambiguousEdit == true
      if prior.fingerprint == fingerprint && prior.excluded == excluded && !needsCorrection {
        guard !prior.confirmed && !prior.rejected else { return nil }
      } else {
        // The computer may have stored the previous text even if the reply was lost.
        // A duplicate cannot confirm which version it has. Follow it with a correction.
        if !prior.confirmed && !prior.rejected && prior.fingerprint != fingerprint {
          prior.ambiguousEdit = true
        }
        if needsCorrection || (prior.fingerprint != fingerprint && prior.confirmed) {
          prior.ambiguousEdit = nil
          // LocalTime.iso writes whole seconds. Keep the wire timestamp newer
          // than the current head even when the computer clock is ahead.
          prior.date = Date(timeIntervalSince1970: max(floor(now.timeIntervalSince1970), floor(prior.date.timeIntervalSince1970) + 1))
          prior.revision = ULID.make(prior.date)
        }
        prior.fingerprint = fingerprint
        prior.confirmed = false
        prior.rejected = false
        prior.excluded = excluded
      }
      receipt = prior
    } else {
      let root = recordID
      receipt = PhoneDelivery(root: root, revision: root, fingerprint: fingerprint, date: start, excluded: excluded,
                              original: .init(zone: zone.identifier, speaker: speakerCorrection ?? talk.originalSpeaker(for: self)))
    }
    let correction = receipt.revision != receipt.root
    let body = syncText(in: zone)
    var wire: DeviceBody = [
      "id": .string(receipt.revision), "schema": .int(1), "device": .string(device),
      "source": .string(correction ? "manual.correction" : "android.audio"), "title": .string("对话记录"), "body": .string(body),
      "kind": .string(correction ? "event" : "span"), "t_start": .string(LocalTime.iso(receipt.date, timeZone: zone)),
      "capture": .object(["method": .string(correction ? "manual" : "asr")]),
      "sensitivity": .string(body.contains("[已脱敏:") ? "redacted" : "normal")
    ]
    if correction {
      wire["corrects"] = .string(receipt.root)
    } else {
      wire["t_end"] = .string(LocalTime.iso(end, timeZone: zone))
      wire["source_ref"] = .string(syncReference)
      wire["context"] = .object(["extra": .object(["conversation_scene_id": .string(talk.id.uuidString.lowercased())])])
    }
    if excluded { wire["distill_excluded"] = .bool(true) }
    return PhoneUpload(id: id, delivery: receipt, wire: wire)
  }

  fileprivate func queuedUpload(talk: Conversation, binding: PhoneBinding, receipt: PhoneDelivery?,
                                vault: Vault, ledger: String) throws -> PhoneUpload? {
    // A refused root never became immutable on the hub. Replace its
    // snapshot when the user fixes it, including a return to the raw text.
    guard var prior = receipt,
          !(prior.rejected && prior.revision == prior.root && prior.fingerprint != syncFingerprint) else {
      // The hub resolves the body's clock against the offset in t_start.
      // Use the same offset on first delivery, even after travelling offline.
      // Already queued roots must replay their original zone unchanged.
      let capture = try vault.load(SegmentCapture.self, SegmentCapture.key(id))
      let zone = capture.flatMap { $0.valid ? TimeZone(secondsFromGMT: $0.zoneOffset) : nil } ?? .current
      var item = upload(talk: talk, device: binding.device, existing: nil, now: Date(), zone: zone)
      if textCorrection != nil || receipt != nil {
        item?.versions = PhoneVersions(firstText: textCorrection.map { RecordRedaction.string($0).text })
      }
      return item
    }
    let optedOut = talk.excludedFromSummary == true
    if prior.original == nil && prior.revision != prior.root && !prior.confirmed && optedOut && prior.excluded {
      // A previously refused correction may have carried the flag without
      // the hub ever receiving the original with the flag.
      prior.excluded = false
      prior.rejected = false
    }
    let protect = optedOut && !prior.excluded && (prior.confirmed || prior.revision != prior.root)
    if prior.protection == .rejected { return nil }
    if !protect && (prior.confirmed || prior.rejected) && prior.ambiguousEdit != true &&
        prior.fingerprint == syncFingerprint && (!optedOut || prior.excluded) { return nil }

    var versions = try PhoneVersions.load(vault, ledger, line: self, in: talk, receipt: prior)
    let zone = prior.original.flatMap { TimeZone(identifier: $0.zone) } ?? .current
    let root = versions.original(self, in: talk, receipt: prior)
    if protect {
      // sameRecording on the hub compares the original body, timestamps and
      // source_ref. A flagged correction alone cannot opt out its parent.
      guard var item = root.upload(talk: talk, device: binding.device, existing: nil, now: Date(), zone: zone)
      else { throw PhoneLinkError.incomplete }
      if prior.original == nil {
        prior.original = item.delivery.original
        item.versions = versions
      }
      prior.protection = .sending
      item.protecting = prior
      return item
    }
    // Never change an in-flight body under its old ID. If the user edited it
    // offline, the next pass sends the new text under a fresh correction ID.
    var sending = self
    if !prior.confirmed && !prior.rejected {
      if prior.revision == prior.root, prior.original != nil { sending = root }
      else if let edit = versions.edits[prior.revision] {
        sending.textCorrection = edit.text
        sending.speakerCorrection = edit.speaker
      }
    }
    guard var item = sending.upload(talk: talk, device: binding.device, existing: prior, now: Date(), zone: zone)
    else { return nil }
    if item.delivery.revision != prior.root {
      if item.delivery.original == nil {
        item.delivery.original = .init(zone: zone.identifier, speaker: root.speakerCorrection ?? talk.originalSpeaker(for: self))
      }
      item.delivery.outstanding = nil
      versions.edits[item.delivery.revision] = .init(sending, parent: prior.root, date: item.delivery.date)
      item.delivery.revisions = Set(versions.edits.keys)
      item.versions = versions
    }
    return item
  }
}

extension Library {
  func uploadBatch(for binding: PhoneBinding, limit: Int = 100, skipping: Set<UUID> = []) throws -> [PhoneUpload] {
    guard try PhoneBinding.load(vault)?.device == binding.device else { throw LocalError.changed }
    let key = PhoneLedger.key(binding.hub)
    var ledger = try PhoneLedger.load(vault, binding.hub)
    var batch: [PhoneUpload] = []
    var bytes = 0
    outer: for talk in try unlockedTalks() where talk.isPrivate != true {
      for line in talk.transcript where !skipping.contains(line.id) {
        guard var item = try line.queuedUpload(talk: talk, binding: binding, receipt: ledger.deliveries[line.id],
                                              vault: vault, ledger: key) else { continue }
        _ = try SegmentCapture.apply(to: &item, vault: vault)
        let size = try JSONEncoder().encode(item.wire).count
        if batch.count >= limit || (!batch.isEmpty && bytes + size > 650_000) { break outer }
        guard size < 700_000 else { throw PhoneLinkError.incomplete }
        bytes += size
        ledger.deliveries[item.id] = item.pending
        batch.append(item)
      }
    }
    if batch.count < limit {
      let pending = try weChatEntries(limit: limit - batch.count, includePrivate: false) { id in
        let previous = ledger.deliveries[id]
        return previous?.confirmed != true && previous?.rejected != true
      }
      for entry in pending where entry.isPrivate != true {
        let record = entry.record(device: binding.device, source: "android.wechat")
        let data = try JSONEncoder().encode(record)
        if batch.count >= limit || (!batch.isEmpty && bytes + data.count > 650_000) { break }
        bytes += data.count
        let receipt = PhoneDelivery(root: entry.wireID, revision: entry.wireID,
                                    fingerprint: Data(SHA256.hash(data: data)), date: entry.start)
        ledger.deliveries[entry.id] = receipt
        batch.append(PhoneUpload(id: entry.id, delivery: receipt, wire: try JSONDecoder().decode(DeviceBody.self, from: data)))
      }
    }
    if !batch.isEmpty {
      try vault.transaction {
        for i in batch.indices where batch[i].versions != nil {
          try batch[i].versions?.save(vault, key, id: batch[i].id)
          batch[i].versions = nil
        }
        try vault.put(ledger, key)
      }
    }
    return batch
  }

  @discardableResult
  func receive(_ body: DeviceBody, batch: [PhoneUpload], binding: PhoneBinding) throws -> Set<UUID> {
    guard let accepted = body["accepted"]?.intValue, let duplicates = body["duplicates"]?.intValue,
          let rejected = body["rejected"]?.arrayValue, (0...Int64(batch.count)).contains(accepted),
          (0...Int64(batch.count)).contains(duplicates), Int(accepted + duplicates) + rejected.count == batch.count
    else { throw PhoneLinkError.invalidReply }
    var bad = Set<Int>()
    for rejection in rejected {
      guard let index = rejection["index"]?.intValue, batch.indices.contains(Int(index)),
            rejection["errors"]?.arrayValue?.isEmpty == false,
            bad.insert(Int(index)).inserted else { throw PhoneLinkError.invalidReply }
    }
    guard try PhoneBinding.load(vault)?.device == binding.device else { throw LocalError.changed }
    var ledger = try PhoneLedger.load(vault, binding.hub)
    var unsupported = false
    var verify = Set<UUID>()
    try vault.transaction {
      for (i, item) in batch.enumerated() where ledger.deliveries[item.id] == item.pending {
        if item.delivery.excluded && body["summary_exclusions"] != .bool(true) {
          unsupported = true
          continue
        }
        // A duplicate can also be a tombstone or a mismatching root. The
        // aggregate receipt doesn't say which rows the hub actually marked.
        if duplicates > 0 && !bad.contains(i) && item.delivery.excluded && item.delivery.revision == item.delivery.root {
          ledger.deliveries[item.id]?.protection = .sending
          verify.insert(item.id)
          continue
        }
        if var head = item.protecting {
          head.protection = bad.contains(i) ? .rejected : nil
          head.excluded = !bad.contains(i)
          ledger.deliveries[item.id] = head
          continue
        }
        if duplicates == 0 && !bad.contains(i) {
          ledger.deliveries[item.id]?.ambiguousEdit = nil
          try SegmentCapture.recordReceipt(item, binding: binding, vault: vault)
        }
        ledger.deliveries[item.id]?.confirmed = !bad.contains(i)
        ledger.deliveries[item.id]?.rejected = bad.contains(i)
      }
      try vault.put(ledger, PhoneLedger.key(binding.hub))
    }
    if unsupported { throw PhoneLinkError.unsupported }
    return verify
  }

  // Only after reading every sync page. Successful notices clear protection
  // in the same transaction as the change, including after a lost reply.
  func finishExclusions(_ ids: Set<UUID>, binding: PhoneBinding) throws {
    guard binding.matches(try PhoneBinding.load(vault)) else { throw LocalError.changed }
    var ledger = try PhoneLedger.load(vault, binding.hub)
    var changed = false
    for id in ids where ledger.deliveries[id]?.protection == .sending {
      ledger.deliveries[id]?.protection = .rejected
      changed = true
    }
    if changed { try vault.put(ledger, PhoneLedger.key(binding.hub)) }
  }

  // The hub counts the entire deletion closure, including all manual corrections.
  func acknowledgeDeletion(_ ids: [String], reply: DeviceBody, binding: PhoneBinding) throws {
    guard try PhoneBinding.load(vault)?.device == binding.device,
          let deleted = reply["deleted"]?.intValue, deleted >= 0
    else { throw PhoneLinkError.invalidReply }
    var ledger = try PhoneLedger.load(vault, binding.hub)
    ledger.deleted.subtract(ids)
    try vault.put(ledger, PhoneLedger.key(binding.hub))
  }

  func retryDelivery(for binding: PhoneBinding) throws {
    var ledger = try PhoneLedger.load(vault, binding.hub)
    for id in ledger.deliveries.keys {
      if ledger.deliveries[id]?.rejected == true { ledger.deliveries[id]?.rejected = false }
      if ledger.deliveries[id]?.protection == .rejected { ledger.deliveries[id]?.protection = nil }
    }
    ledger.blockedAliases = nil
    try vault.put(ledger, PhoneLedger.key(binding.hub))
  }

  func excludeFromSummary(_ id: UUID) throws {
    guard let i = talks.firstIndex(where: { $0.id == id }) else { throw LocalError.changed }
    var talk = talks[i]
    try SegmentLedger.requireUnlocked(Set(talk.lines.map(\.id)), vault: vault)
    for j in talk.lines.indices { talk.lines[j].speechReading = nil }
    talk.excludedFromSummary = true
    try vault.transaction {
      try vault.intelligenceErase([talk.id])
      try vault.put(talk, talk.key)
    }
    talks[i] = talk
  }
}
