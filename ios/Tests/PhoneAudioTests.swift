import AVFoundation
import CryptoKit
import SQLite3
import XCTest
@testable import Tacit

// Revoking the final Swift reference and closing SQLite's WAL/SHM file
// descriptors can happen on different threads. Leave the fixture intact if
// its owner never released it, and let the final close finish before unlinking.
func waitForAudioTestVault(_ released: () -> Bool) async throws -> Bool {
  let deadline = ContinuousClock.now + .seconds(2)
  while !released() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
  guard released() else { return false }
  try await Task.sleep(for: .milliseconds(25))
  return true
}

/// No AVAudioSession activation, system permission request or live input.
@MainActor final class SyntheticPhoneAudio: PhoneAudioDevice {
  var permission = AVAudioApplication.recordPermission.granted
  var permissionDecision: (() async -> Bool)?
  var playingOutLoud = false
  var running = false
  var routeChanged = false
  var input: AVAudioSession.Port? = .builtInMic
  var configurationChanged: (() -> Void)?
  var writer: CaptureWriter?
  var activationFailure: Error?
  var outputFailure: Error?
  var rerouteOnActivation = false
  var activations = 0
  var outputs: [Data] = []
  var accessoryOutputs: [String] = []
  var afterPlaybackActivation: [String]?
  func prepareOutput() throws {
    if let changed = afterPlaybackActivation { accessoryOutputs = changed }
  }
  var completions: [@MainActor @Sendable () -> Void] = []
  var rate = 48_000

  func prepareInput() throws -> Double {
    activations += 1
    XCTAssertNil(writer, "Two live inputs")
    XCTAssertFalse(running, "Input opened during playback")
    if let activationFailure { throw activationFailure }
    playingOutLoud = rerouteOnActivation
    return Double(rate)
  }

  func startInput(_ writer: CaptureWriter) throws {
    self.writer = writer
    running = true
  }

  func play(_ audio: PCM, finished: @escaping @MainActor @Sendable () -> Void) throws {
    XCTAssertNil(writer, "Playback leaked into capture")
    if let outputFailure { throw outputFailure }
    outputs.append(audio.bytes)
    completions.append(finished)
    running = true
  }

  func stop() {
    writer = nil
    running = false
    routeChanged = false
  }

  func feed(_ packets: Range<Int>, silent: Bool = false, origin: Date? = nil) throws {
    let writer = try XCTUnwrap(writer)
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1))
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate / 4)))
    buffer.frameLength = buffer.frameCapacity
    let data = try XCTUnwrap(buffer.floatChannelData?[0])
    for i in 0..<Int(buffer.frameLength) { data[i] = silent ? 0 : 0.125 * sin(Float(i) * 2 * .pi / 96) }
    for packet in packets {
      let time = AVAudioTime(sampleTime: Int64(packet * rate / 4), atRate: Double(rate))
      let end = origin?.addingTimeInterval(Double(packet + 1) / 4)
      #if compiler(>=6.4)
      if #available(iOS 27, *) {
        writer.accept(AVReadOnlyAudioPCMBuffer(copying: buffer), at: time, endingAt: end)
        continue
      }
      #endif
      writer.accept(buffer, at: time, endingAt: end)
    }
  }
}

@MainActor final class PhoneAudioFixture {
  let folder: URL
  let preferences: UserDefaults
  let vault: Vault
  let audio = SyntheticPhoneAudio()
  let mic: Microphone
  let phone = Phone()
  let library: Library

  init(_ test: XCTestCase, wanted: Bool = true, talks: [Conversation] = [],
       watchInbox: WatchInbox? = nil,
       makeEngine: (() throws -> SpeechEngine)? = nil) throws {
    let scratch = try StorageScratch()
    let root = scratch.url
    folder = root
    let suite = "PhoneAudio-" + UUID().uuidString
    preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
    preferences.set(wanted, forKey: "recordingEnabled")
    vault = try Vault(file: root.appending(path: "audio.sqlite"), key: SymmetricKey(size: .bits256), retaining: scratch)
    test.addTeardownBlock { [weak scratch, weak phone, weak audio] in
      // A weak Vault can be nil before SQLite has closed the shared-memory
      // descriptor. Its directory owner survives until sqlite3_close returns.
      // The weak reference clears when deinit begins. Removing the copied
      // speech models from the fixture directory can still be in progress.
      let closed = try await waitForAudioTestVault {
        scratch == nil && !FileManager.default.fileExists(atPath: root.path)
      }
      UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite)
      guard closed else {
        XCTFail("The test vault did not close and clean up (owner \(scratch != nil), phone \(phone != nil), device \(audio != nil)).")
        return
      }
      XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }
    for talk in talks {
      try vault.put(talk, talk.key)
      for (index, line) in talk.lines.enumerated() where line.hasAudio {
        try vault.put(PCM(Array(repeating: Float(index + 1) / 10, count: PCM.rate)), line.audioKey)
      }
    }
    let offline = SpeechInstaller(directory: root.appending(path: "Models")) { _, _ in
      throw URLError(.notConnectedToInternet)
    }
    library = try Library(vault: vault, watchInbox: watchInbox, installer: offline, makeEngine: makeEngine)
    mic = try Microphone(vault: vault, preferences: preferences, device: audio) { [audio] in
      if let permissionDecision = audio.permissionDecision { return await permissionDecision() }
      return audio.permission == .granted
    }
    phone.connect(library, microphone: mic)
    mic.pending = nil
  }

  static func talk(start: Date = Date().addingTimeInterval(-1500)) -> Conversation {
    let lines = ["周六去看温室里的睡莲吧。", "好，早上九点在南门见。", "我带上那本植物图鉴。"].enumerated().map { index, text in
      SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(index * 4)), duration: 2,
                 cluster: "v\(index % 2)", me: index % 2 == 0, originalText: text)
    }
    return Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true)
  }

  // Commit a completed run through the same analyzer used after a route
  // break. Another session can produce a newer conversation in between.
  func seedRun(session: UUID, secondsAgo: Double) async throws -> Conversation {
    let start = Date().addingTimeInterval(-secondsAgo)
    let take = Take(session: session, run: UUID(), start: start, audio: PCM(Array(repeating: 0.125, count: PCM.rate)))
    let journal = RecordingJournal(vault: vault)
    try journal.begin(start)
    try journal.append(take)
    try journal.stop(nil, at: take.end)
    let advanced = try await library.step(activeRun: nil)
    XCTAssertTrue(advanced)
    await phone.refresh()
    return try XCTUnwrap(phone.book.talks.first { $0.session == session && $0.start == start })
  }

  func takes() throws -> [Take] { try vault.keys("take/").map { try vault.require(Take.self, $0) } }
  func gaps() throws -> [CaptureGap] { try vault.load([CaptureGap].self, RecordingJournal.gaps) ?? [] }

  // Exercise the real SQLite writer, with a deadline so a main-thread wait
  // fails the test instead of hanging the entire simulator run.
  func holdVault(for test: XCTestCase) async -> DispatchSemaphore {
    let started = test.expectation(description: "unrelated write holds the vault")
    let release = DispatchSemaphore(value: 0)
    DispatchQueue.global(qos: .userInitiated).async { [vault] in
      do {
        try vault.transaction {
          started.fulfill()
          if release.wait(timeout: .now() + 2) != .success { XCTFail("Audio controls waited for the vault on the main actor") }
        }
      } catch { XCTFail("Test transaction failed: \(error)") }
    }
    await test.fulfillment(of: [started], timeout: 3)
    return release
  }

  func simulateFullDisk(_ full: Bool) throws {
    var db: OpaquePointer?
    XCTAssertEqual(sqlite3_open(folder.appending(path: "audio.sqlite").path, &db), SQLITE_OK)
    defer { sqlite3_close(db) }
    // Only the fixture's second connection needs to wait for an outstanding
    // diagnostic commit. SQLITE_BUSY here leaves the previous trigger intact.
    XCTAssertEqual(sqlite3_busy_timeout(db, 2000), SQLITE_OK)
    let insert = """
      CREATE TRIGGER no_space BEFORE INSERT ON vault WHEN NEW.id GLOB 'take/*'
      BEGIN SELECT RAISE(ABORT, 'fixture: disk full'); END
      """
    let result = sqlite3_exec(db, full ? insert : "DROP TRIGGER no_space", nil, nil, nil)
    guard result == SQLITE_OK else {
      XCTFail("Could not change the disk fault fixture (\(result))")
      throw LocalError.storage
    }
  }

  func until(timeout: Duration = .seconds(3), _ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
    let deadline = ContinuousClock.now + timeout
    while !condition() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
    XCTAssertTrue(condition(), file: file, line: line)
  }
}

final class PhoneAudioTests: XCTestCase {
  @MainActor func testQuietPlaybackOnlyLiftsTheOutputCopyAndLeavesNeighboursAlone() async throws {
    let start = Date().addingTimeInterval(-300)
    let samples: [Float] = [0, 0.0003, -0.0004, 0.0001]
    let source = PCM(Array(repeating: samples, count: 2000).flatMap { $0 })
    let clip = SpokenLine(id: UUID(), start: start, duration: 0.5, cluster: SpokenLine.quietReply, originalText: "")
    let next = SpokenLine(id: UUID(), start: start.addingTimeInterval(3), duration: 0.5, cluster: "one")
    let talk = Conversation(id: UUID(), session: UUID(), lines: [clip, next])
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    for line in talk.lines { try f.vault.put(source, line.audioKey) }
    await f.phone.loadLocalRecords()
    for line in talk.lines {
      f.phone.play(line.id)
      try await f.until { f.phone.playing == line.id }
      let output = PCM(bytes: try XCTUnwrap(f.audio.outputs.last))
      XCTAssertEqual(output.count, source.count)
      if line.id == clip.id {
        let peak = output.samples.map(abs).max() ?? 0
        XCTAssertGreaterThan(peak, 0.03)
        XCTAssertLessThanOrEqual(peak, 0.25)
        XCTAssertLessThan(output.samples[2], 0)
        XCTAssertEqual(output.samples[0], 0)
      } else {
        XCTAssertEqual(output.bytes, source.bytes)
      }
      f.audio.completions.last?()
      try await f.until { f.phone.playing == nil }
      let stored = try await f.library.audio(line.id)
      XCTAssertEqual(stored.bytes, source.bytes)
    }
  }

  @MainActor func testUserStopReturnsBeforeTheBusyVaultAndPreservesEveryAcceptedSample() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    let run = try XCTUnwrap(f.mic.activeRun)
    let release = await f.holdVault(for: self)
    try f.audio.feed(0..<12)
    let start = ContinuousClock.now
    f.phone.setRecording(false)
    let latency = ContinuousClock.now - start
    XCTAssertFalse(f.phone.enabled)
    XCTAssertFalse(f.audio.running)
    XCTAssertNil(f.audio.writer)
    XCTAssertEqual(f.mic.activeRun, run)
    XCTAssertTrue(f.phone.recordingBlocksAudioRestore)
    XCTAssertFalse(f.phone.canStopRecording)
    XCTAssertEqual(f.phone.status, .saving)
    f.mic.foreground()
    f.mic.receive(.route(.newDeviceAvailable))
    f.mic.receive(.reset)
    f.mic.tick(at: .now + .seconds(30))
    f.phone.setRecording(true)
    f.phone.resume()
    XCTAssertEqual(f.phone.status, .saving)
    XCTAssertFalse(f.phone.canAcceptWatch)
    XCTAssertTrue(f.phone.recordingBlocksAudioRestore)
    XCTAssertFalse(f.preferences.bool(forKey: "recordingEnabled"))
    release.signal()
    try await f.until { f.mic.activeRun == nil }
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertEqual(try f.takes().reduce(0) { $0 + $1.audio.count }, 3 * PCM.rate)
    XCTAssertNil(try f.vault.load(Date.self, RecordingJournal.marker))
    XCTAssertTrue(try f.gaps().isEmpty)
    XCTAssertEqual(f.audio.activations, 1)
    print("[phone-stop] return=\(latency) frames=\(3 * PCM.rate)")
  }

  @MainActor func testEraseRequestedWhileSavingIncludesLastBufferAndNeverRestartsInput() async throws {
    let f = try PhoneAudioFixture(self)
    let origin = Date().addingTimeInterval(-10)
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    let release = await f.holdVault(for: self)
    try f.audio.feed(0..<9, origin: origin)
    f.phone.setRecording(false)
    let erase = Task { await f.phone.delete(.since(origin.addingTimeInterval(-1))) }
    try await f.until { f.phone.removalInProgress }
    XCTAssertEqual(f.phone.status, .saving)
    release.signal()
    let erased = await erase.value
    XCTAssertTrue(erased)
    f.mic.foreground()
    f.mic.tick(at: .now + .seconds(60))
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertTrue(try f.takes().isEmpty)
    XCTAssertNil(try f.vault.load(Date.self, RecordingJournal.marker))
    let reopened = try Library(vault: f.vault) { SyntheticSpeech() }
    let restored = try await reopened.snapshot()
    XCTAssertTrue(restored.talks.isEmpty)
    XCTAssertTrue(try f.vault.keys("audio/").isEmpty)
  }

  @MainActor func testBusyVaultAtInterruptionCannotFreezeStopOrReopenTheMic() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    let run = try XCTUnwrap(f.mic.activeRun)
    let release = await f.holdVault(for: self)
    try f.audio.feed(0..<10, origin: Date().addingTimeInterval(-4))
    let start = ContinuousClock.now
    f.mic.receive(.interrupted)
    let latency = ContinuousClock.now - start
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(f.mic.activeRun, run)
    XCTAssertEqual(f.phone.status, .interrupted)
    f.mic.receive(.ended(resume: true))
    f.phone.setRecording(false)
    let stopped = Date()
    f.mic.foreground()
    XCTAssertFalse(f.phone.enabled)
    XCTAssertFalse(f.audio.running)
    release.signal()
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertEqual(try f.takes().reduce(0) { $0 + $1.audio.count }, PCM.rate * 5 / 2)
    XCTAssertEqual(try f.gaps().count, 1)
    XCTAssertLessThanOrEqual(try XCTUnwrap(f.gaps().last?.end), stopped)
    print("[phone-interrupt] return=\(latency) frames=\(PCM.rate * 5 / 2)")
  }

  @MainActor func testRecentEraseDuringSaveIncludesClockLeadingTailButNotAnotherRun() async throws {
    for userStop in [true, false] {
      let f = try PhoneAudioFixture(self)
      await f.phone.loadLocalRecords()
      f.mic.foreground()
      let run = try XCTUnwrap(f.mic.activeRun)
      let cutoff = Date()
      let future = Take(session: UUID(), run: UUID(), start: cutoff.addingTimeInterval(0.1),
                        audio: PCM(Array(repeating: 0.1, count: 320)))
      try f.vault.put(future, "take/\(UUID())")
      let release = await f.holdVault(for: self)
      // The sample clock leads the tap slightly. Even the earliest possible
      // second block begins after confirmation, but its input is already ours.
      try f.audio.feed(0..<5, origin: cutoff.addingTimeInterval(-0.7))
      if userStop { f.phone.setRecording(false) }
      else { f.mic.receive(.route(.oldDeviceUnavailable)) }
      XCTAssertEqual(f.mic.activeRun, run)
      let erase = Task { await f.phone.delete(.since(cutoff.addingTimeInterval(-10)), through: cutoff) }
      try await f.until { f.phone.removalInProgress }
      release.signal()
      let erased = await erase.value
      XCTAssertTrue(erased)
      let remaining = try f.takes()
      XCTAssertEqual(remaining.map(\.run), [future.run])
      XCTAssertEqual(remaining.first?.audio.bytes, future.audio.bytes)
      XCTAssertEqual(f.audio.activations, userStop ? 1 : 2)
      XCTAssertEqual(f.audio.running, !userStop)
      f.phone.setRecording(false)
      await f.mic.waitForSave()
    }
  }

  @MainActor func testSavingRetryWithBusyVaultNeverBlocksOrReopensTheMic() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.audio.feed(0..<2)
    try f.simulateFullDisk(true)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .storage)
    try f.simulateFullDisk(false)
    let release = await f.holdVault(for: self)
    let start = ContinuousClock.now
    f.phone.resume()
    let latency = ContinuousClock.now - start
    XCTAssertEqual(f.phone.status, .saving)
    f.mic.foreground()
    f.mic.tick(at: .now + .seconds(120))
    XCTAssertFalse(f.audio.running)
    release.signal()
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertEqual(try f.takes().map(\.audio.count), [PCM.rate / 2])
    XCTAssertNil(try f.vault.load(Date.self, RecordingJournal.marker))
    print("[phone-retry] return=\(latency) frames=\(PCM.rate / 2)")
  }

  @MainActor func testOpeningWhileBusyRechecksStopAndPermissionBeforeBeginningInput() async throws {
    for action in ["continue", "stop", "denied", "reset", "speaker"] {
      let f = try PhoneAudioFixture(self)
      let release = await f.holdVault(for: self)
      let start = ContinuousClock.now
      f.mic.foreground()
      XCTAssertEqual(f.phone.status, .starting)
      XCTAssertFalse(f.audio.running)
      if action == "stop" { f.phone.setRecording(false) }
      if action == "denied" { f.audio.permission = .denied }
      if action == "reset" { f.mic.receive(.reset) }
      if action == "speaker" { f.audio.playingOutLoud = true }
      let latency = ContinuousClock.now - start
      release.signal()
      await f.mic.waitForSave()
      if action == "continue" {
        try await f.until { f.audio.running }
        XCTAssertEqual(f.audio.activations, 1)
        f.phone.setRecording(false)
      } else {
        if action == "denied" { try await f.until { f.phone.status == .denied } }
        if action == "reset" { try await f.until { f.phone.status == .paused } }
        if action == "speaker" { try await f.until { f.phone.status == .speaker } }
        f.mic.tick()
        XCTAssertEqual(f.audio.activations, 0)
        f.phone.setRecording(false)
      }
      await f.mic.waitForSave()
      XCTAssertNil(try f.vault.load(Date.self, RecordingJournal.marker))
      XCTAssertTrue(try f.takes().isEmpty)
      print("[phone-open] action=\(action) return=\(latency)")
    }
  }

  @MainActor func testDelayedPhonePermissionCannotStartInputAfterAnAudioInterruption() async throws {
    for interruption in [PhoneAudioEvent.interrupted, .reset] {
      let f = try PhoneAudioFixture(self, wanted: false)
      var reply: CheckedContinuation<Bool, Never>?
      let returned = expectation(description: "permission reply arrived")
      f.audio.permissionDecision = {
        let granted = await withCheckedContinuation { reply = $0 }
        returned.fulfill()
        return granted
      }
      f.phone.setRecording(true)
      try await f.until { reply != nil }
      f.mic.receive(interruption)
      f.mic.receive(.ended(resume: true))
      reply?.resume(returning: true)
      reply = nil
      await fulfillment(of: [returned], timeout: 2)
      f.mic.foreground()
      XCTAssertEqual(f.phone.status, .off)
      XCTAssertFalse(f.mic.wanted)
      XCTAssertFalse(f.preferences.bool(forKey: "recordingEnabled"))
      XCTAssertEqual(f.audio.activations, 0)
      f.audio.permissionDecision = nil
      f.phone.setRecording(true)
      try await f.until { f.audio.running }
      XCTAssertEqual(f.audio.activations, 1)
      f.phone.setRecording(false)
      await f.mic.waitForSave()
    }
  }

  @MainActor func testStopDuringInterruptionClosesOnlyTheExistingGapEvenIfVaultIsBusy() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.audio.feed(0..<2, origin: Date().addingTimeInterval(-2))
    f.mic.receive(.interrupted)
    await f.mic.waitForSave()
    let release = await f.holdVault(for: self)
    let start = ContinuousClock.now
    f.phone.setRecording(false)
    let stop = Date()
    let latency = ContinuousClock.now - start
    release.signal()
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertEqual(f.audio.activations, 1)
    let gaps = try f.gaps()
    XCTAssertEqual(gaps.count, 1)
    XCTAssertLessThanOrEqual(try XCTUnwrap(gaps.first?.end), stop)
    XCTAssertEqual(try f.takes().map(\.audio.count), [PCM.rate / 2])
    print("[phone-gap] return=\(latency)")
  }

  @MainActor func testRemovalBeforeAnyInputDoesNotBlockControlsBehindTheVault() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    let release = await f.holdVault(for: self)
    let start = ContinuousClock.now
    let erase = Task { await f.phone.delete(.since(Date().addingTimeInterval(-60))) }
    try await f.until { f.phone.removalInProgress }
    let latency = ContinuousClock.now - start
    release.signal()
    let success = await erase.value
    XCTAssertTrue(success)
    XCTAssertFalse(f.phone.removalInProgress)
    XCTAssertEqual(f.audio.activations, 0)
    print("[phone-empty-cut] controls=\(latency)")
  }

  @MainActor func testRetryWhileDeletingDuringSystemInterruptionReturnsToInterruption() async throws {
    let f = try PhoneAudioFixture(self)
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try await f.until { f.audio.running }
    try f.audio.feed(0..<2)
    try f.simulateFullDisk(true)
    f.mic.receive(.interrupted)
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .storage)
    try f.simulateFullDisk(false)
    let removed = await f.phone.delete(.since(Date().addingTimeInterval(-60)))
    XCTAssertTrue(removed)
    XCTAssertEqual(f.phone.status, .interrupted)
    XCTAssertTrue(try f.takes().isEmpty)
    XCTAssertFalse(f.audio.running)
    f.mic.receive(.ended(resume: false))
    XCTAssertEqual(f.phone.status, .paused)
    XCTAssertEqual(f.audio.activations, 1)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
  }

  @MainActor func testPendingPlaybackCannotLeakAfterAnInputDrainLosesItsRouteOrOwner() async throws {
    for action in ["headphones", "silentRouteChange", "stopPlayback", "stopRecording", "interruption"] {
      let f = try PhoneAudioFixture(self)
      f.mic.foreground()
      f.audio.accessoryOutputs = ["headphones"]
      let release = await f.holdVault(for: self)
      try f.audio.feed(0..<2)
      f.mic.replacePlayback()
      let request = Task {
        try await f.mic.play(PCM(Array(repeating: 0.09, count: 1600)), id: UUID())
      }
      try await f.until { f.audio.writer == nil }
      switch action {
      case "headphones":
        f.audio.accessoryOutputs = []
        f.mic.receive(.route(.oldDeviceUnavailable))
      case "silentRouteChange": f.audio.accessoryOutputs = []
      case "stopPlayback": f.phone.stopPlayback()
      case "stopRecording": f.phone.setRecording(false)
      default: f.mic.receive(.interrupted)
      }
      release.signal()
      do {
        try await request.value
        XCTAssertNotEqual(action, "silentRouteChange")
      } catch PlaybackError.outputChanged { XCTAssertEqual(action, "silentRouteChange") }
      await f.mic.waitForSave()
      XCTAssertTrue(f.audio.outputs.isEmpty, action)
      XCTAssertNil(f.phone.playing)
      let shouldResume = action != "stopRecording" && action != "interruption"
      if shouldResume { try await f.until { f.audio.running } }
      XCTAssertEqual(f.audio.running, shouldResume, action)
      XCTAssertEqual(try f.takes().map(\.audio.count), [PCM.rate / 2])
      f.phone.setRecording(false)
      await f.mic.waitForSave()
    }
  }

  #if WRIST_PACED && targetEnvironment(simulator)
  // Exercise the phone's own watchdog and real encrypted vault in wall
  // time. Only the microphone is synthetic. No Watch or network dependency.
  @MainActor func testPacedPhoneCaptureSurvivesABusyVault() async throws {
    let f = try PhoneAudioFixture(self)
    await f.phone.loadLocalRecords()
    let rate = f.audio.rate, slice = rate / 50, packets = 1_802 * 50 + 3
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1))
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(slice)))
    buffer.frameLength = buffer.frameCapacity
    let channel = try XCTUnwrap(buffer.floatChannelData?[0])
    let reference = try PCMResampler(rate: Double(rate))
    var samples = [Float](repeating: 0, count: slice)
    var seed: UInt32 = 41
    var expected = SHA256()
    f.mic.foreground()
    let writer = try XCTUnwrap(f.audio.writer)
    defer { if f.audio.running { f.phone.setRecording(false) } }
    let busy = expectation(description: "competing transaction released")
    let origin = Date(), begin = ContinuousClock.now
    var latest = Duration.zero
    for i in 0..<packets {
      for n in samples.indices {
        seed = seed &* 1_664_525 &+ 1_013_904_223
        samples[n] = Float(Int16(truncatingIfNeeded: seed >> 16)) / 131_072
      }
      expected.update(data: PCM(try reference.convert(samples)).bytes)
      channel.update(from: samples, count: slice)
      let deadline = begin + .milliseconds((i + 1) * 20)
      try await Task.sleep(until: deadline, tolerance: .milliseconds(1), clock: .continuous)
      latest = max(latest, ContinuousClock.now - deadline)
      if i == 10 * 50 {
        DispatchQueue.global(qos: .utility).async { [vault = f.vault] in
          defer { busy.fulfill() }
          do { try vault.transaction { Thread.sleep(forTimeInterval: 2.4) } }
          catch { XCTFail("Competing write failed: \(error)") }
        }
      }
      guard f.audio.writer === writer, writer.acceptsInput else { return XCTFail("Input changed at packet \(i)") }
      let time = AVAudioTime(sampleTime: Int64(i * slice), atRate: Double(rate))
      let end = origin.addingTimeInterval(Double(i + 1) / 50)
      #if compiler(>=6.4)
      if #available(iOS 27, *) {
        writer.accept(AVReadOnlyAudioPCMBuffer(copying: buffer), at: time, endingAt: end)
      } else { writer.accept(buffer, at: time, endingAt: end) }
      #else
      writer.accept(buffer, at: time, endingAt: end)
      #endif
      if (i + 1).isMultiple(of: 50) { f.mic.tick() }
      if (i + 1).isMultiple(of: 3_000) {
        XCTAssertEqual(f.phone.status, .recording)
        print("[phone-paced] minute=\((i + 1) / 3_000) activations=\(f.audio.activations) maxLate=\(latest)")
      }
    }
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    await fulfillment(of: [busy], timeout: 2)
    expected.update(data: PCM(try reference.finish()).bytes)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertTrue(try f.gaps().isEmpty)
    let takes = try f.takes().sorted { $0.start < $1.start }
    var actual = SHA256()
    var frames = 0
    for take in takes {
      XCTAssertEqual(take.run, writer.id)
      XCTAssertEqual(take.start.timeIntervalSince(origin), Double(frames) / Double(PCM.rate), accuracy: 0.5 / Double(PCM.rate))
      actual.update(data: take.audio.bytes)
      frames += take.audio.count
    }
    XCTAssertEqual(frames, packets * PCM.rate / 50)
    XCTAssertEqual(actual.finalize(), expected.finalize())
    XCTAssertGreaterThanOrEqual(ContinuousClock.now - begin, .seconds(1_802))
    print("[phone-paced] frames=\(frames) takes=\(takes.count) elapsed=\(ContinuousClock.now - begin)")
  }
  #endif

  @MainActor func testRecoveredStatusClosesTheSameGapAsTheFirstCommitBeforeTheNextRefresh() async throws {
    let f = try PhoneAudioFixture(self)
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }

    // Don't schedule transcription. A reader must see a consistent status
    // even when background work hasn't delivered a new snapshot yet.
    for _ in 0..<2 {
      f.mic.receive(.interrupted)
      await f.mic.waitForSave()
      await f.phone.refresh()
      let open = try XCTUnwrap(f.phone.book.gaps.last)
      XCTAssertNil(open.end)
      f.mic.receive(.ended(resume: false))
      f.phone.resume()
      XCTAssertEqual(f.phone.status, .starting)
      try await f.until { f.audio.running }
      try f.audio.feed(0..<1, silent: true)
      XCTAssertEqual(f.phone.book.gaps.last, open)
      try f.audio.feed(1..<5)
      try await f.until { f.phone.status == .recording }
      let stored = try f.gaps()
      XCTAssertEqual(stored.last?.id, open.id)
      XCTAssertNotNil(stored.last?.end)
      XCTAssertEqual(f.phone.book.gaps, stored)
      await f.phone.refresh()
      XCTAssertEqual(f.phone.book.gaps, stored)
    }
    f.phone.setRecording(false)
  }

  @MainActor func testInputProgressPermissionAndStopAreIndependentOfLateCommits() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    f.phone.setRecording(true)
    try await f.until { f.audio.writer != nil }
    XCTAssertEqual(f.phone.status, .starting)
    XCTAssertNil(f.phone.recordingProgress)
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    XCTAssertEqual(f.phone.recordingProgress?.end, try f.takes().last?.end)
    XCTAssertEqual(f.phone.recordingProgress?.input, .builtInMic)
    try f.audio.feed(4..<13)
    f.phone.setRecording(false)
    XCTAssertEqual(f.phone.status, .saving)
    XCTAssertNil(f.phone.recordingProgress)
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertNil(f.phone.recordingProgress)
    XCTAssertFalse(f.phone.canStopRecording)
    XCTAssertEqual(try f.takes().map(\.audio.count).reduce(0, +), PCM.rate * 13 / 4)
    XCTAssertTrue(try f.gaps().isEmpty)
    f.audio.permission = .denied
    f.mic.foreground()
    XCTAssertEqual(f.phone.status, .denied)
    f.audio.permission = .granted
    f.mic.foreground()
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertEqual(f.audio.activations, 1)
  }

  @MainActor func testLateCommitRechecksPermissionAndSpeakerBeforeShowingRecording() async throws {
    for issue in [MicrophoneStatus.denied, .speaker] {
      let f = try PhoneAudioFixture(self)
      var transitions = [MicrophoneStatus]()
      let update = f.mic.changed
      f.mic.changed = { status, enabled, id in
        transitions.append(status)
        update?(status, enabled, id)
      }
      f.mic.foreground()
      try f.audio.feed(0..<4)
      if issue == .denied { f.audio.permission = .denied }
      else { f.audio.playingOutLoud = true }
      try await f.until { f.phone.status == issue }
      XCTAssertFalse(transitions.contains(.recording))
      XCTAssertNil(f.phone.recordingProgress)
      XCTAssertNil(f.audio.writer)
      f.phone.setRecording(false)
    }
  }

  @MainActor func testNoResumeAdviceSurvivesRoutesAndForegroundUntilUserResumes() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.audio.feed(0..<2)
    f.mic.receive(.interrupted)
    XCTAssertEqual(f.phone.status, .interrupted)
    XCTAssertNil(f.audio.writer)
    f.mic.receive(.ended(resume: false))
    f.mic.receive(.ended(resume: true))
    f.mic.receive(.route(.newDeviceAvailable))
    f.mic.foreground()
    f.mic.tick(at: .now + .seconds(120))
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .paused)
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertEqual(try f.gaps().count, 1)
    f.phone.resume()
    try await f.until { f.audio.running }
    XCTAssertEqual(f.audio.activations, 2)
    XCTAssertEqual(f.phone.status, .starting)
    try f.audio.feed(0..<1)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    XCTAssertNotNil(try f.gaps().first?.end)
    XCTAssertEqual(Set(try f.takes().map(\.run)).count, 2)
    XCTAssertEqual(Set(try f.takes().map(\.session)).count, 1)
  }

  @MainActor func testLateRequestToRemainPausedAfterForegroundStopsAReactivatedInput() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    f.mic.receive(.interrupted)
    // UIKit can become active before the audio session's recommendation.
    f.mic.foreground()
    await f.mic.waitForSave()
    try await f.until { f.audio.running }
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    f.mic.receive(.ended(resume: false))
    XCTAssertNil(f.audio.writer)
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .paused)
    XCTAssertNil(f.phone.recordingProgress)
    f.mic.foreground()
    f.mic.receive(.ended(resume: true))
    XCTAssertEqual(f.audio.activations, 2)
    XCTAssertFalse(f.audio.running)
    f.phone.setRecording(false)
    // The switch is disabled while a busy vault drains the stop marker.
    await f.mic.waitForSave()
    f.phone.setRecording(true)
    try await f.until { f.audio.writer != nil }
    f.mic.receive(.ended(resume: false))
    XCTAssertNotNil(f.audio.writer, "The old interruption cannot pause a new session")
    f.phone.setRecording(false)
  }

  @MainActor func testStopTimeLimitsTheGapWhenStorageBecomesAvailableLater() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.simulateFullDisk(true)
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .storage }
    f.phone.setRecording(false)
    let stopped = Date()
    try await Task.sleep(for: .milliseconds(80))
    try f.simulateFullDisk(false)
    f.mic.tick(at: .now + .seconds(120))
    await f.mic.waitForSave()
    let gap = try XCTUnwrap(f.gaps().last)
    XCTAssertLessThanOrEqual(try XCTUnwrap(gap.end), stopped)
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertNil(f.audio.writer)
    XCTAssertEqual(try f.takes().map(\.audio.count).reduce(0, +), PCM.rate)
  }

  @MainActor func testInterruptionsWithAdviceCanResumeButNeverReopenAfterUserStop() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    for _ in 0..<2 { f.mic.receive(.interrupted) }
    let note = Notification(name: AVAudioSession.interruptionNotification, userInfo: [
      AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
      AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue
    ])
    f.mic.receive(try XCTUnwrap(PhoneAudioEvent(note)))
    await f.mic.waitForSave()
    try await f.until { f.audio.running }
    XCTAssertEqual(f.audio.activations, 2)
    XCTAssertEqual(f.phone.status, .starting)
    f.mic.receive(.interrupted)
    f.phone.setRecording(false)
    f.mic.receive(.ended(resume: true))
    f.mic.foreground()
    f.mic.tick(at: .now + .seconds(90))
    await f.mic.waitForSave()
    XCTAssertNil(f.audio.writer)
    XCTAssertEqual(f.audio.activations, 2)
    XCTAssertEqual(f.phone.status, .off)
  }

  @MainActor func testResetLostAndDeniedNeverReopenOrClaimRecording() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.audio.feed(0..<2)
    for notice in [AVAudioSession.mediaServicesWereLostNotification, AVAudioSession.mediaServicesWereResetNotification] {
      NotificationCenter.default.post(name: notice, object: nil)
      XCTAssertEqual(f.phone.status, .paused)
      f.mic.foreground()
      XCTAssertNil(f.audio.writer)
    }
    await f.mic.waitForSave()
    XCTAssertEqual(try f.takes().count, 1)
    XCTAssertEqual(try f.gaps().count, 1)
    f.audio.permission = .denied
    f.phone.resume()
    XCTAssertEqual(f.phone.status, .denied)
    XCTAssertEqual(f.audio.activations, 1)
    f.phone.setRecording(false)
    f.audio.permission = .granted
    f.mic.foreground()
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertNil(f.audio.writer)
  }

  @MainActor func testSavingAfterMediaResetMustNotDoubleAsResume() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.audio.feed(0..<2)
    try f.simulateFullDisk(true)
    f.mic.receive(.reset)
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .storage)
    try f.simulateFullDisk(false)
    f.phone.resume()
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .paused)
    XCTAssertNil(f.audio.writer)
    XCTAssertEqual(try f.takes().map(\.audio.count), [PCM.rate / 2])
    f.phone.resume()
    XCTAssertEqual(f.phone.status, .starting)
    try await f.until { f.audio.running }
    XCTAssertNotNil(f.audio.writer)
    f.phone.setRecording(false)
  }

  @MainActor func testStorageRetryAfterUserStopSealsExactlyOnceWithoutReopening() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.audio.feed(0..<2)
    try f.simulateFullDisk(true)
    f.phone.setRecording(false)
    XCTAssertEqual(f.phone.status, .saving)
    XCTAssertNil(f.audio.writer)
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .storage)
    XCTAssertFalse(f.phone.canStopRecording)
    XCTAssertTrue(try f.takes().isEmpty)
    XCTAssertNil(f.audio.writer)
    do { try await f.mic.pauseForRemoval(); XCTFail("Failed audio must block deletion") }
    catch LocalError.storage {}
    f.mic.resumeAfterRemoval()
    try f.simulateFullDisk(false)
    f.mic.tick(at: .now + .seconds(90))
    f.mic.foreground()
    f.mic.tick()
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertNil(f.mic.activeRun)
    XCTAssertEqual(try f.takes().map(\.audio.count), [PCM.rate / 2])
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertNil(try f.vault.load(Date.self, RecordingJournal.marker))
    XCTAssertTrue(try f.gaps().isEmpty)
  }
}

extension PhoneAudioTests {
  @MainActor func testRouteChangesRebuildTheInputOnlyWhenNecessaryAndKeepBothOnsets() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    let first = try XCTUnwrap(f.mic.activeRun)
    try f.audio.feed(0..<2)
    f.mic.receive(.route(.categoryChange))
    f.mic.receive(.route(.newDeviceAvailable))
    XCTAssertEqual(f.mic.activeRun, first, "An available accessory is not necessarily the active input")
    f.audio.rate = 44_100
    f.audio.input = .headsetMic
    f.audio.routeChanged = true
    f.mic.receive(.route(.routeConfigurationChange))
    await f.mic.waitForSave()
    try await f.until { f.audio.running }
    XCTAssertNotEqual(f.mic.activeRun, first)
    XCTAssertEqual(f.phone.status, .starting)
    XCTAssertNil(f.phone.recordingProgress)
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    XCTAssertEqual(f.phone.recordingProgress?.input, .headsetMic)
    f.audio.running = false
    f.audio.configurationChanged?()
    XCTAssertEqual(f.phone.status, .starting)
    await f.mic.waitForSave()
    try await f.until { f.audio.running }
    XCTAssertEqual(f.audio.activations, 3)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    XCTAssertEqual(try f.takes().map(\.audio.count).reduce(0, +), PCM.rate * 3 / 2)
    XCTAssertEqual(Set(try f.takes().map(\.session)).count, 1)
    XCTAssertEqual(try f.gaps().map(\.reason), [.route, .route])
  }

  @MainActor func testSilentStalledAndBusyInputsRecoverOnlyWithLiveAudio() async throws {
    let f = try PhoneAudioFixture(self)
    f.audio.activationFailure = NSError(domain: NSOSStatusErrorDomain,
                                        code: AVAudioSession.ErrorCode.insufficientPriority.rawValue)
    f.mic.foreground()
    XCTAssertEqual(f.phone.status, .interrupted)
    XCTAssertNil(f.audio.writer)
    f.audio.activationFailure = nil
    f.mic.receive(.ended(resume: true))
    XCTAssertEqual(f.phone.status, .starting)
    try await f.until { f.audio.running }
    try f.audio.feed(0..<21, silent: true)
    try await f.until { f.phone.status == .silent }
    await f.mic.waitForSave()
    XCTAssertTrue(try f.takes().isEmpty)
    f.phone.resume()
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { f.phone.status == .recording }
    f.mic.tick(at: .now + .seconds(9))
    XCTAssertEqual(f.phone.status, .failed)
    await f.mic.waitForSave()
    XCTAssertNil(f.phone.recordingProgress)
    XCTAssertEqual(try f.takes().map(\.audio.count).reduce(0, +), PCM.rate * 5 / 4)
    f.phone.setRecording(false)
    f.mic.tick(at: .now + .seconds(60))
    XCTAssertEqual(f.audio.activations, 3)
  }

  @MainActor func testActivationRechecksSpeakerBeforeInstallingTap() throws {
    let f = try PhoneAudioFixture(self)
    f.audio.rerouteOnActivation = true
    f.mic.foreground()
    XCTAssertNil(f.audio.writer)
    XCTAssertEqual(f.phone.status, .speaker)
    f.mic.tick()
    XCTAssertEqual(f.audio.activations, 1)
    f.audio.playingOutLoud = false
    f.audio.rerouteOnActivation = false
    f.mic.tick()
    XCTAssertNotNil(f.audio.writer)
    f.audio.playingOutLoud = true
    f.mic.tick()
    XCTAssertEqual(f.phone.status, .speaker)
    f.phone.setRecording(false)
    f.audio.playingOutLoud = false
    f.mic.tick()
    XCTAssertEqual(f.audio.activations, 2)
    XCTAssertNil(f.audio.writer)
  }

  @MainActor func testDeleteActiveTalkBehindAnotherSessionMustSealFailedTailBeforeReportingSuccess() async throws {
    for stopBeforeDelete in [false, true] {
      let f = try PhoneAudioFixture(self) { SyntheticSpeech() }
      let session = try XCTUnwrap(f.mic.activeSession)
      let active = try await f.seedRun(session: session, secondsAgo: 40)
      let other = try await f.seedRun(session: UUID(), secondsAgo: 20)
      XCTAssertEqual(f.phone.book.talks.map(\.id), [other.id, active.id])
      let original = try f.vault.require(PCM.self, other.lines[0].audioKey)
      f.mic.foreground()
      try f.audio.feed(0..<2)
      try f.simulateFullDisk(true)
      if stopBeforeDelete { f.phone.setRecording(false) }
      let failed = await f.phone.delete(.conversation(active.id))
      XCTAssertFalse(failed)
      XCTAssertEqual(f.phone.status, .storage)
      XCTAssertEqual(f.mic.activeSession, session)
      XCTAssertNotNil(f.phone.error)
      XCTAssertNotNil(try f.vault.load(Conversation.self, active.key))
      let events = try await f.library.events()
      XCTAssertFalse(events.contains { $0.code == .deleted })
      try f.simulateFullDisk(false)
      f.phone.error = nil
      let removed = await f.phone.delete(.conversation(active.id))
      XCTAssertTrue(removed)
      XCTAssertNil(f.phone.error)
      // A successful retry immediately restores a requested input. Do not
      // simulate two minutes with no callbacks on this replacement writer.
      if stopBeforeDelete { f.mic.tick(at: .now + .seconds(120)) }
      XCTAssertEqual(f.audio.activations, stopBeforeDelete ? 1 : 2)
      XCTAssertNotEqual(f.mic.activeSession, session)
      XCTAssertEqual(f.audio.running, !stopBeforeDelete)
      f.phone.setRecording(false)
      await f.mic.waitForSave()
      // Even after the worker drains and the vault reopens, A and its
      // uncommitted half second must be gone. B's exact audio must remain.
      let reopened = try Library(vault: f.vault) { SyntheticSpeech() }
      for _ in 0..<4 { if try await !reopened.step(activeRun: nil) { break } }
      let after = try await reopened.snapshot()
      XCTAssertEqual(after.talks.map(\.id), [other.id])
      XCTAssertEqual(try f.vault.keys("audio/"), [other.lines[0].audioKey])
      XCTAssertTrue(try f.takes().isEmpty)
      XCTAssertEqual(try f.vault.require(PCM.self, other.lines[0].audioKey).bytes, original.bytes)
    }
  }

  @MainActor func testDeletingAnotherSessionOrAPreviousConversationDoesNotSplitCurrentCapture() async throws {
    let f = try PhoneAudioFixture(self) { SyntheticSpeech() }
    let session = try XCTUnwrap(f.mic.activeSession)
    let previous = try await f.seedRun(session: session, secondsAgo: 750)
    let active = try await f.seedRun(session: session, secondsAgo: 40)
    let other = try await f.seedRun(session: UUID(), secondsAgo: 20)
    f.mic.foreground()
    let run = try XCTUnwrap(f.mic.activeRun)
    try f.audio.feed(0..<2)
    for talk in [other, previous] {
      let removed = await f.phone.delete(.conversation(talk.id))
      XCTAssertTrue(removed)
      XCTAssertEqual(f.mic.activeRun, run)
      XCTAssertEqual(f.mic.activeSession, session)
      XCTAssertEqual(f.audio.activations, 1)
      XCTAssertTrue(try f.takes().isEmpty)
    }
    let stale = await f.phone.delete(.conversation(previous.id))
    XCTAssertFalse(stale)
    XCTAssertEqual(f.mic.activeRun, run)
    try f.audio.feed(2..<4)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    f.phone.schedule()
    try await f.until { (try? f.takes().isEmpty) == true }
    let saved = try await f.library.snapshot()
    XCTAssertEqual(saved.talks.map(\.id), [active.id])
    XCTAssertEqual(saved.talks.first?.lines.count, 2)
    XCTAssertTrue(try f.gaps().isEmpty)
  }

  @MainActor func testDeletingLastKnownConversationAfterALongQuietIntervalLeavesCurrentInputAlone() async throws {
    let f = try PhoneAudioFixture(self) { SyntheticSpeech() }
    let session = try XCTUnwrap(f.mic.activeSession)
    let old = try await f.seedRun(session: session, secondsAgo: 720)
    f.mic.foreground()
    let run = try XCTUnwrap(f.mic.activeRun)
    try f.audio.feed(0..<2)
    let deleted = await f.phone.delete(.conversation(old.id))
    XCTAssertTrue(deleted)
    XCTAssertEqual(f.mic.activeRun, run)
    XCTAssertEqual(f.mic.activeSession, session)
    XCTAssertEqual(f.audio.activations, 1)
    try f.audio.feed(2..<4)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    f.phone.schedule()
    try await f.until { (try? f.takes().isEmpty) == true }
    let saved = try await f.library.snapshot()
    XCTAssertEqual(saved.talks.count, 1)
    XCTAssertEqual(saved.talks.first?.session, session)
    XCTAssertNotEqual(saved.talks.first?.id, old.id)
    XCTAssertEqual(saved.talks.first?.lines.first?.duration, 1)
  }

  @MainActor func testQueuedSpeechBridgingALongIntervalStillBelongsToTheConversationBeingRemoved() async throws {
    let f = try PhoneAudioFixture(self) { SyntheticSpeech() }
    let session = try XCTUnwrap(f.mic.activeSession)
    let active = try await f.seedRun(session: session, secondsAgo: 720)
    let earlier = Take(session: session, run: UUID(), start: Date().addingTimeInterval(-360),
                       audio: PCM(Array(repeating: 0.125, count: PCM.rate)))
    try f.vault.put(earlier, "take/\(UUID())")
    f.mic.foreground()
    try f.audio.feed(0..<2)
    let deleted = await f.phone.delete(.conversation(active.id))
    XCTAssertTrue(deleted)
    XCTAssertNotEqual(f.mic.activeSession, session)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    XCTAssertTrue(try f.takes().isEmpty)
    XCTAssertTrue(try f.vault.keys("audio/").isEmpty)
    XCTAssertTrue(try f.vault.keys("talk/").isEmpty)
  }

  @MainActor func testFullDiskDuringCaptureRecoversTheSameSamplesAndErasureCannotReviveThem() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try f.simulateFullDisk(true)
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .storage }
    XCTAssertNil(f.audio.writer)
    XCTAssertTrue(try f.takes().isEmpty)
    f.mic.tick(at: .now + .seconds(35))
    XCTAssertNil(f.audio.writer)
    try f.simulateFullDisk(false)
    try await f.mic.pauseForRemoval()
    XCTAssertEqual(try f.takes().map(\.audio.count).reduce(0, +), PCM.rate)
    try await f.library.erase(.since(.distantPast))
    f.mic.resumeAfterRemoval()
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    f.mic.foreground()
    XCTAssertTrue(try f.takes().isEmpty)
    XCTAssertEqual(try f.gaps().map(\.reason), [.storage])
    XCTAssertFalse(f.phone.canStopRecording)
  }

  @MainActor func testActivationPolicyUsesOnlyOneGenerationOfInterruptionsAndRejectsMalformedPayloads() {
    let names = PhoneAudioEvent.notifications
    #if compiler(>=6.4)
    if #available(iOS 27, *) {
      XCTAssertTrue(names.contains(AVAudioSession.didBecomeInactiveNotification))
      XCTAssertTrue(names.contains(AVAudioSession.resumptionRecommendationNotification))
      XCTAssertFalse(names.contains(AVAudioSession.interruptionNotification))
      XCTAssertNil(PhoneAudioEvent(Notification(name: AVAudioSession.didBecomeInactiveNotification)))
      XCTAssertNil(PhoneAudioEvent(Notification(name: AVAudioSession.resumptionRecommendationNotification)))
    } else {
      XCTAssertTrue(names.contains(AVAudioSession.interruptionNotification))
    }
    #endif
    XCTAssertNil(PhoneAudioEvent(Notification(name: AVAudioSession.routeChangeNotification)))
    XCTAssertNil(PhoneAudioEvent(Notification(name: AVAudioSession.interruptionNotification)))
    XCTAssertEqual(PhoneAudioEvent(Notification(name: AVAudioSession.interruptionNotification,
      userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue])), .ended(resume: false))
  }
}

extension PhoneAudioTests {
  @MainActor func testWatchMemoCanPlayInOrderOfflineWithoutPublishingTextOrPlayingBlockedAudio() async throws {
    let id = UUID()
    let start = Date().addingTimeInterval(-300)
    let audio = (0..<3).map { n in
      SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(n)), duration: 1,
                 cluster: n == 0 ? WatchRecording.pending : WatchRecording.preserved)
    }
    let memo = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: audio)
    var blocked = memo
    blocked.lines[1].playbackBlocked = true
    var cut = memo
    cut.lines.remove(at: 1)
    let phone = Conversation(id: UUID(), session: UUID(), lines: audio)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [memo])
    await f.phone.loadLocalRecords()
    for unavailable in [blocked, cut, phone] {
      f.phone.playContinuously(unavailable)
      XCTAssertNil(f.phone.selectedClip)
      XCTAssertNil(f.phone.playbackQueue)
    }
    f.phone.playContinuously(memo)
    XCTAssertEqual(f.phone.playbackQueue?.ids, audio.map(\.id))
    guard f.phone.playbackQueue != nil else { return }
    for line in audio {
      try await f.until { f.phone.playing == line.id }
      XCTAssertEqual(f.audio.outputs.last, try f.vault.require(PCM.self, line.audioKey).bytes)
      try XCTUnwrap(f.audio.completions.last)()
    }
    XCTAssertEqual(f.audio.outputs.count, 3)
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertNil(f.phone.playing)
    XCTAssertEqual(f.audio.activations, 0)
    let after = try f.vault.require(Conversation.self, memo.key)
    XCTAssertTrue(after.transcript.isEmpty)
    XCTAssertFalse(after.admitted)
    XCTAssertFalse(after.lines.contains(where: \.manual))
  }

  @MainActor func testTapOnTheMemoDuringSegmentationFollowsTheSameOriginalIncludingPauses() async throws {
    let start = Date().addingTimeInterval(-300)
    let id = UUID()
    let original = SpokenLine(id: UUID(), start: start, duration: 11, cluster: WatchRecording.pending)
    let memo = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: [original])
    let f = try PhoneAudioFixture(self, wanted: false, talks: [memo]) { SyntheticSpeech() }
    let bytes = Data((0..<(11 * PCM.rate * 2)).map { UInt8($0 % 201) })
    try f.vault.put(PCM(bytes: bytes), original.audioKey)
    await f.phone.loadLocalRecords()
    // VAD has committed but the next snapshot hasn't reached the screen yet.
    _ = try await f.library.step(activeRun: nil)
    XCTAssertNil(try f.vault.load(PCM.self, original.audioKey))
    f.phone.playContinuously(memo)
    await f.phone.refresh()
    try await f.until { f.phone.playing != nil || f.phone.selectedClip == nil }
    XCTAssertNotNil(f.phone.playing)
    guard f.phone.playing != nil else { return }
    let current = try XCTUnwrap(f.phone.book.talks.first)
    XCTAssertEqual(f.phone.playbackQueue?.ids, current.watchMemoPlaybackIDs)
    for i in current.lines.indices {
      try await f.until { f.audio.completions.indices.contains(i) }
      f.audio.completions[i]()
    }
    XCTAssertEqual(f.audio.outputs.reduce(Data(), +), bytes)
    XCTAssertNil(f.phone.selectedClip)
  }

  @MainActor func testModelAvailabilityDuringOriginalWatchPlaybackDefersOnlyThisMemosSegmentation() async throws {
    let start = Date().addingTimeInterval(-300)
    func raw(_ start: Date, seconds: [Int]) -> Conversation {
      let id = UUID()
      var cursor = start
      let lines = seconds.map { span in
        defer { cursor.addTimeInterval(Double(span)) }
        return SpokenLine(id: UUID(), start: cursor, duration: Double(span), cluster: WatchRecording.pending)
      }
      return Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: lines)
    }
    let memo = raw(start, seconds: [30, 30, 1])
    let other = raw(start.addingTimeInterval(90), seconds: [1])
    let f = try PhoneAudioFixture(self, wanted: false, talks: [memo, other]) { SyntheticSpeech() }
    for (n, line) in memo.lines.enumerated() {
      try f.vault.put(PCM(bytes: Data(repeating: UInt8(n + 7), count: Int(line.duration) * 2 * PCM.rate)), line.audioKey)
    }
    await f.phone.loadLocalRecords()
    f.phone.playContinuously(memo)
    for line in memo.lines {
      try await f.until { f.phone.playing == line.id }
      _ = try await f.library.step(activeRun: nil)
      await f.phone.refresh()
      XCTAssertEqual(f.phone.playing, line.id)
      XCTAssertEqual(f.phone.playbackQueue?.ids, memo.lines.map(\.id))
      XCTAssertFalse(try XCTUnwrap(f.phone.book.talks.first { $0.id == other.id }).pendingWatchAudio)
      XCTAssertEqual(f.audio.outputs.last, try f.vault.require(PCM.self, line.audioKey).bytes)
      try XCTUnwrap(f.audio.completions.last)()
    }
    XCTAssertNil(f.phone.selectedClip)
    try await f.until { f.phone.book.talks.first { $0.id == memo.id }?.pendingWatchAudio == false }
    XCTAssertEqual(f.audio.outputs.count, 3)
    XCTAssertNil(f.library.playingMemo)
    XCTAssertEqual(f.audio.activations, 0)
  }

  @MainActor func testOriginalWatchPlaybackDoesNotJumpOverPausesWhenTextArrivesOrBridgeADeletion() async throws {
    for removed in [false, true] {
      let id = UUID()
      let start = Date().addingTimeInterval(-300)
      let audio = (0..<3).map { n in
        SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(n)), duration: 1,
                   cluster: n == 1 ? WatchRecording.preserved : "speaker", manual: n != 1)
      }
      let memo = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: audio)
      let f = try PhoneAudioFixture(self, wanted: false, talks: [memo]) { SyntheticSpeech() }
      await f.phone.loadLocalRecords()
      f.phone.playContinuously(memo)
      try await f.until { f.phone.playing == audio[0].id }
      let completion = try XCTUnwrap(f.audio.completions.first)
      for _ in 0..<2 { _ = try await f.library.step(activeRun: nil) }
      if removed { try await f.library.erase(.since(audio[1].start), through: audio[1].end) }
      await f.phone.refresh()
      let current = try XCTUnwrap(f.phone.book.talks.first)
      XCTAssertEqual(current.transcript.map(\.id), [audio[0].id, audio[2].id])
      completion()
      if removed {
        XCTAssertNil(f.phone.playbackQueue)
        XCTAssertNil(f.phone.selectedClip)
        XCTAssertEqual(f.audio.outputs.count, 1)
      } else {
        XCTAssertEqual(f.phone.selectedClip, audio[1].id)
        try await f.until { f.phone.playing != nil }
        XCTAssertEqual(f.audio.outputs.last, try f.vault.require(PCM.self, audio[1].audioKey).bytes)
        f.phone.stopPlayback()
      }
    }
  }

  @MainActor func testContinuousPlaybackUsesOnePauseAndOnlyResumesAfterTheLastClip() async throws {
    let talk = PhoneAudioFixture.talk()
    let f = try PhoneAudioFixture(self, talks: [talk])
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try f.audio.feed(0..<2)
    f.phone.playContinuously(talk)
    for (index, line) in talk.lines.enumerated() {
      XCTAssertEqual(f.phone.loadingClip, line.id)
      try await f.until { f.phone.playing == line.id }
      XCTAssertEqual(f.phone.status, .listening)
      XCTAssertNil(f.audio.writer)
      XCTAssertEqual(f.audio.activations, 1)
      XCTAssertEqual(f.audio.outputs.last, try f.vault.require(PCM.self, line.audioKey).bytes)
      let done = try XCTUnwrap(f.audio.completions.last)
      done()
      done() // A duplicate callback from a retired buffer must be ignored.
      if index < 2 { f.mic.tick(); XCTAssertEqual(f.audio.activations, 1) }
    }
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertNil(f.phone.playing)
    XCTAssertEqual(f.phone.status, .starting)
    XCTAssertEqual(f.audio.activations, 2)
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    XCTAssertEqual(try f.gaps().count, 1)
    XCTAssertNotNil(try f.gaps().first?.end)
    f.phone.setRecording(false)
  }

  @MainActor func testHeadphoneLossDuringReadOrActivationCannotLeakToSpeakerWithoutNotification() async throws {
    for duringRead in [true, false] {
      let talk = PhoneAudioFixture.talk()
      let f = try PhoneAudioFixture(self, talks: [talk])
      await f.phone.refresh()
      f.audio.accessoryOutputs = ["test-headphones"]
      f.mic.foreground()
      if !duringRead { f.audio.afterPlaybackActivation = [] }
      f.phone.playContinuously(talk)
      if duringRead { f.audio.accessoryOutputs = [] }
      try await f.until { f.phone.loadingClip == nil }
      XCTAssertTrue(f.audio.outputs.isEmpty)
      XCTAssertNil(f.phone.selectedClip)
      XCTAssertNil(f.phone.playbackQueue)
      XCTAssertNotNil(f.phone.error)
      XCTAssertNotNil(f.audio.writer)
      XCTAssertEqual(f.audio.activations, duringRead ? 1 : 2)
      // A new, deliberate tap on the current route is allowed.
      f.phone.error = nil
      f.audio.afterPlaybackActivation = nil
      f.phone.play(talk.lines[0].id)
      try await f.until { f.phone.playing == talk.lines[0].id }
      XCTAssertEqual(f.audio.outputs.count, 1)
      f.phone.setRecording(false)
    }
  }

  @MainActor func testPlaybackOnlyInterruptionDoesNotBlockTheNextExplicitTapOrPauseANewRecording() async throws {
    let talk = PhoneAudioFixture.talk()
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    await f.phone.refresh()
    f.phone.playContinuously(talk)
    try await f.until { f.phone.playing == talk.lines[0].id }
    f.mic.receive(.interrupted)
    f.audio.completions.first?()
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertEqual(f.audio.outputs.count, 1)
    // Some interruptions have no matching end. The next user action may
    // request a fresh session, subject to the operating system's decision.
    f.phone.play(talk.lines[1].id)
    try await f.until { f.phone.loadingClip == nil }
    XCTAssertEqual(f.phone.playing, talk.lines[1].id)
    XCTAssertEqual(f.audio.outputs.count, 2)
    f.phone.stopPlayback()
    f.phone.setRecording(true)
    try await f.until { f.audio.writer != nil }
    f.mic.receive(.ended(resume: false))
    XCTAssertNotNil(f.audio.writer, "A playback recommendation predates recording consent")
    f.phone.setRecording(false)
  }

  @MainActor func testOutputLossCancelsNextClipEvenIfTheOldPlayerFinishesLate() async throws {
    let talk = PhoneAudioFixture.talk()
    for interrupted in [false, true] {
      let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
      await f.phone.loadLocalRecords()
      f.phone.playContinuously(talk)
      try await f.until { f.phone.playing == talk.lines[0].id }
      let stale = try XCTUnwrap(f.audio.completions.last)
      if interrupted { stale(); XCTAssertEqual(f.phone.loadingClip, talk.lines[1].id) }
      f.mic.receive(interrupted ? .interrupted : .route(.oldDeviceUnavailable))
      stale()
      f.mic.receive(.ended(resume: true))
      await Task.yield()
      XCTAssertNil(f.phone.selectedClip)
      XCTAssertNil(f.phone.playbackQueue)
      XCTAssertFalse(f.audio.running)
      XCTAssertEqual(f.audio.outputs.count, 1)
      XCTAssertEqual(f.audio.activations, 0)
      XCTAssertNil(f.phone.error)
    }
  }

  @MainActor func testSwitchingAndCancellingDuringFetchNeverPlaysAStaleSelection() async throws {
    let talk = PhoneAudioFixture.talk()
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    await f.phone.loadLocalRecords()
    let first = talk.lines[0].id, last = talk.lines[2].id
    f.phone.play(first)
    f.phone.play(first)
    await Task.yield()
    XCTAssertTrue(f.audio.outputs.isEmpty)
    XCTAssertNil(f.phone.selectedClip)
    f.phone.playContinuously(talk)
    try await f.until { f.phone.playing == first }
    let stale = try XCTUnwrap(f.audio.completions.first)
    f.phone.play(last)
    stale()
    XCTAssertEqual(f.phone.selectedClip, last)
    try await f.until { f.phone.playing == last }
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertEqual(f.audio.outputs.count, 2)
    f.phone.play(last)
    stale()
    XCTAssertNil(f.phone.selectedClip)
    XCTAssertFalse(f.audio.running)
    XCTAssertTrue(try f.gaps().isEmpty)
  }

  @MainActor func testUserStopDuringPlaybackBeatsCompletionAndFailureCanRetry() async throws {
    let talk = PhoneAudioFixture.talk()
    let f = try PhoneAudioFixture(self, talks: [talk])
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    f.audio.outputFailure = LocalError.unavailable
    f.phone.playContinuously(talk)
    try await f.until { f.phone.error != nil }
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertNil(f.phone.selectedClip)
    XCTAssertEqual(f.audio.activations, 2)
    XCTAssertEqual(f.phone.status, .starting)
    f.audio.outputFailure = nil
    f.phone.error = nil
    f.phone.playContinuously(talk)
    try await f.until { f.phone.playing != nil }
    let completion = try XCTUnwrap(f.audio.completions.first)
    f.phone.setRecording(false)
    completion()
    f.mic.tick(at: .now + .seconds(10))
    XCTAssertEqual(f.phone.status, .off)
    XCTAssertNil(f.phone.playing)
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertFalse(f.audio.running)
    XCTAssertEqual(f.audio.activations, 2)
    XCTAssertEqual(f.audio.outputs.count, 1)
  }

  @MainActor func testWithdrawalOfCurrentAudioStopsPlaybackAndInvalidatesQueue() async throws {
    let talk = PhoneAudioFixture.talk()
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    await f.phone.loadLocalRecords()
    f.phone.playContinuously(talk)
    try await f.until { f.phone.playing != nil }
    let stale = try XCTUnwrap(f.audio.completions.first)
    try await f.library.erase(.conversation(talk.id))
    await f.phone.refresh()
    stale()
    XCTAssertNil(f.phone.selectedClip)
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertTrue(try f.vault.keys("audio/").isEmpty)
    XCTAssertFalse(f.audio.running)
  }
}

extension PhoneAudioTests {
  @MainActor func testReceiptUsesDurableQueueAfterStopAndDisappearsAfterEraseOrExpiry() async throws {
    let f = try PhoneAudioFixture(self)
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try f.audio.feed(0..<11)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    await f.phone.refresh()
    let blocks = try f.takes().sorted { $0.start < $1.start }
    XCTAssertGreaterThan(blocks.count, 1)
    let latest = try XCTUnwrap(blocks.last)
    XCTAssertEqual(f.phone.queuedRecordingEnd, latest.end)
    let expired = try await f.library.queuedRecordingEnd(at: latest.end.addingTimeInterval(8 * 86_400))
    XCTAssertNil(expired)
    XCTAssertEqual(try f.takes().count, blocks.count)
    let first = try XCTUnwrap(blocks.first)
    try await f.library.erase(.since(first.start.addingTimeInterval(-1)), through: latest.end)
    await f.phone.refresh()
    XCTAssertNil(f.phone.queuedRecordingEnd)
    XCTAssertTrue(try f.takes().isEmpty)
    XCTAssertTrue(f.phone.book.talks.isEmpty)
  }

  @MainActor func testOfflineCaptureToOnDeviceTranscriptionSearchAndReplayPreservesOnset() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    let bundle = Bundle(for: Self.self)
    let source = try XCTUnwrap(bundle.url(forResource: "test-onset", withExtension: "wav"))
    let file = try AVAudioFile(forReading: source)
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 4096))
    XCTAssertEqual(file.processingFormat.sampleRate, Double(f.audio.rate))
    await f.phone.loadLocalRecords()
    XCTAssertNotNil(f.phone.downloadNotice)
    f.mic.pending = { [weak phone = f.phone] in phone?.schedule() }
    f.phone.setRecording(true)
    try await f.until { f.audio.writer != nil }
    let writer = try XCTUnwrap(f.audio.writer)
    while file.framePosition < file.length {
      let time = AVAudioTime(sampleTime: file.framePosition, atRate: file.processingFormat.sampleRate)
      try file.read(into: buffer, frameCount: buffer.frameCapacity)
      XCTAssertGreaterThan(buffer.frameLength, 0)
      writer.accept(buffer, at: time)
      // Keep the pipeline asynchronous without simulating a saturated queue.
      try await Task.sleep(for: .milliseconds(3))
    }
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    try await f.until(timeout: .seconds(10)) { f.phone.speechSetup == .waiting }
    let takes = try f.takes().sorted { $0.start < $1.start }
    XCTAssertGreaterThan(takes.count, 1)
    try await f.until { f.phone.queuedRecordingEnd == takes.last?.end }
    XCTAssertEqual(Set(takes.map(\.session)).count, 1)
    XCTAssertTrue(try f.gaps().isEmpty)
    XCTAssertTrue(f.phone.book.talks.isEmpty)
    XCTAssertFalse(f.phone.enabled)
    let assets = try XCTUnwrap(bundle.url(forResource: "Speech", withExtension: nil))
    for resource in try SpeechResource.catalog() {
      let path = f.folder.appending(path: "Models").appending(path: resource.file)
      try FileManager.default.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
      try FileManager.default.copyItem(at: assets.appending(path: resource.file), to: path)
    }
    f.phone.retrySpeechSetup()
    try await f.until(timeout: .seconds(45)) { !f.phone.book.talks.isEmpty || f.phone.processingError }
    XCTAssertEqual(f.phone.speechSetup, .ready)
    XCTAssertNil(f.phone.queuedRecordingEnd)
    XCTAssertNil(f.phone.downloadNotice)
    XCTAssertTrue(try f.takes().isEmpty)
    let talk = try XCTUnwrap(f.phone.book.talks.first)
    let first = try XCTUnwrap(talk.lines.first)
    XCTAssertTrue(first.canPlay)
    XCTAssertTrue(talk.transcript.isEmpty, "Installing the model must not grant consent")
    XCTAssertTrue(f.phone.book.search("午饭以后").isEmpty)
    let original = try await f.library.audio(first.id)
    f.phone.play(first.id)
    try await f.until { f.phone.playing == first.id }
    XCTAssertEqual(f.audio.outputs, [original.bytes])
    f.audio.completions.last?()
    XCTAssertEqual(f.phone.status, .off)
    f.phone.transcribe(talk)
    try await f.until(timeout: .seconds(45)) { !f.phone.book.talks[0].transcript.isEmpty || f.phone.processingError }
    let match = try XCTUnwrap(f.phone.book.search("午饭以后").first)
    XCTAssertTrue(match.line.effectiveText?.hasPrefix("午饭以后") == true)
    XCTAssertEqual(match.line.id, first.id)
    f.phone.play(match.line.id)
    try await f.until { f.phone.playing == match.line.id }
    f.phone.stopPlayback()
    XCTAssertEqual(f.audio.outputs, [original.bytes, original.bytes])
    XCTAssertEqual(f.audio.activations, 1)
    XCTAssertFalse(f.phone.enabled)
    XCTAssertNil(f.phone.error)
  }
}
