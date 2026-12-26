import AVFoundation
import CryptoKit
import XCTest
@testable import Tacit

private final class SyntheticSpeech: SpeechEngine {
  let value: String
  var fail = false
  var heard: [Int] = []
  var holdSamples = 0

  init(_ value: String = "我们在蓝色会议室讨论 Paper 版本 3.2。") { self.value = value }

  func detect(_ samples: [Float], final: Bool) throws -> Detection {
    if fail { throw LocalError.speech }
    let count = samples.count - (final ? 0 : holdSamples)
    let phrases = stride(from: 0, to: count, by: PCM.rate * 5).map { index in
      Phrase(interval: index..<min(index + PCM.rate * 5, count), vector: [1, 0])
    }
    return Detection(phrases: phrases, consumed: count)
  }

  func text(_ samples: [Float]) throws -> String {
    heard.append(samples.count)
    return value
  }
}

final class LibraryTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970))
  private let key = SymmetricKey(size: .bits256)
  private var root: URL!
  private var vault: Vault!
  private var speaker: SyntheticSpeech!
  private var library: Library!
  private var file: URL { root.appending(path: "isolated.sqlite") }

  override func setUpWithError() throws {
    root = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    vault = try Vault(file: file, key: key)
    speaker = SyntheticSpeech()
    library = try Library(vault: vault) { [speaker] in speaker! }
  }

  override func tearDownWithError() throws {
    library = nil
    vault = nil
    try FileManager.default.removeItem(at: root)
  }

  private func feed(_ seconds: Int, start: Date? = nil, session: UUID = UUID(), run: UUID = UUID()) throws {
    let journal = RecordingJournal(vault: vault)
    for i in stride(from: 0, to: seconds, by: 2) {
      let audio = PCM(Array(repeating: 0.125, count: min(2, seconds - i) * PCM.rate))
      try journal.append(Take(session: session, run: run, start: (start ?? now).addingTimeInterval(Double(i)), audio: audio))
    }
  }

  private func drain(_ target: Library? = nil) async throws {
    let source = target ?? library!
    for _ in 0..<100 {
      if try await !source.step(activeRun: nil) { return }
    }
    XCTFail("No progress")
  }

  func testBacklogCrossingRetentionDeadlineCannotCreatePermanentText() async throws {
    let start = Date().addingTimeInterval(-7 * 86_400 - 60)
    let line = SpokenLine(id: UUID(), start: start, duration: 1, cluster: "voice", matched: true)
    let talk = Conversation(id: UUID(), session: UUID(), lines: [line], admitted: true)
    try vault.put(talk, talk.key)
    try vault.put(PCM(Array(repeating: 0.125, count: PCM.rate)), line.audioKey)
    let queued = try Library(vault: vault) { [speaker] in speaker! }
    try await queued.maintain(at: start.addingTimeInterval(7 * 86_400 - 60))
    XCTAssertNotNil(try vault.load(PCM.self, line.audioKey))
    try await drain(queued)
    XCTAssertTrue(speaker.heard.isEmpty)
    let state = try await queued.snapshot()
    XCTAssertTrue(state.search("蓝色").isEmpty)
    let link = PhoneBinding(device: "android-sample", hub: "fixture", name: "Example", hubKey: "", identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let pending = try await queued.uploadBatch(for: link)
    XCTAssertTrue(pending.isEmpty)
    try feed(2, start: start)
    try await drain(queued)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    XCTAssertTrue(speaker.heard.isEmpty)
    try await queued.maintain(at: Date())
    XCTAssertNil(try vault.load(PCM.self, line.audioKey))
    XCTAssertTrue(try vault.keys("take/").isEmpty)
  }

  func testReminderMovesOnAfterProcessingAndDisappearsAfterQueueDeletion() async throws {
    let at = now.addingTimeInterval(-6.5 * 86_400)
    try feed(2, start: at)
    try feed(2, start: at.addingTimeInterval(200))
    try await library.maintain(at: now)
    let before = try await library.snapshot()
    XCTAssertEqual(before.recordingExpiry(at: now)?.captured, at)
    XCTAssertNil(before.recordingExpiry(at: now)?.conversation)
    XCTAssertEqual(try vault.keys("take/").count, 2)
    _ = try await library.step(activeRun: nil)
    let after = try await library.snapshot()
    XCTAssertEqual(after.recordingExpiry(at: now)?.captured, at.addingTimeInterval(200))
    try await library.erase(.since(at.addingTimeInterval(100)))
    let erased = try await library.snapshot()
    XCTAssertNil(erased.recordingExpiry(at: now))
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    XCTAssertEqual(erased.talks.count, 1)
    XCTAssertTrue(erased.talks[0].transcript.isEmpty)
  }

  func testReminderIgnoresAmbientAndPublishedAudioAndFollowsRetention() throws {
    let at = now.addingTimeInterval(-6.5 * 86_400)
    var line = SpokenLine(id: UUID(), start: at, duration: 2, cluster: "fixture")
    var talk = Conversation(id: UUID(), session: UUID(), lines: [line])
    XCTAssertNil(Daybook(talks: [talk]).recordingExpiry(at: now))
    line.matched = true
    line.text = "虚构的试验原文"
    talk.lines = [line]
    let reminder = try XCTUnwrap(Daybook(talks: [talk]).recordingExpiry(at: now))
    XCTAssertTrue(reminder.isDue(at: now))
    XCTAssertEqual(reminder.conversation, talk.id)
    XCTAssertFalse(try XCTUnwrap(Daybook(talks: [talk], days: 30).recordingExpiry(at: now)).isDue(at: now))
    XCTAssertNil(Daybook(talks: [talk], days: 0).recordingExpiry(at: now))
    talk.admitted = true
    XCTAssertNil(Daybook(talks: [talk]).recordingExpiry(at: now))
    talk.lines[0].text = nil
    talk.lines[0].failed = true
    XCTAssertEqual(Daybook(talks: [talk]).recordingExpiry(at: now)?.conversation, talk.id)
    talk.lines[0].hasAudio = false
    XCTAssertNil(Daybook(talks: [talk]).recordingExpiry(at: now))
  }

  func testReminderAdvancesWhileOfflineWithoutAnotherSweep() async throws {
    let first = now.addingTimeInterval(-7 * 86_400 + 10)
    let second = first.addingTimeInterval(120)
    try feed(2, start: first)
    try feed(2, start: second)
    try await library.maintain(at: now)
    let book = try await library.snapshot()
    XCTAssertEqual(book.recordingExpiry(at: now)?.captured, first)
    let later = now.addingTimeInterval(20)
    XCTAssertEqual(book.recordingExpiry(at: later)?.captured, second)
    XCTAssertEqual(book.recordingExpiry(at: later)?.isDue(at: later), true)
    XCTAssertNil(book.recordingExpiry(at: now.addingTimeInterval(131)))
    XCTAssertEqual(try vault.keys("take/").count, 2)
  }

  func testReminderSkipsDamagedRowsAndUsesCaptureTimeAfterClockChange() async throws {
    let first = now.addingTimeInterval(-6.5 * 86_400)
    try feed(2, start: first)
    try vault.put("unreadable", "take/bad")
    try feed(2, start: first.addingTimeInterval(300))
    try feed(2, start: first.addingTimeInterval(100))
    do {
      try await library.maintain(at: now)
      XCTFail("Damaged audio needs a warning")
    } catch LocalError.unreadableTake {}
    let before = try await library.snapshot()
    XCTAssertEqual(before.recordingExpiry(at: now)?.captured, first)
    _ = try await library.step(activeRun: nil)
    let after = try await library.snapshot()
    XCTAssertEqual(after.recordingExpiry(at: now)?.captured, first.addingTimeInterval(100))
    XCTAssertEqual(try vault.keys("take/").count, 3)
    let damaged = await library.unreadableTakes
    XCTAssertTrue(damaged)
  }

  func testIdleRefreshSkipsDaybookButNotIndependentRecordingGaps() async throws {
    let first = try await library.snapshot(ifChangedSince: nil, gaps: [])
    let initial = try XCTUnwrap(first)
    let idle = try await library.snapshot(ifChangedSince: initial.revision, gaps: initial.gaps)
    XCTAssertNil(idle)

    let gap = CaptureGap(id: UUID(), start: now, reason: .route)
    try vault.put([gap], "gaps")
    let interrupted = try await library.snapshot(ifChangedSince: initial.revision, gaps: initial.gaps)
    XCTAssertEqual(interrupted?.gaps, [gap])
    try vault.remove("gaps")
    let resumed = try await library.snapshot(ifChangedSince: initial.revision, gaps: [gap])
    XCTAssertEqual(resumed?.gaps, [])
    await library.touch()
    let changed = try await library.snapshot(ifChangedSince: initial.revision, gaps: [])
    XCTAssertNotEqual(try XCTUnwrap(changed).revision, initial.revision)
  }

  func testFirstVoiceConsentAndBoundary() async throws {
    try feed(45)
    try await drain()
    let initial = try await library.snapshot()
    XCTAssertTrue(speaker.heard.isEmpty)
    XCTAssertEqual(initial.talks.count, 1)
    let sample = try XCTUnwrap(initial.candidate)
    let playback = try await library.audio(sample.id)
    XCTAssertEqual(playback.count, 5 * PCM.rate)
    try await library.answer(sample, mine: true)
    try await drain()
    let first = try await library.snapshot()
    XCTAssertEqual(first.talks.first?.transcript.count, 9)
    XCTAssertEqual(first.search("paper 版本 3.2").first?.count, 9)
    XCTAssertTrue(first.search("Paper.*").isEmpty)
    let session = UUID()
    try feed(19, start: now.addingTimeInterval(100), session: session)
    try await drain()
    let draft = try await library.snapshot()
    XCTAssertNotNil(draft.talks.first?.preview)
    XCTAssertEqual(draft.search("蓝色").count, 1)
    try feed(1, start: now.addingTimeInterval(120), session: session)
    try await drain()
    let published = try await library.snapshot()
    XCTAssertEqual(published.search("蓝色").count, 2)
    XCTAssertEqual(published.talks.first?.transcript.count, 5)
    try await library.forgetVoice()
    let revoked = try await library.snapshot()
    XCTAssertFalse(revoked.confirmed)
    XCTAssertEqual(revoked.search("蓝色").count, 2)
  }

  func testRejectVoiceAndManualConsentDoesNotExtendToFutureSamples() async throws {
    let session = UUID()
    try feed(45, session: session)
    try await drain()
    let initial = try await library.snapshot()
    try await library.answer(XCTUnwrap(initial.candidate), mine: false)
    let rejected = try await library.snapshot()
    XCTAssertNil(rejected.candidate)
    let talk = try XCTUnwrap(rejected.talks.first)
    try await library.requestText(talk: talk.id, selected: Set(talk.lines.map(\.id)))
    try feed(10, start: now.addingTimeInterval(55), session: session)
    try await drain()
    let updated = try await library.snapshot()
    XCTAssertEqual(updated.talks.first?.transcript.count, 9)
    XCTAssertEqual(updated.talks.first?.lines.count, 11)
    XCTAssertNil(updated.talks.first?.lines.last?.text)
  }

  func testRecoveryRetainsQueueOnFailureAndDoesNotReplayCommittedAudio() async throws {
    try feed(6)
    speaker.fail = true
    do { _ = try await library.step(activeRun: nil); XCTFail("Failed analysis must surface") } catch {}
    XCTAssertEqual(try vault.keys("take/").count, 3)
    let journal = RecordingJournal(vault: vault)
    try journal.recover(at: now.addingTimeInterval(15))
    try journal.stop(nil, at: now.addingTimeInterval(20))
    let recovered = try Library(vault: Vault(file: file, key: key)) { SyntheticSpeech() }
    try await drain(recovered)
    let result = try await recovered.snapshot()
    XCTAssertEqual(result.talks.first?.lines.count, 2)
    XCTAssertEqual(result.gaps.first?.start, now.addingTimeInterval(6))
    XCTAssertEqual(result.gaps.first?.end, now.addingTimeInterval(20))
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    let again = try Library(vault: vault) { SyntheticSpeech() }
    try await drain(again)
    let second = try await again.snapshot()
    XCTAssertEqual(second.talks.count, 1)
    XCTAssertEqual(second.talks.first?.lines.count, 2)
  }

  func testUnfinishedPhraseSurvivesRestartWithoutOverlap() async throws {
    let run = UUID()
    speaker.holdSamples = 3 * PCM.rate
    try feed(30, run: run)
    try await library.maintain(at: now)
    let progressed = try await library.step(activeRun: run)
    XCTAssertTrue(progressed)
    let next = try await library.step(activeRun: run)
    XCTAssertFalse(next)
    let waiting = try vault.keys("take/").map { try vault.require(Take.self, $0) }
    XCTAssertEqual(waiting.map(\.audio.seconds), [1, 2])
    XCTAssertEqual(waiting.first?.start, now.addingTimeInterval(27))
    let pending = try await library.snapshot()
    XCTAssertEqual(pending.recordingExpiry(at: now)?.captured, waiting.first?.start)
    let restored = try Library(vault: Vault(file: file, key: key)) { SyntheticSpeech() }
    try await drain(restored)
    let recovered = try await restored.snapshot()
    XCTAssertEqual(recovered.talks.count, 1)
    let lines = try XCTUnwrap(recovered.talks.first?.lines)
    XCTAssertEqual(lines.map(\.duration).reduce(0, +), 30)
    for (prior, next) in zip(lines, lines.dropFirst()) { XCTAssertEqual(prior.end, next.start) }
  }

  func testRevocationClosesAdmissionForNewAudioInSameSession() async throws {
    let session = UUID()
    try feed(45, session: session)
    try await drain()
    let initial = try await library.snapshot()
    try await library.answer(XCTUnwrap(initial.candidate), mine: true)
    try await drain()
    try await library.forgetVoice()
    try feed(20, start: now.addingTimeInterval(46), session: session)
    try await drain()
    let result = try await library.snapshot()
    XCTAssertEqual(result.talks.count, 2)
    XCTAssertTrue(result.talks.first?.transcript.isEmpty == true)
    XCTAssertEqual(result.search("蓝色").count, 1)
    XCTAssertEqual(speaker.heard.count, 9)
  }

  func testExpiredPendingAudioIsNotTranscribedAfterRestart() async throws {
    try feed(4)
    try await library.maintain(at: now.addingTimeInterval(8 * 86_400))
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    try await drain()
    let result = try await library.snapshot()
    XCTAssertTrue(result.talks.isEmpty)
  }

  func testOpeningShowsRetainedTextBeforeReadingTheRawBacklog() async throws {
    try feed(5)
    try await drain()
    let initial = try await library.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    try await library.requestText(talk: talk.id, selected: [talk.lines[0].id])
    try await drain()
    // An unreadable queued take must not make retained transcripts inaccessible.
    try vault.put("unreadable", "take/bad")
    let reopened = try Library(vault: Vault(file: file, key: key)) { SyntheticSpeech() }
    let later = now.addingTimeInterval(8 * 86_400)
    try await reopened.maintain(at: later, opening: true)
    let history = try await reopened.snapshot()
    XCTAssertEqual(history.search("蓝色").first?.count, 1)
    XCTAssertEqual(history.talks.first?.lines.first?.hasAudio, false)
    do { try await reopened.maintain(at: later); XCTFail("Backlog fault not reported") } catch {}
    XCTAssertEqual(try vault.keys("take/"), ["take/bad"])
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  @MainActor func testUnreadableQueueRowsDoNotStallRecordingOrJoinAcrossMissingTime() async throws {
    let suite = "PhoneQueue-\(UUID())"
    let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let stamp = Date().addingTimeInterval(-60)
    let session = UUID(), run = UUID()
    try feed(2, start: stamp.addingTimeInterval(-9 * 86_400))
    try feed(2, start: stamp, session: session, run: run)
    // The fault spans more than one queue page. The two valid blocks are in
    // the same run but cannot be concatenated into a single four-second line.
    for i in 0..<33 { try vault.put("damaged", "take/bad-\(i)") }
    try feed(2, start: stamp.addingTimeInterval(6), session: session, run: run)
    let phone = Phone()
    phone.connect(library, microphone: try Microphone(vault: vault, preferences: preferences))
    phone.schedule()
    let limit = ContinuousClock.now + .seconds(4)
    while ContinuousClock.now < limit && (!phone.processingError || phone.book.talks.isEmpty) {
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTAssertTrue(phone.processingError)
    XCTAssertEqual(try vault.keys("take/").count, 33)
    XCTAssertEqual(try vault.require(String.self, "take/bad-0"), "damaged")
    let lines = phone.book.talks.flatMap(\.lines).sorted { $0.start < $1.start }
    XCTAssertEqual(lines.map(\.start), [stamp, stamp.addingTimeInterval(6)])
    XCTAssertEqual(lines.map(\.duration), [2, 2])
    // An ambiguous deletion cannot be presented as successful.
    do { try await library.erase(.since(stamp)); XCTFail("Unknown audio was ignored") } catch {}
    let readback = try await Library(vault: vault).snapshot()
    XCTAssertEqual(Set(readback.talks.flatMap(\.lines).map(\.id)), Set(lines.map(\.id)))
    for i in 0..<33 { try vault.remove("take/bad-\(i)") }
    phone.schedule()
    let until = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < until && phone.processingError { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertFalse(phone.processingError)
    XCTAssertEqual(phone.book.talks.flatMap(\.lines).count, 2)
  }

  func testMissingClipDoesNotBlockLaterTranscriptsAndCanBeRetried() async throws {
    try feed(10)
    try await drain()
    let initial = try await library.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    let first = try XCTUnwrap(talk.lines.first)
    let backup = try vault.require(PCM.self, first.audioKey)
    try vault.remove(first.audioKey)
    try await library.requestText(talk: talk.id, selected: Set(talk.lines.map(\.id)))
    try await drain()
    let after = try await library.snapshot()
    XCTAssertTrue(after.talks.first?.lines.first?.failed == true)
    XCTAssertEqual(after.talks.first?.transcript.map(\.id), [talk.lines[1].id])
    XCTAssertEqual(speaker.heard, [5 * PCM.rate])
    try vault.put(backup, first.audioKey)
    try await library.requestText(talk: talk.id, selected: [first.id])
    try await drain()
    let checked = try await library.snapshot()
    XCTAssertEqual(checked.talks.first?.transcript.count, 2)
    XCTAssertEqual(speaker.heard, [5 * PCM.rate, 5 * PCM.rate])
  }

  func testFailedTailAnalysisKeepsTheConversationAndQueueUntilRetry() async throws {
    let session = UUID(), run = UUID()
    try feed(30, session: session, run: run)
    _ = try await library.step(activeRun: run)
    let saved = try await library.snapshot()
    let old = try XCTUnwrap(saved.talks.first)
    try feed(2, start: now.addingTimeInterval(30), session: session, run: run)
    try feed(4, start: now.addingTimeInterval(32))
    speaker.fail = true
    do { try await library.erase(.conversation(old.id)); XCTFail("Unresolved tail was ignored") }
    catch LocalError.speech {}
    XCTAssertEqual(try vault.keys("take/").count, 3)
    XCTAssertEqual(try vault.keys("audio/").count, old.lines.count)
    speaker.fail = false
    try await library.erase(.conversation(old.id))
    try await drain()
    let result = try await library.snapshot()
    XCTAssertEqual(result.talks.map(\.start), [now.addingTimeInterval(32)])
    XCTAssertEqual(try vault.keys("audio/").count, 1)
  }

  func testRedactedPhraseCannotBePlayedOrProposedForVoiceConfirmation() async throws {
    let service = try Library(vault: vault) { SyntheticSpeech("已替换 [已脱敏:私钥]。") }
    try feed(45)
    try await drain(service)
    let initial = try await service.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    let sample = try XCTUnwrap(initial.candidate)
    try await service.requestText(talk: talk.id, selected: Set(talk.lines.map(\.id)))
    try await drain(service)
    let result = try await service.snapshot()
    XCTAssertNil(result.candidate)
    XCTAssertEqual(result.search("已替换").first?.count, 9)
    do { _ = try await service.audio(sample.id); XCTFail("Redacted audio exposed") } catch LocalError.missing {}
  }

  func testForgettingAPreviewDoesNotRestoreRedactedAudio() async throws {
    let service = try Library(vault: vault) { SyntheticSpeech("已替换 [已脱敏:私钥]。") }
    try feed(45)
    try await drain(service)
    let initial = try await service.snapshot()
    try await service.answer(XCTUnwrap(initial.candidate), mine: true)
    try feed(10, start: now.addingTimeInterval(90))
    try await drain(service)
    let ready = try await service.snapshot()
    let line = try XCTUnwrap(ready.talks.first?.lines.first)
    XCTAssertFalse(line.canPlay)
    XCTAssertNotNil(ready.talks.first?.preview)
    try await service.forgetVoice()
    let reopened = try Library(vault: Vault(file: file, key: key))
    let cleared = try await reopened.snapshot()
    XCTAssertNil(cleared.talks.first?.lines.first?.text)
    XCTAssertNil(cleared.talks.first?.preview)
    do { _ = try await reopened.audio(line.id); XCTFail("Redacted audio exposed") } catch LocalError.missing {}
  }

  func testNewConfirmationPreservesExistingLabelsWhenVoiceVectorsHaveExpired() async throws {
    var past = Conversation(id: UUID(), session: UUID())
    past.admitted = true
    for number in 1...2 {
      var line = SpokenLine(id: UUID(), start: now.addingTimeInterval(Double(number * 10)),
                            duration: 8, cluster: "guest-\(number)")
      line.number = number
      line.text = "往期发言"
      line.hasAudio = false
      past.lines.append(line)
    }
    try vault.put(past, past.key)
    let reopened = try Library(vault: vault) { SyntheticSpeech() }
    try feed(45, start: now.addingTimeInterval(120))
    try await drain(reopened)
    let initial = try await reopened.snapshot()
    try await reopened.answer(XCTUnwrap(initial.candidate), mine: true)
    let saved = try vault.require(Conversation.self, past.key)
    XCTAssertEqual(saved.lines.compactMap(\.number), [1, 2])
    XCTAssertEqual(saved.transcript.count, 2)
  }

  func testConversationRemovalIncludesItsQueuedTailButPreservesALaterConversation() async throws {
    let session = UUID(), run = UUID()
    try feed(30, session: session, run: run)
    let advanced = try await library.step(activeRun: run)
    XCTAssertTrue(advanced)
    let before = try await library.snapshot()
    let talk = try XCTUnwrap(before.talks.first)
    try feed(4, start: now.addingTimeInterval(30), session: session, run: run)
    let later = now.addingTimeInterval(700)
    try feed(4, start: later, session: session)
    try await library.erase(.conversation(talk.id))
    let reopened = try Library(vault: Vault(file: file, key: key)) { SyntheticSpeech() }
    try await drain(reopened)
    let after = try await reopened.snapshot()
    XCTAssertEqual(after.talks.map(\.start), [later])
    XCTAssertEqual(try vault.keys("audio/").count, 1)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
  }

  func testAtomicRemovalClearsAudioSearchAndPendingAfterRestart() async throws {
    try feed(15)
    try await drain()
    let initial = try await library.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    try await library.requestText(talk: talk.id, selected: Set(talk.lines.map(\.id)))
    try await drain()
    let saved = try await library.snapshot()
    XCTAssertEqual(saved.search("蓝色").first?.count, 3)
    try feed(6, start: now.addingTimeInterval(20))
    try await library.erase(.since(now.addingTimeInterval(9)))
    let cut = try await library.snapshot()
    XCTAssertEqual(cut.search("蓝色").first?.count, 1)
    XCTAssertEqual(try vault.keys("audio/").count, 1)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    try await library.erase(.conversation(talk.id))
    let fresh = try Library(vault: Vault(file: file, key: key)) { SyntheticSpeech() }
    try await drain(fresh)
    let final = try await fresh.snapshot()
    XCTAssertTrue(final.talks.isEmpty)
    XCTAssertTrue(final.search("蓝色").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
  }

  func testRetentionRequiresPreviewAndKeepsPublishedText() async throws {
    try feed(10)
    try await drain()
    let initial = try await library.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    try await library.requestText(talk: talk.id, selected: [talk.lines[0].id])
    try await drain()
    let later = now.addingTimeInterval(172_800)
    let impact = try await library.retentionImpact(1, at: later)
    XCTAssertEqual(impact, 2)
    do { try await library.maintain(at: later, retention: 1); XCTFail("Missing confirmation") } catch LocalError.changed {}
    XCTAssertEqual(try vault.keys("audio/").count, 2)
    try await library.maintain(at: later, retention: 1, approved: impact)
    let saved = try await library.snapshot()
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertEqual(saved.talks.first?.lines.count, 1)
    XCTAssertEqual(saved.search("蓝色").count, 1)
    XCTAssertEqual(saved.days, 1)
  }

  func testCiphertextOnlyAndWrongKeyDoesNotReplaceData() throws {
    let marker = "fictional-blue-room-sample"
    try vault.put(marker, "text")
    let bytes = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
    for url in bytes {
      XCTAssertNil(try Data(contentsOf: url).range(of: Data(marker.utf8)))
    }
    XCTAssertThrowsError(try Vault(file: file, key: SymmetricKey(size: .bits256)))
    XCTAssertEqual(try vault.require(String.self, "text"), marker)
    XCTAssertThrowsError(try vault.transaction {
      try vault.remove("text")
      throw LocalError.storage
    })
    XCTAssertEqual(try vault.require(String.self, "text"), marker)
  }

  private func syntheticVoice(_ name: String) throws -> [Float] {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: "wav"))
    let audio = try AVAudioFile(forReading: url)
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: audio.processingFormat, frameCapacity: AVAudioFrameCount(audio.length)))
    try audio.read(into: buffer)
    let channel = try XCTUnwrap(buffer.floatChannelData?[0])
    let samples = Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
    let rate = audio.processingFormat.sampleRate
    if rate == Double(PCM.rate) { return samples }
    let converter = try PCMResampler(rate: rate)
    return PCM(try converter.convert(samples) + converter.finish()).samples
  }

  func testFirstInstallFromPublishedModels() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["TACIT_VERIFY_SPEECH_DOWNLOAD"] == "1",
                      "Opt in to download the published speech models.")
    let directory = root.appending(path: "Speech")
    let installer = SpeechInstaller(directory: directory)
    let catalog = try SpeechResource.catalog()
    let before = try await installer.missingBytes()
    XCTAssertEqual(before, catalog.reduce(0) { $0 + $1.bytes })
    let installation = try await installer.prepare()
    for file in catalog {
      XCTAssertTrue(try file.verified(directory.appending(path: file.file)), file.file)
    }
    XCTAssertTrue(installation.music)
    let offline = SpeechInstaller(directory: directory) { _, _ in
      XCTFail("Reopening verified models should work offline")
      throw URLError(.notConnectedToInternet)
    }
    let reopened = try await offline.prepare()
    let engine = try OfflineSpeech(folder: reopened.directory)
    let voice = try syntheticVoice("test-onset")
    let text = try engine.text(voice)
    XCTAssertTrue(text.hasPrefix("午饭以后"), text)
  }

  func testMandarinOnsetSurvivesLateDetectionAndBatchBoundaries() throws {
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    // With this preceding sentence and pause, Silero can start over 600 ms into “午饭以后”.
    let prefix = try syntheticVoice("test-voice") + [Float](repeating: 0, count: PCM.rate * 7 / 10)
    let samples = try prefix + syntheticVoice("test-onset")
    let whole = try models.detect(samples, final: true)
    XCTAssertEqual(whole.phrases.count, 2)
    let first = try XCTUnwrap(whole.phrases.first)
    let second = try XCTUnwrap(whole.phrases.last)
    XCTAssertGreaterThanOrEqual(second.recording.lowerBound, first.recording.upperBound)
    XCTAssertLessThanOrEqual(second.recording.lowerBound, prefix.count)
    let text = try models.text(Array(samples[second.recording]))
    XCTAssertTrue(text.hasPrefix("午饭以后"), text)

    // Cut once before VAD confirms speech and once while the phrase is in progress.
    for offset in [PCM.rate * 11 / 10, PCM.rate * 2] {
      let head = try models.detect(Array(samples.prefix(prefix.count + offset)), final: false)
      XCTAssertEqual(head.phrases.count, 1)
      XCTAssertGreaterThanOrEqual(head.consumed, first.recording.upperBound)
      XCTAssertLessThanOrEqual(head.consumed, prefix.count)
      let tail = Array(samples.dropFirst(head.consumed))
      let resumed = try models.detect(tail, final: true)
      XCTAssertEqual(resumed.phrases.count, 1)
      let phrase = try XCTUnwrap(resumed.phrases.first)
      XCTAssertLessThanOrEqual(head.consumed + phrase.recording.lowerBound, prefix.count)
      let words = try models.text(Array(tail[phrase.recording]))
      XCTAssertTrue(words.hasPrefix("午饭以后"), words)
    }
  }

  @MainActor func testFirstOfflineRecordingSurvivesUntilVerifiedModelsArrive() async throws {
    let files = try SpeechResource.catalog()
    let fixtures = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let models = root.appending(path: "Speech")
    let installer = SpeechInstaller(directory: models, resources: files) { _, _ in
      throw URLError(.notConnectedToInternet)
    }
    let subject = try Library(vault: vault, installer: installer)
    let prefsName = "SpeechTests-" + UUID().uuidString
    let prefs = try XCTUnwrap(UserDefaults(suiteName: prefsName))
    defer { prefs.removePersistentDomain(forName: prefsName) }
    let phone = Phone()
    phone.connect(subject, microphone: try Microphone(vault: vault, preferences: prefs))
    let idle = try await subject.step(activeRun: nil)
    XCTAssertFalse(idle)
    XCTAssertFalse(FileManager.default.fileExists(atPath: models.path))
    let run = UUID()
    let take = Take(session: run, run: run, start: Date().addingTimeInterval(-10), audio: PCM(try syntheticVoice("test-voice")))
    try RecordingJournal(vault: vault).append(take)
    phone.schedule()
    let deadline = ContinuousClock.now + .seconds(5)
    while phone.speechSetup != .waiting && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertEqual(phone.speechSetup, .waiting)
    let queued = try XCTUnwrap(vault.keys("take/").first)
    XCTAssertEqual(try vault.require(Take.self, queued).audio.bytes, take.audio.bytes)
    // Supply the exact pinned assets in the app data directory. The test has no network.
    for file in files {
      let to = models.appending(path: file.file)
      try FileManager.default.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
      try FileManager.default.copyItem(at: fixtures.appending(path: file.file), to: to)
    }
    phone.resumePendingWork()
    let ready = ContinuousClock.now + .seconds(30)
    while phone.book.talks.isEmpty && ContinuousClock.now < ready { try await Task.sleep(for: .milliseconds(50)) }
    XCTAssertFalse(phone.enabled)
    XCTAssertEqual(phone.speechSetup, .ready)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    let talk = try XCTUnwrap(phone.book.talks.first)
    XCTAssertTrue(talk.transcript.isEmpty)
    try await subject.requestText(talk: talk.id, selected: Set(talk.lines.map(\.id)))
    try await drain(subject)
    let result = try await subject.snapshot()
    XCTAssertFalse(result.search("明天下午").isEmpty)
  }

  func testNativeSpeechModelsOnSyntheticMandarin() async throws {
    let samples = try syntheticVoice("test-voice")
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    let detected = try models.detect(samples, final: true)
    XCTAssertFalse(detected.phrases.isEmpty)
    XCTAssertTrue(detected.phrases.allSatisfy { $0.vector.count == 512 })
    let native = try Library(vault: vault) { models }
    let journal = RecordingJournal(vault: vault)
    let run = UUID()
    for start in stride(from: 0, to: samples.count, by: 32000) {
      let part = PCM(Array(samples[start..<min(start + 32000, samples.count)]))
      try journal.append(Take(session: run, run: run, start: now.addingTimeInterval(Double(start) / 16000), audio: part))
    }
    try await drain(native)
    let initial = try await native.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    XCTAssertTrue(talk.transcript.isEmpty)
    let first = try XCTUnwrap(talk.lines.first)
    let sound = try await native.audio(first.id)
    let region = try XCTUnwrap(detected.phrases.first)
    XCTAssertEqual(sound.count, region.recording.count)
    XCTAssertEqual(first.duration, Double(region.interval.count) / Double(PCM.rate))
    try await native.requestText(talk: talk.id, selected: Set(talk.lines.map(\.id)))
    try await drain(native)
    let result = try await native.snapshot()
    XCTAssertFalse(result.search("明天下午").isEmpty, String(describing: result.talks.first?.excerpt))
    XCTAssertFalse(result.search("会议室").isEmpty, String(describing: result.talks.first?.excerpt))
  }
}
