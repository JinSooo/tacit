import CryptoKit
import XCTest
@testable import Tacit

final class IntelligenceTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: 1_800_000_000)
  private let zone = TimeZone(secondsFromGMT: 0)!

  private func fixture(_ name: String) throws -> Data {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Intelligence-" + name, withExtension: "json"))
    return try Data(contentsOf: url)
  }

  private func rows(_ name: String) throws -> [[String: Any]] {
    try XCTUnwrap(try JSONSerialization.jsonObject(with: fixture(name)) as? [[String: Any]])
  }

  private func talk(_ texts: [String], start: Date? = nil, admitted: Bool = true, privateRecord: Bool = false) -> Conversation {
    let start = start ?? now.addingTimeInterval(-3600)
    let lines = texts.enumerated().map { offset, text in
      SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(offset)), duration: 1, cluster: "voice",
        me: offset == 0, originalText: text)
    }
    return Conversation(id: UUID(), session: UUID(), lines: lines, admitted: admitted, isPrivate: privateRecord)
  }

  private func response(_ content: Any) throws -> IntelligenceClient.Reply {
    let message = try (content as? String) ?? IntelligenceTemplates.json(content)
    let payload: [String: Any] = ["choices": [["finish_reason": "stop", "message": ["content": message]]]]
    return .init(status: 200, data: try JSONSerialization.data(withJSONObject: payload))
  }

  func testSharedSummaryOutput() throws {
    let contract = try XCTUnwrap(IntelligenceSummaryContract.shared)
    for row in try rows("conversation-summary-output") {
      let name = try XCTUnwrap(row["name"] as? String)
      let lang = try XCTUnwrap(IntelligenceLanguage(rawValue: try XCTUnwrap(row["lang"] as? String)))
      let input = try XCTUnwrap(row["input"] as? [String: Any])
      let allowed = Set(row["transcriptLines"] as? [Int] ?? [])
      if let output = row["output"] as? [String: Any] {
        do {
          let (actual, reason) = try contract.parse(input, language: lang, allowed: allowed, pointLimit: Int.max)
          let expected = try JSONDecoder().decode(IntelligenceSummaryContract.Output.self,
            from: JSONSerialization.data(withJSONObject: output))
          XCTAssertEqual(actual, expected, name)
          XCTAssertEqual(reason, row["problem"] as? String, name)
        } catch { XCTFail("\(name): \(error)") }
      } else {
        XCTAssertThrowsError(try contract.parse(input, language: lang, allowed: allowed, pointLimit: Int.max), name)
      }
    }
  }

  func testSharedSummaryNumberingAndTranscriptOffsets() throws {
    let contract = try XCTUnwrap(IntelligenceSummaryContract.shared)
    for row in try rows("conversation-summary-input") {
      let records = try XCTUnwrap(row["records"] as? [[String: Any]])
      let android = try XCTUnwrap(row["android"] as? [[String: Any]])
      var segments: [SpokenLine] = []
      var ids = [String: [Int: UUID]]()
      for record in records {
        let name = try XCTUnwrap(record["key"] as? String)
        let layout = try XCTUnwrap((record["correction"] ?? record["body"]) as? String)
        for (offset, raw) in layout.components(separatedBy: "\n").enumerated() {
          let text = raw.replacingOccurrences(of: #"^\s*(?:\[\d{2}:\d{2}:\d{2}\]\s*)?(?:我|对方\s*\d+|其他人)[：:]\s*"#,
            with: "", options: .regularExpression)
          guard !text.intelligenceTrimmed.isEmpty else { continue }
          let id = UUID()
          ids[name, default: [:]][offset] = id
          segments.append(SpokenLine(id: id, start: now.addingTimeInterval(Double(segments.count)), duration: 1,
            cluster: "voice", me: raw.contains("我："), originalText: text))
        }
      }
      let conversation = Conversation(id: UUID(), session: UUID(), lines: segments, admitted: true)
      let input = contract.input(conversation, zone: zone)
      let sources = input.chunks.reduce(into: [Int: IntelligenceOriginal]()) { $0.merge($1.sources) { _, new in new } }
      let text = input.chunks.map(\.text).joined(separator: "\n")
      for line in android {
        let number = try XCTUnwrap(line["number"] as? Int)
        let record = try XCTUnwrap(line["record"] as? String)
        let offset = try XCTUnwrap(line["line_index"] as? Int)
        XCTAssertEqual(sources[number]?.line, ids[record]?[offset], "\(row["name"] ?? "") #\(number)")
      }
      if text.contains("修好了展柜") { XCTAssertTrue(text.contains("＃42")); XCTAssertFalse(text.contains(" #42")) }
      if text.contains("#release") { XCTAssertTrue(text.contains("C#")) }
    }
  }

  func testSharedPointLimitsAndChunkSampling() throws {
    struct Fixture: Decodable {
      struct Part: Decodable { let text: String; let `repeat`: Int }
      struct Row: Decodable { let parts: [Part]; let units, pointLimit: Int }
      let boundaries: [Row]
    }
    let contract = try XCTUnwrap(IntelligenceSummaryContract.shared)
    let fixture = try JSONDecoder().decode(Fixture.self, from: fixture("conversation-summary-point-limits"))
    for row in fixture.boundaries {
      let units = row.parts.map { IntelligenceSummaryContract.speechUnits(String(repeating: $0.text, count: $0.repeat)) }.reduce(0, +)
      XCTAssertEqual(units, row.units)
      XCTAssertEqual(contract.pointLimit(units), row.pointLimit)
    }
    let conversation = talk(Array(repeating: String(repeating: "展柜颜色已经确认。", count: 6), count: 12))
    let input = contract.input(conversation, budget: 80, zone: zone)
    XCTAssertGreaterThan(input.total, 4)
    XCTAssertEqual(input.chunks.map(\.index), (0..<4).map { 1 + $0 * (input.total - 1) / 3 })
    XCTAssertTrue(input.chunks.allSatisfy { $0.text.unicodeScalars.count <= 80 })
    XCTAssertEqual(input.chunks.first?.sources[1]?.line, conversation.lines.first?.id)
    XCTAssertTrue(input.chunks.last?.sources.values.contains { $0.line == conversation.lines.last?.id } == true)
  }

  func testSharedEndpointPresetsAndNoCrossTenantKeyReuse() async throws {
    let fixtures = try rows("openai-preset-requests")
    XCTAssertGreaterThan(IntelligencePreset.choices.count, 1)
    for row in fixtures {
      let address = try XCTUnwrap(row["base_url"] as? String)
      let model = try XCTUnwrap(row["model"] as? String)
      let preset = row["preset"] as? String
      let expected = try XCTUnwrap(row["parameters"] as? [String: Any])
      let service = IntelligenceService(address: address, model: model, key: "synthetic-key")
      let endpoint = try service.endpoint
      XCTAssertEqual(IntelligencePreset.choices.first(where: { $0.matches(endpoint) })?.id, preset)
      let client = IntelligenceClient(service: service) { request in
        XCTAssertEqual(request.url, endpoint)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer synthetic-key")
        let body = try IntelligenceTemplates.object(XCTUnwrap(request.httpBody))
        XCTAssertEqual(body["model"] as? String, model)
        for (name, value) in expected {
          XCTAssertEqual(try IntelligenceTemplates.json(["value": body[name] ?? NSNull()]),
                         try IntelligenceTemplates.json(["value": value]), "\(preset ?? "custom") \(model) \(name)")
        }
        if let format = body["response_format"] as? [String: Any], format["type"] as? String == "json_object" {
          let messages = try XCTUnwrap(body["messages"] as? [[String: String]])
          XCTAssertTrue(messages.contains { $0["content"]?.lowercased().contains("json") == true },
                        "\(model) needs a JSON instruction even for the connection test")
        }
        XCTAssertFalse(String(decoding: try XCTUnwrap(request.httpBody), as: UTF8.self).contains("synthetic-key"))
        return try self.response("OK")
      }
      try await client.test()
    }
    let saved = IntelligenceService(address: "https://models.example.com/team-a/v1", model: "synthetic", key: "synthetic-key")
    XCTAssertTrue(saved.reusesKey(at: "https://models.example.com:443/team-a/v1/chat/completions/"))
    XCTAssertFalse(saved.reusesKey(at: "https://models.example.com/team-b/v1"))
    XCTAssertFalse(saved.reusesKey(at: "https://other.example.com/team-a/v1"))
    XCTAssertThrowsError(try IntelligenceService.endpoint("http://models.example.com/v1"))
    XCTAssertThrowsError(try IntelligenceService.endpoint("https://models.example.com/v1?credential=mock"))
    XCTAssertEqual(try IntelligenceService.endpoint("http://192.168.1.10:8080/v1/").path, "/v1/chat/completions")
    XCTAssertEqual(try IntelligenceService.endpoint("http://[::1]:8080/v1").path, "/v1/chat/completions")
  }

  func testSharedRefusalAndCooldown() throws {
    for row in try rows("model-content-refusal") {
      let status = try XCTUnwrap(row["status"] as? Int)
      let raw = try XCTUnwrap(row["body"])
      let reply = IntelligenceClient.Reply(status: status, data: try JSONSerialization.data(withJSONObject: raw))
      XCTAssertThrowsError(try IntelligenceClient.content(reply)) { error in
        XCTAssertEqual((error as? IntelligenceIssue)?.kind == .refused, row["refused"] as? Bool, row["name"] as? String ?? "")
      }
    }
    for row in try rows("model-service-cooldown") where (row["statuses"] as? [Int]) == [529] {
      let reply = IntelligenceClient.Reply(status: 529, data: Data(), retryAfter: row["retryAfter"] as? String)
      XCTAssertThrowsError(try IntelligenceClient.content(reply, now: now)) { error in
        let pause = error as? IntelligenceIssue
        XCTAssertEqual(pause?.kind, .server)
        XCTAssertEqual(pause?.retryAfter, (row["minutes"] as? Double ?? 0) * 60)
      }
    }
  }

  func testSummaryRetriesMalformedOutputAndPinsEffectiveVersion() async throws {
    let contract = try XCTUnwrap(IntelligenceSummaryContract.shared)
    let original = talk(["展柜使用黄色，周五再量底座。", "周五带清单。"])
    let input = contract.input(original, zone: zone)
    let service = IntelligenceService(address: "https://models.example.com/v1", model: "synthetic", key: "synthetic")
    var calls = 0
    let client = IntelligenceClient(service: service) { request in
      calls += 1
      let data = try XCTUnwrap(request.httpBody)
      XCTAssertTrue(String(decoding: data, as: UTF8.self).contains("周五带清单"))
      if calls == 1 { return try self.response("unstructured") }
      return try self.response(["title": "展柜盘点", "summary": "周五再量底座。",
        "points": [["text": "带清单", "lines": [2, 99, true]]]])
    }
    var checks = 0
    let result = try await contract.summarize(original, input: input, language: .zh, client: client,
      beforeRequest: { checks += 1 }, onPause: { _ in XCTFail("Unexpected pause") })
    XCTAssertEqual(calls, 2)
    XCTAssertEqual(checks, 2)
    XCTAssertEqual(result.version, original.intelligenceVersion)
    XCTAssertEqual(result.points.first?.sources.map(\.line), original.lines.dropFirst().map(\.id))
    var revised = original
    revised.lines[1].text = "周六带清单。"
    XCTAssertNotEqual(revised.intelligenceVersion, result.version)
  }

  func testEncryptedConfigurationAndInFlightErasure() async throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appending(path: "intelligence.sqlite")
    let vault = try Vault(file: file, key: SymmetricKey(size: .bits256))
    let original = talk([String(repeating: "样品准备和入库顺序要先确认清楚。", count: 15)])
    try vault.put(original, original.key)
    let library = try Library(vault: vault)
    let contract = try XCTUnwrap(IntelligenceSummaryContract.shared)
    let service = IntelligenceService(address: "https://models.example.com/v1", model: "synthetic", key: "synthetic-encrypted-marker")
    let config = IntelligenceConfiguration(service: service, enabled: true)
    let before = try await library.intelligenceScan(nil, contract: contract, now: now)
    XCTAssertTrue(before.jobs.isEmpty)
    do {
      try await library.intelligenceConfigure(config, expected: nil, tested: false)
      XCTFail("Untested first configuration was saved")
    } catch { XCTAssertEqual((error as? IntelligenceIssue)?.kind, .config) }
    XCTAssertNil(try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key))
    try await library.intelligenceConfigure(config, expected: nil, tested: true)
    XCTAssertEqual(try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key), config)
    XCTAssertNil(try Data(contentsOf: file).range(of: Data(service.key.utf8)))
    let scan = try await library.intelligenceScan(config, contract: contract, now: now)
    let job = try XCTUnwrap(scan.jobs.first)
    let anchor = try XCTUnwrap(job.input.chunks.first?.sources[1])
    let valid = await library.intelligenceOriginalsValid([anchor], scope: original.id)
    XCTAssertTrue(valid)
    let result = IntelligenceSummary(version: job.input.version, title: "入库", summary: "先确认入库顺序。", points: [])
    try await library.erase(.conversation(original.id))
    let after = await library.intelligenceOriginalsValid([anchor], scope: original.id)
    XCTAssertFalse(after)
    do {
      try await library.intelligenceCommit(result, for: original.id, config: config)
      XCTFail("Late summaries must not revive an erased transcript")
    } catch { XCTAssertEqual((error as? IntelligenceIssue)?.kind, .changed) }
    XCTAssertTrue(try vault.keys("intelligence/summary/").isEmpty)
  }

  func testAskFixturesRejectUnsupportedClaimsAndCitations() throws {
    let contract = try XCTUnwrap(IntelligenceAskContract.shared)
    let fixtures = try rows("ask-answers")
    XCTAssertFalse(fixtures.isEmpty)
    let formatter = ISO8601DateFormatter()
    for fixture in fixtures {
      let name = try XCTUnwrap(fixture["name"] as? String)
      let rows = try XCTUnwrap(fixture["evidence"] as? [[String: Any]])
      let language: IntelligenceLanguage = fixture["language"] as? String == "en" ? .en : .zh
      let talk = UUID()
      var lines: [String: UUID] = [:]
      let evidence = try rows.enumerated().map { index, item -> IntelligenceEvidence in
        XCTAssertEqual(item["n"] as? Int, index + 1, name)
        let clock = try XCTUnwrap(formatter.date(from: item["at"] as? String ?? "2026-12-10T16:00:00+08:00"))
        let version = item["version"] as? String ?? "v\(index)"
        let root = item["root"] as? String ?? version
        if lines[root] == nil { lines[root] = UUID() }
        return IntelligenceEvidence(original: .init(talk: talk, line: try XCTUnwrap(lines[root]), version: version),
          text: try XCTUnwrap(item["quote"] as? String), speaker: "我", time: clock, clipped: false)
      }
      let queries = (fixture["keywords"] as? [String] ?? ["灯塔"]).map { IntelligenceQuery(keywords: $0, from: nil, to: nil, source: nil) }
      let output = try XCTUnwrap(fixture["output"] as? [String: Any])
      let sentences = try XCTUnwrap(output["sentences"] as? [[String: Any]])
      let result = contract.checked(sentences, evidence: evidence, queries: queries,
        question: fixture["question"] as? String ?? "", language: language, partial: fixture["partial"] as? Bool ?? false)
      let expected = try XCTUnwrap(fixture["expected"] as? [String: Any])
      let expectedSentences = try XCTUnwrap(expected["sentences"] as? [[String: Any]])
      // The phone presents the speaker and the original sentence separately.
      let rendered = result.sentences.map { sentence in
        sentence.verbatim ? (sentence.qualification ?? "") + language.text("原话是“\(sentence.text)”", "The record says “\(sentence.text)”") : sentence.text
      }
      XCTAssertEqual(rendered, expectedSentences.compactMap { $0["text"] as? String }, name)
      XCTAssertEqual(result.sentences.map(\.cites), expectedSentences.compactMap { $0["cites"] as? [Int] }, name)
      XCTAssertEqual(result.evidence.keys.sorted(), expected["evidence"] as? [Int], name)
      XCTAssertEqual(result.queries, queries, name)
    }
  }

  func testSharedAskLookupsOnlyUseRelevantPublicOriginals() async throws {
    let contract = try XCTUnwrap(IntelligenceAskContract.shared)
    func query(_ keywords: String) -> [String: Any] {
      IntelligenceQuery(keywords: keywords, from: nil, to: nil, source: nil).json
    }
    let fixtures = try rows("ask-lookups")
    XCTAssertGreaterThanOrEqual(fixtures.count, 15)
    for row in fixtures {
      let name = try XCTUnwrap(row["name"] as? String)
      let groups = try XCTUnwrap(row["groups"] as? [[String: Any]])
      var talks: [Conversation] = []
      for group in groups {
        let text = try XCTUnwrap(group["text"] as? String).replacingOccurrences(of: "【长段】", with: String(repeating: "说明", count: 350))
        for index in 0..<(try XCTUnwrap(group["count"] as? Int)) {
          talks.append(talk([text + String(index)], start: now.addingTimeInterval(-Double(talks.count)),
                            privateRecord: group["private"] as? Bool ?? false))
        }
      }
      let initial = try XCTUnwrap(row["queries"] as? [String])
      let more = try XCTUnwrap(row["more"] as? [String])
      let decision = row["decisionLookup"] as? String
      let shouldRetry = !more.isEmpty || decision != nil
      let answer = row["answer"] as? String ?? "黛青色"
      let count = try XCTUnwrap(row["count"] as? Int)
      var calls = 0
      let client = IntelligenceClient(service: .init(address: "https://model.example.com/v1", model: "synthetic", key: "")) { request in
        calls += 1
        let payload = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        let messages = try XCTUnwrap(payload["messages"] as? [[String: Any]])
        let prompt = try XCTUnwrap(messages.last?["content"] as? String)
        XCTAssertFalse(prompt.contains("私密内容"), name)
        if calls == 1 { return try self.response(["queries": initial.map(query), "date_range": NSNull()]) }
        if calls == 2 && shouldRetry {
          if decision != nil { XCTAssertFalse(prompt.contains(answer), name) }
          if !more.isEmpty { return try self.response(["status": "need_more", "sentences": [], "queries": more.map(query)]) }
          let claim = row["claim"] as? String ?? "折页用蓝色。"
          return try self.response(["status": "answer", "sentences": [["text": claim, "cites": [1]]], "queries": []])
        }
        for needle in try XCTUnwrap(row["expected"] as? [String]) { XCTAssertTrue(prompt.contains(needle), "\(name) \(needle)") }
        XCTAssertEqual(prompt.intelligenceMatches(#"(?m)^\[\d+\] "#).count, count, name)
        return try self.response(["status": "answer", "sentences": [["text": answer, "cites": [count]]], "queries": []])
      }
      let result = try await contract.ask(row["question"] as? String ?? "折页用什么颜色？", history: [],
        language: .zh, now: now, zone: zone, client: client,
        search: { contract.search(talks, for: $0, language: .zh, zone: self.zone) },
        readable: { citations in
          XCTAssertTrue(citations.allSatisfy { id in talks.contains { $0.id == id.talk && $0.intelligencePublic } }, name)
        })
      XCTAssertEqual(calls, shouldRetry ? 3 : 2, name)
      let expectedMore = row["checkedMore"] as? [String] ?? (more + [decision].compactMap { $0 })
      XCTAssertEqual(result.queries.map(\.keywords), initial + expectedMore, name)
      XCTAssertTrue(result.evidence[count]?.text.contains(answer) == true, name)
    }
  }

  func testAskKeepsItsScopeAndCanFindOriginalsWithoutAModel() async throws {
    let contract = try XCTUnwrap(IntelligenceAskContract.shared)
    let row = try XCTUnwrap(try rows("ask-lookups").first)
    let groups = try XCTUnwrap(row["groups"] as? [[String: Any]])
    let talks = try groups.enumerated().map { index, item in
      talk([try XCTUnwrap(item["text"] as? String)], start: now.addingTimeInterval(Double(100 - index)),
        privateRecord: item["private"] as? Bool ?? false)
    }
    var excluded = talk(["上线退出整理的内容。"])
    excluded.excludedFromSummary = true
    let hidden = talk(["上线未入库的文字。"], admitted: false)
    let all = talks + [excluded, hidden]
    let noModel = contract.local("上线", talks: all, language: .zh, zone: zone)
    XCTAssertEqual(noModel.evidence.count, 2)
    XCTAssertTrue(noModel.sentences.allSatisfy(\.verbatim))
    XCTAssertTrue(contract.local("从未出现的关键词", talks: all, language: .zh, zone: zone).sentences.isEmpty)
    let date = intelligenceFormatter("yyyy-MM-dd", zone: zone).string(from: now)
    let first: [String: Any] = ["keywords": "上线 日期", "from": date, "to": date, "source": "android.audio"]
    let follow: [String: Any] = ["keywords": "上线", "from": "2024-01-01", "to": "2030-01-01", "source": "android.audio"]
    var calls = 0
    let client = IntelligenceClient(service: .init(address: "https://model.example.com/v1", model: "synthetic", key: "")) { request in
      calls += 1
      let body = String(decoding: try XCTUnwrap(request.httpBody), as: UTF8.self)
      XCTAssertFalse(body.contains("私密内容"))
      XCTAssertFalse(body.contains("退出整理的内容"))
      XCTAssertFalse(body.contains("未入库的文字"))
      switch calls {
      case 1: return try self.response(["queries": [first], "date_range": NSNull()])
      case 2: return try self.response(["status": "need_more", "sentences": [], "queries": [follow]])
      default:
        XCTAssertTrue(body.contains("上线改到 23 日"))
        return try self.response(["status": "answer", "sentences": [["text": "上线改到 23 日，确认了。", "cites": [2, 99]]], "queries": []])
      }
    }
    let answer = try await contract.ask(try XCTUnwrap(row["question"] as? String), history: [], language: .zh, now: now,
      zone: zone, client: client, search: { query in
        XCTAssertEqual(query.from, date)
        XCTAssertEqual(query.to, date)
        return contract.search(all, for: query, language: .zh, zone: self.zone)
      }, readable: { citations in
        XCTAssertTrue(citations.allSatisfy { id in all.contains { $0.id == id.talk && $0.intelligencePublic } })
      })
    XCTAssertEqual(calls, 3)
    XCTAssertEqual(answer.sentences.first?.cites, [2])
    XCTAssertEqual(answer.evidence[2]?.original.line, talks[0].lines[0].id)
  }

  func testSpokenQuotesUseSeparateSpeakerAndOriginalText() throws {
    let fixtures = try rows("ask-quote-lines")
    let sample = try XCTUnwrap(fixtures.first { $0["source"] as? String == "mac.audio" })
    let turns = try XCTUnwrap(sample["turns"] as? [[String]])
    let original = talk(turns.map { $0[1] })
    let contract = try XCTUnwrap(IntelligenceAskContract.shared)
    let result = contract.local(turns[0][1], talks: [original], language: .zh, zone: zone)
    XCTAssertEqual(result.evidence[1]?.speaker, turns[0][0])
    XCTAssertEqual(result.sentences.first?.text, turns[0][1])
    XCTAssertEqual(result.evidence[1]?.original.line, original.lines[0].id)
  }
}
