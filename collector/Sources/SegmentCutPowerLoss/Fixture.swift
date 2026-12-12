@testable import AudioStore
import CollectorCore
import CryptoKit
import Foundation

struct Failure: Error, CustomStringConvertible {
  let description: String
  init(_ message: String) { description = message }
}

func check(_ condition: Bool, _ message: String) throws {
  if !condition { throw Failure(message) }
}

// M03's one-second, two-track fixture. Keep the oracle outside the store so
// that neither a damaged journal nor a rebuilt manifest can change the answer.
struct Baseline: Codable {
  static let frames = 16_000
  static let cut = 4_000..<12_000
  static let ranges = [0..<cut.lowerBound, cut, cut.upperBound..<frames]
  let meta: AudioMetadata
  let plan: SegmentCutPlan
  let samples: [String: Data]
  let ciphertextHashes: [String: Data]

  static func seed(_ root: URL) throws {
    let fm = FileManager.default
    try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try check(try fm.contentsOfDirectory(atPath: root.path).isEmpty, "seed requires an empty directory")
    let key = SymmetricKey(size: .bits256)
    try key.withUnsafeBytes { try Data($0).write(to: root.appendingPathComponent("test.key"), options: .withoutOverwriting) }
    let store = try AudioStore(dataDirectory: root, key: key)
    let start = Date(timeIntervalSince1970: 1_800_000_000), end = start.addingTimeInterval(1)
    var meta = AudioMetadata(start: start)
    meta.meeting_periods = []
    var samples = [String: Data](), hashes = [String: Data]()
    for track in [AudioTrack.mic, .sys] {
      let file = track.rawValue + "-0001.enc"
      // Continuous tones can decode a few ULPs apart across AudioToolbox
      // processes. Stagger impulses on both sides and inside the cut so we
      // can keep a strict bit comparison across process restarts.
      let offset = track == .mic ? 800 : 1_400
      let input: [Float] = (0..<frames).map { $0 % 2_000 == offset ? 0.8 : 0 }
      try store.capture(input, file: file, meta: meta, start: start, end: end)
      meta.segments.append(.init(file: file, track: track, start: start, end: end, dbfs: -13))
      let disk = try store.disk(for: meta)
      let timing = try store.timing(file, on: disk)
      let decoded = try AudioCodec.decode(store.readSegment(file, meta: meta))
      let valid = try timing.validSamples(decoded, priming: AudioCodec.measuredPriming)
      let legacy = WorkerLogic.trimPadding(decoded)
      try check(valid.count == frames && legacy.prefix(frames).elementsEqual(valid), "invalid first decode")
      for range in ranges {
        try check(valid[range].contains { abs($0) > 0.1 }, "missing test signal")
      }
      // Legacy playback includes the AAC tail. Compare that too on rollback.
      samples[file] = legacy.withUnsafeBytes { Data($0) }
      hashes[file] = timing.ciphertext
    }
    meta.t_end = LocalTime.iso(end)
    try meta.transition(to: .closed, at: end)
    try meta.transition(to: .done, at: end)
    let transcript = ULID.make()
    meta.recordSavedTranscript(transcript)
    try store.writeMetadata(meta)
    let lines = ranges.map { range in
      var line = TranscriptLine(segment: meta.segments[0], local: "", text: "合成")
      line.clipFrames = range
      return line
    }
    try store.saveSegmentLocators(lines, for: meta, rootID: transcript)
    let epoch = Int64(start.timeIntervalSince1970 * 1e6)
    let plan = SegmentCutPlan(hub: "lab", opID: UUID().uuidString, mapping: try store.segmentMapping(for: meta),
                              newGeneration: 1, cutUs: (epoch + 250_000)..<(epoch + 750_000), lineIndices: [1])
    let baseline = Baseline(meta: meta, plan: plan, samples: samples, ciphertextHashes: hashes)
    // Make seed durable before injecting any faults, including the first write.
    let disk = try store.disk(for: meta)
    for url in try fm.contentsOfDirectory(at: disk.directory, includingPropertiesForKeys: nil)
      + [root.appendingPathComponent("test.key")] {
      let handle = try FileHandle(forWritingTo: url)
      try handle.synchronize()
      try handle.close()
    }
    for dir in [disk.directory, disk.directory.deletingLastPathComponent(), store.root] { try disk.sync(dir) }
    try disk.publish(JSONEncoder().encode(baseline), to: root.appendingPathComponent("baseline.json"))
    try disk.sync(root.deletingLastPathComponent())
  }
}

enum Decision: String { case commit, abort, unknown }

struct Fixture {
  let root: URL
  let baseline: Baseline
  let store: AudioStore
  let disk: CutDisk
  var meta: AudioMetadata { baseline.meta }
  var plan: SegmentCutPlan { baseline.plan }
  var commitURL: URL { root.appendingPathComponent("commit") }
  var installURL: URL { root.appendingPathComponent("installed") }

  init(_ root: URL) throws {
    self.root = root
    baseline = try JSONDecoder().decode(Baseline.self, from: Data(contentsOf: root.appendingPathComponent("baseline.json")))
    let key = try Data(contentsOf: root.appendingPathComponent("test.key"))
    try check(key.count == 32, "invalid test key")
    store = try AudioStore(dataDirectory: root, key: SymmetricKey(data: key))
    disk = try store.disk(for: baseline.meta)
    try check(try disk.exists(disk.directory), "missing fixture")
  }

  // Simulate S's durable, idempotent install. A crash just after textSwapped
  // can replay the callback. Only the first call may publish an installation.
  func installationID() throws -> UInt64? {
    guard try disk.exists(installURL) else { return nil }
    let installed = try JSONDecoder().decode(SegmentProgress.self, from: disk.bytes(installURL))
    try check(installed.opID == plan.opID && installed.seq == 7 && installed.newGeneration == 1
              && installed.phase == .switched && installed.originID == meta.id
              && installed.manifestVersion == (try disk.bytes(commitURL)), "wrong installation")
    let attrs = try FileManager.default.attributesOfItem(atPath: installURL.path)
    guard let id = attrs[.systemFileNumber] as? NSNumber else { throw Failure("missing installation ID") }
    return id.uint64Value
  }

  var barriers: SegmentCutBarriers {
    SegmentCutBarriers(drain: { _ in }, install: { progress in
      if try installationID() == nil {
        try disk.publish(JSONEncoder().encode(progress), to: installURL)
      }
      try check(try installationID() != nil, "install missing")
      return []
    }, acknowledge: { _ in try check(try installationID() != nil, "ack without install") })
  }

  func run(_ decision: Decision, checkpoint: @escaping (String) -> Void) throws {
    try check(try !disk.exists(disk.stateURL) && !disk.exists(commitURL) && !disk.exists(installURL)
              && !disk.exists(disk.directory.appendingPathComponent(".cut-write")), "run requires a fresh seed")
    var instrumented = disk
    instrumented.checkpoint = checkpoint
    let proof = try store.prepare(plan, for: meta, barriers: barriers, on: instrumented)
    guard proof.phase == .prepared, let version = proof.manifestVersion else { throw Failure("missing proof") }
    let result: SegmentDecision
    if decision == .commit {
      // Like M03, commit only after prepare returns. Keep the peer's proof
      // independent of the local journal, including during the first blocked write.
      try disk.publish(version, to: commitURL)
      result = .committed(seq: 7, manifestVersion: version)
    } else {
      result = .aborted
    }
    _ = try store.resolve(proof, decision: result, barriers: barriers, on: instrumented)
  }
}
