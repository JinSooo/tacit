import Compression
import Foundation
import Testing
@testable import CollectorCore

@Suite struct WeChatForwardTests {
  private struct Fixtures: Decodable {
    struct Parse: Decodable {
      struct Message: Decodable {
        let sender: String
        let body: String
        let instant: String
      }
      let id: String
      let zone: String
      let text: String
      let messages: [Message]?
    }
    struct Skip: Decodable { let body: String; let skip: Bool }
    struct Ref: Decodable {
      let chat: String
      let sender: String
      let from_me: Int
      let minute: String
      let body: String
      let occurrence: Int
      let expected: String
    }
    let parse: [Parse]
    let skip: [Skip]
    let source_ref: [Ref]
  }

  private func fixtures() throws -> Fixtures {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/wechat-forward.json").standardizedFileURL
    return try JSONDecoder().decode(Fixtures.self, from: Data(contentsOf: url))
  }

  @Test func parseSharedFixtures() throws {
    let clock = ISO8601DateFormatter()
    for example in try fixtures().parse {
      let zone = try #require(TimeZone(identifier: example.zone))
      let messages = WeChatForward.parse(example.text, zone: zone)
      #expect(messages?.map(\.sender) == example.messages?.map(\.sender), Comment(rawValue: example.id))
      #expect(messages?.map(\.body) == example.messages?.map(\.body), Comment(rawValue: example.id))
      #expect(messages?.map { clock.string(from: $0.time) } == example.messages?.map(\.instant),
              Comment(rawValue: example.id))
    }
  }

  @Test func skipSharedFixtures() throws {
    for example in try fixtures().skip {
      #expect(WeChatForward.skipsMedia(example.body) == example.skip, Comment(rawValue: example.body))
    }
  }

  @Test func sourceRefSharedFixtures() throws {
    for example in try fixtures().source_ref {
      let ref = WeChatForward.sourceRef(chat: example.chat, sender: example.sender, fromMe: example.from_me == 1,
                                        minute: example.minute, body: example.body, occurrence: example.occurrence)
      #expect(ref == example.expected, Comment(rawValue: example.chat))
    }
  }

  @Test func resolvesLocalMinutesThroughDaylightSavingChanges() throws {
    let zone = try #require(TimeZone(identifier: "America/Los_Angeles"))
    let body = "·小松\n2026-03-08 2:18\n样例一\n\n·小松\n2026-11-01 1:15\n样例二"
    let parsed = try #require(WeChatForward.parse(body, zone: zone))
    let clock = ISO8601DateFormatter()
    #expect(parsed.map(\.localMinute) == ["2026-03-08 02:18", "2026-11-01 01:15"])
    #expect(parsed.map { clock.string(from: $0.time) } == ["2026-03-08T10:18:00Z", "2026-11-01T08:15:00Z"])
  }

  @Test func oneOtherSpeakerStaysDirectWhenTheChatUsesADifferentName() throws {
    let body = "·小桥\n2026-12-1 10:21\n样品已经签收\n"
    let batch = WeChatForwardBatch(try #require(WeChatForward.parse(body)))
    let records = batch.records(chat: "样品联系人", ownerKeys: [], device: "example-mac", app: "com.tencent.xinWeChat")
    let message = try #require(records.first)
    #expect(message.context?.chat == "样品联系人")
    #expect(message.context?.extra?["sender"] == .string("小桥"))
    #expect(message.context?.extra?["from_me"] == .integer(0))
    #expect(message.context?.extra?["group"] == .integer(0))
  }

  @Test func savedRecordMatchesMacContractAndKeepsItsRefThroughRedaction() throws {
    let zone = try #require(TimeZone(identifier: "Asia/Shanghai"))
    let body = """
    ·  小松
    2026年02月03日 1:02
    https://sample:secret@example.org/

    ·小松
    2026-2-3 01:02
    https://sample:secret@example.org/

    ·小桥
    2026-2-3 01:03
    [Image] sample.jpg

    ·小桥
    2026-2-3 01:04
    样例
    """
    let messages = try #require(WeChatForward.parse(body, zone: zone))
    let batch = WeChatForwardBatch(messages)
    let records = batch.records(chat: "小桥", ownerKeys: [WeChatForward.speakerKey("小松")],
                                device: "example-mac", app: "com.tencent.xinWeChat")
    #expect(batch.skipped == 1)
    #expect(batch.speakers == ["小松", "小桥"])
    #expect(records.count == 3)
    let first = try #require(records.first)
    #expect(first.id.count == 26)
    #expect(first.schema == 1)
    #expect(first.device == "example-mac")
    #expect(first.source == "mac.wechat")
    #expect(first.kind == "event")
    #expect(first.t_start == LocalTime.iso(messages[0].time))
    #expect(ViewerTime.parse(first.t_start) == ISO8601DateFormatter().date(from: "2026-02-02T17:02:00Z"))
    #expect(first.t_end == nil)
    #expect(first.people == nil)
    #expect(first.title == "微信 · 小桥 · 我")
    #expect(first.body == "https://sample:secret@example.org/")
    #expect(first.context == RecordContext(app: "com.tencent.xinWeChat", chat: "小桥", extra: [
      "sender": .string("我"), "from_me": .integer(1), "group": .integer(0), "import": .string("forward"),
    ]))
    #expect(first.capture == Capture(method: "file"))
    #expect(first.sensitivity == "normal")
    #expect(first.redactions == nil)
    let ref = WeChatForward.sourceRef(chat: "小桥", sender: "小松", fromMe: true,
                                     minute: "2026-02-03 01:02", body: first.body, occurrence: 0)
    #expect(first.source_ref == ref)
    let clean = RecordRedaction.record(first)
    #expect(clean.source_ref == ref)
    #expect(clean.body != first.body)
    #expect(records[1].source_ref == WeChatForward.sourceRef(chat: "小桥", sender: "小松", fromMe: true,
                                                            minute: "2026-02-03 01:02", body: first.body, occurrence: 1))
    #expect(records[2].context?.extra?["from_me"] == .integer(0))
    let group = batch.records(chat: String(repeating: "例", count: 300), ownerKeys: [], device: "example-mac",
                              app: "com.tencent.xinWeChat")
    #expect(group.first?.title.count == 200)
    #expect(group.first?.context?.extra?["group"] == .integer(1))
  }
}

@Suite struct WeChatForwardArchiveTests {
  private let plain = "·小松\n2026-12-1 10:21\n样例正文\n"
  private let zone = TimeZone(secondsFromGMT: 0)!

  @Test func sharedTranscriptNamesBeatLongerAttachments() throws {
    struct Fixtures: Decodable { let archive_transcript_names: [String] }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/wechat-forward.json").standardizedFileURL
    let names = try JSONDecoder().decode(Fixtures.self, from: Data(contentsOf: url)).archive_transcript_names
    for name in names {
      let entries = [ZipEntry("attachment.txt", text: plain + plain), ZipEntry("export/" + name, text: plain)]
      #expect(try read(zip(entries))?.map(\.body) == ["样例正文"], Comment(rawValue: name))
    }
  }

  @Test func storedRootBeatsAttachmentTextAndDeflatedAttachments() throws {
    let name = "Images, videos, and files in chat history/"
    let entries = [
      ZipEntry(name + "image.png", plain: Data([0x00, 0x01]), packed: Data([0xFF]), method: 8),
      ZipEntry(name + "聊天记录.txt", text: plain.replacingOccurrences(of: "正文", with: "附件")),
      ZipEntry("聊天记录.txt", text: plain),
    ]
    let messages = try read(zip(entries))
    #expect(messages?.map(\.body) == ["样例正文"])
  }

  @Test func deflatedEnglishTranscriptAndDataDescriptor() throws {
    let body = "·小松\n2026-12-1 10:21\n" + String(repeating: "fictional text ", count: 90) + "end"
    let bytes = Data(body.utf8)
    let packed = try deflate(bytes)
    #expect(packed.count < bytes.count)
    let entry = ZipEntry("Chat History.txt", plain: bytes, packed: packed, method: 8, flags: 0x0808)
    #expect(try read(zip([entry]))?.map(\.body) == [String(repeating: "fictional text ", count: 90) + "end"])
  }

  @Test func deflatedTranscriptSpansMultipleInputChunks() throws {
    var state: UInt64 = 31
    let body = String(decoding: (0..<190_000).map { _ in
      state = state &* 6364136223846793005 &+ 1
      return UInt8(33 + (state >> 32) % 90)
    }, as: UTF8.self)
    let bytes = Data(("·小松\n2026-12-1 10:21\n" + body).utf8)
    let packed = try deflate(bytes)
    #expect(packed.count > 64 * 1024)
    let entry = ZipEntry("Chat History.txt", plain: bytes, packed: packed, method: 8)
    #expect(try read(zip([entry]))?.first?.body == body)
  }

  @Test func gb18030NameAndText() throws {
    let legacyName = try #require(Data(base64Encoded: "wcTM7LzHwrwudHh0"))
    let legacyText = try #require(Data(base64Encoded: "oaTQocvJCjIwMjYtMTItMSAxMDoyMQrR+cD91f3OxAo="))
    let exact = ZipEntry("unused.txt", rawName: legacyName, plain: legacyText, flags: 0)
    let longer = ZipEntry("notes.txt", text: plain + plain)
    #expect(try read(zip([longer, exact]))?.map(\.body) == ["样例正文"])
    let invalidUTF8 = ZipEntry("unused.txt", rawName: legacyName, plain: legacyText, flags: 0x0800)
    #expect(try read(zip([invalidUTF8, longer]))?.count == 2)
  }

  @Test func usesTheFallbackWithMostMessagesAndIgnoresAnOversizedCandidate() throws {
    let entries = [
      ZipEntry("attachment/notes.txt", text: plain),
      ZipEntry("large.txt", plain: Data(plain.utf8), claimedSize: 16 * 1024 * 1024 + 1),
      ZipEntry("nested/unknown.TXT", text: plain + plain + plain),
    ]
    #expect(try read(zip(entries))?.count == 3)
    #expect(try read(zip([ZipEntry("nested/聊天記錄.txt", text: plain), entries[2]]))?.count == 1)
  }

  @Test func rejectsUnreadableExactEntriesAndNonArchives() throws {
    let bytes = Data(plain.utf8)
    let packed = try deflate(bytes)
    let extra64 = Data([1, 0, 0, 0])
    let invalid = [
      ZipEntry("聊天记录.txt", plain: bytes, claimedSize: 16 * 1024 * 1024 + 1),
      ZipEntry("聊天记录.txt", plain: bytes, crc: 1234),
      ZipEntry("聊天记录.txt", plain: bytes, packed: packed, method: 8, claimedSize: 1),
      ZipEntry("聊天记录.txt", plain: bytes, flags: 0x0801),
      ZipEntry("聊天记录.txt", plain: bytes, extra: extra64),
    ]
    for entry in invalid {
      #expect(try read(zip([entry, ZipEntry("fallback.txt", text: plain)])) == nil)
    }
    #expect(try read(Data("not a zip".utf8)) == nil)
  }

  private func read(_ data: Data) throws -> [WeChatForwardMessage]? {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    let path = directory.appendingPathComponent("fixture.zip")
    try data.write(to: path)
    return WeChatForwardArchive.read(path, zone: zone)
  }

  private func deflate(_ data: Data) throws -> Data {
    var result = Data(count: data.count + 1024)
    let count = result.withUnsafeMutableBytes { (target: UnsafeMutableRawBufferPointer) in
      data.withUnsafeBytes { (source: UnsafeRawBufferPointer) in
        compression_encode_buffer(target.bindMemory(to: UInt8.self).baseAddress!, target.count,
                                  source.bindMemory(to: UInt8.self).baseAddress!, source.count, nil, COMPRESSION_ZLIB)
      }
    }
    try #require(count > 0)
    return Data(result.prefix(count))
  }
}

private struct ZipEntry {
  let name: Data
  let flags: UInt16
  let method: UInt16
  let crc: UInt32
  let size: UInt32
  let packed: Data
  let extra: Data

  init(_ name: String, text: String) {
    self.init(name, plain: Data(text.utf8))
  }

  init(_ name: String, rawName: Data? = nil, plain: Data, packed: Data? = nil, method: UInt16 = 0,
       flags: UInt16 = 0x0800, claimedSize: UInt32? = nil, crc: UInt32? = nil, extra: Data = Data()) {
    self.name = rawName ?? Data(name.utf8)
    self.size = claimedSize ?? UInt32(plain.count)
    self.packed = packed ?? plain
    self.flags = flags
    self.method = method
    self.extra = extra
    self.crc = crc ?? ~plain.reduce(UInt32.max) { crc, byte in
      (0..<8).reduce(crc ^ UInt32(byte)) { value, _ in
        (value >> 1) ^ ((value & 1) == 0 ? 0 : 0xEDB88320)
      }
    }
  }
}

private func zip(_ entries: [ZipEntry]) -> Data {
  var archive = Data(), directory = Data()
  for entry in entries {
    let offset = UInt32(archive.count)
    let packed = UInt32(entry.packed.count)
    let nameSize = UInt16(entry.name.count), extraSize = UInt16(entry.extra.count)
    let descriptor = entry.flags & 0x0008 != 0
    archive.write(UInt32(0x04034B50))
    archive.write(UInt16(20), entry.flags, entry.method, 0, 0)
    archive.write(descriptor ? UInt32(0) : entry.crc, descriptor ? 0 : packed, descriptor ? 0 : entry.size)
    archive.write(nameSize, extraSize)
    archive.append(entry.name)
    archive.append(entry.extra)
    archive.append(entry.packed)
    if descriptor { archive.write(UInt32(0x08074B50), entry.crc, packed, entry.size) }

    directory.write(UInt32(0x02014B50))
    directory.write(UInt16(20), 20, entry.flags, entry.method, 0, 0)
    directory.write(entry.crc, packed, entry.size)
    directory.write(nameSize, extraSize, 0, 0, 0)
    directory.write(UInt32(0), offset)
    directory.append(entry.name)
    directory.append(entry.extra)
  }
  let offset = UInt32(archive.count)
  let count = UInt16(entries.count)
  archive.append(directory)
  archive.write(UInt32(0x06054B50))
  archive.write(UInt16(0), 0, count, count)
  archive.write(UInt32(directory.count), offset)
  archive.write(UInt16(0))
  return archive
}

private extension Data {
  mutating func write<T: FixedWidthInteger>(_ values: T...) {
    for value in values {
      var value = value.littleEndian
      Swift.withUnsafeBytes(of: &value) { append(contentsOf: $0) }
    }
  }
}
