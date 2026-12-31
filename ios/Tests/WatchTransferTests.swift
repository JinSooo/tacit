import AVFoundation
import CryptoKit
import SQLite3
import XCTest
@testable import Tacit

private final class WatchSpeechFixture: SpeechEngine {
  var heard = 0
  var silent = false
  var transcript = "下周去看蓝色的风车。"
  var windows = [Int]()
  var hold = 0
  var scripted = [[Phrase]]()

  func detect(_ samples: [Float], final: Bool) throws -> Detection {
    windows.append(samples.count)
    let consumed = samples.count - (final ? 0 : hold)
    if !scripted.isEmpty { return Detection(phrases: scripted.removeFirst(), consumed: consumed) }
    let phrases = silent ? [] : stride(from: 0, to: consumed, by: 10 * PCM.rate).map {
      Phrase(interval: $0..<min($0 + 10 * PCM.rate, consumed), vector: [1, 0])
    }
    return Detection(phrases: phrases, consumed: consumed)
  }

  func text(_ samples: [Float]) throws -> String {
    heard += samples.count
    return transcript
  }
}

final class WatchTransferTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private let watchKey = SymmetricKey(size: .bits256)
  private let now = Date().addingTimeInterval(-180)
  private var database: URL { root.appending(path: "isolated.sqlite") }
  private var vault: Vault!
  private var outbox: WristOutbox { WristOutbox(root: root.appending(path: "outbox"), deviceKey: watchKey) }
  private var inbox: WatchInbox { WatchInbox(root: root.appending(path: "inbox"), available: { true }) }

  override func setUpWithError() throws {
    _ = try WristTransfer.directory(root)
    _ = try WristTransfer.directory(outbox.root)
    vault = try Vault(file: database, key: key)
  }

  override func tearDownWithError() throws {
    vault = nil
    try FileManager.default.removeItem(at: root)
  }

  private func create(_ pcm: Data, at date: Date? = nil, interrupted: Bool = false, after prior: UUID? = nil) throws -> WristManifest {
    let draft = try WristDraft(box: outbox, start: date ?? now, recipient: nil, resumedFrom: prior)
    for start in stride(from: 0, to: pcm.count, by: WristTransfer.maxBlock) {
      try draft.append(pcm.subdata(in: start..<min(start + WristTransfer.maxBlock, pcm.count)))
    }
    return try XCTUnwrap(draft.finish(interrupted: interrupted))
  }

  private func packet(for id: UUID, recipient: Data) throws -> Data {
    guard case .file(let data) = try outbox.prepare(for: id, recipient: recipient, retention: 7, manual: true)
    else { throw WristTransfer.Failure.damaged }
    return data
  }

  private func stage(_ manifest: WristManifest, for library: Library) async throws -> URL {
    let key = try await library.watchPublicKey()
    let metadata: Data
    if try outbox.load(manifest.id).expired {
      let days = await library.days
      guard case .file(let data) = try outbox.prepare(for: manifest.id, recipient: key, retention: days)
      else { throw WristTransfer.Failure.damaged }
      metadata = data
    } else {
      metadata = try packet(for: manifest.id, recipient: key)
    }
    let incoming = root.appending(path: UUID().uuidString)
    try FileManager.default.copyItem(at: outbox.file(manifest.id), to: incoming)
    let before = try Set(inbox.files("ready"))
    try inbox.stage(incoming, metadata: metadata)
    XCTAssertFalse(FileManager.default.fileExists(atPath: incoming.path))
    return try XCTUnwrap(Set(inbox.files("ready")).subtracting(before).first)
  }

  private func receive(_ manifest: WristManifest, in library: Library) async throws -> WristReceipt {
    let staged = try await stage(manifest, for: library)
    return try await inbox.receive(staged, in: library)
  }

  private func drain(_ library: Library) async throws {
    let noCloud = CloudSpeechClient { _ in
      XCTFail("Watch audio must not enter an external speech request")
      throw URLError(.notConnectedToInternet)
    }
    for _ in 0..<100 {
      if try await !library.step(activeRun: nil, cloudClient: noCloud) { return }
    }
    XCTFail("Worker made no progress")
  }

  private func joined(_ talk: Conversation, in library: Library) async throws -> Data {
    var bytes = Data()
    for line in talk.lines { bytes.append(try await library.audio(line.id).bytes) }
    return bytes
  }

  #if targetEnvironment(simulator)
  @MainActor func testWatchPeer() async throws {
    guard let port = ProcessInfo.processInfo.environment["TACIT_PEER_FIXTURE"].flatMap(UInt16.init) else {
      throw XCTSkip("Run ios/verify-watch-phone.ts with both simulator test hosts")
    }
    let broker = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)"))
    let fetch = WristNetwork().fetch
    func read(_ name: String) async throws -> Data {
      for _ in 0..<15 {
        let data = try await fetch(broker.appendingPathComponent(name), nil)
        if !data.isEmpty { return data }
      }
      throw URLError(.timedOut)
    }
    let local = inbox
    let service = try Library(vault: vault, watchInbox: local)
    let recipient = try await service.watchPublicKey()
    _ = try await fetch(broker.appendingPathComponent("recipient"), recipient)
    var files = [URL]()
    for index in 0...1 {
      let header = try await read("envelope-\(index)")
      let body = try await read("file-\(index)")
      let temporary = root.appending(path: UUID().uuidString)
      try body.write(to: temporary)
      try local.stage(temporary, metadata: header)
      files.append(try XCTUnwrap(local.readyFiles().first { !files.contains($0) }))
    }
    let locked = WatchInbox(root: local.root, available: { false })
    do { _ = try await locked.receive(files[0], in: service); XCTFail("No receipt while locked") }
    catch LocalError.unavailable {}
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    let lost = try await local.receive(files[0], in: service)
    XCTAssertEqual(lost.outcome, .saved)
    let book = try await service.snapshot()
    let saved = try XCTUnwrap(book.talks.first)
    XCTAssertEqual(saved.id, lost.id)
    // The second part is already on disk, but not in the library. Cut it
    // at the exact file boundary, then lose both initial replies.
    try await service.erase(.since(saved.end), through: saved.end.addingTimeInterval(3))
    let reopened = try Library(vault: Vault(file: database, key: key), watchInbox: local)
    let audio = try await joined(saved, in: reopened)
    XCTAssertEqual(audio.count, 16_000)
    XCTAssertEqual(try vault.keys("talk/").count, 1)
    XCTAssertTrue(try local.readyFiles().isEmpty)
    _ = try await fetch(broker.appendingPathComponent("readback"), Data(SHA256.hash(data: audio)))
    for index in 0...1 {
      let inquiry = try await read("inquiry-\(index)")
      try local.stageInquiry(inquiry)
      var replies = [WristReceipt]()
      let link = WatchLink(connected: { true }, reply: { replies.append($0) }, configure: { _, _ in })
      try await local.drain(in: reopened, link: link) { XCTFail("An inquiry must not republish audio") } invalid: { XCTFail() }
      XCTAssertEqual(replies.count, 1)
      let reply = try XCTUnwrap(replies.first)
      XCTAssertEqual(reply.outcome, index == 0 ? .saved : .removed)
      _ = try await fetch(broker.appendingPathComponent("receipt-\(index)"), PropertyListEncoder().encode(reply))
    }
    XCTAssertTrue(try local.files("check").isEmpty)
    XCTAssertEqual(try vault.keys("audio/").count, 1)
    try await checkLiveRelay(broker: broker, read: read)
    _ = try await fetch(broker.appendingPathComponent("phone-finished"), Data([1]))
    let finished = try await read("watch-finished")
    XCTAssertEqual(finished, Data([1]))
  }

  /// Cross-process control path. Only WC's delivery is substituted. Let the
  /// watch ask the actual phone relay to verify its live input before taking it.
  @MainActor private func checkLiveRelay(broker: URL, read: @escaping (String) async throws -> Data) async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    let relay = f.phone.relay
    let fetch = WristNetwork().fetch
    func send(_ name: String, _ message: RecordingRelay) async throws {
      _ = try await fetch(broker.appendingPathComponent(name), message.packet)
    }
    var inspections = ["missing", "initial", "cancelled", "returned"]
    var resolutions = 0
    var stillOnPhone: UUID?
    relay.unlocked = { true }
    relay.exchange = { [weak relay] message in
      do {
        switch message {
        case .inspect:
          guard let stage = inspections.first else { return .unavailable }
          inspections.removeFirst()
          try await send("inspect-" + stage, message)
          let result = RecordingRelay.read(try await read("reply-" + stage))
          if stage == "missing" { return nil }
          if stage == "cancelled", case let .transferred(session) = result { stillOnPhone = session }
          return result
        case .reserve:
          try await send("reserve", message)
          return RecordingRelay.read(try await read("permit"))
        case .take:
          try await send("take", message)
          let challenge = RecordingRelay.read(try await read("verify"))
          try await send("proof", relay?.answer(challenge) ?? .declined)
          let result = RecordingRelay.read(try await read("accepted"))
          XCTAssertEqual(result, .accepted)
          return nil // Lose the first confirmation, then resolve the same permit.
        case .resolve:
          resolutions += 1
          let suffix = resolutions == 1 ? "-lost" : ""
          try await send("resolve" + suffix, message)
          let answer = RecordingRelay.read(try await read("resolved" + suffix))
          XCTAssertEqual(answer, .accepted)
          return resolutions == 1 ? nil : answer
        default: return .unavailable
        }
      } catch {
        XCTFail("Unexpected handoff transport error: \(error)")
        return .unavailable
      }
    }
    defer { relay.exchange = { _ in nil } }
    relay.setActive(true)
    try await f.until { relay.offer != nil }
    let source = try XCTUnwrap(relay.offer)
    relay.take(source)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .phone && stillOnPhone == source.session }
    XCTAssertTrue(f.audio.running)
    XCTAssertFalse(try f.takes().isEmpty)
    try f.audio.feed(5..<7)
    _ = try await fetch(broker.appendingPathComponent("phone-continues"), Data([1]))
    guard case let .changed(live?) = RecordingRelay.read(try await read("return-hint"))
    else { return XCTFail("Watch did not announce its return") }
    XCTAssertEqual(live.returningFrom, source.session)
    relay.changed(live)
    try await f.until { !f.audio.running }
    await f.mic.waitForSave()
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertEqual(relay.phase, .idle)
    XCTAssertFalse(f.phone.enabled)
    XCTAssertTrue(inspections.isEmpty)
    XCTAssertEqual(resolutions, 2)
    let stored = try f.takes()
    XCTAssertEqual(Set(stored.map(\.session)).count, 1)
    XCTAssertEqual(stored.map(\.audio.count).reduce(0, +), 7 * PCM.rate / 4)
    XCTAssertTrue(try f.gaps().isEmpty)
  }
  #endif

  func testOfflineStagingUnknownVoiceRealSpeechAndReceiptAfterCommit() async throws {
    let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "test-voice", withExtension: "wav"))
    let voice = try AVAudioFile(forReading: file)
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: voice.processingFormat, frameCapacity: AVAudioFrameCount(voice.length)))
    try voice.read(into: buffer)
    let channel = try XCTUnwrap(buffer.floatChannelData?[0])
    let pcm = PCM(Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))))
    let memo = try create(pcm.bytes)
    XCTAssertNil(try outbox.load(memo.id).recipient)
    let service = try Library(vault: vault)
    let url = try await stage(memo, for: service)
    XCTAssertEqual(try outbox.pending().entries.count, 1)
    XCTAssertEqual(try vault.keys("talk/").count, 0)
    let restored = try Library(vault: Vault(file: database, key: key))
    let ack = try await inbox.receive(url, in: restored)
    XCTAssertEqual(ack.outcome, .saved)
    let reopened = try Library(vault: Vault(file: database, key: key))
    let initial = try await reopened.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    XCTAssertTrue(talk.pendingWatchAudio)
    XCTAssertFalse(talk.admitted)
    XCTAssertTrue(talk.transcript.isEmpty)
    let savedAudio = try await joined(talk, in: reopened)
    XCTAssertEqual(savedAudio, pcm.bytes)
    do {
      _ = try await reopened.step(activeRun: nil)
      XCTFail("Missing models cannot claim transcription")
    } catch SpeechSetupError.needed {}
    XCTAssertTrue(try outbox.receive(ack))
    XCTAssertTrue(try outbox.pending().entries.isEmpty)
    let assets = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Speech", withExtension: nil))
    let native = try Library(vault: vault) { try OfflineSpeech(folder: assets) }
    try await drain(native)
    let awaiting = try await native.snapshot()
    let recognized = try XCTUnwrap(awaiting.talks.first)
    XCTAssertEqual(recognized.id, memo.id)
    XCTAssertFalse(recognized.pendingWatchAudio)
    XCTAssertTrue(recognized.transcript.isEmpty)
    let afterAnalysis = try await joined(recognized, in: native)
    XCTAssertEqual(afterAnalysis, pcm.bytes)
    try await native.requestText(talk: recognized.id, selected: Set(recognized.lines.map(\.id)))
    try await drain(native)
    let result = try await native.snapshot()
    XCTAssertFalse(result.search("明天下午").isEmpty)
    XCTAssertFalse(result.search("会议室").isEmpty)
  }

  func testLateHeldRawMemoUsesTheLocalModelOnlyAfterManualConsent() async throws {
    let bundle = Bundle(for: Self.self)
    let file = try AVAudioFile(forReading: XCTUnwrap(bundle.url(forResource: "test-voice", withExtension: "wav")))
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
    try file.read(into: buffer)
    let channel = try XCTUnwrap(buffer.floatChannelData?[0])
    let pcm = PCM(Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))))
    let id = UUID()
    let start = now.addingTimeInterval(-8 * 86_400)
    let line = SpokenLine(id: UUID(), start: start, duration: pcm.seconds, cluster: WatchRecording.pending)
    let memo = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: [line])
    try vault.put(pcm, line.audioKey)
    try vault.put(memo, memo.key)
    let earlier = start.addingTimeInterval(6.5 * 86_400)
    let offer = try XCTUnwrap(memo.recordingHold(at: earlier, days: 7))
    try await Library(vault: vault).changeRecordingHold(offer, at: earlier)
    let assets = try XCTUnwrap(bundle.url(forResource: "Speech", withExtension: nil))
    let phone = try Library(vault: Vault(file: database, key: key)) { try OfflineSpeech(folder: assets) }
    try await drain(phone)
    let before = try await phone.snapshot()
    XCTAssertTrue(before.talks.first?.transcript.isEmpty == true)
    XCTAssertTrue(before.talks.first?.lines.first?.heldLocally == true)
    XCTAssertFalse(try XCTUnwrap(before.talks.first).pendingWatchAudio)
    try await phone.requestText(talk: id, selected: [line.id])
    try await drain(phone)
    let after = try await phone.snapshot()
    XCTAssertFalse(after.search("明天下午").isEmpty)
    XCTAssertFalse(after.search("会议室").isEmpty)
    let audio = try await phone.audio(line.id)
    XCTAssertEqual(audio.bytes, pcm.bytes)
    let backup = try await phone.storageCloudPlan()
    XCTAssertTrue(backup.audio.isEmpty)
  }

  func testQuietReplyInsideSilenceIsFoundOnlyAfterConsentAndReplaysUnmodified() async throws {
    let bundle = Bundle(for: Self.self)
    let file = try AVAudioFile(forReading: XCTUnwrap(bundle.url(forResource: "test-reply", withExtension: "wav")))
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
    try file.read(into: buffer)
    let channel = try XCTUnwrap(buffer.floatChannelData?[0])
    let reply = UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)).map { $0 * 0.001 }
    let quiet = [Float](repeating: 0, count: PCM.rate / 2)
    let pcm = PCM(quiet + reply + quiet)
    let assets = try XCTUnwrap(bundle.url(forResource: "Speech", withExtension: nil))
    let library = try Library(vault: vault) { try OfflineSpeech(folder: assets) }
    let memo = try create(pcm.bytes)
    _ = try await receive(memo, in: library)
    try await drain(library)
    let before = try await library.snapshot()
    let talk = try XCTUnwrap(before.talks.first)
    XCTAssertFalse(talk.admitted)
    XCTAssertTrue(talk.transcript.isEmpty)
    XCTAssertEqual(talk.lines.map(\.cluster), [WatchRecording.preserved])
    try await library.requestText(talk: memo.id, selected: Set(talk.lines.map(\.id)))
    try await drain(library)
    let after = try await library.snapshot()
    let saved = try XCTUnwrap(after.talks.first)
    XCTAssertFalse(after.search("好").isEmpty)
    XCTAssertFalse(saved.admitted)
    XCTAssertTrue(saved.lines.allSatisfy { !$0.matched })
    XCTAssertEqual(saved.lines.map(\.id), talk.lines.map(\.id))
    let playback = try await joined(saved, in: library)
    XCTAssertEqual(playback, pcm.bytes)
  }

  func testUnclassifiedWordAtPhoneWindowBoundarySurvivesAsOneSelectableClip() async throws {
    try await checkBoundaryReply(framesAfterCut: 2 * PCM.rate)
  }

  func testStoppingAtEndOfUnclassifiedWordKeepsOneCompleteSelectableClip() async throws {
    try await checkBoundaryReply(framesAfterCut: 3200 + 53)
  }

  func testPausingBetweenTwoQuietWatchAnswersKeepsSeparateSelectionAfterRestart() async throws {
    let detector = WatchSpeechFixture()
    detector.silent = true
    detector.hold = 2 * PCM.rate
    let library = try Library(vault: vault) { detector }
    let cut = 58 * PCM.rate
    var input = [Float](repeating: 0.0001, count: cut + 8320)
    // A 210 ms pause with both edges between 20 ms measurements.
    for i in (cut - 4720)..<(cut - 1520) { input[i] = i.isMultiple(of: 2) ? 0.004 : -0.004 }
    for i in (cut + 1840)..<(cut + 5040) { input[i] = i.isMultiple(of: 2) ? 0.005 : -0.005 }
    let audio = PCM(input)
    let memo = try create(audio.bytes)
    _ = try await receive(memo, in: library)
    try await drain(library)
    let snapshot = try await library.snapshot()
    let pending = try XCTUnwrap(snapshot.talks.first)
    XCTAssertTrue(pending.transcript.isEmpty)
    let second = try XCTUnwrap(pending.lines.last)
    XCTAssertEqual(second.start.timeIntervalSince(memo.start), 58, accuracy: 0.5 / Double(PCM.rate))
    try await library.requestText(talk: memo.id, selected: [second.id])
    try await drain(library)
    let restored = try Library(vault: vault) { detector }
    let saved = try await restored.snapshot()
    let talk = try XCTUnwrap(saved.talks.first)
    XCTAssertFalse(talk.admitted)
    XCTAssertEqual(talk.transcript.map(\.id), [second.id])
    let playback = try await joined(talk, in: restored)
    XCTAssertEqual(playback, audio.bytes)
    let backup = try await restored.storageCloudPlan()
    XCTAssertEqual(backup.audio, [second.id])
  }

  private func checkBoundaryReply(framesAfterCut: Int) async throws {
    let detector = WatchSpeechFixture()
    detector.silent = true
    detector.hold = 2 * PCM.rate
    let library = try Library(vault: vault) { detector }
    // The first pass consumes 28 seconds. Thirty seconds later the
    // next cut would divide the word exactly in half.
    let center = 58 * PCM.rate
    var input = [Float](repeating: 0, count: center + framesAfterCut)
    for i in (center - 3200)..<(center + 3200) { input[i] = i.isMultiple(of: 2) ? 0.004 : -0.005 }
    let audio = PCM(input)
    let memo = try create(audio.bytes)
    _ = try await receive(memo, in: library)
    try await drain(library)
    let first = try await library.snapshot()
    let pending = try XCTUnwrap(first.talks.first)
    XCTAssertTrue(pending.transcript.isEmpty)
    let crosses = try XCTUnwrap(pending.lines.first {
      $0.start < memo.start.addingTimeInterval(57.8) && $0.end > memo.start.addingTimeInterval(58.2)
    })
    XCTAssertTrue(pending.lines.allSatisfy { $0.duration <= 30 && !$0.matched })
    try await library.requestText(talk: memo.id, selected: [crosses.id])
    try await drain(library)
    let restored = try Library(vault: vault) { detector }
    let snapshot = try await restored.snapshot()
    let saved = try XCTUnwrap(snapshot.talks.first)
    XCTAssertFalse(saved.admitted)
    XCTAssertEqual(saved.transcript.map(\.id), [crosses.id])
    let playback = try await joined(saved, in: restored)
    XCTAssertEqual(playback, audio.bytes)
    let backup = try await restored.storageCloudPlan()
    XCTAssertEqual(backup.audio, [crosses.id])
    XCTAssertEqual(backup.text.records.flatMap(\.lines).map(\.id), [crosses.id])
  }

  func testRejoinedGapRequiresBothMemosEvenAfterReorderingRestartAndDeletion() async throws {
    let library = try Library(vault: vault)
    let second = Data(repeating: 33, count: WristTransfer.maxBlock)
    let a = try create(second, at: now, interrupted: true)
    let b = try create(second, at: now.addingTimeInterval(7), after: a.id)
    let ordinary = try create(second, at: now.addingTimeInterval(9))
    _ = try await receive(b, in: library)
    _ = try await receive(ordinary, in: library)
    let before = try await library.snapshot()
    XCTAssertTrue(before.watchGaps.isEmpty)
    _ = try await receive(a, in: library)
    _ = try await receive(b, in: library)
    let book = try await library.snapshot()
    XCTAssertEqual(book.watchGaps.count, 1)
    XCTAssertTrue(book.gaps.isEmpty, "A watch gap must never replace or close the phone journal")
    let gap = try XCTUnwrap(book.watchGaps.first)
    XCTAssertEqual(gap.reason, .watch)
    XCTAssertEqual(gap.start.timeIntervalSince(now), 1, accuracy: 0.0001)
    XCTAssertEqual(try XCTUnwrap(gap.end).timeIntervalSince(gap.start), 6, accuracy: 0.0001)
    let restored = try Library(vault: Vault(file: database, key: key))
    let reopened = try await restored.snapshot()
    XCTAssertEqual(reopened.watchGaps, book.watchGaps)
    try await restored.erase(.conversation(a.id))
    _ = try await receive(a, in: restored)
    let after = try await restored.snapshot()
    XCTAssertTrue(after.watchGaps.isEmpty)
    XCTAssertEqual(Set(after.talks.map(\.id)), [b.id, ordinary.id])
  }

  func testInterruptedTransferJoinsOnlyConfirmedPhoneSamplesAndClearsWhenCut() async throws {
    let library = try Library(vault: vault)
    let pcm = Data(repeating: 45, count: WristTransfer.maxBlock)
    let memo = try create(pcm, at: now, interrupted: true)
    let event = try XCTUnwrap(memo.interruption)
    let phone = WatchContinuation(event: event, session: UUID(), start: now.addingTimeInterval(5))
    try await library.recordSwitch(phone)
    try await library.recordSwitch(phone)
    let waiting = try await library.snapshot()
    XCTAssertTrue(waiting.watchGaps.isEmpty)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone])
    let other = try create(pcm, at: now, interrupted: true)
    _ = try await receive(other, in: library)
    let unrelated = try await library.snapshot()
    XCTAssertTrue(unrelated.watchGaps.isEmpty)
    _ = try await receive(memo, in: library)
    let fresh = try Library(vault: Vault(file: database, key: key))
    let snapshot = try await fresh.snapshot()
    let gap = try XCTUnwrap(snapshot.watchGaps.first)
    XCTAssertEqual(snapshot.watchGaps.count, 1)
    XCTAssertEqual(gap.reason, .handoff)
    XCTAssertEqual(gap.id, event)
    XCTAssertEqual(try XCTUnwrap(gap.end).timeIntervalSince(gap.start), 4, accuracy: 0.0001)
    try await fresh.erase(.since(now.addingTimeInterval(0.5)))
    let cut = try await fresh.snapshot()
    XCTAssertTrue(cut.watchGaps.isEmpty)
    XCTAssertTrue(cut.talks.allSatisfy { $0.watchInterruption == nil })
    XCTAssertTrue(try WatchContinuation.saved(in: vault).isEmpty)
    XCTAssertEqual(cut.talks.count, 2)
  }

  func testExpiryCannotTurnSilenceAroundAWatchResumeIntoALongerGap() async throws {
    let engine = WatchSpeechFixture()
    let ten = 10 * PCM.rate
    engine.scripted = [[Phrase(interval: 0..<ten, vector: [1, 0])],
                       [Phrase(interval: ten..<(2 * ten), vector: [1, 0])]]
    let library = try Library(vault: vault) { engine }
    let pcm = Data(repeating: 19, count: 20 * WristTransfer.maxBlock)
    let before = try create(pcm, interrupted: true)
    let after = try create(pcm, at: now.addingTimeInterval(22), after: before.id)
    _ = try await receive(after, in: library)
    _ = try await receive(before, in: library)
    let raw = try await library.snapshot()
    let gap = try XCTUnwrap(raw.watchGaps.first)
    XCTAssertEqual(gap.reason, .watch)
    XCTAssertEqual(try XCTUnwrap(gap.end).timeIntervalSince(gap.start), 2)

    try await drain(library)
    let analyzed = try await library.snapshot()
    for talk in analyzed.talks {
      let voice = try XCTUnwrap(talk.lines.first { $0.cluster != WatchRecording.preserved })
      try await library.requestText(talk: talk.id, selected: [voice.id])
    }
    try await drain(library)
    let transcribed = try await library.snapshot()
    XCTAssertEqual(transcribed.watchGaps, [gap])
    XCTAssertEqual(transcribed.talks.map { $0.transcript.count }, [1, 1])
    XCTAssertEqual(try vault.keys("audio/").count, 4)

    try await library.maintain(at: now.addingTimeInterval(7 * 86_400 + 60))
    let expired = try await library.snapshot()
    XCTAssertEqual(expired.talks.map { $0.lines.count }, [1, 1])
    XCTAssertEqual(expired.talks.flatMap(\.transcript).map(\.id), transcribed.talks.flatMap(\.transcript).map(\.id))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertEqual(expired.watchGaps, [])
    let reopened = try Library(vault: Vault(file: database, key: key))
    let restored = try await reopened.snapshot()
    XCTAssertNil(try XCTUnwrap(restored.talks.first { $0.id == before.id }).watchInterruption)
    XCTAssertNil(try XCTUnwrap(restored.talks.first { $0.id == after.id }).resumedFromWatch)
    XCTAssertEqual(restored.watchGaps, [])
  }

  func testExpiryKeepsOnlyTheWatchEdgeStillProvenByTheSameLine() async throws {
    let engine = WatchSpeechFixture()
    let library = try Library(vault: vault) { engine }
    let pcm = Data(repeating: 29, count: WristTransfer.maxBlock)
    let a = try create(pcm, interrupted: true)
    let b = try create(Data(repeating: 17, count: 20 * WristTransfer.maxBlock),
                       at: now.addingTimeInterval(3), interrupted: true, after: a.id)
    let c = try create(pcm, at: now.addingTimeInterval(25), after: b.id)
    for memo in [a, b, c] { _ = try await receive(memo, in: library) }
    try await drain(library)
    let initial = try await library.snapshot()
    for talk in initial.talks {
      try await library.requestText(talk: talk.id, selected: [try XCTUnwrap(talk.lines.last).id])
    }
    try await drain(library)
    let deadline = b.start.addingTimeInterval(7 * 86_400)
    try await library.maintain(at: deadline)
    let exact = try await library.snapshot()
    XCTAssertEqual(exact.watchGaps.count, 2)
    let outgoing = try XCTUnwrap(exact.watchGaps.first { $0.id == b.interruption })
    try await library.maintain(at: deadline.addingTimeInterval(60), opening: true)
    let reopened = try Library(vault: Vault(file: database, key: key))
    let expired = try await reopened.snapshot()
    XCTAssertEqual(expired.watchGaps, [outgoing])
    XCTAssertEqual(expired.talks.flatMap(\.transcript).count, 3)
    let middle = try XCTUnwrap(expired.talks.first { $0.id == b.id })
    XCTAssertNil(middle.resumedFromWatch)
    XCTAssertEqual(middle.watchInterruption, b.interruption)
  }

  func testSyncedAudioCleanupAndTextDeletionCannotShiftWatchBoundaries() async throws {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let library = try Library(vault: vault) { WatchSpeechFixture() }
    let pcm = Data(repeating: 31, count: WristTransfer.maxBlock)
    let a = try create(pcm, interrupted: true)
    let b = try create(Data(repeating: 17, count: 30 * WristTransfer.maxBlock),
                       at: now.addingTimeInterval(3), interrupted: true, after: a.id)
    let c = try create(pcm, at: now.addingTimeInterval(35), after: b.id)
    for memo in [a, b, c] { _ = try await receive(memo, in: library) }
    try await drain(library)
    let raw = try await library.snapshot()
    let middle = try XCTUnwrap(raw.talks.first { $0.id == b.id })
    XCTAssertEqual(middle.lines.count, 3)
    let head = try XCTUnwrap(middle.lines.first)
    let tail = try XCTUnwrap(middle.lines.last)
    try await library.requestText(talk: b.id, selected: [tail.id])
    try await drain(library)
    let before = try await library.snapshot()
    XCTAssertEqual(before.watchGaps.count, 2)
    let outgoing = try XCTUnwrap(before.watchGaps.first { $0.id == b.interruption })
    let cleanup = try PhoneCleanup(["delete_conversations": .array([.string(head.syncReference)])])
    try await library.apply(cleanup, binding: link)
    let cleaned = try await library.snapshot()
    XCTAssertEqual(cleaned.watchGaps, [outgoing])
    let delete = try PhoneChanges(["cursor": .int(1), "more": .bool(false), "changes": .array([
      .object(["seq": .int(1), "kind": .string("delete"), "id": .string(tail.recordID)])
    ])], cursor: 0)
    try await library.apply(delete, binding: link)
    let reopened = try Library(vault: Vault(file: database, key: key))
    let after = try await reopened.snapshot()
    XCTAssertEqual(after.watchGaps, [])
    let retained = try XCTUnwrap(after.talks.first { $0.id == b.id })
    XCTAssertEqual(retained.lines.map(\.id), [middle.lines[1].id])
    XCTAssertEqual(try vault.keys("audio/").count, 3)
  }

  func testReopeningWatchLinksWithoutLineIDsNeverUsesAnExpiredEdge() async throws {
    // Earlier builds saved just the two link UUIDs on a conversation.
    struct EarlierMemo: Encodable {
      let id: UUID
      let session: UUID
      let lines: [SpokenLine]
      let speakers = [LocalSpeaker]()
      let rejected = Set<String>()
      let admitted = true
      let watchInterruption: UUID
    }
    let library = try Library(vault: vault)
    let current = try create(Data(repeating: 11, count: WristTransfer.maxBlock), interrupted: true)
    _ = try await receive(current, in: library)
    let verified = try XCTUnwrap(current.interruption)
    try await library.recordSwitch(WatchContinuation(event: verified, session: UUID(), start: now.addingTimeInterval(3)))
    for live in [false, true] {
      let id = UUID(), event = UUID()
      let session = WatchRecording(interrupted: true).session(for: id)
      // A partial purge can leave every surviving row with playable audio.
      var line = SpokenLine(id: UUID(), start: now.addingTimeInterval(-10), duration: 1, cluster: "S1", hasAudio: live)
      line.text = "纸飞机"
      if live {
        try vault.put(PCM(bytes: Data(repeating: 13, count: WristTransfer.maxBlock)), line.audioKey)
      }
      try vault.put(EarlierMemo(id: id, session: session, lines: [line], watchInterruption: event), "talk/\(id)")
      try await library.recordSwitch(WatchContinuation(event: event, session: UUID(), start: now.addingTimeInterval(3)))
    }
    let reopened = try Library(vault: Vault(file: database, key: key))
    let book = try await reopened.snapshot()
    XCTAssertEqual(book.talks.flatMap(\.transcript).count, 2)
    XCTAssertEqual(book.watchGaps.map(\.id), [verified])
    XCTAssertEqual(try vault.keys("audio/").count, 2)
  }

  func testReanalysisCannotRoundAnExactGapLimitIntoAVisibleGap() async throws {
    let start = Date(timeIntervalSinceReferenceDate: floor(now.timeIntervalSinceReferenceDate))
    let speech = WatchSpeechFixture()
    let library = try Library(vault: vault) { speech }
    for (extra, seconds) in [(1, 0.0), (2, 120.0), (1, 2.0)] {
      let samples = PCM.rate + extra
      let a = try create(Data(repeating: 23, count: 4 * samples), at: start, interrupted: true)
      let b = try create(Data(repeating: 41, count: WristTransfer.maxBlock),
                         at: start.addingTimeInterval(a.duration + seconds), after: a.id)
      _ = try await receive(b, in: library)
      _ = try await receive(a, in: library)
      let before = try await library.snapshot()
      let expected: [CaptureGap] = seconds == 2 ? [
        CaptureGap(id: try XCTUnwrap(a.interruption), start: start.addingTimeInterval(a.duration), end: b.start, reason: .watch)
      ] : []
      XCTAssertEqual(before.watchGaps, expected)
      speech.scripted = [[Phrase(interval: 0..<samples, vector: [1, 0]),
                          Phrase(interval: samples..<(2 * samples), vector: [1, 0])]]
      try await drain(library)
      let after = try await library.snapshot()
      XCTAssertEqual(after.talks.first { $0.id == a.id }?.lines.count, 2)
      XCTAssertEqual(after.watchGaps, expected)
      if !expected.isEmpty {
        var privateMemo = try XCTUnwrap(after.talks.first { $0.id == b.id })
        privateMemo.isPrivate = true
        try vault.put(privateMemo, privateMemo.key)
        let reopened = try Library(vault: Vault(file: database, key: key))
        let hidden = try await reopened.snapshot()
        XCTAssertTrue(hidden.watchGaps.isEmpty)
      }
    }
  }

  func testDeletingAnUnpublishedWatchFileRevokesOnlyItsConfirmedHandoff() async throws {
    let library = try Library(vault: vault, watchInbox: inbox)
    let memo = try create(Data(repeating: 32, count: 2 * WristTransfer.maxBlock), interrupted: true)
    _ = try await stage(memo, for: library)
    let phone = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: now.addingTimeInterval(4))
    let unrelated = WatchContinuation(event: UUID(), session: UUID(), start: phone.start)
    try await library.recordSwitch(phone)
    try await library.recordSwitch(unrelated)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone, unrelated])
    try await library.erase(.since(now.addingTimeInterval(1)), through: now.addingTimeInterval(2))
    let reopened = try Library(vault: Vault(file: database, key: key), watchInbox: inbox)
    let book = try await reopened.snapshot()
    XCTAssertEqual(book.talks.map(\.id), [memo.id])
    XCTAssertEqual(book.talks.first?.end, now.addingTimeInterval(1))
    XCTAssertTrue(book.watchGaps.isEmpty)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [unrelated])
  }

  func testRecentCutInsidePendingFirstPhoneTakeErasesOnlyItsHandoff() async throws {
    let library = try Library(vault: vault)
    let pcm = Data(repeating: 27, count: WristTransfer.maxBlock)
    let memo = try create(pcm, interrupted: true)
    _ = try await receive(memo, in: library)
    let start = now.addingTimeInterval(3)
    let phone = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: start)
    let other = WatchContinuation(event: UUID(), session: UUID(), start: start)
    try await library.recordSwitch(phone)
    try await library.recordSwitch(other)
    let take = Take(session: phone.session, run: UUID(), start: start, audio: PCM(bytes: pcm))
    try vault.put(take, "take/first")
    let before = try await library.snapshot()
    XCTAssertEqual(before.watchGaps.map(\.id), [phone.event])
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone, other])
    let cut = Erasure.since(start.addingTimeInterval(0.5))
    try watchTrigger("""
      CREATE TRIGGER fail_first_take BEFORE DELETE ON vault WHEN OLD.id = 'take/first'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    do { try await library.erase(cut, through: take.end); XCTFail("Deletion unexpectedly committed") }
    catch LocalError.storage {}
    try watchTrigger("DROP TRIGGER fail_first_take")
    let rolledBack = try await library.snapshot()
    XCTAssertEqual(rolledBack.watchGaps, before.watchGaps)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone, other])
    XCTAssertEqual(try vault.require(Take.self, "take/first").audio.bytes, pcm)
    try await library.erase(cut, through: take.end)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [other])
    let reopened = try Library(vault: Vault(file: database, key: key))
    let restored = try await reopened.snapshot()
    XCTAssertEqual(restored.talks.map(\.id), [memo.id])
    XCTAssertEqual(restored.watchGaps, [])
    let audio = try await joined(try XCTUnwrap(restored.talks.first), in: reopened)
    XCTAssertEqual(audio, pcm)
  }

  func testSubsequentPhoneTakeCutDoesNotEraseTheOnsetOrTouchTheNextRun() async throws {
    let library = try Library(vault: vault)
    let pcm = Data(repeating: 12, count: WristTransfer.maxBlock)
    let memo = try create(pcm, interrupted: true)
    let start = now.addingTimeInterval(3)
    let phone = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: start)
    let first = Take(session: phone.session, run: UUID(), start: start, audio: PCM(bytes: pcm))
    let next = Take(session: phone.session, run: first.run, start: first.end, audio: first.audio)
    try vault.put(first, "take/first")
    try vault.put(next, "take/next")
    try await library.recordSwitch(phone)
    let sealed = try SealedCapture(in: vault, lastRun: first.run)
    let replacement = Take(session: UUID(), run: UUID(), start: next.start, audio: PCM([0.25]))
    try vault.put(replacement, "take/replacement")
    try await library.commitErasure(.since(first.end), plan: WatchCut(through: next.end), sealedTakes: sealed)
    XCTAssertEqual(try vault.keys("take/"), ["take/first", "take/replacement"])
    XCTAssertEqual(try vault.require(Take.self, "take/replacement").audio.bytes, replacement.audio.bytes)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone])
    let reopened = try Library(vault: Vault(file: database, key: key))
    _ = try await receive(memo, in: reopened)
    let joined = try await reopened.snapshot()
    XCTAssertEqual(joined.watchGaps.map(\.id), [phone.event])
    try await reopened.erase(.since(phone.start), through: phone.start)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone])
    try await reopened.erase(.since(phone.start), through: first.end)
    XCTAssertTrue(try WatchContinuation.saved(in: vault).isEmpty)
    XCTAssertEqual(try vault.keys("take/"), ["take/replacement"])
  }

  func testRemotePurgeRetiresThePhoneOnsetWithItsTakeBeforeTheWatchArrives() async throws {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let pcm = Data(repeating: 22, count: WristTransfer.maxBlock)
    let memo = try create(pcm, interrupted: true)
    let library = try Library(vault: vault)
    let first = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: now.addingTimeInterval(3))
    let next = WatchContinuation(event: UUID(), session: UUID(), start: now.addingTimeInterval(20))
    for item in [first, next] {
      try await library.recordSwitch(item)
      try vault.put(Take(session: item.session, run: UUID(), start: item.start, audio: PCM(bytes: pcm)),
                    "take/\(item.session)")
    }
    let cutoff = ISO8601DateFormatter().string(from: now.addingTimeInterval(10))
    let cleanup = try PhoneCleanup(["delete_conversations": .array([]), "purge_before": .string(cutoff)])
    try watchTrigger("""
      CREATE TRIGGER fail_purge BEFORE DELETE ON vault WHEN OLD.id = 'take/\(first.session)'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    do { try await library.apply(cleanup, binding: link); XCTFail("Expected the whole cleanup to roll back") }
    catch LocalError.storage {}
    try watchTrigger("DROP TRIGGER fail_purge")
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [first, next])
    XCTAssertEqual(try vault.keys("take/").count, 2)
    try await library.apply(cleanup, binding: link)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [next])
    XCTAssertEqual(try vault.keys("take/"), ["take/\(next.session)"])
    let reopened = try Library(vault: Vault(file: database, key: key))
    _ = try await receive(memo, in: reopened)
    let snapshot = try await reopened.snapshot()
    XCTAssertTrue(snapshot.watchGaps.isEmpty)
  }

  @MainActor func testPurgeBetweenTakeAndWatchConfirmationCannotRestoreThePhoneOnset() async throws {
    for purge in [false, true] {
      let f = try PhoneAudioFixture(self, wanted: false)
      await f.phone.loadLocalRecords()
      var watch = WristHandoff()
      watch.started(charging: false)
      watch.update(.interrupted)
      let offer = try XCTUnwrap(watch.offer)
      var release = false
      let relay = f.phone.relay
      relay.unlocked = { true }
      relay.exchange = { request in
        let response = watch.answer(request)
        if case .take = request { return nil }
        if case .resolve = request, !release { return nil }
        return response
      }
      relay.setActive(true)
      try await f.until { relay.offer == offer }
      relay.take(offer)
      try await f.until { f.audio.running }
      try f.audio.feed(0..<5)
      try await f.until { relay.phase == .unconfirmed }
      let first = try XCTUnwrap(f.takes().first)
      let start = try XCTUnwrap(f.mic.savedFrom)
      XCTAssertEqual(start.timeIntervalSince(first.start), 0, accuracy: 0.5 / Double(PCM.rate))
      XCTAssertTrue(try WatchContinuation.saved(in: f.vault).isEmpty)
      if purge {
        let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                                identity: Data(), origins: [], role: "view")
        try f.vault.put(link, PhoneBinding.key)
        let cutoff = ISO8601DateFormatter().string(from: first.end.addingTimeInterval(2))
        let cleanup = try PhoneCleanup(["delete_conversations": .array([]), "purge_before": .string(cutoff)])
        try await f.library.apply(cleanup, binding: link)
        XCTAssertTrue(try f.takes().isEmpty)
      }
      // The post-confirmation refresh is a barrier for the async journal write.
      await f.library.touch()
      let revision = f.phone.book.revision
      release = true
      relay.refresh()
      try await f.until { relay.phase == .phone && f.phone.book.revision != revision }
      let item = WatchContinuation(event: offer.revision, session: first.session, start: start)
      XCTAssertEqual(try WatchContinuation.saved(in: f.vault), purge ? [] : [item])
      XCTAssertTrue(f.audio.running)
      f.phone.setRecording(false)
    }
  }

  func testPendingHandoffSurvivesRollbackAndAnalysisUntilItsOwnConfirmation() async throws {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let memo = try create(Data(repeating: 23, count: WristTransfer.maxBlock), interrupted: true)
    let item = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: now.addingTimeInterval(3))
    let old = WatchContinuation(event: UUID(), session: UUID(), start: item.start)
    let library = try Library(vault: vault) { WatchSpeechFixture() }
    await library.beginSwitch(event: old.event, session: old.session)
    await library.cancelSwitch(event: old.event, session: old.session)
    try await library.confirmSwitch(old)
    XCTAssertTrue(try vault.keys(WatchContinuation.key).isEmpty)
    await library.beginSwitch(event: item.event, session: old.session)
    await library.beginSwitch(event: item.event, session: item.session)
    await library.cancelSwitch(event: old.event)
    await library.cancelSwitch(event: item.event, session: old.session)
    try await library.confirmSwitch(old)
    try await library.confirmSwitch(.init(event: item.event, session: old.session, start: item.start))
    let take = Take(session: item.session, run: UUID(), start: item.start,
                    audio: PCM(bytes: Data(repeating: 21, count: 30 * WristTransfer.maxBlock)))
    try vault.put(take, "take/phone")
    let cutoff = ISO8601DateFormatter().string(from: take.end)
    let cleanup = try PhoneCleanup(["delete_conversations": .array([]), "purge_before": .string(cutoff)])
    try watchTrigger("""
      CREATE TRIGGER fail_pending_purge BEFORE DELETE ON vault WHEN OLD.id = 'take/phone'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    do { try await library.apply(cleanup, binding: link); XCTFail("Expected rollback") }
    catch LocalError.storage {}
    try watchTrigger("DROP TRIGGER fail_pending_purge")
    XCTAssertEqual(try vault.require(Take.self, "take/phone").session, item.session)
    let analyzed = try await library.step(activeRun: take.run)
    XCTAssertTrue(analyzed)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    XCTAssertTrue(try vault.keys(WatchContinuation.key).isEmpty)
    try await library.confirmSwitch(item)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [item])
    let restored = try Library(vault: Vault(file: database, key: key))
    _ = try await receive(memo, in: restored)
    let joined = try await restored.snapshot()
    XCTAssertEqual(joined.watchGaps.map(\.id), [item.event])
  }

  func testPendingHandoffExpiresWithItsFirstTakeEvenIfTheNextTakeRemains() async throws {
    let library = try Library(vault: vault)
    let pcm = Data(repeating: 37, count: WristTransfer.maxBlock)
    let memo = try create(pcm, interrupted: true)
    let item = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: now.addingTimeInterval(3))
    let other = WatchContinuation(event: UUID(), session: UUID(), start: item.start)
    try await library.recordSwitch(other)
    await library.beginSwitch(event: item.event, session: item.session)
    let take = Take(session: item.session, run: UUID(), start: item.start, audio: PCM(bytes: pcm))
    try vault.put(take, "take/first")
    try vault.put(Take(session: item.session, run: take.run, start: take.end, audio: take.audio), "take/next")
    try await library.maintain(at: take.end.addingTimeInterval(7 * 86_400))
    XCTAssertEqual(try vault.keys("take/"), ["take/next"])
    try await library.confirmSwitch(item)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [other])
    let reopened = try Library(vault: Vault(file: database, key: key))
    _ = try await receive(memo, in: reopened)
    let snapshot = try await reopened.snapshot()
    XCTAssertEqual(snapshot.talks.map(\.id), [memo.id])
    XCTAssertTrue(snapshot.watchGaps.isEmpty)
  }

  func testRecentCutWhileWaitingOnlyRevokesTheOnsetItActuallyRemoves() async throws {
    let speech = WatchSpeechFixture()
    speech.silent = true
    let library = try Library(vault: vault) { speech }
    let audio = PCM(bytes: Data(repeating: 21, count: WristTransfer.maxBlock))
    let item = WatchContinuation(event: UUID(), session: UUID(), start: now)
    let first = Take(session: item.session, run: UUID(), start: now, audio: audio)
    let next = Take(session: item.session, run: first.run, start: first.end, audio: audio)
    await library.beginSwitch(event: item.event, session: item.session)
    try vault.put(first, "take/first")
    try vault.put(next, "take/next")
    try await library.erase(.since(next.start), through: next.end)
    XCTAssertEqual(try vault.keys("take/"), ["take/first"])
    try await library.confirmSwitch(item)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [item])

    let silent = WatchContinuation(event: UUID(), session: UUID(), start: next.end)
    await library.beginSwitch(event: silent.event, session: silent.session)
    try vault.put(Take(session: silent.session, run: UUID(), start: silent.start, audio: audio), "take/silent")
    try await drain(library)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    try await library.erase(.since(silent.start), through: silent.start.addingTimeInterval(1))
    try await library.confirmSwitch(silent)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [item])
  }

  func testOnlyRemovingTheFirstSpokenLineRevokesTheSessionOnset() async throws {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let anchor = Date(timeIntervalSince1970: now.timeIntervalSince1970.rounded(.down))
    for mode in ["later conversation", "later line", "local later", "first line"] {
      let item = WatchContinuation(event: UUID(), session: UUID(), start: anchor)
      let lines = [0.0, 3.0, 120.0].map {
        SpokenLine(id: UUID(), start: anchor.addingTimeInterval($0), duration: 1, cluster: "S1", originalText: "图书馆")
      }
      let first = Conversation(id: UUID(), session: item.session, lines: Array(lines.prefix(2)), admitted: true)
      let later = Conversation(id: UUID(), session: item.session, lines: [lines[2]], admitted: true)
      try vault.put(first, first.key)
      try vault.put(later, later.key)
      let library = try Library(vault: vault)
      await library.beginSwitch(event: item.event, session: item.session)
      if mode == "local later" {
        try await library.erase(.conversation(later.id))
      } else {
        let index = mode == "first line" ? 0 : mode == "later line" ? 1 : 2
        let changes = try PhoneChanges(["cursor": .int(1), "more": .bool(false), "changes": .array([
          .object(["seq": .int(1), "kind": .string("delete"), "id": .string(lines[index].recordID)])
        ])], cursor: 0)
        try await library.apply(changes, binding: link)
      }
      let keep = mode != "first line"
      let retained = try vault.require(Conversation.self, first.key)
      XCTAssertEqual(retained.lines.first?.id == lines[0].id, keep, mode)
      if mode == "local later" || mode == "later conversation" {
        XCTAssertNil(try vault.load(Conversation.self, later.key), mode)
      } else {
        XCTAssertEqual(retained.lines.map(\.id), [lines[keep ? 0 : 1].id], mode)
      }
      try await library.confirmSwitch(item)
      let reopened = try Vault(file: database, key: key)
      XCTAssertEqual(try WatchContinuation.saved(in: reopened).contains(item), keep, mode)
    }
  }

  func testPendingHandoffCannotReturnAfterItsPhoneTalkIsDeletedOrPrivate() async throws {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let other = WatchContinuation(event: UUID(), session: UUID(), start: now)
    try await Library(vault: vault).recordSwitch(other)
    for action in ["local", "synced", "private", "private cleanup", "expiry"] {
      let item = WatchContinuation(event: UUID(), session: UUID(), start: now)
      let line = SpokenLine(id: UUID(), start: now, duration: 1, cluster: "S1")
      let talk = Conversation(id: UUID(), session: item.session, lines: [line], isPrivate: action.hasPrefix("private"))
      try vault.put(PCM(bytes: Data(repeating: 22, count: WristTransfer.maxBlock)), line.audioKey)
      try vault.put(talk, talk.key)
      let library = try Library(vault: vault)
      await library.beginSwitch(event: item.event, session: item.session)
      switch action {
      case "local": try await library.erase(.conversation(talk.id))
      case "synced":
        let changes = try PhoneChanges(["cursor": .int(1), "more": .bool(false), "changes": .array([
          .object(["seq": .int(1), "kind": .string("delete"), "id": .string(line.recordID)])
        ])], cursor: 0)
        try await library.apply(changes, binding: link)
      case "private cleanup":
        let cleanup = try PhoneCleanup(["delete_conversations": .array([.string(line.syncReference)])])
        try await library.apply(cleanup, binding: link)
      case "expiry": try await library.maintain(at: now.addingTimeInterval(7 * 86_400 + 1))
      default: break
      }
      XCTAssertEqual(try vault.load(Conversation.self, talk.key) != nil, action == "private", action)
      try await library.confirmSwitch(item)
      XCTAssertEqual(try WatchContinuation.saved(in: vault), [other], action)
    }
  }

  func testRemoteAudioCleanupAndRecordDeletionCannotResurfaceAPrivatePhoneOnset() async throws {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let pcm = Data(repeating: 33, count: WristTransfer.maxBlock)
    let original = try Library(vault: vault)
    var hidden = [SpokenLine]()
    for offset in [0.0, 30.0] {
      let start = now.addingTimeInterval(offset)
      let memo = try create(pcm, at: start, interrupted: true)
      _ = try await receive(memo, in: original)
      let item = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: start.addingTimeInterval(4))
      try await original.recordSwitch(item)
      let line = SpokenLine(id: UUID(), start: item.start, duration: 1, cluster: "S1")
      let talk = Conversation(id: UUID(), session: item.session, lines: [line], isPrivate: true)
      try vault.put(PCM(bytes: pcm), line.audioKey)
      try vault.put(talk, talk.key)
      hidden.append(line)
    }
    let service = try Library(vault: Vault(file: database, key: key))
    let before = try await service.snapshot()
    XCTAssertTrue(before.watchGaps.isEmpty)
    XCTAssertEqual(before.talks.count, 4)
    let audio = try PhoneCleanup(["delete_conversations": .array([.string(hidden[0].syncReference)])])
    try await service.apply(audio, binding: link)
    let afterCleanup = try await service.snapshot()
    XCTAssertTrue(afterCleanup.watchGaps.isEmpty)
    XCTAssertEqual(try WatchContinuation.saved(in: vault).count, 1)
    let removed = try PhoneChanges(["cursor": .int(1), "more": .bool(false), "changes": .array([
      .object(["seq": .int(1), "kind": .string("delete"), "id": .string(hidden[1].recordID)])
    ])], cursor: 0)
    try await service.apply(removed, binding: link)
    let reopened = try Library(vault: Vault(file: database, key: key))
    let after = try await reopened.snapshot()
    XCTAssertEqual(after.talks.count, 2)
    XCTAssertTrue(after.watchGaps.isEmpty)
    XCTAssertTrue(try WatchContinuation.saved(in: vault).isEmpty)
  }

  func testExpiryOfPendingPhoneOnsetRollsBackWithAudioAndCannotJoinALateWatchFile() async throws {
    let pcm = Data(repeating: 81, count: WristTransfer.maxBlock)
    let memo = try create(pcm, interrupted: true)
    let library = try Library(vault: vault)
    let phone = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: now.addingTimeInterval(3))
    let take = Take(session: phone.session, run: UUID(), start: phone.start, audio: PCM(bytes: pcm))
    try await library.recordSwitch(phone)
    try vault.put(take, "take/first")
    let deadline = phone.start.addingTimeInterval(86_400)
    try await library.maintain(at: deadline, retention: 1)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone])
    try watchTrigger("""
      CREATE TRIGGER fail_switch BEFORE DELETE ON vault WHEN OLD.id = 'watch/continuations'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    let expired = deadline.addingTimeInterval(1)
    do { try await library.maintain(at: expired); XCTFail("The take and its onset must expire together") }
    catch LocalError.storage {}
    try watchTrigger("DROP TRIGGER fail_switch")
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone])
    XCTAssertEqual(try vault.require(Take.self, "take/first").audio.bytes, pcm)
    try await library.maintain(at: expired)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    XCTAssertTrue(try vault.keys(WatchContinuation.key).isEmpty)
    let reopened = try Library(vault: Vault(file: database, key: key))
    _ = try await receive(memo, in: reopened)
    let after = try await reopened.snapshot()
    XCTAssertEqual(after.talks.map(\.id), [memo.id])
    XCTAssertTrue(after.watchGaps.isEmpty)
  }

  func testLosingAnUnpublishedPrivatePhoneTalkCannotRevealItsHandoff() async throws {
    let pcm = Data(repeating: 32, count: WristTransfer.maxBlock)
    let memo = try create(pcm, interrupted: true)
    let original = try Library(vault: vault) { WatchSpeechFixture() }
    _ = try await receive(memo, in: original)
    let phone = WatchContinuation(event: try XCTUnwrap(memo.interruption), session: UUID(), start: now.addingTimeInterval(3))
    try await original.recordSwitch(phone)
    try await drain(original)
    let initial = try await original.snapshot()
    XCTAssertEqual(initial.watchGaps.map(\.id), [phone.event])
    let line = try XCTUnwrap(initial.talks.first?.lines.first)
    try await original.requestText(talk: memo.id, selected: [line.id])
    try await drain(original)
    let hidden = SpokenLine(id: UUID(), start: phone.start, duration: 1, cluster: "S1")
    let talk = Conversation(id: UUID(), session: phone.session, lines: [hidden], isPrivate: true)
    try vault.put(PCM(bytes: pcm), hidden.audioKey)
    try vault.put(talk, talk.key)
    let library = try Library(vault: Vault(file: database, key: key))
    let before = try await library.snapshot()
    XCTAssertEqual(before.talks.count, 2)
    XCTAssertTrue(before.watchGaps.isEmpty)
    try await library.maintain(at: now.addingTimeInterval(7 * 86_400 + 60))
    let reopened = try Library(vault: Vault(file: database, key: key))
    let expired = try await reopened.snapshot()
    XCTAssertEqual(expired.talks.map(\.id), [memo.id])
    XCTAssertEqual(expired.talks.first?.transcript.map(\.id), [line.id])
    XCTAssertTrue(expired.watchGaps.isEmpty)
    XCTAssertTrue(try WatchContinuation.saved(in: vault).isEmpty)
  }

  func testDroppedReceiptDuplicateAndReplayAfterDeletionNeverResurrect() async throws {
    let service = try Library(vault: vault)
    let memo = try create(Data(repeating: 31, count: 9000))
    let first = try await receive(memo, in: service)
    XCTAssertEqual(try outbox.pending().entries.count, 1)
    let late = try await receive(memo, in: service)
    XCTAssertEqual(first, late)
    XCTAssertEqual(try vault.keys("talk/").count, 1)
    XCTAssertEqual(try vault.keys("audio/").count, 1)
    try await service.erase(.conversation(memo.id))
    let restored = try Library(vault: Vault(file: database, key: key))
    let ack = try await receive(memo, in: restored)
    XCTAssertEqual(ack, first)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try outbox.receive(ack))
    XCTAssertTrue(try inbox.files("ready").isEmpty)
  }

  func testHandedOffMemoStillWarnsAfterRestartAndIsNotIncludedInABackup() async throws {
    let original = Data(repeating: 19, count: 32_000)
    let memo = try create(original, at: now.addingTimeInterval(-6.5 * 86_400))
    let library = try Library(vault: vault)
    let receipt = try await receive(memo, in: library)
    XCTAssertEqual(receipt.outcome, .saved)
    XCTAssertTrue(try outbox.receive(receipt))
    XCTAssertTrue(try outbox.pending().entries.isEmpty)

    let reopened = try Library(vault: Vault(file: database, key: key))
    try await reopened.maintain(at: now, opening: true)
    let book = try await reopened.snapshot()
    XCTAssertEqual(book.recordingReminders(at: now).due.map(\.conversation), [memo.id])
    let talk = try XCTUnwrap(book.talks.first)
    XCTAssertTrue(talk.pendingWatchAudio)
    XCTAssertTrue(talk.transcript.isEmpty)
    let bytes = try await joined(talk, in: reopened)
    XCTAssertEqual(bytes, original)
    let local = try await reopened.storageLocalPreview(at: now)
    let cloud = try await reopened.storageCloudPlan(at: now)
    let cleanup = try await reopened.storageCleanupPreview(capturing: false, at: now)
    XCTAssertEqual(local.clips, 0)
    XCTAssertTrue(cloud.audio.isEmpty)
    XCTAssertTrue(cloud.text.records.isEmpty)
    XCTAssertTrue(cleanup.ids.isEmpty)

    try await reopened.maintain(at: now, retention: 14)
    let longer = try await reopened.snapshot()
    XCTAssertTrue(longer.recordingReminders(at: now).due.isEmpty)
    XCTAssertEqual(longer.recordingReminders(at: now.addingTimeInterval(7 * 86_400)).due.first?.conversation, memo.id)
    try await reopened.erase(.conversation(memo.id))
    let deleted = try await reopened.snapshot()
    XCTAssertNil(deleted.recordingExpiry(at: now))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  func testShorteningRetentionCannotDeleteAnotherMemoWithTheSameClipCount() async throws {
    let library = try Library(vault: vault)
    let date = now.addingTimeInterval(-3 * 86_400)
    let first = try create(Data(repeating: 15, count: 16_000), at: date)
    _ = try await receive(first, in: library)
    let approval = try await library.retentionImpact(1, at: now)
    try await library.erase(.conversation(first.id))
    // While the confirmation is open, an older, offline watch upload arrives.
    let late = try create(Data(repeating: 39, count: 16_000), at: date.addingTimeInterval(1800))
    _ = try await receive(late, in: library)
    do {
      try await library.maintain(at: now, retention: 1, approved: approval)
      XCTFail("There was no approval to erase the second watch memo")
    } catch LocalError.changed {}
    let book = try await library.snapshot()
    XCTAssertEqual(book.days, 7)
    XCTAssertEqual(book.talks.map(\.id), [late.id])
    XCTAssertEqual(try vault.keys("audio/").count, 1)
  }

  func testHeldWatchMemoKeepsOneDeadlineAcrossSegmentationAndRejectsStaleUndo() async throws {
    let start = now.addingTimeInterval(-6.5 * 86_400)
    let library = try Library(vault: vault) { SyntheticSpeech() }
    let bytes = Data(repeating: 49, count: PCM.rate * 2 * 31)
    let memo = try create(bytes, at: start)
    let receipt = try await receive(memo, in: library)
    XCTAssertTrue(try outbox.receive(receipt))
    let book = try await library.snapshot()
    let choice = try XCTUnwrap(book.talks.first?.recordingHold(at: now, days: 7))
    try await library.changeRecordingHold(choice, at: now)
    let waiting = try await library.snapshot()
    let undo = try XCTUnwrap(waiting.talks.first?.recordingHold(at: now, days: 7))
    try await drain(library)
    let processed = try await library.snapshot()
    let talk = try XCTUnwrap(processed.talks.first)
    XCTAssertFalse(talk.pendingWatchAudio)
    XCTAssertTrue(talk.transcript.isEmpty)
    XCTAssertGreaterThan(talk.lines.count, choice.clips.count)
    XCTAssertTrue(talk.lines.allSatisfy { $0.audioHold?.until == choice.until })
    let all = try await joined(talk, in: library)
    XCTAssertEqual(all, bytes)
    do { try await library.changeRecordingHold(undo, at: now); XCTFail("Stale unsegmented IDs") } catch LocalError.changed {}
    let grace = now.addingTimeInterval(86_400)
    try await library.maintain(at: grace)
    let kept = try await library.snapshot()
    XCTAssertTrue(kept.talks.first?.lines.allSatisfy { $0.heldLocally && !$0.matched } == true)
    let atRisk = kept.recordingReminders(at: choice.until.addingTimeInterval(-60)).due
    XCTAssertEqual(atRisk.map(\.conversation), [memo.id])
    try await library.maintain(at: choice.until.addingTimeInterval(0.1))
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  func testLocalHoldSurvivesOnlyOutsideTheCutAndDoesNotRenewWatchAnalysis() async throws {
    let (link, cleanup) = try purgeRequest(now.addingTimeInterval(-8 * 86_400))
    let start = try XCTUnwrap(cleanup.cutoff).addingTimeInterval(-2)
    let earlier = start.addingTimeInterval(6.5 * 86_400)
    let id = UUID()
    let line = SpokenLine(id: UUID(), start: start, duration: 5, cluster: WatchRecording.pending)
    let scene = Conversation(id: id, session: WatchRecording(interrupted: true).session(for: id), lines: [line])
    let bytes = Data((0..<(PCM.rate * 10)).map { UInt8(truncatingIfNeeded: $0) })
    try vault.put(PCM(bytes: bytes), line.audioKey)
    try vault.put(scene, scene.key)
    let service = try Library(vault: vault, watchInbox: inbox) { SyntheticSpeech() }
    let offer = try XCTUnwrap(scene.recordingHold(at: earlier, days: 7))
    try await service.changeRecordingHold(offer, at: earlier)
    try await service.apply(cleanup, binding: link)
    let reopened = try Library(vault: Vault(file: database, key: key))
    let after = try await reopened.snapshot()
    let part = try XCTUnwrap(after.talks.first?.lines.first)
    XCTAssertNotEqual(part.id, line.id)
    XCTAssertEqual(part.audioHold?.until, offer.until)
    XCTAssertTrue(part.heldLocally)
    XCTAssertFalse(part.needsWatchAnalysis)
    XCTAssertFalse(part.permitsRecognition(admitted: true))
    XCTAssertNil(try vault.load(PCM.self, line.audioKey))
    let kept = try await reopened.audio(part.id, at: now)
    XCTAssertEqual(kept.bytes, Data(bytes.dropFirst(4 * PCM.rate)))
    try await reopened.erase(.conversation(id))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
  }

  func testHoldFailureNeverClaimsSuccessForMissingOrUncommittedAudio() async throws {
    let start = now.addingTimeInterval(-6.5 * 86_400)
    let library = try Library(vault: vault)
    let memo = try create(Data(repeating: 33, count: 32_000), at: start)
    _ = try await receive(memo, in: library)
    let previous = try await library.snapshot()
    let scene = try XCTUnwrap(previous.talks.first)
    let offer = try XCTUnwrap(scene.recordingHold(at: now, days: 7))
    try watchTrigger("""
      CREATE TRIGGER fail_hold BEFORE UPDATE ON vault WHEN NEW.id LIKE 'talk/%'
      BEGIN SELECT RAISE(ABORT, 'no storage for hold'); END
      """)
    do { try await library.changeRecordingHold(offer, at: now); XCTFail("A rejected update must be reported") } catch {}
    try watchTrigger("DROP TRIGGER fail_hold")
    let unchanged = try await library.snapshot()
    XCTAssertEqual(unchanged.recordingReminders(at: now).due.map(\.conversation), [memo.id])
    XCTAssertNil(try vault.require(Conversation.self, scene.key).lines.first?.audioHold)
    try vault.remove(scene.lines[0].audioKey)
    do { try await library.changeRecordingHold(offer, at: now); XCTFail("Missing audio") } catch LocalError.missing {}
    XCTAssertNil(try vault.require(Conversation.self, scene.key).lines.first?.audioHold)
  }

  func testExpiredAudioStaysOnWatchAndHonoursChangedRetention() async throws {
    let service = try Library(vault: vault)
    let memo = try create(Data(repeating: 82, count: 2400), at: now.addingTimeInterval(-8 * 86400))
    let expired = try await receive(memo, in: service)
    XCTAssertEqual(expired.outcome, .expired)
    XCTAssertFalse(try outbox.receive(expired))
    XCTAssertTrue(try outbox.load(memo.id).expired)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    try await service.maintain(at: Date(), retention: 14)
    let saved = try await receive(memo, in: service)
    XCTAssertTrue(try outbox.receive(saved))
    try await service.maintain(at: Date().addingTimeInterval(7 * 86400))
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  func testCrashKeepsCompleteCheckpointsRejectsForgedReceiptAndChangedRecipient() throws {
    let draft = try WristDraft(box: outbox, start: now, recipient: nil)
    let pcm = Data((0..<32000).map { UInt8(truncatingIfNeeded: $0) })
    try draft.append(pcm)
    let id = draft.entry.id
    let file = outbox.file(id)
    let handle = try FileHandle(forWritingTo: file)
    try handle.seekToEnd()
    try handle.write(contentsOf: Data([0, 0, 2, 0, 1, 2]))
    try handle.close()
    let entry = try XCTUnwrap(outbox.pending().entries.first)
    XCTAssertTrue(entry.finished)
    XCTAssertTrue(entry.audio.interrupted)
    XCTAssertEqual(entry.audio.frames, PCM.rate)
    let wrong = WristOutbox(root: outbox.root, deviceKey: SymmetricKey(size: .bits256))
    XCTAssertEqual(try wrong.pending().unreadable, 1)
    let recipient = Curve25519.KeyAgreement.PrivateKey()
    let other = Curve25519.KeyAgreement.PrivateKey()
    let metadata = try packet(for: id, recipient: recipient.publicKey.rawRepresentation)
    let envelope = try WristTransfer.decode(WristEnvelope.self, from: metadata)
    XCTAssertThrowsError(try packet(for: id, recipient: other.publicKey.rawRepresentation))
    XCTAssertThrowsError(try envelope.open(using: other))
    let restored = try envelope.open(using: recipient)
    XCTAssertEqual(restored.id, id)
    XCTAssertThrowsError(try outbox.receive(WristReceipt(id: id, outcome: .saved, proof: Data())))
    XCTAssertNil(try Data(contentsOf: file).range(of: pcm.prefix(100)))
    XCTAssertNil(metadata.range(of: pcm.prefix(100)))
    XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
  }

  func testMissingOrReorderedPacketsRollbackOriginalAudioAndCanRetry() async throws {
    let service = try Library(vault: vault)
    let memo = try create(Data(repeating: 71, count: 32 * WristTransfer.maxBlock))
    let original = try Data(contentsOf: outbox.file(memo.id))
    let size = WristTransfer.maxBlock + 32
    var swapped = original
    swapped.replaceSubrange(0..<size, with: original[size..<(2 * size)])
    let variants = [Data(original.dropLast()), Data(original.dropFirst(size)), swapped, original + original.prefix(size)]
    for damaged in variants {
      let url = try await stage(memo, for: service)
      try damaged.write(to: url.appending(path: "voice.sealed"))
      do {
        _ = try await inbox.receive(url, in: service)
        XCTFail("Bad stream returned a receipt")
      } catch {}
      XCTAssertEqual(try vault.keys("audio/").count, 0)
      XCTAssertEqual(try vault.keys("watch/received/").count, 0)
      XCTAssertEqual(try outbox.pending().entries.count, 1)
    }
    let ack = try await receive(memo, in: service)
    XCTAssertTrue(try outbox.receive(ack))
    XCTAssertEqual(try vault.keys("audio/").count, 2)
  }

  func testFailedReceiptInsertRollsBackBothTalkAndSamples() async throws {
    let library = try Library(vault: vault)
    let memo = try create(Data(repeating: 12, count: 1800))
    let url = try await stage(memo, for: library)
    var db: OpaquePointer?
    XCTAssertEqual(sqlite3_open(database.path, &db), SQLITE_OK)
    defer { sqlite3_close(db) }
    XCTAssertEqual(sqlite3_exec(db, """
      CREATE TRIGGER fail_receipt BEFORE INSERT ON vault WHEN NEW.id LIKE 'watch/received/%'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """, nil, nil, nil), SQLITE_OK)
    do {
      _ = try await inbox.receive(url, in: library)
      XCTFail("Storage failure returned a receipt")
    } catch LocalError.storage {}
    XCTAssertEqual(try vault.keys("audio/").count, 0)
    XCTAssertEqual(try vault.keys("talk/").count, 0)
    XCTAssertEqual(try outbox.pending().entries.count, 1)
    XCTAssertEqual(sqlite3_exec(db, "DROP TRIGGER fail_receipt", nil, nil, nil), SQLITE_OK)
    let ack = try await inbox.receive(url, in: library)
    XCTAssertTrue(try outbox.receive(ack))
  }

  func testUnmatchedShortMemoKeepsItsAudioIndependentOfPhoneAndNeedsManualConsent() async throws {
    let engine = WatchSpeechFixture()
    engine.silent = true
    let library = try Library(vault: vault) { engine }
    let audio = Data(repeating: 19, count: 1200)
    let first = try create(audio, interrupted: true)
    let second = try create(audio)
    _ = try await receive(first, in: library)
    _ = try await receive(second, in: library)
    try await drain(library)
    let snapshot = try await library.snapshot()
    XCTAssertEqual(snapshot.talks.count, 2)
    XCTAssertEqual(Set(snapshot.talks.map(\.session)).count, 2)
    let talk = try XCTUnwrap(snapshot.talks.first { $0.id == first.id })
    XCTAssertEqual(talk.watchRecording?.interrupted, true)
    XCTAssertTrue(talk.transcript.isEmpty)
    XCTAssertEqual(engine.heard, 0)
    let saved = try await joined(talk, in: library)
    XCTAssertEqual(saved, audio)
    try await library.requestText(talk: talk.id, selected: Set(talk.lines.map(\.id)))
    try await drain(library)
    let result = try await library.snapshot()
    XCTAssertEqual(engine.heard, audio.count / 2)
    XCTAssertEqual(result.search("风车").count, 1)
    XCTAssertEqual(result.talks.first { $0.id == second.id }?.transcript.count, 0)
  }

  func testThirtySecondSeamUsesOriginalVoiceGateAndNeverUploads() async throws {
    try vault.put([Float(1), 0], "owner")
    let engine = WatchSpeechFixture()
    engine.hold = PCM.rate * 2
    let library = try Library(vault: vault) { engine }
    var settings = CloudSpeechSettings()
    settings.service = CloudSpeechService(provider: .compatible, base: "https://voice.invalid/v1", model: "fixture")
    settings.enabled = true
    settings.secret = UUID().uuidString
    try settings.save(vault)
    let pcm = Data(repeating: 19, count: WristTransfer.maxBlock * 36)
    let long = try create(pcm)
    _ = try await receive(long, in: library)
    try await drain(library)
    let book = try await library.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    XCTAssertTrue(talk.admitted)
    XCTAssertEqual(engine.windows, [30 * PCM.rate, 8 * PCM.rate])
    XCTAssertEqual(engine.heard, 36 * PCM.rate)
    let heard = try await joined(talk, in: library)
    XCTAssertEqual(heard, pcm)
    let rework = try await library.prepareSpeechRework(talk)
    XCTAssertNil(rework.provider)
    let short = try create(Data(repeating: 29, count: WristTransfer.maxBlock * 12))
    _ = try await receive(short, in: library)
    try await drain(library)
    let updated = try await library.snapshot()
    let under = try XCTUnwrap(updated.talks.first { $0.id == short.id })
    XCTAssertFalse(under.admitted)
    XCTAssertTrue(under.transcript.isEmpty)
    XCTAssertNotNil(under.preview)
    XCTAssertEqual(updated.talks.count, 2)
  }
}

extension WatchTransferTests {
  private func enableFixtureService(_ storage: Vault) throws {
    try storage.put([Float(1), 0], "owner")
    let service = CloudSpeechService(provider: .compatible, base: "https://voice.invalid/v1", model: "fixture")
    let settings = CloudSpeechSettings(version: UUID(), enabled: true, service: service, secret: UUID().uuidString)
    XCTAssertNotNil(settings.target)
    try settings.save(storage)
  }

  func testSourceUsesCompleteConversationAndSessionIDsAndDoesNotAffectPhone() throws {
    let id = try XCTUnwrap(UUID(uuidString: "1A86E41C-3920-44DF-960B-1C4BDAE257A3"))
    let session = try XCTUnwrap(UUID(uuidString: "9EC864BD-3EC3-8486-B0F6-D063B272EEB4"))
    let interrupted = try XCTUnwrap(UUID(uuidString: "A23F1E39-9296-882F-93A0-A4B8573DC489"))
    XCTAssertEqual(WatchRecording(interrupted: false).session(for: id), session)
    XCTAssertEqual(WatchRecording(interrupted: true).session(for: id), interrupted)
    XCTAssertEqual(Conversation(id: id, session: interrupted).watchRecording?.interrupted, true)
    let line = SpokenLine(id: UUID(), start: now, duration: 1, cluster: "")
    let otherSession = try XCTUnwrap(UUID(uuidString: "9EC864BD-3EC3-8486-B0F6-D063B272EEB5"))
    let otherID = try XCTUnwrap(UUID(uuidString: "1A86E41C-3920-44DF-960B-1C4BDAE257A4"))
    for (scene, capture) in [(id, otherSession), (otherID, session), (id, id), (id, UUID())] {
      let phone = Conversation(id: scene, session: capture, lines: [line], admitted: true)
      XCTAssertNil(phone.watchRecording)
      XCTAssertTrue(CloudSpeechSource(talk: phone, line: line).permitsUpload)
    }
  }

  func testEncryptedBackupRestoredAudioRemainsLocalThroughReworkRestartAndRebackup() async throws {
    try enableFixtureService(vault)
    let library = try Library(vault: vault) { WatchSpeechFixture() }
    let pcm = Data(repeating: 15, count: 24 * WristTransfer.maxBlock)
    let memo = try create(pcm, interrupted: true)
    let ack = try await receive(memo, in: library)
    let replay = try await receive(memo, in: library)
    XCTAssertEqual(replay, ack)
    XCTAssertTrue(try outbox.receive(replay))
    try await drain(library)
    let original = try await library.snapshot()
    let watch = try XCTUnwrap(original.talks.first)
    XCTAssertEqual(watch.id, memo.id)
    XCTAssertTrue(watch.admitted)
    XCTAssertEqual(watch.watchRecording?.interrupted, true)
    for line in watch.lines { XCTAssertNil(try vault.load(SegmentCapture.self, SegmentCapture.key(line.id))) }
    let payload = try await library.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(payload.summary.audio, 3)
    let secret = StorageRecoveryKey()
    let archive = try StorageArchive.seal(payload, key: secret)
    let target = try Vault(file: root.appending(path: "restored.sqlite"), key: SymmetricKey(size: .bits256))
    try enableFixtureService(target)
    let ordinary = SpokenLine(id: UUID(), start: now, duration: 1, cluster: "", originalText: "虚构的小船。")
    let phone = Conversation(id: UUID(), session: UUID(), lines: [ordinary], admitted: true)
    try target.put(phone, phone.key)
    try target.put(PCM(bytes: Data(repeating: 31, count: WristTransfer.maxBlock)), ordinary.audioKey)
    let receiver = try Library(vault: target)
    let restored = try await receiver.storageRestore(StorageArchive.open(archive, key: secret))
    XCTAssertEqual(restored.audio, payload.summary.audio)
    let book = try await receiver.snapshot()
    var memoCopy = try XCTUnwrap(book.talks.first { $0.id == watch.id })
    XCTAssertEqual(memoCopy.session, watch.session)
    XCTAssertEqual(memoCopy.watchRecording, watch.watchRecording)
    let audio = try await joined(memoCopy, in: receiver)
    XCTAssertEqual(audio, pcm)
    let watchPlan = try await receiver.prepareSpeechRework(memoCopy)
    let phonePlan = try await receiver.prepareSpeechRework(phone)
    XCTAssertNil(watchPlan.provider)
    XCTAssertEqual(phonePlan.provider, .compatible)
    do {
      _ = try await receiver.reworkSpeech(watchPlan, cloud: true, client: CloudSpeechClient { _ in
        XCTFail("No watch rework must reach a network request")
        throw URLError(.notConnectedToInternet)
      })
      XCTFail("Rework should fail closed")
    } catch LocalError.changed {}

    // Re-enter the automatic queue after reopening a restored store.
    memoCopy.lines[0].text = nil
    try target.put(memoCopy, memoCopy.key)
    let engine = WatchSpeechFixture()
    let restarted = try Library(vault: target) { engine }
    try await drain(restarted)
    XCTAssertEqual(engine.heard, 10 * PCM.rate)
    let again = try await restarted.storageSnapshot(includePrivate: true, includeAudio: true)
    let decoded = try StorageArchive.open(StorageArchive.seal(again, key: secret), key: secret)
    let row = try XCTUnwrap(decoded.records.first { $0.id == watch.id })
    XCTAssertEqual(row.session, watch.session)
    XCTAssertEqual(row.lines.map(\.id), watch.lines.map(\.id))
    XCTAssertEqual(row.lines.compactMap(\.pcm).reduce(Data(), +), pcm)
  }

  func testTextImportAndEncryptedFolderFillKeepWatchIdentityAndExcludeCloudSpeech() async throws {
    try enableFixtureService(vault)
    let source = try Library(vault: vault) { WatchSpeechFixture() }
    let memo = try create(Data(repeating: 18, count: 21 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: source)
    try await drain(source)
    let text = try await source.storageSnapshot(includePrivate: true, includeAudio: false)
    var partial = try XCTUnwrap(text.records.first)
    partial.lines.removeLast(2)
    let first = StoragePayload(stamp: text.stamp, records: [partial])
    let imported = try StorageArchive.open(StorageArchive.plain(first), key: nil)
    let target = try Vault(file: root.appending(path: "folder.sqlite"), key: SymmetricKey(size: .bits256))
    try enableFixtureService(target)
    let library = try Library(vault: target)
    let initial = try await library.storageRestore(imported)
    XCTAssertEqual(initial, .init(imported: 1, skipped: 0, audio: 0))
    let before = try await library.snapshot()
    XCTAssertEqual(before.talks.first?.watchRecording?.interrupted, false)
    let secret = StorageRecoveryKey()
    let folder = try await StorageFolder.save(in: root, key: secret, library: source)
    let prepared = try await StorageFolder.inspect(folder, key: secret, library: library)
    let result = try await prepared.restore(into: library)
    XCTAssertEqual(result, .init(imported: 2, skipped: 1, audio: 2))
    let retry = try await prepared.restore(into: library)
    XCTAssertEqual(retry, .init(imported: 0, skipped: 3, audio: 0))
    let book = try await library.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    XCTAssertEqual(book.talks.count, 1)
    XCTAssertEqual(talk.id, memo.id)
    XCTAssertEqual(talk.session, partial.session)
    XCTAssertEqual(talk.watchRecording?.interrupted, false)
    let plan = try await library.prepareSpeechRework(talk)
    XCTAssertNil(plan.provider)
    XCTAssertEqual(plan.lines.count, 2)
  }
}

extension WatchTransferTests {
  @MainActor func testInboxSurvivesUnpairingAndConfigurationFailureThenRecoversLostReceipt() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let recipient = try await service.watchPublicKey()
    let memo = try create(Data(repeating: 26, count: 2 * WristTransfer.maxBlock))
    _ = try await stage(memo, for: service)
    var published = 0
    var replies = [WristReceipt]()
    let offline = WatchLink(connected: { false }, reply: { _ in XCTFail("Unpaired") },
                            configure: { _, _ in XCTFail("Unpaired") })
    try await inbox.drain(in: service, link: offline) { published += 1 } invalid: { XCTFail() }
    XCTAssertEqual(published, 1)
    XCTAssertEqual(try vault.keys("talk/"), ["talk/\(memo.id)"])
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    let due = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
    guard case .inquiry(let check) = try outbox.prepare(for: memo.id, recipient: recipient, retention: 7, at: due)
    else { return XCTFail("Expected a small receipt inquiry") }
    try inbox.stageInquiry(check)
    try await inbox.drain(in: service, link: offline) { XCTFail() } invalid: { XCTFail() }
    XCTAssertEqual(try inbox.files("check").count, 1)
    let second = try create(Data(repeating: 81, count: 2000))
    _ = try await stage(second, for: service)
    let switched = WatchLink(connected: { true }, reply: { replies.append($0) }, configure: { key, _ in
      XCTAssertEqual(key, recipient)
      throw LocalError.unavailable
    })
    do {
      try await inbox.drain(in: service, link: switched) { published += 1 } invalid: { XCTFail() }
      XCTFail("A failed application context must still be retried")
    } catch LocalError.unavailable {}
    XCTAssertEqual(published, 2)
    XCTAssertEqual(try vault.keys("talk/").count, 2)
    XCTAssertEqual(replies, [second.receipt(.saved), memo.receipt(.saved)])
    for receipt in replies { XCTAssertTrue(try outbox.receive(receipt)) }
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    XCTAssertTrue(try inbox.files("check").isEmpty)
    XCTAssertTrue(try outbox.pending().entries.isEmpty)
  }

  func testLostReceiptUsesOnlySmallInquiryAfterRestartAndErasure() async throws {
    let library = try Library(vault: vault)
    let recipient = try await library.watchPublicKey()
    let memo = try create(Data(repeating: 59, count: 3 * WristTransfer.maxBlock))
    let dropped = try await receive(memo, in: library)
    try await library.erase(.conversation(memo.id))
    let due = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: recipient, retention: 7, at: due.addingTimeInterval(-1)))
    guard case .inquiry(let check) = try outbox.prepare(for: memo.id, recipient: recipient, retention: 7, at: due)
    else { return XCTFail("Should ask about the receipt, not send audio") }
    XCTAssertLessThan(check.count, 1024)
    try inbox.stageInquiry(check)
    let restored = try Library(vault: Vault(file: database, key: key))
    let staged = try XCTUnwrap(inbox.files("check").first)
    let reply = try await inbox.receive(staged, in: restored)
    XCTAssertEqual(reply, dropped)
    XCTAssertTrue(try inbox.files("check").isEmpty)
    XCTAssertTrue(try outbox.receive(reply))
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  func testCrashBeforeEnqueueRecoversAndRepeatedMissingFilesEventuallyRequireManualRetry() async throws {
    let library = try Library(vault: vault)
    let key = try await library.watchPublicKey()
    let memo = try create(Data(repeating: 89, count: 1800))
    var clock = Date()
    for _ in 0..<3 {
      guard case .file = try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: clock)
      else { return XCTFail("Expected a bounded full send") }
      // Reopen the persisted outbox as if the process died before calling WC.
      XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: clock))
      clock = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
      guard case .inquiry(let data) = try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: clock)
      else { return XCTFail("A silent phone cannot authorise a full send") }
      let check = try WristTransfer.decode(WristInquiry.self, from: data)
      let reply = try await library.checkWatch(check)
      XCTAssertEqual(reply.outcome, .missing)
      XCTAssertFalse(try outbox.receive(reply, at: clock))
      XCTAssertThrowsError(try outbox.receive(reply, at: clock))
    }
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: clock.addingTimeInterval(86400)))
    XCTAssertTrue(FileManager.default.fileExists(atPath: outbox.file(memo.id).path))
    guard case .file = try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: clock, manual: true)
    else { return XCTFail("A user can explicitly retry") }
  }

  func testUndeliveredCheckBacksOffAndStaleMissingResponseCannotTriggerAFile() async throws {
    let library = try Library(vault: vault)
    let key = try await library.watchPublicKey()
    let memo = try create(Data(repeating: 82, count: 1200))
    _ = try outbox.prepare(for: memo.id, recipient: key, retention: 7)
    try outbox.transportFailed(memo.id)
    var stale: WristReceipt?
    for delay in [3600.0, 21600, 86400, 86400] {
      let due = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
      guard case .inquiry(let data) = try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: due)
      else { return XCTFail("Only receipt checks until iPhone responds") }
      let next = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
      XCTAssertEqual(next.timeIntervalSince(due), delay, accuracy: 0.001)
      if let stale { XCTAssertThrowsError(try outbox.receive(stale, at: due)) }
      stale = try await library.checkWatch(WristTransfer.decode(WristInquiry.self, from: data))
      XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: due.addingTimeInterval(90)))
    }
  }

  func testExpirySleepsAcrossRelaunchUntilRetentionActuallyCoversMemo() async throws {
    let library = try Library(vault: vault)
    let key = try await library.watchPublicKey()
    let memo = try create(Data(repeating: 84, count: 1800), at: now.addingTimeInterval(-10 * 86400))
    let expired = try await receive(memo, in: library)
    XCTAssertEqual(expired.retention, 7)
    XCTAssertFalse(try outbox.receive(expired))
    let tomorrow = Date().addingTimeInterval(86400)
    for policy: Int? in [nil, 7, 7, 8, 9] {
      XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: policy, at: tomorrow))
    }
    guard case .inquiry(let check) = try outbox.prepare(for: memo.id, recipient: key, retention: 7, at: tomorrow, manual: true)
    else { return XCTFail("Checking retention must not retransmit audio") }
    let reply = try await library.checkWatch(WristTransfer.decode(WristInquiry.self, from: check))
    XCTAssertEqual(reply.outcome, .expired)
    XCTAssertFalse(try outbox.receive(reply))
    try await library.maintain(at: Date(), retention: 21)
    guard case .file(let packet) = try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: tomorrow)
    else { return XCTFail("New retention should release the held memo exactly once") }
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: tomorrow))
    // A delayed expired reply must not bounce the same file back to the
    // phone repeatedly while applicationContext is still crossing devices.
    XCTAssertFalse(try outbox.receive(expired))
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: tomorrow))
    let envelope = try WristTransfer.decode(WristEnvelope.self, from: packet)
    let ack = try await library.receiveWatch(envelope, file: outbox.file(memo.id))
    XCTAssertTrue(try outbox.receive(ack))
  }

  func testLateExpiryAfterLongerRetentionStillChecksForLostSaveReceipt() async throws {
    let library = try Library(vault: vault)
    let key = try await library.watchPublicKey()
    let memo = try create(Data(repeating: 81, count: 2000), at: now.addingTimeInterval(-10 * 86400))
    let expired = try await receive(memo, in: library)
    XCTAssertEqual(expired.retention, 7)
    XCTAssertFalse(try outbox.receive(expired))
    try await library.maintain(at: Date(), retention: 21)
    let sent = Date()
    guard case .file(let packet) = try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: sent)
    else { return XCTFail("Expected a fresh delivery under the longer policy") }
    let envelope = try WristTransfer.decode(WristEnvelope.self, from: packet)
    let lost = try await library.receiveWatch(envelope, file: outbox.file(memo.id))
    XCTAssertEqual(lost.outcome, .saved)
    for _ in 0..<2 { XCTAssertFalse(try outbox.receive(expired, at: sent.addingTimeInterval(10))) }
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: sent.addingTimeInterval(899)))
    let checkAt = sent.addingTimeInterval(900)
    guard case .inquiry(let data) = try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: checkAt, fileSlot: false)
    else { return XCTFail("A stale expiration must not strand an already saved memo") }
    let inquiry = try WristTransfer.decode(WristInquiry.self, from: data)
    let recovered = try await library.checkWatch(inquiry)
    XCTAssertEqual(recovered.outcome, .saved)
    // Another old delivery arrives after the inquiry. Lose this reply too.
    XCTAssertFalse(try outbox.receive(expired, at: checkAt))
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: checkAt.addingTimeInterval(3599)))
    guard case .inquiry(let retry) = try outbox.prepare(for: memo.id, recipient: key, retention: 21,
                                                       at: checkAt.addingTimeInterval(3600), fileSlot: false)
    else { return XCTFail("The receipt check must survive a delayed file refusal") }
    let ack = try await library.checkWatch(WristTransfer.decode(WristInquiry.self, from: retry))
    XCTAssertEqual(ack.outcome, .saved)
    XCTAssertTrue(try outbox.receive(ack))
    XCTAssertTrue(try outbox.pending().entries.isEmpty)
  }

  func testRetryWhileReconcilingRetentionNeverResendsExpiredBytes() async throws {
    let library = try Library(vault: vault)
    let key = try await library.watchPublicKey()
    let memo = try create(Data(repeating: 13, count: 3200), at: now.addingTimeInterval(-10 * 86400))
    let sent = Date()
    guard case .file(let packet) = try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: sent)
    else { return XCTFail("Expected initial transfer") }
    let envelope = try WristTransfer.decode(WristEnvelope.self, from: packet)
    let expired = try await library.receiveWatch(envelope, file: outbox.file(memo.id))
    XCTAssertEqual(expired.retention, 7)
    XCTAssertFalse(try outbox.receive(expired, at: sent))
    var stale: WristReceipt?
    for attempt in 1...2 {
      let moment = sent.addingTimeInterval(TimeInterval(attempt))
      guard case .inquiry(let data) = try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: moment, manual: true)
      else { return XCTFail("A manual retry under conflicting policies may only check the receipt") }
      let inquiry = try WristTransfer.decode(WristInquiry.self, from: data)
      let result = try await library.checkWatch(inquiry)
      XCTAssertEqual(result.outcome, .expired)
      XCTAssertEqual(result.inquiry, inquiry.token)
      if let stale {
        XCTAssertFalse(try outbox.receive(stale, at: moment))
        XCTAssertFalse(try outbox.load(memo.id).expired)
        XCTAssertFalse(try outbox.receive(result, at: moment))
        XCTAssertTrue(try outbox.load(memo.id).expired)
      }
      stale = result
    }
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: sent.addingTimeInterval(86400)))
    XCTAssertTrue(FileManager.default.fileExists(atPath: outbox.file(memo.id).path))
  }

  func testPhoneActuallyShortenedRetentionDoesNotKeepRecheckingOrSendingAudio() async throws {
    let library = try Library(vault: vault)
    let key = try await library.watchPublicKey()
    let memo = try create(Data(repeating: 88, count: 2400), at: now.addingTimeInterval(-10 * 86400))
    let sent = Date()
    guard case .file(let packet) = try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: sent)
    else { return XCTFail("Expected the first delivery") }
    let envelope = try WristTransfer.decode(WristEnvelope.self, from: packet)
    let expired = try await library.receiveWatch(envelope, file: outbox.file(memo.id))
    XCTAssertEqual(expired.retention, 7)
    XCTAssertFalse(try outbox.receive(expired, at: sent))
    let checkAt = sent.addingTimeInterval(900)
    guard case .inquiry(let data) = try outbox.prepare(for: memo.id, recipient: key, retention: 21, at: checkAt)
    else { return XCTFail("Resolve conflicting policies with a receipt check") }
    let reply = try await library.checkWatch(WristTransfer.decode(WristInquiry.self, from: data))
    XCTAssertEqual(reply.outcome, .expired)
    XCTAssertFalse(try outbox.receive(reply, at: checkAt))
    XCTAssertTrue(try outbox.load(memo.id).expired)
    for days in [7, 21] {
      XCTAssertNil(try outbox.prepare(for: memo.id, recipient: key, retention: days, at: sent.addingTimeInterval(86400)))
    }
    XCTAssertTrue(FileManager.default.fileExists(atPath: outbox.file(memo.id).path))
  }

  @MainActor func testLockBeforeOrDuringSaveNeverReleasesAReceiptUntilUnlock() async throws {
    let library = try Library(vault: vault)
    let memo = try create(Data(repeating: 44, count: 4000))
    let staged = try await stage(memo, for: library)
    for allowFirstRead in [false, true] {
      var reads = 0
      let guarded = WatchInbox(root: inbox.root) {
        reads += 1
        return allowFirstRead && reads == 1
      }
      do {
        _ = try await guarded.receive(staged, in: library)
        XCTFail("A locked phone must not confirm receipt")
      } catch LocalError.unavailable {}
      XCTAssertEqual(try inbox.files("ready").count, 1)
      XCTAssertEqual(try outbox.pending().entries.count, 1)
      XCTAssertEqual(try vault.keys("talk/").count, allowFirstRead ? 1 : 0)
    }
    let receipt = try await inbox.receive(staged, in: library)
    XCTAssertTrue(try outbox.receive(receipt))
    XCTAssertEqual(try vault.keys("talk/").count, 1)
    XCTAssertTrue(try inbox.files("ready").isEmpty)
  }

  func testLocalRemovalOnlyTouchesSelectedClosedMemoAndCannotRecallDelivery() async throws {
    let first = try create(Data(repeating: 19, count: 400))
    let second = try create(Data(repeating: 29, count: 500))
    let library = try Library(vault: vault)
    let sent = try await stage(first, for: library)
    XCTAssertThrowsError(try outbox.removeLocalCopy(first.id, excluding: first.id))
    XCTAssertEqual(try outbox.pending().entries.count, 2)
    try outbox.removeLocalCopy(first.id, excluding: nil)
    XCTAssertEqual(try outbox.pending().entries.map(\.id), [second.id])
    let ack = try await inbox.receive(sent, in: library)
    XCTAssertThrowsError(try outbox.receive(ack))
    let saved = try await library.snapshot()
    XCTAssertEqual(saved.talks.map(\.id), [first.id])
    try Data([0, 0]).write(to: outbox.folder(second.id).appending(path: "memo.sealed"))
    XCTAssertEqual(try outbox.pending().damaged, [second.id])
    try outbox.removeLocalCopy(second.id, excluding: nil)
    XCTAssertTrue(try outbox.pending().damaged.isEmpty)
  }
}

extension WatchTransferTests {
  func testRecoveryReclaimsOnlyUnpublishedWatchRows() async throws {
    let library = try Library(vault: vault)
    let source = Data(repeating: 37, count: WristTransfer.maxBlock)
    let memo = try create(source)
    _ = try await receive(memo, in: library)
    let abandoned = UUID()
    try vault.put([abandoned, UUID()], WatchImport.pendingKey)
    try vault.put(PCM(bytes: source), "audio/\(abandoned)")
    let reopened = try Library(vault: Vault(file: database, key: key))
    let book = try await reopened.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    XCTAssertEqual(talk.id, memo.id)
    XCTAssertTrue(try vault.keys(WatchImport.pendingKey).isEmpty)
    XCTAssertEqual(try vault.keys("audio/"), talk.lines.map(\.audioKey))
    let pcm = try await joined(talk, in: reopened)
    XCTAssertEqual(pcm, source)
    // Even an inconsistent recovery journal may not remove published audio.
    try vault.put([talk.lines[0].id], WatchImport.pendingKey)
    XCTAssertThrowsError(try WatchImport.recover(vault, protecting: book.talks))
    XCTAssertEqual(try vault.require(PCM.self, talk.lines[0].audioKey).bytes, source)
  }

  @MainActor func testActivePhoneTailBehindAReceivedWatchMemoDoesNotReturnAfterDeletion() async throws {
    let audio = try PhoneAudioFixture(self) { SyntheticSpeech() }
    let session = try XCTUnwrap(audio.mic.activeSession)
    let phoneTalk = try await audio.seedRun(session: session, secondsAgo: 90)
    audio.mic.foreground()
    try audio.audio.feed(0..<2)
    let samples = Data(repeating: 32, count: 2 * WristTransfer.maxBlock)
    let memo = try create(samples, at: Date().addingTimeInterval(-30))
    let receipt = try await receive(memo, in: audio.library)
    XCTAssertTrue(try outbox.receive(receipt))
    await audio.phone.refresh()
    XCTAssertEqual(audio.phone.book.talks.map(\.id), [memo.id, phoneTalk.id])
    try audio.simulateFullDisk(true)
    let first = await audio.phone.delete(.conversation(phoneTalk.id))
    XCTAssertFalse(first)
    XCTAssertEqual(audio.mic.activeSession, session)
    try audio.simulateFullDisk(false)
    audio.phone.error = nil
    let retried = await audio.phone.delete(.conversation(phoneTalk.id))
    XCTAssertTrue(retried)
    XCTAssertNotEqual(audio.mic.activeSession, session)
    audio.phone.setRecording(false)
    await audio.mic.waitForSave()
    let reopened = try Library(vault: audio.vault) { SyntheticSpeech() }
    try await drain(reopened)
    let state = try await reopened.snapshot()
    XCTAssertEqual(state.talks.map(\.id), [memo.id])
    XCTAssertTrue(try audio.takes().isEmpty)
    let restored = try await joined(XCTUnwrap(state.talks.first), in: reopened)
    XCTAssertEqual(restored, samples)
  }

  func testWatchDeliveryNeverSplitsAnOverlappingPhoneConversationAcrossRelaunch() async throws {
    let engine = WatchSpeechFixture()
    let library = try Library(vault: vault) { engine }
    let session = UUID()
    let pcm = PCM(bytes: Data(repeating: 48, count: 5 * WristTransfer.maxBlock))
    try vault.put(Take(session: session, run: UUID(), start: now, audio: pcm), "take/phone-a")
    try await drain(library)
    let before = try await library.snapshot()
    let first = try XCTUnwrap(before.talks.first)
    let memo = try create(pcm.bytes)
    _ = try await receive(memo, in: library)
    let resumed = try Library(vault: vault) { engine }
    try vault.put(Take(session: session, run: UUID(), start: now.addingTimeInterval(6), audio: pcm), "take/phone-b")
    try await drain(resumed)
    let result = try await resumed.snapshot()
    XCTAssertEqual(result.talks.count, 2)
    XCTAssertEqual(result.talks.first(where: { $0.id == first.id })?.lines.count, 2)
    let wrist = try XCTUnwrap(result.talks.first { $0.id == memo.id })
    XCTAssertEqual(wrist.lines.count, 1)
    XCTAssertNotEqual(wrist.session, session)
    try await resumed.erase(.conversation(memo.id))
    let remaining = try await resumed.snapshot()
    XCTAssertEqual(remaining.talks.map(\.id), [first.id])
  }

  func testDamagedWatchBlockDoesNotStopLaterAnalysisOrDeleteItsNeighbours() async throws {
    let library = try Library(vault: vault) { WatchSpeechFixture() }
    let source = Data(repeating: 37, count: 61 * WristTransfer.maxBlock)
    let memo = try create(source)
    _ = try await receive(memo, in: library)
    let incoming = try await library.snapshot()
    let talk = try XCTUnwrap(incoming.talks.first)
    XCTAssertEqual(talk.lines.count, 3)
    let broken = talk.lines[1]
    try vault.put("fictional unreadable encoding", broken.audioKey)
    try await drain(library)
    let done = try await library.snapshot()
    let result = try XCTUnwrap(done.talks.first)
    XCTAssertFalse(result.pendingWatchAudio)
    XCTAssertEqual(result.lines.filter(\.failed).map(\.id), [broken.id])
    XCTAssertEqual(result.lines.filter { !$0.failed }.map(\.duration).reduce(0, +), 31)
    XCTAssertEqual(try vault.load(String.self, broken.audioKey), "fictional unreadable encoding")
  }

  func testManualConsentWhileModelsAreMissingIsBoundToJustTheSelectedAudio() async throws {
    let service = try Library(vault: vault)
    let memo = try create(Data(repeating: 56, count: 31 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: service)
    let initial = try await service.snapshot()
    let talk = try XCTUnwrap(initial.talks.first)
    try await service.requestText(talk: talk.id, selected: [talk.lines[0].id])
    let engine = WatchSpeechFixture()
    let reopened = try Library(vault: vault) { engine }
    try await drain(reopened)
    let book = try await reopened.snapshot()
    let result = try XCTUnwrap(book.talks.first)
    XCTAssertEqual(engine.heard, 30 * PCM.rate)
    XCTAssertEqual(result.transcript.map(\.duration).reduce(0, +), 30)
    XCTAssertFalse(try XCTUnwrap(result.lines.last).manual)
    XCTAssertNil(result.lines.last?.text)
    XCTAssertEqual(result.lines.last?.duration, 1)
  }
}

extension WatchTransferTests {
  func testRemovedOwnerSpeechCannotAdmitUntranscribedGuestAudio() async throws {
    try enableFixtureService(vault)
    let speech = WatchSpeechFixture()
    speech.scripted = [[Phrase(interval: 0..<(10 * PCM.rate), vector: [0, 1]),
                        Phrase(interval: (10 * PCM.rate)..<(30 * PCM.rate), vector: [1, 0])]]
    let service = try Library(vault: vault) { speech }
    let memo = try create(Data(repeating: 12, count: 30 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: service)
    _ = try await service.step(activeRun: nil)
    let analyzed = try vault.require(Conversation.self, "talk/\(memo.id)")
    XCTAssertTrue(analyzed.admitted)
    XCTAssertEqual(analyzed.lines.map(\.matched), [false, true])
    XCTAssertEqual(speech.heard, 0)
    try await service.erase(.since(analyzed.lines[0].end))
    let reopened = try Library(vault: vault) { speech }
    try await drain(reopened)
    let kept = try vault.require(Conversation.self, analyzed.key)
    XCTAssertEqual(kept.lines.map(\.duration), [10])
    XCTAssertFalse(kept.admitted)
    XCTAssertTrue(kept.transcript.isEmpty)
    XCTAssertEqual(speech.heard, 0)
    let snapshot = try await reopened.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertTrue(snapshot.records.isEmpty)
  }

  func testExpiredOwnerPreviewCannotAdmitTheRemainingWatchSpeech() async throws {
    try enableFixtureService(vault)
    let speech = WatchSpeechFixture()
    speech.scripted = [[Phrase(interval: 0..<(10 * PCM.rate), vector: [1, 0]),
                        Phrase(interval: (10 * PCM.rate)..<(20 * PCM.rate), vector: [0, 1])]]
    let start = Date().addingTimeInterval(-7 * 86_400 - 15)
    let id = UUID()
    var talk = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id))
    let voice = talk.assignSpeaker([1, 0], seconds: 10)
    var old = SpokenLine(id: UUID(), start: start, duration: 10, cluster: voice, me: true, matched: true)
    old.text = "过期的橙色风筝"
    let next = SpokenLine(id: UUID(), start: start.addingTimeInterval(30), duration: 20, cluster: WatchRecording.pending)
    talk.lines = [old, next]
    try vault.put(talk, talk.key)
    for line in talk.lines { try vault.put(PCM(Array(repeating: 0.1, count: Int(line.duration) * PCM.rate)), line.audioKey) }
    let service = try Library(vault: vault) { speech }
    try await drain(service)
    try await service.maintain(at: .now)
    let kept = try vault.require(Conversation.self, talk.key)
    XCTAssertEqual(kept.lines.map(\.matched), [true, false])
    XCTAssertFalse(kept.admitted)
    XCTAssertTrue(kept.transcript.isEmpty)
    XCTAssertEqual(kept.preview, speech.transcript)
    XCTAssertEqual(speech.heard, 10 * PCM.rate)
    let snapshot = try await service.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertTrue(snapshot.records.isEmpty)
  }

  private func admittedWatchConversation(start: Date) throws -> Conversation {
    let id = UUID()
    var own = SpokenLine(id: UUID(), start: start, duration: 20, cluster: "owner", me: true, matched: true)
    own.text = "先前已经保存的风筝原话。"
    let guest = SpokenLine(id: UUID(), start: own.end, duration: 5, cluster: "guest")
    let requested = SpokenLine(id: UUID(), start: guest.end, duration: 5, cluster: "guest", manual: true)
    let session = WatchRecording(interrupted: false).session(for: id)
    let talk = Conversation(id: id, session: session, lines: [own, guest, requested], admitted: true)
    try vault.put(talk, talk.key)
    for line in talk.lines { try vault.put(PCM(Array(repeating: 0.1, count: Int(line.duration) * PCM.rate)), line.audioKey) }
    return talk
  }

  private func verifyLostAdmission(_ talk: Conversation) async throws {
    let speech = WatchSpeechFixture()
    let reopened = try Library(vault: Vault(file: database, key: key)) { speech }
    try await drain(reopened)
    let after = try vault.require(Conversation.self, talk.key)
    XCTAssertFalse(after.admitted)
    XCTAssertFalse(after.lines[0].hasAudio)
    XCTAssertEqual(after.transcript.map(\.id), [talk.lines[0].id, talk.lines[2].id])
    XCTAssertEqual(after.transcript.first?.text, talk.lines[0].text)
    XCTAssertNil(after.lines[1].text)
    XCTAssertEqual(speech.heard, 5 * PCM.rate)
  }

  func testExpiringEvidencePreservesPublishedTextButStopsAutomaticGuestTranscription() async throws {
    let talk = try admittedWatchConversation(start: Date().addingTimeInterval(-7 * 86_400 - 5))
    let service = try Library(vault: vault)
    try await service.maintain(at: .now)
    try await verifyLostAdmission(talk)
  }

  func testRemotePurgeRevokesOnlyAutomaticGuestTranscription() async throws {
    let talk = try admittedWatchConversation(start: now)
    let (binding, cleanup) = try purgeRequest(now.addingTimeInterval(1))
    let service = try Library(vault: vault, watchInbox: inbox)
    try await service.apply(cleanup, binding: binding)
    try await verifyLostAdmission(talk)
  }

  func testRetainedOwnerStillQualifiesAfterAnUnrelatedCutAndMoreAnalysis() async throws {
    try enableFixtureService(vault)
    let speech = WatchSpeechFixture()
    speech.scripted = [[Phrase(interval: 0..<(15 * PCM.rate), vector: [1, 0])],
                       [Phrase(interval: 0..<(8 * PCM.rate), vector: [1, 0])]]
    let service = try Library(vault: vault) { speech }
    let memo = try create(Data(repeating: 7, count: 61 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: service)
    _ = try await service.step(activeRun: nil)
    let before = try vault.require(Conversation.self, "talk/\(memo.id)")
    XCTAssertTrue(try XCTUnwrap(before.lines.first).matched)
    try await service.erase(.since(memo.start.addingTimeInterval(60)))
    let reopened = try Library(vault: vault) { speech }
    try await drain(reopened)
    let after = try vault.require(Conversation.self, before.key)
    XCTAssertEqual(after.lines.filter(\.matched).map(\.speechSeconds), [15, 8])
    XCTAssertEqual(after.transcript.map(\.me), [true, true])
    XCTAssertTrue(after.admitted)
  }

  func testManualRequestMustNotPartiallyApplyAfterAnalysisChangesTheSelection() async throws {
    let service = try Library(vault: vault) { WatchSpeechFixture() }
    let memo = try create(Data(repeating: 11, count: 61 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: service)
    let initial = try vault.require(Conversation.self, "talk/\(memo.id)")
    _ = try await service.step(activeRun: nil)
    do {
      try await service.requestText(talk: memo.id, selected: Set(initial.lines.map(\.id)))
      XCTFail("The user must be told that the reviewed audio has changed.")
    } catch LocalError.changed {}
    let changed = try vault.require(Conversation.self, initial.key)
    XCTAssertFalse(changed.lines.contains(where: \.manual))
    try await service.requestText(talk: memo.id, selected: Set(changed.lines.map(\.id)))
    try await drain(service)
    let final = try vault.require(Conversation.self, initial.key)
    XCTAssertEqual(final.transcript.map(\.duration).reduce(0, +), 61)
  }

  func testUnreadablePhoneQueueDoesNotBlockDeletingASealedWatchMemo() async throws {
    let service = try Library(vault: vault) { WatchSpeechFixture() }
    let memo = try create(Data(repeating: 11, count: 7 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: service)
    _ = try await service.step(activeRun: nil)
    let analyzed = try vault.require(Conversation.self, "talk/\(memo.id)")
    XCTAssertFalse(analyzed.speakers.isEmpty)
    try vault.put("unreadable phone take", "take/unreadable")
    try await service.erase(.conversation(memo.id))
    XCTAssertNil(try vault.load(Conversation.self, analyzed.key))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertEqual(try vault.load(String.self, "take/unreadable"), "unreadable phone take")
  }

  func testFutureWatchRecordingSurvivesRecentDeletionAfterReceipt() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let data = Data(repeating: 31, count: WristTransfer.maxBlock)
    let memo = try create(data, at: Date().addingTimeInterval(60))
    let reply = try await receive(memo, in: service)
    XCTAssertEqual(reply.outcome, .saved)
    try await service.erase(.since(now))
    let saved = try vault.require(Conversation.self, "talk/\(memo.id)")
    let restored = try await joined(saved, in: service)
    XCTAssertEqual(restored, data)
  }

  func testCommittedDeletionSurvivesRetryableCleanupJournalFailure() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let data = Data(repeating: 8, count: WristTransfer.maxBlock)
    let received = try create(data)
    _ = try await receive(received, in: service)
    let memo = try create(data)
    let file = try await stage(memo, for: service)
    try watchTrigger("""
      CREATE TRIGGER postpone_cleanup BEFORE DELETE ON vault WHEN OLD.id = 'watch/erasure-cleanup'
      BEGIN SELECT RAISE(ABORT, 'storage'); END;
      """)
    let outcome = try await service.erase(.since(now.addingTimeInterval(-1)))
    XCTAssertEqual(outcome, .cleanupPending)
    try watchTrigger("DROP TRIGGER postpone_cleanup")
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    XCTAssertFalse(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    let reopened = try Library(vault: vault, watchInbox: inbox)
    let retry = try await receive(memo, in: reopened)
    XCTAssertEqual(retry.outcome, .removed)
    XCTAssertTrue(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  func testErasingLastBlockDoesNotCountEarlierGuestTowardNewOwnerVoice() async throws {
    try enableFixtureService(vault)
    let engine = WatchSpeechFixture()
    engine.scripted = [
      [Phrase(interval: 0..<(15 * PCM.rate), vector: [0, 1])],
      [Phrase(interval: 0..<(8 * PCM.rate), vector: [1, 0])]
    ]
    let service = try Library(vault: vault) { engine }
    let memo = try create(Data(repeating: 12, count: 61 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: service)
    let advanced = try await service.step(activeRun: nil)
    XCTAssertTrue(advanced)
    let first = try vault.require(Conversation.self, "talk/\(memo.id)")
    let guest = try XCTUnwrap(first.lines.first)
    XCTAssertEqual(guest.cluster, "S1")
    XCTAssertFalse(guest.matched)
    XCTAssertEqual(first.lines.filter(\.needsWatchAnalysis).count, 2)

    try await service.erase(.since(memo.start.addingTimeInterval(60)))
    let cut = try vault.require(Conversation.self, first.key)
    XCTAssertTrue(cut.speakers.isEmpty)
    XCTAssertEqual(cut.lines.filter(\.needsWatchAnalysis).count, 1)
    let resumed = try Library(vault: vault) { engine }
    try await drain(resumed)
    let talk = try vault.require(Conversation.self, first.key)
    let mine = try XCTUnwrap(talk.lines.first(where: \.matched))
    XCTAssertNotEqual(mine.cluster, guest.cluster)
    XCTAssertEqual(mine.speechSeconds, 8)
    let old = try XCTUnwrap(talk.lines.first { $0.id == guest.id })
    XCTAssertFalse(old.me)
    XCTAssertFalse(old.matched)
    XCTAssertNil(old.text)
    XCTAssertEqual(engine.heard, 8 * PCM.rate)
    XCTAssertFalse(talk.admitted)
    XCTAssertTrue(talk.transcript.isEmpty)
  }

  func testPhoneAnalysisAlsoReservesNamesStillReferencedByOlderLines() async throws {
    try enableFixtureService(vault)
    var phone = Conversation(id: UUID(), session: UUID())
    let current = phone.assignSpeaker([0, 1], seconds: 8)
    let speaker = SpokenLine(id: UUID(), start: now, duration: 8, cluster: current)
    let old = SpokenLine(id: UUID(), start: speaker.end, duration: 15, cluster: "S2")
    phone.lines = [speaker, old]
    try vault.put(phone, phone.key)
    for line in phone.lines {
      try vault.put(PCM(bytes: Data(repeating: 23, count: Int(line.duration) * WristTransfer.maxBlock)), line.audioKey)
    }
    let audio = PCM(bytes: Data(repeating: 41, count: 8 * WristTransfer.maxBlock))
    try vault.put(Take(session: phone.session, run: UUID(), start: old.end, audio: audio), "take/new-owner")
    let engine = WatchSpeechFixture()
    let library = try Library(vault: vault) { engine }
    try await drain(library)
    let result = try vault.require(Conversation.self, phone.key)
    XCTAssertEqual(result.lines.count, 3)
    XCTAssertNotEqual(result.lines.last?.cluster, old.cluster)
    XCTAssertEqual(result.lines.filter(\.matched).map(\.duration), [8])
    XCTAssertFalse(result.admitted)
    XCTAssertTrue(result.transcript.isEmpty)
    XCTAssertEqual(engine.heard, 8 * PCM.rate)
  }

  func testPaddedVoiceHasPhysicalTimeButOnlySpeechCountsForConsentAndRestoredDeletion() async throws {
    try enableFixtureService(vault)
    let engine = WatchSpeechFixture()
    let lead = PCM.rate / 5, speech = 19 * PCM.rate + PCM.rate / 5, tail = 4 * PCM.rate / 5
    engine.scripted = [[Phrase(interval: lead..<(lead + speech), vector: [1, 0], leadingSamples: lead)]]
    let pcm = Data(repeating: 34, count: (lead + speech) * 2) + Data(repeating: 55, count: tail * 2)
    let library = try Library(vault: vault) { engine }
    let memo = try create(pcm)
    _ = try await receive(memo, in: library)
    try await drain(library)
    let talk = try vault.require(Conversation.self, "talk/\(memo.id)")
    let line = try XCTUnwrap(talk.lines.first)
    XCTAssertEqual(talk.lines.count, 1)
    XCTAssertEqual(line.start, memo.start)
    XCTAssertEqual(line.duration, 20.2, accuracy: 0.000001)
    XCTAssertEqual(line.speechSeconds, 19.2, accuracy: 0.000001)
    XCTAssertTrue(line.matched)
    XCTAssertFalse(talk.admitted)
    XCTAssertTrue(talk.transcript.isEmpty)
    try await library.requestText(talk: talk.id, selected: [line.id])
    try await drain(library)
    let payload = try await library.storageSnapshot(includePrivate: true, includeAudio: true)
    let secret = StorageRecoveryKey()
    let copy = try StorageArchive.open(StorageArchive.seal(payload, key: secret), key: secret)
    let backup = try XCTUnwrap(copy.records.first?.lines.first)
    XCTAssertEqual(backup.duration, 20.2, accuracy: 0.000001)
    XCTAssertEqual(backup.pcm, pcm)
    let restoredVault = try Vault(file: root.appending(path: "padding.sqlite"), key: SymmetricKey(size: .bits256))
    let restored = try Library(vault: restoredVault)
    _ = try await restored.storageRestore(copy)
    for service in [library, restored] {
      let playback = try await service.audio(line.id)
      XCTAssertEqual(playback.bytes, pcm)
      // The deletion point falls strictly inside the final 0.8 s of playback.
      try await service.erase(.since(memo.start.addingTimeInterval(19.8)))
      let result = try await service.snapshot()
      XCTAssertTrue(result.talks.isEmpty)
      do { _ = try await service.audio(line.id); XCTFail("Deleted tail remained playable") }
      catch LocalError.missing {}
    }
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try restoredVault.keys("audio/").isEmpty)
  }

  func testExactlyTwentySecondsAcrossFractionalWatchPhrasesBeforeAndAfterCut() async throws {
    try enableFixtureService(vault)
    let speech = WatchSpeechFixture()
    let library = try Library(vault: vault) { speech }
    for delta in [-1, 0] {
      // Every whole phrase is a multiple of the detector's 512-frame hop.
      // Adding these three durations as Doubles loses part of the last frame.
      let boundary = 20 * PCM.rate + delta
      let breaks = [0, 30208, 270848, boundary]
      speech.scripted = [zip(breaks, breaks.dropFirst()).map { Phrase(interval: $0..<$1, vector: [1, 0]) }]
      let audio = Data(repeating: 34, count: 2 * (boundary + 400))
      let memo = try create(audio)
      _ = try await receive(memo, in: library)
      try await drain(library)
      var talk = try vault.require(Conversation.self, "talk/\(memo.id)")
      XCTAssertEqual(talk.lines.compactMap(\.watchSpeechFrames).reduce(0, +), boundary)
      XCTAssertEqual(talk.admitted, delta == 0)
      XCTAssertEqual(talk.transcript.count, delta == 0 ? 3 : 0)
      talk.admitted = true
      talk.recheckAfterCut()
      XCTAssertEqual(talk.admitted, delta == 0, "Admission must use retained speech, excluding the 400 trailing frames")
    }
  }

  func testExactlySixSecondsOfOneVoiceAcrossPhrasesExcludingPlaybackPadding() {
    for frames in [96_000, 95_999] {
      var talk = Conversation(id: UUID(), session: UUID())
      for count in [9_216, 60_416, frames - 69_632] {
        let cluster = talk.assignSpeaker([1, 0], seconds: Double(count) / Double(PCM.rate))
        var line = SpokenLine(id: UUID(), start: talk.lines.last?.end ?? now,
                              duration: Double(count + 2400) / Double(PCM.rate), cluster: cluster)
        line.watchSpeechFrames = count
        talk.lines.append(line)
      }
      talk.identify(using: [1, 0])
      XCTAssertEqual(talk.lines.filter(\.matched).count, frames == 96_000 ? 3 : 0)
      XCTAssertFalse(talk.admitted)
    }
  }
}

extension WatchTransferTests {
  private func watchTrigger(_ sql: String) throws {
    var db: OpaquePointer?
    guard sqlite3_open(database.path, &db) == SQLITE_OK else { throw LocalError.storage }
    defer { sqlite3_close(db) }
    guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw LocalError.storage }
  }

  func testFailedInboxSaveThenRecentErasureSurvivesRestartAndRefusesRetriesWithoutDiscardingWatch() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let pcm = Data(repeating: 71, count: WristTransfer.maxBlock)
    let memo = try create(pcm)
    let file = try await stage(memo, for: service)
    try watchTrigger("""
      CREATE TRIGGER no_receipts BEFORE INSERT ON vault WHEN NEW.id LIKE 'watch/received/%'
      BEGIN SELECT RAISE(ABORT, 'read-only receipt'); END;
      """)
    do { _ = try await inbox.receive(file, in: service); XCTFail("This transfer never committed") }
    catch LocalError.storage {}
    XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
    let cutoff = now.addingTimeInterval(-10)
    let older = try create(pcm, at: cutoff.addingTimeInterval(-1))
    let untouched = try await stage(older, for: service)
    let next = try create(pcm, at: Date().addingTimeInterval(60))
    let future = try await stage(next, for: service)
    let watchOnly = try create(pcm)
    let recipient = try await service.watchPublicKey()
    let inquiry = WristInquiry(token: UUID(), envelope: try WristEnvelope(watchOnly, recipient: recipient))
    try inbox.stageInquiry(PropertyListEncoder().encode(inquiry))
    try await service.erase(.since(cutoff))
    try watchTrigger("DROP TRIGGER no_receipts")
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    XCTAssertEqual(Set(try inbox.files("ready").map(\.path)), [untouched.path, future.path])
    XCTAssertTrue(try vault.keys("watch/received/").isEmpty)
    XCTAssertEqual(try vault.keys("watch/removed/"), ["watch/removed/\(memo.id)"])
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    let restarted = try Library(vault: Vault(file: database, key: key), watchInbox: inbox)
    let reply = try await receive(memo, in: restarted)
    XCTAssertEqual(reply.outcome, .removed)
    let probe = try await restarted.checkWatch(WristInquiry(token: UUID(), envelope: WristEnvelope(memo, recipient: recipient)))
    XCTAssertEqual(probe, reply)
    XCTAssertFalse(try outbox.receive(reply))
    XCTAssertFalse(try outbox.receive(memo.receipt(.saved)))
    XCTAssertNil(try outbox.prepare(for: memo.id, recipient: recipient, retention: 0, at: .distantFuture, manual: true))
    XCTAssertEqual(try outbox.load(memo.id).dispatch.removedOnPhone, true)
    XCTAssertFalse(WristCopy(id: memo.id, state: .removed).canRetry)
    XCTAssertTrue(FileManager.default.fileExists(atPath: outbox.file(memo.id).path))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    // An inquiry is not a local recording. A different memo at the identical
    // time and genuinely new recordings remain independently deliverable.
    let question = try await inbox.receive(XCTUnwrap(inbox.files("check").first), in: restarted)
    XCTAssertEqual(question.outcome, .missing)
    let another = try create(pcm, at: Date())
    for fresh in [watchOnly, another] {
      let ack = try await receive(fresh, in: restarted)
      XCTAssertEqual(ack.outcome, .saved)
    }
    let oldReply = try await inbox.receive(untouched, in: restarted)
    XCTAssertEqual(oldReply.outcome, .saved)
    let book = try await restarted.snapshot()
    XCTAssertEqual(Set(book.talks.map(\.id)), [watchOnly.id, another.id, older.id])
    XCTAssertTrue(FileManager.default.fileExists(atPath: future.path))
  }

  func testRecentEraseKeepsExactPrefixFromInterruptedArrivalAndNeverDuplicatesIt() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    var bytes = Data()
    for n in 1...63 { bytes.append(Data(repeating: UInt8(n), count: WristTransfer.maxBlock)) }
    let memo = try create(bytes)
    let original = try await stage(memo, for: service)
    let staged = original.deletingPathExtension().appendingPathExtension("incoming")
    try FileManager.default.moveItem(at: original, to: staged)
    _ = try await stage(memo, for: service)
    let abandoned = UUID()
    try vault.put([abandoned], WatchImport.pendingKey)
    try vault.put(PCM(bytes: Data(repeating: 79, count: 256)), "audio/\(abandoned)")
    let kept = 31 * PCM.rate + PCM.rate / 8
    let cutoff = memo.start.addingTimeInterval(Double(kept) / Double(PCM.rate))
    try await service.erase(.since(cutoff))
    XCTAssertTrue(try inbox.files("incoming").isEmpty)
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    XCTAssertTrue(try vault.keys(WatchImport.pendingKey).isEmpty)
    XCTAssertTrue(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    XCTAssertEqual(try vault.keys("audio/").count, 2)
    XCTAssertNil(try vault.load(PCM.self, "audio/\(abandoned)"))
    let reopened = try Library(vault: vault, watchInbox: inbox) { WatchSpeechFixture() }
    let before = try await reopened.snapshot()
    let talk = try XCTUnwrap(before.talks.first)
    XCTAssertEqual(before.talks.count, 1)
    XCTAssertEqual(talk.id, memo.id)
    XCTAssertNotNil(talk.watchRecording)
    XCTAssertEqual(talk.end, cutoff)
    XCTAssertTrue(talk.lines.allSatisfy { $0.needsWatchAnalysis && !$0.manual })
    let originalPrefix = try await joined(talk, in: reopened)
    XCTAssertEqual(originalPrefix, bytes.prefix(kept * 2))
    let replay = try await receive(memo, in: reopened)
    XCTAssertEqual(replay.outcome, .removed)
    XCTAssertFalse(try outbox.receive(replay))
    try await drain(reopened)
    let after = try await reopened.snapshot()
    let processed = try XCTUnwrap(after.talks.first)
    XCTAssertEqual(after.talks.count, 1)
    XCTAssertTrue(processed.transcript.isEmpty)
    XCTAssertTrue(processed.lines.allSatisfy { !$0.manual })
    let replayed = try await joined(processed, in: reopened)
    XCTAssertEqual(replayed, originalPrefix)
    try await reopened.erase(.conversation(talk.id))
    let late = try await reopened.receiveWatch(WristEnvelope(memo, recipient: reopened.watchPublicKey()), file: outbox.file(memo.id))
    XCTAssertEqual(late, replay)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
  }

  func testFailureDuringRecentDeletionLeavesTheStagedFileAndExistingLibraryUntouched() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let accepted = try create(Data(repeating: 23, count: WristTransfer.maxBlock))
    _ = try await receive(accepted, in: service)
    let pending = try create(Data(repeating: 17, count: 2 * WristTransfer.maxBlock))
    let url = try await stage(pending, for: service)
    try watchTrigger("""
      CREATE TRIGGER no_cleanup BEFORE INSERT ON vault WHEN NEW.id = 'watch/erasure-cleanup'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    do { try await service.erase(.since(now.addingTimeInterval(0.5))); XCTFail("Deletion did not commit") }
    catch LocalError.storage {}
    try watchTrigger("DROP TRIGGER no_cleanup")
    XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    XCTAssertTrue(try vault.keys("watch/removed/").isEmpty)
    XCTAssertTrue(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    XCTAssertEqual(try vault.keys("audio/").count, 1)
    let reopened = try Library(vault: vault, watchInbox: inbox)
    let before = try await reopened.snapshot()
    XCTAssertEqual(before.talks.map(\.id), [accepted.id])
    let reply = try await inbox.receive(url, in: reopened)
    XCTAssertEqual(reply.outcome, .saved)
    let after = try await reopened.snapshot()
    XCTAssertEqual(Set(after.talks.map(\.id)), [accepted.id, pending.id])
  }

  private func stopAfterCommit(_ library: isolated Library, since cutoff: Date, through end: Date) async throws {
    let plan = try await library.prepareWatchCut(.since(cutoff), through: end)
    try library.vault.transaction { _ = try library.eraseWatchInbox(inbox, since: cutoff, plan: plan) }
  }

  func testRestartCompletesOnlyCommittedDirectoryCleanupAndPreservesBothOutsideIntervals() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let data = Data(repeating: 14, count: WristTransfer.maxBlock) + Data(repeating: 28, count: WristTransfer.maxBlock)
    let memo = try create(data)
    let url = try await stage(memo, for: service)
    let before = try create(data, at: now.addingTimeInterval(-10))
    let untouched = try await stage(before, for: service)
    try await stopAfterCommit(service, since: now.addingTimeInterval(0.25), through: now.addingTimeInterval(0.625))
    XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    XCTAssertFalse(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    let recovered = try Library(vault: vault, watchInbox: inbox)
    XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    XCTAssertTrue(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    XCTAssertTrue(FileManager.default.fileExists(atPath: untouched.path))
    let book = try await recovered.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    let audio = try await joined(talk, in: recovered)
    XCTAssertEqual(audio, data.prefix(WristTransfer.maxBlock / 4) + data.dropFirst(WristTransfer.maxBlock * 5 / 8))
    XCTAssertEqual(talk.lines.map(\.start), [now, now.addingTimeInterval(0.625)])
    XCTAssertEqual(talk.lines.map(\.duration), [0.25, 1.375])
    let reply = try await receive(memo, in: recovered)
    XCTAssertEqual(reply.outcome, .removed)
    XCTAssertTrue(FileManager.default.fileExists(atPath: outbox.file(memo.id).path))
  }
}

extension WatchTransferTests {
  func testEmptyManualResultDoesNotEnlargeRecentDeletionToTheEntireSilentBlock() async throws {
    try await checkUnrecognizedManualResult("")
  }

  func testPunctuationDoesNotEnlargeRecentDeletionToTheEntireSilentBlock() async throws {
    try await checkUnrecognizedManualResult(" 。…\n?! ")
  }

  func testEarlierPunctuationOnlyMemoRetainsUnaffectedAudioWithoutReopeningConsent() async throws {
    let speech = WatchSpeechFixture()
    speech.silent = true
    let service = try Library(vault: vault) { speech }
    let bytes = Data(repeating: 37, count: WristTransfer.maxBlock * 30)
    let memo = try create(bytes)
    _ = try await receive(memo, in: service)
    try await drain(service)
    let key = "talk/\(memo.id)"
    var old = try vault.require(Conversation.self, key)
    XCTAssertEqual(old.lines.map(\.cluster), [WatchRecording.preserved])
    old.lines[0].manual = true
    old.lines[0].text = "…。"
    try vault.put(old, key)
    let cold = try Library(vault: vault) { speech }
    let cleanup = try await cold.storageCleanupPreview(capturing: false)
    XCTAssertTrue(cleanup.ids.isEmpty)
    let plan = try await cold.storageCloudPlan()
    XCTAssertTrue(plan.audio.isEmpty)
    XCTAssertTrue(plan.text.records.isEmpty)
    try await cold.erase(.since(memo.start.addingTimeInterval(29)))
    let reopened = try Library(vault: vault) { speech }
    try await drain(reopened)
    let result = try vault.require(Conversation.self, key)
    XCTAssertEqual(result.lines.map(\.duration), [29])
    XCTAssertTrue(result.transcript.isEmpty)
    XCTAssertEqual(speech.heard, 0)
    let remaining = try await joined(result, in: reopened)
    XCTAssertEqual(remaining, bytes.prefix(29 * WristTransfer.maxBlock))
    var edited = old.lines[0]
    edited.textCorrection = "不。"
    let cut = memo.start.addingTimeInterval(29)..<Date()
    XCTAssertTrue(try WatchAudioSlice.retaining(edited, outside: cut, at: Date(), days: 7).isEmpty)
    edited.text = "别。"
    edited.textCorrection = "…"
    XCTAssertTrue(try WatchAudioSlice.retaining(edited, outside: cut, at: Date(), days: 7).isEmpty)
  }

  func testOneWordOneNumberOrNegationStillCountsAsACompleteAnswer() async throws {
    let speech = WatchSpeechFixture()
    let service = try Library(vault: vault) { speech }
    let audio = PCM([0.001, -0.001])
    let line = SpokenLine(id: UUID(), start: Date(), duration: 2 / Double(PCM.rate), cluster: WatchRecording.preserved)
    for reply in ["嗯。", "不", "No.", "4", "é", "行不行？"] {
      speech.transcript = " \n\(reply)  "
      let text = try await service.cloudSpeechLocalText(audio, for: line)
      XCTAssertEqual(text, reply)
    }
  }

  private func checkUnrecognizedManualResult(_ transcript: String) async throws {
    let speech = WatchSpeechFixture()
    speech.silent = true
    speech.transcript = transcript
    let service = try Library(vault: vault) { speech }
    let data = Data(repeating: 11, count: WristTransfer.maxBlock * 29) +
      Data(repeating: 22, count: WristTransfer.maxBlock)
    let memo = try create(data)
    _ = try await receive(memo, in: service)
    try await drain(service)
    let key = "talk/\(memo.id)"
    let raw = try vault.require(Conversation.self, key)
    try await service.requestText(talk: memo.id, selected: Set(raw.lines.map(\.id)))
    try await drain(service)
    let empty = try vault.require(Conversation.self, key)
    XCTAssertTrue(try XCTUnwrap(empty.lines.first).failed)
    XCTAssertTrue(empty.transcript.isEmpty)
    XCTAssertEqual(speech.heard, 30 * PCM.rate)
    try await service.erase(.since(memo.start.addingTimeInterval(29)))
    let reopened = try Library(vault: vault) { speech }
    try await drain(reopened)
    let kept = try vault.require(Conversation.self, key)
    XCTAssertEqual(kept.lines.map(\.duration), [29])
    XCTAssertTrue(kept.transcript.isEmpty)
    XCTAssertEqual(speech.heard, 30 * PCM.rate, "Cropping must not retry recognition")
    let playable = try await joined(kept, in: reopened)
    XCTAssertEqual(playable, data.prefix(WristTransfer.maxBlock * 29))
    XCTAssertFalse(try vault.keys("audio/").contains(try XCTUnwrap(empty.lines.first).audioKey))
  }

  func testForgetAfterCutDoesNotSendASpeakerCorrectionForPublishedManualText() async throws {
    try enableFixtureService(vault)
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let speech = WatchSpeechFixture()
    let service = try Library(vault: vault) { speech }
    let memo = try create(Data(repeating: 11, count: 20 * WristTransfer.maxBlock))
    _ = try await receive(memo, in: service)
    let key = "talk/\(memo.id)"
    let raw = try vault.require(Conversation.self, key)
    try await service.requestText(talk: memo.id, selected: Set(raw.lines.map(\.id)))
    try await drain(service)
    let talk = try vault.require(Conversation.self, key)
    XCTAssertTrue(talk.admitted)
    XCTAssertEqual(talk.transcript.map(\.me), [true, true])
    let rows = try await service.uploadBatch(for: link)
    XCTAssertEqual(rows.count, 2)
    try await service.receive(["accepted": .int(2), "duplicates": .int(0), "rejected": .array([])],
                              batch: rows, binding: link)
    try await service.erase(.since(talk.lines[0].end))
    try await service.forgetVoice()
    let reopened = try Library(vault: vault)
    let kept = try vault.require(Conversation.self, key)
    XCTAssertFalse(kept.admitted)
    XCTAssertEqual(kept.transcript.map(\.matched), [false])
    XCTAssertEqual(kept.transcript.map(\.me), [true])
    let edits = try await reopened.uploadBatch(for: link)
    XCTAssertTrue(edits.isEmpty)
  }

  func testIdenticalWatchCutBeforeAndAfterReceiptKeepsBothSidesToTheSample() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let data = Data(repeating: 19, count: WristTransfer.maxBlock) + Data(repeating: 37, count: WristTransfer.maxBlock)
    let committed = try create(data)
    _ = try await receive(committed, in: service)
    let waiting = try create(data)
    _ = try await stage(waiting, for: service)
    let start = now.addingTimeInterval(0.25)
    let end = now.addingTimeInterval(1.125)
    let result = try await service.erase(.since(start), through: end)
    XCTAssertEqual(result, .complete)
    let reopened = try Library(vault: vault, watchInbox: inbox)
    let expected = data.prefix(WristTransfer.maxBlock / 4) + data.suffix(WristTransfer.maxBlock * 7 / 8)
    for id in [committed.id, waiting.id] {
      let talk = try vault.require(Conversation.self, "talk/\(id)")
      XCTAssertEqual(talk.lines.map(\.start), [now, end])
      let audio = try await joined(talk, in: reopened)
      XCTAssertEqual(audio, Data(expected))
      XCTAssertEqual(talk.lines.map(\.duration), [0.25, 0.875])
    }
  }

  func testRangeCutInSavedRawBlockKeepsOnlyEarlierSamplesAndExistingConsent() async throws {
    for selected in [false, true] {
      let service = try Library(vault: vault, watchInbox: inbox)
      let source = Data(repeating: 41, count: 32 * WristTransfer.maxBlock)
      let memo = try create(source)
      let first = try await receive(memo, in: service)
      let rows = try vault.require(Conversation.self, "talk/\(memo.id)")
      let pending = try XCTUnwrap(rows.lines.last)
      if selected { try await service.requestText(talk: memo.id, selected: [pending.id]) }
      // A duplicate .ready must be reclaimed without staging the prefix twice.
      let duplicate = try await stage(memo, for: service)
      try await service.erase(.since(now.addingTimeInterval(30.25)))
      XCTAssertFalse(FileManager.default.fileExists(atPath: duplicate.path))
      XCTAssertTrue(try vault.keys("watch/removed/").isEmpty)
      XCTAssertNil(try vault.load(PCM.self, pending.audioKey))
      let engine = WatchSpeechFixture()
      let resumed = try Library(vault: vault, watchInbox: inbox) { engine }
      let paused = try await resumed.snapshot()
      let talk = try XCTUnwrap(paused.talks.first)
      XCTAssertEqual(paused.talks.count, 1)
      XCTAssertEqual(talk.lines.map(\.duration), [30, 0.25])
      XCTAssertEqual(talk.lines.map(\.manual), [false, selected])
      let audio = try await joined(talk, in: resumed)
      XCTAssertEqual(audio, source.prefix(30 * WristTransfer.maxBlock + WristTransfer.maxBlock / 4))
      try await drain(resumed)
      let retry = try await receive(memo, in: resumed)
      XCTAssertEqual(retry, first)
      XCTAssertTrue(try outbox.receive(retry))
      let done = try await resumed.snapshot()
      XCTAssertEqual(done.talks.count, 1)
      XCTAssertEqual(done.talks.first?.transcript.count, selected ? 1 : 0)
      XCTAssertEqual(engine.heard, selected ? PCM.rate / 4 : 0)
      try await resumed.erase(.conversation(talk.id))
      XCTAssertTrue(try vault.keys("audio/").isEmpty)
    }
  }

  func testUnreadableOverlappingPrefixAbortsWithoutDeletingOtherRecords() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let pcm = Data(repeating: 17, count: 2 * WristTransfer.maxBlock)
    let saved = try create(pcm)
    _ = try await receive(saved, in: service)
    let broken = try create(pcm)
    let url = try await stage(broken, for: service)
    try Data([0, 1]).write(to: url.appending(path: "voice.sealed"))
    do { try await service.erase(.since(now.addingTimeInterval(1))); XCTFail("Cannot verify the needed prefix") }
    catch WristTransfer.Failure.damaged {}
    let reopened = try Library(vault: vault, watchInbox: inbox)
    let original = try await reopened.snapshot()
    let prior = try XCTUnwrap(original.talks.first)
    XCTAssertEqual(prior.id, saved.id)
    let bytes = try await joined(prior, in: reopened)
    XCTAssertEqual(bytes, pcm)
    XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    XCTAssertTrue(try vault.keys("watch/removed/").isEmpty)
    // A cut that covers the entire locally staged recording can erase even
    // a broken body once its authenticated identity and interval are known.
    try await reopened.erase(.since(now.addingTimeInterval(-1)))
    let replay = try await receive(broken, in: reopened)
    XCTAssertEqual(replay.outcome, .removed)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
  }

  func testDeletionPreviewIncludesUnpublishedWatchFilesWithoutChangingThem() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let empty = await service.hasLocalWatchRecordings()
    XCTAssertFalse(empty)
    XCTAssertTrue(try vault.keys("watch/").isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: inbox.root.path))
    let memo = try create(Data(repeating: 17, count: WristTransfer.maxBlock))
    let staged = try await stage(memo, for: service)
    let arrived = await service.hasLocalWatchRecordings()
    XCTAssertTrue(arrived)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    let draft = staged.deletingPathExtension().appendingPathExtension("incoming")
    try FileManager.default.moveItem(at: staged, to: draft)
    let interrupted = await service.hasLocalWatchRecordings()
    XCTAssertTrue(interrupted)
    XCTAssertTrue(FileManager.default.fileExists(atPath: draft.path))
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    let recovered = try XCTUnwrap(inbox.readyFiles().first)
    _ = try await inbox.receive(recovered, in: service)
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    let saved = await service.hasLocalWatchRecordings()
    XCTAssertTrue(saved)
  }

  func testPhoneDeletionWithoutAWatchOrInboxNeverCreatesARecipient() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    try vault.put(Take(session: UUID(), run: UUID(), start: now,
                       audio: PCM(bytes: Data(repeating: 9, count: WristTransfer.maxBlock))), "take/phone")
    try await service.erase(.since(now.addingTimeInterval(-1)))
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    XCTAssertTrue(try vault.keys("watch/").isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: inbox.root.path))
  }
}

extension WatchTransferTests {
  /// One watch second at a time, including deliberately short packets which
  /// straddle the phone's 30 s cuts. No audio hardware or live pairing.
  private func stream(seconds: Int, at start: Date, framesPerPacket: Int = PCM.rate) throws -> WristManifest {
    let draft = try WristDraft(box: outbox, start: start, recipient: nil)
    let count = PCM.rate * seconds
    for offset in stride(from: 0, to: count, by: framesPerPacket) {
      let length = min(count - offset, framesPerPacket)
      try autoreleasepool {
        try draft.append(Data(repeating: UInt8((offset / framesPerPacket) % 241 + 1), count: 2 * length))
      }
    }
    return try XCTUnwrap(draft.finish(interrupted: false))
  }

  private func interrupt(_ memo: WristManifest, service: Library, after rows: Int) async throws -> (URL, [UUID]) {
    let url = try await stage(memo, for: service)
    var transfer = try WatchImport(memo, file: url.appending(path: "voice.sealed"), in: vault, protecting: [])
    defer { transfer.close() }
    for _ in 0..<rows { XCTAssertTrue(try transfer.appendNext(in: vault)) }
    XCTAssertEqual(try vault.keys("audio/").count, rows)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    XCTAssertNil(try vault.load(Data.self, "watch/received/\(memo.id)"))
    return (url, transfer.talk.lines.map(\.id))
  }

  func testInterruptedImportResumesInsideUnevenPacketAndRebuildsMissingProvisionalAudio() async throws {
    for missing in [false, true] {
      let memo = try stream(seconds: 63, at: now, framesPerPacket: 12_731)
      let service = try Library(vault: vault, watchInbox: inbox)
      let (url, first) = try await interrupt(memo, service: service, after: 1)
      let saved = try vault.require(WatchImport.Progress.self, WatchImport.progressKey)
      XCTAssertLessThan(saved.cursor.frames, PCM.rate * 30)
      XCTAssertEqual(saved.rows, 1)
      let key = "audio/\(first[0])"
      if missing { try vault.remove(key) }
      var db: OpaquePointer?
      XCTAssertEqual(sqlite3_open(database.path, &db), SQLITE_OK)
      defer { sqlite3_close(db) }
      if !missing {
        let condition = """
          CREATE TRIGGER no_rewrite BEFORE UPDATE ON vault WHEN NEW.id = '\(key)'
          BEGIN SELECT RAISE(ABORT, 'must resume'); END;
          """
        XCTAssertEqual(sqlite3_exec(db, condition, nil, nil, nil), SQLITE_OK)
      }
      let restarted = try Library(vault: vault, watchInbox: inbox)
      let ack = try await inbox.receive(url, in: restarted)
      XCTAssertEqual(ack, memo.receipt(.saved))
      XCTAssertTrue(try vault.keys(WatchImport.progressKey).isEmpty)
      let talk = try vault.require(Conversation.self, "talk/\(memo.id)")
      XCTAssertEqual(talk.lines.first?.id, first.first)
      XCTAssertEqual(talk.lines.map(\.duration), [30, 30, 3])
      var source = Data()
      try memo.read(outbox.file(memo.id)) { source.append($0) }
      let restored = try await joined(talk, in: restarted)
      XCTAssertEqual(restored, source)
      XCTAssertTrue(try outbox.receive(ack))
      try await restarted.erase(.conversation(memo.id))
      if !missing { XCTAssertEqual(sqlite3_exec(db, "DROP TRIGGER no_rewrite", nil, nil, nil), SQLITE_OK) }
    }
  }

  func testRestartThenRecentEraseDoesNotReviveStagedRows() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let memo = try stream(seconds: 70, at: now, framesPerPacket: 14_999)
    let (_, ids) = try await interrupt(memo, service: service, after: 2)
    let resumed = try Library(vault: vault, watchInbox: inbox)
    let cutoff = now.addingTimeInterval(12.75)
    _ = try await resumed.erase(.since(cutoff), through: now.addingTimeInterval(90))
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    XCTAssertTrue(try vault.keys(WatchImport.pendingKey).isEmpty)
    XCTAssertTrue(try vault.keys(WatchImport.progressKey).isEmpty)
    for id in ids { XCTAssertNil(try vault.load(PCM.self, "audio/\(id)")) }
    let kept = try vault.require(Conversation.self, "talk/\(memo.id)")
    XCTAssertEqual(kept.lines.count, 1)
    XCTAssertEqual(kept.end, cutoff)
    let replay = try await receive(memo, in: resumed)
    XCTAssertEqual(replay, memo.receipt(.removed))
    XCTAssertEqual(try vault.keys("audio/").count, 1)
  }

  func testContiguousWatchFilesNeverCombineNineteenAndOneSecondIntoAdmission() async throws {
    try vault.put([Float(1), 0], "owner")
    let service = try Library(vault: vault) { WatchSpeechFixture() }
    let first = try stream(seconds: 19, at: now)
    let next = try stream(seconds: 1, at: now.addingTimeInterval(19))
    _ = try await receive(next, in: service)
    _ = try await receive(first, in: service)
    try await drain(service)
    let book = try await service.snapshot()
    XCTAssertEqual(book.talks.map(\.id), [next.id, first.id])
    XCTAssertTrue(book.talks.allSatisfy { !$0.admitted && $0.transcript.isEmpty })
    XCTAssertNotEqual(book.talks[0].session, book.talks[1].session)
  }

  func testReverseDeliveryOfAHalfHourAndTailPreservesEveryChunkAndIndependentReceipt() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let first = try stream(seconds: 1800, at: now.addingTimeInterval(-1800))
    let last = try create(Data(repeating: 17, count: 2 * 739), at: now)
    let tail = try await receive(last, in: service)
    let saved = try await receive(first, in: service)
    let duplicate = try await receive(first, in: service)
    XCTAssertEqual(saved, duplicate)
    XCTAssertEqual(saved, first.receipt(.saved))
    XCTAssertEqual(tail, last.receipt(.saved))
    let book = try await service.snapshot()
    XCTAssertEqual(book.talks.map(\.id), [last.id, first.id])
    let long = try XCTUnwrap(book.talks.last)
    XCTAssertEqual(long.lines.count, 60)
    XCTAssertEqual(long.end, now)
    for (n, line) in long.lines.enumerated() {
      let audio = try await service.audio(line.id)
      XCTAssertEqual(audio.count, 30 * PCM.rate)
      XCTAssertEqual(audio.bytes.first, UInt8((30 * n) % 241 + 1))
      XCTAssertEqual(audio.bytes.last, UInt8((30 * n + 29) % 241 + 1))
    }
    _ = try await service.erase(.conversation(first.id))
    let remaining = try await service.snapshot()
    XCTAssertEqual(remaining.talks.map(\.id), [last.id])
    let samples = try await joined(XCTUnwrap(remaining.talks.first), in: service)
    XCTAssertEqual(samples, Data(repeating: 17, count: 2 * 739))
    XCTAssertTrue(try outbox.receive(saved))
    XCTAssertEqual(try outbox.pending().entries.map(\.id), [last.id])
    XCTAssertTrue(try outbox.receive(tail))
  }
}

#if WRIST_ENDURANCE
extension WatchTransferTests {
  @MainActor func testSixHourPartialCutKeepsPhoneSamplesCapturedWhilePreparingTheWatchFile() async throws {
    let f = try PhoneAudioFixture(self, watchInbox: inbox)
    let start = now.addingTimeInterval(-21600)
    let source = try stream(seconds: 21600, at: start)
    _ = try await stage(source, for: f.library)
    let threshold = start.addingTimeInterval(21000.25)
    f.mic.foreground()
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    let before = try XCTUnwrap(f.mic.activeSession)
    let clock = ContinuousClock.now
    let removing = Task { await f.phone.delete(.since(threshold)) }
    try await f.until { (try? f.vault.keys(WatchCut.prefix).isEmpty) == false }
    let current = try XCTUnwrap(f.mic.activeSession)
    let stillLive = f.audio.running && before != current
    try f.audio.feed(0..<8)
    let snapshot = try await f.library.snapshot()
    let readAt = clock.duration(to: .now)
    let deleted = await removing.value
    let total = clock.duration(to: .now)
    XCTAssertTrue(stillLive)
    XCTAssertFalse(snapshot.talks.contains { $0.id == source.id }, "The partially prepared prefix must remain invisible")
    XCTAssertTrue(deleted)
    XCTAssertTrue(f.audio.running)
    XCTAssertEqual(f.mic.activeSession, current)
    try f.audio.feed(8..<12)
    try await f.until { f.phone.status == .recording }
    let gaps = try f.gaps()
    XCTAssertEqual(gaps.count, 1)
    XCTAssertNotNil(gaps.first?.end)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    let retained = try f.takes()
    XCTAssertEqual(Set(retained.map(\.session)), [current])
    XCTAssertEqual(retained.reduce(0) { $0 + $1.audio.count }, 3 * PCM.rate)
    XCTAssertTrue(retained.allSatisfy { $0.audio.samples.contains { $0 != 0 } })
    let detail = try f.vault.require(Conversation.self, "talk/\(source.id)")
    XCTAssertEqual(detail.end, threshold)
    XCTAssertEqual(detail.lines.count, 701)
    let again = try await receive(source, in: f.library)
    XCTAssertEqual(again.outcome, .removed)
    print("[phone-cut] seconds=21600 localRead=\(readAt) total=\(total) micActive=\(stillLive) gaps=\(gaps.count)")
  }

  func testLegacySixHourImportCanYieldToALocalReadAndContinueAfterRelaunch() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let short = try create(Data(repeating: 31, count: 4000))
    _ = try await receive(short, in: service)
    let book = try await service.snapshot()
    let line = try XCTUnwrap(book.talks.first?.lines.first)
    let long = try stream(seconds: 6 * 3600, at: now.addingTimeInterval(-6 * 3600))
    let staged = try await stage(long, for: service)
    let local = inbox
    let work = Task { try await local.receive(staged, in: service) }
    let deadline = ContinuousClock.now + .seconds(90)
    while ContinuousClock.now < deadline {
      if let step = try vault.load(WatchImport.Progress.self, WatchImport.progressKey), step.rows > 14 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    let read = ContinuousClock.now
    let sample = try await service.audio(line.id)
    let elapsed = read.duration(to: .now)
    XCTAssertEqual(sample.bytes.count, 4000)
    let midway = try XCTUnwrap(vault.load(WatchImport.Progress.self, WatchImport.progressKey))
    XCTAssertTrue((1..<720).contains(midway.rows))
    work.cancel()
    do { _ = try await work.value; XCTFail("The cancelled import must not acknowledge") }
    catch is CancellationError {}
    XCTAssertNil(try vault.load(Data.self, "watch/received/\(long.id)"))
    let resumed = try Library(vault: vault, watchInbox: inbox)
    let done = try await inbox.receive(staged, in: resumed)
    XCTAssertEqual(done, long.receipt(.saved))
    let conversation = try vault.require(Conversation.self, "talk/\(long.id)")
    XCTAssertEqual(conversation.lines.count, 720)
    XCTAssertEqual(conversation.end, now)
    XCTAssertTrue(try vault.keys(WatchImport.progressKey).isEmpty)
    print("[phone-legacy] seconds=21600 checkpoint=\(midway.rows) localRead=\(elapsed) published=\(conversation.lines.count)")
  }

  func testFullDayTransferredInReverseWithOriginalAudioReadBack() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let begin = ContinuousClock.now
    var original = SHA256()
    for second in 0..<1800 { original.update(data: Data(repeating: UInt8(second % 241 + 1), count: WristTransfer.maxBlock)) }
    let checksum = original.finalize()
    var frames = 0
    var ids = [UUID]()
    for part in 1...48 {
      let source = try stream(seconds: 1800, at: now.addingTimeInterval(-Double(1800 * part)))
      let saved = try await receive(source, in: service)
      XCTAssertEqual(saved, source.receipt(.saved))
      let talk = try vault.require(Conversation.self, "talk/\(source.id)")
      XCTAssertEqual(talk.lines.count, 60)
      var copy = SHA256()
      for line in talk.lines {
        let samples = try await service.audio(line.id)
        frames += samples.count
        copy.update(data: samples.bytes)
      }
      XCTAssertEqual(copy.finalize(), checksum)
      XCTAssertTrue(try outbox.receive(saved))
      ids.append(source.id)
    }
    let reopened = try Library(vault: vault, watchInbox: inbox)
    let snapshot = try await reopened.snapshot()
    XCTAssertEqual(snapshot.talks.map(\.id), ids)
    XCTAssertEqual(frames, 86400 * PCM.rate)
    XCTAssertEqual(Set(snapshot.talks.map(\.session)).count, 48)
    XCTAssertEqual(try vault.keys("audio/").count, 2880)
    XCTAssertEqual(try vault.keys("watch/received/").count, 48)
    XCTAssertTrue(try inbox.readyFiles().isEmpty)
    XCTAssertTrue(try outbox.pending().entries.isEmpty)
    print("[phone-24h] files=\(ids.count) frames=\(frames) elapsed=\(begin.duration(to: .now))")
  }
}
#endif

extension WatchTransferTests {
  @MainActor func testRecentRemovalStopsAtConfirmationEvenIfAnotherSessionArrivesDuringPreparation() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let cutoff = now.addingTimeInterval(-900)
    let plan = try await service.prepareWatchCut(.since(cutoff), through: now)
    let original = PhoneAudioFixture.talk(start: now.addingTimeInterval(-40))
    let later = PhoneAudioFixture.talk(start: now.addingTimeInterval(1))
    for talk in [original, later] {
      try vault.put(talk, talk.key)
      for line in talk.lines { try vault.put(PCM(Array(repeating: 0.25, count: 2 * PCM.rate)), line.audioKey) }
    }
    let old = Take(session: UUID(), run: UUID(), start: now.addingTimeInterval(-2),
                   audio: PCM(Array(repeating: 0.25, count: PCM.rate)))
    let new = Take(session: UUID(), run: UUID(), start: now, audio: PCM(Array(repeating: 0.5, count: PCM.rate)))
    try vault.put(old, "take/before")
    try vault.put(new, "take/after")
    let current = try Library(vault: vault, watchInbox: inbox)
    try await current.commitErasure(.since(cutoff), plan: plan)
    let updated = try Library(vault: vault, watchInbox: inbox)
    let book = try await updated.snapshot()
    XCTAssertEqual(book.talks.map(\.id), [later.id])
    XCTAssertEqual(Set(try vault.keys("audio/")), Set(later.lines.map(\.audioKey)))
    XCTAssertEqual(try vault.keys("take/"), ["take/after"])
    XCTAssertEqual(try vault.load(Take.self, "take/after")?.audio.bytes, new.audio.bytes)
  }

  @MainActor func testInconsistentCursorDoesNotDiscardAValidSealedSource() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let file = try stream(seconds: 62, at: now)
    _ = try await interrupt(file, service: service, after: 1)
    var saved = try vault.require(WatchImport.Progress.self, WatchImport.progressKey)
    saved.cursor.blocks = file.blocks
    try vault.put(saved, WatchImport.progressKey)
    let reopened = try Library(vault: vault, watchInbox: inbox)
    var replies = [WristReceipt]()
    let link = WatchLink(connected: { true }, reply: { replies.append($0) }, configure: { _, _ in })
    try await inbox.drain(in: reopened, link: link) {} invalid: { XCTFail("A bad cursor cannot invalidate the original") }
    XCTAssertEqual(replies, [file.receipt(.saved)])
    let book = try await reopened.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    let recovered = try await joined(talk, in: reopened)
    var expected = Data()
    try file.read(outbox.file(file.id)) { expected.append($0) }
    XCTAssertEqual(recovered, expected)
    XCTAssertEqual(try vault.keys("audio/").count, 3)
  }

  func testLosingCutReservationCleanupIsReportedAfterImportWins() async throws {
    let library = try Library(vault: vault, watchInbox: inbox)
    let memo = try stream(seconds: 63, at: now)
    let waiting = try await stage(memo, for: library)
    let cutoff = memo.start.addingTimeInterval(31.25)
    let plan = try await library.prepareWatchCut(.since(cutoff))
    _ = try await inbox.receive(waiting, in: library)
    try watchTrigger("""
      CREATE TRIGGER no_discard BEFORE DELETE ON vault WHEN OLD.id GLOB 'watch/cutting/*'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    let result = try await library.commitErasure(.since(cutoff), plan: plan)
    XCTAssertEqual(result, .cleanupPending)
    XCTAssertFalse(try vault.keys(WatchCut.prefix).isEmpty)
    try watchTrigger("DROP TRIGGER no_discard")
    let fresh = try Library(vault: vault, watchInbox: inbox)
    let book = try await fresh.snapshot()
    let talk = try XCTUnwrap(book.talks.first)
    XCTAssertEqual(talk.end, cutoff)
    XCTAssertTrue(try vault.keys(WatchCut.prefix).isEmpty)
    XCTAssertEqual(Set(try vault.keys("audio/")), Set(talk.lines.map(\.audioKey)))
  }

  @MainActor func testMissingImportListResumesFromLedgerWithoutDiscardingValidArrivals() async throws {
    try await interruptedDrain(missingList: true)
  }

  @MainActor func testUndecodableCheckpointRebuildsFromSealedSourceWithoutLosingOtherFiles() async throws {
    try await interruptedDrain(missingList: false)
  }

  @MainActor private func interruptedDrain(missingList: Bool) async throws {
    let original = try Library(vault: vault, watchInbox: inbox)
    let first = try stream(seconds: 62, at: now)
    _ = try await interrupt(first, service: original, after: 1)
    let other = try create(Data(repeating: 41, count: 2048))
    _ = try await stage(other, for: original)
    if missingList { try vault.remove(WatchImport.pendingKey) }
    else { try vault.put("unavailable", WatchImport.progressKey) }
    let service = try Library(vault: vault, watchInbox: inbox)
    var outcomes = [WristReceipt]()
    let link = WatchLink(connected: { true }, reply: { outcomes.append($0) }, configure: { _, _ in })
    try await inbox.drain(in: service, link: link) {} invalid: { XCTFail("Both files are good") }
    XCTAssertEqual(Set(outcomes.map(\.id)), [first.id, other.id])
    XCTAssertTrue(outcomes.allSatisfy { $0.outcome == .saved })
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    XCTAssertEqual(try vault.keys("audio/").count, 4)
    XCTAssertTrue(try vault.keys(WatchImport.pendingKey).isEmpty)
    XCTAssertTrue(try vault.keys(WatchImport.progressKey).isEmpty)
    let talk = try vault.require(Conversation.self, "talk/\(first.id)")
    var expected = Data()
    try first.read(outbox.file(first.id)) { expected.append($0) }
    let restored = try await joined(talk, in: service)
    XCTAssertEqual(restored, expected)
  }

  @MainActor func testDamagedImportListCannotRemovePublishedAudioOrDiscardNewSource() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let pcm = Data(repeating: 91, count: 16000)
    let memo = try create(pcm)
    _ = try await receive(memo, in: service)
    let book = try await service.snapshot()
    let line = try XCTUnwrap(book.talks.first?.lines.first)
    try vault.put([line.id], WatchImport.pendingKey)
    let other = try create(Data(repeating: 33, count: 1600))
    let path = try await stage(other, for: service)
    let link = WatchLink(connected: { true }, reply: { _ in XCTFail() }, configure: { _, _ in })
    do {
      try await inbox.drain(in: service, link: link) { XCTFail() } invalid: { XCTFail("Not a damaged incoming recording") }
      XCTFail("Local database needs recovery")
    } catch LocalError.damaged {}
    XCTAssertTrue(FileManager.default.fileExists(atPath: path.appending(path: "voice.sealed").path))
    let playing = try await service.audio(line.id)
    XCTAssertEqual(playing.bytes, pcm)
    try vault.remove(WatchImport.pendingKey)
    let saved = try await inbox.receive(path, in: service)
    XCTAssertEqual(saved, other.receipt(.saved))
  }

  private func purgeRequest(_ date: Date) throws -> (PhoneBinding, PhoneCleanup) {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let cutoff = ISO8601DateFormatter().string(from: date)
    return try (link, PhoneCleanup(["delete_conversations": .array([]), "purge_before": .string(cutoff)]))
  }

  func testRemotePurgeIncludesDeliveredCopiesButNotANewArrivalAtTheSameTime() async throws {
    let (link, cleanup) = try purgeRequest(now.addingTimeInterval(60))
    let service = try Library(vault: vault, watchInbox: inbox)
    let memo = try create(Data(repeating: 7, count: 256))
    _ = try await stage(memo, for: service)
    let duplicate = try await stage(memo, for: service)
    try FileManager.default.moveItem(at: duplicate, to: duplicate.deletingPathExtension().appendingPathExtension("incoming"))
    let later = try create(Data(repeating: 7, count: 256), at: now.addingTimeInterval(65))
    let keep = try await stage(later, for: service)
    try await service.apply(cleanup, binding: link)
    XCTAssertEqual(try inbox.files("ready"), [keep])
    XCTAssertTrue(try inbox.files("incoming").isEmpty)
    let reopened = try Library(vault: Vault(file: database, key: key), watchInbox: inbox)
    let replay = try await receive(memo, in: reopened)
    XCTAssertEqual(replay, memo.receipt(.removed))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    let first = try await inbox.receive(keep, in: reopened)
    XCTAssertEqual(first.outcome, .saved)
    let unrelated = try create(Data(repeating: 7, count: 256), at: memo.start)
    let second = try await receive(unrelated, in: reopened)
    XCTAssertEqual(second.outcome, .saved)
  }

  func testRemotePurgeKeepsOnlySamplesAfterCutoffWhetherStagedOrImported() async throws {
    let (link, cleanup) = try purgeRequest(now)
    let cutoff = try XCTUnwrap(cleanup.cutoff)
    let service = try Library(vault: vault, watchInbox: inbox)
    let kept = Data(repeating: 11, count: 128)
    let bytes = Data(repeating: 9, count: WristTransfer.maxBlock) + kept
    let pending = try create(bytes, at: cutoff.addingTimeInterval(-1))
    let imported = try create(bytes, at: pending.start)
    _ = try await stage(pending, for: service)
    _ = try await receive(imported, in: service)
    try await service.apply(cleanup, binding: link)
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    let book = try await service.snapshot()
    XCTAssertEqual(book.talks.count, 2)
    for talk in book.talks {
      XCTAssertEqual(talk.start.timeIntervalSince(cutoff), 0, accuracy: 0.5 / Double(PCM.rate))
      let after = try await joined(talk, in: service)
      XCTAssertEqual(after, kept)
    }
    XCTAssertEqual(try vault.keys("audio/").count, 2)
    let replay = try await receive(pending, in: service)
    XCTAssertEqual(replay, pending.receipt(.removed))
  }

  func testPurgeCannotMakeAnExpiredManualWatchClipPlayableAgain() async throws {
    let start = Date().addingTimeInterval(-7 * 86_400 - 10)
    let (binding, cleanup) = try purgeRequest(start.addingTimeInterval(25))
    let line = SpokenLine(id: UUID(), start: start, duration: 30, cluster: WatchRecording.pending, manual: true)
    let id = UUID()
    let talk = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: [line])
    let bytes = Data(repeating: 9, count: 30 * WristTransfer.maxBlock)
    try vault.put(PCM(bytes: bytes), line.audioKey)
    try vault.put(talk, talk.key)
    let service = try Library(vault: vault, watchInbox: inbox)
    let staged = try create(bytes, at: start)
    _ = try await stage(staged, for: service)
    try await service.apply(cleanup, binding: binding)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    XCTAssertTrue(try inbox.files("ready").isEmpty)
  }

  func testExpiredResendRetiresOnlyAuthenticatedLocalDuplicatesAndKeepsTheWatchOriginal() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let memo = try create(Data(repeating: 7, count: 512), at: now.addingTimeInterval(-8 * 86_400))
    let broken = try await stage(memo, for: service)
    try FileManager.default.removeItem(at: broken.appending(path: "envelope"))
    let reply = try await receive(memo, in: service)
    XCTAssertEqual(reply.outcome, .expired)
    XCTAssertFalse(try outbox.receive(reply))
    XCTAssertTrue(try outbox.load(memo.id).expired)
    try await service.erase(.since(now))
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    try await service.maintain(at: Date(), retention: 14)
    let saved = try await receive(memo, in: service)
    XCTAssertTrue(try outbox.receive(saved))
  }

  @MainActor func testExpiredInquiryCanResolveAMissingHeaderWithoutResendingAudio() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let recipient = try await service.watchPublicKey()
    let memo = try create(Data(repeating: 7, count: 512), at: now.addingTimeInterval(-8 * 86_400))
    let missing = try await stage(memo, for: service)
    try FileManager.default.removeItem(at: missing.appending(path: "envelope"))
    let due = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
    guard case .inquiry(let bytes) = try outbox.prepare(for: memo.id, recipient: recipient,
                                                       retention: 7, at: due, fileSlot: false)
    else { return XCTFail("Only a receipt inquiry is due") }
    try inbox.stageInquiry(bytes)
    var replies = [WristReceipt]()
    let link = WatchLink(connected: { true }, reply: { replies.append($0) }, configure: { _, _ in })
    try await inbox.drain(in: service, link: link) {} invalid: { XCTFail("The inquiry resolved this delivery") }
    XCTAssertEqual(replies.map(\.outcome), [.expired])
    XCTAssertFalse(try outbox.receive(XCTUnwrap(replies.first)))
    XCTAssertTrue(try outbox.load(memo.id).expired)
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    try await service.erase(.since(now))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  @MainActor func testReceiptInquiryCannotRetireAnotherRecordingWithSameTimeLengthAndSamples() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let recipient = try await service.watchPublicKey()
    let time = now.addingTimeInterval(-8 * 86_400)
    let pcm = Data(repeating: 24, count: 513 * 2)
    let first = try create(pcm, at: time)
    let other = try create(pcm, at: time)
    let folders = try await [stage(first, for: service), stage(other, for: service)]
    for folder in folders { try Data().write(to: folder.appending(path: "envelope")) }
    for (i, memo) in [first, other].enumerated() {
      let due = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
      guard case .inquiry(let bytes) = try outbox.prepare(for: memo.id, recipient: recipient, retention: 7, at: due)
      else { return XCTFail("Expected receipt probe") }
      try inbox.stageInquiry(bytes)
      var replies = [WristReceipt]()
      let link = WatchLink(connected: { true }, reply: { replies.append($0) }, configure: { _, _ in })
      var warned = false
      try await inbox.drain(in: service, link: link) {} invalid: { warned = true }
      XCTAssertEqual(warned, i == 0, "Report only the delivery still unresolved at the end of this pass")
      let query = try WristTransfer.decode(WristInquiry.self, from: bytes)
      XCTAssertEqual(replies, [memo.receipt(.expired, inquiry: query.token, retention: 7)])
      XCTAssertEqual(try inbox.files("ready").map(\.lastPathComponent),
                     folders.dropFirst(i + 1).map(\.lastPathComponent))
      if i == 0 {
        let saved = folders[1].appending(path: "voice.sealed")
        XCTAssertEqual(try Data(contentsOf: saved), try Data(contentsOf: outbox.file(other.id)))
        do { try await service.erase(.since(now)); XCTFail("The other copy remains unidentified") }
        catch WatchInbox.ErasureIssue.unreadableDelivery {}
      }
    }
    try await service.erase(.since(now))
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  func testPartExpiringDuringCutCannotBeRevivedByItsNewStartTime() async throws {
    let start = Date().addingTimeInterval(-7 * 86_400 - 5)
    let checked = start.addingTimeInterval(7 * 86_400 - 5)
    let cutoff = start.addingTimeInterval(25)
    let selection = Erasure.since(.distantPast)
    let bytes = Data(repeating: 16, count: 30 * WristTransfer.maxBlock)
    let id = UUID()
    let line = SpokenLine(id: UUID(), start: start, duration: 30, cluster: WatchRecording.pending, manual: true)
    let talk = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: [line])
    try vault.put(PCM(bytes: bytes), line.audioKey)
    try vault.put(talk, talk.key)
    let service = try Library(vault: vault, watchInbox: inbox)
    let memo = try create(bytes, at: start)
    _ = try await stage(memo, for: service)
    let plan = try await service.prepareWatchCut(selection, through: cutoff, checkedAt: checked)
    XCTAssertNotNil(plan.parts[memo.id])
    try await service.commitErasure(selection, plan: plan)
    XCTAssertTrue(try vault.keys("talk/").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys(WatchCut.prefix).isEmpty)
    XCTAssertTrue(try inbox.files("ready").isEmpty)
  }

  func testStagedPurgeRollsBackBeforeCommitAndResumesCleanupAfterCommit() async throws {
    let (link, cleanup) = try purgeRequest(now.addingTimeInterval(60))
    let service = try Library(vault: vault, watchInbox: inbox)
    let memo = try create(Data(repeating: 13, count: WristTransfer.maxBlock))
    let file = try await stage(memo, for: service)
    let raw = file.appending(path: "voice.sealed")
    let original = try Data(contentsOf: raw)
    try watchTrigger("""
      CREATE TRIGGER block_purge BEFORE INSERT ON vault WHEN NEW.id = 'watch/erasure-cleanup'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    do { try await service.apply(cleanup, binding: link); XCTFail("Do not acknowledge a failed purge") }
    catch LocalError.storage {}
    try watchTrigger("DROP TRIGGER block_purge")
    XCTAssertEqual(try Data(contentsOf: raw), original)
    XCTAssertTrue(try vault.keys("watch/removed/").isEmpty)
    try watchTrigger("""
      CREATE TRIGGER postpone_purge BEFORE DELETE ON vault WHEN OLD.id = 'watch/erasure-cleanup'
      BEGIN SELECT RAISE(ABORT, 'full'); END;
      """)
    do { try await service.apply(cleanup, binding: link); XCTFail("Do not acknowledge unfinished cleanup") }
    catch LocalError.storage {}
    try watchTrigger("DROP TRIGGER postpone_purge")
    XCTAssertFalse(FileManager.default.fileExists(atPath: raw.path))
    XCTAssertFalse(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    let reopened = try Library(vault: Vault(file: database, key: key), watchInbox: inbox)
    try await reopened.apply(cleanup, binding: link)
    XCTAssertTrue(try vault.keys(WatchInbox.cleanupKey).isEmpty)
    let reply = try await receive(memo, in: reopened)
    XCTAssertEqual(reply, memo.receipt(.removed))
  }

  @MainActor func testTruncatedEnvelopeKeepsItsAudioUntilAnAuthenticatedIdenticalResend() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let samples = Data(repeating: 33, count: WristTransfer.maxBlock)
    let first = try create(samples)
    let other = try create(samples)
    let broken = try await stage(first, for: service)
    let second = try await stage(other, for: service)
    try Data().write(to: broken.appending(path: "envelope"))
    try FileManager.default.removeItem(at: second.appending(path: "envelope"))
    let link = WatchLink(connected: { false }, reply: { _ in XCTFail() }, configure: { _, _ in XCTFail() })
    try await inbox.drain(in: service, link: link) { XCTFail() } invalid: {}
    XCTAssertEqual(try inbox.files("ready").count, 2)
    _ = try await stage(first, for: service)
    try await inbox.drain(in: service, link: link) {} invalid: {}
    XCTAssertEqual(try inbox.files("ready"), [second])
    XCTAssertEqual(try vault.keys("talk/").count, 1)
    // An earlier receipt proves that the identifier is real, not that a
    // later delivery carrying that header has the same encrypted body.
    let mixed = try await stage(first, for: service)
    let unknown = try Data(contentsOf: second.appending(path: "voice.sealed"))
    try unknown.write(to: mixed.appending(path: "voice.sealed"))
    try await inbox.drain(in: service, link: link) {} invalid: {}
    XCTAssertEqual(try Data(contentsOf: second.appending(path: "voice.sealed")), unknown)
    _ = try await stage(other, for: service)
    try await inbox.drain(in: service, link: link) {} invalid: {}
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    XCTAssertEqual(try vault.keys("talk/").count, 2)
  }

  func testSuccessfulResendRecoversRecentDeletionAfterLosingTheFirstEnvelope() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let memo = try create(Data(repeating: 17, count: 256))
    let broken = try await stage(memo, for: service)
    try FileManager.default.removeItem(at: broken.appending(path: "envelope"))
    do { try await service.erase(.since(now.addingTimeInterval(-1))); XCTFail("Cannot prove what was delivered") }
    catch WatchInbox.ErasureIssue.unreadableDelivery {}
    let retried = try await receive(memo, in: service)
    XCTAssertEqual(retried, memo.receipt(.saved))
    let reopened = try Library(vault: Vault(file: database, key: key), watchInbox: inbox)
    try await reopened.erase(.since(now.addingTimeInterval(-1)))
    XCTAssertTrue(try inbox.files("ready").isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
  }

  @MainActor func testIncompleteDirectoryDoesNotDelayAnotherRecordingOrItsReceiptInquiry() async throws {
    let service = try Library(vault: vault, watchInbox: inbox)
    let recipient = try await service.watchPublicKey()
    let partial = try create(Data(repeating: 43, count: 512))
    let path = try await stage(partial, for: service)
    let metadata = path.appending(path: "envelope")
    let copy = try Data(contentsOf: metadata)
    try FileManager.default.removeItem(at: metadata)
    let memo = try create(Data(repeating: 16, count: 512))
    _ = try await stage(memo, for: service)
    let due = try XCTUnwrap(outbox.load(memo.id).dispatch.due)
    guard case .inquiry(let data) = try outbox.prepare(for: memo.id, recipient: recipient, retention: 7, at: due)
    else { return XCTFail("Expected inquiry") }
    try inbox.stageInquiry(data)
    var replies = [WristReceipt]()
    var configured = false
    var noted = false
    let link = WatchLink(connected: { true }, reply: { replies.append($0) }, configure: { _, _ in configured = true })
    try await inbox.drain(in: service, link: link) {} invalid: { noted = true }
    XCTAssertEqual(replies, [memo.receipt(.saved), memo.receipt(.saved)])
    XCTAssertTrue(configured && noted)
    XCTAssertTrue(try inbox.files("check").isEmpty)
    XCTAssertTrue(FileManager.default.fileExists(atPath: path.appending(path: "voice.sealed").path))
    try copy.write(to: metadata)
    try await inbox.drain(in: service, link: link) {} invalid: { XCTFail() }
    XCTAssertEqual(replies.last, partial.receipt(.saved))
  }
}

extension WatchTransferTests {
  func testRestartBetweenCutPreparationAndCommitKeepsOriginalFileAndDropsOnlyProvisionalAudio() async throws {
    let stored = Data(repeating: 17, count: WristTransfer.maxBlock)
    let staged = Data(repeating: 57, count: WristTransfer.maxBlock * 63)
    let new = try create(staged)
    let earlier = try create(stored, at: now.addingTimeInterval(-120))
    var waiting: URL!
    do {
      let phone = try Library(vault: vault, watchInbox: inbox)
      _ = try await receive(earlier, in: phone)
      waiting = try await stage(new, for: phone)
      let plan = try await phone.prepareWatchCut(.since(new.start.addingTimeInterval(32)))
      XCTAssertEqual(plan.parts.count, 1)
      XCTAssertEqual(try vault.keys(WatchCut.prefix).count, 1)
      XCTAssertEqual(try vault.keys("audio/").count, 3)
      let visible = try await phone.snapshot()
      XCTAssertEqual(visible.talks.map(\.id), [earlier.id])
    }
    let restarted = try Library(vault: vault, watchInbox: inbox)
    XCTAssertTrue(try vault.keys(WatchCut.prefix).isEmpty)
    XCTAssertEqual(try vault.keys("audio/").count, 1)
    let receipt = try await inbox.receive(waiting, in: restarted)
    XCTAssertEqual(receipt.outcome, .saved)
    let after = try await restarted.snapshot()
    XCTAssertEqual(after.talks.count, 2)
    let original = try await joined(XCTUnwrap(after.talks.first { $0.id == earlier.id }), in: restarted)
    let received = try await joined(XCTUnwrap(after.talks.first { $0.id == new.id }), in: restarted)
    XCTAssertEqual(original, stored)
    XCTAssertEqual(received, staged)
  }

  func testArrivalPublishesWhileCutIsBeingPreparedAndProvisionalCopyIsReleased() async throws {
    let phone = try Library(vault: vault, watchInbox: inbox)
    let bytes = Data(repeating: 24, count: WristTransfer.maxBlock * 67)
    let memo = try create(bytes)
    let waiting = try await stage(memo, for: phone)
    let cutoff = memo.start.addingTimeInterval(31.25)
    let plan = try await phone.prepareWatchCut(.since(cutoff))
    let accepted = try await inbox.receive(waiting, in: phone)
    XCTAssertEqual(accepted.outcome, .saved)
    try await phone.commitErasure(.since(cutoff), plan: plan)
    XCTAssertTrue(try vault.keys(WatchCut.prefix).isEmpty)
    let restarted = try Library(vault: vault, watchInbox: inbox)
    let after = try await restarted.snapshot()
    XCTAssertEqual(after.talks.count, 1)
    let remaining = try XCTUnwrap(after.talks.first)
    XCTAssertEqual(remaining.id, memo.id)
    XCTAssertEqual(Set(try vault.keys("audio/")), Set(remaining.lines.map(\.audioKey)))
    let actual = try await joined(remaining, in: restarted)
    XCTAssertEqual(actual, bytes.prefix((31 * PCM.rate + PCM.rate / 4) * 2))
    let replay = try await receive(memo, in: restarted)
    XCTAssertEqual(replay.outcome, .saved)
    let final = try await restarted.snapshot()
    XCTAssertEqual(final.talks.count, 1)
    let retained = try await joined(XCTUnwrap(final.talks.first), in: restarted)
    XCTAssertEqual(retained, actual)
  }

  func testNewOverlappingArrivalRejectsStaleCutAndBothCanBeRetriedAtomically() async throws {
    let phone = try Library(vault: vault, watchInbox: inbox)
    let bytes = Data(repeating: 41, count: WristTransfer.maxBlock * 19)
    let first = try create(bytes)
    let cutoff = first.start.addingTimeInterval(1.25)
    _ = try await stage(first, for: phone)
    let plan = try await phone.prepareWatchCut(.since(cutoff))
    let second = try create(bytes, at: first.start.addingTimeInterval(-1))
    _ = try await stage(second, for: phone)
    do {
      try await phone.commitErasure(.since(cutoff), plan: plan)
      XCTFail("A later crossing cannot be dropped or truncated without verifying the extra recording")
    } catch LocalError.changed {}
    XCTAssertEqual(try inbox.files("ready").count, 2)
    XCTAssertTrue(try vault.keys(WatchCut.prefix).isEmpty)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    let before = try await phone.snapshot()
    XCTAssertTrue(before.talks.isEmpty)
    try await phone.erase(.since(cutoff))
    let after = try await phone.snapshot()
    XCTAssertEqual(Set(after.talks.map(\.id)), [first.id, second.id])
    for memo in [first, second] {
      let talk = try XCTUnwrap(after.talks.first { $0.id == memo.id })
      let heard = try await joined(talk, in: phone)
      let frames = Int(cutoff.timeIntervalSince(memo.start) * Double(PCM.rate))
      XCTAssertEqual(heard, bytes.prefix(frames * 2))
      let confirmation = try await receive(memo, in: phone)
      XCTAssertEqual(confirmation.outcome, .removed)
    }
  }

  func testLongMiddleCutWithShortPacketsRetainsExactPrefixAndFutureTail() async throws {
    let phone = try Library(vault: vault, watchInbox: inbox)
    let writer = try WristDraft(box: outbox, start: now, recipient: nil)
    var bytes = Data()
    for n in 0..<197 {
      let block = Data(repeating: UInt8(n), count: (PCM.rate / 2 - n % 9) * 2)
      try writer.append(block)
      bytes.append(block)
    }
    let memo = try XCTUnwrap(writer.finish(interrupted: false))
    _ = try await stage(memo, for: phone)
    let from = PCM.rate * 2 + 143, to = PCM.rate * 96 + 37
    let cutoff = memo.start.addingTimeInterval(Double(from) / Double(PCM.rate))
    let end = memo.start.addingTimeInterval(Double(to) / Double(PCM.rate))
    try await phone.erase(.since(cutoff), through: end)
    let after = try await phone.snapshot()
    let talk = try XCTUnwrap(after.talks.first)
    XCTAssertEqual(talk.lines.count, 2)
    let retained = try await joined(talk, in: phone)
    XCTAssertEqual(retained, Data(bytes.prefix(from * 2)) + Data(bytes.dropFirst(to * 2)))
    let replay = try await receive(memo, in: phone)
    XCTAssertEqual(replay.outcome, .removed)
  }
}

extension WatchTransferTests {
  @MainActor func testUnverifiableArrivalAbortsErasureAndResumesRecordingAfterInterruptedPlayback() async throws {
    let talk = PhoneAudioFixture.talk(start: now)
    let f = try PhoneAudioFixture(self, talks: [talk], watchInbox: inbox)
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try await f.until { f.audio.writer != nil }
    f.phone.play(talk.lines[0].id)
    try await f.until { f.phone.playing == talk.lines[0].id }
    let source = try create(Data(repeating: 3, count: WristTransfer.maxBlock))
    let queued = try await stage(source, for: f.library)
    try FileManager.default.removeItem(at: queued.appending(path: "envelope"))
    var issue: String?
    let deleted = await f.phone.delete(.since(now.addingTimeInterval(-60)), onFailure: { issue = $0 })
    XCTAssertFalse(deleted)
    XCTAssertNotNil(issue)
    XCTAssertNil(f.phone.error)
    XCTAssertNil(f.phone.selectedClip)
    XCTAssertTrue(f.audio.running)
    XCTAssertNotNil(f.audio.writer)
    XCTAssertTrue(f.phone.book.talks.contains { $0.id == talk.id })
    XCTAssertTrue(FileManager.default.fileExists(atPath: queued.appending(path: "voice.sealed").path))
    XCTAssertFalse(try f.vault.keys("audio/").isEmpty)
    f.phone.setRecording(false)
    f.phone.play(talk.lines[0].id)
    try await f.until { f.phone.playing == talk.lines[0].id }
    let attempted = await f.phone.delete(.since(now.addingTimeInterval(-60)), onFailure: { _ in })
    XCTAssertFalse(attempted)
    XCTAssertFalse(f.phone.enabled)
    XCTAssertFalse(f.audio.running)
    XCTAssertNil(f.audio.writer)
  }
}
