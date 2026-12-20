import CollectorCore
import Foundation

/// The hub already deleted the records of these kept pieces, so their audio
/// leaves locally without a round trip. The last kept piece is left to
/// cleanup, which deletes the whole recording.
extension AudioStore {
  func removePieces(_ requested: Set<String>, on disk: CutDisk) throws {
    func pending(_ state: CutJournal) -> [String] {
      let kept = Set(state.playback.map(\.sourceRef))
      return kept.isSubset(of: requested) ? [] : kept.intersection(requested).sorted()
    }
    let peek = try disk.journal()
    guard peek.removing != nil || peek.progress == nil && !pending(peek).isEmpty else { return }
    let lease = try lockWorker()
    defer { lease.releaseWorkerLock() }
    try disk.locked(exclusive: true) {
      var state = try disk.journal()
      if state.removing != nil { try finishRemoval(&state, on: disk) }
      for reference in pending(state) { try removePiece(reference, from: &state, on: disk) }
    }
  }

  private func removePiece(_ reference: String, from state: inout CutJournal, on disk: CutDisk) throws {
    guard state.progress == nil, state.removing == nil, let head = state.active,
          let piece = state.playback.first(where: { $0.sourceRef == reference }) else { throw SegmentCutError.conflict }
    let meta = try cutMetadata(disk)
    if meta.removing_original_audio == true {
      guard try audioGone(meta, disk.manifest(head), disk) else { throw SegmentCutError.blocked }
      state.playback.removeAll { $0.sourceRef == reference }
      state.removed = (state.removed ?? []) + [reference]
      return try disk.save(state)
    }
    let (mapping, input) = try source(meta, disk, head)
    let span = piece.startUs..<piece.endUs
    let (frames, lines) = try cutLines(span, input)
    let plan = SegmentCutPlan(hub: "", opID: reference, mapping: mapping, newGeneration: mapping.generation + 1,
                              cutUs: span, lineIndices: lines)
    try reserve(frames, input, on: disk)
    // Only an interrupted attempt writes here, and nothing refers to it.
    let folder = disk.directory.appendingPathComponent(".cut-\(plan.newGeneration)", isDirectory: true)
    try disk.remove(folder)
    let candidate: CutHead
    do {
      candidate = try stage(input, plan: plan, disk: disk)
      try verify(candidate, disk)
    } catch {
      try? disk.remove(folder)
      throw error
    }
    state.active = candidate
    state.playback.removeAll { $0.sourceRef == reference }
    state.removing = reference
    try disk.save(state)
    try finishRemoval(&state, on: disk)
  }

  private func finishRemoval(_ state: inout CutJournal, on disk: CutDisk) throws {
    guard let reference = state.removing, let head = state.active else { throw SegmentCutError.damaged }
    try verify(head, disk)
    try purge(disk.manifest(head), disk)
    try verify(head, disk)
    state.removing = nil
    state.removed = (state.removed ?? []) + [reference]
    try disk.save(state)
  }

  /// Clearing space removes every file the active generation reads; older ones were purged by the cut.
  private func audioGone(_ meta: AudioMetadata, _ active: CutManifest, _ disk: CutDisk) throws -> Bool {
    for segment in meta.segments {
      if let block = active.blocks[segment.file] {
        let folder = disk.directory.appendingPathComponent(".cut-\(block.generation)", isDirectory: true)
        for id in block.parts.compactMap(\.fileID) where try disk.exists(folder.appendingPathComponent(id.uuidString)) {
          return false
        }
      } else if try disk.exists(disk.directory.appendingPathComponent(segment.file)) {
        return false
      }
    }
    return true
  }
}
