import AudioAnalysis
import AudioStore
import CollectorCore
import Foundation

extension MacReaderAudio {
  /// Only neutral display data crosses into the reader. The window cannot read
  /// an embedding or supply samples to the model.
  private struct Row: Sendable {
    let id: UUID
    let name, at: String
    let seconds: Int
    let playable: Bool
    init(_ voice: SavedVoice, storage: AudioStore, policy: AudioCoordinator.RecoveryPolicy?) {
      id = voice.id
      name = voice.name
      at = voice.start
      seconds = voice.seconds
      playable = policy.map { storage.hasOriginal(voice, days: $0.days, purge: $0.purge) } ?? false
    }
    var json: Object { ["id": id.uuidString, "name": name, "at": at, "seconds": seconds, "playable": playable] }
  }

  func familiarVoice(_ command: String, _ args: Object, _ reader: MacReader, _ route: HubBinding.Route) async throws -> Any? {
    let store = reader.store, window = scope
    guard let coordinator = store.recordingRecovery as? AudioCoordinator else { throw NSHFailure.unavailable }
    func check() throws {
      try Task.checkCancellation()
      guard window == scope, WindowVisibility.visible, store.canUseKeptRecording(on: route) else { throw NSHFailure.denied }
    }
    try check()
    let sampleID = (args["sample"] as? String).flatMap(UUID.init(uuidString:))
    if command == "voice_forget" || command == "voice_rename" {
      guard let sampleID, let expected = args["expected"] as? String else { throw NSHFailure.invalid }
      let replacement: String?
      if command == "voice_rename" {
        guard let name = args["name"] as? String else { throw NSHFailure.invalid }
        replacement = name
      } else { replacement = nil }
      stop()
      try await Task.detached(priority: .userInitiated) {
        try coordinator.withVoiceStore(on: route, writing: true) { devices, storage in
          guard let storage else { throw NSHFailure.changed }
          try storage.editVoice(sampleID, devices: devices, expected: expected, replacement: replacement)
        }
      }.value
      try check()
      return true
    }

    // Listing and forgetting stay available when the hub cannot grant playback.
    if command == "remembered_voices" {
      let policy = try? await coordinator.recoveryPolicy(on: route)
      try check()
      let rows = try await Task.detached(priority: .userInitiated) {
        try coordinator.withVoiceStore(on: route) { devices, storage -> [Row] in
          guard let storage else { return [] }
          return try storage.savedVoices().filter { devices.contains($0.device) &&
            policy?.deleting.contains($0.reference) != true && policy?.deleting.contains($0.root) != true }
            .map { Row($0, storage: storage, policy: policy) }
        }
      }.value
      try check()
      return rows.map(\.json)
    }

    let saved: SavedVoice?
    let target: Source, anchor: Int
    if command == "voice_example_play", let sampleID {
      let value = try await Task.detached(priority: .userInitiated) {
        try coordinator.withVoiceStore(on: route) { _, storage in
          try storage?.savedVoices().first { $0.id == sampleID }
        }
      }.value
      guard let value else { throw NSHFailure.changed }
      saved = value
      target = try Source(["id": value.root, "revision": value.root])
      anchor = value.anchor
    } else {
      guard args["sample"] == nil, let line = args["line"] as? Int, line >= 0 else { throw NSHFailure.invalid }
      saved = nil
      target = try Source(args)
      anchor = line
    }
    guard AudioPolicy.validID(target.id), target.revision == target.id else { throw NSHFailure.changed }
    try check()
    let record = try await Self.liveOriginal(target, api: store.api, on: route, fullText: true)
    guard record.source == "mac.audio", record.sensitivity != "private" else { return nil }
    let policy = try await coordinator.recoveryPolicy(on: route)
    try check()
    let job = Task.detached(priority: .userInitiated) {
      try coordinator.withVoiceStore(on: route) { devices, storage -> VoiceExcerpt? in
        guard let storage else { return nil }
        if let saved, try !storage.savedVoices().contains(where: { $0.id == saved.id }) { throw NSHFailure.changed }
        return try storage.voiceExcerpt(record: record, anchor: anchor, devices: devices, days: policy.days,
                                        purge: policy.purge, deleting: policy.deleting)
      }
    }
    let excerpt = try await withTaskCancellationHandler { try await job.value } onCancel: { job.cancel() }
    try check()
    guard let excerpt else {
      if command == "voice_review" { return nil }
      throw NSHFailure.unavailable
    }
    if command == "voice_example_play" {
      guard saved.map({ $0.reference == excerpt.meta.id && $0.participant == excerpt.participant }) ?? true else {
        throw NSHFailure.changed
      }
      return try await play(args, reader: reader, roots: [record.id]) { WorkerLogic.wav(excerpt.samples) }
    }

    let models = coordinator.config.dataDir.appendingPathComponent("models")
    guard FileManager.default.isReadableFile(atPath: models.appendingPathComponent(
      "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx").path) else { throw NSHFailure.unavailable }
    if command == "voice_remember" {
      guard let name = args["name"] as? String, !name.isEmpty, ConversationParticipantAlias.normalized(name) == name
      else { throw NSHFailure.invalid }
      let vector = try await Task.detached(priority: .userInitiated) {
        try Models(directory: models).embedding(excerpt.samples)
      }.value
      try check()
      try await Task.detached(priority: .userInitiated) {
        try coordinator.withVoiceStore(on: route, writing: true) { _, storage in
          guard let storage else { throw NSHFailure.changed }
          try policy.check(excerpt.meta)
          try storage.rememberVoice(excerpt, name: name, embedding: vector)
        }
      }.value
      try check()
      return true
    }
    let compare = args["compare"] as? Bool == true
    let (known, match, canBrowse) = try await Task.detached(priority: .userInitiated) {
      try coordinator.withVoiceStore(on: route) { devices, storage -> (Bool, Row?, Bool) in
        guard let storage else { throw NSHFailure.unavailable }
        let all = try storage.savedVoices().filter {
          devices.contains($0.device) && !policy.deleting.contains($0.reference) && !policy.deleting.contains($0.root)
        }
        let known = all.contains { $0.reference == excerpt.meta.id && $0.participant == excerpt.participant }
        let others = all.filter { $0.root != record.id && $0.reference != excerpt.meta.id }
        guard compare, !known, !others.isEmpty,
              let best = try FamiliarVoice.closest(to: Models(directory: models).embedding(excerpt.samples), among: others,
                                                    name: \.name, embedding: \.vector) else { return (known, nil, !all.isEmpty) }
        return (false, Row(best, storage: storage, policy: policy), all.contains { $0.id != best.id })
      }
    }.value
    try check()
    var response: Object = ["seconds": excerpt.seconds, "saved": known, "canBrowse": canBrowse]
    if let match { response["match"] = match.json }
    return response
  }
}
