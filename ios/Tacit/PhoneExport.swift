import CryptoKit
import Foundation

// The v1 phone exchange is readable on its own and shares the Android/desktop
// manifest. Recovery credentials and encrypted cloud state never enter it.
private struct ExportManifest: Codable {
  let format: String
  let version: Int
  let exported_at: String
  let record_count: Int
  let date_range: [String: String]?
  let include_private: Bool
  let sha256: [String: String]
  let iphone_source: UUID?
  let iphone_generation: Int?
}

extension StorageArchive {
  static func plain(_ payload: StoragePayload, includePrivate: Bool = false) throws -> Data {
    try payload.check(allowAudio: false)
    guard !payload.isEmpty else { throw StorageError.empty }
    guard includePrivate || (!payload.records.contains(where: \.isPrivate) && !(payload.messages ?? []).contains { $0.isPrivate == true })
    else { throw StorageError.invalid }
    let instructions = """
    # Tacit export

    Open the Markdown files in `days/` to read each day. `records.jsonl` holds the exported text records and corrections, one per line. `manifest.json` lists the files and their checksums. Keep this unencrypted archive somewhere private.

    # Tacit 导出

    打开 `days/` 下的 Markdown 文件即可按天阅读。`records.jsonl` 每行保存一条导出的文字记录或修正。`manifest.json` 列出各文件和校验值。导出文件没有加密，请放在安全的位置。
    """ + "\n"
    let timestamp = ISO8601DateFormatter()
    timestamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let listing = DateFormatter()
    listing.locale = Locale(identifier: "en_US_POSIX")
    listing.timeZone = .current
    listing.dateFormat = "yyyy-MM-dd HH:mm"
    var stream = Data(), days = [String: Data](), count = 0, budget = fileLimit
    let device = "android-" + payload.stamp.source.uuidString.lowercased()
    func add(_ wire: DeviceBody, start: Date, end: Date? = nil) throws {
      try Task.checkCancellation()
      let line = try json(wire)
      guard line.count < 8 * 1024 * 1024, let body = wire["body"]?.stringValue,
            body.unicodeScalars.count <= 200_000, let title = wire["title"]?.stringValue else { throw StorageError.tooLarge }
      let date = listing.string(from: start)
      let day = String(date.prefix(10))
      var time = String(date.suffix(5))
      if let end { time += "–" + listing.string(from: end).suffix(5) }
      let heading = title.split(whereSeparator: \.isNewline).joined(separator: " ")
      let prefix = days[day] == nil ? "# \(day)\n\n" : "\n"
      let markdown = prefix + "## \(time) · \(heading)\n\n" + body.components(separatedBy: .newlines).map { "    \($0)\n" }.joined()
      budget -= line.count + 1 + markdown.utf8.count
      guard budget >= 0 else { throw StorageError.tooLarge }
      days[day, default: Data()].append(contentsOf: markdown.utf8)
      stream.append(line)
      stream.append(10)
      count += 1
    }
    for talk in payload.records {
      for line in talk.lines {
        let phrase = SpokenLine(id: line.id, start: line.start, duration: line.duration, cluster: "",
                                me: line.mine, number: line.number, originalText: line.text, importedID: line.importedID)
        let start = timestamp.string(from: line.start)
        let extra: DeviceBody = [
          "conversation_scene_id": .string(talk.id.uuidString.lowercased()),
          "iphone_id": .string(line.id.uuidString), "iphone_session": .string(talk.session.uuidString),
          "iphone_highlight": .int(talk.pinned ? 1 : 0), "iphone_excluded": .int(talk.excluded ? 1 : 0),
          "iphone_time": .string(String(line.start.timeIntervalSinceReferenceDate)),
          "iphone_duration": .string(String(line.duration))
        ]
        let original = line.original ?? line.text
        func sensitivity(_ text: String) -> DeviceJSON {
          .string(talk.isPrivate ? "private" : text.contains("[已脱敏:") ? "redacted" : "normal")
        }
        var raw = phrase
        raw.text = original
        let root: DeviceBody = [
          "schema": .int(1), "id": .string(phrase.recordID), "device": .string(device),
          "source": .string("android.audio"), "source_ref": .string(phrase.syncReference), "kind": .string("span"),
          "t_start": .string(start), "t_end": .string(timestamp.string(from: phrase.end)), "t_received": .string(start),
          "context": .object(["extra": .object(extra)]), "title": .string("对话记录"),
          "body": .string(raw.syncText), "capture": .object(["method": .string("asr")]), "sensitivity": sensitivity(original)
        ]
        try add(root, start: line.start, end: phrase.end)
        if line.original != nil {
          let received = timestamp.string(from: payload.stamp.created)
          // Re-exporting unchanged corrections must not give Android a second correction.
          let editID = SpokenLine.wireID(at: line.start, key: "edit/\(phrase.recordID)/\(phrase.syncSpeaker)/\(line.text)")
          let edit: DeviceBody = [
            "schema": .int(1), "id": .string(editID), "device": .string(device),
            "source": .string("manual.correction"), "corrects": .string(phrase.recordID), "kind": .string("event"),
            "t_start": .string(received), "t_received": .string(received), "title": .string("更正"),
            "body": .string(phrase.syncText), "capture": .object(["method": .string("manual")]),
            "sensitivity": sensitivity(line.text)
          ]
          try add(edit, start: payload.stamp.created)
        }
      }
    }
    for message in payload.messages ?? [] {
      var record = message.forArchive().record(device: device, source: "android.wechat")
      record.context?.extra?["iphone_id"] = .string(message.id.uuidString)
      record.context?.extra?["iphone_time"] = .string(String(message.start.timeIntervalSinceReferenceDate))
      record.t_start = timestamp.string(from: message.start)
      var wire = try JSONDecoder().decode(DeviceBody.self, from: json(record))
      wire["t_received"] = .string(record.t_start)
      try add(wire, start: message.start)
    }
    var index = StorageZIPIndex(), output = Data(), hashes = [String: String]()
    func file(_ path: String, _ data: Data) throws {
      let header = try index.header(path, bytes: data)
      guard output.count + header.count + data.count <= fileLimit else { throw StorageError.tooLarge }
      output.append(header)
      output.append(data)
      if path != "manifest.json" { hashes[path] = SHA256.hash(data: data).storageHex }
    }
    try file("records.jsonl", stream)
    stream = Data()
    let dates = days.keys.sorted()
    for date in dates {
      if let page = days.removeValue(forKey: date) { try file("days/\(date).md", page) }
    }
    try file("README.md", Data(instructions.utf8))
    guard let first = dates.first, let last = dates.last else { throw StorageError.empty }
    let manifest = ExportManifest(format: "tacit-export", version: 1, exported_at: timestamp.string(from: payload.stamp.created),
                                  record_count: count, date_range: ["from": first, "to": last],
                                  include_private: includePrivate, sha256: hashes, iphone_source: payload.stamp.source,
                                  iphone_generation: payload.stamp.generation)
    try file("manifest.json", json(manifest, pretty: true))
    output.append(try index.finish())
    guard output.count <= fileLimit else { throw StorageError.tooLarge }
    return output
  }

  static func readPhoneExport(_ bytes: Data) throws -> StoragePayload {
    var manifest: ExportManifest?, records: Data?, hashes = [String: String]()
    var days = [String]()
    try StorageZIP.read(bytes) { path, content in
      switch path {
      case "manifest.json":
        guard content.count <= 32 * 1024 * 1024 else { throw StorageError.tooLarge }
        manifest = try JSONDecoder().decode(ExportManifest.self, from: content)
      case "days/":
        guard content.isEmpty else { throw StorageError.invalid }
      default:
        if path == "records.jsonl" { records = content }
        if path.hasPrefix("days/") {
          let day = String(path.dropFirst(5).dropLast(3))
          guard DeviceProtocol.parseRFC3339(day + "T00:00:00Z") != nil else { throw StorageError.invalid }
          days.append(day)
        }
        hashes[path] = SHA256.hash(data: content).storageHex
      }
    }
    guard let manifest, let records, manifest.format == "tacit-export", manifest.version == 1,
          let time = DeviceProtocol.parseRFC3339(manifest.exported_at), manifest.exported_at.count == 24,
          manifest.sha256 == hashes, hashes["README.md"] != nil, records.last == 10,
          let first = days.min(), let last = days.max(), manifest.date_range?["from"] == first,
          manifest.date_range?["to"] == last, (1...200_000).contains(manifest.record_count)
    else { throw StorageError.invalid }

    let decoder = JSONDecoder()
    var roots = [ExportRow](), changes = [String: ExportRow](), seen = Set<String>()
    var device: String?
    for buffer in records.dropLast().split(separator: 10, omittingEmptySubsequences: false) {
      try Task.checkCancellation()
      guard !buffer.isEmpty, buffer.count <= 8 * 1024 * 1024, seen.count < manifest.record_count else { throw StorageError.invalid }
      let row = try ExportRow(decoder.decode(DeviceBody.self, from: Data(buffer)), includePrivate: manifest.include_private)
      guard seen.insert(row.wire).inserted, device == nil || device == row.device else { throw StorageError.invalid }
      device = row.device
      if let parent = row.parent {
        let old = changes[parent]
        var effective = old.map { $0.time > row.time ? $0 : row } ?? row
        effective.isPrivate = row.isPrivate || old?.isPrivate == true
        changes[parent] = effective
      } else { roots.append(row) }
    }
    guard seen.count == manifest.record_count, let device, !roots.isEmpty else { throw StorageError.invalid }
    var groups: [UUID: StorageRecord] = [:], messages = [WeChatEntry]()
    var legacy = 0
    for row in roots {
      let edit = changes.removeValue(forKey: row.wire)
      // Retired Android sources have no iPhone equivalent. Keep validating
      // their identities, privacy and checksums, but never turn them into speech.
      if ExportRow.retired.contains(row.source) { legacy += 1; continue }
      let hidden = row.isPrivate || edit?.isPrivate == true
      let body = edit?.body ?? row.body
      if row.source == "android.wechat" {
        guard let ref = row.ref, let chat = row.chat, !chat.isEmpty, let sender = row.extra["sender"]?.stringValue,
              !sender.isEmpty else { throw StorageError.invalid }
        let item = WeChatEntry(id: row.id, wireID: row.wire, start: row.time, sourceRef: ref, chat: chat, sender: sender,
                               fromMe: row.extra["from_me"] == .int(1), group: row.extra["group"] == .int(1),
                               body: body, redactions: 0, isPrivate: hidden ? true : nil)
        messages.append(item.forArchive())
        continue
      }
      let scene = row.extra["conversation_scene_id"]?.stringValue ?? row.wire
      let talkID = UUID(uuidString: scene) ?? ExportRow.identifier("talk/" + device + "/" + scene)
      let session = row.uuid("iphone_session") ?? talkID
      let phrase = speech(body)
      let original = speech(row.body).text
      let line = StorageLine(id: row.id, start: row.time, duration: row.duration, text: phrase.text, mine: phrase.me,
                             number: phrase.number, pcm: nil, original: original == phrase.text ? nil : original,
                             importedID: row.wire)
      let pinned = row.extra["iphone_highlight"] == .int(1), excluded = row.extra["iphone_excluded"] == .int(1)
      if groups[talkID] == nil {
        groups[talkID] = StorageRecord(id: talkID, session: session, isPrivate: hidden, excluded: excluded, pinned: pinned, lines: [])
      }
      guard groups[talkID]?.session == session else { throw StorageError.invalid }
      if hidden { groups[talkID]?.isPrivate = true }
      if excluded { groups[talkID]?.excluded = true }
      groups[talkID]?.lines.append(line)
    }
    guard changes.isEmpty else { throw StorageError.invalid }
    let stamp = StorageStamp(source: manifest.iphone_source ?? ExportRow.identifier(device),
                             generation: manifest.iphone_generation ?? 0, created: time, removed: [])
    var sorted = Array(groups.values)
    for i in sorted.indices { sorted[i].lines.sort { $0.start < $1.start } }
    var result = StoragePayload(stamp: stamp, records: sorted, messages: messages)
    if result.isEmpty && legacy > 0 { throw StorageError.legacyOnly }
    result.skippedLegacy = legacy
    try result.check(allowAudio: false)
    return result
  }

  private static func speech(_ body: String) -> (text: String, me: Bool, number: Int?) {
    guard !body.contains("\n"), body.hasPrefix("["), body.count >= 14 else { return (body, false, nil) }
    let keys = body.prefix(11)
    guard String(keys).storageMatches(#"\[\d\d:\d\d:\d\d\] "#),
          let colon = body.firstIndex(of: "：") else { return (body, false, nil) }
    let label = String(body[..<colon].dropFirst(11))
    let number = label.hasPrefix("对方 ") ? Int(label.dropFirst(3)) : nil
    guard label == "我" || label == "对方" || number != nil else { return (body, false, nil) }
    return (String(body[body.index(after: colon)...]), label == "我", number)
  }
}

private struct ExportRow {
  let id: UUID
  let wire: String
  let device: String
  let source: String
  let parent: String?
  let time: Date
  let duration: TimeInterval
  let body: String
  var isPrivate: Bool
  let ref: String?
  let chat: String?
  let extra: DeviceBody

  // Android has no local UUID. Map its immutable identity consistently even on
  // another restore, so existing rows and local erasure markers still match.
  static func identifier(_ value: String) -> UUID {
    let hash = SHA256.hash(data: Data(("phone-text/" + value).utf8))
    return hash.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)) }
  }

  func uuid(_ key: String) -> UUID? { extra[key]?.stringValue.flatMap(UUID.init(uuidString:)) }

  static let retired: Set<String> = ["android.usage", "android.notification", "manual.note"]

  init(_ row: DeviceBody, includePrivate: Bool) throws {
    guard let wire = row["id"]?.stringValue, segmentULID(wire), row["schema"] == .int(1),
          let device = row["device"]?.stringValue, device.storageMatches("android-[a-z0-9-]{1,55}"),
          let source = row["source"]?.stringValue,
          ["android.audio", "manual.correction", "android.wechat"].contains(source) || Self.retired.contains(source),
          let title = row["title"]?.stringValue, !title.isEmpty, title.unicodeScalars.count <= 200,
          let text = row["body"]?.stringValue, !text.isEmpty || Self.retired.contains(source), text.unicodeScalars.count <= 200_000,
          let sensitivity = row["sensitivity"]?.stringValue, ["normal", "redacted", "private"].contains(sensitivity),
          sensitivity != "private" || includePrivate,
          let raw = row["t_start"]?.stringValue, let start = DeviceProtocol.parseRFC3339(raw),
          let receipt = row["t_received"]?.stringValue, receipt.count == 24, DeviceProtocol.parseRFC3339(receipt) != nil,
          row["kind"] == .string("span") || row["kind"] == .string("event"),
          row["capture"]?["method"]?.stringValue != nil else { throw StorageError.invalid }
    self.wire = wire
    self.device = device
    self.source = source
    parent = row["corrects"]?.stringValue
    guard (source == "manual.correction") == (parent != nil), parent != wire else { throw StorageError.invalid }
    body = StorageLine.redact(text)
    isPrivate = sensitivity == "private"
    chat = row["context"]?["chat"]?.stringValue.map(StorageLine.redact)
    ref = row["source_ref"]?.stringValue
    let fields = row["context"]?["extra"]?.objectValue ?? [:]
    extra = fields
    id = fields["iphone_id"]?.stringValue.flatMap(UUID.init(uuidString:)) ?? Self.identifier(wire)
    if let seconds = fields["iphone_time"]?.stringValue.flatMap(Double.init),
       abs(seconds - start.timeIntervalSinceReferenceDate) < 0.002 {
      time = Date(timeIntervalSinceReferenceDate: seconds)
    } else { time = start }
    let end = row["t_end"]?.stringValue.flatMap(DeviceProtocol.parseRFC3339)
    guard (row["kind"] != .string("span") || end != nil), end.map({ $0 >= start }) ?? true else { throw StorageError.invalid }
    let length = end?.timeIntervalSince(start) ?? 0
    if let seconds = fields["iphone_duration"]?.stringValue.flatMap(Double.init), abs(seconds - length) < 0.002 {
      duration = seconds
    } else { duration = max(0.001, length) }
  }
}
