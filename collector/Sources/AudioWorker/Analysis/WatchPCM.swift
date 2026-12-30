import CSherpa
import Foundation

/// Keep only the original 16-bit memo. VAD, voiceprint windows and ASR each
/// decode their own small slice instead of making a second 30-minute recording.
package struct WatchPCM {
  package static let rate = 16_000
  let data: Data
  package var frames: Int { data.count / 2 }

  package init(_ data: Data) { self.data = data }

  package func samples(_ interval: Range<Int>) -> [Float] {
    data.withUnsafeBytes { bytes in
      interval.map {
        let value = bytes.loadUnaligned(fromByteOffset: 2 * $0, as: Int16.self)
        return Float(Int16(littleEndian: value)) / 32768
      }
    }
  }

  /// The phone's 0.5 s Silero rule, in one continuous stream across the memo.
  package func detect(directory: URL) throws -> [Range<Int>] {
    let file = directory.appendingPathComponent("silero_vad.onnx")
    guard FileManager.default.isReadableFile(atPath: file.path) else { throw WorkerError.models }
    let strings = Strings()
    var config = SherpaOnnxVadModelConfig()
    config.sample_rate = Int32(Self.rate)
    config.num_threads = 1
    config.provider = strings.c("cpu")
    config.silero_vad.model = strings.c(file.path)
    config.silero_vad.threshold = 0.5
    config.silero_vad.min_silence_duration = 0.5
    config.silero_vad.min_speech_duration = 0.5
    config.silero_vad.window_size = 512
    config.silero_vad.max_speech_duration = 20
    guard let vad = withExtendedLifetime(strings, { SherpaOnnxCreateVoiceActivityDetector(&config, 30) })
    else { throw WorkerError.models }
    defer { SherpaOnnxDestroyVoiceActivityDetector(vad) }
    var speech = [Range<Int>]()
    for offset in stride(from: 0, to: frames, by: 16_384) {
      let end = min(frames, offset + 16_384)
      samples(offset..<end).withUnsafeBufferPointer { samples in
        for i in stride(from: 0, to: samples.count, by: 512) {
          SherpaOnnxVoiceActivityDetectorAcceptWaveform(vad, samples.baseAddress! + i,
            Int32(min(512, samples.count - i)))
        }
      }
      if end == frames { SherpaOnnxVoiceActivityDetectorFlush(vad) }
      // Drain as we go. Never accumulate Sherpa's copies of the speech.
      while SherpaOnnxVoiceActivityDetectorEmpty(vad) == 0 {
        guard let segment = SherpaOnnxVoiceActivityDetectorFront(vad) else { throw WorkerError.models }
        defer {
          SherpaOnnxDestroySpeechSegment(segment)
          SherpaOnnxVoiceActivityDetectorPop(vad)
        }
        let start = Int(segment.pointee.start)
        guard (0...frames).contains(start), segment.pointee.n > 0 else { throw WorkerError.models }
        let from = max(start, speech.last?.upperBound ?? 0)
        let to = min(frames, start + Int(segment.pointee.n))
        if from < to { speech.append(from..<to) }
      }
    }
    return speech
  }
}
