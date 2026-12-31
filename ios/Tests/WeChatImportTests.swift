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

    let reopened = try Library(vault: Vault(file: file, key: key))
    let all = try await reopened.weChatEntries()
    XCTAssertEqual(counts, .init(saved: 3, skipped: 1, previous: 0, firstAdded: all.first?.id))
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
    let remaining = try await library.weChatEntries()
    XCTAssertEqual(result, .init(saved: 1, skipped: 0, previous: 3, firstAdded: remaining.first?.id))
    XCTAssertEqual(remaining.map(\.body), ["[链接] https://example.org/"])
  }

  func testChatContextSurvivesReopenAcrossDaysAndKeepsIdenticalMinutesInOrder() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let first = try await prepare(library, makeBatch("""
    ·样本甲
    2026-2-3 23:59
    明天几点到？
    ·样本乙
    2026-2-3 23:59
    九点，在南门。
    ·样本甲
    2026-2-3 23:59
    好的
    """))
    _ = try await library.importWeChat(first, owner: .nobody, name: "排练组")
    let more = try await prepare(library, makeBatch("""
    ·样本甲
    2026-2-3 23:59
    好的
    ·样本乙
    2026-2-4 00:02
    改从北门进吧。
    """))
    XCTAssertEqual(more.naming(nil).remembered, "排练组")
    let counts = try await library.importWeChat(more, owner: nil, name: "")
    let reopened = try Library(vault: Vault(file: file, key: key))
    let hits = try await reopened.searchWeChat("南门")
    let hit = try XCTUnwrap(hits.first)
    let window = try await reopened.weChatContext(around: hit.id, before: 1, after: 1)
    XCTAssertEqual(window?.entries.map(\.body), ["明天几点到？", "九点，在南门。", "好的"])
    XCTAssertEqual(window?.earlier, 0)
    XCTAssertEqual(window?.later, 1)
    let expanded = try await reopened.weChatContext(around: hit.id, before: 0, after: 4)
    XCTAssertEqual(counts, .init(saved: 1, skipped: 0, previous: 1, firstAdded: expanded?.entries.last?.id))
    XCTAssertEqual(expanded?.entries.map(\.body), ["九点，在南门。", "好的", "改从北门进吧。"])
    XCTAssertEqual(expanded?.earlier, 1)
    let chats = try await reopened.savedWeChatChats()
    XCTAssertEqual(chats.map(\.count), [4])
    XCTAssertEqual(chats.first?.latest, expanded?.entries.last?.id)
    try await reopened.eraseWeChat(since: hit.start.addingTimeInterval(-1))
    let deleted = try await reopened.weChatContext(around: hit.id)
    let gone = try await reopened.savedWeChatChats()
    XCTAssertNil(deleted)
    XCTAssertTrue(gone.isEmpty)
  }

  func testSameNameDifferentChatsDoNotShareContextOrResurrectDeletedRows() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    for pair in [["样本甲", "样本乙"], ["样本丙", "样本丁"]] {
      let draft = try await prepare(library, makeBatch("""
      ·\(pair[0])
      2026-2-3 10:00
      \(pair[0])问
      ·\(pair[1])
      2026-2-3 10:02
      \(pair[1])答
      """))
      _ = try await library.importWeChat(draft, owner: .nobody, name: "同名群")
    }
    let groups = try await library.savedWeChatChats()
    XCTAssertEqual(groups.map(\.count), [2, 2])
    let matches = try await library.searchWeChat("样本乙答")
    let entry = try XCTUnwrap(matches.first)
    let transcript = try await library.weChatContext(around: entry.id)
    XCTAssertEqual(transcript?.entries.map(\.body), ["样本甲问", "样本乙答"])
    _ = try await library.eraseWeChat(wireIDs: [entry.wireID])
    let missing = try await library.weChatContext(around: entry.id)
    XCTAssertNil(missing)
    let remaining = try await library.savedWeChatChats()
    XCTAssertEqual(remaining.map(\.count).sorted(), [1, 2])
  }

  func testPartialGroupMatchDoesNotSplitTheNextExactMatchOrJoinAnotherGroup() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    for (i, speakers) in [["甲", "乙"], ["甲", "乙", "丙"], ["乙", "甲"]].enumerated() {
      let text = speakers.map { "·样本\($0)\n2026-2-3 10:0\(i)\n第\(i)轮\($0)" }.joined(separator: "\n")
      let draft = try await prepare(library, makeBatch(text))
      _ = try await library.importWeChat(draft, owner: .nobody, name: i == 0 ? "试灯组" : "")
    }
    let items = try await library.savedWeChatChats()
    XCTAssertEqual(items.map(\.count), [4, 3])
    let id = try XCTUnwrap(items.first?.latest)
    let context = try await library.weChatContext(around: id)
    XCTAssertEqual(context?.entries.map(\.body), ["第0轮甲", "第0轮乙", "第2轮乙", "第2轮甲"])
  }

  func testRestoredMessagesRemainSearchableWithoutGuessingTheirConversation() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let archive = try await prepare(library, makeBatch("·样本甲\n2026-2-3 10:00\n第一行\n·样本乙\n2026-2-3 10:01\n另一个房间"))
    _ = try await library.importWeChat(archive, owner: .nobody, name: "展览组")
    var entries = try await library.weChatEntries()
    entries[1].isPrivate = true
    let restored = try Library(vault: Vault(file: directory.appending(path: "restored.sqlite"), key: key))
    var occupied: Set<UUID> = []
    let ids = try await restored.restoreMessages(entries, blocked: [], occupied: &occupied)
    let recent = try await restored.savedWeChatChats()
    XCTAssertTrue(recent.isEmpty)
    XCTAssertEqual(ids.count, 2)
    let results = try await restored.searchWeChat("第一行")
    XCTAssertEqual(results.map(\.id), [entries[0].id])
    let context = try await restored.weChatContext(around: ids[0])
    XCTAssertEqual(context?.entries.map(\.body), ["第一行"])
    let sync = try await restored.weChatEntries(includePrivate: false)
    XCTAssertEqual(sync.map(\.id), [ids[0]])
  }

  func testLargeConversationOpensAroundTheHitAndCanReachBothEnds() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let lines = (0..<53).map { "·样本甲\n2026-2-3 10:\(String(format: "%02d", $0))\n卡片\($0)" }
    let draft = try await prepare(library, makeBatch(lines.joined(separator: "\n")))
    _ = try await library.importWeChat(draft, owner: .nobody, name: "样本甲")
    let hits = try await library.searchWeChat("卡片25")
    let id = try XCTUnwrap(hits.first?.id)
    let context = try await library.weChatContext(around: id)
    XCTAssertEqual(context?.entries.count, 25)
    XCTAssertEqual(context?.earlier, 13)
    XCTAssertEqual(context?.later, 15)
    XCTAssertEqual(context?.entries.dropFirst(12).first?.id, id)
    let more = try await library.weChatContext(around: id, before: 36, after: 36)
    XCTAssertEqual(more?.entries.first?.body, "卡片0")
    XCTAssertEqual(more?.entries.last?.body, "卡片52")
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

  func testNarrowerForwardCannotPublishAPrivateOrErasedGroupMessage() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let original = "·样本甲\n2026-2-3 10:00\n明天来试灯。\n·样本乙\n2026-2-3 10:01\n在北门碰头。"
    let source = try Library(vault: Vault(file: file, key: key))
    let draft = try await prepare(source, makeBatch(original))
    _ = try await source.importWeChat(draft, owner: .nobody, name: "排练组")
    var messages = try await source.weChatEntries()
    messages[0].isPrivate = true
    for scenario in ["recent", "withdrawn", "private"] {
      let url = directory.appending(path: scenario + ".sqlite")
      let store = try Vault(file: url, key: key)
      let library = try Library(vault: store)
      if scenario == "private" {
        var occupied = Set<UUID>()
        _ = try await library.restoreMessages(messages, blocked: [], occupied: &occupied)
      } else {
        let preview = try await prepare(library, makeBatch(original))
        _ = try await library.importWeChat(preview, owner: .nobody, name: "排练组")
        if scenario == "recent" {
          try await library.eraseWeChat(since: .distantPast)
        } else {
          let published = try await library.weChatEntries()
          _ = try await library.eraseWeChat(wireIDs: [published[0].wireID])
        }
      }
      let reopened = try Library(vault: store)
      let subset = try await prepare(reopened, makeBatch("·样本甲\n2026-2-3 10:00\n明天来试灯。\n·样本甲\n2026-2-3 10:02\n再带一把梯子。"))
      let counts = try await reopened.importWeChat(subset, owner: .nobody, name: "样本甲")
      let visible = try await reopened.weChatEntries(includePrivate: false)
      XCTAssertEqual(counts.saved, 1, scenario)
      XCTAssertFalse(visible.contains { $0.body == messages[0].body }, scenario)
      XCTAssertTrue(visible.contains { $0.body == "再带一把梯子。" })
    }
  }

  func testSameNamedGroupsCanShareOneSenderAndAnIdenticalMinuteWithoutDroppingSpeech() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    for other in ["样本乙", "样本丙"] {
      let text = "·样本甲\n2026-2-3 10:00\n收到\n·\(other)\n2026-2-3 10:00\n\(other)在门口"
      let draft = try await prepare(library, makeBatch(text))
      let counts = try await library.importWeChat(draft, owner: .nobody, name: "同名群")
      XCTAssertEqual(counts.saved, 2)
      let extended = try await prepare(library, makeBatch(text + "\n·\(other)\n2026-2-3 10:01\n好"))
      let more = try await library.importWeChat(extended, owner: nil, name: "")
      XCTAssertEqual(more.saved, 1)
    }
    let chats = try await library.savedWeChatChats()
    XCTAssertEqual(chats.map(\.count), [3, 3])
    let rows = try await library.searchWeChat("收到")
    XCTAssertEqual(Set(rows.map(\.sourceRef)).count, 2)
    for row in rows {
      let context = try await library.weChatContext(around: row.id)
      XCTAssertEqual(context?.entries.count, 3)
      XCTAssertEqual(Set((context?.entries ?? []).map(\.sender)).count, 2)
    }
    let snapshot = try await library.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(snapshot.messages?.count, 6)
  }

  func testExpandedAndNarrowedForwardsKeepTheOverlappingLinesOnce() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let pair = "·样本甲\n2026-2-3 10:00\n纸裁好了\n·样本乙\n2026-2-3 10:01\n收到"
    let larger = pair + "\n·样本丙\n2026-2-3 10:02\n带上颜料"
    for (name, first, second) in [("grow", pair, larger), ("trim", larger, pair)] {
      let url = file.appendingPathExtension(name)
      let library = try Library(vault: Vault(file: url, key: key))
      let initial = try await prepare(library, makeBatch(first))
      _ = try await library.importWeChat(initial, owner: .nobody, name: "版画课")
      let reopened = try Library(vault: Vault(file: url, key: key))
      let next = try await prepare(reopened, makeBatch(second))
      let counts = try await reopened.importWeChat(next, owner: .nobody, name: "")
      XCTAssertEqual(counts.previous, 2, name)
      let all = try await reopened.weChatEntries()
      XCTAssertEqual(all.map(\.body), ["纸裁好了", "收到", "带上颜料"], name)
    }
  }

  func testErasedOwnersReplyCannotReturnOrHideAnotherPersonsReply() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let mine = "·样本甲\n2026-2-3 10:00\n收到"
    let initial = try await prepare(library, makeBatch(mine + "\n·样本乙\n2026-2-3 10:01\n带上颜料"))
    _ = try await library.importWeChat(initial, owner: .sender("样本甲"), name: "样本乙")
    try await library.eraseWeChat(since: .distantPast)
    let reopened = try Library(vault: Vault(file: file, key: key))
    let other = try await prepare(reopened, makeBatch("·样本丙\n2026-2-3 10:00\n收到"))
    let saved = try await reopened.importWeChat(other, owner: .nobody, name: "样本丙")
    XCTAssertEqual(saved.saved, 1)
    let shifted = try await prepare(reopened, makeBatch(mine, zone: TimeZone(secondsFromGMT: 28_800)!))
    let blocked = try await reopened.importWeChat(shifted, owner: .nobody, name: "样本甲")
    XCTAssertEqual(blocked.saved, 0)
    let all = try await reopened.weChatEntries()
    XCTAssertEqual(all.map(\.sender), ["样本丙"])
  }

  func testEarlierSameMinuteImportSplicesBeforeExistingMessageAndKeepsNewestSpeaker() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let tail = "·样本甲\n2026-2-3 13:04\n第二句\n·样本乙\n2026-2-3 13:04\n第三句"
    let short = try await prepare(library, makeBatch(tail))
    _ = try await library.importWeChat(short, owner: .nobody, name: "工作坊")
    let longer = try await prepare(library, makeBatch("·样本甲\n2026-2-3 13:04\n第一句\n" + tail))
    _ = try await library.importWeChat(longer, owner: nil, name: "")
    let reopened = try Library(vault: Vault(file: file, key: key))
    let entries = try await reopened.weChatEntries()
    XCTAssertEqual(entries.map(\.body), ["第一句", "第二句", "第三句"])
    let context = try await reopened.weChatContext(around: entries[1].id)
    XCTAssertEqual(context?.entries.map(\.body), entries.map(\.body))
    let chats = try await reopened.savedWeChatChats()
    XCTAssertEqual(chats.first?.lastSpeaker, "样本乙")
  }

  func testOutdatedReviewCannotSilentlyReassignAuthors() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let original = try await prepare(library, makeBatch("·样本甲\n2026-2-3 10:00\n见过。\n·样本乙\n2026-2-3 10:01\n好。"))
    _ = try await library.importWeChat(original, owner: .nobody, name: "练习组")
    let preview = try await prepare(library, makeBatch("·样本甲\n2026-2-3 11:00\n先前一份。"))
    XCTAssertFalse(preview.asksWho)
    let other = try await prepare(library, makeBatch("·样本甲\n2026-2-3 11:04\n傍晚。\n·样本丙\n2026-2-3 11:05\n好。"))
    _ = try await library.importWeChat(other, owner: .sender("样本甲"), name: "样本丙")
    do {
      _ = try await library.importWeChat(preview, owner: nil, name: "样本甲")
      XCTFail("A review may not change authorship silently.")
    } catch LocalError.changed {}
    let stored = try await library.searchWeChat("先前一份。")
    XCTAssertTrue(stored.isEmpty)
  }

  func testInvalidRowsAndOversizedNamesCannotPoisonAnExistingBackup() async throws {
    let (directory, file, key) = try temporaryVault()
    defer { try? FileManager.default.removeItem(at: directory) }
    let library = try Library(vault: Vault(file: file, key: key))
    let original = try await prepare(library, makeBatch("·样本甲\n2026-2-3 10:00\n装框完成。"))
    _ = try await library.importWeChat(original, owner: .nobody, name: "样本甲")
    for text in ["·样本乙\n2026-2-3 10:01\n \n·样本甲\n2026-2-3 10:02\n下一条。",
                 "·样本乙\n2026-2-3 10:03\n" + String(repeating: "a", count: 256_001),
                 "·" + String(repeating: "音", count: 2800) + "\n2026-2-3 10:05\n短句。"] {
      do {
        let draft = try await prepare(library, makeBatch(text))
        _ = try await library.importWeChat(draft, owner: .nobody, name: "同名群")
        XCTFail("An invalid archive must not commit any rows.")
      } catch StorageError.invalid {}
    }
    let normal = try await prepare(library, makeBatch("·样本乙\n2026-2-3 10:06\n第二条。\n·样本丙\n2026-2-3 10:07\n第三条。"))
    do {
      _ = try await library.importWeChat(normal, owner: .nobody, name: String(repeating: "画", count: 2800))
      XCTFail("An oversized name must be editable before saving.")
    } catch StorageError.tooLarge {}
    let payload = try await library.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(payload.messages?.map(\.body), ["装框完成。"])
    let saved = try await library.importWeChat(normal, owner: .nobody, name: "试画")
    XCTAssertEqual(saved.saved, 2)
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
