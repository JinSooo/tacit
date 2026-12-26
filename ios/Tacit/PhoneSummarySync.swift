import Foundation

struct PhoneSummaryBatch {
  struct Entry {
    let talk: UUID
    let root: String
    let version: String
    let wire: DeviceBody
  }
  var enabled: Bool
  var items: [Entry]
  var request: DeviceBody {
    ["summarizing": .bool(enabled), "summaries": .array(items.map { .object($0.wire) })]
  }
}

extension Library {
  func phoneSummaries(for binding: PhoneBinding, capabilities: DeviceBody,
                      maxEnvelopeBytes: Int = DeviceProtocol.maxEnvelopeBytes) throws -> PhoneSummaryBatch {
    guard try PhoneBinding.load(vault)?.device == binding.device else { throw LocalError.changed }
    guard try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key)?.enabled == true else {
      return PhoneSummaryBatch(enabled: false, items: [])
    }
    var batch = PhoneSummaryBatch(enabled: true, items: [])
    // Reserve space for the device envelope, then account for base64url and UTF-8, including all evidence.
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    let budget = (min(DeviceProtocol.maxEnvelopeBytes, max(1024, maxEnvelopeBytes)) - 1024) / 4 * 3
    var bytesLeft = budget - (try encoder.encode(batch.request).count)
    let pointLimit = max(1, min(7, Int(capabilities["summary_max_points"]?.intValue ?? 5)))
    let announced = capabilities["summary_max_records"]?.intValue ?? 0
    var remaining = announced > 0 ? min(Int(announced), 25_000) : 25_000
    let perScene = announced > 0 ? remaining : 500
    let ledger = try PhoneLedger.load(vault, binding.hub)
    for talk in try unlockedTalks().reversed() where talk.intelligencePublic {
      guard let summary = try vault.load(IntelligenceSummary.self, "intelligence/summary/\(talk.id)"),
            summary.version == talk.intelligenceVersion,
            try vault.load(String.self, "summary-delivery/\(talk.id)") != binding.device + "/" + summary.version else { continue }
      let lines = talk.transcript
      // An older hub can still receive the other talks. Leave this one pending
      // with all its evidence until the receiver advertises enough capacity.
      guard lines.count <= min(perScene, remaining), let start = lines.first?.start else { continue }
      // The old receiver only looked four hours either side of the first root.
      // It would settle this as stale and never ask for it again.
      if announced <= 0 && lines.contains(where: { abs($0.start.timeIntervalSince(start)) > 4 * 3600 }) { continue }
      let evidence = lines.compactMap { ledger.deliveries[$0.id] }
      guard let first = evidence.first, evidence.count == lines.count,
            evidence.allSatisfy({ $0.confirmed && !$0.excluded }) else { continue }
      guard let aliases = talk.summaryAliases(ledger) else { continue }
      let revisions = Dictionary(uniqueKeysWithValues: evidence.map { ($0.root, DeviceJSON.string($0.revision)) })
      let points = summary.points.prefix(pointLimit)
      let sources = points.map { point in
        DeviceJSON.array(point.sources.compactMap { source -> DeviceJSON? in
          guard source.talk == talk.id, source.version == summary.version,
                let line = ledger.deliveries[source.line], revisions[line.root] != nil else { return nil }
          return .object(["record_id": .string(line.root), "revision_id": .string(line.revision), "line_index": .int(0)])
        })
      }
      let wire: DeviceBody = [
        "id": .string(first.root), "record_ids": .array(evidence.map { .string($0.root) }),
        "participant_alias_revisions": .object(aliases), "record_revisions": .object(revisions), "title": .string(RecordRedaction.string(summary.title).text),
        "summary": .string(RecordRedaction.string(summary.summary).text),
        "points": .array(points.map { .string(RecordRedaction.string($0.text).text) }), "point_sources": .array(sources)
      ]
      let bytes = try encoder.encode(wire).count + (batch.items.isEmpty ? 0 : 1)
      guard bytes <= bytesLeft else { continue }
      bytesLeft -= bytes
      batch.items.append(.init(talk: talk.id, root: first.root, version: summary.version, wire: wire))
      remaining -= evidence.count
      if batch.items.count == 5 || remaining == 0 { break }
    }
    return batch
  }

  func finishSummaries(_ batch: PhoneSummaryBatch, response: DeviceBody, binding: PhoneBinding) throws {
    guard try PhoneBinding.load(vault)?.device == binding.device else { throw LocalError.changed }
    guard let saved = response["saved"]?.arrayValue, let stale = response["stale"]?.arrayValue,
          saved.count + stale.count == batch.items.count,
          Set((saved + stale).compactMap(\.stringValue)) == Set(batch.items.map(\.root)) else { throw PhoneLinkError.invalidReply }
    let excluded = Set(response["excluded_record_ids"]?.arrayValue?.compactMap(\.stringValue) ?? [])
    var updated = talks
    var changed = false
    try vault.transaction {
      for item in batch.items {
        guard let i = talks.firstIndex(where: { $0.id == item.talk }),
              talks[i].intelligenceVersion == item.version, talks[i].intelligencePublic else { continue }
        if !excluded.isEmpty && talks[i].transcript.contains(where: { excluded.contains($0.recordID) }) {
          updated[i].excludedFromSummary = true
          try vault.intelligenceErase([item.talk])
          try vault.put(updated[i], updated[i].key)
          changed = true
        } else {
          try vault.put(binding.device + "/" + item.version, "summary-delivery/\(item.talk)")
        }
      }
    }
    if changed { talks = updated }
  }
}

extension PhoneChannel {
  func syncSummaries(_ library: Library) async throws {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let capabilities = try await send("conversations", ["device_local_summary": .bool(true), "from": .int(now - 7 * 86_400_000), "to": .int(now)])
    let batch = try await library.phoneSummaries(for: binding, capabilities: capabilities, maxEnvelopeBytes: maxEnvelopeBytes)
    let response = try await send("conversations.put", batch.request)
    try await library.finishSummaries(batch, response: response, binding: binding)
  }
}
