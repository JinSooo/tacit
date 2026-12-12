@testable import AudioStore
import Foundation

extension Fixture {
  private func assertBlocked() throws {
    for segment in meta.segments {
      do {
        _ = try store.readSamples(segment.file, meta: meta)
        throw Failure("samples escaped fence")
      } catch SegmentCutError.blocked {}
      do {
        _ = try store.readSegment(segment.file, meta: meta)
        throw Failure("AAC escaped fence")
      } catch SegmentCutError.blocked {}
    }
  }

  private func checkOriginals() throws {
    for segment in meta.segments {
      let bytes = try disk.bytes(disk.directory.appendingPathComponent(segment.file))
      try check(CutDisk.digest(bytes) == baseline.ciphertextHashes[segment.file], "original ciphertext changed")
    }
  }

  private func checkSamples(committed: Bool) throws {
    try check(try store.readMetadata(at: disk.directory, readOnly: true) == meta, "metadata changed")
    let mapping = try store.segmentMapping(for: meta)
    try check(mapping.generation == (committed ? 1 : 0) && mapping.lines.map(\.index) == (committed ? [0, 2] : [0, 1, 2]),
              "wrong generation or surviving lines")
    for segment in meta.segments {
      let file = segment.file
      guard let first = baseline.samples[file], first.count >= Baseline.frames * 4 else { throw Failure("missing baseline") }
      let actual = try store.readSamples(file, meta: meta)
      try check(actual.count * 4 == (committed ? Baseline.frames * 4 : first.count), "wrong frame count for \(file)")
      try first.withUnsafeBytes { bytes in
        for i in actual.indices {
          let expected: UInt32 = committed && Baseline.cut.contains(i) ? 0
            : bytes.loadUnaligned(fromByteOffset: 4 * i, as: UInt32.self)
          if actual[i].bitPattern != expected { throw Failure("\(file) differs at frame \(i)") }
        }
      }
    }
  }

  private func checkFiles(_ state: CutJournal, committed: Bool) throws {
    let fm = FileManager.default
    let names = try Set(fm.contentsOfDirectory(atPath: disk.directory.path))
    var expected: Set<String> = ["meta.json"]
    if !state.receipts.isEmpty { expected.formUnion([".cut-fence", ".cut-state"]) }
    if committed {
      // .cut-1 is the live lossless generation, not a staging directory.
      guard let head = state.active, head.generation == 1 else { throw Failure("missing active generation") }
      let files = try store.audioFiles(meta)
      let folder = try disk.folder(1)
      let published = try Set(fm.contentsOfDirectory(atPath: folder.path).map { ".cut-1/" + $0 })
      try check(files.count == 4 && published == files.union([".cut-1/manifest"]), "unexpected generation files")
      expected.insert(".cut-1")
    } else {
      try check(state.active == nil, "aborted generation active")
      try checkOriginals()
      expected.insert(".cut-lines")
      for s in meta.segments { expected.formUnion([s.file, s.file + ".timing"]) }
    }
    try check(names == expected, "unexpected recording files: \(names.symmetricDifference(expected).sorted())")
  }

  func verify(_ decision: Decision) throws -> [String: Any] {
    let before = try disk.journal()
    if before.blocked { try assertBlocked() }
    let committed = try disk.exists(commitURL)
    let priorInstall = try installationID()
    let phase = before.progress?.phase ?? before.receipts[plan.opID]?.phase
    if phase != .switched {
      try check((priorInstall != nil) == (phase == .purging || phase == .cleaned || phase == .acked),
                "install disagrees with journal")
    }
    if decision == .unknown {
      try check(before.blocked && before.progress?.seq == nil, "unknown needs an undecided fence")
      try checkOriginals()
    } else if decision == .abort {
      try check(!committed, "cannot abort a committed cut")
    }
    let results = try store.recoverSegmentCuts(decide: { progress in
      try check(progress.opID == plan.opID, "unexpected operation")
      if decision == .unknown { return .unknown }
      guard committed else { return .aborted }
      return .committed(seq: 7, manifestVersion: try disk.bytes(commitURL))
    }, barriers: barriers)

    let reopened = try Fixture(root)
    let after = try reopened.disk.journal()
    let receipt = after.receipts[plan.opID]
    let final = after.progress?.phase ?? receipt?.phase
    let installation = try reopened.installationID()
    if let priorInstall { try check(installation == priorInstall, "installation replaced on replay") }
    try check(try !disk.exists(disk.directory.appendingPathComponent(".cut-write")), "unpublished write remains")
    if decision == .unknown {
      try check(after.blocked && after.progress == before.progress && results.first == before.progress
                && installation == nil && receipt == nil, "unknown released the fence")
      try reopened.assertBlocked()
      try reopened.checkOriginals()
    } else {
      try check(!after.blocked && after.progress == nil && after.plan == nil && after.candidate == nil,
                "recovery left a pending operation")
      if committed {
        try check(receipt?.phase == .acked && receipt?.seq == 7 && receipt?.manifestVersion == (try disk.bytes(commitURL)),
                  "missing or mismatched ack")
      } else {
        try check(receipt?.phase == .aborted || (before.progress == nil && receipt == nil), "expected abort")
      }
      try check((installation != nil) == committed, "wrong installation count")
      try reopened.checkSamples(committed: committed)
      try reopened.checkFiles(after, committed: committed)
    }
    return ["ok": true, "decision": decision.rawValue, "before": phase?.rawValue ?? "seed",
            "blockedBefore": before.blocked, "after": final?.rawValue ?? "seed",
            "installs": installation == nil ? 0 : 1, "tracks": meta.segments.count]
  }
}
