import AudioStore
import CollectorCore
import CryptoKit
import Darwin
import Foundation
import Testing
@testable import Collector

/// Optional system integration. Pass TACIT_CAPTURE_MODELS pointing to the speech
/// model directory and TACIT_CAPTURE_PCM to a synthetic mono 16 kHz signed
/// little-endian Int16 file with speech in the first 1.6 seconds.
/// The coordinator checks all AudioModelDownload.files before opening inputs.
private final class ReplayDevice: AudioInput {
  let buffer: CaptureBuffer
  var stopped = false
  var tail = [Float]()
  init(_ buffer: CaptureBuffer) { self.buffer = buffer }
  func start() {}
  func stop() {
    stopped = true
    if !tail.isEmpty {
      var scale = mach_timebase_info_data_t()
      mach_timebase_info(&scale)
      let duration = Double(tail.count) / 16000
      let ticks = UInt64(duration * 1e9 * Double(scale.denom) / Double(scale.numer))
      buffer.append(tail, rate: 16000, host: mach_absolute_time() - ticks)
    }
  }
}

private final class ReplayHardware {
  var input: UInt32 = 100
  var output: UInt32 = 200
  var processes = [MeetingProcess(id: 30, bundle: "us.zoom.xos", input: true, output: true)]
  var triggers: (devices: () -> Void, activity: () -> Void)?
  var microphones = [ReplayDevice]()
  var taps = [ReplayDevice]()
  var processIDs = [[UInt32]]()
  var reads = 0
  var provider: AudioInputProvider {
    AudioInputProvider(selection: { _ in (self.input, "fixture") }, defaultOutput: { self.output },
                       playing: { _ in false }, processes: { self.reads += 1; return self.processes },
                       microphone: { buffer, _ in
      let microphone = ReplayDevice(buffer)
      self.microphones.append(microphone)
      return microphone
    }, tap: { buffer, ids in
      let tap = ReplayDevice(buffer)
      self.taps.append(tap)
      self.processIDs.append(ids)
      return tap
    }, observe: { queue, activity, devices in
      self.triggers = ({ queue.async(execute: devices) }, { queue.async(execute: activity) })
      return nil
    })
  }
}

private let replayEnvironment = ProcessInfo.processInfo.environment

@Test(.enabled(if: replayEnvironment["TACIT_CAPTURE_MODELS"] != nil && replayEnvironment["TACIT_CAPTURE_PCM"] != nil))
func stoppingOrChangingInputKeepsTheLastCompleteSpeechWindow() throws {
  let models = URL(fileURLWithPath: try #require(replayEnvironment["TACIT_CAPTURE_MODELS"]))
  let path = models.appendingPathComponent("silero_vad.onnx").path
  let pcm = try Data(contentsOf: URL(fileURLWithPath: #require(replayEnvironment["TACIT_CAPTURE_PCM"])))
  let speech = pcm.withUnsafeBytes { $0.bindMemory(to: Int16.self).prefix(25_600).map { Float($0) / 32768 } }
  try #require(speech.count == 25_600) // 50 complete detection windows at 16 kHz.
  let input = speech.flatMap { [$0, $0, $0] }
  let reference = try PCMResampler(rate: 48_000)
  let complete = try reference.convert(input) + reference.finish()

  func capture(_ samples: [Float], rate: Double, changeRate: Bool = false) throws -> [[Float]] {
    var segments: [[Float]] = []
    var indicated: [Bool] = []
    let pipeline = try AudioPipeline(modelPath: path, emit: { audio, _, _ in
      segments.append(audio)
    }, level: { _, _, _ in }, meter: { _, speaking in indicated.append(speaking) })
    let host = mach_absolute_time()
    try pipeline.accept(samples, rate: rate, host: host)
    #expect(indicated == [pipeline.speechActive])
    if changeRate {
      var scale = mach_timebase_info_data_t()
      try #require(mach_timebase_info(&scale) == KERN_SUCCESS)
      let ticks = UInt64(Double(samples.count) / rate * 1e9 * Double(scale.denom) / Double(scale.numer))
      try pipeline.accept([Float](repeating: 0.00001, count: 512), rate: 16_000, host: host + ticks)
    }
    try pipeline.flush()
    let count = segments.count
    try pipeline.flush()
    #expect(segments.count == count)
    return segments
  }

  let expected = try capture(complete, rate: 16_000)
  try #require(!expected.isEmpty)
  for change in [false, true] {
    let actual = try capture(input, rate: 48_000, changeRate: change)
    #expect(actual.map(\.count) == expected.map(\.count))
    let identical = actual == expected
    #expect(identical)
  }
}

@Test(.enabled(if: replayEnvironment["TACIT_CAPTURE_MODELS"] != nil && replayEnvironment["TACIT_CAPTURE_PCM"] != nil))
func replaySyntheticSpeechThroughDevicesWakePauseVADAndEncryptedStorage() async throws {
  guard #available(macOS 14.2, *) else { return }
  let models = URL(fileURLWithPath: try #require(replayEnvironment["TACIT_CAPTURE_MODELS"]))
  let missing = AudioModelDownload.files.filter { !FileManager.default.fileExists(atPath: models.appendingPathComponent($0).path) }
  try #require(missing.isEmpty, "TACIT_CAPTURE_MODELS is missing required speech models: \(missing.joined(separator: ", "))")
  let pcm = try Data(contentsOf: URL(fileURLWithPath: #require(replayEnvironment["TACIT_CAPTURE_PCM"])))
  let speech = pcm.withUnsafeBytes { $0.bindMemory(to: Int16.self).prefix(25_600).map { Float($0) / 32768 } }
  let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: directory) }
  try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  try FileManager.default.createSymbolicLink(at: directory.appendingPathComponent("models"), withDestinationURL: models)
  let store = try AudioStore(dataDirectory: directory, key: SymmetricKey(size: .bits256))
  let secondStore = try AudioStore(dataDirectory: directory.appendingPathComponent("target"), key: SymmetricKey(size: .bits256))
  let hardware = ReplayHardware()
  let gate = RemoteSwitchWriteGate()
  gate.setPaused(true) // no hub, worker or maintenance activity in this test
  let coordinator = AudioCoordinator(config: Config(dataDir: directory, bun: ""), writeGate: gate,
                                     openStore: { _ in secondStore }, initialStorage: (.local, store), inputs: hardware.provider)
  defer { coordinator.shutdown() }
  func update(_ enabled: Bool, access: CaptureStateObservation.Permission = .granted, wake: Bool = false) async {
    coordinator.update(enabled: enabled, access: access, afterWake: wake)
    _ = await coordinator.isSettledForSwitch()
  }
  // Waiting for the first permission prompt must not open a silent microphone.
  await update(true, access: .undetermined)
  hardware.triggers?.devices()
  _ = await coordinator.isSettledForSwitch()
  #expect(hardware.microphones.isEmpty)
  #expect(coordinator.captureReport().mic.phase == .preparing)
  #expect(hardware.taps.count == 1 && store.allowsRelisten)
  await update(true, access: .denied)
  #expect(hardware.microphones.isEmpty && coordinator.captureReport().mic.phase == .denied)
  #expect(hardware.taps.first?.stopped == false && !store.allowsRelisten)
  await update(true)
  #expect(store.allowsRelisten)
  let originalMic = try #require(hardware.microphones.first)
  let originalTap = try #require(hardware.taps.first)
  #expect(hardware.processIDs == [[30]])
  hardware.triggers?.devices()
  _ = await coordinator.isSettledForSwitch()
  #expect(!originalMic.stopped && !originalTap.stopped)
  // A muted device can flush digital silence on a route change. It must not
  // create a conversation for the transcription worker to interpret.
  originalMic.tail = Array(repeating: 0, count: 25_600)
  originalTap.tail = originalMic.tail
  hardware.input += 1
  hardware.triggers?.devices()
  _ = await coordinator.isSettledForSwitch()
  #expect(originalMic.stopped && !originalTap.stopped)
  let replacement = try #require(hardware.microphones.last)
  hardware.output += 1
  hardware.triggers?.devices()
  _ = await coordinator.isSettledForSwitch()
  #expect(!replacement.stopped && originalTap.stopped)
  #expect(try store.conversations().isEmpty)
  await update(true, access: .denied)
  #expect(replacement.stopped && coordinator.captureReport().mic.phase == .denied)
  #expect(hardware.taps.last?.stopped == false)
  await update(true, wake: true)
  #expect(hardware.microphones.count == 3 && hardware.taps.count == 3)
  hardware.processes.removeAll()
  hardware.triggers?.activity()
  _ = await coordinator.isSettledForSwitch()
  #expect(hardware.processIDs.last == [])
  hardware.processes = [.init(id: 31, bundle: "us.zoom.xos", input: true, output: false)]
  hardware.triggers?.activity()
  _ = await coordinator.isSettledForSwitch()
  #expect(hardware.processIDs.last == [31])
  let mic = try #require(hardware.microphones.last)
  let tap = try #require(hardware.taps.last)
  hardware.processes = [.init(id: 31, bundle: "us.zoom.xos", input: true, output: true)]
  hardware.triggers?.activity()
  _ = await coordinator.isSettledForSwitch()
  #expect(!tap.stopped && hardware.taps.last === tap)
  mic.tail = speech
  tap.tail = speech
  let before = hardware.reads
  await update(false)
  #expect(hardware.reads == before && mic.stopped && tap.stopped)
  #expect(coordinator.captureReport() == AudioCaptureReport())
  let all = try store.conversations()
  let saved = try #require(all.first)
  #expect(all.count == 1 && saved.status == .closed && saved.meeting_apps == ["us.zoom.xos"])
  #expect(Set(saved.segments.map(\.track)) == [.mic, .sys])
  for segment in saved.segments {
    let samples = try store.readSamples(segment.file, meta: saved)
    #expect(samples.count > 16_000)
    #expect(AudioPipeline.dbfs(samples) > -50)
  }
  await update(false, wake: true)
  #expect(hardware.reads == before)
  await update(true)
  #expect(hardware.microphones.count == 4 && hardware.taps.count == 6)
  #expect(hardware.processIDs.last == [31])

  // The only pending audio sits on the device side of the callback boundary.
  let outgoing = try #require(hardware.microphones.last)
  outgoing.tail = speech
  let target = HubBinding(generation: 2, target: .local, phase: .local).route
  try coordinator.publishSwitch(to: target) {
    #expect(outgoing.stopped && hardware.taps.last?.stopped == true)
    let closed = try store.conversations()
    let target = try secondStore.conversations()
    #expect(closed.count == 2 && closed.allSatisfy { $0.status == .closed })
    #expect(target.isEmpty)
  }
  let incoming = try #require(hardware.microphones.last)
  #expect(incoming !== outgoing && !incoming.stopped)
  outgoing.buffer.append(speech, rate: 16000, host: mach_absolute_time())
  await update(false)
  #expect(try secondStore.conversations().isEmpty)
  #expect(coordinator.segmentCutStore() === secondStore)
  await update(true)
  enum CommitError: Error { case interrupted }
  do {
    try coordinator.publishSwitch(to: .local) { throw CommitError.interrupted }
    Issue.record("A failed commit must propagate")
  } catch CommitError.interrupted {}
  #expect(coordinator.segmentCutStore() === secondStore)
  #expect(hardware.microphones.last?.stopped == false && hardware.taps.last?.stopped == false)
  hardware.taps.last?.tail = speech
  await update(false)
  #expect(try secondStore.conversations().first?.segments.map(\.track) == [.sys])
  #expect(try store.conversations().count == 2)
}

/// Optional read-only check on a Mac with Core Audio. No tap, audio input,
/// device setting, app identifier or device name is recorded by this test.
@Test(.enabled(if: replayEnvironment["TACIT_CHECK_AUDIO_OBSERVERS"] == "1"))
func liveAudioObserverRegistrationDoesNotRequireOpeningInputs() throws {
  guard #available(macOS 14.2, *) else { return }
  let queue = DispatchQueue(label: "test.tacit.observer")
  let watcher = MicrophoneDeviceObserver(queue: queue, activityChanged: {}, changed: {})
  defer { watcher.stop() }
  try watcher.observe(systemDefault: true)
  try watcher.observe(systemDefault: false)
  let ids = Set(meetingProcesses().map(\.id))
  let initial = watcher.watchMeetings(ids)
  let removed = watcher.watchMeetings(nil)
  let restored = watcher.watchMeetings(ids)
  #expect(initial && removed && restored)
  print("Audio observer registration: supported processes present = \(!ids.isEmpty)")
}
