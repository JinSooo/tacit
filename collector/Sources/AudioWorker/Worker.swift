import Foundation
import CollectorCore
import AudioStore
import CryptoKit
import Darwin

struct Voiceprint: Decodable {
  static let defaultThreshold = 0.49
  let vector: [Float]
  let threshold: Double

  func similarity(to embedding: [Float]) -> Double { WorkerLogic.cosine(embedding, vector) }
  func matches(_ embedding: [Float]) -> Bool { similarity(to: embedding) >= threshold }

  // A retry can use a different reference or threshold. Cache the decision without storing the reference vector.
  var fingerprint: Data {
    var hash = SHA256()
    vector.withUnsafeBytes { hash.update(bufferPointer: $0) }
    withUnsafeBytes(of: threshold) { hash.update(bufferPointer: $0) }
    return Data(hash.finalize())
  }
}
struct SampleRequest: Decodable { let id: String; let speaker_id: String; let conversation_ref: String; let local: String }
struct Sync: Decodable {
  let retention_days: Int
  let voiceprint: Voiceprint?
  let sample_requests: [SampleRequest]
  let purge_before: String?
  let delete_conversations: [String]
}
struct HubSpeaker: Codable { let local: String; let speaker_id: String; let label: String; let is_me: Bool }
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
    guard let r = response as? HTTPURLResponse, (200..<300).contains(r.statusCode) else { throw WorkerError.http }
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
      try channel.writeLine(encoder.encode(req))
      guard let line = try channel.readLine() else { throw WorkerError.http }
      let reply = try decoder.decode(AudioProxyResponse.self, from: line)
      if reply.id == id, reply.error == "remote_delivery_pending" { throw WorkerError.pendingDelivery }
      if reply.id == id, reply.error == "remote_delivery_paused" { throw WorkerError.deliveryPaused }
      guard reply.id == id, reply.ok, reply.status == 200, let replyBody = reply.body else {
        throw WorkerError.http
      }
      return try encoder.encode(replyBody)
    }
  }
}
// 只含窗口位置、声纹和 hub id；不保存文字或明文音频。首次上传前原子落盘，重跑及样本请求复用完全相同的 S 编号。
struct SpeakerCache: Codable {
  struct MusicVoiceprintCheck: Codable {
    let fingerprint: Data?
    let matchedSegments: Set<Int>
  }
  struct MeetingRelabel: Codable {
    struct Line: Codable {
      let index: Int
      let at: String
      let local: String
      let temporarySelf: Bool
    }
    let recordID: String
    let microphoneLines: [Line]
  }

  let segments: [AudioSegment]
  let windows: [VoiceWindow]
  let speakers: [LocalSpeaker]
  var hub: [HubSpeaker]
  /// 2：归并说话人并识别短段；3：扩展扬声器声音；4：会议隐藏需同时有声纹和文字覆盖。旧录音按新规则重认。
  var version: Int? = nil
  // nil means no tagger was available, including caches written by older workers.
  var musicSegments: Set<Int>? = nil
  // Old caches omit this field. A check without a fingerprint had no confirmed reference.
  var musicVoiceprintCheck: MusicVoiceprintCheck? = nil
  var meetingRelabel: MeetingRelabel? = nil
  static let current = 4
}

private struct SpeechClip {
  let source: Int
  let segment: AudioSegment
  var samples: Range<Int>? = nil
  let period: Int?
}

final class Worker {
  let store: AudioStore; let hub: any HubTransport; let device: String
  let remoteDelivery: Bool
  let loadModels: () throws -> any Inference
  let decode: (Data) throws -> [Float]
  private var models: (any Inference)?
  private let recorder: OperationRecorder?
  private let launch: OperationTrace?
  private let loadMusicTagger: () throws -> (any MusicTagging)?
  private lazy var musicTagger: (any MusicTagging)? = {
    do {
      let tagger = try loadMusicTagger()
      if tagger == nil { fputs("audio_tagging_model_missing\n", stderr) }
      return tagger
    } catch {
      fputs("audio_tagging_model_load_failed\n", stderr)
      return nil
    }
  }()
  init(store: AudioStore, hub: any HubTransport, device: String, remoteDelivery: Bool = false,
       decode: @escaping (Data) throws -> [Float] = AudioCodec.decode, recorder: OperationRecorder? = nil,
       launch: OperationTrace? = nil, loadMusicTagger: @escaping () throws -> (any MusicTagging)? = { nil },
       loadModels: @escaping () throws -> any Inference) {
    self.store = store; self.hub = hub; self.device = device; self.remoteDelivery = remoteDelivery; self.decode = decode; self.loadModels = loadModels
    self.recorder = recorder; self.launch = launch; self.loadMusicTagger = loadMusicTagger
  }

  func flushDiagnostics() async { await recorder?.drain() }
  func inference() throws -> any Inference {
    if let models { return models }; let m = try loadModels(); models = m; return m
  }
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
  func audio(_ segment: AudioSegment, _ meta: AudioMetadata) throws -> [Float] {
    let decoded = try decode(store.readSegment(segment.file, meta: meta))
    return WorkerLogic.trimPadding(decoded)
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
    try store.writePrivateData(JSONEncoder().encode(cache), to: url)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
  func clustered(_ meta: AudioMetadata, refreshMusic: Bool = false, voiceprint: Voiceprint? = nil) throws -> SpeakerCache {
    let url = try cacheURL(meta)
    var knownMusicSegments: Set<Int>?
    if FileManager.default.fileExists(atPath: url.path) {
      let cache = try JSONDecoder().decode(SpeakerCache.self, from: store.readPrivateData(at: url))
      guard cache.segments == meta.segments else { throw WorkerError.cache }
      // The retained line identities refer to these particular clusters, even after an ingest retry.
      guard refreshMusic, cache.meetingRelabel == nil else { return cache }
      if let rejected = cache.musicSegments {
        let candidates = rejected.union(cache.musicVoiceprintCheck?.matchedSegments ?? [])
        guard !candidates.isEmpty, cache.musicVoiceprintCheck?.fingerprint != voiceprint?.fingerprint else { return cache }
        knownMusicSegments = candidates
      } else if !meta.segments.contains(where: { tagsMusic($0, in: meta) }) || musicTagger == nil {
        return cache
      }
    }
    let cache = try computeClusters(meta, voiceprint: voiceprint, knownMusicSegments: knownMusicSegments)
    try save(cache, meta); return cache
  }
  private func tagsMusic(_ segment: AudioSegment, in meta: AudioMetadata) -> Bool {
    segment.track == .mic && !meta.isMeeting(segment)
  }

  /// 只算不存：给 clustered 和本机分析用。
  func computeClusters(_ meta: AudioMetadata, filterMusic: Bool = true, voiceprint: Voiceprint? = nil,
                       knownMusicSegments: Set<Int>? = nil, splitMeetingClips: Bool = true) throws -> SpeakerCache {
    let tagger = filterMusic && knownMusicSegments == nil &&
      meta.segments.contains(where: { tagsMusic($0, in: meta) }) ? musicTagger : nil
    var musicSegments = Set<Int>()
    var musicMatches = Set<Int>()
    var windows: [VoiceWindow] = [], speakers: [LocalSpeaker] = [], short: [(window: VoiceWindow, vector: [Float])] = []
    let clipsBySource = Dictionary(grouping: speechClips(meta, split: splitMeetingClips), by: \.source)
    for (index, segment) in meta.segments.enumerated() {
      // 旧元数据沿用原有簇编号，已经发出的试听请求仍可定位。
      if meta.meeting_periods != nil, segment.track == .sys, !meta.isMeeting(segment) { continue }
      let samples = try audio(segment, meta)
      var isMusic = knownMusicSegments?.contains(index) == true
      if let tagger, tagsMusic(segment, in: meta), !samples.isEmpty {
        do {
          isMusic = MusicTaggingPolicy.isMusic(try tagger.probabilities(MusicTaggingPolicy.window(samples)))
        } catch { fputs("audio_tagging_inference_failed\n", stderr) }
      }
      let clips = (clipsBySource[index] ?? []).filter { segment.track == .mic || meta.meeting_periods == nil || $0.period != nil }
      let ranges = clips.map { ($0.samples ?? samples.indices).clamped(to: samples.indices) }
      let ws = ranges.flatMap { range in
        WorkerLogic.windows(count: range.count, segment: index).map {
          VoiceWindow(segment: index, offset: range.lowerBound + $0.offset, count: $0.count)
        }
      }
      var musicEmbeddings: [[Float]]?
      if isMusic {
        guard let voiceprint else {
          musicSegments.insert(index)
          continue
        }
        let vectors = try ws.map { try inference().embedding($0, in: samples) }
        guard vectors.contains(where: voiceprint.matches) else {
          musicSegments.insert(index)
          continue
        }
        musicEmbeddings = vectors
        musicMatches.insert(index)
      }
      for (offset, var window) in ws.enumerated() {
        let vector = try musicEmbeddings?[offset] ?? inference().embedding(window, in: samples)
        window.local = WorkerLogic.assign(vector: vector, track: segment.track, seconds: Double(window.count) / 16000, speakers: &speakers)
        windows.append(window)
      }
      // Short pieces can borrow an existing cluster after consolidation without moving its center.
      for range in ranges where (WorkerLogic.shortSegmentSamples..<24000).contains(range.count) {
        let window = VoiceWindow(segment: index, offset: range.lowerBound, count: range.count)
        short.append((window, try inference().embedding(window, in: samples)))
      }
    }
    WorkerLogic.apply(WorkerLogic.consolidate(speakers), windows: &windows, speakers: &speakers)
    for s in short {
      if let local = WorkerLogic.nearest(s.vector, track: meta.segments[s.window.segment].track, speakers: speakers) {
        var window = s.window
        window.local = local
        windows.append(window)
      }
    }
    let check = musicSegments.isEmpty && musicMatches.isEmpty ? nil :
      SpeakerCache.MusicVoiceprintCheck(fingerprint: voiceprint?.fingerprint, matchedSegments: musicMatches)
    return SpeakerCache(segments: meta.segments, windows: windows, speakers: speakers, hub: [], version: SpeakerCache.current,
                        musicSegments: tagger == nil && knownMusicSegments == nil ? nil : musicSegments,
                        musicVoiceprintCheck: check)
  }
  private func speechClips(_ meta: AudioMetadata, split: Bool) -> [SpeechClip] {
    guard split, let periods = meta.meeting_periods else {
      return meta.segments.enumerated().map { SpeechClip(source: $0, segment: $1, period: meta.isMeeting($1) ? 0 : nil) }
    }
    // Capture has already applied the two-second allowance. Overlapping app windows cover the same audio once.
    var coverage: [Range<Date>] = []
    for period in periods.sorted(by: { $0.start < $1.start }) {
      if let last = coverage.last, period.start <= last.upperBound {
        coverage[coverage.count - 1] = last.lowerBound..<max(last.upperBound, period.end)
      } else { coverage.append(period.start..<period.end) }
    }
    return meta.segments.enumerated().flatMap { index, segment -> [SpeechClip] in
      let start = AudioPolicy.date(segment.t_start)!, end = segment.coverageEnd!
      let overlapping = coverage.indices.filter { start < coverage[$0].upperBound && coverage[$0].lowerBound < end }
      guard let first = overlapping.first else { return [SpeechClip(source: index, segment: segment, period: nil)] }
      if start >= coverage[first].lowerBound, end <= coverage[first].upperBound {
        return [SpeechClip(source: index, segment: segment, period: first)]
      }
      var clips: [SpeechClip] = []
      func append(_ lower: Date, _ upper: Date, period: Int?) {
        guard lower < upper else { return }
        let from = Int((lower.timeIntervalSince(start) * 16000).rounded())
        let through = Int((upper.timeIntervalSince(start) * 16000).rounded())
        guard from < through else { return }
        let part = AudioSegment(file: segment.file, track: segment.track, start: lower, end: upper, dbfs: segment.dbfs)
        clips.append(SpeechClip(source: index, segment: part, samples: from..<through, period: period))
      }
      var cursor = start
      for period in overlapping {
        let window = coverage[period]
        let lower = max(start, window.lowerBound), upper = min(end, window.upperBound)
        append(cursor, lower, period: nil)
        append(lower, upper, period: period)
        cursor = upper
      }
      append(cursor, end, period: nil)
      return clips
    }
  }

  private func audio(_ clip: SpeechClip, _ meta: AudioMetadata, selected: RecoverableRecording.Clip? = nil) throws -> [Float] {
    let samples = try selected.map { WorkerLogic.trimPadding(try decode(store.readRecoveryClip($0, in: meta))) }
      ?? audio(meta.segments[clip.source], meta)
    guard let range = clip.samples else { return samples }
    return Array(samples[range.clamped(to: samples.indices)])
  }

  private func speechWindows(_ windows: [VoiceWindow], clips: [SpeechClip]) -> [VoiceWindow] {
    let bySource = Dictionary(grouping: windows, by: \.segment)
    return clips.enumerated().flatMap { index, clip in
      (bySource[clip.source] ?? []).compactMap { window -> VoiceWindow? in
        var range = window.offset..<(window.offset + window.count)
        if let samples = clip.samples { range = range.clamped(to: samples) }
        guard !range.isEmpty else { return nil }
        return VoiceWindow(segment: index, offset: range.lowerBound - (clip.samples?.lowerBound ?? 0), count: range.count, local: window.local)
      }
    }
  }

  /// 麦克风那路里其实是扬声器声音的段（和同时播放的系统声音是同一个声音）。
  private func bleedSegments(_ meta: AudioMetadata, clips: [SpeechClip], windows: [VoiceWindow], skipping: Set<Int> = []) throws -> Set<Int> {
    var sysVoice: [Int: [Float]] = [:], out = Set<Int>()
    func voice(_ i: Int) throws -> [Float]? {
      if let v = sysVoice[i] { return v }
      let a = try audio(clips[i], meta)
      guard a.count >= WorkerLogic.shortSegmentSamples else { return nil }
      let v = try inference().embedding(a); sysVoice[i] = v; return v
    }
    for (i, clip) in clips.enumerated() where clip.segment.track == .mic && !skipping.contains(i) {
      let segment = clip.segment
      let overlapping = clips.indices.filter { j in
        let system = clips[j].segment
        return system.track == .sys && (clip.period == nil || clip.period == clips[j].period) &&
          AudioPolicy.date(segment.t_start)! < AudioPolicy.date(system.t_end)! && AudioPolicy.date(system.t_start)! < AudioPolicy.date(segment.t_end)!
      }
      guard !overlapping.isEmpty else { continue }
      let a = try audio(clip, meta)
      guard a.count >= WorkerLogic.shortSegmentSamples else { continue }
      if WorkerLogic.isBleed(mic: try inference().embedding(a), sys: try overlapping.compactMap(voice)) { out.insert(i) }
    }
    // 会议里每段都要独立命中声纹，不能因同一说话人的其他段像回声就一起隐藏。
    let outsideMeeting = out.filter { clips[$0].period == nil }
    let meetingSegments = Set(clips.filter { $0.period != nil }.map(\.segment))
    return out.union(WorkerLogic.expandBleed(outsideMeeting, windows: windows, segments: clips.map(\.segment), including: { !meetingSegments.contains($0) }))
  }
  private func transcribe(_ meta: AudioMetadata, clips: [SpeechClip], windows: [VoiceWindow], skipping: Set<Int> = [],
                          selected: [String: RecoverableRecording.Clip]? = nil, using transcriber: (any Transcription)? = nil) throws -> [TranscriptLine] {
    var lines: [TranscriptLine] = []
    let segments = clips.map(\.segment)
    let windowsByClip = Dictionary(grouping: windows, by: \.segment)
    for (i, clip) in clips.enumerated() {
      let segment = clip.segment
      // 非会议的系统转写只辅助去回声，不写进记录。
      if segment.track == .sys && clip.period == nil && !WorkerLogic.overlapsMic(segment, segments) { continue }
      if skipping.contains(i) { continue }
      if let selected, selected[segment.file] == nil { continue }
      let samples = try audio(clip, meta, selected: selected?[segment.file])
      guard !samples.isEmpty else { continue }
      let recognition = try (transcriber ?? inference()).transcribe(samples)
      if !recognition.text.isEmpty {
        lines.append(TranscriptLine(segment: segment, local: WorkerLogic.majority(windowsByClip[i] ?? []),
          text: recognition.text, confidence: recognition.confidence, language: recognition.language, clipSeconds: Double(samples.count) / 16000))
      }
    }
    return lines
  }
  private func speech(_ meta: AudioMetadata, cache: SpeakerCache,
                      selected: [String: RecoverableRecording.Clip]? = nil,
                      using transcriber: (any Transcription)? = nil) throws -> [TranscriptLine] {
    let clips = speechClips(meta, split: true)
    let segments = clips.map(\.segment)
    let periods = Dictionary(uniqueKeysWithValues: clips.compactMap { clip in clip.period.map { (clip.segment, $0) } })
    let meeting = { (segment: AudioSegment) in periods[segment] != nil }
    let windows = speechWindows(cache.windows, clips: clips)
    let music = Set(clips.indices.filter { cache.musicSegments?.contains(clips[$0].source) == true })
    let candidates = try bleedSegments(meta, clips: clips, windows: windows, skipping: music)
    let skipping = music.union(candidates.filter { clips[$0].period == nil })
    let lines = try transcribe(meta, clips: clips, windows: windows, skipping: skipping, selected: selected, using: transcriber)
    let bleed = WorkerLogic.confirmedBleed(candidates, segments: segments, lines: lines, meeting: meeting,
                                         sameMeeting: { periods[$0] == periods[$1] })
    let hidden = Set(bleed.map { segments[$0] })
    let kept = WorkerLogic.removeEcho(lines.filter { !hidden.contains($0.segment) }, meeting: meeting)
    return WorkerLogic.cleanTranscript(kept.filter { $0.segment.track == .mic || meeting($0.segment) })
  }

  private func unconfirmedMeetingLabels(_ speech: [TranscriptLine], cache: SpeakerCache, meta: AudioMetadata) -> [AudioSegment: String] {
    guard meta.meeting_periods != nil else { return [:] }
    let clips = speechClips(meta, split: true)
    let windows = Dictionary(grouping: speechWindows(cache.windows, clips: clips), by: \.segment)
    let indices = Dictionary(uniqueKeysWithValues: clips.enumerated().map { ($1.segment, $0) })
    let ordered = WorkerLogic.orderedTranscript(speech)
    let byPeriod = Dictionary(grouping: ordered) { line in indices[line.segment].flatMap { clips[$0].period } }
    var labels: [AudioSegment: String] = [:]
    for (period, lines) in byPeriod where period != nil {
      let mic = lines.filter { $0.segment.track == .mic }
      let speakers = Set(mic.flatMap { line in indices[line.segment].flatMap { windows[$0] }?.map(\.local) ?? [] })
      let seconds = mic.reduce(0.0) { total, line in
        // Do not count the AAC tail padding as speech.
        let duration = AudioPolicy.date(line.segment.t_end)!.timeIntervalSince(AudioPolicy.date(line.segment.t_start)!)
        return total + min(line.clipSeconds ?? 0, duration)
      }
      if let speaker = speakers.first, speakers.count == 1, mic.allSatisfy({ $0.local == speaker }),
         seconds >= 20, lines.contains(where: { $0.segment.track == .sys }) {
        for line in mic { labels[line.segment] = "我" }
      } else if speakers.count > 1 {
        var others: [String: Int] = [:]
        for line in lines {
          let number = others[line.local] ?? (others.count + 1)
          others[line.local] = number
          labels[line.segment] = "对方 \(number)"
        }
      }
    }
    return labels
  }

  private func containsDirectSelfSpeech(_ speech: [TranscriptLine], cache: SpeakerCache,
                                        meta: AudioMetadata, voiceprint: Voiceprint) throws -> Bool {
    // Music matches were already checked window by window. They count if the line survived echo removal and cleanup.
    if let matched = cache.musicVoiceprintCheck?.matchedSegments {
      let spokenFiles = Set(speech.map(\.segment.file))
      if matched.contains(where: { meta.segments.indices.contains($0) && spokenFiles.contains(meta.segments[$0].file) }) { return true }
    }
    let confirmed = Set(cache.speakers.filter {
      WorkerLogic.isSelf($0, voiceprint: voiceprint.vector, threshold: voiceprint.threshold)
    }.map(\.local))
    let candidates = Set(speech.filter { $0.segment.track == .mic && confirmed.contains($0.local) }.map(\.segment.file))
    let windows = Dictionary(grouping: cache.windows, by: \.segment)
    for (index, segment) in meta.segments.enumerated() where candidates.contains(segment.file) {
      guard let segmentWindows = windows[index] else { continue }
      let samples = try audio(segment, meta)
      for window in segmentWindows {
        if try voiceprint.matches(inference().embedding(window, in: samples)) { return true }
      }
    }
    return false
  }

  /// 已经写进历史的对话按新规则重新认人：记录不改，每句是谁、哪句是扬声器声音另存在 hub（docs/design.md 3.4：归属关系另存一张表）。
  func relabel(_ meta: AudioMetadata) async throws {
    var cache = try computeClusters(meta, filterMusic: false, splitMeetingClips: false)
    let meeting = meta.hasMeetingContext
    let uploaded = cache.speakers.filter { meeting || $0.track == .mic }
    if !uploaded.isEmpty {
      guard try conversationExists(meta) else { return }
      let response = try await post("/v1/audio/embeddings", ["device": device, "conversation_ref": meta.id, "t_start": meta.t_start,
        "t_end": meta.t_end!, "speakers": uploaded.map { ["local": $0.local, "track": $0.track.rawValue, "seconds": $0.seconds, "centroid": $0.centroid] as [String: Any] }])
      cache.hub = try JSONDecoder().decode(EmbeddingsResponse.self, from: response).speakers
    }
    // The already saved transcript has one line per original segment.
    let clips = speechClips(meta, split: false)
    let candidates = try bleedSegments(meta, clips: clips, windows: cache.windows)
    let transcripts = meeting ? try transcribe(meta, clips: clips, windows: cache.windows) : []
    let bleed = WorkerLogic.confirmedBleed(candidates, segments: meta.segments, lines: transcripts, meeting: meta.isMeeting)
    let ids = Dictionary(uniqueKeysWithValues: cache.hub.map { ($0.local, $0.speaker_id) })
    let lines: [[String: Any]] = meta.segments.enumerated().compactMap { i, segment in
      if segment.track == .sys && !meta.isMeeting(segment) { return nil }
      let local = WorkerLogic.majority(cache.windows.filter { $0.segment == i })
      return ["at": WorkerLogic.clock(segment.t_start, seconds: true), "speaker_id": ids[local] as Any? ?? NSNull(), "hidden": bleed.contains(i)]
    }
    guard try conversationExists(meta) else { return }
    _ = try await post("/v1/audio/lines", ["device": device, "conversation_ref": meta.id, "lines": lines])
    try save(cache, meta)
  }

  private func relabelMeeting(_ meta: AudioMetadata, cache: SpeakerCache,
                              plan: SpeakerCache.MeetingRelabel, voiceprint: Voiceprint) async throws {
    let confirmed = Set(cache.speakers.filter {
      WorkerLogic.isSelf($0, voiceprint: voiceprint.vector, threshold: voiceprint.threshold)
    }.map(\.local))
    let lines: [[String: Any]] = plan.microphoneLines.compactMap { line in
      let isSelf = confirmed.contains(line.local)
      guard isSelf || line.temporarySelf else { return nil }
      return ["at": line.at, "line_index": line.index, "role": isSelf ? "self" : "other"]
    }
    guard try conversationExists(meta) else { return }
    let response = try await post("/v1/audio/lines", ["device": device, "conversation_ref": meta.id,
      "record_id": plan.recordID, "lines": lines])
    guard let reply = try JSONSerialization.jsonObject(with: response) as? [String: Any],
          reply["stored"] as? Int == lines.count else { throw WorkerError.response }
    var completed = cache
    completed.meetingRelabel = nil
    try save(completed, meta)
  }
  private func ordered(_ segments: [AudioSegment]) -> [AudioSegment] {
    segments.sorted {
      let a = AudioPolicy.date($0.t_start)!, b = AudioPolicy.date($1.t_start)!
      return a == b ? $0.file < $1.file : a < b
    }
  }

  private func syncAudio() async throws -> Sync {
    let sync = try JSONDecoder().decode(Sync.self, from: await hub.request("/v1/audio/sync?device=\(device)", body: nil))
    guard (0...365).contains(sync.retention_days), sync.voiceprint.map({ $0.vector.count == 512 && $0.vector.allSatisfy(\.isFinite) && WorkerLogic.unit($0.vector).count == 512 && $0.threshold.isFinite && (0...1).contains($0.threshold) }) ?? true else { throw WorkerError.response }
    return sync
  }

  func recover(_ locator: String, loadTranscriber: () throws -> any Transcription) async throws {
    let lease = try store.lockWorker()
    defer { try? lease.close() }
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
    context.segments = ordered(context.segments)
    // The user listened to these clips and chose them, so the music filter must not drop them again.
    let cache = try computeClusters(context, filterMusic: false, voiceprint: sync.voiceprint)
    let speech = try speech(context, cache: cache, selected: selected, using: loadTranscriber())
    guard !speech.isEmpty else { throw RecordingRecoveryError.noSpeech }
    var labels = ["": "未知说话人"]
    for speaker in cache.speakers {
      labels[speaker.local] = sync.voiceprint.map {
        WorkerLogic.isSelf(speaker, voiceprint: $0.vector, threshold: $0.threshold)
      } == true ? "我" : "对方"
    }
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
    try store.updateMetadata(completed)
  }

  func run() async throws -> Int {
    let lease = try store.lockWorker()
    defer { try? lease.close() }
    let sync = try await syncAudio()
    let all = try store.conversations().sorted { AudioPolicy.date($0.t_start)! < AudioPolicy.date($1.t_start)! }
    var failures = 0
    var newlySavedMeetings: [AudioMetadata] = []
    for var meta in all where meta.status == .closed || (meta.status == .failed && (meta.attempts ?? 0) < 3) ||
      (meta.status == .waiting_me && (sync.voiceprint != nil || meta.hasMeetingContext)) {
      // 删除同步由采集端执行；尚未 ack 的删除或清理不得重新上传。
      if sync.delete_conversations.contains(meta.id) || AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days,
        purgeBefore: AudioPolicy.date(sync.purge_before), preservingPending: remoteDelivery) { continue }
      let start = Date()
      let trace = recorder?.trace(.transcription, subject: meta.id)
      trace?.queued(at: AudioPolicy.date(meta.t_end ?? "") ?? start)
      trace?.record(.state, .running, .init(status: .claimed))
      do {
        trace?.record(.state, .running, .init(status: .processing))
        meta.segments = ordered(meta.segments)
        var cache = try clustered(meta, refreshMusic: true, voiceprint: sync.voiceprint)
        let meeting = meta.hasMeetingContext
        // 还需要建立本人声纹时沿用待确认入口。已有本人声纹后，新对话只在本机划分角色。
        if sync.voiceprint == nil {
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
        var next = WorkerLogic.decision(speakers: cache.speakers, voiceprint: sync.voiceprint?.vector,
                                        threshold: sync.voiceprint?.threshold ?? 1, meeting: meeting)
        if cache.musicVoiceprintCheck?.matchedSegments.isEmpty == false { next = .done }
        var saved: (recordID: String, receipt: DeliveryReceipt, hasSpeech: Bool)?
        if next == .done {
          var labels = ["": "对方"]
          for speaker in cache.speakers {
            labels[speaker.local] = sync.voiceprint.map {
              WorkerLogic.isSelf(speaker, voiceprint: $0.vector, threshold: $0.threshold)
            } == true ? "我" : "对方"
          }
          let speech = try speech(meta, cache: cache)
          // 归簇决定显示标签。准入还要求消回声后保留的发言本身达到本人声纹门槛。
          if !meeting, let voiceprint = sync.voiceprint,
             try !containsDirectSelfSpeech(speech, cache: cache, meta: meta, voiceprint: voiceprint) {
            next = .skipped
          } else {
            let displayLabels = sync.voiceprint == nil ? unconfirmedMeetingLabels(speech, cache: cache, meta: meta) : [:]
            var record = WorkerLogic.record(meta: meta, device: device, lines: speech, labels: labels, ids: [:],
                                            retention: sync.retention_days, displayLabels: displayLabels.filter { $0.value != "我" })
            if remoteDelivery { record["id"] = meta.id }
            guard (record["body"] as! String).unicodeScalars.count <= 200000 else { throw WorkerError.recordTooLarge }
            guard try conversationExists(meta) else { continue }
            if let plan = cache.meetingRelabel {
              // If ingest previously timed out, the hub may already hold the original labels.
              record["id"] = plan.recordID
            } else if displayLabels.values.contains("我"), let recordID = record["id"] as? String {
              let lines = WorkerLogic.orderedTranscript(speech).enumerated().compactMap { index, line -> SpeakerCache.MeetingRelabel.Line? in
                guard line.segment.track == .mic else { return nil }
                return .init(index: index, at: WorkerLogic.clock(line.segment.t_start, seconds: true), local: line.local,
                             temporarySelf: displayLabels[line.segment] == "我")
              }
              cache.meetingRelabel = .init(recordID: recordID, microphoneLines: lines)
              try save(cache, meta)
            }
            if let plan = cache.meetingRelabel, sync.voiceprint == nil,
               var context = record["context"] as? [String: Any], var extra = context["extra"] as? [String: Any] {
              // The original transcript and summaries keep the unconfirmed role.
              extra["temporary_self_lines"] = plan.microphoneLines.filter(\.temporarySelf).map { "\($0.index)/\($0.at)" }
              context["extra"] = extra
              record["context"] = context
            }
            let response = try await post("/v1/ingest", ["device": device, "records": [record]], trace: trace)
            guard let receipt = DeliveryReceipt.decode(response, batchCount: 1), receipt.rejected.isEmpty else { throw WorkerError.response }
            if let recordID = record["id"] as? String { saved = (recordID, receipt, !speech.isEmpty) }
          }
        }
        guard try conversationExists(meta) else { continue }
        if next == .skipped { _ = try await post("/v1/audio/conversations/\(meta.id)/skipped", [:], trace: trace) }
        var completed = meta
        try completed.transition(to: next, at: Date())
        if let saved {
          completed.confirmSavedTranscript(saved.recordID, receipt: saved.receipt, hasSpeech: saved.hasSpeech)
        }
        try store.updateMetadata(completed)
        if completed.status == .done, cache.meetingRelabel != nil { newlySavedMeetings.append(completed) }
        meta = completed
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
    // 旧版写进历史的对话按新规则重认，每次最多花 5 分钟，剩下的下次接着做。
    let relabelUntil = Date().addingTimeInterval(300)
    var relabelLeft = false
    for meta in (all.reversed() + newlySavedMeetings) where meta.status == .done && meta.manually_recovered != true {
      guard Date() < relabelUntil else { relabelLeft = true; break }
      if sync.delete_conversations.contains(meta.id) || AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days, purgeBefore: AudioPolicy.date(sync.purge_before)) { continue }
      let current = (try? cacheURL(meta)).flatMap { try? store.readPrivateData(at: $0) }.flatMap { try? JSONDecoder().decode(SpeakerCache.self, from: $0) }
      var sorted = meta
      sorted.segments = ordered(sorted.segments)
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
      guard var meta = all.first(where: { $0.id == request.conversation_ref }), meta.status != .open, meta.removing_original_audio != true, meta.manually_recovered != true,
        !sync.delete_conversations.contains(meta.id), !AudioPolicy.shouldDelete(meta, now: Date(), retentionDays: sync.retention_days, purgeBefore: AudioPolicy.date(sync.purge_before)) else { continue }
      do {
        meta.segments.sort { AudioPolicy.date($0.t_start)! == AudioPolicy.date($1.t_start)! ? $0.file < $1.file : AudioPolicy.date($0.t_start)! < AudioPolicy.date($1.t_start)! }
        let cache = try clustered(meta)
        guard cache.hub.contains(where: { $0.local == request.local && $0.speaker_id == request.speaker_id }) else { continue }
        // hub 每个说话人最多存 3 段、每段对话发一次请求：每次只发该说话人在段对话里最响的一段，
        // 3 段样本分别来自 3 段对话。只截连续窗口，避免混入其他人的试听。
        // 用户报告：按"最长"选会把远处、隔墙的细微声音当成样本，听不出是谁。
        let candidates = meta.segments.indices.filter { i in cache.windows.contains { $0.segment == i && $0.local == request.local && $0.count >= 24000 } }
          .sorted { meta.segments[$0].dbfs > meta.segments[$1].dbfs }
        var best: (segment: Int, range: Range<Int>, dbfs: Double)?
        // 先按整段响度排，最多解码前 3 段找最响的连续窗口。
        for i in candidates.prefix(3) {
          let samples = try audio(meta.segments[i], meta)
          let runs = WorkerLogic.runs(cache.windows.filter { $0.segment == i && $0.local == request.local && $0.count >= 24000 })
          guard let loudest = WorkerLogic.loudest(runs, in: samples, limit: 96000), loudest.dbfs.isFinite else { continue }
          if best == nil || loudest.dbfs > best!.dbfs { best = (i, loudest.range, loudest.dbfs) }
        }
        if let best {
          let samples = try audio(meta.segments[best.segment], meta)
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
    return failures
  }
}
