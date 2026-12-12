import CollectorCore
import Foundation

extension AudioStore {
  /// The worker, retries, preview and playback all use this entry. Only
  /// never-cut recordings use the legacy decoder's padding convention.
  public func readSamples(_ file: String, meta: AudioMetadata, selected: RecoverableRecording.Clip? = nil,
                          decode: (Data) throws -> [Float] = AudioCodec.decode) throws -> [Float] {
    try validateFile(file)
    let disk = try disk(for: meta)
    return try disk.locked {
      if let active = try disk.readable() {
        // Recovery requests attest a specific old ciphertext. A completed
        // recording cannot acquire a new retry request.
        guard selected == nil else { throw RecordingRecoveryError.expired }
        return try active.samples(file, on: disk, decode: decode)
      }
      let url = disk.directory.appendingPathComponent(file)
      let audio = try readRecoverySegment(at: url)
      if let selected, selected.id != file || selected.fingerprint != audio.fingerprint {
        throw RecordingRecoveryError.expired
      }
      return WorkerLogic.trimPadding(try decode(audio.data))
    }
  }

  package func audioGeneration(_ meta: AudioMetadata) throws -> Int {
    let disk = try disk(for: meta)
    return try disk.locked { try disk.readable()?.generation ?? 0 }
  }

  func isLegacy(_ dir: URL) throws -> Bool {
    let disk = CutDisk(directory: dir, key: key)
    let state = try disk.journal()
    return !state.blocked && state.active == nil
  }

  func requireLegacy(_ dir: URL) throws {
    guard try isLegacy(dir) else { throw SegmentCutError.blocked }
  }

  func audioFiles(_ meta: AudioMetadata) throws -> Set<String> {
    let disk = try disk(for: meta)
    let active = try disk.readable()
    var files = Set<String>()
    for segment in meta.segments {
      if let block = active?.blocks[segment.file] {
        _ = try disk.folder(block.generation)
        for id in block.parts.compactMap(\.fileID) { files.insert(".cut-\(block.generation)/\(id.uuidString)") }
      } else {
        files.insert(segment.file)
      }
    }
    return files
  }
}
