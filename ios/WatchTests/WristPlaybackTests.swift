import AVFoundation
import CryptoKit
import XCTest
@testable import Tacit_Watch

/// No audio session. The test decides exactly when a route is granted, a
/// buffer reaches the listener or a retired output sends another callback.
@MainActor
private final class PlaybackProbe: WristPlaybackOutput {
  typealias Callback = @MainActor @Sendable () -> Void
  enum Failure: CaseIterable { case denied, activation, schedule, start }
  var failure: Failure?
  var delay = false
  var reply: CheckedContinuation<Bool, Never>?
  var lost: Callback?
  var clips = [(samples: [Float], played: Callback)]()
  var activations = 0
  var starts = 0
  var stops = 0
  var running = false

  func activate(lost: @escaping Callback) async throws -> Bool {
    self.lost = lost
    activations += 1
    if delay { return await withCheckedContinuation { reply = $0 } }
    if failure == .activation { throw WristTransfer.Failure.inaccessible }
    return failure != .denied
  }

  func schedule(_ buffer: AVAudioPCMBuffer, played: @escaping Callback) throws {
    if failure == .schedule { throw WristTransfer.Failure.inaccessible }
    XCTAssertEqual(buffer.format.sampleRate, 16_000)
    XCTAssertEqual(buffer.format.channelCount, 1)
    XCTAssertEqual(buffer.stride, 1)
    let channel = try XCTUnwrap(buffer.floatChannelData?[0])
    clips.append((Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))), played))
  }

  func start(ifAllowed: () -> Bool) throws {
    XCTAssertTrue(ifAllowed())
    if failure == .start { throw WristTransfer.Failure.inaccessible }
    starts += 1
    running = true
  }

  func stop() {
    stops += 1
    running = false
  }
}

@MainActor
private final class PlaybackSessionProbe: NSObject, WristPlaybackSession {
  typealias Port = (uid: String, type: AVAudioSession.Port)
  var playbackPorts: [Port] = [("private", .bluetoothA2DP)]
  var selected: [Port]?
  var usesPlaybackPolicy = false
  var grants = true
  var releases = 0

  func requestPlayback() async throws -> Bool {
    usesPlaybackPolicy = true
    if let selected { playbackPorts = selected }
    return grants
  }

  func releasePlayback() {
    releases += 1
    usesPlaybackPolicy = false
  }
}

final class WristPlaybackTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private var box: WristOutbox { WristOutbox(root: root, deviceKey: key) }

  override func setUpWithError() throws { _ = try WristTransfer.directory(root) }
  override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

  private func memo(_ packets: [[Int16]], interrupted: Bool = false, recipient: Data? = nil) throws -> UUID {
    let draft = try WristDraft(box: box, start: .now, recipient: recipient)
    for samples in packets {
      try draft.append(samples.map(\.littleEndian).withUnsafeBytes { Data($0) })
    }
    return try XCTUnwrap(draft.finish(interrupted: interrupted)).id
  }

  @MainActor private func wait(file: StaticString = #filePath, line: UInt = #line,
                               _ ready: () -> Bool) async throws {
    let limit = ContinuousClock.now + .seconds(4)
    while !ready() {
      guard ContinuousClock.now < limit else {
        XCTFail("Playback did not reach the expected state", file: file, line: line)
        throw WristTransfer.Failure.inaccessible
      }
      try await Task.sleep(for: .milliseconds(5))
    }
  }

  // Switch to manual rendering before touching any node. Never start a graph
  // connected to the simulator's audio hardware, even if setup fails.
  private func offlineEngine(rate: Double = 16_000, channels: AVAudioChannelCount = 1) throws -> AVAudioEngine {
    let engine = AVAudioEngine()
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels))
    try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1_024)
    guard engine.isInManualRenderingMode, engine.manualRenderingMode == .offline else {
      throw WristTransfer.Failure.inaccessible
    }
    return engine
  }

  private func render(_ frames: Int, through engine: AVAudioEngine) throws -> [[Float]] {
    let format = engine.manualRenderingFormat
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1_024))
    var rendered = Array(repeating: [Float](), count: Int(format.channelCount))
    while rendered[0].count < frames {
      let count = AVAudioFrameCount(min(1_024, frames - rendered[0].count))
      let status = try engine.renderOffline(count, to: buffer)
      guard status == .success, buffer.frameLength == count else { throw WristTransfer.Failure.inaccessible }
      for index in rendered.indices {
        let channel = try XCTUnwrap(buffer.floatChannelData?[index])
        rendered[index] += UnsafeBufferPointer(start: channel, count: Int(count))
      }
    }
    return rendered
  }

  @MainActor func testOfflinePlayerNodeRendersTheShortestMemoAndTheExactTailAcrossBuffers() async throws {
    for frames in [1, 1_601, 16_001, 16_003] {
      let engine = try offlineEngine()
      let session = PlaybackSessionProbe()
      let output = WristPlaybackAudio(session: session, center: NotificationCenter(), makeEngine: { engine })
      let player = WristPlayback(makeOutput: { output }, foreground: { true })
      let samples = (0..<frames).map { Int16(truncatingIfNeeded: 1_023 + 97 * $0) }
      let packets = [Array(samples.prefix(1_600)), Array(samples.dropFirst(1_600))].filter { !$0.isEmpty }
      let recipient = frames == 16_003 ? wristTestComputer().recipient : nil
      player.play(try memo(packets, recipient: recipient), box: box)
      defer { player.stop() }
      try await wait { output.running || player.failed }
      XCTAssertTrue(output.running)
      let rendered = try render(frames, through: engine)[0]
      XCTAssertTrue(rendered.elementsEqual(samples.map { Float($0) / 32_768 }))
      player.stop()
      XCTAssertFalse(engine.isRunning)
      XCTAssertEqual(session.releases, 1)
    }
  }

  @MainActor func testOfflineMixerConvertsAShortRecordingToStereoWithoutDroppingEitherEnd() async throws {
    let engine = try offlineEngine(rate: 48_000, channels: 2)
    let session = PlaybackSessionProbe()
    let output = WristPlaybackAudio(session: session, center: NotificationCenter(), makeEngine: { engine })
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    let head = [Int16](repeating: 8_192, count: 400)
    let gap = [Int16](repeating: 0, count: 800)
    let tail = [Int16](repeating: -8_192, count: 400)
    player.play(try memo([head, gap, tail]), box: box)
    defer { player.stop() }
    try await wait { output.running || player.failed }
    XCTAssertTrue(output.running)
    let channels = try render(5_120, through: engine)
    XCTAssertEqual(channels.count, 2)
    for samples in channels {
      XCTAssertGreaterThan(samples[600], 0.1)
      XCTAssertEqual(samples[2_400], 0, accuracy: 0.001)
      XCTAssertLessThan(samples[4_200], -0.1)
      XCTAssertEqual(samples[5_100], 0, accuracy: 0.001)
    }
  }

  @MainActor func testMissingRouteAndUnintendedSpeakerFallbackNeverStartTheEngine() async throws {
    let id = try memo([[1]])
    let cases: [(Bool, [PlaybackSessionProbe.Port])] = [(false, []), (true, []), (true, [("watch", .builtInSpeaker)])]
    for (grant, selected) in cases {
      let engine = try offlineEngine()
      let session = PlaybackSessionProbe()
      session.grants = grant
      session.selected = selected
      let output = WristPlaybackAudio(session: session, center: NotificationCenter(), makeEngine: { engine })
      let player = WristPlayback(makeOutput: { output }, foreground: { true })
      player.play(id, box: box)
      try await wait { player.active == nil }
      XCTAssertTrue(player.failed)
      XCTAssertFalse(engine.isRunning)
      XCTAssertEqual(session.releases, grant ? 1 : 0)
    }
  }

  @MainActor func testHeadphonesLostBeforeTheFirstReadCannotSilentlyBecomeSpeakerPlayback() async throws {
    let id = try memo([[42]])
    let session = PlaybackSessionProbe()
    let engine = try offlineEngine()
    let player = WristPlayback(makeOutput: {
      WristPlaybackAudio(session: session, center: NotificationCenter(), makeEngine: { engine })
    }, foreground: { true })
    player.play(id, box: box)
    // The reader has not returned to the main actor yet.
    session.playbackPorts = [("watch", .builtInSpeaker)]
    try await wait { player.active == nil || engine.isRunning }
    XCTAssertFalse(engine.isRunning)
    XCTAssertTrue(player.failed)
    XCTAssertNil(player.active)
  }

  @MainActor func testRouteLossInterruptionAndEngineResetStopWithoutResumingOrReleasingInput() async throws {
    enum Event: CaseIterable { case unplug, reroute, interruption, reset, engineChange, microphone }
    let id = try memo([[42]])
    for event in Event.allCases {
      let engine = try offlineEngine()
      let center = NotificationCenter()
      let session = PlaybackSessionProbe()
      let output = WristPlaybackAudio(session: session, center: center, makeEngine: { engine })
      let player = WristPlayback(makeOutput: { output }, foreground: { true })
      player.play(id, box: box)
      try await wait { output.running }
      func route(_ reason: AVAudioSession.RouteChangeReason) {
        center.post(name: AVAudioSession.routeChangeNotification, object: session,
                    userInfo: [AVAudioSessionRouteChangeReasonKey: reason.rawValue])
      }
      route(.categoryChange)
      center.post(name: AVAudioSession.interruptionNotification, object: session,
                  userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
                             AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue])
      await Task.yield()
      XCTAssertTrue(output.running)
      switch event {
      case .unplug: route(.oldDeviceUnavailable)
      case .reroute:
        session.playbackPorts = [("watch", .builtInSpeaker)]
        route(.routeConfigurationChange)
      case .interruption:
        center.post(name: AVAudioSession.interruptionNotification, object: session,
                    userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
      case .reset: center.post(name: AVAudioSession.mediaServicesWereResetNotification, object: session)
      case .engineChange: center.post(name: .AVAudioEngineConfigurationChange, object: engine)
      case .microphone:
        session.usesPlaybackPolicy = false
        route(.categoryChange)
      }
      try await wait { player.active == nil }
      XCTAssertTrue(player.failed)
      XCTAssertFalse(engine.isRunning)
      XCTAssertEqual(session.releases, event == .microphone ? 0 : 1)
    }
  }

  @MainActor func testSingleFrameAndShortInterruptedMemoPlayWithoutRewritingTheOutbox() async throws {
    for samples: [Int16] in [[-1], [.min, -2, 0, 1, .max], [Int16](repeating: 9, count: 1_601)] {
      let id = try memo([samples], interrupted: true)
      let folder = box.folder(id)
      let before = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      let bytes = try before.map { try Data(contentsOf: $0) }
      let output = PlaybackProbe()
      let player = WristPlayback(makeOutput: { output }, foreground: { true })
      XCTAssertNil(player.active)
      XCTAssertEqual(output.activations, 0)
      player.play(id, box: box)
      XCTAssertEqual(player.active, id)
      XCTAssertTrue(player.preparing)
      try await wait { output.running }
      XCTAssertFalse(player.preparing)
      XCTAssertEqual(player.elapsed, 0)
      XCTAssertEqual(output.clips.count, 1)
      let clip = try XCTUnwrap(output.clips.first)
      XCTAssertEqual(clip.samples, samples.map { Float($0) / 32_768 })
      clip.played()
      XCTAssertNil(player.active)
      XCTAssertEqual(player.elapsed, Double(samples.count) / 16_000)
      XCTAssertFalse(player.failed)
      XCTAssertEqual(output.stops, 1)
      let after = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      XCTAssertEqual(Set(after), Set(before))
      XCTAssertEqual(try before.map { try Data(contentsOf: $0) }, bytes)
    }
  }

  @MainActor func testUnevenEncryptedPacketsKeepEverySampleAndWaitForPlayedAudio() async throws {
    let counts = [1, 1_600, 16_000, 7_999, 16_000, 16_000, 4, 16_000, 1]
    let packets = counts.enumerated().map { n, count in
      (0..<count).map { Int16(truncatingIfNeeded: n * 5_321 + $0) }
    }
    let id = try memo(packets)
    let output = PlaybackProbe()
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    player.play(id, box: box)
    try await wait { output.running }
    let samples = packets.flatMap { $0 }.map { Float($0) / 32_768 }
    let total = (samples.count + 7_999) / 8_000
    var offset = 0
    for index in 0..<total {
      let target = min(index + 3, total)
      try await wait { output.clips.count >= target }
      XCTAssertEqual(output.clips.count, target)
      XCTAssertEqual(player.active, id)
      XCTAssertEqual(player.elapsed, Double(offset) / 16_000)
      let clip = output.clips[index]
      let next = min(offset + 8_000, samples.count)
      XCTAssertEqual(clip.samples, Array(samples[offset..<next]))
      offset = next
      clip.played()
      clip.played()
    }
    XCTAssertEqual(player.elapsed, Double(samples.count) / 16_000)
    XCTAssertFalse(player.failed)
    XCTAssertNil(player.active)
    XCTAssertEqual(output.starts, 1)
    XCTAssertEqual(output.stops, 1)
  }

  @MainActor func testDraftWrongKeyAndDamagedFilesNeverReachTheAudioSession() async throws {
    let output = PlaybackProbe()
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    let draft = try WristDraft(box: box, start: .now, recipient: nil)
    try draft.append(Data([1, 0]))
    let draftID = draft.entry.id
    let good = try memo([[42]])
    let tampered = try memo([[1, 2], [3, 4]])
    var bytes = try Data(contentsOf: box.file(tampered))
    bytes[bytes.count - 1] ^= 1
    try bytes.write(to: box.file(tampered))
    let extra = try memo([[1]])
    try (Data(contentsOf: box.file(extra)) + Data([0])).write(to: box.file(extra))
    let truncated = try memo([[1]])
    try Data(contentsOf: box.file(truncated)).dropLast().write(to: box.file(truncated))
    let locked = WristOutbox(root: root, deviceKey: SymmetricKey(size: .bits256))
    for (id, local) in [(draftID, box), (good, locked), (tampered, box), (extra, box), (truncated, box), (UUID(), box)] {
      player.play(id, box: local)
      try await wait { player.active == nil }
      XCTAssertTrue(player.failed)
      XCTAssertFalse(player.preparing)
    }
    XCTAssertEqual(output.activations, 0)
    XCTAssertTrue(output.clips.isEmpty)
    XCTAssertFalse(try box.load(draftID).finished)
    XCTAssertEqual(try draft.finish(interrupted: false)?.frames, 1)
    XCTAssertEqual(try Data(contentsOf: box.file(tampered)), bytes)
  }

  @MainActor func testDamagedFourthPacketIsOnlyReadOnDemandAndIsNeverScheduled() async throws {
    let id = try memo(Array(repeating: [Int16](repeating: 123, count: 8_000), count: 4))
    var bytes = try Data(contentsOf: box.file(id))
    bytes[bytes.count - 1] ^= 1
    try bytes.write(to: box.file(id))
    let output = PlaybackProbe()
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    player.play(id, box: box)
    try await wait { output.running }
    XCTAssertEqual(output.clips.count, 3)
    try XCTUnwrap(output.clips.first).played()
    try await wait { player.failed }
    XCTAssertNil(player.active)
    XCTAssertEqual(output.stops, 1)
    XCTAssertEqual(output.clips.count, 3)
    output.clips.last?.played()
    XCTAssertEqual(player.elapsed, 0.5)
    XCTAssertTrue(player.failed)
  }

  @MainActor func testShortMemoRemovedWhileChoosingAnOutputIsNotPlayedFromMemory() async throws {
    let id = try memo([[1, 2, 3]])
    let output = PlaybackProbe()
    output.delay = true
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    player.play(id, box: box)
    try await wait { output.reply != nil }
    try box.removeLocalCopy(id, excluding: nil)
    output.reply?.resume(returning: true)
    try await wait { player.active == nil || output.running }
    XCTAssertTrue(output.clips.isEmpty)
    XCTAssertNil(player.active)
    XCTAssertEqual(output.stops, 1)
    XCTAssertFalse(FileManager.default.fileExists(atPath: box.folder(id).path))
  }

  @MainActor func testDeniedActivationAndOutputFailuresRequireAnotherTap() async throws {
    let id = try memo([[1]])
    for failure in PlaybackProbe.Failure.allCases {
      let output = PlaybackProbe()
      output.failure = failure
      let player = WristPlayback(makeOutput: { output }, foreground: { true })
      player.play(id, box: box)
      try await wait { player.failed }
      XCTAssertNil(player.active)
      XCTAssertFalse(player.preparing)
      XCTAssertEqual(output.starts, 0)
      XCTAssertEqual(output.activations, 1)
      XCTAssertEqual(output.stops, 1)
      output.lost?()
      XCTAssertEqual(output.stops, 1)
      output.failure = nil
      player.play(id, box: box)
      XCTAssertFalse(player.failed)
      try await wait { output.running }
      player.stop()
      XCTAssertEqual(output.stops, 2)
    }
  }

  @MainActor func testRapidTapsSerializeThePickerAndOnlyPlayTheLatestRequest() async throws {
    let first = try memo([[1]])
    let other = try memo([[2]])
    let latest = try memo([[3]])
    let opening = PlaybackProbe()
    opening.delay = true
    let output = PlaybackProbe()
    let player = WristPlayback(makeOutput: { opening.activations == 0 ? opening : output }, foreground: { true })
    player.play(first, box: box)
    try await wait { opening.reply != nil }
    for _ in 0..<50 {
      player.play(other, box: box)
      player.play(first, box: box)
    }
    player.play(latest, box: box)
    player.play(latest, box: box)
    XCTAssertEqual(player.active, latest)
    XCTAssertEqual(opening.activations, 1)
    XCTAssertEqual(output.activations, 0)
    opening.reply?.resume(returning: true)
    try await wait { output.running }
    XCTAssertEqual(opening.stops, 1)
    XCTAssertTrue(opening.clips.isEmpty)
    XCTAssertEqual(output.activations, 1)
    XCTAssertEqual(output.clips.first?.samples, [3.0 / 32_768])
    opening.lost?()
    XCTAssertTrue(output.running)
    XCTAssertEqual(player.active, latest)
    output.clips.first?.played()
    XCTAssertNil(player.active)
  }

  @MainActor func testRecordingWaitsForCancelledActivationAndRejectsTapsWhileWaiting() async throws {
    let id = try memo([[42]])
    let output = PlaybackProbe()
    output.delay = true
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    player.play(id, box: box)
    try await wait { output.reply != nil }
    var recording = false
    let start = Task {
      await player.stopAndWait()
      XCTAssertEqual(output.stops, 1)
      recording = true
    }
    try await wait { player.active == nil }
    XCTAssertFalse(player.preparing)
    XCTAssertFalse(recording)
    player.play(id, box: box)
    XCTAssertNil(player.active)
    output.reply?.resume(returning: true)
    await start.value
    XCTAssertTrue(recording)
    output.lost?()
    player.stop()
    await player.stopAndWait()
    XCTAssertEqual(output.activations, 1)
    XCTAssertEqual(output.stops, 1)
    XCTAssertEqual(output.starts, 0)
    XCTAssertFalse(player.failed)
  }

  @MainActor func testDismissingPlaybackRouteAfterCancellationCannotOpenMic() async throws {
    let id = try memo([[Int16](repeating: 91, count: 8_000)])
    let output = PlaybackProbe()
    output.delay = true
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    let mic = SyntheticMic()
    var requests = 0
    mic.onRequest = { requests += 1 }
    let recorder = WristRecorder(input: mic, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil, playback: player)
    courier.setActive(true)
    try await wait { courier.copies.first?.id == id }
    courier.listen(id)
    try await wait { output.reply != nil }
    courier.press()
    XCTAssertEqual(recorder.phase, .starting)
    await Task.yield()
    XCTAssertEqual(requests, 0)
    courier.press()
    XCTAssertEqual(recorder.phase, .idle)
    output.reply?.resume(returning: true)
    await player.stopAndWait()
    await courier.receiveBackground()
    XCTAssertEqual(output.stops, 1)
    XCTAssertEqual(output.starts, 0)
    XCTAssertEqual(requests, 0)
    XCTAssertFalse(mic.running)
    XCTAssertNil(recorder.pendingInput)
    courier.press()
    try await wait { mic.running }
    output.lost?()
    XCTAssertTrue(mic.running)
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(mic.starts, 1)
    XCTAssertEqual(try box.pending().entries.map(\.id), [id])
  }

  @MainActor func testLateCallbacksCannotTouchTheSameMemoReopenedOrTheNextRecording() async throws {
    let id = try memo([[Int16](repeating: 123, count: 16_000)])
    let old = PlaybackProbe()
    let next = PlaybackProbe()
    let player = WristPlayback(makeOutput: { old.activations == 0 ? old : next }, foreground: { true })
    player.play(id, box: box)
    try await wait { old.running }
    player.stop()
    player.play(id, box: box)
    try await wait { next.running }
    old.lost?()
    old.clips.last?.played()
    XCTAssertTrue(next.running)
    XCTAssertEqual(player.elapsed, 0)
    XCTAssertEqual(player.active, id)
    XCTAssertFalse(player.failed)
    await player.stopAndWait()
    next.clips.first?.played()
    next.lost?()
    XCTAssertNil(player.active)
    XCTAssertFalse(player.failed)
    XCTAssertEqual(next.stops, 1)
    XCTAssertEqual(old.stops, 1)
  }

  @MainActor func testForegroundLossAndInterruptionsNeverResumeOnTheirOwn() async throws {
    let id = try memo([[42]])
    let output = PlaybackProbe()
    var visible = false
    let player = WristPlayback(makeOutput: { output }, foreground: { visible })
    player.play(id, box: box)
    XCTAssertNil(player.active)
    XCTAssertEqual(output.activations, 0)
    visible = true
    output.delay = true
    player.play(id, box: box)
    try await wait { output.reply != nil }
    visible = false
    output.reply?.resume(returning: true)
    try await wait { player.active == nil }
    XCTAssertEqual(output.starts, 0)
    XCTAssertFalse(player.failed)
    visible = true
    output.delay = false
    player.play(id, box: box)
    try await wait { output.running }
    output.lost?()
    XCTAssertNil(player.active)
    XCTAssertTrue(player.failed)
    output.clips.last?.played()
    XCTAssertEqual(output.starts, 1)
    XCTAssertEqual(output.stops, 2)
  }

  @MainActor func testSilentEngineStopIsDetectedWithoutAPlaybackOrRouteCallback() async throws {
    let output = PlaybackProbe()
    let player = WristPlayback(makeOutput: { output }, foreground: { true })
    player.play(try memo([[42]]), box: box)
    try await wait { output.running }
    output.running = false
    try await wait { player.active == nil }
    XCTAssertTrue(player.failed)
    XCTAssertEqual(output.stops, 1)
    XCTAssertEqual(player.elapsed, 0)
  }

  @MainActor func testDroppingTheOwnerReleasesPlayingAndLateAcceptedSessions() async throws {
    let id = try memo([[42]])
    for opening in [true, false] {
      let output = PlaybackProbe()
      output.delay = opening
      var player: WristPlayback? = WristPlayback(makeOutput: { output }, foreground: { true })
      weak let previous = player
      player?.play(id, box: box)
      try await wait { opening ? output.reply != nil : output.running }
      player = nil
      try await wait { previous == nil }
      output.reply?.resume(returning: true)
      try await wait { output.stops == 1 }
      output.lost?()
      output.clips.first?.played()
      XCTAssertEqual(output.starts, opening ? 0 : 1)
      XCTAssertEqual(output.stops, 1)
    }
  }
}
