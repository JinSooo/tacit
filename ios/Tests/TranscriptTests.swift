import CryptoKit
import Foundation
import XCTest
@testable import Tacit

final class TranscriptTests: XCTestCase {
  func testSearchKeepsCorrectionsSeparateFromOriginalLabelsAndOtherTalks() {
    var talk = Conversation(id: UUID(), session: UUID())
    talk.admitted = true
    var first = line("展柜", number: 1)
    first.speakerGroup = "sample"
    var stale = line("展台", number: 4)
    stale.speakerGroup = "sample"
    var corrected = line("入口", number: 2)
    corrected.speakerCorrection = .numbered(participant: "sample", number: 4)
    talk.lines = [first, stale, corrected, line("出口", number: 2)]
    let query = talk.speakerLabel(talk.originalSpeaker(for: first))
    XCTAssertEqual(talk.matchingLines(in: talk.transcript, query: query).map(\.id), [first.id, corrected.id])
    var another = talk
    another.speakerNames = ["sample": "合成讲解员"]
    let book = Daybook(talks: [talk, another])
    XCTAssertEqual(book.search(query).map(\.count), [2])
    XCTAssertEqual(book.search(" 合成讲解员 ").map(\.count), [3])
    XCTAssertTrue(book.search("   ").isEmpty)
  }

  func testUpgradeFrom011KeepsEncryptedTextPrivacyVoiceAndAudioAfterEditing() async throws {
    // Encode the 0.1.1 schema independently of the current model and its CodingKeys.
    struct SavedLine: Encodable {
      var id = UUID(), start = Date(), duration = 1.0, cluster = "sample"
      var me = false, matched = false, number = 2, hasAudio = true, manual = false
      var text = "蓝色码表", failed = false
    }
    struct SavedTalk: Encodable {
      var id = UUID(), session = UUID(), lines = [SavedLine()], speakers: [String] = []
      var rejected: Set<String> = [], admitted = true, isPrivate = true, excludedFromSummary = true, pinned = true
    }
    let file = try makeFile()
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let key = SymmetricKey(size: .bits256)
    let old = SavedTalk()
    let audioKey = "audio/\(old.lines[0].id)"
    let audio = PCM(Array(repeating: 0, count: PCM.rate))
    do {
      let writer = try Vault(file: file, key: key)
      try writer.put(old, "talk/\(old.id)")
      try writer.put(audio, audioKey)
    }
    do {
      let upgraded = try Library(vault: Vault(file: file, key: key))
      let book = try await upgraded.snapshot()
      let original = try XCTUnwrap(book.talks.first?.lines.first)
      XCTAssertEqual(original.text, old.lines[0].text)
      try await upgraded.editTranscript(talk: old.id, version: .init(line: original), change: .text("蓝色秒表"))
    }
    let reopened = try Vault(file: file, key: key)
    let talk = try reopened.require(Conversation.self, "talk/\(old.id)")
    XCTAssertEqual(talk.session, old.session)
    XCTAssertEqual(talk.isPrivate, true)
    XCTAssertEqual(talk.excludedFromSummary, true)
    XCTAssertEqual(talk.pinned, true)
    let saved = try XCTUnwrap(talk.transcript.first)
    XCTAssertEqual(saved.number, 2)
    XCTAssertEqual(saved.cluster, old.lines[0].cluster)
    XCTAssertEqual(saved.originalText, old.lines[0].text)
    XCTAssertEqual(saved.text, "蓝色秒表")
    XCTAssertEqual(try reopened.require(PCM.self, saved.audioKey).bytes, audio.bytes)
  }

  func testEditsSurviveReopeningWithoutChangingSpeechOrVoice() async throws {
    let file = try makeFile()
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let key = SymmetricKey(size: .bits256)
    let vault = try Vault(file: file, key: key)
    var talk = Conversation(id: UUID(), session: UUID())
    talk.admitted = true
    let first = line("找北辰码表", number: 1)
    let second = line("展柜在右边", number: 2)
    talk.lines = [first, second]
    try vault.put(talk, talk.key)
    let library = try Library(vault: vault)
    let before = try await library.snapshot()

    let version = TranscriptLineVersion(line: first)
    try await library.editTranscript(talk: talk.id, version: version, change: .text("  找北辰秒表　"))
    do {
      try await library.editTranscript(talk: talk.id, version: version, change: .text("旧窗口的文字"))
      XCTFail("A stale editor overwrote a correction")
    } catch LocalError.changed { }
    let afterText = try await library.snapshot()
    let corrected = try XCTUnwrap(afterText.talks.first?.lines.first)
    XCTAssertEqual(afterText.revision, before.revision + 1)
    XCTAssertEqual(afterText.search("秒表").first?.line.id, first.id)
    XCTAssertTrue(afterText.search("码表").isEmpty)

    let reassigned = talk.originalSpeaker(for: second)
    let correctedVersion = TranscriptLineVersion(line: corrected)
    try await library.editTranscript(talk: talk.id, version: correctedVersion, change: .speaker(reassigned))
    let speakerSnapshot = try await library.snapshot()
    let current = try XCTUnwrap(speakerSnapshot.talks.first?.lines.first)
    try await library.editTranscript(talk: talk.id, version: TranscriptLineVersion(line: current),
                                     change: .name(reassigned, before: nil, input: "  小岚  "))

    let reopened = try Library(vault: Vault(file: file, key: key))
    let reading = try await reopened.snapshot()
    let saved = try XCTUnwrap(reading.talks.first)
    let phrase = try XCTUnwrap(saved.lines.first)
    XCTAssertEqual(phrase.id, first.id)
    XCTAssertEqual(phrase.originalText, first.originalText)
    XCTAssertEqual(phrase.start, first.start)
    XCTAssertEqual(phrase.cluster, first.cluster)
    XCTAssertEqual(phrase.matched, first.matched)
    XCTAssertEqual(phrase.me, first.me)
    XCTAssertEqual(saved.originalSpeaker(for: phrase), talk.originalSpeaker(for: first))
    XCTAssertEqual(saved.effectiveSpeaker(for: phrase), reassigned)
    XCTAssertEqual(reading.search("小岚").first?.count, 2)
    XCTAssertEqual(TranscriptPreview(saved)?.first, "找北辰秒表，展柜在右边")
    XCTAssertEqual(TranscriptPreview(saved)?.whole, "小岚\n找北辰秒表，展柜在右边")

    try await reopened.editTranscript(talk: talk.id, version: TranscriptLineVersion(line: phrase), change: .speaker(nil))
    let afterSpeakerRestore = try await reopened.snapshot()
    let restoredSpeaker = try XCTUnwrap(afterSpeakerRestore.talks.first?.lines.first)
    XCTAssertNil(restoredSpeaker.speakerCorrection)
    XCTAssertEqual(restoredSpeaker.text, "找北辰秒表")
    try await reopened.editTranscript(talk: talk.id, version: TranscriptLineVersion(line: restoredSpeaker), change: .text(nil))
    let restored = try await reopened.snapshot()
    XCTAssertEqual(restored.search("码表").first?.line.id, first.id)
    XCTAssertTrue(restored.search("秒表").isEmpty)

    try await reopened.erase(.conversation(talk.id))
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
  }

  func testCorrectionsCannotUnlockRedactedAudioOrExposeUnpublishedPreview() async throws {
    let file = try makeFile()
    defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    let vault = try Vault(file: file, key: SymmetricKey(size: .bits256))
    var talk = Conversation(id: UUID(), session: UUID())
    var initial = line("样件编号 [已脱敏:密码]", number: 1)
    initial.matched = true
    talk.lines = [initial]
    try vault.put(talk, talk.key)
    try vault.put(PCM(Array(repeating: 0.1, count: PCM.rate)), initial.audioKey)
    let draft = try Library(vault: vault)
    do {
      try await draft.editTranscript(talk: talk.id, version: TranscriptLineVersion(line: initial), change: .text("标签在这边"))
      XCTFail("An unpublished preview was editable")
    } catch LocalError.changed { }
    let unavailable = await draft.currentTranscriptText(talk: talk.id, line: initial.id)
    XCTAssertNil(unavailable)
    XCTAssertNil(TranscriptPreview(talk))

    talk.admitted = true
    try vault.put(talk, talk.key)
    let published = try Library(vault: vault)
    try await published.editTranscript(talk: talk.id, version: TranscriptLineVersion(line: initial), change: .text("样件编号已核对"))
    let book = try await published.snapshot()
    let updated = try XCTUnwrap(book.talks.first?.lines.first)
    XCTAssertEqual(updated.text, "样件编号已核对")
    XCTAssertFalse(updated.canPlay)
    do {
      _ = try await published.audio(initial.id)
      XCTFail("A corrected line made redacted source audio playable")
    } catch LocalError.missing { }
  }

  func testTextAndNameValidationFollowSharedFixtures() throws {
    struct Edit: Decodable {
      let name, original_text, new_text: String
      let status: Int
    }
    for sample in try JSONDecoder().decode([Edit].self, from: fixture("conversation-line-correction")) {
      // Revision conflicts and the unstructured wire prefix guard belong to
      // the desktop/server record editor. iOS stores speaker and words separately.
      if sample.status == 409 || sample.name == "原来无说话人的行不能改出说话人前缀" { continue }
      let value = TranscriptEdit.validText(sample.new_text)
      let differs = !TranscriptLineVersion.exact(value, sample.original_text.trimmingCharacters(in: .whitespacesAndNewlines))
      XCTAssertEqual(value != nil && differs, sample.status == 200, sample.name)
    }
    struct Aliases: Decodable {
      struct Sample: Decodable { let input: String; let normalized: String? }
      let validation: [Sample]
    }
    let aliases = try JSONDecoder().decode(Aliases.self, from: fixture("conversation-participant-alias"))
    for sample in aliases.validation {
      XCTAssertEqual(TranscriptEdit.validName(sample.input), sample.normalized)
    }
  }

  func testSpeakerPickerUsesSharedOrderingAndAliases() throws {
    struct Samples: Decodable {
      struct Candidate: Decodable { let speaker: String; let name: String? }
      struct Entry: Decodable {
        let name, body: String
        let line_index: Int
        let aliases: [String: String]
        let original_speaker: String?
        let candidates: [Candidate]
      }
      let candidates: [Entry]
    }
    let samples = try JSONDecoder().decode(Samples.self, from: fixture("conversation-speaker-correction"))
    for sample in samples.candidates where sample.body.contains("：") {
      var talk = Conversation(id: UUID(), session: UUID())
      talk.admitted = true
      talk.speakerNames = Dictionary(uniqueKeysWithValues: sample.aliases.map { ("legacy:\($0.key)", $0.value) })
      for source in sample.body.split(separator: "\n") {
        let body = source.drop(while: { $0 == "[" || $0 == "]" || $0 == " " || $0 == ":" || $0.isNumber })
        let parts = body.split(separator: "：", maxSplits: 1)
        let label = String(parts[0])
        var phrase = line(String(parts[1]), number: Int(label.dropFirst(2).trimmingCharacters(in: .whitespaces)))
        phrase.me = label == "我"
        talk.lines.append(phrase)
      }
      var target = talk.lines[sample.line_index]
      if let original = sample.original_speaker, target.me {
        target.me = false
        target.number = Int(original.dropFirst(2).trimmingCharacters(in: .whitespaces))
        target.speakerCorrection = .me
      }
      let choices = talk.speakerChoices(for: target)
      let expected = sample.candidates
      XCTAssertEqual(choices.map(protocolSpeaker), expected.map(\.speaker), sample.name)
      XCTAssertEqual(choices.map(talk.speakerName), expected.map(\.name), sample.name)
    }
  }

  func testSummaryFoldsAtACompletePhraseWithoutBreakingWords() throws {
    let samples = try JSONDecoder().decode([[String]].self, from: fixture("conversation-summary-preview"))
    for sample in samples {
      XCTAssertEqual(IntelligenceSummary.compactPreview(sample[0]), sample[1])
    }
  }

  func testReadingAndShareFollowSharedFixtures() throws {
    for fixtureName in ["conversation-reading-repeats", "conversation-reading-pauses"] {
      let samples = try JSONDecoder().decode([[String]].self, from: fixture(fixtureName))
      for sample in samples {
        var phrase = line(sample[0])
        XCTAssertEqual(phrase.readableTranscriptText, sample[1])
        XCTAssertEqual(phrase.originalText, sample[0])
        phrase.textCorrection = sample[0]
        XCTAssertEqual(phrase.readableTranscriptText, sample[0])
      }
    }
    struct Share: Decodable {
      struct Turn: Decodable { let speaker, text: String }
      let summary, preview: String?
      let turns: [Turn]
    }
    let samples = try JSONDecoder().decode([Share].self, from: fixture("conversation-share"))
    for sample in samples {
      let preview = TranscriptPreview(summary: sample.summary, paragraphs: sample.turns.map { ($0.speaker, $0.text) })
      XCTAssertEqual(preview?.first, sample.preview)
      if let preview {
        let displayed = preview.turns.map { $0.speaker.isEmpty ? $0.text : $0.speaker + "\n" + $0.text }
        XCTAssertEqual(displayed.joined(separator: "\n\n"), preview.whole)
      }
      if let second = sample.turns.last?.text, let preview, second != sample.preview,
         !second.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        XCTAssertTrue(preview.whole.contains(second))
        XCTAssertFalse(preview.first.contains(second))
      }
    }
  }

  func testPreviewKeepsALateMatchAndItsOriginalSpelling() {
    let prefix = String(repeating: "📚 先核对每一页的目录。\n", count: 60)
    let phrase = "再看这盏🏮米色灯罩和Lantern的拼法。"
    let line = prefix + phrase
    XCTAssertEqual(searchPreview(line, matching: "米色灯罩", leading: 10), "…" + phrase)
    XCTAssertEqual(searchPreview(line, matching: "lantern", leading: 0), "…Lantern的拼法。")
    XCTAssertEqual(searchPreview(phrase, matching: "再看", leading: 10), phrase)
    XCTAssertEqual(searchPreview(line, matching: "店长", leading: 10), line)
    XCTAssertEqual(searchPreview(phrase, matching: "", leading: 10), phrase)
    let short = "开会时，字幕得跟上。散会看稿，人名可别写错。"
    XCTAssertEqual(searchPreview(short, matching: "人名", leading: 10), short)
    XCTAssertEqual(searchPreview("Earlier notes. Check the paper sample.", matching: "sample", leading: 9), "…paper sample.")
  }

  func testQueueSkipsUnavailableLinesAndStopsAtEnd() {
    let (first, removed, last) = (UUID(), UUID(), UUID())
    var queue = TranscriptPlaybackQueue(ids: [first, removed, last])
    XCTAssertNil(queue.advance(after: last, available: [first, last]))
    XCTAssertEqual(queue.advance(after: first, available: [first, last]), last)
    XCTAssertNil(queue.advance(after: last, available: [first, last]))
    XCTAssertTrue(queue.isFinished)
  }

  private func fixture(_ name: String) throws -> Data {
    if let packaged = Bundle(for: Self.self).url(forResource: name, withExtension: "json") {
      return try Data(contentsOf: packaged)
    }
    #if targetEnvironment(simulator)
    let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../schema/fixtures/\(name).json").standardizedFileURL
    return try Data(contentsOf: source)
    #else
    throw XCTSkip("This test requires the shared fixture resources.")
    #endif
  }

  private func makeFile() throws -> URL {
    let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    return root.appending(path: "transcript.sqlite")
  }

  private func line(_ text: String, number: Int? = nil) -> SpokenLine {
    var line = SpokenLine(id: UUID(), start: Date(timeIntervalSince1970: 1_800_000_000),
                          duration: 4, cluster: UUID().uuidString)
    line.number = number
    line.text = text
    return line
  }

  private func protocolSpeaker(_ speaker: TranscriptSpeaker) -> String {
    switch speaker {
    case .me: return "我"
    case .other: return "对方"
    case .numbered(_, let number): return "对方 \(number)"
    }
  }
}
