import Foundation
import Testing
import CryptoKit
import AudioStore
import CollectorCore
@testable import Collector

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
