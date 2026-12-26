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
}

protocol SpeechEngine: AnyObject {
  func detect(_ samples: [Float], final: Bool) throws -> Detection
  func text(_ samples: [Float]) throws -> String
}

final class OfflineSpeech: SpeechEngine {
  private static let frameSamples = 512
  private static let minSpeechSamples = PCM.rate / 2
  // Silero can put the start more than 600 ms into a Mandarin phrase.
  private static let onsetPadding = PCM.rate * 3 / 4

  private let models: Models
  private let vad: OpaquePointer
  private let music: SherpaMusicTagger?

  init(folder: URL, enableMusic: Bool = true) throws {
    models = try Models(directory: folder)
    let strings = Strings()
    var config = SherpaOnnxVadModelConfig()
    config.sample_rate = Int32(PCM.rate)
    config.num_threads = 1
    config.provider = strings.c("cpu")
    config.silero_vad.model = strings.c(folder.appending(path: "silero_vad.onnx").path)
    config.silero_vad.threshold = 0.5
    config.silero_vad.min_silence_duration = 0.5
    config.silero_vad.min_speech_duration = Float(Self.minSpeechSamples) / Float(PCM.rate)
    config.silero_vad.window_size = Int32(Self.frameSamples)
    config.silero_vad.max_speech_duration = 20
    guard let detector = withExtendedLifetime(strings, { SherpaOnnxCreateVoiceActivityDetector(&config, 60) }) else {
      throw LocalError.speech
    }
    vad = detector
    music = enableMusic ? try? SherpaMusicTagger(directory: folder.appending(path: "audio-tagging")) : nil
  }

  deinit { SherpaOnnxDestroyVoiceActivityDetector(vad) }

  func detect(_ samples: [Float], final: Bool) throws -> Detection {
    guard !samples.isEmpty, samples.count <= PCM.rate * 60 else { throw LocalError.damaged }
    SherpaOnnxVoiceActivityDetectorReset(vad)
    samples.withUnsafeBufferPointer { data in
      for index in stride(from: 0, to: samples.count, by: Self.frameSamples) {
        SherpaOnnxVoiceActivityDetectorAcceptWaveform(vad, data.baseAddress! + index,
                                                       Int32(min(Self.frameSamples, samples.count - index)))
      }
    }
    SherpaOnnxVoiceActivityDetectorFlush(vad)
    // An unconfirmed onset can still be waiting for enough speech and a complete frame.
    let pending = Self.onsetPadding + Self.minSpeechSamples + Self.frameSamples
    var result = Detection(phrases: [], consumed: final ? samples.count : max(0, samples.count - pending))
    var previous = 0
    while SherpaOnnxVoiceActivityDetectorEmpty(vad) == 0 {
      guard let segment = SherpaOnnxVoiceActivityDetectorFront(vad) else { throw LocalError.speech }
      defer {
        SherpaOnnxDestroySpeechSegment(segment)
        SherpaOnnxVoiceActivityDetectorPop(vad)
      }
      let from = max(previous, Int(segment.pointee.start))
      let end = min(samples.count, Int(segment.pointee.start) + Int(segment.pointee.n))
      guard from < end else { continue }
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
    return result
  }

  func text(_ samples: [Float]) throws -> String {
    try models.transcribe(samples).text
  }
}
