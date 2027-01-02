import CryptoKit
import Foundation
import XCTest
@testable import Tacit

private func conversation(_ number: Int, _ age: Double) -> Conversation {
  let lines = (0..<6).map { index in
    SpokenLine(id: UUID(), start: Date().addingTimeInterval(-age + Double(index) * 2),
               duration: 1, cluster: "test", number: number, originalText: "合成发言\(index)")
  }
  return Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true)
}

private func voice() -> SyntheticSpeech {
  let engine = SyntheticSpeech()
  engine.voice = [1] + [Float](repeating: 0, count: 511)
  return engine
}

private func teach(_ talk: Conversation, _ library: Library, name: String = "  小满  ") async throws {
  let line = talk.lines[2]
  let review = try await library.reviewVoice(talk: talk.id, line: line)
  let source = try XCTUnwrap(review?.source)
  let audio = try await library.voiceAudio(source)
  XCTAssertEqual(audio.count, 96000)
  try await library.editTranscript(talk: talk.id, version: TranscriptLineVersion(line: line),
                                   change: .name(talk.originalSpeaker(for: line), before: nil, input: name),
                                   remembering: source)
}

final class RememberedVoiceTests: XCTestCase {
  func testLegacyPublicationKeepsOnlyValidVoiceReferencesInALongConversation() {
    let start = Date(timeIntervalSince1970: 1_780_000_000)
    let lines = (0..<1801).map { i in
      SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(i)), duration: 1, cluster: "dock",
                 me: true, originalText: i.isMultiple(of: 600) ? "。" : "沿河步道已经开放。")
    }
    var talk = Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true)
    func voice(for line: UUID) -> RememberedVoice {
      let source = VoiceExample(talk: talk.id, anchor: line, participant: "dock", start: start,
                                parts: [.init(line: line, frames: PCM.rate)])
      return RememberedVoice(id: UUID(), name: "灯塔", source: source, vector: [0.1, 0.2])
    }
    let kept = voice(for: lines[1].id)
    talk.remembered = [kept, voice(for: UUID())]
    talk.preserveLegacyPhoneText()
    XCTAssertEqual(talk.remembered?.map(\.id), [kept.id])
    XCTAssertEqual(talk.lines.indices.filter { talk.lines[$0].previouslyPublished == true }, [0, 600, 1200, 1800])
    XCTAssertEqual(talk.transcript.map(\.id), lines.map(\.id))
    XCTAssertEqual([talk].publishedRecordIDs(), Set(talk.transcript.map(\.recordID)))
  }

  @MainActor func testReferencePlaybackCanBeStoppedAndNeverFallsBackAfterForgetting() async throws {
    let first = conversation(1, 40000), next = conversation(2, 800)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [first, next], makeEngine: voice)
    try await teach(first, f.library)
    await f.phone.refresh()
    let review = try await f.library.reviewVoice(talk: next.id, line: next.lines[1])
    let row = try XCTUnwrap(review?.match)
    let current = try XCTUnwrap(review?.source)
    let expected = try await f.library.voiceAudio(row.source, savedID: row.id)
    f.phone.playVoice(row.source, savedID: row.id)
    try await f.until { f.audio.outputs.count == 1 }
    XCTAssertEqual(f.audio.outputs.first, expected.bytes)
    f.phone.playVoice(row.source, savedID: row.id)
    XCTAssertNil(f.phone.selectedClip)
    f.phone.playVoice(current)
    try await f.until { f.audio.outputs.count == 2 }
    XCTAssertEqual(f.phone.selectedClip, current.anchor)
    f.phone.stopPlayback()
    try await f.library.editRememberedVoice(row, replacement: nil)
    f.phone.playVoice(row.source, savedID: row.id)
    try await f.until { f.phone.selectedClip == nil }
    XCTAssertEqual(f.audio.outputs.count, 2)
    XCTAssertNotNil(try f.vault.load(PCM.self, first.lines[2].audioKey))
  }

  @MainActor func testConfirmForgetAndExpireThroughSealedLibrary() async throws {
    let first = conversation(1, 550000), next = conversation(3, 900)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [first, next], makeEngine: voice)
    try await teach(first, f.library)
    let library = try Library(vault: f.vault, makeEngine: voice)
    let review = try await library.reviewVoice(talk: next.id, line: next.lines[2])
    let row = try XCTUnwrap(review?.match)
    XCTAssertEqual(row.name, "小满")
    XCTAssertTrue(row.playable)
    let view = try await library.snapshot()
    XCTAssertNil(view.talks.first { $0.id == next.id }?.speakerNames)
    XCTAssertTrue(view.talks.allSatisfy { $0.remembered == nil })
    XCTAssertFalse(view.confirmed)
    try await library.maintain(at: Date().addingTimeInterval(86400))
    let after = try await library.reviewVoice(talk: next.id, line: next.lines[2])
    XCTAssertEqual(after?.match?.id, row.id)
    XCTAssertEqual(after?.match?.playable, false)
    do {
      _ = try await library.voiceAudio(row.source, savedID: row.id)
      XCTFail("Expired original was still readable")
    } catch LocalError.changed {}
    try await library.editRememberedVoice(row, replacement: nil)
    try await library.editRememberedVoice(row, replacement: nil)
    let reopened = try Library(vault: f.vault, makeEngine: voice)
    let result = try await reopened.reviewVoice(talk: next.id, line: next.lines[2])
    XCTAssertNil(result?.match)
    let named = try f.vault.require(Conversation.self, first.key)
    XCTAssertEqual(named.speakerNames?["legacy:1"], "小满")
    XCTAssertNil(named.remembered)
    XCTAssertNotNil(try f.vault.load(PCM.self, next.lines[2].audioKey))
  }

  @MainActor func testDirectoryRenameAfterExpiryOnlyChangesOneSampleAndRejectsStaleActions() async throws {
    let first = conversation(1, 550000), second = conversation(2, 45000), next = conversation(3, 800)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [first, second, next], makeEngine: voice)
    try await teach(first, f.library)
    try await teach(second, f.library)
    try await f.library.maintain(at: Date().addingTimeInterval(86400))
    let before = try await f.library.rememberedVoices()
    XCTAssertEqual(before.map(\.name), ["小满", "小满"])
    let old = try XCTUnwrap(before.last)
    XCTAssertFalse(old.playable)
    XCTAssertTrue(before[0].playable)
    do {
      try await f.library.editRememberedVoice(old, replacement: "我")
      XCTFail("A reserved label must not be saved")
    } catch TranscriptEditError.invalidName {}
    try await f.library.editRememberedVoice(old, replacement: "夏至")
    for stale in [nil, "麦冬"] as [String?] {
      do {
        try await f.library.editRememberedVoice(old, replacement: stale)
        XCTFail("Stale row was modified")
      } catch LocalError.changed {}
    }
    let library = try Library(vault: f.vault, makeEngine: voice)
    let after = try await library.rememberedVoices()
    XCTAssertEqual(after.map(\.id), before.map(\.id))
    XCTAssertEqual(after.map(\.name), ["小满", "夏至"])
    let review = try await library.reviewVoice(talk: next.id, line: next.lines[0])
    XCTAssertNil(review?.match)
    XCTAssertEqual(review?.canBrowse, true)
    try await library.editRememberedVoice(after[0], replacement: nil)
    let only = try await library.reviewVoice(talk: next.id, line: next.lines[0])
    XCTAssertEqual(only?.match?.name, "夏至")
    XCTAssertEqual(only?.canBrowse, false)
    XCTAssertEqual(try f.vault.require(Conversation.self, first.key).speakerNames?["legacy:1"], "小满")
    _ = try await library.erase(.conversation(first.id))
    do {
      try await library.editRememberedVoice(after[1], replacement: "新名字")
      XCTFail("Deleted sample was recreated")
    } catch LocalError.changed {}
    let final = try await library.rememberedVoices()
    XCTAssertTrue(final.isEmpty)
  }

  @MainActor func testDeletingExpiredSourceWithdrawsVoiceAndNameAloneNeverTeaches() async throws {
    let first = conversation(1, 550000), next = conversation(2, 900)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [first, next], makeEngine: voice)
    let line = next.lines[0]
    try await f.library.editTranscript(talk: next.id, version: TranscriptLineVersion(line: line),
      change: .name(next.originalSpeaker(for: line), before: nil, input: "麦冬"))
    let before = try await f.library.rememberedVoices()
    XCTAssertTrue(before.isEmpty)
    try await teach(first, f.library)
    try await f.library.maintain(at: Date().addingTimeInterval(86400))
    _ = try await f.library.erase(.conversation(first.id))
    let reopened = try Library(vault: f.vault, makeEngine: voice)
    let remaining = try await reopened.rememberedVoices()
    XCTAssertTrue(remaining.isEmpty)
    XCTAssertNil(try f.vault.load(Conversation.self, first.key))
  }

  @MainActor func testEqualLengthReplacementCannotInheritAnOldVoice() async throws {
    let original = conversation(1, 7200)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [original], makeEngine: voice)
    try await teach(original, f.library)
    var saved = try f.vault.require(Conversation.self, original.key)
    saved.lines[2].hasAudio = false
    XCTAssertEqual(saved.remembered?.count, 1)
    saved.lines[2] = conversation(1, 7200).lines[2]
    XCTAssertNil(saved.remembered)
  }

  @MainActor func testFreeingSpaceKeepsVoluntaryVoiceAndRetiresOnlyTheOriginal() async throws {
    let first = conversation(1, 40000)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [first], makeEngine: voice)
    try await teach(first, f.library)
    let now = Date()
    let preview = try await f.library.storageCleanupPreview(capturing: false, at: now)
    XCTAssertEqual(Set(preview.ids), Set(first.lines.map(\.id)))
    _ = try await f.library.storageCleanup(preview, capturing: false, at: now)
    let library = try Library(vault: f.vault, makeEngine: voice)
    let rows = try await library.rememberedVoices()
    XCTAssertEqual(rows.map(\.name), ["小满"])
    XCTAssertEqual(rows.first?.playable, false)
    XCTAssertNil(try f.vault.load(PCM.self, first.lines[2].audioKey))
    XCTAssertEqual(try f.vault.require(Conversation.self, first.key).transcript.count, first.lines.count)
  }

  @MainActor func testAChangedOrIneligibleExampleCannotBeSaved() async throws {
    let talk = conversation(2, 900)
    var changed = talk
    changed.isPrivate = true
    XCTAssertNil(changed.voiceExample(for: talk.lines[2].id, days: 7, now: .now))
    for kind in 0..<5 {
      changed = talk
      switch kind {
      case 0: changed.lines[1].playbackBlocked = true
      case 1: changed.lines[1].speakerCorrection = .me
      case 2: changed.lines[1].matched = true
      case 3: changed.lines[1].hasAudio = false
      default: changed.lines[1].number = 3
      }
      XCTAssertNil(changed.voiceExample(for: talk.lines[2].id, days: 7, now: .now))
    }
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk], makeEngine: voice)
    let line = talk.lines[1]
    let source = try XCTUnwrap(talk.voiceExample(for: line.id, days: 7, now: .now))
    try await f.library.maintain(at: Date().addingTimeInterval(10 * 86400))
    do {
      try await f.library.editTranscript(talk: talk.id, version: TranscriptLineVersion(line: line),
        change: .name(talk.originalSpeaker(for: line), before: nil, input: "过期示例"), remembering: source)
      XCTFail("Stale example was accepted")
    } catch LocalError.changed {}
    let after = try f.vault.require(Conversation.self, talk.key)
    XCTAssertNil(after.remembered)
    XCTAssertNil(after.speakerNames)
  }
}

extension RecordingRenderTests {
  @MainActor func testVoiceDirectory() async throws {
    let examples: [(String, Double)] = [("小满", 550000), ("小满", 1600), ("麦冬", 23200), ("云舟", 88000),
      ("小满", 7400), ("夏至", 25000), ("晚晴", 48000), ("小路", 55000), ("Alex", 67000)]
    let talks = examples.enumerated().map { conversation($0.offset + 1, $0.element.1) }
    let f = try PhoneAudioFixture(self, wanted: false, talks: talks, makeEngine: voice)
    await f.phone.refresh()
    try await render(RememberedVoicesPage(), phone: f.phone, name: "voice-empty")
    for (talk, sample) in zip(talks, examples) { try await teach(talk, f.library, name: sample.0) }
    try await f.library.maintain(at: Date().addingTimeInterval(86400))
    await f.phone.refresh()
    try await render(RememberedVoicesPage(expandedName: "小满"), phone: f.phone, name: "directory-expanded")
    try await render(RememberedVoicesPage(), phone: f.phone, name: "directory-names", dark: true)
    try await render(RememberedVoicesPage(choose: { _ in }, expandedName: "小满"),
                     phone: f.phone, name: "directory-choose", size: .init(width: 320, height: 570))
    try await render(RememberedVoicesPage(expandedName: "小满"), phone: f.phone, name: "directory-narrow",
                     size: .init(width: 320, height: 560), dark: true, type: .xxLarge)
  }

  @MainActor func testVoiceComparisonAndSavedVoices() async throws {
    let first = conversation(1, 40000), next = conversation(2, 800)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [first, next], makeEngine: voice)
    try await teach(first, f.library)
    await f.phone.refresh()
    let line = next.lines[0]
    let editor = TranscriptEditor(talkID: next.id, request: .name(line, next.originalSpeaker(for: line)))
    try await render(editor, phone: f.phone, name: "voice-comparison", size: CGSize(width: 375, height: 680))
    try await render(RememberedVoicesPage(), phone: f.phone, name: "voice-library", size: CGSize(width: 320, height: 570), dark: true)
  }
}
