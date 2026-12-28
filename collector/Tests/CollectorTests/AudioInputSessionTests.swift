import CollectorCore
import Foundation
import Testing
@testable import Collector

private final class TestDevice: AudioInput {
  let buffer: CaptureBuffer
  var failStart = false
  var stops = 0
  private var batcher = PCMBatcher()
  private var host: UInt64 = 1
  init(_ buffer: CaptureBuffer) { self.buffer = buffer }
  func start() throws {
    if failStart { throw AudioCaptureError("fixture input unavailable") }
  }
  func write(_ frames: [Float]) {
    batcher.append(frames, rate: 16000, host: host, ticksPerSecond: 16000) {
      buffer.append($0, rate: $1, host: $2)
    }
    host += UInt64(frames.count)
  }
  func stop() {
    stops += 1
    batcher.flush { buffer.append($0, rate: $1, host: $2) }
  }
}

private final class TestPipeline: AudioFrameSink {
  let activeSpeechStart: Date? = nil
  var received: [Float] = []
  var atFlush: [Int] = []
  var failAccept = false
  func accept(_ samples: [Float], rate: Double, host: UInt64) throws {
    if failAccept { throw AudioCaptureError("fixture processing failure") }
    received += samples
  }
  func flush() { atFlush.append(received.count) }
}

private final class InputFixture {
  let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let queue = DispatchQueue(label: "test.audio.inputs")
  let base = Date(timeIntervalSince1970: 1_800_000_000)
  var elapsed: TimeInterval = 0
  var now: Date { base.addingTimeInterval(elapsed) }
  lazy var mic = session(.mic)
  lazy var system = session(.sys)
  func session(_ track: AudioTrack) -> AudioInputSession {
    AudioInputSession(track: track, queue: queue, directory: directory, clock: { [unowned self] in self.now })
  }
  func open(_ session: AudioInputSession, fail: Bool = false) throws -> (TestDevice, TestPipeline) {
    var device: TestDevice?
    let sink = TestPipeline()
    session.start(at: now) { buffer in
      let source = TestDevice(buffer)
      source.failStart = fail
      device = source
      return (source, sink)
    }
    return (try #require(device), sink)
  }
  func cleanup() {
    queue.sync {
      mic.suspend(.off, at: now)
      system.suspend(.off, at: now)
    }
    queue.sync {}
    try? FileManager.default.removeItem(at: directory)
  }
}

@Test(arguments: [AudioTrack.mic, .sys])
func stoppingInputDrainsQueuedPCMAndPartialTailOnlyOnce(track: AudioTrack) throws {
  let fixture = InputFixture()
  defer { fixture.cleanup() }
  let pcm = (0..<(8192 + 7936)).map { Float($0) / 16000 }
  let (device, pipeline) = try fixture.queue.sync {
    let session = track == .mic ? fixture.mic : fixture.system
    let (device, pipeline) = try fixture.open(session)
    // Stop before the async delivery can run. The 496 ms tail is still in PCMBatcher.
    device.write(Array(pcm.prefix(8192)))
    device.write(Array(pcm.dropFirst(8192)))
    session.suspend(.off, at: fixture.now)
    #expect(device.stops == 1)
    #expect(pipeline.atFlush == [pcm.count])
    #expect(!session.running)
    return (device, pipeline)
  }
  device.buffer.append([-1], rate: 16000, host: 1)
  device.buffer.fail()
  fixture.queue.sync { #expect(pipeline.received == pcm) }
}

@Test func microphoneRevokedAgainBeforeTheFirstFrameStillStopsTheDevice() throws {
  let fixture = InputFixture()
  defer { fixture.cleanup() }
  try fixture.queue.sync {
    let mic = fixture.mic
    #expect(!mic.enforceMicrophoneAccess(.undetermined, at: fixture.now))
    #expect(!mic.running && mic.report.phase == .preparing)
    #expect(!mic.enforceMicrophoneAccess(.denied, at: fixture.now))
    #expect(mic.report.phase == .denied)
    #expect(mic.enforceMicrophoneAccess(.granted, at: fixture.now))
    let (device, _) = try fixture.open(mic)
    #expect(mic.running && mic.report.phase == .denied)
    #expect(!mic.enforceMicrophoneAccess(.denied, at: fixture.now))
    #expect(!mic.running && device.stops == 1)
    #expect(!mic.enforceMicrophoneAccess(.denied, at: fixture.now))
    #expect(device.stops == 1)
  }
}

@Test func failedTapAndStalledMicRecoverSeparatelyWithoutLosingWorkingTrack() throws {
  let fixture = InputFixture()
  defer { fixture.cleanup() }
  let (mic, pipeline) = try fixture.queue.sync {
    let mic = try fixture.open(fixture.mic)
    let (tap, _) = try fixture.open(fixture.system, fail: true)
    #expect(!fixture.system.running && tap.stops == 1)
    #expect(fixture.system.report.phase == .unavailable)
    mic.0.buffer.append([0.2], rate: 16000, host: 1)
    return mic
  }
  let (tap, other) = try fixture.queue.sync {
    #expect(mic.stops == 0 && pipeline.received == [0.2])
    #expect(fixture.mic.report.phase == .receiving)
    fixture.elapsed = 1
    let tap = try fixture.open(fixture.system)
    #expect(fixture.system.report.phase == .unavailable)
    tap.0.buffer.heardCallback()
    fixture.system.tick(at: fixture.now, expectingFrames: true)
    #expect(fixture.system.report.recoveredAt == fixture.now)
    fixture.elapsed = 5
    fixture.mic.tick(at: fixture.now, expectingFrames: true)
    #expect(fixture.mic.report.phase == .stalled)
    #expect(fixture.mic.report.interruptedAt == fixture.base)
    #expect(!fixture.mic.canStart(at: fixture.now))
    tap.0.buffer.append([0.5], rate: 16000, host: 2)
    return tap
  }
  try fixture.queue.sync {
    #expect(tap.stops == 0 && other.received == [0.5])
    fixture.elapsed = 6
    let (replacement, _) = try fixture.open(fixture.mic)
    mic.buffer.fail()
    replacement.buffer.append([0.4], rate: 16000, host: 3)
  }
  fixture.queue.sync {
    #expect(fixture.mic.running && fixture.mic.report.phase == .receiving)
    #expect(fixture.mic.report.recoveredAt == fixture.now)
    #expect(fixture.system.running)
  }
}

@Test func idlePlaybackDoesNotRebuildTapButMissingCallbacksDuringPlaybackDo() throws {
  let fixture = InputFixture()
  defer { fixture.cleanup() }
  try fixture.queue.sync {
    let (tap, _) = try fixture.open(fixture.system)
    fixture.elapsed = 120
    fixture.system.tick(at: fixture.now, expectingFrames: false)
    #expect(fixture.system.report.phase == .idle && tap.stops == 0)
    fixture.elapsed = 121
    fixture.system.tick(at: fixture.now, expectingFrames: true)
    fixture.elapsed = 126
    tap.buffer.heardCallback()
    fixture.system.tick(at: fixture.now, expectingFrames: true)
    #expect(fixture.system.report.phase == .receiving && tap.stops == 0)
    fixture.elapsed = 131
    fixture.system.tick(at: fixture.now, expectingFrames: true)
    #expect(fixture.system.report.phase == .stalled && tap.stops == 1)
  }
}

@Test func backlogIsBoundedIndependentlyAndManualResumeDoesNotWaitForRetry() throws {
  let fixture = InputFixture()
  defer { fixture.cleanup() }
  try fixture.queue.sync {
    let (tap, _) = try fixture.open(fixture.system)
    let (mic, _) = try fixture.open(fixture.mic)
    for i in 0...CaptureBuffer.capacity { tap.buffer.append([0.1], rate: 16000, host: UInt64(i)) }
    mic.buffer.append([0.2], rate: 16000, host: 1)
  }
  try fixture.queue.sync {
    #expect(fixture.system.report.phase == .overloaded)
    #expect(fixture.mic.report.phase == .receiving)
    fixture.system.suspend(.off, at: fixture.now)
    let (tap, sink) = try fixture.open(fixture.system)
    #expect(fixture.system.running && fixture.system.report.interruptedAt == nil)
    tap.buffer.append([0.25], rate: 16000, host: 3)
    #expect(fixture.system.reconfigure(at: fixture.now))
    #expect(sink.atFlush == [1] && tap.stops == 1)
  }
}

@Test func mutedMicReopensOnceUntilRealSoundReturns() throws {
  let fixture = InputFixture()
  defer { fixture.cleanup() }
  var device = try fixture.queue.sync { try fixture.open(fixture.mic).0 }
  for second in 0...50 {
    try fixture.queue.sync {
      fixture.elapsed = Double(second)
      fixture.mic.tick(at: fixture.now, expectingFrames: true)
      if !fixture.mic.running {
        if second == 15 {
          #expect(fixture.mic.report.phase == .silent && !fixture.mic.canStart(at: fixture.now))
          return
        }
        #expect(second == 16)
        device = try fixture.open(fixture.mic).0
      }
      if second == 50 { #expect(fixture.mic.report.phase == .silent) }
      device.buffer.append([second == 50 ? 0.01 : 0], rate: 16000, host: UInt64(second))
    }
  }
  fixture.queue.sync {
    #expect(fixture.mic.report.phase == .receiving)
    #expect(fixture.mic.report.recoveredAt == fixture.now)
  }
}

@Test(arguments: [AudioTrack.mic, .sys])
func reopeningAfterTwoStartCrashesIsolatesOneInputUntilExplicitRetry(track: AudioTrack) throws {
  let fixture = InputFixture()
  defer { fixture.cleanup() }
  try fixture.queue.sync {
    // A single previous crash on the other input may retry automatically.
    let other: AudioTrack = track == .mic ? .sys : .mic
    try RecordingStartGuard(dataDirectory: fixture.directory, track: other).begin()
    try RecordingStartGuard(dataDirectory: fixture.directory, track: track).begin()
    let previousLaunch = RecordingStartGuard(dataDirectory: fixture.directory, track: track)
    previousLaunch.prepareAutomaticRetry()
    try previousLaunch.begin()
    let isolated = track == .mic ? fixture.mic : fixture.system
    let healthy = track == .mic ? fixture.system : fixture.mic
    let working = try fixture.open(healthy).0
    for seconds in [0, 1, 61, 3600] {
      fixture.elapsed = Double(seconds)
      isolated.start(at: fixture.now) { _ in
        Issue.record("Startup protection must run before opening a device")
        throw AudioCaptureError("protected")
      }
      #expect(isolated.report.phase == .blocked && !isolated.running)
      #expect(healthy.running && working.stops == 0)
    }
    try isolated.allowManualStart()
    let resumed = try fixture.open(isolated).0
    #expect(isolated.report.phase == .blocked)
    resumed.buffer.append([0.1], rate: 16000, host: 1)
  }
  fixture.queue.sync {
    let recovered = track == .mic ? fixture.mic : fixture.system
    #expect(recovered.running && recovered.report.phase == .receiving)
    #expect(recovered.report.interruptedAt == fixture.base && recovered.report.recoveredAt == fixture.now)
    #expect(!RecordingStartGuard(dataDirectory: fixture.directory, track: track).blocked)
  }
}
