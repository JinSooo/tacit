import Foundation
import CollectorCore
import AudioStore
import AudioAnalysis
import Darwin

struct SampleRequest: Decodable { let id: String; let speaker_id: String; let conversation_ref: String; let local: String }
struct Sync: Decodable {
  let retention_days: Int
  let voiceprint: Voiceprint?
  let sample_requests: [SampleRequest]
  let purge_before: String?
  let delete_conversations: [String]
  let conversation_relisten: Int?
  var transcription_terms: [String]?
}
struct AudioRequestRefused: Error { let status: Int }
struct EmbeddingsResponse: Decodable { let speakers: [HubSpeaker] }
protocol HubTransport { func request(_ path: String, body: Data?) async throws -> Data }
final class Hub: HubTransport {
  let base: URL; let token: String
  init(base: URL, token: String) { self.base = base; self.token = token }
  func request(_ path: String, body: Data? = nil) async throws -> Data {
    guard let url = URL(string: path, relativeTo: base) else { throw WorkerError.arguments }
    var req = URLRequest(url: url); req.timeoutInterval = 120
    req.httpMethod = body == nil ? "GET" : "POST"; req.httpBody = body
    req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    // 不跟随重定向，避免把 token 或音频样本送往其他地址。
    let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    let (data, response) = try await session.data(for: req)
    guard let r = response as? HTTPURLResponse else { throw WorkerError.http }
    guard (200..<300).contains(r.statusCode) else { throw AudioRequestRefused(status: r.statusCode) }
    return data
  }
}
final class NoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
/// 通过标准输入输出向宿主（Tacit.app）代理设备协议请求，子进程不读取管理令牌或设备私钥。
final class StdioHubTransport: HubTransport {
  private let channel: StdioLineChannel
  private let lock = NSLock()
  private var nextID = 0
  private let encoder = AudioProxy.jsonEncoder()
  private let decoder = JSONDecoder()

  init(channel: StdioLineChannel) { self.channel = channel }

  func request(_ path: String, body: Data? = nil) async throws -> Data {
    let (op, payload) = try AudioProxy.translateHTTPPath(path, body: body)
    return try lock.withLock {
      nextID += 1
      let id = nextID
      let req = AudioProxyRequest(id: id, op: op, body: payload)
      // Keep an oversized message from terminating the proxy for every
      // recording behind it. A dead pipe pauses this run without a retry.
      let data = try encoder.encode(req)
      guard data.count <= StdioLineChannel.defaultMaxBytes else { throw AudioRequestRefused(status: 413) }
      let line: Data
      do {
        try channel.writeLine(data)
        guard let next = try channel.readLine() else { throw WorkerError.deliveryPaused }
        line = next
      } catch StdioChannelError.brokenPipe, StdioChannelError.lineTooLong {
        throw WorkerError.deliveryPaused
      }
      let reply = try decoder.decode(AudioProxyResponse.self, from: line)
      if reply.id == id, reply.error == "remote_delivery_pending" { throw WorkerError.pendingDelivery }
      if reply.id == id, reply.error == "remote_delivery_paused" { throw WorkerError.deliveryPaused }
      if reply.id == id, !(200..<300).contains(reply.status) { throw AudioRequestRefused(status: reply.status) }
      guard reply.id == id, reply.ok, reply.status == 200, let replyBody = reply.body else {
        throw WorkerError.http
      }
      return try encoder.encode(replyBody)
    }
  }
}
// 只含窗口位置、声纹和 hub id；不保存文字或明文音频。首次上传前原子落盘，重跑及样本请求复用完全相同的 S 编号。
final class Worker {
  let store: AudioStore; let hub: any HubTransport; let device: String
  let remoteDelivery: Bool
  let analyzer: AudioAnalyzer
  private let recorder: OperationRecorder?
  private let launch: OperationTrace?
  private let cloud: CloudTranscription?
  private let newRecordingsDone: () -> Void
  let modelsDirectory: URL?
  init(store: AudioStore, hub: any HubTransport, device: String, remoteDelivery: Bool = false,
       decode: @escaping (Data) throws -> [Float] = AudioCodec.decode, recorder: OperationRecorder? = nil,
       launch: OperationTrace? = nil, cloud: CloudTranscription? = nil, modelsDirectory: URL? = nil,
       newRecordingsDone: @escaping () -> Void = {},
       loadMusicTagger: @escaping () throws -> (any MusicTagging)? = { nil },
       loadModels: @escaping () throws -> any Inference) {
    self.modelsDirectory = modelsDirectory
    self.store = store; self.hub = hub; self.device = device; self.remoteDelivery = remoteDelivery
    self.recorder = recorder; self.launch = launch; self.cloud = cloud; self.newRecordingsDone = newRecordingsDone
    analyzer = AudioAnalyzer(store: store, decode: decode, loadMusicTagger: loadMusicTagger, loadModels: loadModels)
  }

  func flushDiagnostics() async { await recorder?.drain() }
  func post(_ path: String, _ body: [String: Any], trace: OperationTrace? = nil) async throws -> Data {
    let trace = trace ?? launch
    let count = (body["records"] as? [[String: Any]])?.count
    var request = body
    if let context = await trace?.attempt(.init(status: .sending, recordCount: count)) {
      request["operation_context"] = ["trace_key": context.trace_key, "operation": context.operation.rawValue, "seq": context.seq]
      request["device"] = device
    }
    do {
      let response = try await hub.request(path, body: JSONSerialization.data(withJSONObject: request))
      if let count, let receipt = DeliveryReceipt.decode(response, batchCount: count) {
        trace?.record(.state, .running, .init(status: .acknowledged, accepted: receipt.accepted,
                                             duplicates: receipt.duplicates, rejected: receipt.rejected.count))
      }
      return response
    } catch {
      switch error {
      case WorkerError.pendingDelivery:
        trace?.record(.state, .running, .init(status: .requeued, retryable: true))
      case WorkerError.deliveryPaused:
        trace?.record(.state, .running, .init(status: .interrupted, retryable: true, code: .interrupted))
      default:
        trace?.record(.error, .running, .failure(error))
      }
      throw error
    }
  }
  private func conversationExists(_ meta: AudioMetadata) throws -> Bool {
    let path = try store.directory(for: meta).path
    do {
      return try FileManager.default.attributesOfItem(atPath: path)[.type] as? FileAttributeType == .typeDirectory
    } catch let error as NSError where error.domain == NSCocoaErrorDomain &&
        [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(error.code) {
      return false
    }
  }
  func cacheURL(_ meta: AudioMetadata) throws -> URL {
    let url = try store.directory(for: meta).appendingPathComponent("speakers.json")
    guard (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true else { throw WorkerError.cache }
    return url
  }
  func save(_ cache: SpeakerCache, _ meta: AudioMetadata) throws {
    let url = try cacheURL(meta)
    try store.writePrivateData(cache.encodedForStorage(), to: url)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
  func clustered(_ meta: AudioMetadata, refreshMusic: Bool = false, voiceprint: Voiceprint? = nil) throws -> SpeakerCache {
    let url = try cacheURL(meta)
    let meetingOnly = refreshMusic && meta.hasTimedMeeting
    var knownMusicSegments: Set<Int>?
    if FileManager.default.fileExists(atPath: url.path) {
      let cache = try JSONDecoder().decode(SpeakerCache.self, from: store.readPrivateData(at: url))
      guard cache.segments == meta.segments else { throw WorkerError.cache }
      // The retained line identities refer to these particular clusters, even after an ingest retry.
      guard refreshMusic, cache.meetingRelabel == nil else { return cache }
      if meetingOnly && cache.meetingOnly != true {
        // Rebuild only pending work. Never renumber speakers in saved records.
        knownMusicSegments = nil
      } else if let rejected = cache.musicSegments {
        let candidates = rejected.union(cache.musicVoiceprintCheck?.matchedSegments ?? [])
        guard !candidates.isEmpty, cache.musicVoiceprintCheck?.fingerprint != voiceprint?.fingerprint else { return cache }
        knownMusicSegments = candidates
      } else if !meta.segments.contains(where: { analyzer.tagsMusic($0, in: meta) }) || !analyzer.hasMusicTagger {
        return cache
      }
    }
    let cache = try analyzer.computeClusters(meta, voiceprint: voiceprint, knownMusicSegments: knownMusicSegments,
                                            meetingOnly: meetingOnly)
    try save(cache, meta); return cache
  }
  /// 已经写进历史的对话按新规则重新认人：记录不改，每句是谁、哪句是扬声器声音另存在 hub（docs/design.md 3.4：归属关系另存一张表）。
  func relabel(_ meta: AudioMetadata) async throws {
    var cache = try analyzer.computeClusters(meta, filterMusic: false, splitMeetingClips: false)
    let meeting = meta.hasMeetingContext
    let uploaded = cache.speakers.filter { meeting || $0.track == .mic }
    if !uploaded.isEmpty {
      guard try conversationExists(meta) else { return }
      let response = try await post("/v1/audio/embeddings", ["device": device, "conversation_ref": meta.id, "t_start": meta.t_start,
        "t_end": meta.t_end!, "speakers": uploaded.map { ["local": $0.local, "track": $0.track.rawValue, "seconds": $0.seconds, "centroid": $0.centroid] as [String: Any] }])
      cache.hub = try JSONDecoder().decode(EmbeddingsResponse.self, from: response).speakers
    }
    // The already saved transcript has one line per original segment.
    let clips = analyzer.speechClips(meta, split: false)
    let candidates = try analyzer.bleedSegments(meta, clips: clips, windows: cache.windows)
    let transcripts = meeting ? try analyzer.transcribe(meta, clips: clips, windows: cache.windows) : []
    let bleed = WorkerLogic.confirmedBleed(candidates, segments: meta.segments, lines: transcripts, meeting: meta.isMeeting)
    let ids = Dictionary(uniqueKeysWithValues: cache.hub.map { ($0.local, $0.speaker_id) })
    let windows = Dictionary(grouping: cache.windows, by: \.segment)
    let lines: [[String: Any]] = meta.segments.enumerated().compactMap { i, segment in
      if segment.track == .sys && !meta.isMeeting(segment) { return nil }
      let local = WorkerLogic.majority(windows[i] ?? [])
      return ["at": WorkerLogic.clock(segment.t_start, seconds: true), "speaker_id": ids[local] as Any? ?? NSNull(), "hidden": bleed.contains(i)]
    }
    guard try conversationExists(meta) else { return }
    _ = try await post("/v1/audio/lines", ["device": device, "conversation_ref": meta.id, "lines": lines])
    try save(cache, meta)
  }

  private func relabelMeeting(_ meta: AudioMetadata, cache: SpeakerCache,
                              plan: SpeakerCache.MeetingRelabel, voiceprint: Voiceprint) async throws {
    let confirmed = Set(cache.speakers.filter(voiceprint.isSelf).map(\.local))
    let lines: [[String: Any]] = plan.microphoneLines.compactMap { line in
      let isSelf = confirmed.contains(line.local)
      guard isSelf || line.temporarySelf else { return nil }
      return ["at": line.at, "line_index": line.index, "role": isSelf ? "self" : "other"]
    }
    guard try conversationExists(meta) else { return }
    if !lines.isEmpty {
      let response = try await post("/v1/audio/lines", ["device": device, "conversation_ref": meta.id,
        "record_id": plan.recordID, "lines": lines])
      guard let reply = try JSONSerialization.jsonObject(with: response) as? [String: Any],
            reply["stored"] as? Int == lines.count else { throw WorkerError.response }
    }
    var completed = cache
    completed.meetingRelabel = nil
    try save(completed, meta)
  }
  func syncAudio(terms: Bool = false) async throws -> Sync {
    let suffix = terms ? "&local_terms=1" : ""
    let data = try await hub.request("/v1/audio/sync?device=\(device)&conversation_relisten=1\(suffix)", body: nil)
    return try validatedSync(data)
  }

  private func validatedSync(_ data: Data) throws -> Sync {
    let sync = try JSONDecoder().decode(Sync.self, from: data)
    guard (0...365).contains(sync.retention_days), sync.voiceprint.map({ $0.vector.count == 512 && $0.vector.allSatisfy(\.isFinite) && WorkerLogic.unit($0.vector).count == 512 && $0.threshold.isFinite && (0...1).contains($0.threshold) }) ?? true else { throw WorkerError.response }
    return sync
  }

  func recover(_ locator: String, loadTranscriber: () throws -> any Transcription) async throws {
    let lease = try store.lockWorker()
    defer { lease.releaseWorkerLock() }
    try await recover(store.takeRecoveryRequest(locator), loadTranscriber: loadTranscriber)
  }

  // Runs only for a one-shot selection. Speaker and echo analysis remain local.
  func recover(_ request: RecordingRecoveryRequest, loadTranscriber: () throws -> any Transcription) async throws {
    func check(_ sync: Sync, _ meta: AudioMetadata) throws {
      let purge = AudioPolicy.date(sync.purge_before)
      guard sync.purge_before == nil || purge != nil,
            !sync.delete_conversations.contains(meta.id),
            !AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days, purgeBefore: purge) else {
        throw RecordingRecoveryError.expired
      }
    }
    let sync = try await syncAudio()
    let (original, retained, selected) = try store.resolveRecovery(request)
    try check(sync, original)
    var context = retained
    context.segments = analyzer.ordered(context.segments)
    // The user listened to these clips and chose them, so the music filter must not drop them again.
    let cache = try analyzer.computeClusters(context, filterMusic: false, voiceprint: sync.voiceprint)
    let speech = try analyzer.speech(context, cache: cache, selected: selected, using: loadTranscriber())
    guard !speech.isEmpty else { throw RecordingRecoveryError.noSpeech }
    let labels = WorkerLogic.speakerLabels(cache.speakers, lines: speech, voiceprint: sync.voiceprint?.vector, threshold: sync.voiceprint?.threshold ?? 1)
    let fresh = try await syncAudio()
    try check(fresh, original)
    _ = try store.resolveRecovery(request)
    var recordMeta = original
    recordMeta.segments = original.segments.filter { selected[$0.file] != nil }
    var record = WorkerLogic.record(meta: recordMeta, device: device, lines: speech, labels: labels, ids: [:], retention: fresh.retention_days)
    record["id"] = original.id
    let app = context.meeting_apps.first
    var plain = Record(device: device, source: "mac.audio", kind: "span",
                       start: AudioPolicy.date(original.t_start)!, end: AudioPolicy.date(original.t_end),
                       context: RecordContext(app: app), title: record["title"] as! String,
                       body: record["body"] as! String, capture: Capture(method: "asr"))
    let originalBody = plain.body
    plain = RecordRedaction.record(plain)
    record["title"] = plain.title; record["body"] = plain.body
    record["sensitivity"] = plain.sensitivity; record["redactions"] = plain.redactions
    if var metadata = record["context"] as? [String: Any] {
      metadata["app"] = plain.context?.app as Any? ?? NSNull()
      record["context"] = metadata
    }
    guard (record["body"] as! String).unicodeScalars.count <= 200000 else { throw WorkerError.recordTooLarge }
    let reply = try await post("/v1/ingest", ["device": device, "records": [record], "verify_audio_duplicate": true])
    guard let receipt = DeliveryReceipt.decode(reply, batchCount: 1), receipt.rejected.isEmpty else { throw WorkerError.response }
    guard receipt.accepted == 1 || receipt.verified_duplicates == 1 else { throw RecordingRecoveryError.unconfirmedSelection }
    var completed = original
    try completed.finishRecovery(at: Date())
    if receipt.accepted == 1, plain.body == originalBody {
      try? store.saveSegmentLocators(speech, for: completed, rootID: original.id)
    }
    try store.updateMetadata(completed)
    if receipt.accepted == 1 { await registerSegmentCut(completed) }
  }

  // Load chronological inventory at conversation boundaries, at most every five seconds.
  // An interrupted delivery or failed retry gets at most one attempt per worker run.
  struct Backlog {
    private var meetings: [AudioMetadata] = []
    private var daily: [AudioMetadata] = []
    private var attempted = Set<String>()
    private var streak = 0
    private var refreshed = -Double.infinity

    mutating func next(at time: TimeInterval, confirmed: Bool, load: () throws -> [AudioMetadata]) rethrows -> AudioMetadata? {
      if time - refreshed >= 5 {
        let inventory = try load()
        meetings.removeAll(keepingCapacity: true)
        daily.removeAll(keepingCapacity: true)
        for meta in inventory.reversed() where !attempted.contains(meta.id) {
          guard meta.status == .closed || meta.status == .waiting_me ||
            (meta.status == .failed && (meta.attempts ?? 0) < 3) else { continue }
          if meta.hasMeetingContext { meetings.append(meta) }
          else if meta.status != .waiting_me || confirmed { daily.append(meta) }
        }
        refreshed = time
      }
      let prioritize = !meetings.isEmpty && (streak < 3 || daily.isEmpty)
      guard let meta = prioritize ? meetings.popLast() : daily.popLast() else { return nil }
      streak = prioritize ? streak + 1 : 0
      attempted.insert(meta.id)
      return meta
    }
  }

  // The local quality can change between utterances. Even a worker that outlives
  // its host or uses a remote audio store shares the Mac's model directory.
  func holdTranscriptionModels() throws -> TranscriptionModelUse? {
    try modelsDirectory.map { try TranscriptionModelUse(in: $0.deletingLastPathComponent()) }
  }

  func run() async throws -> Int {
    let lease = try store.lockWorker()
    defer { lease.releaseWorkerLock() }
    let modelUse = try holdTranscriptionModels()
    defer { modelUse?.release() }
    if !store.allowsRelisten {
      do { try store.clearRelistenIndices() } catch { fputs("relisten_index_clear_failed\n", stderr) }
    }
    let sync: Sync
    let offline: Bool
    do {
      sync = try await syncAudio(terms: !remoteDelivery && (cloud?.localQuality ?? .fast) != .fast)
      offline = false
    } catch WorkerError.pendingDelivery where remoteDelivery {
      guard let saved = try store.offlineVoice(device: device) else { return 0 }
      sync = try validatedSync(saved)
      guard sync.voiceprint != nil else { return 0 }
      offline = true
    }
    let supportsRelisten = sync.conversation_relisten == 1
    var transcription = (offline ? nil : cloud).map { cloud in
      CloudRecordingTranscription(cloud: cloud, terms: sync.transcription_terms ?? [], local: analyzer.localTranscription) { [modelsDirectory] quality in
        guard let modelsDirectory else { throw WorkerError.models }
        return try Qwen(models: modelsDirectory, quality: quality)
      }
    }
    defer {
      transcription?.logFailures()
      analyzer.releaseModels()
    }
    let all = try store.conversations().sorted { AudioPolicy.date($0.t_start)! < AudioPolicy.date($1.t_start)! }
    var failures = 0
    var newlySavedMeetings: [AudioMetadata] = []
    var completedRecordings: [AudioMetadata] = []
    var backlog = Backlog()
    var initial: [AudioMetadata]? = all
    func pending() throws -> [AudioMetadata] {
      defer { initial = nil }
      return try initial ?? store.conversations(readOnly: true).sorted { AudioPolicy.date($0.t_start)! < AudioPolicy.date($1.t_start)! }
    }
    while var meta = try backlog.next(at: ProcessInfo.processInfo.systemUptime, confirmed: sync.voiceprint != nil, load: pending) {
      // 删除同步由采集端执行；尚未 ack 的删除或清理不得重新上传。
      if sync.delete_conversations.contains(meta.id) || AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days,
        purgeBefore: AudioPolicy.date(sync.purge_before), preservingPending: remoteDelivery) {
        if remoteDelivery { try store.clearPendingTranscript(meta) }
        continue
      }
      let start = Date()
      let trace = recorder?.trace(.transcription, subject: meta.id)
      trace?.queued(at: AudioPolicy.date(meta.t_end ?? "") ?? start)
      trace?.record(.state, .running, .init(status: .claimed))
      do {
        trace?.record(.state, .running, .init(status: .processing))
        meta.segments = analyzer.ordered(meta.segments)
        if remoteDelivery {
          if offline, try store.pendingTranscript(meta, device: device) != nil { continue }
          if !offline { try store.clearPendingTranscript(meta) }
        }
        var cache = try clustered(meta, refreshMusic: true, voiceprint: sync.voiceprint)
        let meeting = meta.hasMeetingContext
        // 还需要建立本人声纹时沿用待确认入口。已有本人声纹后，新对话只在本机划分角色。
        if sync.voiceprint == nil && cache.meetingRelabel == nil {
          let uploaded = cache.speakers.filter { meeting || $0.track == .mic }
          // 极短片段没有声纹可上传。
          if uploaded.isEmpty { cache.hub = [] } else {
            guard try conversationExists(meta) else { continue }
            let response = try await post("/v1/audio/embeddings", ["device": device, "conversation_ref": meta.id, "t_start": meta.t_start,
              "t_end": meta.t_end!, "speakers": uploaded.map { ["local": $0.local, "track": $0.track.rawValue, "seconds": $0.seconds, "centroid": $0.centroid] as [String: Any] }], trace: trace)
            cache.hub = try JSONDecoder().decode(EmbeddingsResponse.self, from: response).speakers
          }
          guard Set(cache.hub.map(\.local)) == Set(uploaded.map(\.local)), Set(cache.hub.map(\.local)).count == cache.hub.count else { throw WorkerError.response }
          try save(cache, meta)
        }
        var next = analyzer.initialAdmission(meta, cache: cache, voiceprint: sync.voiceprint)
        var saved: (recordID: String, receipt: DeliveryReceipt, hasSpeech: Bool)?
        var transientIndex: AudioRelistenIndex?
        if next == .done {
          let preserve = supportsRelisten
          let progress = meta.hasTimedMeeting && (cloud?.usesFastLocal ?? true)
            ? try? MeetingProgress(store: store, meta: meta) : nil
          let speech: [TranscriptLine]
          do {
            defer { progress?.flush() }
            speech = try analyzer.speech(meta, cache: cache, using: transcription, preserveFragments: preserve, progress: progress)
          }
          let ordered = WorkerLogic.orderedTranscript(speech)
          let fragments = preserve ? WorkerLogic.transcriptFragments(ordered).fragments : []
          let admitted = ordered.enumerated().compactMap { fragments.contains($0.offset) ? nil : $0.element }
          // Others are numbered per conversation; without a confirmed voice nobody is labelled 我 here.
          let labels = WorkerLogic.speakerLabels(cache.speakers, lines: speech, voiceprint: sync.voiceprint?.vector,
                                                 threshold: sync.voiceprint?.threshold ?? 1)
          // 归簇决定显示标签。准入还要求消回声后保留的发言本身达到本人声纹门槛。
          if try !analyzer.passesSpeechAdmission(admitted, cache: cache, meta: meta, voiceprint: sync.voiceprint) {
            next = .skipped
          } else {
            let displayLabels = sync.voiceprint == nil ? analyzer.unconfirmedMeetingLabels(speech, cache: cache, meta: meta) : [:]
            var record = WorkerLogic.record(meta: meta, device: device, lines: speech, labels: labels, ids: [:],
                                            retention: sync.retention_days, displayLabels: displayLabels.filter { $0.value != "我" })
            if remoteDelivery { record["id"] = meta.id }
            if preserve, let prior = meta.relisten { record["id"] = prior.rootID }
            guard (record["body"] as! String).unicodeScalars.count <= 200000 else { throw WorkerError.recordTooLarge }
            guard try conversationExists(meta) else { continue }
            if let plan = cache.meetingRelabel {
              // If ingest previously timed out, the hub may already hold the original labels.
              record["id"] = plan.recordID
            } else if meeting, sync.voiceprint == nil, let recordID = record["id"] as? String {
              // Confirmation can identify any microphone speaker, even without a temporary self label.
              let lines = WorkerLogic.orderedTranscript(speech).enumerated().compactMap { index, line -> SpeakerCache.MeetingRelabel.Line? in
                guard line.segment.track == .mic else { return nil }
                return .init(index: index, at: WorkerLogic.clock(line.segment.t_start, seconds: true), local: line.local,
                             temporarySelf: displayLabels[line.segment] == "我")
              }
              if !lines.isEmpty {
                cache.meetingRelabel = .init(recordID: recordID, microphoneLines: lines)
                try save(cache, meta)
              }
            }
            if let plan = cache.meetingRelabel, sync.voiceprint == nil,
               plan.microphoneLines.contains(where: \.temporarySelf),
               var context = record["context"] as? [String: Any], var extra = context["extra"] as? [String: Any] {
              // The original transcript and summaries keep the unconfirmed role.
              extra["temporary_self_lines"] = plan.microphoneLines.filter(\.temporarySelf).map { "\($0.index)/\($0.at)" }
              context["extra"] = extra
              record["context"] = context
            }
            if preserve, let root = record["id"] as? String {
              if let index = meta.relisten ?? makeRelistenIndex(root: root, lines: ordered, fragments: fragments, labels: labels) {
                let ready = meta.relisten != nil
                if store.allowsRelisten {
                  meta.relisten = index
                  if !ready && !persistRelistenIndex(meta) { meta.relisten = nil }
                } else { meta.relisten = nil }
                if meta.relisten == nil { transientIndex = index }
              }
            } else if meta.relisten != nil {
              meta.relisten = nil
              persistRelistenIndex(meta)
            }
            if remoteDelivery {
              try store.savePendingTranscript(record, for: meta)
              if offline { continue }
            }
            let response = try await post("/v1/ingest", ["device": device, "records": [record]], trace: trace)
            guard let receipt = DeliveryReceipt.decode(response, batchCount: 1), receipt.rejected.isEmpty else { throw WorkerError.response }
            if let recordID = record["id"] as? String {
              saved = (recordID, receipt, !speech.isEmpty)
              if receipt.accepted == 1 { try? store.saveSegmentLocators(ordered, for: meta, rootID: recordID) }
            }
          }
        }
        guard try conversationExists(meta) else { continue }
        if meta.hasTimedMeeting { try store.clearMeetingProgress(meta) }
        if offline { continue }
        if next == .skipped { _ = try await post("/v1/audio/conversations/\(meta.id)/skipped", [:], trace: trace) }
        var completed = meta
        try completed.transition(to: next, at: Date())
        if let saved {
          completed.confirmSavedTranscript(saved.recordID, receipt: saved.receipt, hasSpeech: saved.hasSpeech)
        }
        if remoteDelivery { try store.clearPendingTranscript(meta) }
        try store.updateMetadata(completed)
        if completed.status == .done, saved?.receipt.accepted == 1 { await registerSegmentCut(completed) }
        if completed.status == .done, let index = transientIndex ?? completed.relisten, !index.initiallyCollapsed.isEmpty {
          await publishInitialRelisten(&completed, transient: transientIndex)
        }
        if completed.status == .done, cache.meetingRelabel != nil { newlySavedMeetings.append(completed) }
        meta = completed
        completedRecordings.append(completed)
        if next == .waiting_me {
          trace?.record(.state, .running, .init(status: .requeued))
        } else {
          trace?.record(.result, .succeeded, .init(status: next == .skipped ? .skipped : .acknowledged,
                                                   duration: Date().timeIntervalSince(start)))
        }
      } catch WorkerError.deliveryPaused {
        return failures
      } catch WorkerError.pendingDelivery {
        // A mailbox receipt may arrive after this worker's request budget.
        // Retain the audio and its retry budget for the next run.
        continue
      } catch {
        if (try? conversationExists(meta)) == false {
          trace?.record(.result, .cancelled, .init(status: .interrupted))
          continue
        }
        // 不序列化底层异常；HTTP 错误可能携带请求内容或服务端转写文字。
        do {
          try meta.transition(to: .failed, at: Date(), error: "音频处理失败")
          if (meta.attempts ?? 0) >= 3 { try? store.clearMeetingProgress(meta) }
          try store.updateMetadata(meta)
          let retry = (meta.attempts ?? 0) < 3
          if retry { trace?.record(.error, .running, .init(status: .requeued, retryable: true, code: .unknown)) }
          else { trace?.record(.result, .failed, .init(retryable: false, code: .unknown)) }
        } catch {
          if (try? conversationExists(meta)) == false {
            trace?.record(.result, .cancelled, .init(status: .interrupted))
            continue
          }
          trace?.record(.error, .running, .init(retryable: true, code: .storage))
          fputs("\(meta.id) metadata_failed\n", stderr)
        }
        failures += 1
      }
      var usage = rusage(); getrusage(RUSAGE_SELF, &usage)
      fputs("\(meta.id) \(meta.status.rawValue) segments=\(meta.segments.count) seconds=\(String(format: "%.3f", Date().timeIntervalSince(start))) peak_rss_bytes=\(usage.ru_maxrss)\n", stderr)
    }
    if cloud?.usesFastLocal ?? true {
      let deadline = Date().addingTimeInterval(20)
      for meta in all where meta.status == .open && meta.hasTimedMeeting && !sync.delete_conversations.contains(meta.id) {
        // The queue may already have finalized a meeting that was open at launch.
        guard let directory = try? store.directory(for: meta),
              let latest = try? store.readMetadata(at: directory, readOnly: true) else { continue }
        try? analyzer.prepareMeeting(latest, until: deadline)
      }
    }
    // Keep engines warm across the whole queue, then drop them before network
    // maintenance, which can take minutes even when no further inference is needed.
    transcription?.logFailures()
    transcription = nil
    analyzer.releaseModels()
    newRecordingsDone()
    if offline { return failures }
    await registerPendingSegmentCuts()
    // 旧版写进历史的对话按新规则重认，每次最多花 5 分钟，剩下的下次接着做。
    let relabelUntil = Date().addingTimeInterval(300)
    var relabelLeft = false
    for meta in (all.reversed() + newlySavedMeetings) where meta.status == .done && meta.manually_recovered != true {
      guard (try? store.audioGeneration(meta)) == 0 else { continue }
      guard Date() < relabelUntil else { relabelLeft = true; break }
      if sync.delete_conversations.contains(meta.id) || AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days, purgeBefore: AudioPolicy.date(sync.purge_before)) { continue }
      let cached = (try? cacheURL(meta)).flatMap { try? store.readPrivateData(at: $0) }
      if let cached, SpeakerCache.isSettled(cached) { continue }
      let current = cached.flatMap { try? JSONDecoder().decode(SpeakerCache.self, from: $0) }
      var sorted = meta
      sorted.segments = analyzer.ordered(sorted.segments)
      do {
        if let current, let plan = current.meetingRelabel {
          guard let voiceprint = sync.voiceprint else { continue }
          try await relabelMeeting(sorted, cache: current, plan: plan, voiceprint: voiceprint)
        } else if meta.removing_original_audio != true, current?.version != SpeakerCache.current {
          try await relabel(sorted)
        }
      }
      catch WorkerError.deliveryPaused { return failures }
      catch WorkerError.pendingDelivery { relabelLeft = true }
      catch {
        if (try? conversationExists(meta)) == false { continue }
        relabelLeft = true; failures += 1; fputs("\(meta.id) relabel_failed\n", stderr)
      }
    }
    let marker = store.root.appendingPathComponent(WorkerLogic.relabelMarker)
    if relabelLeft {
      if FileManager.default.fileExists(atPath: marker.path) { try FileManager.default.removeItem(at: marker) }
    } else if !FileManager.default.fileExists(atPath: marker.path) {
      FileManager.default.createFile(atPath: marker.path, contents: Data(), attributes: [.posixPermissions: 0o600])
    }
    for request in sync.sample_requests {
      guard var meta = all.first(where: { $0.id == request.conversation_ref }), (try? store.audioGeneration(meta)) == 0, meta.status != .open, meta.removing_original_audio != true, meta.manually_recovered != true,
        !sync.delete_conversations.contains(meta.id), !AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days, purgeBefore: AudioPolicy.date(sync.purge_before)) else { continue }
      do {
        meta.segments.sort { AudioPolicy.date($0.t_start)! == AudioPolicy.date($1.t_start)! ? $0.file < $1.file : AudioPolicy.date($0.t_start)! < AudioPolicy.date($1.t_start)! }
        let cache = try clustered(meta)
        guard cache.hub.contains(where: { $0.local == request.local && $0.speaker_id == request.speaker_id }) else { continue }
        // hub 每个说话人最多存 3 段、每段对话发一次请求：每次只发该说话人在段对话里最响的一段，
        // 3 段样本分别来自 3 段对话。只截连续窗口，避免混入其他人的试听。
        // 用户报告：按"最长"选会把远处、隔墙的细微声音当成样本，听不出是谁。
        let windows = analyzer.sampleWindows(cache, in: meta).filter { $0.local == request.local && $0.count >= 24000 }
        let candidates = Set(windows.map(\.segment)).sorted()
          .sorted { meta.segments[$0].dbfs > meta.segments[$1].dbfs }
        var best: (segment: Int, range: Range<Int>, dbfs: Double)?
        // 先按整段响度排，最多解码前 3 段找最响的连续窗口。
        for i in candidates.prefix(3) {
          let samples = try analyzer.audio(meta.segments[i], meta)
          let runs = WorkerLogic.runs(windows.filter { $0.segment == i })
          guard let loudest = WorkerLogic.loudest(runs, in: samples, limit: 96000), loudest.dbfs.isFinite else { continue }
          if best == nil || loudest.dbfs > best!.dbfs { best = (i, loudest.range, loudest.dbfs) }
        }
        if let best {
          let samples = try analyzer.audio(meta.segments[best.segment], meta)
          let end = min(best.range.upperBound, best.range.lowerBound + 160000)
          guard end <= samples.count else { throw WorkerError.cache }
          let clip = ["mime": "audio/wav", "data": WorkerLogic.wav(WorkerLogic.normalize(Array(samples[best.range.lowerBound..<end]))).base64EncodedString()]
          guard try conversationExists(meta) else { continue }
          _ = try await post("/v1/audio/samples", ["request_id": request.id, "clips": [clip]])
        }
      } catch WorkerError.deliveryPaused { return failures }
      catch {
        if (try? conversationExists(meta)) == false { continue }
        failures += 1; fputs("\(meta.id) sample_failed\n", stderr)
      }
    }
    if supportsRelisten && store.allowsRelisten {
      // Historical relabeling can have reopened the speaker and ASR models.
      analyzer.releaseModels()
      await settleRelisten(sync, knownRecordings: Set(all.map(\.id)))
    }
    store.packAfterWork(new: completedRecordings, history: all) { meta in
      !sync.delete_conversations.contains(meta.id) && !AudioPolicy.shouldDelete(meta, now: Date(),
        retentionDays: sync.retention_days, purgeBefore: AudioPolicy.date(sync.purge_before))
    }
    return failures
  }
}

extension Worker {
  enum SegmentRegistrationResult: Equatable { case registered, rejected, retry, skipped }

  /// 6.15 `audio.cut.register`. Log only a fixed category for terminal rejections.
  @discardableResult
  func registerSegmentCut(_ meta: AudioMetadata, log: (String) -> Void = { fputs($0 + "\n", stderr) }) async -> SegmentRegistrationResult {
    guard store.segmentRegistrationPending(meta) else { return .skipped }
    let body: Data
    do { body = try store.segmentRegistration(for: meta).json() }
    catch SegmentCutError.blocked { return .retry }
    catch AudioError.busy { return .retry }
    catch {
      // Missing proofs do not appear later; mark them so each run does not rebuild them.
      log("segment registration rejected: needs_review")
      try? store.markSegmentRegistered(meta)
      return .rejected
    }
    do {
      _ = try await hub.request("/v1/audio/cut/register", body: body)
      try? store.markSegmentRegistered(meta)
      return .registered
    } catch let refused as AudioRequestRefused where [400, 404, 409].contains(refused.status) {
      log("segment registration rejected: refused")
      try? store.markSegmentRegistered(meta)
      return .rejected
    } catch {
      return .retry
    }
  }

  func registerPendingSegmentCuts(limit: Int = 20) async {
    // 本轮开头已经完整读过一遍；这里只重读之后变过的，不再把全部录音解密第二遍。
    guard let all = try? store.conversations(readOnly: true) else { return }
    for meta in all.filter(store.segmentRegistrationPending).prefix(limit) {
      if await registerSegmentCut(meta) == .retry { return }
    }
  }
}
