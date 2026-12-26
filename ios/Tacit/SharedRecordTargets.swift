import CryptoKit
import Foundation

enum SharedRecordAction: Hashable, Sendable {
  case edit, mark, delete

  var title: String {
    switch self {
    case .edit: words("纠错…", "Correct…")
    case .mark: words("标为重点…", "Highlight…")
    case .delete: words("删除…", "Delete…")
    }
  }
}

enum SharedRecordTarget: Sendable {
  case segment(ComputerEntry)
  case original(ComputerOriginal)

  var text: String {
    switch self {
    case .segment(let entry): entry.draft ? entry.segment.excerpt ?? entry.segment.description ?? "" : entry.segment.description ?? ""
    case .original(let record): record.body
    }
  }

  var manageable: Bool {
    switch self {
    case .segment(let entry):
      let ids = entry.segment.recordIds ?? []
      return !entry.segment.focus && !entry.segment.id.hasPrefix("focus:") && !ids.isEmpty
        && Set(ids).count == ids.count && ids.allSatisfy(Self.validID)
    case .original(let record):
      return !record.truncated && !record.expired && Self.validID(record.id) && Self.validID(record.version)
        && !ComputerTimeline.metadataOnly.contains(record.source)
        && !["mac.app", "android.usage", "manual.correction"].contains(record.source)
    }
  }

  var roots: Set<String> {
    switch self {
    case .segment(let entry): Set(entry.segment.recordIds ?? [])
    case .original(let record): [record.id]
    }
  }

  static func validID(_ id: String) -> Bool {
    id.utf8.count == 26 && id.utf8.allSatisfy { ULID.alphabet.contains(Character(UnicodeScalar($0))) }
  }

  var isSegment: Bool {
    if case .segment = self { return true }
    return false
  }
}

struct SharedRecordPreview: Sendable {
  let target: SharedRecordTarget
  let originals: [ComputerOriginal]
  let grant: SharedRecordGrant
  let access: UUID
  let cachedVersions: [String: String]
  var localVersions: [String: String] = [:]

  func changedInCache(_ vault: Vault) throws -> Bool {
    try grant.check(vault, access: access)
    if case .segment(let entry) = target {
      guard let current = try Self.segment(vault: vault, date: entry.canonicalDate, id: entry.segment.id),
            current.segment.tStart.date == entry.segment.tStart.date,
            Set(current.segment.recordIds ?? []) == target.roots,
            SharedRecordTarget.segment(current).text == target.text else { return true }
    }
    if !localVersions.isEmpty {
      let ledger = try PhoneLedger.load(vault, grant.hub)
      let published = Self.published(ledger, roots: Set(localVersions.keys)).values
      let versions = Dictionary(published.map { ($0.root, $0.revision) }, uniquingKeysWith: { _, mostRecent in mostRecent })
      guard versions == localVersions else { return true }
    }
    let cached = try ComputerTimeline.cachedOriginals(vault: vault, ids: target.roots)
    let current = Dictionary(uniqueKeysWithValues: cached.map { ($0.id, $0.version) })
    let inspected = Dictionary(uniqueKeysWithValues: originals.map { ($0.id, $0.version) })
    return target.roots.contains { id in
      current[id] != cachedVersions[id] && current[id] != inspected[id]
    }
  }

  static func segment(vault: Vault, date: String, id: String) throws -> ComputerEntry? {
    guard let state = try ComputerTimeline.position(vault),
          let day = try ComputerTimeline.readDay(date, state: state, vault: vault) else { return nil }
    _ = try ComputerTimeline.requireCurrent(state, vault: vault, sameCursor: true)
    if let draft = day.drafts?.first(where: { $0.id == id }) {
      return ComputerEntry(canonicalDate: date, segment: draft, draft: true)
    }
    return day.items.first(where: { $0.id == id }).map { ComputerEntry(canonicalDate: date, segment: $0, draft: false) }
  }

  static func load(_ target: SharedRecordTarget, grant: SharedRecordGrant, access: UUID, vault: Vault,
                   send: HubRequest?, requireFresh: Bool = false, library: Library? = nil) async throws -> Self {
    try grant.check(vault, access: access)
    guard target.manageable else { throw LocalError.unavailable }
    let cached = try ComputerTimeline.cachedOriginals(vault: vault, ids: target.roots)
    let cachedVersions = Dictionary(uniqueKeysWithValues: cached.map { ($0.id, $0.version) })
    var available = Dictionary(uniqueKeysWithValues: cached.filter { !$0.truncated }.map { ($0.id, $0) })
    if requireFresh { available.removeAll() }
    let local: [String: ComputerOriginal]
    if let library, target.isSegment, !requireFresh {
      local = try await library.publishedSharedOriginals(target.roots.subtracting(available.keys), grant: grant, access: access)
      available.merge(local) { cached, _ in cached }
    } else { local = [:] }
    let missing = target.roots.subtracting(available.keys)
    if !missing.isEmpty {
      guard let send else { throw LocalError.unavailable }
      // Versions for a mixed segment include the phone's own published records.
      // These extra originals are only used in memory for the confirmation.
      let reply = try await ComputerTimeline.readOriginals(missing, localDevice: target.isSegment ? "" : grant.device, send: send)
      try grant.check(vault, access: access)
      for row in reply.originals where reply.cacheable.contains(row.id) && !row.truncated { available[row.id] = row }
    }
    let order: [String]
    switch target {
    case .segment(let entry): order = entry.segment.recordIds ?? []
    case .original(let record):
      order = [record.id]
      guard available[record.id]?.version == record.version, available[record.id]?.body == record.body else {
        throw LocalError.changed
      }
    }
    let originals = order.compactMap { available[$0] }
    guard originals.count == order.count, originals.allSatisfy({ SharedRecordTarget.validID($0.version) })
    else { throw LocalError.unavailable }
    let preview = Self(target: target, originals: originals, grant: grant, access: access,
                       cachedVersions: cachedVersions, localVersions: local.mapValues(\.version))
    guard try !preview.changedInCache(vault) else { throw LocalError.changed }
    return preview
  }

  static func published(_ ledger: PhoneLedger, roots: Set<String>) -> [UUID: PhoneDelivery] {
    ledger.deliveries.filter { _, row in row.confirmed && roots.contains(row.root) && !ledger.deleted.contains(row.root) }
  }

  func validatedText(_ value: String) -> String? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let safe = RecordRedaction.string(target.isSegment ? trimmed : value).text
    guard safe != target.text else { return nil }
    if target.isSegment {
      guard safe.unicodeScalars.count <= 160,
            !safe.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { return nil }
    } else if safe.unicodeScalars.count > 200_000 { return nil }
    return safe
  }

  func markFields(_ selection: NSRange) -> DeviceBody? {
    guard case .original(let record) = target, let fields = Self.markRange(selection, text: record.body) else { return nil }
    return fields.merging(Self.recordFields(record)) { existing, _ in existing }
  }

  static func markRange(_ range: NSRange, text: String) -> DeviceBody? {
    guard range.location >= 0, range.length > 0, range.length <= 4096, range.location <= 400_000 - range.length else { return nil }
    let units = text.utf16
    let end = range.location + range.length
    guard end <= units.count else { return nil }
    let startIndex = units.index(units.startIndex, offsetBy: range.location)
    let endIndex = units.index(startIndex, offsetBy: range.length)
    func splitsPair(_ index: String.UTF16View.Index) -> Bool {
      index > units.startIndex && index < units.endIndex &&
        (0xDC00...0xDFFF).contains(units[index]) && (0xD800...0xDBFF).contains(units[units.index(before: index)])
    }
    guard !splitsPair(startIndex), !splitsPair(endIndex),
          !String(decoding: units[startIndex..<endIndex], as: UTF16.self).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    return ["start": .int(Int64(range.location)), "end": .int(Int64(end))]
  }

  private static func recordFields(_ record: ComputerOriginal) -> DeviceBody {
    ["record_id": .string(record.id), "version_id": .string(record.version)]
  }

  func write(_ operation: SharedRecordAction, input: String, selection: NSRange = .init(), marked: Bool = true) throws -> SharedRecordWrite {
    let action: SharedRecordWrite.Action
    var fields: DeviceBody
    switch target {
    case .segment(let entry):
      let ids = entry.segment.recordIds ?? []
      guard operation != .mark, ids == originals.map(\.id), target.manageable else { throw LocalError.changed }
      action = operation == .delete ? .deleteSegment : .correctSegment
      fields = ["date": .string(entry.canonicalDate), "id": .string(entry.segment.id),
                "t_start": .string(entry.segment.tStart.raw), "record_ids": .array(ids.map(DeviceJSON.string)),
                "version_ids": .array(originals.map { .string($0.version) }), "expected_description": .string(target.text)]
    case .original(let record):
      guard target.manageable, originals.count == 1, originals[0].id == record.id,
            originals[0].version == record.version else { throw LocalError.changed }
      fields = Self.recordFields(record)
      switch operation {
      case .edit: action = .correctRecord
      case .delete: action = .deleteRecord
      case .mark:
        guard let selection = markFields(selection) else { throw LocalError.changed }
        action = .mark
        fields = selection
        fields["marked"] = .bool(marked)
      }
    }
    if operation == .edit {
      guard let safe = validatedText(input) else { throw LocalError.changed }
      fields[target.isSegment ? "description" : "text"] = .string(safe)
    }
    return SharedRecordWrite(grant: grant, action: action, fields: fields)
  }
}

struct SharedRecordReview: Identifiable {
  let id = UUID()
  let grant: SharedRecordGrant
  let access: UUID
  let action: SharedRecordAction
  let target: SharedRecordTarget?
  var conflict: SharedRecordWrite? = nil
}

extension Library {
  fileprivate func publishedSharedOriginals(_ roots: Set<String>, grant: SharedRecordGrant,
                                           access: UUID) throws -> [String: ComputerOriginal] {
    guard !roots.isEmpty else { return [:] }
    try grant.check(vault, access: access)
    let ledger = try PhoneLedger.load(vault, grant.hub)
    var published = SharedRecordPreview.published(ledger, roots: roots)
    guard !published.isEmpty else { return [:] }
    var originals: [String: ComputerOriginal] = [:]
    for talk in talks where talk.isPrivate != true {
      for line in talk.transcript {
        guard let known = published.removeValue(forKey: line.id), let text = line.text, !line.failed,
              line.recordID == known.root else { continue }
        // Match the phone's upload fingerprint before showing its current text as the inspected Hub version.
        let digest = Data(SHA256.hash(data: Data((line.syncSpeaker + "\n" + text).utf8)))
        guard digest == known.fingerprint else { continue }
        originals[known.root] = ComputerOriginal(id: known.root, source: "android.audio",
          title: words("对话记录", "Conversation transcript"), start: line.start, end: line.end, app: nil,
          body: line.syncText, expired: false, truncated: false, version: known.revision, versionDate: known.date, edits: [])
      }
      if published.isEmpty { break }
    }
    if !published.isEmpty {
      for entry in try weChatEntries(includePrivate: false, matching: { published[$0] != nil }) {
        guard let known = published[entry.id], entry.wireID == known.root, known.revision == known.root else { continue }
        let row = entry.record(device: grant.device, source: "android.wechat")
        originals[known.root] = ComputerOriginal(id: known.root, source: row.source, title: row.title, start: entry.start,
          end: nil, app: nil, body: row.body, expired: false, truncated: false, version: known.revision, versionDate: known.date, edits: [])
      }
    }
    try grant.check(vault, access: access)
    return originals
  }
}
