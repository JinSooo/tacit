import AVFoundation
import CryptoKit
import SQLite3
import XCTest
@testable import Tacit

final class CaptureTests: XCTestCase {
  private var root: URL!
  private var vault: Vault!

  override func setUpWithError() throws {
    root = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    vault = try Vault(file: root.appending(path: "capture.sqlite"), key: SymmetricKey(size: .bits256))
  }

  override func tearDown() async throws {
    let released = { [weak vault] in vault == nil }
    vault = nil
    guard try await waitForAudioTestVault(released) else {
      XCTFail("An audio callback still owns this test vault")
      return
    }
    try FileManager.default.removeItem(at: root)
  }

  private func packet(level: Float) throws -> AVAudioPCMBuffer {
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 12_000))
    buffer.frameLength = buffer.frameCapacity
    let output = try XCTUnwrap(buffer.floatChannelData?[0])
    for i in 0..<12_000 { output[i] = level * sin(Float(i) * 2 * .pi / 96) }
    return buffer
  }

  private func send(_ buffer: AVAudioPCMBuffer, to writer: CaptureWriter, at index: Int) {
    writer.accept(buffer, at: AVAudioTime(sampleTime: Int64(index * 12_000), atRate: 48_000))
  }

  @MainActor private func deliver(_ note: Notification, to mic: Microphone) throws {
    if PhoneAudioEvent.notifications.contains(note.name) { NotificationCenter.default.post(note) }
    else {
      // iOS 27 creates the new context objects internally. Exercise the iOS
      // 18 payload decoder even when that observer isn't installed on this OS.
      XCTAssertEqual(note.name, AVAudioSession.interruptionNotification)
      mic.receive(try XCTUnwrap(PhoneAudioEvent(note)))
    }
  }

  func testFirstSecondIsDurableBeforeStopAndBeforeReportingRecording() throws {
    let saved = expectation(description: "First second committed")
    let vault = try XCTUnwrap(vault)
    let writer = try CaptureWriter(session: UUID(), rate: 48_000, vault: vault) { _, state, committed in
      XCTAssertNotNil(committed)
      XCTAssertEqual(state, .recording)
      XCTAssertEqual(try? vault.keys("take/").count, 1)
      saved.fulfill()
    }
    let sound = try packet(level: 0.05)
    for i in 0..<4 { send(sound, to: writer, at: i) }
    wait(for: [saved], timeout: 1)
    try writer.finish()
    let takes = try vault.keys("take/").map { try vault.require(Take.self, $0) }
    XCTAssertEqual(takes.map(\.audio.count).reduce(0, +), PCM.rate)
  }

  @MainActor func testMediaResetNeedsExplicitResumeEvenAfterForegroundAndReopen() throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    prefs.set(true, forKey: "recordingEnabled")
    let mic = try Microphone(vault: vault, preferences: prefs)
    try RecordingJournal(vault: vault).begin(Date().addingTimeInterval(-5))
    NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
    mic.foreground()
    XCTAssertTrue(mic.status.needsRetry)
    XCTAssertTrue(mic.wanted)
    XCTAssertNil(mic.activeRun)
    let reopened = try Microphone(vault: vault, preferences: prefs)
    reopened.foreground()
    XCTAssertTrue(reopened.status.needsRetry)
    XCTAssertNil(reopened.activeRun)
    reopened.disable()
    XCTAssertFalse(reopened.wanted)
    XCTAssertNotNil(try vault.require([CaptureGap].self, RecordingJournal.gaps).last?.end)
  }

  @MainActor func testStopDuringPermissionSheetRejectsLateGrant() async throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    var answer: CheckedContinuation<Bool, Never>?
    let prompt = expectation(description: "Prompt visible")
    let mic = try Microphone(vault: vault, preferences: prefs) {
      await withCheckedContinuation { answer = $0; prompt.fulfill() }
    }
    mic.enable()
    await fulfillment(of: [prompt], timeout: 1)
    mic.disable()
    answer?.resume(returning: true)
    answer = nil
    await Task.yield()
    XCTAssertFalse(mic.wanted)
    XCTAssertNil(mic.activeRun)
    XCTAssertFalse(prefs.bool(forKey: "recordingEnabled"))
  }

  func testResampleAndSealIncompleteBlockAtStop() throws {
    let session = UUID()
    let saved = expectation(description: "checkpoint written")
    let writer = try CaptureWriter(session: session, rate: 48_000, vault: vault) { _, status, committed in
      XCTAssertEqual(status, .recording)
      if committed != nil { saved.fulfill() }
    }
    let sound = try packet(level: 0.002)
    let zero = try packet(level: 0)
    for i in 0..<11 { send(i == 4 ? zero : sound, to: writer, at: i) }
    try writer.finish()
    wait(for: [saved], timeout: 1)
    let takes = try vault.keys("take/").map { try vault.require(Take.self, $0) }
    XCTAssertEqual(takes.count, 2)
    XCTAssertTrue(takes.allSatisfy { $0.session == session && $0.run == writer.id })
    XCTAssertEqual(takes.map(\.audio.seconds).reduce(0, +), 2.75, accuracy: 0.01)
    XCTAssertEqual(takes.first?.end, takes.last?.start)
    XCTAssertTrue(takes.first?.audio.samples.contains { $0 > 0.001 } == true)
  }

  func testStoppingOrSwitchingRoutesDrainsResamplerExactlyOnce() throws {
    for rate in [8_000, 16_000, 24_000, 44_100, 48_000] {
      let writer = try CaptureWriter(session: UUID(), rate: Double(rate), vault: vault) { _, _, _ in }
      let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1))
      let frames = AVAudioFrameCount(rate / 4)
      let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
      input.frameLength = frames
      let channel = try XCTUnwrap(input.floatChannelData?[0])
      channel.update(repeating: 0.02, count: Int(frames))
      for index in 0..<9 {
        writer.accept(input, at: AVAudioTime(sampleTime: Int64(index) * Int64(frames), atRate: Double(rate)))
      }
      try writer.finish()
      try writer.finish()
      let pieces = try vault.keys("take/").map { try vault.require(Take.self, $0) }.filter { $0.run == writer.id }
      XCTAssertEqual(pieces.map(\.audio.count).reduce(0, +), 36_000, "Device rate \(rate)")
      for (left, right) in zip(pieces, pieces.dropFirst()) {
        XCTAssertEqual(left.end.timeIntervalSince(right.start), 0, accuracy: 0.5 / Double(PCM.rate))
      }
      XCTAssertEqual(try vault.load(Date.self, RecordingJournal.marker), pieces.last?.end)
    }
  }

  func testInvalidFormatRetainsOnlyPrefixAndReportsOneFailure() throws {
    let rejected = expectation(description: "One rejected buffer, no later audio")
    rejected.assertForOverFulfill = true
    let writer = try CaptureWriter(session: UUID(), rate: 48_000, vault: vault) { _, status, checkpoint in
      XCTAssertNil(checkpoint)
      XCTAssertEqual(status, .failed)
      rejected.fulfill()
    }
    let sound = try packet(level: 0.05)
    send(sound, to: writer, at: 0)
    let wrongRate = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1))
    let invalid = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: wrongRate, frameCapacity: 100))
    invalid.frameLength = 100
    for i in 1...160 { send(invalid, to: writer, at: i) }
    send(sound, to: writer, at: 1)
    XCTAssertEqual(try writer.finish(), .lost)
    wait(for: [rejected], timeout: 2)
    XCTAssertEqual(try vault.keys("take/").map { try vault.require(Take.self, $0).audio.count }, [PCM.rate / 4])
  }

  func testShortCallbacksSurviveATransientVaultStall() throws {
    let writer = try CaptureWriter(session: UUID(), rate: 48_000, vault: vault) { _, state, _ in
      XCTAssertEqual(state, .recording)
    }
    let sound = try packet(level: 0.05)
    sound.frameLength = 960
    // A 20 ms callback for each part of a three-second write stall.
    try vault.transaction {
      for i in 0..<150 {
        writer.accept(sound, at: AVAudioTime(sampleTime: Int64(i * 960), atRate: 48_000))
      }
      XCTAssertTrue(writer.acceptsInput)
    }
    XCTAssertNil(try writer.finish())
    let takes = try vault.keys("take/").map { try vault.require(Take.self, $0) }.sorted { $0.start < $1.start }
    XCTAssertEqual(takes.reduce(0) { $0 + $1.audio.count }, 3 * PCM.rate)
    for (left, right) in zip(takes, takes.dropFirst()) { XCTAssertEqual(left.end, right.start) }
  }

  func testBackpressureIsBoundedAndCommitsItsAcceptedPrefixOnce() throws {
    let rejected = expectation(description: "One bounded queue failure")
    rejected.assertForOverFulfill = true
    let writer = try CaptureWriter(session: UUID(), rate: 48_000, vault: vault) { _, status, checkpoint in
      if checkpoint == nil {
        XCTAssertEqual(status, .storage)
        rejected.fulfill()
      }
    }
    let sound = try packet(level: 0.05)
    // Hold the encrypted vault past the first commit without relying on a timer.
    try vault.transaction {
      for i in 0..<500 { send(sound, to: writer, at: i) }
    }
    XCTAssertEqual(try writer.finish(), .storage)
    XCTAssertEqual(try writer.finish(), .storage)
    wait(for: [rejected], timeout: 2)
    let takes = try vault.keys("take/").map { try vault.require(Take.self, $0) }.sorted { $0.start < $1.start }
    XCTAssertFalse(takes.isEmpty)
    XCTAssertLessThan(takes.reduce(0) { $0 + $1.audio.count }, PCM.rate * 14)
    for (a, b) in zip(takes, takes.dropFirst()) { XCTAssertEqual(a.end.timeIntervalSince(b.start), 0, accuracy: 0.0001) }
  }

  func testDeadInputNeverAdvancesDurableMarker() throws {
    let time = Date(timeIntervalSince1970: 1_800_000_000)
    let journal = RecordingJournal(vault: vault)
    try journal.begin(time)
    let silent = expectation(description: "dead input detected")
    let writer = try CaptureWriter(session: UUID(), rate: 48_000, vault: vault) { _, status, committed in
      XCTAssertNil(committed)
      XCTAssertEqual(status, .silent)
      silent.fulfill()
    }
    let zero = try packet(level: 0)
    for i in 0..<21 { send(zero, to: writer, at: i) }
    try writer.finish()
    wait(for: [silent], timeout: 1)
    try journal.stop(.silent, at: time.addingTimeInterval(6))
    XCTAssertTrue(try vault.keys("take/").isEmpty)
    let gaps = try vault.require([CaptureGap].self, "gaps")
    XCTAssertEqual(gaps.first?.start, time)
    XCTAssertNil(gaps.first?.end)
  }

  func testDiscontinuityKeepsOnlyTheVerifiedPrefix() throws {
    let gap = expectation(description: "missing samples detected")
    let writer = try CaptureWriter(session: UUID(), rate: 48_000, vault: vault) { _, status, committed in
      XCTAssertNil(committed)
      XCTAssertEqual(status, .failed)
      gap.fulfill()
    }
    let audio = try packet(level: 0.5)
    for i in [0, 1, 4, 5] { send(audio, to: writer, at: i) }
    try writer.finish()
    wait(for: [gap], timeout: 1)
    let keys = try vault.keys("take/")
    XCTAssertEqual(keys.count, 1)
    XCTAssertEqual(try vault.require(Take.self, XCTUnwrap(keys.first)).audio.seconds, 0.5, accuracy: 0.01)
  }

  func testStopBeforeFailureCallbackClosesOnlyTheMissingInterval() throws {
    let journal = RecordingJournal(vault: vault)
    let audio = try packet(level: 0.5)
    for discontinuous in [false, true] {
      try journal.begin(Date())
      // Do not deliver the retry callback. Stop owns the writer before the main actor sees it.
      let writer = try CaptureWriter(session: UUID(), rate: 48_000, vault: vault) { _, _, _ in }
      send(audio, to: writer, at: 0)
      send(audio, to: writer, at: discontinuous ? 3 : 1)
      let stop = Date().addingTimeInterval(1)
      try journal.stop(nil, at: stop, writer: writer)
      let takes = try vault.keys("take/").map { try vault.require(Take.self, $0) }.filter { $0.run == writer.id }
      XCTAssertEqual(takes.count, 1)
      let take = try XCTUnwrap(takes.first)
      XCTAssertEqual(take.audio.count, discontinuous ? 4_000 : 8_000)
      let gaps = try vault.load([CaptureGap].self, RecordingJournal.gaps) ?? []
      XCTAssertEqual(gaps.count, discontinuous ? 1 : 0)
      if discontinuous {
        XCTAssertEqual(gaps.first?.reason, .lost)
        XCTAssertEqual(gaps.first?.start, take.end)
        XCTAssertEqual(gaps.first?.end, stop)
      }
      XCTAssertNil(try vault.load(Date.self, RecordingJournal.marker))
    }
  }

  @MainActor func testJournalWriteFailureOnReopenKeepsTheLibraryAccessibleAndRetriesTheGap() throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    let start = Date().addingTimeInterval(-30)
    try RecordingJournal(vault: vault).begin(start)
    var db: OpaquePointer?
    XCTAssertEqual(sqlite3_open(root.appending(path: "capture.sqlite").path, &db), SQLITE_OK)
    defer { sqlite3_close(db) }
    XCTAssertEqual(sqlite3_exec(db, """
      CREATE TRIGGER no_space BEFORE INSERT ON vault WHEN NEW.id='gaps'
      BEGIN SELECT RAISE(ABORT, 'fixture: no space'); END
      """, nil, nil, nil), SQLITE_OK)
    let mic = try Microphone(vault: vault, preferences: prefs)
    XCTAssertEqual(mic.status, .storage)
    XCTAssertEqual(try vault.load(Date.self, RecordingJournal.marker), start)
    XCTAssertEqual(sqlite3_exec(db, "DROP TRIGGER no_space", nil, nil, nil), SQLITE_OK)
    mic.foreground()
    let gaps = try vault.require([CaptureGap].self, RecordingJournal.gaps)
    XCTAssertEqual(gaps.map(\.start), [start])
    XCTAssertNotNil(gaps.first?.end)
    XCTAssertNil(try vault.load(Date.self, RecordingJournal.marker))
  }

  @MainActor func testStopWithNoWriterPreservesMarkerLeftByFailedFlush() throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    prefs.set(true, forKey: "recordingEnabled")
    let mic = try Microphone(vault: vault, preferences: prefs)
    let last = Date().addingTimeInterval(-10)
    // A storage error dropped the writer before its final block could commit.
    try RecordingJournal(vault: vault).begin(last)
    mic.disable()
    mic.disable()
    let gaps = try vault.load([CaptureGap].self, RecordingJournal.gaps) ?? []
    XCTAssertEqual(gaps.map(\.start), [last])
    XCTAssertNotNil(gaps.first?.end)
    XCTAssertNil(try vault.load(Date.self, RecordingJournal.marker))
    XCTAssertFalse(mic.wanted)
  }

  func testRetryAfterFailedStopPreservesTheLastDurableTime() throws {
    let journal = RecordingJournal(vault: vault)
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    let session = UUID()
    let clip = PCM([Float](repeating: 0.1, count: PCM.rate))
    try journal.begin(start)
    try journal.append(Take(session: session, run: UUID(), start: start, audio: clip))
    // A failed final write left the old marker behind. Retry without restarting the app.
    let retry = start.addingTimeInterval(12)
    try journal.begin(retry)
    try journal.append(Take(session: session, run: UUID(), start: retry, audio: clip))
    try journal.stop(nil, at: retry.addingTimeInterval(1))
    let gaps = try vault.load([CaptureGap].self, "gaps") ?? []
    XCTAssertEqual(gaps.map(\.start), [start.addingTimeInterval(1)])
    XCTAssertEqual(gaps.first?.end, retry)
    XCTAssertNil(try vault.load(Date.self, "capture"))
  }

  @MainActor func testStopDuringInterruptionWinsOverRoutesResetAndRelaunch() throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    prefs.set(true, forKey: "recordingEnabled")
    let mic = try Microphone(vault: vault, preferences: prefs)
    let phone = Phone()
    phone.connect(try Library(vault: vault), microphone: mic)
    mic.pending = nil  // Inspect the queued block before any speech worker runs.
    let journal = RecordingJournal(vault: vault)
    let start = Date().addingTimeInterval(-5)
    try journal.begin(start)
    let audio = PCM(Array(repeating: 0.125, count: PCM.rate))
    try journal.append(Take(session: UUID(), run: UUID(), start: start, audio: audio))
    let center = NotificationCenter.default
    for _ in 0..<2 {
      try deliver(Notification(name: AVAudioSession.interruptionNotification,
                               userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]), to: mic)
    }
    XCTAssertEqual(mic.status, .interrupted)
    XCTAssertTrue(mic.wanted)
    XCTAssertTrue(phone.canStopRecording)
    phone.setRecording(false)
    XCTAssertFalse(phone.canStopRecording)
    try deliver(Notification(name: AVAudioSession.interruptionNotification,
                             userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue]), to: mic)
    for reason in [AVAudioSession.RouteChangeReason.newDeviceAvailable, .oldDeviceUnavailable, .noSuitableRouteForCategory] {
      center.post(name: AVAudioSession.routeChangeNotification, object: nil,
                  userInfo: [AVAudioSessionRouteChangeReasonKey: reason.rawValue])
    }
    center.post(name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
    mic.foreground()
    XCTAssertNil(mic.activeRun)
    XCTAssertFalse(mic.wanted)
    let reopened = try Microphone(vault: vault, preferences: prefs)
    XCTAssertFalse(reopened.wanted)
    let gaps = try vault.require([CaptureGap].self, RecordingJournal.gaps)
    XCTAssertEqual(gaps.map(\.start), [start.addingTimeInterval(1)])
    XCTAssertNotNil(gaps.first?.end)
    XCTAssertEqual(try vault.keys("take/").count, 1)
    XCTAssertNil(try vault.load(Date.self, RecordingJournal.marker))
  }

  @MainActor func testReopeningStoppedRecorderClosesAnInterruptedShutdownOnce() throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    // A process can exit after Stop has cleared the preference but before the
    // capture journal has closed. This must not remain an ongoing outage.
    let last = Date().addingTimeInterval(-120)
    try RecordingJournal(vault: vault).begin(last)
    prefs.set(false, forKey: "recordingEnabled")
    let reopened = try Microphone(vault: vault, preferences: prefs)
    XCTAssertFalse(reopened.wanted)
    let gaps = try vault.require([CaptureGap].self, RecordingJournal.gaps)
    XCTAssertEqual(gaps.map(\.start), [last])
    XCTAssertNotNil(gaps.first?.end)
    let next = try Microphone(vault: vault, preferences: prefs)
    XCTAssertFalse(next.wanted)
    XCTAssertEqual(try vault.require([CaptureGap].self, RecordingJournal.gaps), gaps)
    XCTAssertNil(try vault.load(Date.self, RecordingJournal.marker))
  }

  @MainActor func testImmediateStopCancelsQueuedStartAndPlayback() async throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    var prompts = 0
    let mic = try Microphone(vault: vault, preferences: prefs) {
      prompts += 1
      return false
    }
    let phone = Phone()
    phone.connect(try Library(vault: vault), microphone: mic)
    phone.setRecording(true)
    XCTAssertTrue(phone.canStopRecording)
    mic.foreground()
    XCTAssertEqual(phone.status, .starting)
    XCTAssertFalse(prefs.bool(forKey: "recordingEnabled"))
    // A missing clip would raise an error if this request survived Stop.
    phone.play(UUID())
    phone.setRecording(false)
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertEqual(prompts, 0)
    XCTAssertFalse(phone.canStopRecording)
    XCTAssertFalse(prefs.bool(forKey: "recordingEnabled"))
    XCTAssertFalse(mic.wanted)
    XCTAssertNil(mic.activeRun)
    XCTAssertNil(phone.error)
  }

  @MainActor func testRouteLossOrInterruptionInvalidatesPendingPlayback() async throws {
    let suite = "CaptureTests-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    let mic = try Microphone(vault: vault, preferences: prefs)
    let phone = Phone()
    phone.connect(try Library(vault: vault), microphone: mic)
    for (event, key, code) in [
      (AVAudioSession.routeChangeNotification, AVAudioSessionRouteChangeReasonKey,
       AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue),
      (AVAudioSession.interruptionNotification, AVAudioSessionInterruptionTypeKey,
       AVAudioSession.InterruptionType.began.rawValue)
    ] {
      phone.play(UUID())
      try deliver(Notification(name: event, userInfo: [key: code]), to: mic)
      try await Task.sleep(for: .milliseconds(100))
      XCTAssertNil(phone.error)
      XCTAssertNil(phone.playing)
    }
  }

  func testMergedLabelsNeverGrantConsent() {
    var talk = Conversation(id: UUID(), session: UUID())
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    for (index, vector) in [[Float(1), 0], [0.4, 0.9165]].enumerated() {
      let seconds = index == 0 ? 19.0 : 2.0
      let name = WorkerLogic.assign(vector: vector, track: .mic, seconds: seconds, speakers: &talk.speakers)
      talk.lines.append(SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(index * 19)),
                                   duration: seconds, cluster: name))
    }
    talk.identify(using: [1, 0])
    XCTAssertTrue(talk.lines.allSatisfy(\.me))
    XCTAssertTrue(talk.lines[0].matched)
    XCTAssertFalse(talk.lines[1].matched)
    XCTAssertFalse(talk.admitted)
    talk.lines[0].text = "周四去看展览。"
    XCTAssertFalse(talk.awaitingText)
  }
}
