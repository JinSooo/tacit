import Foundation
import SherpaOnnxC

// Microphone time is measured in mono 16 kHz samples throughout the queue.
struct PCM: Codable {
  static let rate = 16_000
  let bytes: Data
  var count: Int { bytes.count / 2 }
  var hasFrames: Bool { !bytes.isEmpty && bytes.count.isMultiple(of: 2) }
  var seconds: TimeInterval { Double(count) / Double(Self.rate) }

  init(bytes: Data) { self.bytes = bytes }

  private enum CodingKeys: String, CodingKey { case bytes, deflateV1 }

  init(from decoder: Decoder) throws {
    let fields = try decoder.container(keyedBy: CodingKeys.self)
    if fields.contains(.deflateV1) {
      guard !fields.contains(.bytes) else { throw LocalError.damaged }
      bytes = try PCMDeflate.unpack(fields.decode(Data.self, forKey: .deflateV1))
    } else {
      bytes = try fields.decode(Data.self, forKey: .bytes)
    }
  }

  func encode(to encoder: Encoder) throws {
    var fields = encoder.container(keyedBy: CodingKeys.self)
    if encoder.userInfo[PCMDeflate.localRecording] as? Bool == true, let packed = PCMDeflate.pack(bytes) {
      try fields.encode(packed, forKey: .deflateV1)
    } else {
      try fields.encode(bytes, forKey: .bytes)
    }
  }

  init(_ samples: [Float]) {
    let shorts = samples.map { Int16(max(-32768, min(32767, ($0 * 32768).rounded()))) }
    bytes = shorts.withUnsafeBytes { Data($0) }
  }

  var samples: [Float] {
    bytes.withUnsafeBytes { raw in
      (0..<count).map { Float(raw.loadUnaligned(fromByteOffset: 2 * $0, as: Int16.self)) / 32768 }
    }
  }

  // Called only for a quiet reply the listener chose to play. One gain
  // across the clip preserves its dynamics. Never raise the device volume.
  func forQuietPlayback() -> PCM {
    let input = samples
    let peak = input.reduce(Float.zero) { max($0, abs($1)) }
    guard peak > 0, peak < 0.25 else { return self }
    let gain = min(128, 0.25 / peak)
    return PCM(input.map { $0 * gain })
  }
}

struct Take: Codable {
  let session: UUID  // changes on explicit stop
  let run: UUID      // changes even on a temporary route break
  var start: Date
  var audio: PCM
  var end: Date { start.addingTimeInterval(audio.seconds) }
}

struct Phrase {
  // Only the detector's interval counts towards speaker confirmation. Playback
  // and ASR can include the onset lost while VAD was waiting for enough frames.
  let interval: Range<Int>
  let vector: [Float]
  var leadingSamples = 0
  var recording: Range<Int> { (interval.lowerBound - leadingSamples)..<interval.upperBound }
}

struct Detection {
  var phrases: [Phrase]
  // Retain a possible unfinished sentence in the encrypted input queue.
  var consumed: Int
  // Audio-only ranges on this phone. These never carry a speaker vector.
  var quietReplies: [Range<Int>] = []

  // Validate the detector's coordinates before subtracting the padding or
  // indexing the original PCM. Each sample may belong to at most one clip.
  func phoneClips(sampleCount: Int) throws -> [(range: Range<Int>, voice: Phrase?)] {
    guard consumed > 0, consumed <= sampleCount else { throw LocalError.speech }
    var clips: [(range: Range<Int>, voice: Phrase?)] = []
    for phrase in phrases {
      guard !phrase.interval.isEmpty, phrase.interval.lowerBound >= 0,
            (0...phrase.interval.lowerBound).contains(phrase.leadingSamples),
            phrase.interval.upperBound <= consumed else { throw LocalError.damaged }
      clips.append((phrase.recording, phrase))
    }
    clips.append(contentsOf: quietReplies.map { ($0, nil) })
    clips.sort { $0.range.lowerBound < $1.range.lowerBound }
    var previousEnd = 0
    for clip in clips {
      guard !clip.range.isEmpty, clip.range.lowerBound >= previousEnd, clip.range.upperBound <= consumed
      else { throw LocalError.damaged }
      previousEnd = clip.range.upperBound
    }
    return clips
  }
}

protocol SpeechEngine: AnyObject {
  func voiceEmbedding(_ samples: [Float]) throws -> [Float]
  func detect(_ samples: [Float], final: Bool) throws -> Detection
  func detectMedia(_ samples: [Float], final: Bool) throws -> Detection
  func detectPhone(_ samples: [Float], final: Bool) throws -> Detection
  func text(_ samples: [Float]) throws -> String
  func unconfirmedText(_ samples: [Float]) throws -> String
}

extension SpeechEngine {
  func voiceEmbedding(_ samples: [Float]) throws -> [Float] { throw LocalError.speech }
  func detectMedia(_ samples: [Float], final: Bool) throws -> Detection {
    try detect(samples, final: final)
  }

  func detectPhone(_ samples: [Float], final: Bool) throws -> Detection {
    try detect(samples, final: final)
  }

  func unconfirmedText(_ samples: [Float]) throws -> String { try text(samples) }

  // A phone reply can be cut directly against an existing sentence.
  // Use the time of its neighbour, never the neighbour's audio.
  func replyText(_ samples: [Float], before gap: TimeInterval?, followsSpeech: Bool) throws -> String {
    let touchesNext = gap.map { OfflineSpeech.touchesOnset($0) } == true
    if touchesNext && OfflineSpeech.clippedOnset(samples) { return "" }
    let first = try unconfirmedText(samples)
    guard touchesNext || followsSpeech else { return QuietRoom.review(first, samples: samples, decode: text) }
    return SpeechWindow.checkPhoneEdge(first, samples: samples, decode: text)
  }
}

final class OfflineSpeech: SpeechEngine {
  func voiceEmbedding(_ samples: [Float]) throws -> [Float] { try models.embedding(samples) }

  private static let frameSamples = 512
  private static let minSpeechSamples = PCM.rate / 2
  // Silero can put the start more than 600 ms into a Mandarin phrase.
  private static let onsetPadding = PCM.rate * 3 / 4
  private static let replyTail = PCM.rate / 5

  // A short rise cut exactly where the next sentence's playback begins
  // is not an independent answer. Require four rising 32 ms frames and
  // no previous syllable. This never changes the saved or playable audio.
  static func touchesOnset(_ gap: TimeInterval) -> Bool {
    abs(gap * Double(PCM.rate) - Double(onsetPadding)) <= 0.5
  }

  static func clippedOnset(_ samples: [Float]) -> Bool {
    guard samples.count >= 4 * frameSamples else { return false }
    var end = samples.count
    var peak = 0.0
    var previous = Double.infinity
    for index in 0..<4 {
      let frame = samples[(end - frameSamples)..<end]
      let power = frame.reduce(0.0) { $0 + Double($1) * Double($1) }
      guard power > 0, power < previous else { return false }
      if index == 0 { peak = power }
      previous = power
      end -= frameSamples
    }
    guard previous * 4 < peak else { return false }
    while end > 0 {
      let start = max(0, end - frameSamples)
      let power = samples[start..<end].reduce(0.0) { $0 + Double($1) * Double($1) }
      if power * 4 >= peak { return false }
      end = start
    }
    return true
  }

  private let models: Models
  private let vad: OpaquePointer
  private let folder: URL
  private var replyDetector: OpaquePointer?
  private let music: SherpaMusicTagger?

  init(folder: URL, enableMusic: Bool = true) throws {
    models = try Models(directory: folder)
    self.folder = folder
    vad = try Self.detector(folder: folder, threshold: 0.5, minimum: Self.minSpeechSamples)
    music = enableMusic ? try? SherpaMusicTagger(directory: folder.appending(path: "audio-tagging")) : nil
  }

  private static func detector(folder: URL, threshold: Float, minimum: Int) throws -> OpaquePointer {
    let strings = Strings()
    var config = SherpaOnnxVadModelConfig()
    config.sample_rate = Int32(PCM.rate)
    config.num_threads = 1
    config.provider = strings.c("cpu")
    config.silero_vad.model = strings.c(folder.appending(path: "silero_vad.onnx").path)
    config.silero_vad.threshold = threshold
    config.silero_vad.min_silence_duration = 0.5
    config.silero_vad.min_speech_duration = Float(minimum) / Float(PCM.rate)
    config.silero_vad.window_size = Int32(Self.frameSamples)
    config.silero_vad.max_speech_duration = 20
    // A phone reply may have up to a second of detector-only context.
    let buffer: Float = minimum < Self.minSpeechSamples ? 61 : 60
    guard let detector = withExtendedLifetime(strings, { SherpaOnnxCreateVoiceActivityDetector(&config, buffer) }) else {
      throw LocalError.speech
    }
    return detector
  }

  deinit {
    SherpaOnnxDestroyVoiceActivityDetector(vad)
    if let replyDetector { SherpaOnnxDestroyVoiceActivityDetector(replyDetector) }
  }

  private func intervals(_ samples: [Float], using vad: OpaquePointer) throws -> [Range<Int>] {
    SherpaOnnxVoiceActivityDetectorReset(vad)
    samples.withUnsafeBufferPointer { data in
      for index in stride(from: 0, to: samples.count, by: Self.frameSamples) {
        SherpaOnnxVoiceActivityDetectorAcceptWaveform(vad, data.baseAddress! + index,
                                                       Int32(min(Self.frameSamples, samples.count - index)))
      }
    }
    SherpaOnnxVoiceActivityDetectorFlush(vad)
    var found = [Range<Int>]()
    while SherpaOnnxVoiceActivityDetectorEmpty(vad) == 0 {
      guard let segment = SherpaOnnxVoiceActivityDetectorFront(vad) else { throw LocalError.speech }
      defer {
        SherpaOnnxDestroySpeechSegment(segment)
        SherpaOnnxVoiceActivityDetectorPop(vad)
      }
      let from = max(found.last?.upperBound ?? 0, Int(segment.pointee.start))
      let end = min(samples.count, Int(segment.pointee.start) + Int(segment.pointee.n))
      if from < end { found.append(from..<end) }
    }
    return found
  }

  func detect(_ samples: [Float], final: Bool) throws -> Detection {
    try analyze(samples, final: final, phone: false)
  }

  func detectMedia(_ samples: [Float], final: Bool) throws -> Detection {
    try analyze(samples, final: final, phone: false, identify: false)
  }

  func detectPhone(_ samples: [Float], final: Bool) throws -> Detection {
    try analyze(samples, final: final, phone: true)
  }

  private func analyze(_ samples: [Float], final: Bool, phone: Bool, identify: Bool = true) throws -> Detection {
    guard !samples.isEmpty, samples.count <= PCM.rate * 60 else { throw LocalError.damaged }
    let found = try intervals(samples, using: vad)
    // An unconfirmed onset can still be waiting for enough speech and a complete frame.
    let pending = Self.onsetPadding + Self.minSpeechSamples + Self.frameSamples
    var result = Detection(phrases: [], consumed: final ? samples.count : max(0, samples.count - pending))
    var previous = 0
    for segment in found {
      let from = segment.lowerBound, end = segment.upperBound
      // Retain the same onset across batches, without replaying any preceding segment.
      let recordingStart = max(previous, from - Self.onsetPadding)
      if !final && end > samples.count - PCM.rate / 2 && end - from < 20 * PCM.rate {
        result.consumed = recordingStart
        break
      }
      previous = end
      result.consumed = max(result.consumed, end)
      let audio = Array(samples[from..<end])
      if let music, let tags = try? music.probabilities(MusicTaggingPolicy.window(audio)),
         MusicTaggingPolicy.isMusic(tags) { continue }
      if !identify {
        result.phrases.append(Phrase(interval: from..<end, vector: [], leadingSamples: from - recordingStart))
        continue
      }
      // Keep a single cluster assignment per phrase, never persist per-line voiceprints.
      let chunks = max(1, (audio.count + PCM.rate * 3 - 1) / (PCM.rate * 3))
      var sum = [Float](repeating: 0, count: 512)
      for i in 0..<chunks {
        let window = Array(audio[(i * audio.count / chunks)..<((i + 1) * audio.count / chunks)])
        let embedding = try models.embedding(window)
        sum = zip(sum, embedding).map(+)
      }
      let vector = WorkerLogic.unit(sum)
      guard !vector.isEmpty else { throw LocalError.speech }
      result.phrases.append(Phrase(interval: from..<end, vector: vector, leadingSamples: from - recordingStart))
    }
    if phone {
      // Watch memos already keep their gaps. For a phone, never reconsider
      // a detected voice, its onset padding or a rejected music segment.
      var cursor = 0
      for voice in found {
        let stop = max(cursor, voice.lowerBound - Self.onsetPadding)
        try recoverReplies(samples, in: cursor..<stop, result: &result)
        cursor = voice.upperBound
      }
      try recoverReplies(samples, in: cursor..<samples.count, result: &result)
    }
    return result
  }

  private func recoverReplies(_ samples: [Float], in gap: Range<Int>, result: inout Detection) throws {
    guard gap.lowerBound < result.consumed else { return }
    let firstReply = result.quietReplies.count
    // A click elsewhere in this batch must not suppress a whole quiet
    // conversation. Do not boost that frame or include it as padding.
    var start = gap.lowerBound
    for offset in stride(from: start, to: gap.upperBound, by: Self.frameSamples) {
      let end = min(offset + Self.frameSamples, gap.upperBound)
      if samples[offset..<end].contains(where: { abs($0) > QuietRoom.quietPeak }) {
        try recoverQuietSpan(samples, in: start..<offset, within: gap, result: &result)
        start = end
        if end >= result.consumed { break }
      }
    }
    try recoverQuietSpan(samples, in: start..<gap.upperBound, within: gap, result: &result)

    guard let music else { return }
    let existing = result.quietReplies[firstReply...]
    let pending = QuietRoom.missingReplies(samples[gap], excluding: existing,
                                           lead: Self.onsetPadding, tail: Self.replyTail)
    for (clip, voice) in pending {
      guard clip.lowerBound < result.consumed else { break }
      let audio = samples[clip]
      // Require both a local VAD hit inside the rise and independent
      // speech classification. Never attribute the normalized copy.
      guard let level = Self.replyLevel(audio), level.distinct,
            let detector = try? shortDetector(),
            let hits = try? intervals(audio.map { $0 * level.gain }, using: detector),
            hits.contains(where: { $0.overlaps(voice) }),
            QuietRoom.confirmsSpeech(audio, using: music, whole: true),
            let tags = try? music.probabilities(MusicTaggingPolicy.window(Array(audio))),
            !MusicTaggingPolicy.isMusic(tags) else { continue }
      if clip.upperBound > result.consumed {
        // The playback lead is not a multiple of 512. Starting the next
        // batch there can move a short syllable off its detection grid.
        // Keep the partial frame only if no saved clip owns those samples.
        let aligned = clip.lowerBound - (clip.lowerBound - gap.lowerBound) % Self.frameSamples
        let saved = result.quietReplies[firstReply...].map(\.upperBound).max() ?? gap.lowerBound
        result.consumed = aligned > 0 && aligned >= saved ? aligned : clip.lowerBound
        break
      }
      result.quietReplies.append(clip)
    }
    if result.quietReplies.count > existing.endIndex {
      result.quietReplies[firstReply...].sort { $0.lowerBound < $1.lowerBound }
    }
  }

  private func shortDetector() throws -> OpaquePointer {
    if let replyDetector { return replyDetector }
    let created = try Self.detector(folder: folder, threshold: 0.65, minimum: 3 * Self.frameSamples)
    replyDetector = created
    return created
  }

  // Move the detector grid by 16 ms. Restore the source clock before
  // looking up evidence, joining ranges or taking a playback slice.
  static func halfFrameIntervals(_ samples: [Float],
                                 detect: ([Float]) throws -> [Range<Int>]) rethrows -> [Range<Int>] {
    let shift = frameSamples / 2
    let moved = [Float](repeating: 0, count: shift) + samples
    return try detect(moved).compactMap { interval in
      guard interval.upperBound > shift else { return nil }
      return max(0, interval.lowerBound - shift)..<(interval.upperBound - shift)
    }
  }

  private func recoverQuietSpan(_ samples: [Float], in gap: Range<Int>, within original: Range<Int>,
                                result: inout Detection) throws {
    guard gap.lowerBound < result.consumed, let level = Self.replyLevel(samples[gap]) else { return }
    let room = QuietRoom(samples[gap])
    // Without a stable reference, retain the original contrast requirement.
    // At lower contrast, only probe a measured, multiband excursion.
    guard level.distinct || room?.probe != nil else { return }
    // Give a one-syllable answer a quiet lead-in even when it begins at
    // sample zero. Only the detector sees the padding and gain.
    let replyDetector = try shortDetector()
    // An edge cut from the middle of real speech can look like another
    // syllable if we manufacture a silent onset around it. Only pad a
    // standalone short recording, never a gap next to a voice or tap.
    let standalone = gap.lowerBound == 0 && gap.upperBound == samples.count
    let isolated = standalone && gap.count <= 2 * PCM.rate
    var lead = isolated ? 12 * Self.frameSamples : 0
    let tail = isolated ? 4 * Self.frameSamples : 0
    var found = [Range<Int>]()
    if level.distinct {
      var probe = [Float](repeating: 0, count: lead)
      probe.reserveCapacity(lead + gap.count + tail)
      probe.append(contentsOf: samples[gap].lazy.map { $0 * level.gain })
      probe.append(contentsOf: repeatElement(0, count: tail))
      found = try intervals(probe, using: replyDetector)
      // A 96 ms syllable can straddle three 32 ms frames without filling
      // three. On short misses only, move the frame grid by half a frame.
      if found.isEmpty && standalone && gap.count <= 6 * PCM.rate {
        let shift = Self.frameSamples / 2
        probe.insert(contentsOf: repeatElement(0, count: shift), at: 0)
        lead += shift
        found = try intervals(probe, using: replyDetector)
      }
      if let room {
        found.removeAll { !room.supports(($0.lowerBound - lead)..<($0.upperBound - lead)) }
      }
    }
    // Earlier detections own their complete playback margins, even if
    // the filtered detector would put the same word at a different time.
    var supportedByRoom = Set<Range<Int>>()
    var needsConfirmation = Set<Range<Int>>()
    func includeMissing(_ supported: [Range<Int>], offset: Int, requireSpeech: Bool = false) {
      let existing = found
      let margin = Self.onsetPadding + Self.replyTail
      for candidate in supported {
        let range = (candidate.lowerBound + offset)..<(candidate.upperBound + offset)
        let protected = (range.lowerBound - margin)..<(range.upperBound + margin)
        if !existing.contains(where: { $0.overlaps(protected) }) {
          found.append(range)
          if requireSpeech { needsConfirmation.insert(range) }
          else { supportedByRoom.insert(range) }
        }
      }
    }
    if (found.isEmpty || gap.count > 6 * PCM.rate),
       let room, let probe = room.probe,
       let additional = try? intervals(probe, using: replyDetector) {
      var supported = additional.filter { room.supports($0) }
      // The filtered detector has the same 32 ms frame boundary as
      // the raw one. Retry only a short standalone miss, without
      // relaxing either the voice score or the multiband check.
      if supported.isEmpty && standalone && gap.count <= 6 * PCM.rate,
         let moved = try? Self.halfFrameIntervals(probe, detect: { try intervals($0, using: replyDetector) }) {
        supported = moved.filter { room.supports($0) }
      }
      includeMissing(supported, offset: lead)
    }
    // The attack or tail of a loud sound can dominate the reference at
    // either end. Move only the affected edge, on the same detector grid.
    // Keep the first pass and map additions back to the unmodified source.
    if gap != original {
      let inset = 16 * Self.frameSamples
      let left = gap.lowerBound > original.lowerBound ? inset : 0
      let right = gap.upperBound < original.upperBound ? inset : 0
      if gap.count - left - right >= 2 * PCM.rate {
        let inner = (gap.lowerBound + left)..<(gap.upperBound - right)
        if let reference = QuietRoom(samples[inner]), let probe = reference.probe,
           let voices = try? intervals(probe, using: replyDetector) {
          let supported = voices.filter {
            (left == 0 || $0.lowerBound >= Self.onsetPadding) &&
              (right == 0 || $0.upperBound + PCM.rate / 5 <= inner.count) &&
              reference.supports($0)
          }
          includeMissing(supported, offset: lead + left)
        }
      }
    }
    // A stronger sound can set the level for a much quieter reply
    // several seconds away. This last pass must not displace either
    // the ordinary detector or a reply found on the original grid.
    if music != nil, let balanced = QuietRoom.evenLevel(samples[gap]),
       let candidates = try? intervals(balanced, using: replyDetector) {
      func addReplies(_ ranges: [Range<Int>]) {
        let supported = ranges.filter {
          if let room { return room.supports($0) }
          let start = gap.lowerBound + $0.lowerBound
          let end = gap.lowerBound + $0.upperBound
          return start < end && SpeechWindow.hasModulatedVoice(samples[start..<end])
        }
        includeMissing(supported, offset: lead, requireSpeech: true)
      }
      addReplies(candidates)
      // A quiet word between louder replies can also straddle frames.
      // Shift only the balanced copy. All earlier clips take priority.
      if let moved = try? Self.halfFrameIntervals(balanced, detect: { try intervals($0, using: replyDetector) }) {
        addReplies(moved)
      }
    }
    // Earlier estimates, including their playback margins, take priority.
    if music != nil, found.isEmpty || !isolated {
      let replies = QuietRoom.isolatedReplies(samples[gap], lead: Self.onsetPadding, tail: Self.replyTail,
                                               whole: standalone)
      includeMissing(replies, offset: lead, requireSpeech: true)
    }
    found.sort { $0.lowerBound < $1.lowerBound }
    var cursor = gap.lowerBound
    for voice in found where voice.upperBound > lead && voice.lowerBound < lead + gap.count {
      let start = max(cursor, gap.lowerBound + voice.lowerBound - lead - Self.onsetPadding)
      let end = min(gap.upperBound, gap.lowerBound + voice.upperBound - lead + Self.replyTail)
      guard start < end, start < result.consumed else { break }
      // Check the exact playback range after trimming it to the previous
      // clip. Its last syllable must not confirm the next candidate.
      if needsConfirmation.contains(voice) {
        let whole = isolated && start == 0 && end == samples.count
        guard let music, QuietRoom.confirmsSpeech(samples[start..<end], using: music, whole: whole) else { continue }
      }
      // Do not publish a partial reply. The next batch must be able to
      // recover the original onset as well as the last syllable.
      if end > result.consumed {
        result.consumed = min(result.consumed, start)
        break
      }
      // A different voice elsewhere in a long gap can satisfy the first
      // energy check. This candidate needs its own evidence of movement.
      if !isolated {
        // A clean inner reference corroborates only the ranges it found.
        guard let local = Self.replyLevel(samples[start..<end]),
              local.distinct || room != nil || supportedByRoom.contains(voice) else { continue }
      }
      if let music, let tags = try? music.probabilities(MusicTaggingPolicy.window(Array(samples[start..<end]))),
         MusicTaggingPolicy.isMusic(tags) { continue }
      result.quietReplies.append(start..<end)
      cursor = end
    }
  }

  // Ignore exact digital padding. A steady tone with silence on either
  // side is still a steady tone. One click or a single dropout isn't speech.
  private static func replyLevel(_ samples: ArraySlice<Float>) -> (gain: Float, distinct: Bool)? {
    guard samples.count >= 3 * frameSamples,
          let first = samples.firstIndex(where: { $0 != 0 }),
          let last = samples.lastIndex(where: { $0 != 0 }),
          last - first + 1 >= 3 * frameSamples else { return nil }
    var peak: Float = 0
    var levels: [Double] = []
    var voiced = 0
    for offset in stride(from: first, through: last, by: frameSamples) {
      let end = min(offset + frameSamples, last + 1)
      var power = 0.0, correlation = 0.0, previous = 0.0
      for value in samples[offset..<end] {
        peak = max(peak, abs(value))
        let x = Double(value)
        power += x * x
        correlation += previous * x
        previous = x
      }
      if end - offset == frameSamples {
        levels.append(power)
        if correlation > power * 0.5 { voiced += 1 }
      }
    }
    guard peak > 0, voiced >= 2, let high = levels.max() else { return nil }
    let floor = levels.sorted()[levels.count / 8]
    guard high > 2 * floor else { return nil }
    return (0.375 / peak, high > 4 * floor)
  }

  func text(_ samples: [Float]) throws -> String {
    // Only the full read can carry a speaker label. A crop could contain
    // exclusively another person's reply in the playback padding.
    guard samples.contains(where: { $0 != 0 }) else { return "" }
    return try models.transcribe(SpeechWindow.padded(samples)).text
  }

  func unconfirmedText(_ samples: [Float]) throws -> String {
    try SpeechWindow.reply(samples, models: models)
  }
}
