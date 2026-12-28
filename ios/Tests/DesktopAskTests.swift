import XCTest
@testable import Tacit

final class DesktopAskTests: XCTestCase {
  private static let root = "01JV0000000000000000000001"
  private static let revision = "01JV0000000000000000000002"
  private static let newer = "01JV0000000000000000000003"
  private static let start = "2026-09-23T09:07:06.123+08:00"
  private static let quote = "…蓝色展板在北门…"
  private static let zeroRows = Data(#"{"status":"not_found","queries":[]}"#.utf8)

  func testComputerRequestUsesPhoneLanguageZoneAndBoundedHistory() async throws {
    var history = DesktopAsk.History()
    for n in 1...5 { history.append(question: "展板 \(n)", reply: try Self.answered()) }
    let result = try await DesktopAsk.send("  展板在哪里？  ", history: history, language: .zh,
                                           zone: try XCTUnwrap(TimeZone(identifier: "Asia/Taipei"))) { op, data in
      XCTAssertEqual(op, "ask")
      let body = try Self.object(data)
      XCTAssertEqual(Set(body.keys), ["question", "history", "language", "scope"])
      XCTAssertEqual(body["question"] as? String, "展板在哪里？")
      XCTAssertEqual(body["language"] as? String, "zh")
      XCTAssertEqual(body["scope"] as? [String: String], ["time_zone": "Asia/Taipei"])
      let turns = try XCTUnwrap(body["history"] as? [[String: String]])
      XCTAssertEqual(turns.compactMap { $0["question"] }, ["展板 3", "展板 4", "展板 5"])
      XCTAssertTrue(turns.allSatisfy { $0["answer"] == "蓝色展板在北门。" })
      return Self.zeroRows
    }
    XCTAssertTrue(result.sentences.isEmpty)
  }

  func testOlderComputerRetriesOnlyWithoutTimeZone() async throws {
    let log = Requests()
    _ = try await DesktopAsk.send("Where is the display?", history: .init(), language: .en,
                                   zone: try XCTUnwrap(TimeZone(secondsFromGMT: 0))) { op, data in
      XCTAssertEqual(op, "ask")
      await log.record(data)
      if let scope = try Self.object(data)["scope"] as? [String: String] {
        XCTAssertEqual(scope, ["time_zone": "UTC"])
        throw DeviceClientError.operationError(op: op, status: 400, message: nil)
      }
      return Self.zeroRows
    }
    let requests = await log.bodies
    XCTAssertEqual(requests.count, 2)
    var initial = try Self.object(requests[0])
    initial.removeValue(forKey: "scope")
    XCTAssertEqual(initial as NSDictionary, try Self.object(requests[1]) as NSDictionary)
  }

  func testNoRetryOnPermissionFailureOrInvalidQuestion() async throws {
    let log = Requests()
    let send: HubRequest = { op, body in
      await log.record(body)
      throw DeviceClientError.operationError(op: op, status: 403, message: nil)
    }
    do {
      _ = try await DesktopAsk.send("展板", history: .init(), language: .zh, zone: .current, using: send)
      XCTFail("Expected denied access")
    } catch { XCTAssertTrue(DesktopAsk.accessDenied(error)) }
    do {
      _ = try await DesktopAsk.send("展\u{7}板", history: .init(), language: .zh, zone: .current, using: send)
      XCTFail("Expected validation error")
    } catch DesktopAskFailure.invalidQuestion {}
    let requests = await log.bodies
    XCTAssertEqual(requests.count, 1)
    XCTAssertNotNil(DesktopAsk.question(String(repeating: "🟦", count: DesktopAsk.maxQuestion)))
    XCTAssertNil(DesktopAsk.question(String(repeating: "展", count: DesktopAsk.maxQuestion + 1)))
  }

  @MainActor func testChangedProjectionRejectsInFlightReplyAndBlocksFurtherRequests() async throws {
    let token = DesktopAskAccess(vault: ObjectIdentifier(self), connection: 1, hub: "fictional-hub",
                                 device: "fictional-phone", revision: 1, projection: UUID(), zone: .current)
    let access = AccessBox(token)
    let updated = DesktopAskAccess(vault: token.vault, connection: token.connection, hub: token.hub,
                                   device: token.device, revision: token.revision, projection: UUID(), zone: token.zone)
    let log = Requests()
    let send = token.guardRequest({ _, data in
      await log.record(data)
      await access.update(updated)
      return Self.zeroRows
    }, current: { access.value })
    do {
      _ = try await DesktopAsk.send("展板", history: .init(), language: .zh, zone: .current, using: send)
      XCTFail("The retired viewer must not receive a reply")
    } catch DesktopAskFailure.accessChanged {}
    access.update(nil)
    do {
      _ = try await DesktopAsk.send("展板", history: .init(), language: .zh, zone: .current, using: send)
      XCTFail("The revoked viewer must not send another question")
    } catch DesktopAskFailure.accessChanged {}
    let requests = await log.bodies
    XCTAssertEqual(requests.count, 1)
  }

  func testReplyKeepsOnlySentencesThatHaveUnambiguousEvidence() throws {
    let answer = try Self.answered()
    XCTAssertEqual(answer.sentences.map(\.text), ["蓝色展板在北门。"])
    XCTAssertEqual(answer.sentences.first?.cites, [1])
    XCTAssertEqual(Set(answer.evidence.keys), [1])
    XCTAssertEqual(answer.evidence[1]?.version, Self.revision)

    let error = try JSONDecoder().decode(DesktopAsk.Reply.self, from: Data(
      #"{"status":"error","error":"quota","until":"2026-09-24T00:00:00.000Z","queries":[]}"#.utf8))
    XCTAssertEqual(error.error, "quota")
    XCTAssertNotNil(error.until)
    XCTAssertTrue(error.sentences.isEmpty)
  }

  func testOriginalReassemblesExactVersionAndIgnoresLaterCorrection() async throws {
    let citation = try XCTUnwrap(Self.answered().evidence[1])
    let prefix = "展柜旁。\n\n蓝色展板"
    let suffix = "在北门。\n出口往东。"
    let body = prefix + suffix
    let read = try await DesktopAskOriginal.read(citation) { op, data in
      XCTAssertEqual(op, "records.get")
      let args = try Self.object(data)
      XCTAssertEqual(args["ids"] as? [String], [Self.root])
      XCTAssertEqual(args["include_corrections"] as? Bool, true)
      XCTAssertNil(args["include_private"])
      switch args["cursor"] as? String {
      case nil:
        return try Self.wire(["records": [Self.version(Self.root, "旧版本")], "next_cursor": "first"])
      case "first":
        let first = Self.version(Self.revision, prefix, offset: 0, total: body.unicodeScalars.count)
        return try Self.wire(["records": [["id": Self.root, "corrections": [first]]], "next_cursor": "second"])
      default:
        let second = Self.version(Self.revision, suffix, offset: prefix.unicodeScalars.count, total: body.unicodeScalars.count)
        let newer = Self.version(Self.newer, "最新版本在西门。")
        return try Self.wire(["records": [["id": Self.root, "corrections": [second, newer]]]])
      }
    }
    let record = try XCTUnwrap(read)
    XCTAssertEqual(record.body, body)
    XCTAssertEqual((record.body as NSString).substring(with: try XCTUnwrap(record.highlight)), "蓝色展板在北门")
  }

  func testOriginalNeverSubstitutesAPrivateOrMissingVersion() async throws {
    let citation = try XCTUnwrap(Self.answered().evidence[1])
    for rows: [[String: Any]] in [
      [],
      [Self.version(Self.root, "有公开原文")],
      [["id": Self.root, "redacted_private": true]],
      [Self.version(Self.root, "有公开原文"), ["id": Self.root, "corrections": [["id": Self.revision, "redacted_private": true]]]]
    ] {
      let reply = try Self.wire(["records": rows])
      let loaded = try await DesktopAskOriginal.read(citation) { _, _ in reply }
      XCTAssertNil(loaded)
    }
  }

  func testHighlightRequiresAUniqueMatchAndPreservesOriginalWhitespace() throws {
    let body = "📘开头\n[09:07:06] 我：先核对\n\t展板。"
    let range = try XCTUnwrap(DesktopAskQuote.range(of: "…先核对 展板。…", in: body))
    XCTAssertEqual((body as NSString).substring(with: range), "先核对\n\t展板。")
    XCTAssertNil(DesktopAskQuote.range(of: "哈哈", in: "哈哈哈"))
    XCTAssertNil(DesktopAskQuote.range(of: "展板", in: "展板和另一块展板"))
    XCTAssertNil(DesktopAskQuote.range(of: "…", in: body))
  }

  func testSharedOriginalsKeepClocksAndSearchMatchesWhenLayingOutSpeakers() throws {
    let speech = "[11:06:52] 我：🗺️ 按省下载。\n[11:16:16] 对方 1：地图多大？"
    let turns = try XCTUnwrap(DesktopAskQuote.readingTurns(speech, source: "mac.audio", matching: "地图"))
    XCTAssertEqual(turns.map(\.speaker), ["我", "对方 1"])
    XCTAssertEqual(turns.map(\.time), ["11:06:52", "11:16:16"])
    XCTAssertEqual(turns.map(\.text), ["🗺️ 按省下载。", "地图多大？"])
    XCTAssertNil(DesktopAskQuote.readingTurns(speech, source: "mac.audio", matching: "11:16"))
    XCTAssertNil(DesktopAskQuote.readingTurns(speech, source: "manual.note", matching: ""))

    let session = "[我] 生成地图\n\n[AI] 已生成。"
    let messages = try XCTUnwrap(DesktopAskQuote.readingTurns(session, source: "t3_code.session", matching: ""))
    XCTAssertEqual(messages.map(\.speaker), ["我", "AI"])
    XCTAssertEqual(messages.map(\.text), ["生成地图", "已生成。"])
    XCTAssertEqual(messages.map(\.time), [nil, nil])
    XCTAssertNil(DesktopAskQuote.readingTurns(session, source: "t3_code.session", matching: "[AI]"))
    XCTAssertNil(DesktopAskQuote.readingTurns("我：他提到 我：这句有疑问", source: "mac.audio", matching: ""))
    XCTAssertNil(DesktopAskQuote.readingTurns("我：还在写\n对方：", source: "ios.audio", matching: ""))
  }

  func testSharedQuoteLayoutFixtures() throws {
    struct Fixture: Decodable {
      let name: String
      let source: String
      let text: String
      let quote: String
      let lead: String?
      let turns: [[String?]]
    }

    #if SWIFT_PACKAGE
    let bundle = Bundle.module
    #else
    let bundle = Bundle(for: Self.self)
    #endif
    let file = try XCTUnwrap(bundle.url(forResource: "Intelligence-ask-quote-lines", withExtension: "json"))
    let examples = try JSONDecoder().decode([Fixture].self, from: Data(contentsOf: file))
    for example in examples {
      XCTAssertEqual(DesktopAskQuote.lead(sentence: example.text, quote: example.quote), example.lead, example.name)
      let lines: [[String?]] = DesktopAskQuote.passages(example.quote, source: example.source).map { [$0.speaker, $0.text] }
      XCTAssertEqual(lines, example.turns, example.name)
    }
  }

  private static func answered() throws -> DesktopAsk.Reply {
    var evidence: [[String: Any]] = []
    for number in [1, 2, 2, 4] {
      evidence.append(["n": number, "record_id": root, "version_id": revision, "source": "manual.note",
                       "t_start": start, "title": "展板", "quote": quote])
    }
    let bytes = try wire(["status": "answered", "queries": [], "evidence": evidence, "sentences": [
      ["text": "蓝色展板在北门。", "cites": [1, 1, 2, 99]],
      ["text": "没有有效出处的句子", "cites": [2, 99]],
      ["text": " \n ", "cites": [4]]
    ]])
    return try JSONDecoder().decode(DesktopAsk.Reply.self, from: bytes)
  }

  private static func version(_ id: String, _ text: String, offset: Int = 0, total: Int? = nil) -> [String: Any] {
    let end = offset + text.unicodeScalars.count
    return ["id": id, "title": "展板", "source": "manual.note", "t_start": start, "body": text,
            "body_range": ["start": offset, "end": end, "total": total ?? end]]
  }

  private static func object(_ body: Data) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
  }

  private static func wire(_ body: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: body)
  }
}

@MainActor private final class AccessBox {
  var value: DesktopAskAccess?
  init(_ value: DesktopAskAccess) { self.value = value }
  func update(_ access: DesktopAskAccess?) { value = access }
}

private actor Requests {
  private(set) var bodies: [Data] = []
  func record(_ body: Data) { bodies.append(body) }
}
