import Foundation
import CollectorCore
import AudioStore

/// The only audio leaving Swift is a fixed-size waveform. An NSH row can
/// request its turn, never a file, a byte offset or an arbitrary time span.
@MainActor final class MacReaderAudio {
  typealias Object = MacReader.Object
  struct Clip: Identifiable { let id: Int }
  struct Source: Hashable {
    let id, revision: String
    init(_ value: Object) throws {
      guard let id = value["id"] as? String, let revision = value["revision"] as? String,
            !id.isEmpty, !revision.isEmpty else { throw NSHFailure.invalid }
      self.id = id
      self.revision = revision
    }
  }
  private struct Availability {
    let token = UUID()
    let task: Task<ConversationAudio.Result, Error>
  }
  private let player = LocalAudioPlayback<Int, Clip>()
  private var current: Int?
  private var newest = 0
  private var hold: SegmentCutWithdrawal.Hold?
  private var inflight: [[Source]: Availability] = [:]
  private var fence = 0
  private(set) var scope = UUID().uuidString
  private var refinable: [String] = []
  private var refinement: (id: String, phase: String, error: String?)?
  private var recoveries: [Date: [RecoverableRecording]] = [:]

  func stop() {
    current = nil
    player.stop()
    hold?.cancel()
    hold = nil
  }

  func clear() {
    stop()
    fence += 1
    for item in inflight.values { item.task.cancel() }
    inflight.removeAll()
    scope = UUID().uuidString
    refinable = []
    refinement = nil
    recoveries.removeAll()
  }

  func run(_ name: String, args: Object, reader: MacReader) async throws -> Any? {
    let store = reader.store
    guard let route = reader.binding, store.api.currentBinding == route else { throw NSHFailure.changed }
    if name.hasPrefix("audio_recovery_") { return try await recovery(name, args, reader, route) }
    switch name {
    case "voice_review", "voice_remember", "remembered_voices", "voice_rename", "voice_forget", "voice_example_play":
      return try await familiarVoice(name, args, reader, route)
    case "recording_retention", "set_recording_retention":
      let target = try Source(args)
      guard AudioPolicy.validID(target.id), AudioPolicy.validID(target.revision),
            let coordinator = store.recordingRecovery as? AudioCoordinator else { throw NSHFailure.invalid }
      let epoch = fence, revision = store.revision
      func checkAccess() throws {
        try Task.checkCancellation()
        guard epoch == fence, revision == store.revision, WindowVisibility.visible,
              store.canUseKeptRecording(on: route) else { throw NSHFailure.denied }
      }
      try checkAccess()
      var change: (version: String, keep: Bool)?
      if name == "set_recording_retention" {
        guard let version = args["version"] as? String, let keep = args["keep"] as? Bool else { throw NSHFailure.invalid }
        change = (version, keep)
        if !keep { stop() }
      }
      let record = try await Self.liveOriginal(target, api: store.api, on: route)
      let policy = try await coordinator.recoveryPolicy(on: route)
      try checkAccess()
      let job = Task.detached(priority: .userInitiated) { [change] in
        try coordinator.recordingRetention(for: record, on: route, policy: policy, change: change)
      }
      let state: RecordingRetention?
      do { state = try await withTaskCancellationHandler { try await job.value } onCancel: { job.cancel() } }
      catch AudioError.busy { throw NSHFailure.busy }
      try checkAccess()
      guard let state else { return nil }
      var result: Object = ["version": state.version, "kept": state.kept, "days": state.days]
      if let end = state.remainingEnd { result["remaining_end"] = end }
      return result
    case "audio_voice_resolved":
      stop()
      store.refreshContentSoon()
    case "control_playback":
      guard let id = args["playback"] as? Int else { throw NSHFailure.invalid }
      if args["action"] as? String == "stop" { newest = max(newest, id) }
      guard current == id else { return nil }
      switch args["action"] as? String {
      case "stop": stop()
      case "pause": player.pause()
      case "resume": player.resume()
      default: throw NSHFailure.invalid
      }
    case "mac_voice_peaks", "voice_sample_play":
      guard let id = args["id"] as? String, !id.isEmpty, id.count < 256,
            id.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45, 95].contains($0) })
      else { throw NSHFailure.invalid }
      if name == "mac_voice_peaks" {
        let bytes = try await store.api.sample(id)
        guard store.api.currentBinding == route else { throw NSHFailure.changed }
        return Waveform.peaks(wav: bytes, buckets: 64)
      }
      return try await play(args, reader: reader, roots: []) { try await store.api.sample(id) }
    case "archive_audio_available", "archive_audio_play":
      guard route.remote == nil, args["generation"] as? Int == route.generation,
            let coordinator = store.recordingRecovery as? AudioCoordinator else { throw NSHFailure.denied }
      let epoch = fence, revision = store.revision, config = coordinator.config
      let current: @MainActor () -> Bool = { [weak self] in
        self?.fence == epoch && store.revision == revision && WindowVisibility.visible && store.canUseKeptRecording(on: route)
      }
      guard current() else { throw NSHFailure.changed }
      if name == "archive_audio_available" {
        let records = try (args["records"] as? [Object] ?? []).map(Source.init)
        guard !records.isEmpty, records.count <= 512, records.allSatisfy({ AudioPolicy.validID($0.id) && AudioPolicy.validID($0.revision) })
        else { throw NSHFailure.invalid }
        let grants = try await ArchivePlayback.available(records.map { ["id": $0.id, "revision": $0.revision] }, config, route)
        guard current() else { throw NSHFailure.changed }
        return grants.map(\.object)
      }
      guard let object = args["selection"] as? Object else { throw NSHFailure.invalid }
      let selection = try ArchivePlayback.Selection(object)
      return try await play(args, reader: reader, roots: [selection.id], authorized: current) {
        let wav = try await ArchivePlayback.load(selection, config, route)
        guard current() else { throw NSHFailure.changed }
        return wav
      }
    case "passage_audio_available", "passage_audio_play":
      guard let id = args["id"] as? String, ImportedMedia.validID(id), route.remote == nil,
            args["generation"] as? Int == route.generation else { throw NSHFailure.denied }
      let verified = try await passage(id, store, route)
      if name == "passage_audio_available" {
        return try await sound(verified, store, route, playing: false).available.contains(0)
      }
      return try await play(args, reader: reader, roots: [verified.record_id]) { [self] in
        guard let data = try await sound(verified, store, route, playing: true).audio else { throw NSHFailure.unavailable }
        return data
      }
    case "mac_audio_available", "audio_refinement_options", "mac_audio_play":
      let records = try (args["records"] as? [Object] ?? []).map(Source.init)
      guard !records.isEmpty, Set(records.map(\.id)).count == records.count else { throw NSHFailure.invalid }
      if name == "mac_audio_play" {
        guard let turn = args["turn"] as? Int, turn >= 0 else { throw NSHFailure.invalid }
        return try await play(args, reader: reader, roots: Set(records.map(\.id))) { [self] in
          let result = try await read(records, part: turn, store: store, on: route)
          guard let data = result.audio else { throw NSHFailure.unavailable }
          return data
        }
      }
      let result = try await availability(records, store, route)
      if name == "mac_audio_available" { return result.available.sorted() }
      refinable = result.refinable
      var choices: [Object] = []
      if let coordinator = store.recordingRecovery as? AudioCoordinator, !refinable.isEmpty {
        choices = [TranscriptionQuality.precise, .high].map { level in
          ["quality": level.rawValue, "installed": level.isInstalled(coordinator.config),
           "bytes": level.model?.files.reduce(Int64(0)) { $0 + $1.bytes } ?? 0] as Object
        }
      }
      return ["scope": scope, "availableRoots": refinable, "qualities": choices] as Object
    case "audio_refinement_start": return try startRefinement(args, store: store, route: route)
    case "audio_refinement_state":
      guard let result = refinement, result.id == args["operationId"] as? String else { return nil }
      var state = ["phase": result.phase]
      state["error"] = result.error
      return state
    default: throw NSHFailure.invalid
    }
    return nil
  }

  private func passage(_ id: String, _ store: ViewerStore, _ route: HubBinding.Route) async throws -> ConversationAudio.Passage {
    guard route.remote == nil, store.canManageBackend, WindowVisibility.visible else { throw NSHFailure.denied }
    let data = try await store.api.request("/v1/saved-passages/" + id, expectedBinding: route)
    let item = try JSONDecoder().decode(ConversationAudio.Passage.self, from: data)
    guard item.id == id, item.range != nil, ImportedMedia.validID(item.record_id),
          ImportedMedia.validID(item.version_id), ImportedMedia.validID(item.note_id) else { throw NSHFailure.changed }
    return item
  }

  private func sound(_ item: ConversationAudio.Passage, _ store: ViewerStore, _ route: HubBinding.Route, playing: Bool) async throws -> ConversationAudio.Result {
    let detail = try await store.dataSource.conversation(item.record_id)
    guard let rows = detail.records, rows.contains(where: { $0.id == item.record_id }) else { throw NSHFailure.changed }
    let refs = try rows.map { try Source(["id": $0.id, "revision": $0.revisionId ?? $0.id]) }
    let result = try await read(refs, part: playing ? 0 : nil, store: store, on: route, passage: item, loaded: detail)
    // Recheck the link as well as the recording. Unlinking a note doesn't change the recording.
    guard try await passage(item.id, store, route) == item else { throw NSHFailure.changed }
    return result
  }

  private func availability(_ refs: [Source], _ store: ViewerStore, _ route: HubBinding.Route) async throws -> ConversationAudio.Result {
    if let running = inflight[refs] { return try await running.task.value }
    let item = Availability(task: Task { try await self.read(refs, part: nil, store: store, on: route) })
    inflight[refs] = item
    defer { if inflight[refs]?.token == item.token { inflight[refs] = nil } }
    return try await item.task.value
  }

  private func read(_ refs: [Source], part: Int?, store: ViewerStore, on route: HubBinding.Route,
                    passage: ConversationAudio.Passage? = nil, loaded: ConversationDetail? = nil) async throws -> ConversationAudio.Result {
    let epoch = fence, revision = store.revision
    func check() throws {
      try Task.checkCancellation()
      guard fence == epoch, store.revision == revision, store.api.currentBinding == route else { throw NSHFailure.changed }
    }
    guard let first = refs.first, let source = store.conversationAudio(on: route) else {
      return .init(available: [], audio: nil)
    }
    let detail: ConversationDetail
    if let loaded { detail = loaded } else { detail = try await store.dataSource.conversation(first.id) }
    try check()
    guard let rows = detail.records, rows.count == refs.count, Set(detail.recordIds) == Set(refs.map(\.id)),
          zip(rows, refs).allSatisfy({ $0.id == $1.id && ($0.revisionId ?? $0.id) == $1.revision }) else { throw NSHFailure.changed }
    let transcript = await Task.detached(priority: .userInitiated) { ConversationTranscript(detail) }.value
    if let part, passage == nil && transcript.playbackParts[part] == nil { throw NSHFailure.denied }
    var originals: [HistoryRecord] = []
    for ref in refs {
      try check()
      let record = try await store.dataSource.record(ref.id)
      guard record.record.id == ref.id, record.current.displayedVersion == ref.revision else { throw NSHFailure.changed }
      originals.append(record.record)
    }
    try check()
    guard let coordinator = store.recordingRecovery as? AudioCoordinator else { throw NSHFailure.unavailable }
    let policy = try await coordinator.recoveryPolicy(on: route)
    try check()
    let result = try await source.read(transcript, records: originals, policy: policy,
                                       allowKept: store.canUseKeptRecording(on: route), part: part, passage: passage)
    try check()
    return result
  }

  /// Bypass cached projections for an explicit change. On the device API a
  /// correction is a separate row. One character suffices to check presence.
  static func liveOriginal(_ target: Source, api: HubAPI, on route: HubBinding.Route,
                           fullText: Bool = false) async throws -> HistoryRecord {
    let operation = HubAPI.DeviceOperation("records.get", [
      "ids": .array([.string(target.id)]), "include_corrections": .bool(true),
      "include_private": .bool(true), "max_body_chars": .int(fullText ? 1_000_000 : 1)
    ]) { reply in
      guard reply.status == 200, let rows = reply.body["records"]?.arrayValue,
            reply.body["next_cursor"] == .null, var root = rows.first?.objectValue else { throw NSHFailure.changed }
      root["corrections"] = .array(try rows.dropFirst().flatMap { row -> [DeviceJSON] in
        guard row.objectValue?["id"] == .string(target.id), let edits = row.objectValue?["corrections"]?.arrayValue
        else { throw NSHFailure.changed }
        return edits
      })
      return try JSONEncoder().encode(root)
    }
    let bytes = try await api.request("/v1/records/\(target.id)", device: operation, expectedBinding: route)
    let detail = try HubJSON.decoder().decode(RecordDetail.self, from: bytes)
    guard detail.record.id == target.id, detail.current.displayedVersion == target.revision,
          detail.current.body?.isEmpty == false else { throw NSHFailure.changed }
    return detail.record
  }

  func play(_ args: Object, reader: MacReader, roots: Set<String>, authorized: @escaping @MainActor () -> Bool = { true },
            load: @escaping @MainActor () async throws -> Data) async throws -> Bool {
    guard let id = args["playback"] as? Int, id > newest, WindowVisibility.visible else { return false }
    stop()
    newest = id
    current = id
    let store = reader.store, binding = reader.binding
    hold = SegmentCutWithdrawal.shared.hold(.playback, roots: roots) { [weak self] in self?.stop() }
    defer { if current == id { stop() } }
    var failed = false
    player.play([Clip(id: id)], selection: id, fetch: { [weak self] _ in
      let bytes = try await load()
      guard self?.current == id, authorized(), !Task.isCancelled, binding == store.api.currentBinding, WindowVisibility.visible else { throw NSHFailure.changed }
      return bytes
    }, skipped: { _, _, _ in failed = true })
    while player.selection == id {
      try await Task.sleep(for: .milliseconds(60))
      guard current == id, authorized(), WindowVisibility.visible, store.api.currentBinding == binding else { return false }
      if player.isPlaying {
        reader.send("playback-progress", ["playback": id, "ms": Int(player.elapsed * 1000), "duration": Int(player.duration * 1000)])
      }
    }
    if failed { throw NSHFailure.unavailable }
    return current == id
  }

  private func startRefinement(_ args: Object, store: ViewerStore, route: HubBinding.Route) throws -> String {
    guard let coordinator = store.recordingRecovery as? AudioCoordinator, store.canManageBackend,
          let raw = args["quality"] as? String, let quality = TranscriptionQuality(rawValue: raw), quality != .fast,
          refinement?.phase != "transcribing", args["scope"] as? String == scope,
          let roots = args["roots"] as? [String], !roots.isEmpty, roots == refinable,
          let allow = args["allowDownload"] as? Bool else { throw NSHFailure.denied }
    stop()
    let id = UUID().uuidString
    refinement = (id, "transcribing", nil)
    Task { [weak self] in
      let state: (id: String, phase: String, error: String?)
      do {
        try await coordinator.refineRecording(roots, quality: quality, allowDownload: allow, on: route)
        state = (id, "finished", nil)
      } catch AudioModelDownload.PreparationError.downloadRequired {
        state = (id, "failed", "transcription_download_required")
      } catch AudioCoordinator.RefinementError.partial {
        state = (id, "partial", nil)
      } catch AudioError.busy {
        state = (id, "failed", "busy")
      } catch { state = (id, "failed", nil) }
      guard self?.refinement?.id == id, store.api.currentBinding == route else { return }
      self?.refinement = state
    }
    return id
  }
}

extension MacReaderAudio {
  // Keep a short-lived mapping of clip indices to the exact native metadata
  // that the user saw. The audio service rechecks it at playback / submission.
  static func row(_ value: RecoverableRecording) -> Object {
    let clips: [Object] = value.clips.enumerated().map { index, clip in
      let segment = clip.segment
      return ["fingerprint": clip.fingerprint, "segment": [
        "file": String(index), "track": segment.track.rawValue, "t_start": segment.t_start,
        "t_end": segment.t_end, "dbfs": segment.dbfs,
      ] as Object]
    }
    return ["id": value.id, "start": value.start, "end": value.end, "reason": value.reason.rawValue,
            "version": value.version, "clips": clips]
  }

  static func request(_ selection: Object, rows: [RecoverableRecording]) throws -> RecordingRecoveryRequest {
    guard let row = rows.first(where: { $0.id == selection["id"] as? String && $0.version == selection["version"] as? String
      && $0.start == selection["start"] as? String }), let clips = selection["clips"] as? [Object], !clips.isEmpty else {
      throw NSHFailure.changed
    }
    var previous = -1
    let selected = try clips.map { input -> RecoverableRecording.Clip in
      guard let segment = input["segment"] as? Object, let key = segment["file"] as? String, let index = Int(key),
            index > previous, row.clips.indices.contains(index),
            row.clips[index].fingerprint == input["fingerprint"] as? String else { throw NSHFailure.changed }
      previous = index
      return row.clips[index]
    }
    return row.request(for: selected)
  }

  private func recovery(_ name: String, _ args: Object, _ reader: MacReader, _ route: HubBinding.Route) async throws -> Any? {
    let store = reader.store
    guard store.canShowRecovery(on: route), let service = store.recordingRecovery else {
      if name == "audio_recovery_day" { return ["scope": scope, "recordings": []] as Object }
      throw NSHFailure.denied
    }
    if name == "audio_recovery_day" {
      guard let from = args["from"] as? String, let to = args["to"] as? String,
            let start = AudioPolicy.date(from), let end = AudioPolicy.date(to),
            Calendar.current.startOfDay(for: start) == start, Calendar.current.date(byAdding: .day, value: 1, to: start) == end else {
        throw NSHFailure.invalid
      }
      let key = scope
      let day = try await service.recoverableRecordings(from: start, to: end)
      guard day.route == route, scope == key, store.canShowRecovery(on: route), !Task.isCancelled else { throw NSHFailure.changed }
      if recoveries.count >= 3 && recoveries[start] == nil { recoveries.removeAll() }
      recoveries[start] = day.recordings + day.expiring.map { $0.recording }
      let meetings = store.capture.meetings.compactMap { meeting -> Object? in
        guard meeting.start < end, (meeting.end ?? .now) > start else { return nil }
        return ["id": meeting.id, "start": meeting.start.ISO8601Format(),
                "end": meeting.end?.ISO8601Format() as Any? ?? NSNull(), "phase": String(describing: meeting.phase)]
      }
      let expiring: [Object] = day.expiring.map {
        ["recording": Self.row($0.recording), "deadline": Int($0.deadline.timeIntervalSince1970 * 1000)]
      }
      return ["scope": scope, "recordings": day.recordings.map(Self.row), "meetings": meetings, "expiring": expiring] as Object
    }
    guard args["scope"] as? String == scope, let selection = args["selection"] as? Object else { throw NSHFailure.changed }
    let request = try Self.request(selection, rows: recoveries.values.flatMap { $0 })
    if name == "audio_recovery_play" {
      return try await play(args, reader: reader, roots: []) { try await service.playRecovery(request, on: route) }
    }
    guard name == "audio_recovery_retry" else { throw NSHFailure.invalid }
    stop()
    try await service.retryRecording(request, on: route)
    store.refreshContentSoon()
    return nil
  }
}
