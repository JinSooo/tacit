import Foundation
import Testing
import CryptoKit
import AudioStore
import CollectorCore
@testable import Collector

@Test func modelPreparationUsesTheLocalRecoveryCommandAndReportsDownloadFailure() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let bun = root.appendingPathComponent("bun-fixture")
  let script = """
  #!/bin/sh
  [ "$#" = 2 ] && [ "$1" = "$RA_DATA_DIR/hub/src/cli.ts" ] && [ "$2" = recovery-models ] || exit 3
  [ -f "$RA_DATA_DIR/retry" ] && exit 0
  printf '%s\\n' 'audio_models_error:checksum' >&2
  exit 1
  """
  try script.write(to: bun, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bun.path)
  let config = Config(dataDir: root, repo: root.path, bun: bun.path)
  await #expect(throws: RecoveryModelDownloadError.checksum) { try await AudioModelDownload.prepareRecovery(config: config) }

  try Data().write(to: root.appendingPathComponent("retry"))
  try await AudioModelDownload.prepareRecovery(config: config)
}

@Test(arguments: [55.0, 65.0])
func recorderSplitsOnlyWhenNeitherTrackBridgesTheGap(systemStart: Double) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let end = Date(timeIntervalSince1970: 1_800_000_000)
  let audio = (0..<16000).map { Float(sin(Double($0) * 0.17) * 0.2) }
  try coordinator.save(audio, track: .sys, start: end.addingTimeInterval(-1), end: end, otherSpeechStart: nil)
  try coordinator.save(audio, track: .mic, start: end.addingTimeInterval(61), end: end.addingTimeInterval(62),
                       otherSpeechStart: end.addingTimeInterval(systemStart))
  // System speech was still buffered when the shorter mic segment completed.
  try coordinator.save(audio, track: .sys, start: end.addingTimeInterval(systemStart), end: end.addingTimeInterval(70), otherSpeechStart: nil)
  let all = try store.conversations()
  if systemStart < 60 {
    #expect(all.count == 1)
    #expect(all.first?.segments.count == 3)
  } else {
    #expect(all.count == 2)
    #expect(all.first { $0.status == .closed }?.segments.count == 1)
  }
}

@Test func recorderSplitsAtSixtySecondsDespiteDetectionDelay() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let end = Date(timeIntervalSince1970: 1_800_000_000)
  let audio = (0..<16000).map { Float(sin(Double($0) * 0.17) * 0.2) }

  // Window tail at 60.6 s. The VAD's lookback puts system speech at about 60.3 s.
  let systemStart = AudioPipeline.detectedSpeechStart(origin: end, tail: 969728, previousSpeechEnd: 960000)
  #expect(abs(systemStart.timeIntervalSince(end) - 60.294) < 0.000001)
  #expect(AudioPipeline.detectedSpeechStart(origin: end, tail: 512, previousSpeechEnd: 0) == end)
  #expect(AudioPipeline.detectedSpeechStart(origin: end, tail: 5632, previousSpeechEnd: 1024) == end.addingTimeInterval(0.064))

  try coordinator.save(audio, track: .sys, start: end.addingTimeInterval(-1), end: end, otherSpeechStart: nil)
  try coordinator.save(audio, track: .mic, start: end.addingTimeInterval(60.1), end: end.addingTimeInterval(61.1),
                       otherSpeechStart: systemStart)
  try coordinator.save(audio, track: .sys, start: systemStart, end: end.addingTimeInterval(62), otherSpeechStart: nil)
  let all = try store.conversations()
  #expect(all.count == 2)
  #expect(all.first { $0.status == .closed }?.segments.count == 1)
  #expect(all.first { $0.status == .open }?.segments.count == 2)
}

@Test func shutdownDoesNotHangWhenAudioQueueIsBlocked() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }

  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  let coordinator = AudioCoordinator(
    config: Config(dataDir: root, bun: ""),
    openStore: { dir in
      entered.signal()
      _ = release.wait(timeout: .now() + 5)
      return try AudioStore(dataDirectory: dir, key: SymmetricKey(size: .bits256))
    }
  )

  coordinator.update(enabled: true)
  #expect(entered.wait(timeout: .now() + 2) == .success)

  let started = Date()
  let finishedCleanly = coordinator.shutdown(timeout: 0.15)
  #expect(!finishedCleanly)
  #expect(Date().timeIntervalSince(started) < 0.8)

  release.signal()
}

@Test func shutdownCompletesCleanlyWhenIdle() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  #expect(coordinator.shutdown(timeout: 1.0))
}

@Test func microphoneDeviceObserverStopsSafelyWhenCalledOnCallbackQueue() throws {
  let queue = DispatchQueue(label: "test.audio.device-observer")
  let observer = MicrophoneDeviceObserver(queue: queue) {}
  try queue.sync {
    try observer.observe(systemDefault: false)
    observer.stop()
  }
}

@Test func savedAudioCleanupPreviewDoesNotOpenStorageWithoutAnExplicitRequest() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), openStore: { _ in
    Issue.record("Opening maintenance must not open an audio store")
    throw AudioError.invalidPath
  })
  #expect(try await coordinator.reclaimableAudio()?.bytes == 0)
  #expect(!FileManager.default.fileExists(atPath: root.path))
  let existing = root.appendingPathComponent("audio")
  try FileManager.default.createDirectory(at: existing, withIntermediateDirectories: true)
  #expect(try await coordinator.reclaimableAudio() == nil)
  #expect(try FileManager.default.contentsOfDirectory(atPath: existing.path).isEmpty)
}
