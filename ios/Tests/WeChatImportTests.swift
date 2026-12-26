import CryptoKit
import XCTest
@testable import Tacit

final class WeChatImportTests: XCTestCase {
  private func fixture(_ name: String, _ kind: String) throws -> URL {
    try XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: kind))
  }

  func testSharedForwardContract() throws {
    struct Fixtures: Decodable {
      struct Parse: Decodable {
        struct Message: Decodable { let sender, body, instant: String }
        let id, zone, text: String
        let messages: [Message]?
      }
      struct Skip: Decodable { let body: String; let skip: Bool }
      struct Reference: Decodable {
        let chat, sender, minute, body, expected: String
        let from_me, occurrence: Int
      }
      let parse: [Parse]
      let skip: [Skip]
      let source_ref: [Reference]
    }
    let data = try Data(contentsOf: fixture("WeChatForwardFixtures", "json"))
    let fixtures = try JSONDecoder().decode(Fixtures.self, from: data)
    let clock = ISO8601DateFormatter()
    for example in fixtures.parse {
      let parsed = WeChatForward.parse(example.text, zone: try XCTUnwrap(TimeZone(identifier: example.zone)))
      XCTAssertEqual(parsed?.map(\.sender), example.messages?.map(\.sender), example.id)
      XCTAssertEqual(parsed?.map(\.body), example.messages?.map(\.body), example.id)
      XCTAssertEqual(parsed?.map { clock.string(from: $0.time) }, example.messages?.map(\.instant), example.id)
    }
    for example in fixtures.skip {
      XCTAssertEqual(WeChatForward.skipsMedia(example.body), example.skip)
    }
    for example in fixtures.source_ref {
      XCTAssertEqual(WeChatForward.sourceRef(chat: example.chat, sender: example.sender, fromMe: example.from_me == 1,
                                             minute: example.minute, body: example.body, occurrence: example.occurrence),
                     example.expected)
    }
  }

  func testSelectedArchiveOnlyReadsTheNamedTranscriptAndRejectsBadData() throws {
    let archive = try fixture("WeChatFictionalForward", "zip")
    let (directory, _, _) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let archiveFolder = directory.appending(path: "picked")
    try FileManager.default.createDirectory(at: archiveFolder, withIntermediateDirectories: false)
    let selected = archiveFolder.appending(path: "forward.zip")
    try FileManager.default.copyItem(at: archive, to: selected)
    let parsed = try XCTUnwrap(WeChatPickedArchive.read(selected))
    XCTAssertEqual(parsed.messages.map(\.body), ["Hello from the archive", "[文件] 样本.pdf"])
    let invalid = archiveFolder.appending(path: "corrupt.zip")
    var bytes = try Data(contentsOf: archive)
    // Change the entry's central directory CRC without modifying its compressed body.
    let entries = bytes.indices.dropLast(4).filter { bytes[$0..<($0 + 4)].elementsEqual([0x50, 0x4b, 0x01, 0x02]) }
    let transcript = try XCTUnwrap(entries.last)
    bytes[transcript + 16] ^= 0x01
    try bytes.write(to: invalid)
    XCTAssertNil(WeChatPickedArchive.read(invalid))
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appending(path: "tacit-sample-attachment.png").path))
    let wrong = archiveFolder.appending(path: "wrong.zip")
    try Data("ordinary text".utf8).write(to: wrong)
    XCTAssertNil(WeChatPickedArchive.read(wrong))
  }

  func testPersistenceReadingSearchRedactionAndRetry() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let zone = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
    let secret = "sk-" + String(repeating: "F0x", count: 7)
    let batch = try makeBatch("""
    ·样本松
    2026年2月3日 23:59
    好的

    ·样本松
    2026年2月3日 23:59
    好的

    ·样本桥
    2026年2月4日 00:01
    Map PIN \(secret)

    ·样本河
    2026年2月4日 00:02
    [视频] 片段.mp4
    """, zone: zone)
    let draft = try await prepare(library, batch)
    XCTAssertTrue(draft.asksWho)
    XCTAssertTrue(draft.naming(.sender("样本松")).asksName)
    XCTAssertEqual(draft.previews.map(\.body), ["好的", "好的", "Map PIN [已脱敏:OpenAI]"])
    let counts = try await library.importWeChat(draft, owner: .sender("样本松"), name: "样本小组")
    XCTAssertEqual(counts, .init(saved: 3, skipped: 1, previous: 0))

    let reopened = try Library(vault: Vault(file: file, key: key))
    let all = try await reopened.weChatEntries()
    XCTAssertEqual(all.map(\.body), draft.previews.map(\.body))
    XCTAssertEqual(all.map(\.sender), ["我", "我", "样本桥"])
    XCTAssertEqual(Set(all.map(\.sourceRef)).count, 3)
    XCTAssertTrue(all.allSatisfy(\.group))
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let dates = try await reopened.weChatDates(calendar: calendar)
    XCTAssertEqual(dates.count, 2)
    let day = try await reopened.weChatEntries(on: dates[0], calendar: calendar)
    XCTAssertEqual(day.map(\.body), ["好的", "好的"])
    let bodyMatches = try await reopened.searchWeChat("map pin")
    let nameMatches = try await reopened.searchWeChat("样本小组")
    let secretMatches = try await reopened.searchWeChat(secret)
    XCTAssertEqual(bodyMatches.map(\.id), [all[2].id])
    XCTAssertEqual(nameMatches.map(\.id), [all[2].id, all[0].id, all[1].id])
    XCTAssertTrue(secretMatches.isEmpty)
    let record = all[2].record(device: "sample-iphone", source: "ios.wechat")
    XCTAssertEqual(record.id, all[2].wireID)
    XCTAssertEqual(record.context?.extra?["import"], .string("forward"))
    XCTAssertEqual(record.sensitivity, "redacted")
    XCTAssertEqual(record.redactions, 1)
    XCTAssertEqual(record.source_ref, WeChatForward.sourceRef(
      chat: "样本小组", sender: "样本桥", fromMe: false, minute: "2026-02-04 00:01", body: "Map PIN \(secret)", occurrence: 0
    ))
    let database = try Data(contentsOf: file)
    let wal = try Data(contentsOf: URL(fileURLWithPath: file.path + "-wal"))
    for value in [secret, "Map PIN", "样本小组", record.source_ref!] {
      XCTAssertNil(database.range(of: Data(value.utf8)))
      XCTAssertNil(wal.range(of: Data(value.utf8)))
    }

    guard case .previous(let previous) = try await reopened.prepareWeChatImport(batch) else {
      return XCTFail("Whole batch should be recognized after reopening")
    }
    XCTAssertEqual(previous, .init(saved: 0, skipped: 1, previous: 3))
    let repeated = try await reopened.importWeChat(draft, owner: .nobody, name: "改名")
    XCTAssertEqual(repeated, previous)
  }

  func testOwnerAndGroupMemoryWithOverlappingBatchesAndTombstones() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let original = """
    ·样本狐
    2026-2-3 10:00
    好的

    ·样本桥
    2026-2-3 10:00
    好的

    ·样本河
    2026-2-3 10:01
    样本说明
    """
    let first = try await prepare(library, makeBatch(original))
    let size = try await library.importWeChat(first, owner: .nobody, name: "排练组")
    XCTAssertEqual(size.saved, 3)
    try await library.eraseWeChat(since: .distantPast)
    let expanded = try makeBatch(original + "\n\n·样本河\n2026-2-3 10:02\n[链接] https://example.org/")
    let overlap = try await prepare(library, expanded)
    XCTAssertFalse(overlap.asksWho)
    XCTAssertFalse(overlap.naming(nil).asksName)
    XCTAssertEqual(overlap.naming(nil).remembered, "排练组")
    let result = try await library.importWeChat(overlap, owner: nil, name: "")
    XCTAssertEqual(result, .init(saved: 1, skipped: 0, previous: 3))
    let remaining = try await library.weChatEntries()
    XCTAssertEqual(remaining.map(\.body), ["[链接] https://example.org/"])
  }

  func testOnlyMediaAndOwnerConfirmationDoNotWrite() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let media = try makeBatch("·样本狐\n2026-2-3 10:00\n[Photo] Sample image.jpg")
    guard case .onlyMedia = try await library.prepareWeChatImport(media) else {
      return XCTFail("Only-media archive should not be saved")
    }
    let message = try await prepare(library, makeBatch("·样本狐\n2026-2-3 10:00\n[Emm]"))
    do {
      _ = try await library.importWeChat(message, owner: nil, name: "样本狐")
      XCTFail("An unfamiliar sender must be confirmed")
    } catch LocalError.changed {}
    let entries = try await library.weChatEntries()
    XCTAssertTrue(entries.isEmpty)
    let count = try await library.importWeChat(message, owner: .nobody, name: "样本狐")
    XCTAssertEqual(count.saved, 1)
  }

  private func makeBatch(_ text: String, zone: TimeZone = TimeZone(secondsFromGMT: 0)!) throws -> WeChatForwardBatch {
    WeChatForwardBatch(try XCTUnwrap(WeChatForward.parse(text, zone: zone)))
  }

  private func prepare(_ library: Library, _ batch: WeChatForwardBatch) async throws -> WeChatImportDraft {
    if case .review(let draft) = try await library.prepareWeChatImport(batch) { return draft }
    throw LocalError.changed
  }

  private func temporaryVault() throws -> (URL, URL, SymmetricKey) {
    let directory = FileManager.default.temporaryDirectory.appending(path: "TacitWeChatTests-\(UUID())")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    return (directory, directory.appending(path: "wechat.sqlite"), SymmetricKey(size: .bits256))
  }
}
