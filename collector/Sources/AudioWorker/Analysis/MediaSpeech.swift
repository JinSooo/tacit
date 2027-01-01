import AVFoundation
import CSherpa
import Foundation

/// Timestamped 16 kHz mono from an imported asset. Keep a rolling VAD window and
/// one utterance, never a decoded copy of the track or a speaker embedding.
package enum MediaSpeech {
  private static let rate = 16_000
  private static let window = 512
  private static let framesPerMS = rate / 1000

  package static func transcribe(_ asset: AVAsset, track: AVAssetTrack, directory: URL,
                                  emit: (String, Int, Int) throws -> Void) throws {
    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ])
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { throw WorkerError.transcription }
    reader.add(output)
    guard reader.startReading() else { throw WorkerError.transcription }
    defer { reader.cancelReading() }
    let models = try Models(directory: directory)
    var vad: OpaquePointer?
    defer { if let vad { SherpaOnnxDestroyVoiceActivityDetector(vad) } }
    var pending = [Float]()
    var origin = 0, processed = 0

    func drain(_ detector: OpaquePointer) throws {
      while SherpaOnnxVoiceActivityDetectorEmpty(detector) == 0 {
        guard let segment = SherpaOnnxVoiceActivityDetectorFront(detector) else { throw WorkerError.models }
        defer { SherpaOnnxDestroySpeechSegment(segment); SherpaOnnxVoiceActivityDetectorPop(detector) }
        let start = Int(segment.pointee.start), count = Int(segment.pointee.n)
        guard start >= 0, start < processed, (1...30 * rate).contains(count), let samples = segment.pointee.samples
        else { throw WorkerError.models }
        let end = min(processed, start + count)
        let voice = Array(UnsafeBufferPointer(start: samples, count: end - start))
        let text = try models.transcribe(SpeechWindow.padded(voice)).text
        try emit(text, max(0, origin + start) / framesPerMS, max(0, origin + end + framesPerMS - 1) / framesPerMS)
      }
    }

    func flush(_ detector: OpaquePointer) throws {
      if !pending.isEmpty {
        pending.withUnsafeBufferPointer {
          SherpaOnnxVoiceActivityDetectorAcceptWaveform(detector, $0.baseAddress, Int32($0.count))
        }
        processed += pending.count
        pending.removeAll(keepingCapacity: true)
      }
      SherpaOnnxVoiceActivityDetectorFlush(detector)
      try drain(detector)
    }

    while let buffer = output.copyNextSampleBuffer() {
      try autoreleasepool {
        let count = buffer.numSamples
        guard count > 0 else { return }
        let pts = buffer.presentationTimeStamp.convertScale(Int32(rate), method: .roundHalfAwayFromZero)
        guard pts.isNumeric, abs(pts.seconds) < 1e10,
              let data = buffer.dataBuffer, data.dataLength == count * MemoryLayout<Float>.size
        else { throw WorkerError.transcription }
        let position = Int(pts.value)
        // An edit list can leave a gap in the track. Restart the sample clock there.
        if let detector = vad, abs(position - (origin + processed + pending.count)) > rate / 10 {
          try flush(detector)
          SherpaOnnxVoiceActivityDetectorReset(detector)
          origin = position
          processed = 0
        }
        for offset in stride(from: 0, to: count, by: 16_384) {
          let length = min(count - offset, 16_384)
          let start = pending.count
          pending.append(contentsOf: repeatElement(0, count: length))
          let status = pending.withUnsafeMutableBufferPointer { pcm in
            CMBlockBufferCopyDataBytes(data, atOffset: offset * 4, dataLength: length * 4,
                                       destination: pcm.baseAddress! + start)
          }
          guard status == kCMBlockBufferNoErr else { throw WorkerError.transcription }
          if vad == nil {
            // A digitally silent track also works without local speech models.
            if pending.allSatisfy({ $0 == 0 }) { pending.removeAll(keepingCapacity: true); continue }
            origin = position + offset
            vad = try makeDetector(directory)
          }
          guard let detector = vad else { throw WorkerError.models }
          let accepted = pending.count / window * window
          pending.withUnsafeBufferPointer { pcm in
            for i in stride(from: 0, to: accepted, by: window) {
              SherpaOnnxVoiceActivityDetectorAcceptWaveform(detector, pcm.baseAddress! + i, Int32(window))
            }
          }
          processed += accepted
          pending.removeFirst(accepted)
          try drain(detector)
        }
      }
    }
    if let vad { try flush(vad) }
    guard reader.status == .completed else { throw WorkerError.transcription }
  }

  private static func makeDetector(_ directory: URL) throws -> OpaquePointer {
    let file = directory.appendingPathComponent("silero_vad.onnx")
    guard FileManager.default.isReadableFile(atPath: file.path) else { throw WorkerError.models }
    let strings = Strings()
    var config = SherpaOnnxVadModelConfig()
    config.sample_rate = Int32(rate)
    config.num_threads = 1
    config.provider = strings.c("cpu")
    config.silero_vad.model = strings.c(file.path)
    config.silero_vad.threshold = 0.5
    config.silero_vad.min_silence_duration = 0.5
    config.silero_vad.min_speech_duration = 0.25
    config.silero_vad.window_size = Int32(window)
    config.silero_vad.max_speech_duration = 20
    guard let detector = withExtendedLifetime(strings, { SherpaOnnxCreateVoiceActivityDetector(&config, 30) })
    else { throw WorkerError.models }
    return detector
  }
}
