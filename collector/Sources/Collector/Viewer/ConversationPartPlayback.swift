import struct CollectorCore.HistoryRecord
import struct CollectorCore.HubBinding
import Foundation
import Observation

@MainActor @Observable final class ConversationPartPlayback {
  private struct Part: Identifiable { let id: Int }

  private let player = LocalAudioPlayback<Int, Part>()
  private(set) var available: Set<Int> = []
  private(set) var hovered: Int?
  @ObservationIgnored private var read: ((Int) async throws -> Data?)?
  #if SEGMENT_DELETE_PREVIEW
  @ObservationIgnored private var cutHold: SegmentCutWithdrawal.Hold?
  #endif
  var selection: Int? { player.selection }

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
    #if SEGMENT_DELETE_PREVIEW
    cutHold?.cancel()
    cutHold = SegmentCutWithdrawal.shared.hold(.playback, roots: Set(records.map(\.id)),
                                               origins: Set(records.compactMap(\.sourceRef))) { [weak self] in self?.stop() }
    #endif
    let api = store.api
    func checkBinding() throws {
      try Task.checkCancellation()
      guard api.currentBinding == route else { throw CancellationError() }
    }
    func loadAudio(part: Int? = nil) async throws -> ConversationAudio.Result {
      try checkBinding()
      let days = try await api.retentionDays()
      let result = try await source.read(transcript, records: records, retentionDays: days, part: part)
      try checkBinding()
      return result
    }

    read = { try await loadAudio(part: $0).audio }
    while !Task.isCancelled {
      let latest = (try? await loadAudio())?.available ?? []
      guard !Task.isCancelled else { return }
      if let selection, !latest.contains(selection) { stop() }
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

  func hover(_ index: Int, entered: Bool) {
    if entered { hovered = index }
    else if hovered == index { hovered = nil }
  }

  func stop() { player.stop() }

  func reset() {
    #if SEGMENT_DELETE_PREVIEW
    cutHold?.cancel()
    cutHold = nil
    #endif
    stop()
    available = []
    hovered = nil
    read = nil
  }
}
