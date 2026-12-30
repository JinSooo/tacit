import AudioAnalysis
import CollectorCore
import Foundation

/// Single-use, local-only stdin/stdout worker. Never open an AudioStore, Hub,
/// transcription preferences, a sample queue or a diagnostic recorder here.
enum WatchAudio {
  private static let rate = WatchPCM.rate
  private static let maxBytes = 2 * 1024 * 1024

  struct Owner: Decodable {
    let vector: [Float]
    let threshold: Double
  }

  struct Header: Decodable {
    let v: Int
    let frames: Int
    let manual: Bool
    let owner: Owner?

    static func parse(_ data: Data) throws -> Header {
      // Foundation also accepts UTF-16 and trailing commas. The wire format
      // is UTF-8 JSON with numeric, boolean and null values only.
      guard !data.contains(0), !data.starts(with: [0xef, 0xbb, 0xbf]),
            let json = String(data: data, encoding: .utf8),
            json.range(of: #",\s*[\]}]"#, options: .regularExpression) == nil
      else { throw WorkerError.arguments }
      let header = try JSONDecoder().decode(Header.self, from: data)
      // No string values: every colon must belong to exactly one known field.
      guard header.v == 1, (1...28_800_000).contains(header.frames),
            data.filter({ $0 == 58 }).count == (header.owner == nil ? 4 : 6),
            let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            fields["owner"] != nil, let v = fields["v"] as? NSNumber, let frames = fields["frames"] as? NSNumber,
            !CFNumberIsFloatType(v), !CFNumberIsFloatType(frames) else { throw WorkerError.arguments }
      if let owner = header.owner {
        guard owner.vector.count == 512, !WorkerLogic.unit(owner.vector).isEmpty,
              owner.threshold > 0, owner.threshold <= 1 else { throw WorkerError.arguments }
      }
      return header
    }
  }

  struct Line: Encodable, Equatable {
    let start: Int
    let end: Int
    let speaker: String
    let text: String
  }

  struct Reply: Encodable {
    let v = 1
    let state: String
    let matched_frames: Int
    let lines: [Line]
  }

  static func read(_ input: FileHandle) throws -> (Header, WatchPCM) {
    func exact(_ count: Int) throws -> Data {
      // Fill a single allocation. FileHandle's autoreleased chunks would
      // otherwise keep a second copy alive for the entire inference run.
      var bytes = Data(count: count)
      try bytes.withUnsafeMutableBytes { buffer in
        var offset = 0
        while offset < count {
          let n = Darwin.read(input.fileDescriptor, buffer.baseAddress! + offset, count - offset)
          if n < 0 && errno == EINTR { continue }
          guard n > 0 else { throw WorkerError.arguments }
          offset += n
        }
      }
      return bytes
    }
    let length = try exact(4).reduce(0) { $0 * 256 + Int($1) }
    guard (1...16_384).contains(length) else { throw WorkerError.arguments }
    let header = try Header.parse(exact(length))
    let pcm = try exact(header.frames * 2)
    guard try input.read(upToCount: 1)?.isEmpty != false else { throw WorkerError.arguments }
    return (header, WatchPCM(pcm))
  }

  static func run(_ args: [String]) -> Int32 {
    // Only this descriptor can carry a reply. Silence both native streams
    // before loading a model (some libraries log paths even on failure).
    let fd = dup(STDOUT_FILENO)
    guard fd >= 0 else { return 1 }
    let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    let sink = open("/dev/null", O_WRONLY)
    guard sink >= 0 else { return 1 }
    defer { close(sink) }
    guard dup2(sink, STDOUT_FILENO) >= 0, dup2(sink, STDERR_FILENO) >= 0,
          args.count == 3, args[1] == "--models", args[2].hasPrefix("/") else { return 1 }
    do {
      let (header, pcm) = try read(.standardInput)
      let directory = URL(fileURLWithPath: args[2], isDirectory: true)
      let result = try process(header, pcm, models: { try Models(directory: directory) }) {
        try pcm.detect(directory: directory)
      }
      let bytes = try JSONEncoder().encode(result)
      guard bytes.count <= maxBytes else { return 1 }
      try output.write(contentsOf: bytes)
      return 0
    } catch { return 1 }
  }

  private typealias Phrase = (voice: Range<Int>, local: String)

  private static func analyze(_ header: Header, _ pcm: WatchPCM, intervals: [Range<Int>],
                              models: any Inference) throws -> ([Phrase], [LocalSpeaker], Set<String>, Int) {
    var speakers = [LocalSpeaker]()
    var counts = [String: Int]()
    var phrases = [Phrase]()
    for voice in intervals where voice.count >= rate / 2 {
      guard voice.lowerBound >= (phrases.last?.voice.upperBound ?? 0),
            voice.upperBound <= pcm.frames, voice.count <= 30 * rate else { throw WorkerError.models }
      // As on the phone, one cluster assignment per utterance, using
      // equal-length windows of at most 3 seconds without playback padding.
      let chunks = (voice.count + 3 * rate - 1) / (3 * rate)
      var sum = [Float](repeating: 0, count: 512)
      for i in 0..<chunks {
        let lower = voice.lowerBound + i * voice.count / chunks
        let upper = voice.lowerBound + (i + 1) * voice.count / chunks
        let vector = try models.embedding(pcm.samples(lower..<upper))
        guard vector.count == 512 else { throw WorkerError.embedding }
        sum = zip(sum, vector).map(+)
      }
      let vector = WorkerLogic.unit(sum)
      guard !vector.isEmpty else { throw WorkerError.embedding }
      let local = WorkerLogic.assign(vector: vector, track: .mic, seconds: Double(voice.count) / Double(rate), speakers: &speakers)
      counts[local, default: 0] += voice.count
      phrases.append((voice, local))
    }

    // Only independent 6 s clusters qualify. Sum integer frames, never the
    // padded clips, displayed speaker groups, or rounded wall-clock durations.
    var confirmed = Set<String>()
    var matched = 0
    for i in speakers.indices {
      let frames = counts[speakers[i].local, default: 0]
      speakers[i].seconds = Double(frames) / Double(rate)
      if let owner = header.owner, frames >= 6 * rate,
         WorkerLogic.cosine(owner.vector, speakers[i].centroid) >= owner.threshold {
        confirmed.insert(speakers[i].local)
        matched += frames
      }
    }
    return (phrases, speakers, confirmed, matched)
  }

  // A VAD cut can leave a fading syllable that hallucinates a second line
  // in isolation. Require continuity, decay and 40 ms of digital silence
  // before the next clip. Leave separated sounds in the unassigned gap.
  private static func releaseEnd(_ pcm: WatchPCM, clip: Range<Int>, limit: Int) -> Int {
    let end = clip.upperBound
    guard end < limit else { return end }
    let block = 256, quiet = rate / 25, maxRelease = rate / 5
    let stop = min(limit, end + rate / 4)
    let samples = pcm.samples((end - block)..<stop)
    let tail = samples.dropFirst(block)
    // Attach a few quantization steps at the cut to the original clip.
    // A later sound, even one sample, still gets its own recognition pass.
    if limit == pcm.frames, limit - end <= rate / 25, clip.count + tail.count <= 31 * rate,
       tail.count >= block, samples.prefix(block).contains(where: { abs($0) > 1.0 / 32768 }),
       samples.prefix(block).suffix(32).contains(where: { $0 != 0 }),
       tail.prefix(32).contains(where: { $0 != 0 }), tail.prefix(32).allSatisfy({ abs($0) <= 1.0 / 32768 }),
       tail.dropFirst(32).allSatisfy({ $0 == 0 }) { return limit }
    guard samples[block - 1] != 0, samples[block] != 0 else { return end }
    var length = 0
    for (i, sample) in tail.enumerated() {
      if sample != 0 { length = i + 1 }
      else if i + 1 - length >= rate / 500 { break } // Allow brief zero crossings.
    }
    // Preserve the existing short, uninterrupted end-of-file context.
    if limit == pcm.frames, limit - end <= rate / 4, tail.count - length < rate / 500,
       limit - clip.lowerBound <= 31 * rate { return limit }
    guard length >= 2 * block, length <= maxRelease, clip.count + length <= 31 * rate,
          tail.count >= length + quiet, tail.dropFirst(length).prefix(quiet).allSatisfy({ $0 == 0 })
    else { return end }
    func power(_ window: ArraySlice<Float>) -> Double {
      window.reduce(0) { $0 + Double($1) * Double($1) }
    }
    let head = power(tail.prefix(block))
    guard power(samples.prefix(block)) > head, head > power(tail.prefix(length).suffix(block))
    else { return end }
    return end + length
  }

  static func process(_ header: Header, _ pcm: WatchPCM, models makeModels: () throws -> any Inference,
                      detect: () throws -> [Range<Int>]) throws -> Reply {
    guard header.manual || header.owner != nil else {
      return Reply(state: "needs_consent", matched_frames: 0, lines: [])
    }
    // Drop the embedding model and its native buffers before loading ASR.
    let detections = try detect()
    let (phrases, speakers, confirmed, matched) = try analyze(header, pcm, intervals: detections, models: makeModels())
    guard header.manual || matched >= 20 * rate else {
      return Reply(state: "needs_consent", matched_frames: matched, lines: [])
    }

    let groups = WorkerLogic.consolidate(speakers)
    let mine = Set(confirmed.compactMap { groups[$0] })
    let long = Set(speakers.filter { $0.seconds >= 6 }.compactMap { groups[$0.local] })
    var numbers = [String: Int]()
    func label(_ local: String) -> String {
      let group = groups[local] ?? local
      if mine.contains(group) { return "我" }
      guard long.contains(group) else { return "对方" }
      if numbers[group] == nil { numbers[group] = numbers.count + 1 }
      return "对方 \(numbers[group]!)"
    }
    let models = try makeModels()
    var lines = [Line]()
    var textBytes = 0
    var remaining = detections[...]
    func recognize(_ span: Range<Int>, _ speaker: String?) throws {
      let samples = pcm.samples(span)
      guard samples.contains(where: { $0 != 0 }) else { return }
      // A detection too short for a voiceprint still protects speech. Both
      // detections and decode windows are in ascending, nonoverlapping order.
      var unconfirmed = false
      if speaker == nil {
        while let first = remaining.first, first.upperBound <= span.lowerBound { remaining.removeFirst() }
        unconfirmed = remaining.first?.overlaps(span) != true
        if unconfirmed && SpeechWindow.backgroundOnly(samples) { return }
      }
      // Playback padding may contain a different person's quiet reply.
      // Never give a word recovered from a crop the detected speaker's name.
      let result = try speaker == nil
        ? SpeechWindow.reply(samples, models: models, unconfirmed: unconfirmed)
        : models.transcribe(SpeechWindow.padded(samples)).text
      let raw = result.trimmingCharacters(in: .whitespacesAndNewlines)
      guard raw.contains(where: { $0.isLetter || $0.isNumber }) else { return }
      textBytes += raw.utf8.count
      guard lines.count < 3600, textBytes <= maxBytes else { throw WorkerError.recordTooLarge }
      let text = RecordRedaction.string(raw).text
      lines.append(Line(start: span.lowerBound, end: span.upperBound, speaker: speaker ?? "对方", text: text))
    }
    // Admission is complete. Quiet speech outside the padded VAD clips is
    // part of either kind of authorized memo, never evidence of who spoke.
    func preserved(_ span: Range<Int>) throws {
      for range in SpeechWindow.preservedRanges(span, limit: 20 * rate, samples: pcm.samples) {
        try recognize(range, nil)
      }
    }
    // Reserve each onset from the original VAD bounds before adding releases.
    func paddedStart(_ i: Int) -> Int {
      guard i < phrases.count else { return pcm.frames }
      let previous = i == 0 ? 0 : phrases[i - 1].voice.upperBound
      let onset = phrases[i].voice.lowerBound
      return onset - previous <= rate ? previous : onset - 3 * rate / 4
    }
    var cursor = 0
    for (i, phrase) in phrases.enumerated() {
      let start = paddedStart(i)
      try preserved(cursor..<start)
      cursor = releaseEnd(pcm, clip: start..<phrase.voice.upperBound, limit: paddedStart(i + 1))
      try recognize(start..<cursor, label(phrase.local))
    }
    try preserved(cursor..<pcm.frames)
    return Reply(state: lines.isEmpty ? "empty" : "ready", matched_frames: matched, lines: lines)
  }
}
