import struct CollectorCore.HistoryRecord
import struct CollectorCore.HubBinding
import Foundation
import Observation

@MainActor @Observable final class ConversationPartPlayback {
  private struct Part: Identifiable { let id: Int }

  private let player = LocalAudioPlayback<Int, Part>()
  private(set) var refinable: [String] = []
  private(set) var available: Set<Int> = []
  @ObservationIgnored private var read: ((Int) async throws -> Data?)?
  @ObservationIgnored private var cutHold: SegmentCutWithdrawal.Hold?
  var selection: Int? { player.selection }
  var elapsed: TimeInterval { player.elapsed }

  func load(_ transcript: ConversationTranscript, opening: HistoryRecord, source: ConversationAudioSource,
            on route: HubBinding.Route, store: ViewerStore) async {
    var records: [HistoryRecord] = []
    for id in transcript.detail.recordIds {
      let record: HistoryRecord
      if id == opening.id {
        record = opening
      } else {
        guard !Task.isCancelled, let detail = try? await store.dataSource.record(id) else { return }
        record = detail.record
      }
      records.append(record)
    }
    guard !Task.isCancelled, store.api.currentBinding == route else { return }
    cutHold?.cancel()
    cutHold = SegmentCutWithdrawal.shared.hold(.playback, roots: Set(records.map(\.id)),
                                               origins: Set(records.compactMap(\.sourceRef))) { [weak self] in self?.stop() }
    let api = store.api
    guard let coordinator = store.recordingRecovery as? AudioCoordinator else { return }
    func checkBinding() throws {
      try Task.checkCancellation()
      guard api.currentBinding == route else { throw CancellationError() }
    }
    func loadAudio(part: Int? = nil) async throws -> ConversationAudio.Result {
      try checkBinding()
      let policy = try await coordinator.recoveryPolicy(on: route)
      let result = try await source.read(transcript, records: records, policy: policy,
                                         allowKept: store.canUseKeptRecording(on: route), part: part)
      try checkBinding()
      return result
    }

    read = { try await loadAudio(part: $0).audio }
    while !Task.isCancelled {
      let state = try? await loadAudio()
      let latest = state?.available ?? []
      guard !Task.isCancelled else { return }
      if let selection, !latest.contains(selection) { stop() }
      if refinable != state?.refinable { refinable = state?.refinable ?? [] }
      if available != latest { available = latest }
      await WindowVisibility.pause(.seconds(30))
    }
  }

  func toggle(_ index: Int) {
    if selection == index { stop(); return }
    guard available.contains(index), let read else { return }
    player.play([Part(id: index)], selection: index) { part in
      guard let bytes = try await read(part.id) else { throw CancellationError() }
      return bytes
    } skipped: { [weak self] _, _, _ in
      self?.available.remove(index)
    }
  }

  func stop() { player.stop() }

  func reset() {
    cutHold?.cancel()
    cutHold = nil
    stop()
    refinable = []
    available = []
    read = nil
  }
}
