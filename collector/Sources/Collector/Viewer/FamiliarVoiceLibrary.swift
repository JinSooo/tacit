import AudioAnalysis
import AudioStore
import CollectorCore
import Foundation

/// The viewer keeps the display information only. Re-open the encrypted
/// source for each play, comparison or teaching request.
struct VoiceSample: Identifiable, Equatable, Sendable {
  let id: UUID
  let root, name, at: String
  let seconds: Int
  let playable: Bool

  init(_ voice: SavedVoice, storage: AudioStore, policy: AudioCoordinator.RecoveryPolicy?) {
    id = voice.id
    root = voice.root
    name = voice.name
    at = voice.start
    seconds = voice.seconds
    playable = policy.map { storage.hasOriginal(voice, days: $0.days, purge: $0.purge) } ?? false
  }
}

struct VoiceReview: Equatable, Sendable {
  let seconds: Int
  let saved: Bool
  let match: VoiceSample?
  let canBrowse: Bool
}

enum VoiceTarget: Hashable, Identifiable, Sendable {
  case line(String, Int)
  case sample(UUID)
  var id: Self { self }
}

extension ViewerStore {
  func canManageVoices(on route: HubBinding.Route) -> Bool {
    canManageBackend && api.currentBinding == route && recordingRecovery is AudioCoordinator &&
      (route.remote == nil || remoteBackend?.channel == .direct)
  }
}

@MainActor struct FamiliarVoiceLibrary {
  private let store: ViewerStore
  private let coordinator: AudioCoordinator
  private let route: HubBinding.Route
  private let active: @MainActor () -> Bool

  init?(store: ViewerStore, route: HubBinding.Route?, active: @escaping @MainActor () -> Bool = { true }) {
    guard let route, store.canManageVoices(on: route),
          let coordinator = store.recordingRecovery as? AudioCoordinator else { return nil }
    self.store = store
    self.coordinator = coordinator
    self.route = route
    self.active = active
  }

  private func check() throws {
    try Task.checkCancellation()
    guard active(), WindowVisibility.visible, store.canManageVoices(on: route) else { throw CancellationError() }
  }

  private func read<T: Sendable>(writing: Bool = false,
    _ body: @escaping @Sendable (Set<String>, AudioStore?) throws -> T) async throws -> T {
    try check()
    let job = Task.detached(priority: .userInitiated) { [coordinator, route] in
      try Task.checkCancellation()
      return try coordinator.withVoiceStore(on: route, writing: writing, perform: body)
    }
    let value = try await withTaskCancellationHandler { try await job.value } onCancel: { job.cancel() }
    try check()
    return value
  }

  func edit(_ id: UUID, expected: String, replacement: String?) async throws {
    try await read(writing: true) { devices, storage in
      guard let storage else { throw RecordingRecoveryError.unavailable }
      try storage.editVoice(id, devices: devices, expected: expected, replacement: replacement)
    }
  }

  func list() async throws -> [VoiceSample] {
    // The name and the right to forget do not expire with audio playback.
    try check()
    let policy = try? await coordinator.recoveryPolicy(on: route)
    return try await read { devices, storage in
      guard let storage else { return [] }
      return try storage.savedVoices().filter {
        devices.contains($0.device) && policy?.deleting.contains($0.reference) != true && policy?.deleting.contains($0.root) != true
      }.map { VoiceSample($0, storage: storage, policy: policy) }
    }
  }

  private var models: URL { coordinator.config.dataDir.appendingPathComponent("models") }

  private func excerpt(_ target: VoiceTarget) async throws -> (VoiceExcerpt, AudioCoordinator.RecoveryPolicy) {
    try check()
    let id: String, anchor: Int, sample: SavedVoice?
    switch target {
    case .line(let root, let line):
      id = root
      anchor = line
      sample = nil
    case .sample(let sampleID):
      let found: SavedVoice? = try await read { devices, storage in
        try storage?.savedVoices().first { $0.id == sampleID && devices.contains($0.device) }
      }
      guard let found else { throw RecordingRecoveryError.unavailable }
      id = found.root
      anchor = found.anchor
      sample = found
    }
    let record = try await store.api.voiceOriginal(id, on: route)
    try check()
    let policy = try await coordinator.recoveryPolicy(on: route)
    let result: VoiceExcerpt = try await read { devices, storage in
      guard let storage,
            let result = try storage.voiceExcerpt(record: record, anchor: anchor, devices: devices, days: policy.days,
                                                   purge: policy.purge, deleting: policy.deleting) else {
        throw RecordingRecoveryError.unavailable
      }
      if let sample {
        guard sample.reference == result.meta.id, sample.participant == result.participant,
              try storage.savedVoices().contains(where: { $0.id == sample.id }) else { throw RecordingRecoveryError.unavailable }
      }
      return result
    }
    return (result, policy)
  }

  func audio(_ target: VoiceTarget) async throws -> Data {
    let (source, _) = try await excerpt(target)
    return WorkerLogic.wav(source.samples)
  }

  func review(_ target: VoiceTarget, compare: Bool) async throws -> VoiceReview {
    let directory = models
    guard case .line = target, FileManager.default.isReadableFile(atPath: directory.appendingPathComponent(
      "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx").path) else { throw RecordingRecoveryError.unavailable }
    let (source, policy) = try await excerpt(target)
    return try await read { devices, storage in
      guard let storage else { throw RecordingRecoveryError.unavailable }
      let all = try storage.savedVoices().filter {
        devices.contains($0.device) && !policy.deleting.contains($0.reference) && !policy.deleting.contains($0.root)
      }
      let saved = all.contains { $0.reference == source.meta.id && $0.participant == source.participant }
      let others = all.filter { $0.reference != source.meta.id && $0.root != source.root }
      guard compare, !saved, !others.isEmpty,
            let best = try FamiliarVoice.closest(to: Models(directory: directory).embedding(source.samples),
                                                 among: others, name: \.name, embedding: \.vector) else {
        return VoiceReview(seconds: source.seconds, saved: saved, match: nil, canBrowse: !all.isEmpty)
      }
      return VoiceReview(seconds: source.seconds, saved: false, match: VoiceSample(best, storage: storage, policy: policy),
                         canBrowse: all.contains { $0.id != best.id })
    }
  }

  func remember(_ target: VoiceTarget, name: String) async throws {
    guard case .line = target, !name.isEmpty, ConversationParticipantAlias.normalized(name) == name else {
      throw RecordingRecoveryError.unavailable
    }
    let (source, _) = try await excerpt(target)
    let vector = try await Task.detached(priority: .userInitiated) { [directory = models] in
      try Models(directory: directory).embedding(source.samples)
    }.value
    try check()
    // Do not commit after a correction, deletion or retention change during model inference.
    _ = try await store.api.voiceOriginal(source.root, on: route)
    let policy = try await coordinator.recoveryPolicy(on: route)
    try await read(writing: true) { devices, storage in
      guard let storage, devices.contains(source.device), !policy.deleting.contains(source.root)
      else { throw RecordingRecoveryError.unavailable }
      try policy.check(source.meta)
      try storage.rememberVoice(source, name: name, embedding: vector)
    }
  }
}
