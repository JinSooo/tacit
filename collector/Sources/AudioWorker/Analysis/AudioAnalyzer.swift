import AudioStore
import CollectorCore
import CryptoKit
import Foundation

package struct Voiceprint: Decodable {
  package static let defaultThreshold = 0.49
  package let vector: [Float]
  package let threshold: Double
  private let additionalCentroids: [[Float]]

  private enum CodingKeys: String, CodingKey { case vector, threshold }

  package init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    self.init(vector: try values.decode([Float].self, forKey: .vector),
              threshold: try values.decode(Double.self, forKey: .threshold))
  }

  package init(vector: [Float], threshold: Double, additionalCentroids: [[Float]] = []) {
    self.vector = vector
    self.threshold = threshold
    self.additionalCentroids = additionalCentroids
  }

  package func similarity(to embedding: [Float]) -> Double {
    additionalCentroids.reduce(WorkerLogic.cosine(embedding, vector)) { max($0, WorkerLogic.cosine(embedding, $1)) }
  }
  package func matches(_ embedding: [Float]) -> Bool { similarity(to: embedding) >= threshold }
  package func isSelf(_ speaker: LocalSpeaker) -> Bool { speaker.track == .mic && matches(speaker.centroid) }

  // A retry can use a different reference or threshold. Cache the decision without storing the reference vector.
  package var fingerprint: Data {
    var hash = SHA256()
    vector.withUnsafeBytes { hash.update(bufferPointer: $0) }
    withUnsafeBytes(of: threshold) { hash.update(bufferPointer: $0) }
    for centroid in additionalCentroids { centroid.withUnsafeBytes { hash.update(bufferPointer: $0) } }
    return Data(hash.finalize())
  }
}
package struct HubSpeaker: Codable { package let local: String; package let speaker_id: String; package let label: String; package let is_me: Bool }

package struct SpeakerCache: Codable {
  package struct MusicVoiceprintCheck: Codable {
    package let fingerprint: Data?
    package let matchedSegments: Set<Int>
  }
  package struct MeetingRelabel: Codable {
    package struct Line: Codable {
      package let index: Int
      package let at: String
      package let local: String
      package let temporarySelf: Bool

      package init(index: Int, at: String, local: String, temporarySelf: Bool) {
        self.index = index
        self.at = at
        self.local = local
        self.temporarySelf = temporarySelf
      }
    }
    package let recordID: String
    package let microphoneLines: [Line]

    package init(recordID: String, microphoneLines: [Line]) {
      self.recordID = recordID
      self.microphoneLines = microphoneLines
    }
  }

  package let segments: [AudioSegment]
  package let windows: [VoiceWindow]
  package private(set) var speakers: [LocalSpeaker]
  package var hub: [HubSpeaker]
  /// 2：归并说话人并识别短段；3：扩展扬声器声音；4：会议隐藏需同时有声纹和文字覆盖。旧录音按新规则重认。
  package var version: Int? = nil
  // nil means no tagger was available, including caches written by older workers.
  package var musicSegments: Set<Int>? = nil
  // Old caches omit this field. A check without a fingerprint had no confirmed reference.
  package var musicVoiceprintCheck: MusicVoiceprintCheck? = nil
  package var meetingRelabel: MeetingRelabel? = nil
  // Older caches may contain microphone windows from either side of a meeting.
  package var meetingOnly: Bool? = nil
  package static let current = 4

  // Clustering always starts from the audio. Retries, relabeling and sample
  // requests only read the final centroid. Keep the legacy array field so
  // earlier workers can still decode the encrypted cache.
  package func encodedForStorage() throws -> Data {
    var stored = self
    for index in speakers.indices { stored.speakers[index].weightedSum = [] }
    return try JSONEncoder().encode(stored)
  }

  /// 已按当前规则认过、也没有等本人声纹的会议。每段声音结束都要对全部旧录音问一遍，
  /// 先在原文里找这两个字段，不为此解码几十 KB 的声纹；找不准时返回 false，由调用方完整解码。
  package static func isSettled(_ encoded: Data) -> Bool {
    encoded.range(of: Data("\"meetingRelabel\"".utf8)) == nil &&
      [",", "}"].contains { encoded.range(of: Data("\"version\":\(current)\($0)".utf8)) != nil }
  }
}

package struct SpeechClip {
  let source: Int
  let segment: AudioSegment
  var samples: Range<Int>? = nil
  let period: Int?
}

struct ClipAudio {
  let samples: [Float]
  let frames: Range<Int>
  let fingerprint: String?
}

package enum MusicObservation {
  case notEvaluated, inferenceFailed, evaluated(maximum: Float?)
}

package struct EchoObservation {
  package let acousticClipsSkipped: Int
  package let textClipsRemoved: Int
}

package final class AudioAnalyzer {
  private let store: AudioStore
  private let loadModels: () throws -> any Inference
  private let decode: (Data) throws -> [Float]
  private var models: (any Inference)?
  private let loadMusicTagger: () throws -> (any MusicTagging)?
  private var loadedTagger: (any MusicTagging)?
  private var triedTagger = false
  private var musicTagger: (any MusicTagging)? {
    if triedTagger { return loadedTagger }
    triedTagger = true
    do {
      loadedTagger = try loadMusicTagger()
      if loadedTagger == nil { fputs("audio_tagging_model_missing\n", stderr) }
    } catch {
      fputs("audio_tagging_model_load_failed\n", stderr)
    }
    return loadedTagger
  }
  package var hasMusicTagger: Bool { musicTagger != nil }

  /// End a batch, including the separate tagging process. Later work loads only what it uses.
  package func releaseModels() {
    models = nil
    loadedTagger = nil
    triedTagger = false
  }

  package init(store: AudioStore, decode: @escaping (Data) throws -> [Float] = AudioCodec.decode,
               loadMusicTagger: @escaping () throws -> (any MusicTagging)? = { nil },
               loadModels: @escaping () throws -> any Inference) {
    self.store = store
    self.decode = decode
    self.loadMusicTagger = loadMusicTagger
    self.loadModels = loadModels
  }

  private func inference() throws -> any Inference {
    if let models { return models }; let m = try loadModels(); models = m; return m
  }
  package func localTranscription(_ samples: [Float]) throws -> Recognition {
    try inference().transcribe(samples)
  }
  package func audio(_ segment: AudioSegment, _ meta: AudioMetadata) throws -> [Float] {
    try store.readSamples(segment.file, meta: meta, decode: decode)
  }

  package func tagsMusic(_ segment: AudioSegment, in meta: AudioMetadata) -> Bool {
    segment.track == .mic && !meta.isMeeting(segment)
  }

  /// 只算不存：给 clustered 和本机分析用。
  package func computeClusters(_ meta: AudioMetadata, filterMusic: Bool = true, voiceprint: Voiceprint? = nil,
                               knownMusicSegments: Set<Int>? = nil, splitMeetingClips: Bool = true,
                               meetingOnly: Bool = false,
                               observeMusic: ((MusicObservation) -> Void)? = nil) throws -> SpeakerCache {
    let tagger = filterMusic && knownMusicSegments == nil &&
      meta.segments.contains(where: { tagsMusic($0, in: meta) }) ? musicTagger : nil
    // Rechecking cached music segments against a new voiceprint needs their speech and singing scores again.
    let rechecker = filterMusic && voiceprint != nil && knownMusicSegments?.isEmpty == false ? musicTagger : nil
    var musicSegments = Set<Int>()
    var musicMatches = Set<Int>()
    var windows: [VoiceWindow] = [], speakers: [LocalSpeaker] = [], short: [(window: VoiceWindow, vector: [Float])] = []
    let clipsBySource = Dictionary(grouping: speechClips(meta, split: splitMeetingClips), by: \.source)
    for (index, segment) in meta.segments.enumerated() {
      // 旧元数据沿用原有簇编号，已经发出的试听请求仍可定位。
      if meta.meeting_periods != nil, segment.track == .sys, !meta.isMeeting(segment) { continue }
      let samples = try audio(segment, meta)
      var isMusic = knownMusicSegments?.contains(index) == true
      var speechOverMusic = false
      if isMusic, let rechecker, !samples.isEmpty {
        speechOverMusic = (try? rechecker.probabilities(MusicTaggingPolicy.window(samples)))
          .map(MusicTaggingPolicy.isSpeechOverMusic) ?? false
      }
      if (tagger != nil || observeMusic != nil), tagsMusic(segment, in: meta) {
        if let tagger, !samples.isEmpty {
          do {
            let probabilities = try tagger.probabilities(MusicTaggingPolicy.window(samples))
            isMusic = MusicTaggingPolicy.isMusic(probabilities)
            speechOverMusic = MusicTaggingPolicy.isSpeechOverMusic(probabilities)
            observeMusic?(.evaluated(maximum: MusicTaggingPolicy.categories.compactMap { probabilities[$0] }.max()))
          } catch {
            fputs("audio_tagging_inference_failed\n", stderr)
            observeMusic?(.inferenceFailed)
          }
        } else {
          observeMusic?(.notEvaluated)
        }
      }
      let clips = (clipsBySource[index] ?? []).filter {
        $0.period != nil || (!meetingOnly && (segment.track == .mic || meta.meeting_periods == nil))
      }
      let ranges = clips.map { ($0.samples ?? samples.indices).clamped(to: samples.indices) }
      let ws = ranges.flatMap { range in
        WorkerLogic.windows(count: range.count, segment: index).map {
          VoiceWindow(segment: index, offset: range.lowerBound + $0.offset, count: $0.count)
        }
      }
      var musicEmbeddings: [[Float]]?
      if isMusic {
        guard let voiceprint, speechOverMusic else {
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
      var window = s.window
      let track = meta.segments[window.segment].track
      if let local = WorkerLogic.nearest(s.vector, track: track, speakers: speakers) {
        window.local = local
        windows.append(window)
      } else if meetingOnly, track == .mic, voiceprint?.matches(s.vector) == true {
        // A boundary can leave just a short reply. It must match the confirmed
        // voice directly, without borrowing a speaker from outside the meeting.
        window.local = WorkerLogic.assign(vector: s.vector, track: track, seconds: Double(window.count) / 16000, speakers: &speakers)
        windows.append(window)
      }
    }
    let check = musicSegments.isEmpty && musicMatches.isEmpty ? nil :
      SpeakerCache.MusicVoiceprintCheck(fingerprint: voiceprint?.fingerprint, matchedSegments: musicMatches)
    return SpeakerCache(segments: meta.segments, windows: windows, speakers: speakers, hub: [], version: SpeakerCache.current,
                        musicSegments: tagger == nil && knownMusicSegments == nil ? nil : musicSegments,
                        musicVoiceprintCheck: check, meetingOnly: meetingOnly)
  }
  package static func meetingCoverage(_ periods: [MeetingMicrophonePeriod]) -> [Range<Date>] {
    // Capture has already applied the two-second allowance. Overlapping app windows cover the same audio once.
    var coverage: [Range<Date>] = []
    for period in periods.sorted(by: { $0.start < $1.start }) {
      if let last = coverage.last, period.start <= last.upperBound {
        coverage[coverage.count - 1] = last.lowerBound..<max(last.upperBound, period.end)
      } else { coverage.append(period.start..<period.end) }
    }
    return coverage
  }

  package func speechClips(_ meta: AudioMetadata, split: Bool) -> [SpeechClip] {
    guard split, let periods = meta.meeting_periods else {
      return meta.segments.enumerated().map { SpeechClip(source: $0, segment: $1, period: meta.isMeeting($1) ? 0 : nil) }
    }
    let coverage = Self.meetingCoverage(periods)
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

  package func outsideMeetingSamples(_ meta: AudioMetadata) throws -> (mic: Int, sys: Int) {
    let outside = Dictionary(grouping: speechClips(meta, split: true).filter { $0.period == nil }, by: \.source)
    var totals = (mic: 0, sys: 0)
    for (index, clips) in outside {
      let segment = meta.segments[index]
      if segment.track == .sys && !meta.hasMeetingContext { continue }
      let samples = try audio(segment, meta).indices
      let count = clips.reduce(0) { $0 + ($1.samples ?? samples).clamped(to: samples).count }
      if segment.track == .mic { totals.mic += count } else { totals.sys += count }
    }
    return totals
  }

  private func clipAudio(_ clip: SpeechClip, _ meta: AudioMetadata, selected: RecoverableRecording.Clip? = nil) throws -> ClipAudio {
    let file = meta.segments[clip.source].file
    let (samples, fingerprint) = try store.readSamplesWithFingerprint(file, meta: meta, selected: selected, decode: decode)
    let frames = clip.samples?.clamped(to: samples.indices) ?? samples.indices
    return ClipAudio(samples: frames == samples.indices ? samples : Array(samples[frames]), frames: frames, fingerprint: fingerprint)
  }

  private func audio(_ clip: SpeechClip, _ meta: AudioMetadata) throws -> [Float] {
    try clipAudio(clip, meta).samples
  }

  package func relistenAudio(_ line: AudioRelistenIndex.Line, in meta: AudioMetadata) throws -> [Float] {
    guard let segment = meta.segments.first(where: { $0.file == line.file }) else { throw WorkerError.cache }
    let samples = try audio(segment, meta)
    guard line.firstFrame >= 0, line.firstFrame < line.endFrame, line.endFrame <= samples.count else { throw WorkerError.cache }
    return Array(samples[line.firstFrame..<line.endFrame])
  }

  /// Pending voice-confirmation requests can outlive a worker update. Restrict
  /// legacy windows without assigning a different ID to an existing speaker.
  package func sampleWindows(_ cache: SpeakerCache, in meta: AudioMetadata) -> [VoiceWindow] {
    let timed = meta.hasTimedMeeting
    let allowed = Dictionary(grouping: speechClips(meta, split: true).filter {
      $0.period != nil || (!timed && $0.segment.track == .mic)
    }, by: \.source)
    return cache.windows.flatMap { window -> [VoiceWindow] in
      let frames = window.offset..<(window.offset + window.count)
      return (allowed[window.segment] ?? []).compactMap { clip in
        let range = frames.clamped(to: clip.samples ?? frames)
        guard !range.isEmpty else { return nil }
        return VoiceWindow(segment: window.segment, offset: range.lowerBound, count: range.count, local: window.local)
      }
    }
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
  package func bleedSegments(_ meta: AudioMetadata, clips: [SpeechClip], windows: [VoiceWindow], skipping: Set<Int> = []) throws -> Set<Int> {
    let system = AudioOverlapIndex(clips, track: .sys, segment: \.segment)
    var sysVoice: [Int: [Float]] = [:], out = Set<Int>()
    func voice(_ i: Int) throws -> [Float]? {
      if let v = sysVoice[i] { return v }
      let a = try audio(clips[i], meta)
      guard a.count >= WorkerLogic.shortSegmentSamples else { return nil }
      let v = try inference().embedding(a); sysVoice[i] = v; return v
    }
    for (i, clip) in clips.enumerated() where clip.segment.track == .mic && !skipping.contains(i) {
      let overlapping = system.overlapping(clip.segment).filter { j in
        clip.period == nil || clip.period == clips[j].period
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
  package func prepareMeeting(_ meta: AudioMetadata, until deadline: Date) throws {
    guard meta.status == .open, meta.hasTimedMeeting else { return }
    let progress = try MeetingProgress(store: store, meta: meta)
    defer { progress.flush() }
    for clip in speechClips(meta, split: true) where clip.period != nil && !progress.contains(clip.segment) {
      guard Date() < deadline else { break }
      let audio = try clipAudio(clip, meta)
      if !audio.samples.isEmpty { _ = try progress.recognize(clip.segment, audio: audio, local: localTranscription) }
    }
  }

  package func transcribe(_ meta: AudioMetadata, clips: [SpeechClip], windows: [VoiceWindow], skipping: Set<Int> = [],
                          selected: [String: RecoverableRecording.Clip]? = nil, using transcriber: (any Transcription)? = nil,
                          progress: MeetingProgress? = nil) throws -> [TranscriptLine] {
    var lines: [TranscriptLine] = []
    let microphone = AudioOverlapIndex(clips, track: .mic, segment: \.segment)
    let windowsByClip = Dictionary(grouping: windows, by: \.segment)
    for (i, clip) in clips.enumerated() {
      let segment = clip.segment
      // 非会议的系统转写只辅助去回声，不写进记录。
      if segment.track == .sys && clip.period == nil && microphone.overlapping(segment).isEmpty { continue }
      if skipping.contains(i) { continue }
      if let selected, selected[segment.file] == nil { continue }
      let audio = try clipAudio(clip, meta, selected: selected?[segment.file])
      let samples = audio.samples
      guard !samples.isEmpty else { continue }
      // Echo references must never reach the configured provider, even when
      // their text would later be removed from the published transcript.
      let reference = segment.track == .sys && clip.period == nil
      let recognition: Recognition
      if let progress, clip.period != nil, selected == nil {
        recognition = try progress.recognize(segment, audio: audio, local: localTranscription)
      } else {
        recognition = try reference ? localTranscription(samples) :
          (transcriber?.transcribe(samples) ?? localTranscription(samples))
      }
      if !recognition.text.isEmpty {
        var line = TranscriptLine(segment: segment, local: WorkerLogic.majority(windowsByClip[i] ?? []),
          text: recognition.text, confidence: recognition.confidence, language: recognition.language, clipSeconds: Double(samples.count) / 16000)
        line.clipFrames = audio.frames
        lines.append(line)
      }
    }
    return lines
  }
  package func speech(_ meta: AudioMetadata, cache: SpeakerCache,
                      selected: [String: RecoverableRecording.Clip]? = nil,
                      using transcriber: (any Transcription)? = nil,
                      observeEcho: ((EchoObservation) -> Void)? = nil,
                      preserveFragments: Bool = false, progress: MeetingProgress? = nil) throws -> [TranscriptLine] {
    // The meeting exemption belongs to a time range, not to the whole file.
    // New captures separate rooms from ordinary speech. Limit retries of older
    // mixed files before recognition, including clips crossing either boundary.
    let meetingOnly = selected == nil && meta.hasTimedMeeting
    let clips = speechClips(meta, split: true).filter { !meetingOnly || $0.period != nil }
    let segments = clips.map(\.segment)
    let periods = Dictionary(uniqueKeysWithValues: clips.compactMap { clip in clip.period.map { (clip.segment, $0) } })
    let meeting = { (segment: AudioSegment) in periods[segment] != nil }
    let windows = speechWindows(cache.windows, clips: clips)
    let music = Set(clips.indices.filter { cache.musicSegments?.contains(clips[$0].source) == true })
    let candidates = try bleedSegments(meta, clips: clips, windows: windows, skipping: music)
    let skipping = music.union(candidates.filter { clips[$0].period == nil })
    let lines = try transcribe(meta, clips: clips, windows: windows, skipping: skipping, selected: selected, using: transcriber, progress: progress)
    let bleed = WorkerLogic.confirmedBleed(candidates, segments: segments, lines: lines, meeting: meeting,
                                         sameMeeting: { periods[$0] == periods[$1] })
    let automaticMeeting = progress != nil && selected == nil && meta.hasTimedMeeting
    var hidden = Set(bleed.map { segments[$0] })
    if automaticMeeting {
      MeetingPlayback.keepDistinctEnglish(in: lines, periods: periods, hidden: &hidden)
    }
    let kept = WorkerLogic.removeEcho(lines.filter { !hidden.contains($0.segment) }, meeting: meeting)
    if let observeEcho {
      let acoustic = candidates.filter { clips[$0].period == nil }.count
      let recognizedMic = lines.filter { $0.segment.track == .mic }.count
      let keptMic = kept.filter { $0.segment.track == .mic }.count
      observeEcho(.init(acousticClipsSkipped: acoustic, textClipsRemoved: recognizedMic - keptMic))
    }
    var speech = kept.filter { $0.segment.track == .mic || meeting($0.segment) }
    // Only the fast local path has a progress cache. Keep the original
    // first pass for echo decisions, manual selections and all other modes.
    if automaticMeeting {
      speech = MeetingPlayback.refine(speech, clips: clips, read: { try self.audio($0, meta) }, local: localTranscription)
    }
    return preserveFragments ? WorkerLogic.transcriptFragments(speech).lines : WorkerLogic.cleanTranscript(speech)
  }

  package func makeRelistener(language: String) throws -> any Transcription {
    try inference().makeRelistener(language: language)
  }

  package func unconfirmedMeetingLabels(_ speech: [TranscriptLine], cache: SpeakerCache, meta: AudioMetadata) -> [AudioSegment: String] {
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

  package func initialAdmission(_ meta: AudioMetadata, cache: SpeakerCache, voiceprint: Voiceprint?) -> AudioStatus {
    if cache.musicVoiceprintCheck?.matchedSegments.isEmpty == false { return .done }
    return WorkerLogic.decision(speakers: cache.speakers, meeting: meta.hasMeetingContext, isSelf: voiceprint.map { $0.isSelf })
  }

  package func passesSpeechAdmission(_ speech: [TranscriptLine], cache: SpeakerCache,
                                     meta: AudioMetadata, voiceprint: Voiceprint?) throws -> Bool {
    guard !meta.hasMeetingContext, let voiceprint else { return true }
    // Music matches were already checked window by window. They count if the line survived echo removal and cleanup.
    if let matched = cache.musicVoiceprintCheck?.matchedSegments {
      let spokenFiles = Set(speech.map(\.segment.file))
      if matched.contains(where: { meta.segments.indices.contains($0) && spokenFiles.contains(meta.segments[$0].file) }) { return true }
    }
    let confirmed = Set(cache.speakers.filter(voiceprint.isSelf).map(\.local))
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

  package func ordered(_ segments: [AudioSegment]) -> [AudioSegment] {
    segments.sorted {
      let a = AudioPolicy.date($0.t_start)!, b = AudioPolicy.date($1.t_start)!
      return a == b ? $0.file < $1.file : a < b
    }
  }

}
