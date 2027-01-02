import AVFoundation
import CryptoKit
import XCTest
@testable import Tacit

final class SyntheticSpeech: SpeechEngine {
  let value: String
  var fail = false
  var heard: [Int] = []
  var holdSamples = 0
  var quietOnly = false
  var voice: [Float] = [1, 0]

  init(_ value: String = "我们在蓝色会议室讨论 Paper 版本 3.2。") { self.value = value }

  func voiceEmbedding(_ samples: [Float]) throws -> [Float] {
    if fail { throw LocalError.speech }
    return voice
  }

  func detect(_ samples: [Float], final: Bool) throws -> Detection {
    if fail { throw LocalError.speech }
    let count = samples.count - (final ? 0 : holdSamples)
    if quietOnly { return Detection(phrases: [], consumed: count, quietReplies: [0..<min(PCM.rate, count)]) }
    let phrases = stride(from: 0, to: count, by: PCM.rate * 5).map { index in
      Phrase(interval: index..<min(index + PCM.rate * 5, count), vector: voice)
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

  func testOrderedReadKeepsOversizedValuesAndRepeatedKeysAcrossPages() throws {
    let large = Data(repeating: 0x61, count: 1_048_601)
    let small = Data([1, 2, 3])
    try vault.put(large, "fixture/large")
    try vault.put(small, "fixture/small")
    let keys = ["fixture/small", "fixture/large", "fixture/small"]
    XCTAssertEqual(try vault.readOrdered(Data.self, keys: keys), [small, large, small])
    XCTAssertThrowsError(try vault.readOrdered(Data.self, keys: [keys[1], "fixture/missing"]))
    XCTAssertEqual(try vault.readOrdered(Data.self, keys: []), [])
    XCTAssertEqual(try vault.load(Data.self, keys[0]), small)
  }

  func testOpeningManyRecordingsPreservesOrderAndFailsOnAnUnreadableRow() async throws {
    let talks = (0..<133).map { index -> Conversation in
      let line = SpokenLine(id: UUID(), start: now.addingTimeInterval(Double(index)), duration: 0.5,
                            cluster: "dock", me: true, originalText: "河岸的第\(index)处标记。")
      return Conversation(id: UUID(), session: UUID(), lines: [line], admitted: true)
    }
    try vault.transaction {
      for talk in talks { try vault.put(talk, talk.key) }
    }
    let opened = try Library(vault: vault)
    let stored = await opened.talks
    XCTAssertEqual(stored.map(\.id), talks.map(\.id))
    XCTAssertEqual(stored.map { $0.lines[0].originalText }, talks.map { $0.lines[0].originalText })
    let keys = Array(talks.map(\.key).reversed())
    XCTAssertEqual(try vault.readOrdered(Conversation.self, keys: keys).map(\.key), keys)
    XCTAssertThrowsError(try vault.readOrdered(Conversation.self, keys: keys + ["talk/missing"]))
    try vault.put("Unreadable conversation", talks[79].key)
    XCTAssertThrowsError(try Library(vault: vault))
    XCTAssertEqual(try vault.keys("talk/").count, talks.count)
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

  func testPlaybackChecksExpiryBetweenSweepsWithoutExtendingOrDeletingTheClip() async throws {
    let old = SpokenLine(id: UUID(), start: now.addingTimeInterval(-8 * 86_400), duration: 1, cluster: "a")
    let recent = SpokenLine(id: UUID(), start: now, duration: 1, cluster: "b")
    let talk = Conversation(id: UUID(), session: UUID(), lines: [old, recent])
    try vault.put(talk, talk.key)
    let pcm = PCM(Array(repeating: 0.1, count: PCM.rate))
    for line in talk.lines { try vault.put(pcm, line.audioKey) }
    let service = try Library(vault: vault)
    let allowed = try await service.audio(recent.id)
    XCTAssertEqual(allowed.bytes, pcm.bytes)
    do { _ = try await service.audio(old.id); XCTFail("Expired audio was exposed") } catch LocalError.missing {}
    XCTAssertEqual(try vault.require(PCM.self, old.audioKey).bytes, pcm.bytes)
  }

  func testExpiredPreviewCannotBePublishedBetweenSweepsEvenAlongsideLiveAudio() async throws {
    var preview = SpokenLine(id: UUID(), start: now.addingTimeInterval(-7 * 86_400 - 2),
                             duration: 1, cluster: "mine", me: true, matched: true)
    preview.text = "周末的纸风车"
    let recent = SpokenLine(id: UUID(), start: preview.start.addingTimeInterval(300), duration: 1, cluster: "guest")
    let talk = Conversation(id: UUID(), session: UUID(), lines: [preview, recent])
    try vault.put(talk, talk.key)
    for line in talk.lines { try vault.put(PCM(Array(repeating: 0.1, count: PCM.rate)), line.audioKey) }
    let service = try Library(vault: vault)
    let before = try await service.snapshot()
    do {
      try await service.requestText(talk: talk.id, selected: [preview.id, recent.id])
      XCTFail("A stale selection cannot publish an expired preview or grant partial consent")
    } catch LocalError.changed {}
    let unchanged = try vault.require(Conversation.self, talk.key)
    XCTAssertFalse(unchanged.lines.contains(where: \.manual))
    // Phone.refresh asks for a changed snapshot after an unsuccessful request.
    // There may be less time left on the next clip than the sweep interval.
    let updated = try await service.snapshot(ifChangedSince: before.revision, gaps: before.gaps)
    let kept = try XCTUnwrap(updated?.talks.first)
    XCTAssertEqual(kept.lines.map(\.id), [recent.id])
    XCTAssertTrue(kept.transcript.isEmpty)
    XCTAssertNil(try vault.load(PCM.self, preview.audioKey))
    try await service.requestText(talk: kept.id, selected: kept.untranscribedClips)
    let confirmed = try vault.require(Conversation.self, talk.key)
    XCTAssertEqual(confirmed.lines.filter(\.manual).map(\.id), [recent.id])
    XCTAssertTrue(confirmed.transcript.isEmpty)
  }

  private func staleSpeaker(seconds: Int) throws -> Conversation {
    var talk = Conversation(id: UUID(), session: UUID())
    let voice = talk.assignSpeaker([1, 0], seconds: Double(seconds))
    let line = SpokenLine(id: UUID(), start: now.addingTimeInterval(-7 * 86_400 - 15),
                          duration: Double(seconds), cluster: voice)
    talk.lines = [line]
    try vault.put(talk, talk.key)
    try vault.put(PCM(Array(repeating: 0.125, count: seconds * PCM.rate)), line.audioKey)
    return talk
  }

  func testExpiredSpeakerCannotAuthorizeNewInputFromTheSameSession() async throws {
    let stale = try staleSpeaker(seconds: 10)
    try vault.put([Float(1), 0], "owner")
    try feed(10, start: stale.start.addingTimeInterval(90), session: stale.session)
    let service = try Library(vault: vault) { [speaker] in speaker! }
    try await drain(service)
    let current = try await service.snapshot()
    XCTAssertEqual(current.talks.count, 1)
    XCTAssertFalse(try XCTUnwrap(current.talks.first).admitted)
    XCTAssertNotNil(current.talks.first?.preview)
    XCTAssertTrue(current.talks.flatMap(\.transcript).isEmpty)
    XCTAssertNil(try vault.load(PCM.self, stale.lines[0].audioKey))
  }

  func testPairingSeedDoesNotReclassifyExpiredEvidenceBeforeOpening() async throws {
    let stale = try staleSpeaker(seconds: 24)
    try vault.put(PhoneVoiceSeed(vector: [1, 0], threshold: 0.49), PhoneHandshake.voiceKey)
    let service = try Library(vault: vault)
    try await service.consumeSeed()
    XCTAssertNil(try vault.load(Conversation.self, stale.key))
    XCTAssertEqual(try vault.require([Float].self, "owner"), [1, 0])
  }

  func testLateConfirmationCannotEnrollAnExpiredSample() async throws {
    let stale = try staleSpeaker(seconds: 45)
    let line = stale.lines[0]
    let candidate = VoiceCandidate(id: line.id, talk: stale.id, cluster: line.cluster)
    let service = try Library(vault: vault)
    let book = try await service.snapshot()
    XCTAssertNil(book.candidate)
    do { try await service.answer(candidate, mine: true); XCTFail("An expired sample is not a voice credential") }
    catch LocalError.changed {}
    XCTAssertNil(try vault.load([Float].self, "owner"))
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

  func testInterleavedSessionsKeepTheirOwnHeadAndTailDuringTargetedErasure() async throws {
    let phone = UUID(), independent = UUID()
    try feed(3, start: now.addingTimeInterval(-850), session: phone)
    try feed(3, start: now.addingTimeInterval(-60), session: phone)
    try feed(3, start: now.addingTimeInterval(-35), session: independent)
    try feed(2, start: now.addingTimeInterval(-30), session: phone)
    try await drain()
    let before = try await library.snapshot()
    XCTAssertEqual(before.talks.count, 3)
    let calls = before.talks.filter { $0.session == phone }
    let current = try XCTUnwrap(calls.first)
    let earlier = try XCTUnwrap(calls.last)
    let other = try XCTUnwrap(before.talks.first { $0.session == independent })
    XCTAssertEqual(current.lines.count, 2)
    try feed(2, start: now.addingTimeInterval(-24), session: independent)
    let incoming = try vault.keys("take/")
    try feed(2, start: now.addingTimeInterval(-20), session: phone)
    let initial = try vault.keys("take/")
    try await library.erase(.conversation(earlier.id))
    XCTAssertEqual(try vault.keys("take/"), initial)
    try await library.erase(.conversation(current.id))
    XCTAssertEqual(try vault.keys("take/"), incoming)
    let fresh = try Library(vault: Vault(file: file, key: key)) { SyntheticSpeech() }
    try await drain(fresh)
    let remaining = try await fresh.snapshot()
    XCTAssertEqual(remaining.talks.map(\.id), [other.id])
    XCTAssertEqual(remaining.talks.first?.lines.count, 2)
    XCTAssertEqual(try vault.keys("audio/").count, 2)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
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
    // The synthetic input advances 26 seconds without advancing the wall clock.
    try await library.erase(.since(now.addingTimeInterval(9)), through: now.addingTimeInterval(26))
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
    XCTAssertEqual(impact.count, 2)
    XCTAssertEqual(impact.withoutText, 1)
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

  func testPhoneClipsRejectMalformedAndOverlappingAudioBeforeSlicing() throws {
    let phrase = Phrase(interval: 11..<20, vector: [1], leadingSamples: 1)
    let valid = Detection(phrases: [phrase], consumed: 23, quietReplies: [0..<10, 20..<23])
    XCTAssertEqual(try valid.phoneClips(sampleCount: 24).map(\.range), [0..<10, 10..<20, 20..<23])
    XCTAssertThrowsError(try valid.phoneClips(sampleCount: 22))
    for padding in [Int.min, -10, 12, Int.max] {
      var bad = valid
      bad.phrases[0].leadingSamples = padding
      XCTAssertThrowsError(try bad.phoneClips(sampleCount: 24))
    }
    for invalid in [-1..<1, 0..<11, 20..<20, 21..<24] {
      var bad = valid
      bad.quietReplies = [invalid]
      XCTAssertThrowsError(try bad.phoneClips(sampleCount: 24))
    }
  }

  func testQuietBatchesRejoinOnlyTheSameLiveConversationAndNeverAuthorizeASpeaker() async throws {
    let start = now.addingTimeInterval(-1600)
    let session = UUID()
    try vault.put([Float(1), 0], "owner")
    speaker.quietOnly = true
    try feed(2, start: start, session: session)
    try await drain()
    let initial = try await library.snapshot()
    let original = try XCTUnwrap(initial.talks.first)
    let cold = try Library(vault: vault) { [speaker] in speaker! }
    try feed(2, start: start.addingTimeInterval(31), session: session)
    try await drain(cold)
    let paired = try await cold.snapshot()
    XCTAssertEqual(paired.talks.count, 1)
    XCTAssertEqual(paired.talks.first?.id, original.id)
    XCTAssertEqual(paired.talks.first?.lines.count, 2)
    XCTAssertTrue(speaker.heard.isEmpty)
    speaker.quietOnly = false
    try feed(19, start: start.addingTimeInterval(62), session: session)
    try await drain(cold)
    let mixed = try await cold.snapshot()
    XCTAssertEqual(mixed.talks.count, 1)
    let talk = try XCTUnwrap(mixed.talks.first)
    XCTAssertFalse(talk.admitted)
    let stored = try vault.require(Conversation.self, talk.key)
    XCTAssertEqual(stored.speakers.first?.seconds, 19)
    XCTAssertEqual(stored.lines.filter(\.isQuietReply).count, 2)
    XCTAssertTrue(stored.lines.filter(\.isQuietReply).allSatisfy { !$0.matched && $0.text == "" })
    XCTAssertTrue(talk.transcript.isEmpty)
    speaker.quietOnly = true
    try feed(2, start: start.addingTimeInterval(700), session: session)
    try await drain(cold)
    try feed(2, start: start.addingTimeInterval(705))
    try await drain(cold)
    let split = try await cold.snapshot()
    XCTAssertEqual(split.talks.count, 3)
  }

  func testQuietAnswersCannotBridgeTwoShortOwnerSamplesOrExtendDeletion() async throws {
    let start = now.addingTimeInterval(-900)
    let session = UUID()
    try vault.put([Float(1), 0], "owner")
    let service = try Library(vault: vault) { [speaker] in speaker! }
    try feed(10, start: start, session: session)
    try await drain(service)
    speaker.quietOnly = true
    try feed(2, start: start.addingTimeInterval(300), session: session)
    try await drain(service)
    let first = try await service.snapshot()
    let opened = try XCTUnwrap(first.talks.first)
    XCTAssertEqual(opened.lines.filter(\.isQuietReply).count, 1)
    speaker.quietOnly = false
    try feed(10, start: start.addingTimeInterval(700), session: session)
    try await drain(service)
    let split = try await service.snapshot()
    XCTAssertEqual(split.talks.count, 2)
    XCTAssertFalse(split.talks.contains(where: \.admitted))
    XCTAssertTrue(split.talks.flatMap(\.transcript).isEmpty)

    // Same boundary while deleting an earlier conversation with queued input.
    let nextSession = UUID(), next = now.addingTimeInterval(30)
    try feed(10, start: next, session: nextSession)
    try await drain(service)
    speaker.quietOnly = true
    try feed(2, start: next.addingTimeInterval(300), session: nextSession)
    try await drain(service)
    let before = try await service.snapshot()
    let selected = try XCTUnwrap(before.talks.first { $0.session == nextSession })
    let future = next.addingTimeInterval(700)
    speaker.quietOnly = false
    try feed(4, start: future, session: nextSession)
    try await service.erase(.conversation(selected.id))
    let other = try Library(vault: Vault(file: file, key: key)) { [speaker] in speaker! }
    try await drain(other)
    let after = try await other.snapshot()
    XCTAssertEqual(after.talks.filter { $0.session == nextSession }.map(\.start), [future])
  }

  func testManualQuietAnswerDoesNotCloseOrAuthorizeSubsequentAudio() async throws {
    let session = UUID(), start = now.addingTimeInterval(-600)
    speaker.quietOnly = true
    try feed(2, start: start, session: session)
    try await drain()
    let book = try await library.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    let line = try XCTUnwrap(talk.lines.first)
    try await library.requestText(talk: talk.id, selected: [line.id])
    try await drain()
    speaker.quietOnly = false
    try feed(5, start: start.addingTimeInterval(31), session: session)
    try await drain()
    let after = try await library.snapshot()
    XCTAssertEqual(after.talks.count, 1)
    let current = try XCTUnwrap(after.talks.first)
    XCTAssertEqual(current.id, talk.id)
    XCTAssertEqual(current.transcript.map(\.id), [line.id])
    XCTAssertEqual(current.lines.count, 2)
    XCTAssertFalse(try XCTUnwrap(current.lines.last).manual)
    XCTAssertEqual(speaker.heard, [PCM.rate])
    let live = try await library.storageCloudPlan(at: now)
    XCTAssertTrue(live.audio.isEmpty, "An open microphone still protects the entire conversation")
    try RecordingJournal(vault: vault).stop(nil, at: now)
    let backup = try await library.storageCloudPlan(at: now)
    XCTAssertEqual(backup.audio, [line.id])
    XCTAssertEqual(backup.text.records.flatMap(\.lines).map(\.id), [line.id])

    // The next five seconds complete a ten-second speaker match, short
    // of automatic admission. Its preview must stay out of both exports.
    try vault.put([Float(1), 0], "owner")
    let previewSpeech = SyntheticSpeech("还没确认的紫色画板。")
    let returned = try Library(vault: vault) { previewSpeech }
    try feed(5, start: start.addingTimeInterval(36), session: session)
    try RecordingJournal(vault: vault).stop(nil, at: now)
    try await drain(returned)
    let updated = try await returned.snapshot()
    let partial = try XCTUnwrap(updated.talks.first)
    XCTAssertFalse(partial.admitted)
    XCTAssertFalse(partial.awaitingText)
    XCTAssertEqual(partial.preview, previewSpeech.value)
    let previewPlan = try await returned.storageCloudPlan(at: now)
    XCTAssertEqual(previewPlan.audio, [line.id])
    XCTAssertEqual(previewPlan.text.records.flatMap(\.lines).map(\.text), [speaker.value])
    let local = try await returned.storageSnapshot(includePrivate: true, includeAudio: true, at: now)
    XCTAssertEqual(local.records.flatMap(\.lines).map(\.id), [line.id])
    XCTAssertEqual(local.records.first?.lines.first?.pcm, try vault.require(PCM.self, line.audioKey).bytes)
  }

  func testDeletingQuietConversationDrainsItsQueuedTailOnly() async throws {
    let start = now.addingTimeInterval(-1000)
    let session = UUID()
    speaker.quietOnly = true
    try feed(2, start: start, session: session)
    try await drain()
    let book = try await library.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    let first = try XCTUnwrap(talk.lines.first)
    let later = start.addingTimeInterval(780)
    // A second unconfirmed reply may join the first, but it does not
    // move the ten-minute boundary far enough to absorb the 780s take.
    try feed(2, start: start.addingTimeInterval(300), session: session)
    try feed(2, start: later, session: session)
    let active = try await library.growingSession(of: talk.id)
    XCTAssertEqual(active, session)
    try await library.erase(.conversation(talk.id))
    let reopened = try Library(vault: Vault(file: file, key: key)) { [speaker] in speaker! }
    try await drain(reopened)
    let remaining = try await reopened.snapshot()
    XCTAssertEqual(remaining.talks.map(\.start), [later])
    XCTAssertNil(try vault.load(PCM.self, first.audioKey))
    XCTAssertEqual(try vault.keys("audio/").count, 1)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
  }

  func testLateConsentDoesNotPromoteAnAlreadyPublishedLine() async throws {
    let saved = SpokenLine(id: UUID(), start: now.addingTimeInterval(-100), duration: 1, cluster: "published",
                           originalText: "西门。")
    let quiet = SpokenLine(id: SpokenLine.quietReplyID(), start: saved.end, duration: 1, cluster: SpokenLine.quietReply,
                           originalText: "")
    let talk = Conversation(id: UUID(), session: UUID(), lines: [saved, quiet], admitted: true)
    try vault.put(talk, talk.key)
    let source = try Library(vault: vault)
    do {
      try await source.requestText(talk: talk.id, selected: [saved.id, quiet.id])
      XCTFail("Stale selections must not grant partial consent")
    } catch LocalError.changed {}
    let after = try await source.snapshot()
    let current = try XCTUnwrap(after.talks.first)
    XCTAssertFalse(current.lines.contains(where: \.manual))
    XCTAssertEqual(current.transcript.map(\.id), [saved.id])
    XCTAssertEqual(current.untranscribedClips, [quiet.id])
  }

  func testOnlyRechecksClippedRepliesAndProtectsNumbersAndNegatives() throws {
    let clip = [Float](repeating: 0.01, count: PCM.rate)
    for protected in ["No.", "Don't", "先别。", "三十", "1.5", "seven", "嗯", "Go.", "Left!", "ON", "Yes."] {
      let answer = SpeechWindow.checkPhoneEdge(protected, samples: clip) { _ in
        XCTFail("An unambiguous or sensitive reply must not be reinterpreted")
        return "改写。"
      }
      XCTAssertEqual(answer, protected)
    }
    let source = SyntheticSpeech("In.")
    XCTAssertEqual(try source.replyText(clip, before: 1, followsSpeech: false), "In.")
    XCTAssertEqual(source.heard, [clip.count])
    var attempts: [[Float]] = []
    let chosen = SpeechWindow.checkPhoneEdge("In.", samples: clip) { audio in
      attempts.append(audio)
      return "应当。"
    }
    XCTAssertEqual(chosen, "应当。")
    XCTAssertEqual(attempts.count, 2)
    XCTAssertNotEqual(attempts.first, attempts.last)
    XCTAssertTrue(attempts.allSatisfy { $0.filter { $0 != 0 } == clip })
    var checks = 0
    let uncertain = SpeechWindow.checkPhoneEdge("In.", samples: clip) { _ in
      checks += 1
      return checks == 1 ? "应当。" : "。"
    }
    XCTAssertEqual(uncertain, "In.")
    let unavailable = SpeechWindow.checkPhoneEdge("In.", samples: clip) { _ in throw LocalError.speech }
    XCTAssertEqual(unavailable, "In.")
  }

  func testClippedOnsetBeforeSpeechStaysPlayableWithoutInventedWords() async throws {
    let ramp = [1, 1, 1, 1, 1, 2, 6, 12, 24, 48, 96, 192].flatMap { scale in
      (0..<512).map { Float(($0 / 40).isMultiple(of: 2) ? scale : -scale) / 32768 }
    }
    let pcm = PCM(ramp)
    XCTAssertFalse(OfflineSpeech.touchesOnset(0.9))
    XCTAssertFalse(OfflineSpeech.clippedOnset(ramp + ramp))
    XCTAssertFalse(OfflineSpeech.clippedOnset(Array(ramp.reversed())))
    let clip = SpokenLine(id: SpokenLine.quietReplyID(), start: now.addingTimeInterval(-100), duration: pcm.seconds,
                          cluster: SpokenLine.quietReply, originalText: "")
    let sentence = SpokenLine(id: UUID(), start: clip.end.addingTimeInterval(0.75), duration: 1,
                              cluster: "speaker", originalText: "完整的一句。")
    let talk = Conversation(id: UUID(), session: UUID(), lines: [clip, sentence], admitted: true)
    try vault.put(pcm, clip.audioKey)
    try vault.put(talk, talk.key)
    let source = try Library(vault: vault) { [speaker] in speaker! }
    try await source.requestText(talk: talk.id, selected: [clip.id])
    try await drain(source)
    let book = try await source.snapshot()
    let after = try XCTUnwrap(book.talks.first)
    XCTAssertEqual(after.transcript.map(\.id), [sentence.id])
    XCTAssertTrue(speaker.heard.isEmpty)
    let playable = try await source.audio(clip.id)
    XCTAssertEqual(pcm.bytes, playable.bytes)
    XCTAssertTrue(book.canRequestTranscription(after))
  }

  func testQuietPhoneAnswersAroundLoudImpulsesDoNotIncludeTheImpulses() throws {
    let answer = try syntheticVoice("test-reply").map { $0 * 0.001 }
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let models = try OfflineSpeech(folder: folder)
    let direct = try Models(directory: folder)
    let gap = [Float](repeating: 0, count: PCM.rate)
    var tap = gap
    tap[PCM.rate / 2] = 0.9
    let empty = try models.detectPhone(tap + gap + tap, final: true)
    XCTAssertTrue(empty.quietReplies.isEmpty)
    let sample = PCM(gap + answer + tap + answer + gap)
    let result = try models.detectPhone(sample.samples, final: true)
    XCTAssertTrue(result.phrases.isEmpty)
    XCTAssertEqual(result.quietReplies.count, 2)
    let click = gap.count + answer.count + PCM.rate / 2
    for range in result.quietReplies {
      XCTAssertFalse(range.contains(click))
      let clip = Array(sample.samples[range])
      // A labelled clip must get exactly the ordinary full pass. A quiet
      // reply, explicitly requested, can use the additional context checks.
      XCTAssertEqual(try models.text(clip), try direct.transcribe(SpeechWindow.padded(clip)).text)
      XCTAssertTrue(try models.replyText(clip, before: nil, followsSpeech: false).contains("好"))
    }
  }

  func testQuietPhoneAnswersAtDifferentLevelsKeepTheirOwnWordsAndSamples() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    // A short reply followed by a much softer time. Neither source has
    // enough evidence to count as a confirmed speaker in this recording.
    var mix = [Float](repeating: 0, count: 11 * PCM.rate)
    func place(_ samples: [Float], at start: Int, peak: Float) throws {
      let maximum = try XCTUnwrap(samples.map { abs($0) }.max())
      XCTAssertGreaterThan(maximum, 0)
      for i in samples.indices { mix[start + i] = (samples[i] / maximum * peak).rounded() / 32768 }
    }
    try place(syntheticVoice("test-reply"), at: 15_555, peak: 1295)
    try place(Array(syntheticVoice("test-voice").prefix(19_712)), at: 114_060, peak: 20)
    let pcm = PCM(mix)
    let ordinary = try OfflineSpeech(folder: folder, enableMusic: false).detectPhone(pcm.samples, final: true)
    XCTAssertTrue(ordinary.phrases.isEmpty)
    XCTAssertEqual(ordinary.quietReplies.count, 1)

    let models = try OfflineSpeech(folder: folder)
    let result = try models.detectPhone(pcm.samples, final: true)
    XCTAssertTrue(result.phrases.isEmpty)
    XCTAssertEqual(result.quietReplies.first, ordinary.quietReplies.first)
    let clips = try result.phoneClips(sampleCount: pcm.count)
    XCTAssertEqual(clips.count, 2)
    for (clip, (at, word)) in zip(clips, [(18_000, "好"), (122_000, "明天")]) {
      XCTAssertTrue(clip.range.contains(at))
      XCTAssertNil(clip.voice)
      let samples = Array(pcm.samples[clip.range])
      XCTAssertEqual(PCM(samples).bytes, pcm.bytes.subdata(in: (clip.range.lowerBound * 2)..<(clip.range.upperBound * 2)))
      XCTAssertTrue(try models.replyText(samples, before: nil, followsSpeech: false).contains(word))
    }
  }

  func testSofterReplyCanUseTheRemainingPauseWithoutTakingItsNeighboursAudio() async throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let speech = try OfflineSpeech(folder: folder)
    let first = try syntheticVoice("test-reply")
    let second = try syntheticVoice("test-voice").prefix(15_700)
    let firstPeak = try XCTUnwrap(first.map(abs).max())
    let secondPeak = try XCTUnwrap(second.map(abs).max())
    let start = 15_555, next = start + first.count + 9_500
    var mix = [Float](repeating: 0, count: next + second.count + PCM.rate)
    for i in first.indices { mix[start + i] = (first[i] * 1_223 / firstPeak).rounded() / 32768 }
    let single = try speech.detectPhone(mix, final: true)
    let earlier = try XCTUnwrap(single.quietReplies.first)
    XCTAssertTrue(earlier.contains(start + first.count / 2))
    // The second word fits, but a full 750 ms lead would replay part of the first clip.
    XCTAssertLessThan(next - earlier.upperBound, 12_000)
    for i in second.indices { mix[next + i] = (second[i] * 15 / secondPeak).rounded() / 32768 }
    let pcm = PCM(mix)
    let service = try Library(vault: vault) { speech }
    let at = now.addingTimeInterval(-60)
    try RecordingJournal(vault: vault).append(Take(session: UUID(), run: UUID(), start: at, audio: pcm))
    try await drain(service)
    let before = try await service.snapshot()
    let talk = try XCTUnwrap(before.talks.first)
    XCTAssertTrue(talk.transcript.isEmpty)
    XCTAssertTrue(talk.speakers.isEmpty)
    XCTAssertEqual(talk.lines.count, 2)
    let saved = try XCTUnwrap(talk.lines.first)
    let oldAudio = try await service.audio(saved.id)
    XCTAssertEqual(oldAudio.bytes, pcm.bytes.subdata(in: (2 * earlier.lowerBound)..<(2 * earlier.upperBound)))
    let later = try XCTUnwrap(talk.lines.dropFirst().first)
    XCTAssertTrue(later.isQuietReply)
    XCTAssertFalse(later.permitsRecognition(admitted: true))
    XCTAssertFalse(CloudSpeechSource(talk: talk, line: later).permitsUpload)
    let audio = try await service.audio(later.id)
    let offset = Int((later.start.timeIntervalSince(at) * Double(PCM.rate)).rounded())
    XCTAssertGreaterThanOrEqual(offset, earlier.upperBound)
    XCTAssertLessThanOrEqual(offset, next)
    XCTAssertGreaterThanOrEqual(offset + audio.count, next + second.count)
    XCTAssertEqual(audio.bytes, pcm.bytes.subdata(in: (2 * offset)..<(2 * (offset + audio.count))))
    try await service.requestText(talk: talk.id, selected: [later.id])
    try await drain(service)
    let after = try await service.snapshot()
    let updated = try XCTUnwrap(after.talks.first)
    XCTAssertEqual(updated.transcript.map(\.id), [later.id])
    XCTAssertFalse(updated.admitted)
    XCTAssertFalse(after.search("明天下午").isEmpty)
    XCTAssertTrue(after.search("好").isEmpty)
  }

  func testQuietWordSurvivesATapBelowTheCutoffWithoutSavingTheTapOrPadding() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let speech = try OfflineSpeech(folder: folder)
    let word = try syntheticVoice("test-voice").prefix(7_225)
    let peak = try XCTUnwrap(word.map(abs).max())
    let start = 16_103, tap = 58_377
    var mix = [Float](repeating: 0, count: 4 * PCM.rate)
    mix[tap] = 1_472.0 / 32768
    XCTAssertTrue(try speech.detectPhone(mix, final: true).quietReplies.isEmpty)
    for i in word.indices { mix[start + i] = (word[i] * 14 / peak).rounded() / 32768 }
    let pcm = PCM(mix)
    let withoutTagger = try OfflineSpeech(folder: folder, enableMusic: false)
    XCTAssertTrue(try withoutTagger.detectPhone(pcm.samples, final: true).quietReplies.isEmpty)
    let result = try speech.detectPhone(pcm.samples, final: true)
    XCTAssertTrue(result.phrases.isEmpty)
    XCTAssertEqual(result.consumed, pcm.count)
    let clips = try result.phoneClips(sampleCount: pcm.count)
    XCTAssertEqual(clips.count, 1)
    let clip = try XCTUnwrap(clips.first)
    XCTAssertNil(clip.voice)
    XCTAssertTrue(clip.range.contains(start))
    XCTAssertTrue(clip.range.contains(start + word.count - 1))
    XCTAssertFalse(clip.range.contains(tap))
    let audio = Array(pcm.samples[clip.range])
    XCTAssertEqual(PCM(audio).bytes, pcm.bytes.subdata(in: (2 * clip.range.lowerBound)..<(2 * clip.range.upperBound)))
    let text = try speech.replyText(audio, before: nil, followsSpeech: false)
    XCTAssertTrue(text.contains("明天"), text)
  }

  func testManualShortAnswerCanRecheckAnIsolatedFullLevelWordWithoutChangingSpeakerText() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let speech = try OfflineSpeech(folder: folder)
    let answer = try syntheticVoice("test-reply")
    let peak = try XCTUnwrap(answer.map(abs).max())
    let start = 12_003
    var mix = roomNoise(97).prefix(start + answer.count + 3_288).map { $0 * 0.08 }
    for i in answer.indices { mix[start + i] += answer[i] * 0.14 / peak }
    let audio = PCM(mix).samples
    let first = try speech.text(audio)
    let answerText = try speech.replyText(audio, before: nil, followsSpeech: false)
    XCTAssertTrue(answerText.contains("好"), answerText)
    XCTAssertEqual(try speech.text(audio), first)
    XCTAssertEqual(try speech.replyText(audio, before: nil, followsSpeech: true), first)
    for protected in ["No.", "Okay.", "Left.", "三点。", "不能。", "确定。"] {
      XCTAssertEqual(QuietRoom.review(protected, samples: audio) { _ in XCTFail(protected); return "好。" }, protected)
    }
  }

  func testMotorDoesNotPublishAWordWhenManuallyCheckingAQuietPhoneClip() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let engine = try OfflineSpeech(folder: folder)
    // A motor with a stable third harmonic. It used to be kept as a
    // possible reply and transcribed as a word despite containing no voice.
    var a = [Float](repeating: 0, count: 79_041)
    for i in 0..<8_566 {
      let t = Double(i) / Double(PCM.rate), angle = 2 * Double.pi * 203 * t
      let value = sin(angle) * (0.55 + 0.45 * sin(35 * t)) + 0.17 * sin(3 * angle)
      a[26_506+i] = Float(40 * value / 32768)
    }
    let pcm = PCM(a)
    let found = try engine.detectPhone(pcm.samples, final: true)
    XCTAssertTrue(found.phrases.isEmpty)
    let saved = try XCTUnwrap(found.quietReplies.first)
    let selected = Array(pcm.samples[saved])
    XCTAssertEqual(PCM(selected).bytes, pcm.bytes.subdata(in: (2 * saved.lowerBound)..<(2 * saved.upperBound)))
    let text = try engine.replyText(selected, before: nil, followsSpeech: false)
    XCTAssertTrue(SpokenLine.recognizedText(text).isEmpty, text)
    for locked in ["不行。", "No.", "三点。", "Left."] {
      XCTAssertEqual(QuietRoom.review(locked, samples: selected) { _ in XCTFail(); return "" }, locked)
    }
  }

  func testQuietVoiceUnderOrBesideALouderToneKeepsItsReading() throws {
    let voice = try syntheticVoice("test-reply")
    let scale = 0.004 / (try XCTUnwrap(voice.map(abs).max()))
    for start in [1_300, 12_000] {
      var audio = [Float](repeating: 0, count: 2 * PCM.rate)
      for i in 0..<8_640 { audio[start + i] = 0.015 * sin(Float(i) * 0.18256) }
      for i in voice.indices { audio[12_000 + i] += voice[i] * scale }
      let clip = PCM(audio).samples
      // Over 95% of the energy belongs to the tone. Even a much softer
      // second source must veto a noise-only decision.
      XCTAssertEqual(QuietRoom.review("好。", samples: clip) { _ in XCTFail(); return "" }, "好。")
    }
  }

  func testDeferredSoftReplyKeepsItsDetectionGridAcrossTheThirtySecondBatch() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let speech = try OfflineSpeech(folder: folder)
    let word = try syntheticVoice("test-voice").prefix(7_225)
    let peak = try XCTUnwrap(word.map(abs).max())
    let cut = 30 * PCM.rate, tap = 472_577
    // The first onset used to move when resuming the queue. At the
    // second, a weak attack falls just outside a 32 ms energy frame.
    for start in [451_127, 450_411] {
      var mix = [Float](repeating: 0, count: cut + 2 * PCM.rate)
      mix[tap] = 1_472.0 / 32768
      for i in word.indices { mix[start + i] = (word[i] * 14 / peak).rounded() / 32768 }
      let head = try speech.detectPhone(Array(mix.prefix(cut)), final: false)
      XCTAssertTrue(try head.phoneClips(sampleCount: cut).isEmpty)
      XCTAssertLessThanOrEqual(head.consumed, start)
      let tail = Array(mix.dropFirst(head.consumed))
      let result = try speech.detectPhone(tail, final: true)
      let clips = try result.phoneClips(sampleCount: tail.count)
      XCTAssertEqual(clips.count, 1)
      let clip = try XCTUnwrap(clips.first)
      XCTAssertNil(clip.voice)
      let begin = head.consumed + clip.range.lowerBound
      let end = head.consumed + clip.range.upperBound
      XCTAssertLessThanOrEqual(begin, start)
      XCTAssertGreaterThanOrEqual(end, start + word.count)
      XCTAssertLessThanOrEqual(end, tap)
      let audio = Array(tail[clip.range])
      XCTAssertEqual(audio, Array(mix[begin..<end]))
      XCTAssertTrue(try speech.replyText(audio, before: nil, followsSpeech: false).contains("明天"))
    }
  }

  func testVerySoftReplyBeforeAnImpactIsPlayableAndNeedsIndependentConfirmation() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let word = try syntheticVoice("test-voice").prefix(15_700)
    let peak = try XCTUnwrap(word.map(abs).max())
    let onset = 14_812, impact = 60_227
    var mix = [Float](repeating: 0, count: 4 * PCM.rate)
    for i in word.indices { mix[onset + i] = (word[i] / peak * 7).rounded() / 32768 }
    mix[impact] = 1805 / 32768
    let pcm = PCM(mix)
    let unconfirmed = try OfflineSpeech(folder: folder, enableMusic: false).detectPhone(pcm.samples, final: true)
    XCTAssertTrue(unconfirmed.phrases.isEmpty)
    XCTAssertTrue(unconfirmed.quietReplies.isEmpty)

    let speech = try OfflineSpeech(folder: folder)
    let result = try speech.detectPhone(pcm.samples, final: true)
    XCTAssertTrue(result.phrases.isEmpty)
    let clips = try result.phoneClips(sampleCount: pcm.count)
    XCTAssertEqual(clips.count, 1)
    let clip = try XCTUnwrap(clips.first)
    XCTAssertNil(clip.voice)
    XCTAssertTrue(clip.range.contains(onset))
    XCTAssertTrue(clip.range.contains(onset + word.count - 1))
    XCTAssertFalse(clip.range.contains(impact))
    let samples = Array(pcm.samples[clip.range])
    let text = try speech.replyText(samples, before: nil, followsSpeech: false)
    XCTAssertTrue(text.contains("明天下午"))
    XCTAssertEqual(PCM(samples).bytes, pcm.bytes.subdata(in: (clip.range.lowerBound * 2)..<(clip.range.upperBound * 2)))
  }

  func testNormalVoiceAndVerySoftReplyKeepTheirClocksInEitherOrder() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let speech = try OfflineSpeech(folder: folder)
    let voice = try syntheticVoice("test-voice")
    let word = voice.prefix(15_700)
    let peak = try XCTUnwrap(word.map(abs).max())
    for (loud, quiet) in [(0, 96_000), (80_000, 0)] {
      var mix = [Float](repeating: 0, count: 11 * PCM.rate)
      mix.replaceSubrange(loud..<(loud + voice.count), with: voice)
      let start = quiet + 14_812
      for i in word.indices { mix[start + i] = (word[i] / peak * 7).rounded() / 32768 }
      mix[quiet + 60_227] = 1805 / 32768
      let original = try speech.detect(mix, final: true)
      let detected = try speech.detectPhone(mix, final: true)
      XCTAssertEqual(original.phrases.count, 1)
      XCTAssertEqual(detected.phrases.map(\.recording), original.phrases.map(\.recording))
      let clips = try detected.phoneClips(sampleCount: mix.count)
      XCTAssertEqual(clips.count, 2)
      let reply = try XCTUnwrap(clips.first { $0.voice == nil })
      XCTAssertTrue(reply.range.contains(start))
      XCTAssertTrue(reply.range.contains(start + word.count - 1))
      XCTAssertFalse(reply.range.contains(quiet + 60_227))
      let text = try speech.replyText(Array(mix[reply.range]), before: nil, followsSpeech: false)
      XCTAssertTrue(text.contains("明天下午"))
    }
  }

  func testBriefWordInRoomNoiseKeepsItsExactLengthAndNeedsConfirmation() throws {
    let folder = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let word = try syntheticVoice("test-voice").prefix(7_225)
    let peak = try XCTUnwrap(word.map(abs).max())
    let start = 6_434
    let amplitude = 25
    var mix = roomNoise(239).prefix(start + word.count + 1_256).map {
      Float(Int($0 * 32768) * amplitude / 640) / 32768
    }
    for i in word.indices { mix[start + i] += (word[i] * Float(amplitude) / peak).rounded() / 32768 }
    let original = PCM(mix)
    let speech = try OfflineSpeech(folder: folder)
    let result = try speech.detectPhone(original.samples, final: true)
    XCTAssertEqual(result.consumed, original.count)
    XCTAssertTrue(result.phrases.isEmpty)
    let clips = try result.phoneClips(sampleCount: original.count)
    XCTAssertEqual(clips.map(\.range), [0..<original.count])
    let clip = try XCTUnwrap(clips.first)
    XCTAssertNil(clip.voice)
    let audio = Array(original.samples[clip.range])
    XCTAssertEqual(PCM(audio).bytes, original.bytes)
    XCTAssertTrue(try speech.replyText(audio, before: nil, followsSpeech: false).contains("明天"))
  }

  func testOnlyCompleteSustainedWordsCanUseExtraClassifierContext() {
    struct Classifier: MusicTagging {
      var first: [Int: Float] = [0: 0.1]
      var second: [Int: Float] = [0: 0.8]
      func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float] {
        if window.count < MusicTaggingPolicy.windowSamples { return first }
        XCTAssertTrue(window.suffix(PCM.rate).allSatisfy { $0 == 0 })
        return second
      }
    }
    let voice = [Float](repeating: 1 / 2048, count: PCM.rate)
    var tap = voice
    tap[3_000] = 0.05
    XCTAssertTrue(QuietRoom.confirmsSpeech(voice[...], using: Classifier(), whole: true))
    XCTAssertFalse(QuietRoom.confirmsSpeech(voice[...], using: Classifier()))
    XCTAssertFalse(QuietRoom.confirmsSpeech(tap[...], using: Classifier(), whole: true))
    XCTAssertFalse(QuietRoom.confirmsSpeech(voice.prefix(2_479), using: Classifier(), whole: true))
    for tags: [Int: Float] in [[:], [137: 0.91], [0: 0.9, 27: 0.8]] {
      XCTAssertFalse(QuietRoom.confirmsSpeech(voice[...], using: Classifier(first: tags), whole: true))
      XCTAssertFalse(QuietRoom.confirmsSpeech(voice[...], using: Classifier(second: tags), whole: true))
    }
  }

  func testOffsetDetectionCannotSavePaddingOrShiftTheFirstAndLastSamples() throws {
    let original = (0..<1_981).map { Float($0) / 32768 }
    let found = OfflineSpeech.halfFrameIntervals(original) { input in
      // A response in the lead-in, another across sample zero, and a
      // final incomplete frame. Only original audio can be returned.
      XCTAssertEqual(input.count, original.count + 256)
      XCTAssertTrue(input.prefix(256).allSatisfy { $0 == 0 })
      XCTAssertEqual(Array(input.dropFirst(256)), original)
      return [0..<128, 192..<704, 768..<1280, 2031..<input.count]
    }
    XCTAssertEqual(found, [0..<448, 512..<1024, 1775..<original.count])
    XCTAssertEqual(Array(original[try XCTUnwrap(found.last)]), Array(original.suffix(206)))
  }

  func testBalancingNeedsIndependentSpeechEvidenceAndKeepsTheDetectorClock() throws {
    struct Classifier: MusicTagging {
      let labels: [Int: Float]?
      func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float] {
        XCTAssertEqual(window.map { abs($0) }.max(), 0.375)
        guard let labels else { throw LocalError.speech }
        return labels
      }
    }
    var pcm = [Float](repeating: 0, count: 8 * PCM.rate + 55)
    let start = 31, loud = start + PCM.rate, soft = start + 6 * PCM.rate
    pcm[loud] = -1 / 32
    XCTAssertNil(QuietRoom.evenLevel(pcm[start...]), "Silence needs no second pass")
    pcm[soft] = 1 / 4096
    let levels = try XCTUnwrap(QuietRoom.evenLevel(pcm[start...]))
    XCTAssertEqual(levels.count, pcm.count - start)
    XCTAssertEqual(levels[loud - start], -0.375)
    XCTAssertEqual(levels[soft - start], 12 * 0.375 / 128, accuracy: 0.000001)
    XCTAssertEqual(levels.filter { $0 != 0 }.count, 2)
    let weaker = pcm[(soft - 512)..<(soft + 512)]
    XCTAssertTrue(QuietRoom.confirmsSpeech(weaker, using: Classifier(labels: [0: 0.8])))
    for labels: [Int: Float]? in [nil, [:], [0: 0.1], [0: 0.8, 27: 0.9], [0: 0.8, 137: 0.7]] {
      XCTAssertFalse(QuietRoom.confirmsSpeech(weaker, using: Classifier(labels: labels)))
    }
    XCTAssertFalse(QuietRoom.confirmsSpeech(pcm[0..<start], using: Classifier(labels: [0: 1])))
    XCTAssertEqual(pcm[soft], 1 / 4096)
  }

  private func roomNoise(_ initial: UInt32) -> [Float] {
    var seed = initial
    var last = 0
    return (0..<(6 * PCM.rate)).map { _ -> Float in
      seed = seed &* 1_664_525 &+ 1_013_904_223
      last = Int(seed >> 24) - 128 + last * 7 / 8
      return Float(last) / 32768
    }
  }

  func testQuietAnswerOnEitherSideOfAnImpactUsesTheOriginalClock() throws {
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    let answer = try syntheticVoice("test-reply")
    for before in [true, false] {
      var mix = roomNoise(32).map { $0 * 0.04 }
      let impact = before ? 8191 : mix.count - 8192
      mix[impact] = 23001.0 / 32768
      for i in 0..<4800 {
        let ring = 1152 * cos(Double(i) / 9) * exp(-Double(i) / 1152)
        mix[impact + (before ? 1 + i : -1 - i)] += Float(ring.rounded()) / 32768
      }
      let control = try models.detectPhone(PCM(mix).samples, final: true)
      XCTAssertTrue(control.quietReplies.isEmpty)
      for i in answer.indices { mix[32_000 + i] += answer[i] * 0.001 }
      let pcm = PCM(mix)
      let result = try models.detectPhone(pcm.samples, final: true)
      XCTAssertTrue(result.phrases.isEmpty)
      XCTAssertEqual(result.consumed, mix.count)
      XCTAssertEqual(result.quietReplies.count, 1)
      let range = try XCTUnwrap(result.quietReplies.first)
      XCTAssertTrue(range.contains(32_000 + answer.count / 2))
      XCTAssertFalse(range.overlaps((impact - 4800)..<(impact + 4801)))
      let clip = Array(pcm.samples[range])
      XCTAssertEqual(PCM(clip).bytes, pcm.bytes.subdata(in: (2 * range.lowerBound)..<(2 * range.upperBound)))
      XCTAssertTrue(try models.replyText(clip, before: nil, followsSpeech: false).contains("好"))
    }
  }

  func testStuckSamplesDoNotInventWordsOrHideAQuietAnswer() throws {
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    let tick = Float(1) / 32768
    let clip = [Float](repeating: tick, count: PCM.rate / 4 - 1)
    XCTAssertEqual(try models.unconfirmedText(clip), "")
    XCTAssertEqual(try models.unconfirmedText(clip.indices.map { $0.isMultiple(of: 2) ? tick : -tick }), "")
    let reply = try syntheticVoice("test-reply").map { $0 * 0.001 }
    let input = PCM(clip + reply + clip)
    XCTAssertTrue(try models.unconfirmedText(input.samples).contains("好"))
  }

  func testQuietPhoneAnswerInRoomNoisePreservesSamplesAndRejectsAnAlert() throws {
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    let room = roomNoise(32)
    var tone = room.map { $0 * 0.025 }
    for i in 30_000..<44_000 {
      tone[i] += Float(70 * sin(2 * Double.pi * 400 * Double(i - 30_000) / Double(PCM.rate))) / 32768
    }
    let alarm = try models.detectPhone(PCM(tone).samples, final: true)
    XCTAssertTrue(alarm.phrases.isEmpty)
    XCTAssertTrue(alarm.quietReplies.isEmpty)

    var mix = room.map { $0 * 0.04 }
    let answer = try syntheticVoice("test-reply")
    for i in answer.indices { mix[32_000 + i] += answer[i] * 0.001 }
    let pcm = PCM(mix)
    let voice = try models.detectPhone(pcm.samples, final: true)
    XCTAssertTrue(voice.phrases.isEmpty)
    XCTAssertEqual(voice.quietReplies.count, 1)
    let clip = try XCTUnwrap(voice.quietReplies.first)
    XCTAssertTrue(clip.contains(32_000 + answer.count / 2))
    let samples = Array(pcm.samples[clip])
    XCTAssertEqual(PCM(samples).bytes, pcm.bytes.subdata(in: (2 * clip.lowerBound)..<(2 * clip.upperBound)))
    let first = try models.text(samples)
    XCTAssertTrue(first.contains("好"))
    XCTAssertEqual(try models.unconfirmedText(samples), first, "A prefix must not erase the audible reply")
    XCTAssertEqual(try models.replyText(samples, before: nil, followsSpeech: false), first)

    // Lowering the background can change the language guess on the
    // exact same syllable. The microphone samples must remain identical.
    var softer = room.map { $0 * 0.025 }
    for i in answer.indices { softer[32_000 + i] += answer[i] * 0.001 }
    let recording = PCM(softer).samples
    let candidate = try XCTUnwrap(models.detectPhone(recording, final: true).quietReplies.first)
    let text = try models.replyText(Array(recording[candidate]), before: nil, followsSpeech: false)
    XCTAssertTrue(text.contains("好"), text)

    // Different noise phase, same level. A half-frame detector offset
    // should not move the reply on the original sample clock.
    var alternate = roomNoise(107).map { $0 * 0.04 }
    for i in answer.indices { alternate[32_000 + i] += answer[i] * 0.001 }
    let original = PCM(alternate).samples
    let shifted = try models.detectPhone(original, final: true)
    XCTAssertTrue(shifted.phrases.isEmpty)
    XCTAssertEqual(shifted.quietReplies.count, 1)
    let slice = try XCTUnwrap(shifted.quietReplies.first)
    XCTAssertTrue(slice.contains(32_000 + answer.count / 2))
    XCTAssertEqual(slice.lowerBound % 512, (256 - 12_000 % 512 + 512) % 512)
    let reply = try models.replyText(Array(original[slice]), before: nil, followsSpeech: false)
    XCTAssertTrue(reply.contains("好"), reply)
  }

  func testQuietReviewUsesTheWholeWordInsideAsymmetricDigitalSilence() throws {
    let voice = try syntheticVoice("test-reply").map { $0 * 0.13 }
    let samples = PCM([Float](repeating: 0, count: 6400) + voice + [Float](repeating: 0, count: 3200)).samples
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    let first = try XCTUnwrap(samples.firstIndex(where: { $0 != 0 }))
    let last = try XCTUnwrap(samples.lastIndex(where: { $0 != 0 }))
    let word = Array(samples[first...last])
    let padded = [Float](repeating: 0, count: 240)
    var attempts = [[Float]]()
    let answer = QuietRoom.review("How.", samples: samples) { probe in
      attempts.append(probe)
      return try models.text(probe)
    }
    XCTAssertEqual(attempts.count, 2)
    XCTAssertTrue(attempts.first == padded + word + padded)
    XCTAssertTrue(attempts.last == word)
    XCTAssertTrue(answer.contains("好"), answer)
    // An unconfirmed gap must not turn into an automatic replacement
    // when the two reads disagree or either contains a protected word.
    for second in ["行。", "不。", "三。", ""] {
      var count = 0
      XCTAssertEqual(QuietRoom.review("How.", samples: samples) { _ in
        count += 1
        return count == 1 ? "好。" : second
      }, "How.")
    }
  }

  func testRoomReviewNeedsTwoDistinctReadingsAndCannotChangeANegativeOrNumber() throws {
    var seed: UInt32 = 121
    var samples = (0..<(2 * PCM.rate)).map { _ -> Float in
      seed = seed &* 1_664_525 &+ 1_013_904_223
      return Float(Int(seed >> 24) - 128) / (16 * 32768)
    }
    for i in 14_400..<17_600 {
      let angle = 2 * Double.pi * 200 * Double(i) / Double(PCM.rate)
      samples[i] += Float(50 * sin(angle) + 35 * sin(3 * angle)) / 32768
    }
    let original = samples
    var windows = [[Float]]()
    let revised = QuietRoom.review("How.", samples: samples) { window in
      windows.append(window)
      return windows.count == 1 ? "好。" : "好！"
    }
    XCTAssertEqual(revised, "好。")
    XCTAssertEqual(windows.count, 2)
    XCTAssertGreaterThan(try XCTUnwrap(windows.first).count, try XCTUnwrap(windows.last).count)
    XCTAssertTrue(windows.allSatisfy { !$0.isEmpty && $0.allSatisfy(\.isFinite) })
    XCTAssertEqual(samples, original)
    var calls = 0
    XCTAssertEqual(QuietRoom.review("How.", samples: samples) { _ in
      calls += 1
      return calls == 1 ? "好。" : "行。"
    }, "How.")
    XCTAssertEqual(calls, 2)
    XCTAssertEqual(QuietRoom.review("How.", samples: samples) { _ in throw LocalError.speech }, "How.")
    XCTAssertEqual(QuietRoom.review("Okay.", samples: samples) { _ in "对。" }, "对。")
    var attempt = 0
    XCTAssertEqual(QuietRoom.review("Okay.", samples: samples) { _ in
      attempt += 1
      return attempt == 1 ? "对。" : "嗯。"
    }, "Okay.")
    XCTAssertEqual(attempt, 2)
    XCTAssertEqual(QuietRoom.review("Okay.", samples: samples) { _ in "不。" }, "Okay.")
    XCTAssertEqual(QuietRoom.review("Okay.", samples: samples) { _ in "三。" }, "Okay.")
    for text in ["行。", "No.", "I can't.", "12", "好吧。", "Stop here.", "…", "Up.", "Go!", "OK.", "Off."] {
      XCTAssertEqual(QuietRoom.review(text, samples: samples) { _ in XCTFail(text); return "好。" }, text)
    }
    for answer in ["不。", "两。", "3", "No."] {
      XCTAssertEqual(QuietRoom.review("How.", samples: samples) { _ in answer }, "How.")
    }
    let clipped = Array(samples.dropFirst(14_400))
    XCTAssertEqual(QuietRoom.review("How.", samples: clipped) { _ in XCTFail(); return "好。" }, "How.")
  }

  func testQuietPhoneAnswerAtThirtySecondsSurvivesRestartAndNeedsExplicitConsent() async throws {
    let source = try syntheticVoice("test-reply").map { $0 * 0.001 }
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    let split = 30 * PCM.rate
    let onset = split - PCM.rate / 10
    let start = now.addingTimeInterval(-60)
    let pcm = PCM([Float](repeating: 0, count: onset) + source + [Float](repeating: 0, count: PCM.rate))
    XCTAssertTrue(try models.detect(pcm.samples, final: true).phrases.isEmpty)
    let journal = RecordingJournal(vault: vault)
    let run = UUID()
    let live = try Library(vault: vault) { models }
    try journal.append(Take(session: run, run: run, start: start, audio: PCM(bytes: pcm.bytes.prefix(2 * split))))
    let advanced = try await live.step(activeRun: run)
    XCTAssertTrue(advanced)
    let midway = try await live.snapshot()
    XCTAssertTrue(midway.talks.isEmpty, "No partial word at the storage cut")
    try journal.append(Take(session: run, run: run, start: start.addingTimeInterval(30),
                            audio: PCM(bytes: pcm.bytes.dropFirst(2 * split))))
    try await drain(live)
    let cold = try Library(vault: vault) { models }
    try await drain(cold)
    let before = try await cold.snapshot()
    let talk = try XCTUnwrap(before.talks.first)
    XCTAssertEqual(before.talks.count, 1)
    XCTAssertTrue(talk.speakers.isEmpty)
    XCTAssertTrue(talk.transcript.isEmpty)
    XCTAssertTrue(talk.hasUnpublishedAudio)
    XCTAssertTrue(before.canRequestTranscription(talk))
    XCTAssertTrue(before.search("好").isEmpty)
    XCTAssertEqual(talk.lines.count, 1)
    let line = try XCTUnwrap(talk.lines.first)
    XCTAssertFalse(line.matched)
    XCTAssertFalse(line.permitsRecognition(admitted: true))
    var qualified = talk
    qualified.admitted = true
    XCTAssertFalse(CloudSpeechSource(talk: qualified, line: line).permitsUpload)
    let audio = try await cold.audio(line.id)
    let offset = Int((line.start.timeIntervalSince(start) * Double(PCM.rate)).rounded())
    let end = offset + audio.count
    let voice = try XCTUnwrap(pcm.samples.firstIndex(where: { $0 != 0 }))
    XCTAssertLessThanOrEqual(offset, voice)
    XCTAssertGreaterThan(end, try XCTUnwrap(pcm.samples.lastIndex(where: { $0 != 0 })))
    XCTAssertEqual(audio.bytes, pcm.bytes.subdata(in: (2 * offset)..<(2 * end)))
    try await cold.requestText(talk: talk.id, selected: [line.id])
    try await drain(cold)
    let after = try await cold.snapshot()
    XCTAssertFalse(after.search("好").isEmpty)
    XCTAssertEqual(after.talks.first?.transcript.map(\.id), [line.id])
    XCTAssertEqual(after.talks.first?.admitted, false)
    let replay = try await cold.audio(line.id)
    XCTAssertEqual(replay.bytes, audio.bytes)
    // Restores have published text, not speaker clusters. Reopening a
    // backup must not make this line eligible for network reprocessing.
    let payload = try await cold.storageSnapshot(includePrivate: true, includeAudio: true, at: now.addingTimeInterval(720))
    XCTAssertEqual(payload.summary.audio, 1)
    let secret = StorageRecoveryKey()
    let bytes = try StorageArchive.seal(payload, key: secret)
    let destination = try Vault(file: root.appending(path: "quiet-restored.sqlite"), key: key)
    try destination.put([Float(1), 0], "owner")
    let service = CloudSpeechService(provider: .compatible, base: "https://voice.invalid/v1", model: "fixture")
    let settings = CloudSpeechSettings(version: UUID(), enabled: true, service: service, secret: UUID().uuidString)
    XCTAssertNotNil(settings.target)
    try settings.save(destination)
    let restore = try Library(vault: destination)
    let copy = try await restore.storageRestore(StorageArchive.open(bytes, key: secret))
    XCTAssertEqual(copy.audio, 1)
    let book = try await restore.snapshot()
    let restoredTalk = try XCTUnwrap(book.talks.first)
    let restored = try XCTUnwrap(restoredTalk.transcript.first)
    XCTAssertEqual(restored.id, line.id)
    XCTAssertTrue(restored.isQuietReply)
    XCTAssertFalse(restoredTalk.hasUnpublishedAudio)
    XCTAssertFalse(CloudSpeechSource(talk: restoredTalk, line: restored).permitsUpload)
    XCTAssertFalse(book.canRequestTranscription(restoredTalk))
    let original = try await restore.audio(line.id)
    XCTAssertEqual(original.bytes, audio.bytes)
    let reopened = try Library(vault: destination)
    let plan = try await reopened.prepareSpeechRework(restoredTalk)
    XCTAssertNil(plan.provider)
    do {
      _ = try await reopened.reworkSpeech(plan, cloud: true, client: CloudSpeechClient { _ in
        XCTFail("Restored quiet replies must remain local")
        throw LocalError.unavailable
      })
      XCTFail("No remote rework is available")
    } catch {}
    let rebackup = try await reopened.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(rebackup.summary.audio, 1)
    let second = try StorageArchive.open(StorageArchive.seal(rebackup, key: secret), key: secret)
    let fresh = try Library(vault: Vault(file: root.appending(path: "quiet-rebackup.sqlite"), key: key))
    let repeated = try await fresh.storageRestore(second)
    XCTAssertEqual(repeated.audio, 1)
    let nextBook = try await fresh.snapshot()
    let secondTalk = try XCTUnwrap(nextBook.talks.first)
    let next = try XCTUnwrap(secondTalk.transcript.first)
    XCTAssertTrue(next.isQuietReply && next.canPlay)
    XCTAssertFalse(CloudSpeechSource(talk: secondTalk, line: next).permitsUpload)
    let again = try await fresh.audio(next.id)
    XCTAssertEqual(again.bytes, audio.bytes)
    let plain = try await cold.storageSnapshot(includePrivate: true, includeAudio: false)
    let imported = try StorageArchive.open(StorageArchive.plain(plain), key: nil)
    let other = try Library(vault: Vault(file: root.appending(path: "quiet-completed.sqlite"), key: key))
    _ = try await other.storageRestore(imported)
    // A text-first import deliberately does not reattach missing audio
    // on a duplicate. A previous cleanup may have removed that audio.
    let duplicate = try await other.storageRestore(second)
    XCTAssertEqual(duplicate, .init(imported: 0, skipped: 1, audio: 0))
    let filledBook = try await other.snapshot()
    let merged = try XCTUnwrap(filledBook.talks.first)
    let linked = try XCTUnwrap(merged.transcript.first)
    XCTAssertTrue(linked.isQuietReply)
    XCTAssertFalse(linked.canPlay)
    XCTAssertFalse(CloudSpeechSource(talk: merged, line: linked).permitsUpload)
    XCTAssertEqual(merged.transcript.count, 1)
  }

  func testNativeVoiceComparisonOnSyntheticMandarin() async throws {
    let models = try OfflineSpeech(folder: XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil)))
    var talks = [Conversation]()
    for number in 1...2 {
      // Different sentences, input rates, gain and participant numbers.
      let samples = try syntheticVoice(number == 1 ? "test-voice" : "test-onset")
      let speech = Array((samples + samples + samples).prefix(PCM.rate * 6))
      XCTAssertEqual(speech.count, PCM.rate * 6)
      let line = SpokenLine(id: UUID(), start: now.addingTimeInterval(-Double(number) * 1800), duration: 6,
                            cluster: "test", number: number, originalText: "合成普通话")
      let talk = Conversation(id: UUID(), session: UUID(), lines: [line], admitted: true)
      try vault.put(talk, talk.key)
      try vault.put(PCM(speech.map { $0 / Float(number) }), line.audioKey)
      talks.append(talk)
    }
    let local = try Library(vault: vault) { models }
    let line = talks[0].lines[0]
    let review = try await local.reviewVoice(talk: talks[0].id, line: line)
    let source = try XCTUnwrap(review?.source)
    try await local.editTranscript(talk: talks[0].id, version: TranscriptLineVersion(line: line),
      change: .name(talks[0].originalSpeaker(for: line), before: nil, input: "合成示例"), remembering: source)
    let match = try await local.reviewVoice(talk: talks[1].id, line: talks[1].lines[0])
    XCTAssertEqual(match?.match?.name, "合成示例")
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
