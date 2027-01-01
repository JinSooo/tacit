import AudioAnalysis
import AudioStore
import CollectorCore
import Darwin
import Foundation

struct RelistenMembers: Decodable {
  struct Member: Decodable, Equatable {
    let record_id: String
    let revision_id: String
    let t_start: String
    let t_end: String
    let duration_ms: Int64?
  }
  let id: String
  let members: [Member]
  let revision_id: String
  let eligible: Bool
  let body: String?
}

extension Worker {
  func makeRelistenIndex(root: String, lines: [TranscriptLine], fragments: Set<Int>, labels: [String: String]) -> AudioRelistenIndex? {
    let indexed = lines.enumerated().compactMap { offset, line -> AudioRelistenIndex.Line? in
      guard let range = line.clipFrames, let start = AudioPolicy.date(line.segment.t_start) else { return nil }
      let language = line.language.flatMap { ["zh", "yue", "en", "ja", "ko"].contains($0) ? $0 : nil }
      let speaker = labels[line.local] == "我" ? "self" : line.local.isEmpty ? nil : "\(root)/\(line.local)"
      return .init(index: offset, file: line.segment.file, clock: WorkerLogic.clock(line.segment.t_start, seconds: true),
                   startMs: Int64((start.timeIntervalSince1970 * 1000).rounded()),
                   firstFrame: range.lowerBound, endFrame: range.upperBound, language: language, speaker: speaker)
    }
    guard !indexed.isEmpty, indexed.count == lines.count else { return nil }
    return AudioRelistenIndex(rootID: root, lines: indexed, initiallyCollapsed: fragments.sorted())
  }

  @discardableResult func persistRelistenIndex(_ meta: AudioMetadata) -> Bool {
    do { try store.updateMetadata(meta); return true }
    catch { fputs("relisten_index_write_failed\n", stderr); return false }
  }

  private func relistenMembers(_ root: String) async throws -> RelistenMembers {
    let bytes = try await hub.request("/v1/audio/conversation-relisten/members",
                                      body: JSONSerialization.data(withJSONObject: ["record_id": root]))
    return try JSONDecoder().decode(RelistenMembers.self, from: bytes)
  }

  private func uploadRelisten(_ index: AudioRelistenIndex, batch: String, outcomes: [Int: RelistenOutcome], detail: RelistenMembers) async throws {
    guard detail.eligible, detail.revision_id == index.rootID, let body = detail.body,
          let original = index.originalTexts(in: body) else { throw AudioRequestRefused(status: 409) }
    let lines: [[String: Any]] = try outcomes.keys.sorted().compactMap { position in
      guard original.indices.contains(position) else { throw AudioRequestRefused(status: 409) }
      var line: [String: Any] = ["line_index": position, "original_text": original[position]]
      switch outcomes[position] {
      case .keep, nil: return nil
      case .collapse: line["collapsed"] = true
      case .replace(let text): line["replacement"] = text
      }
      return line
    }
    let payload: [String: Any] = ["record_id": index.rootID, "revision_id": index.rootID, "batch_id": batch, "lines": lines]
    _ = try await hub.request("/v1/audio/conversation-relisten", body: JSONSerialization.data(withJSONObject: payload))
  }

  private func terminalRelistenError(_ error: Error) -> Bool {
    guard let refused = error as? AudioRequestRefused else { return false }
    return [400, 403, 404, 409, 413].contains(refused.status)
  }

  func publishInitialRelisten(_ meta: inout AudioMetadata, detail: RelistenMembers? = nil, transient: AudioRelistenIndex? = nil) async {
    guard var index = transient ?? meta.relisten, !index.initialSent, !index.initiallyCollapsed.isEmpty else { return }
    do {
      let snapshot: RelistenMembers
      if let detail { snapshot = detail }
      else { snapshot = try await relistenMembers(index.rootID) }
      let outcomes = Dictionary(uniqueKeysWithValues: index.initiallyCollapsed.map { ($0, RelistenOutcome.collapse) })
      try await uploadRelisten(index, batch: index.initialBatchID, outcomes: outcomes, detail: snapshot)
      index.initialSent = true
      if transient == nil, store.allowsRelisten { meta.relisten = index }
    } catch {
      if terminalRelistenError(error) { meta.relisten = nil }
      fputs("relisten_initial_publish_deferred\n", stderr)
    }
    if !store.allowsRelisten { meta.relisten = nil }
    if transient == nil { persistRelistenIndex(meta) }
  }

  func settleRelisten(_ sync: Sync, knownRecordings: Set<String>, now: Date = Date()) async {
    guard let recordings = try? store.conversations(readOnly: true) else { return }
    var byRoot: [String: AudioMetadata] = [:]
    for var meta in recordings where meta.relisten != nil {
      guard let index = meta.relisten else { continue }
      if sync.delete_conversations.contains(meta.id) || meta.removing_original_audio == true ||
         AudioPolicy.shouldDelete(meta, now: now, retentionDays: sync.retention_days, purgeBefore: AudioPolicy.date(sync.purge_before)) ||
         meta.status == .skipped || meta.status == .failed && meta.attempts == 3 {
        meta.relisten = nil
        persistRelistenIndex(meta)
      } else if meta.status == .done {
        byRoot[index.rootID] = meta
      }
    }
    var handled = Set<String>()
    let roots = byRoot.keys.sorted()
    for root in roots where !handled.contains(root) {
      guard store.allowsRelisten else { return }
      guard let meta = byRoot[root], let index = meta.relisten else { continue }
      let waiting = index.lastSpeech.map { now.timeIntervalSince($0) < AudioRelistenIndex.quietSeconds } ?? true
      if waiting && (index.initialSent || index.initiallyCollapsed.isEmpty) { continue }
      do {
        let detail = try await relistenMembers(root)
        handled.formUnion(detail.members.map(\.record_id))
        guard detail.eligible else {
          clearRelisten(root, in: &byRoot)
          continue
        }
        var requested = meta
        await publishInitialRelisten(&requested, detail: detail)
        byRoot[root] = requested
        if requested.relisten == nil { continue }
        try await settleScene(detail, recordings: &byRoot, knownRecordings: knownRecordings, now: now)
      } catch {
        if terminalRelistenError(error) { clearRelisten(root, in: &byRoot) }
        fputs("relisten_scene_deferred\n", stderr)
      }
    }
  }

  private func clearRelisten(_ root: String, in recordings: inout [String: AudioMetadata]) {
    guard var meta = recordings.removeValue(forKey: root) else { return }
    meta.relisten = nil
    persistRelistenIndex(meta)
  }

  private func settleScene(_ scene: RelistenMembers, recordings: inout [String: AudioMetadata],
                           knownRecordings: Set<String>, now: Date) async throws {
    let members = scene.members
    let latest = members.compactMap { member in
      recordings[member.record_id]?.relisten?.lastSpeech ?? AudioPolicy.date(member.t_end)
    }.max()
    guard let latest, now.timeIntervalSince(latest) >= AudioRelistenIndex.quietSeconds else { return }
    func recordingNeedsPriority() -> Bool {
      guard store.allowsRelisten, let current = try? store.conversations(readOnly: true) else { return true }
      return current.contains { meta in
        meta.status == .closed && !knownRecordings.contains(meta.id) ||
          meta.status == .open && (AudioPolicy.date(meta.updated_at) ?? .distantPast) > latest
      }
    }
    guard !recordingNeedsPriority() else { return }

    struct Candidate {
      let root: String
      let line: AudioRelistenIndex.Line
      var id: String { "\(root)/\(line.index)" }
    }
    var speech: [ConversationLanguage.Segment] = []
    var lines: [Candidate] = []
    for member in members {
      let root = member.record_id
      guard member.revision_id == root else {
        clearRelisten(root, in: &recordings)
        continue
      }
      if let index = recordings[root]?.relisten {
        for line in index.lines {
          let candidate = Candidate(root: root, line: line)
          lines.append(candidate)
          speech.append(.init(id: candidate.id, language: line.language, durationMs: line.durationMs,
                              speaker: line.speaker, startMs: line.startMs))
        }
      } else if let start = AudioPolicy.date(member.t_start), let end = AudioPolicy.date(member.t_end) {
        let span = Int64(max(0, min(86_400_000, end.timeIntervalSince(start) * 1000)))
        speech.append(.init(id: root, language: nil, durationMs: min(member.duration_ms ?? span, span),
                            speaker: nil, startMs: Int64(start.timeIntervalSince1970 * 1000)))
      }
    }
    speech.sort { ($0.startMs, $0.id) < ($1.startMs, $1.id) }
    let plan = ConversationLanguage.plan(speech)
    let retry = Set(plan.retrySegmentIds)
    lines = lines.filter { retry.contains($0.id) }.sorted { ($0.line.startMs, $0.id) < ($1.line.startMs, $1.id) }
    for member in members {
      guard var meta = recordings[member.record_id], var index = meta.relisten,
            !index.settled, index.finalLines == nil, index.language != plan.mainLanguage else { continue }
      index.language = plan.mainLanguage
      index.outcomes = [:]
      meta.relisten = index
      recordings[member.record_id] = meta
      persistRelistenIndex(meta)
    }
    if let language = plan.mainLanguage {
      let remaining = lines.filter { candidate in
        guard let index = recordings[candidate.root]?.relisten else { return false }
        return !index.settled && index.finalLines == nil && index.outcomes[candidate.line.index] == nil
      }
      if !remaining.isEmpty {
        let started = Date()
        var relistener: (any Transcription)?
        do {
          relistener = try analyzer.makeRelistener(language: language)
          fputs("relisten_model_loaded seconds=\(elapsed(since: started))\n", stderr)
        } catch { fputs("relisten_model_failed\n", stderr) }
        defer {
          if relistener != nil {
            relistener = nil
            var usage = rusage()
            getrusage(RUSAGE_SELF, &usage)
            fputs("relisten_model_released peak_rss_bytes=\(usage.ru_maxrss)\n", stderr)
          }
        }
        for candidate in remaining {
          guard !recordingNeedsPriority() else { return }
          guard var meta = recordings[candidate.root], var index = meta.relisten else { continue }
          let started = Date()
          var action: RelistenOutcome = .keep
          if let relistener, let samples = try? analyzer.relistenAudio(candidate.line, in: meta), !samples.isEmpty,
             let result = try? relistener.transcribe(samples) {
            action = RelistenOutcome.classify(text: result.text, language: result.language, main: language)
            if case .replace(let text) = action { action = .replace(RecordRedaction.string(text).text) }
          } else { fputs("relisten_line_unavailable\n", stderr) }
          index.outcomes[candidate.line.index] = action
          meta.relisten = index
          recordings[candidate.root] = meta
          persistRelistenIndex(meta)
          fputs("relisten_line_decoded seconds=\(elapsed(since: started))\n", stderr)
        }
      }
    }
    guard !recordingNeedsPriority() else { return }
    // An in-flight upload or a newly closed recording can extend the Hub's scene while decoding.
    guard let anchor = members.first(where: { recordings[$0.record_id]?.relisten != nil }) else { return }
    let fresh = try await relistenMembers(anchor.record_id)
    guard fresh.members == members, !recordingNeedsPriority() else { return }

    var waiting = false
    for member in members {
      let root = member.record_id
      guard var meta = recordings[root], var index = meta.relisten, !index.settled else { continue }
      do {
        let detail = root == anchor.record_id ? fresh : try await relistenMembers(root)
        guard detail.members == members, !recordingNeedsPriority() else { return }
        if index.finalLines == nil {
          let wanted = Set(lines.filter { $0.root == root }.map { $0.line.index })
          index.finalLines = index.outcomes.filter { wanted.contains($0.key) }
          meta.relisten = index
          guard persistRelistenIndex(meta) else {
            waiting = true
            continue
          }
          recordings[root] = meta
        }
        try await uploadRelisten(index, batch: index.finalBatchID, outcomes: index.finalLines ?? [:], detail: detail)
        index.settled = true
        meta.relisten = index
        recordings[root] = meta
        persistRelistenIndex(meta)
      } catch {
        if terminalRelistenError(error) { clearRelisten(root, in: &recordings) }
        else { waiting = true }
        fputs("relisten_final_publish_deferred\n", stderr)
      }
    }
    if !waiting {
      for member in members { clearRelisten(member.record_id, in: &recordings) }
    }
  }

  private func elapsed(since date: Date) -> String {
    String(format: "%.3f", Date().timeIntervalSince(date))
  }
}

extension Worker {
  /// A manual pass never goes through the cloud/fast fallback or the ingest path.
  /// Publish a complete root at a time, leaving a previous reading intact on failure.
  func refine(roots: [String], load: () throws -> any PreciseTranscription) async throws -> Int {
    guard !roots.isEmpty, Set(roots).count == roots.count, roots.allSatisfy(AudioPolicy.validID) else {
      throw WorkerError.arguments
    }
    let lease = try store.lockWorker()
    defer { lease.releaseWorkerLock() }
    let modelUse = try holdTranscriptionModels()
    defer { modelUse?.release() }
    let initial = try await syncAudio(terms: !remoteDelivery)
    guard initial.conversation_relisten == 1 else { throw WorkerError.response }
    let recordings = try store.conversations(readOnly: true)
    let vocabulary = TranscriptionVocabulary(initial.transcription_terms ?? [])
    var decoder: (any PreciseTranscription)?
    var completed = 0
    func retained(_ meta: AudioMetadata, _ sync: Sync) throws -> Bool {
      let purge = AudioPolicy.date(sync.purge_before)
      guard sync.conversation_relisten == 1, sync.purge_before == nil || purge != nil,
            !sync.delete_conversations.contains(meta.id), meta.removing_original_audio != true,
            !AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days, purgeBefore: purge)
      else { return false }
      return try store.audioGeneration(meta) == 0
    }
    for root in roots {
      do {
        guard var meta = recordings.first(where: { $0.saved_transcript_id == root }),
              try retained(meta, initial) else { continue }
        let detail = try await relistenMembers(root)
        guard detail.eligible, detail.revision_id == root, let body = detail.body,
              let index = try store.refinementIndex(meta, root: root, body: body),
              let originals = index.originalTexts(in: body) else { continue }
        if decoder == nil { decoder = try load() }
        guard let decoder else { throw WorkerError.models }
        var outcomes: [Int: RelistenOutcome] = [:]
        for (line, original) in zip(index.lines, originals) {
          let samples = try analyzer.relistenAudio(line, in: meta)
          let result = try decoder.transcribe(samples, terms: vocabulary.supported(in: original))
          guard let text = TranscriptionQuality.line(result.text) else {
            throw WorkerError.transcription
          }
          outcomes[line.index] = .replace(RecordRedaction.string(text).text)
        }
        let fresh = try await relistenMembers(root)
        guard fresh.body == body, try await retained(meta, syncAudio()) else { continue }
        try await uploadRelisten(index, batch: ULID.make(), outcomes: outcomes, detail: fresh)
        completed += 1
        if meta.relisten != nil {
          meta.relisten = nil
          persistRelistenIndex(meta)
        }
      } catch WorkerError.models { throw WorkerError.models }
        catch WorkerError.deliveryPaused { break }
        catch { fputs("manual_transcription_skipped\n", stderr) }
    }
    return completed
  }
}
