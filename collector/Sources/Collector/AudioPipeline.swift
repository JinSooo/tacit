import Foundation
import Darwin
import CSherpa
import CollectorCore

/// 每路一个重采样器和 VAD；只加载 Silero，不加载转写或声纹模型。
final class AudioPipeline {
  private static let sampleRate = 16000
  private static let windowSamples = 512
  private static let minimumSpeechDuration: Float = 0.25

  let vad: OpaquePointer
  let model: UnsafeMutablePointer<CChar>
  let provider = strdup("cpu")!
  var converter: PCMResampler?
  var rate = 0.0
  var origin: Date?
  var nextTime: Date?
  var pending: [Float] = []
  private var processedSamples = 0
  private var previousSpeechEnd = 0
  private(set) var activeSpeechStart: Date?
  var speechActive: Bool { activeSpeechStart != nil }
  var skippedSilence = false
  let emit: ([Float], Date, Date) throws -> Void
  let level: (Double, Date, Date) -> Void
  private let meter: ((Double, Bool) -> Void)?

  init(modelPath: String, emit: @escaping ([Float], Date, Date) throws -> Void,
       level: @escaping (Double, Date, Date) -> Void, meter: ((Double, Bool) -> Void)? = nil) throws {
    self.model = strdup(modelPath)!; self.emit = emit; self.level = level
    self.meter = meter
    var config = SherpaOnnxVadModelConfig()
    config.sample_rate = Int32(Self.sampleRate); config.num_threads = 1; config.provider = UnsafePointer(provider)
    config.silero_vad.model = UnsafePointer(model)
    config.silero_vad.threshold = 0.5; config.silero_vad.min_silence_duration = 0.5
    config.silero_vad.min_speech_duration = Self.minimumSpeechDuration
    config.silero_vad.window_size = Int32(Self.windowSamples)
    config.silero_vad.max_speech_duration = 20
    guard let vad = SherpaOnnxCreateVoiceActivityDetector(&config, 30) else {
      free(model); free(provider); throw AudioCaptureError("语音模型加载失败，请关闭录音再打开重试")
    }
    self.vad = vad
  }
  deinit { SherpaOnnxDestroyVoiceActivityDetector(vad); free(model); free(provider) }

  private static let secondsPerTick: Double? = {
    var timebase = mach_timebase_info_data_t()
    guard mach_timebase_info(&timebase) == KERN_SUCCESS, timebase.denom > 0 else { return nil }
    return Double(timebase.numer) / Double(timebase.denom) / 1_000_000_000
  }()

  func accept(_ samples: [Float], rate: Double, host: UInt64) throws {
    guard !samples.isEmpty else { return }
    guard rate.isFinite, (8000...384000).contains(rate), samples.count <= Int(UInt32.max) / 4 else {
      throw AudioCaptureError("音频采样率或帧数不可用")
    }
    guard let secondsPerTick = Self.secondsPerTick else { throw AudioCaptureError("无法读取 hostTime 时基") }
    let seconds = Double(host) * secondsPerTick
    let start = Date().addingTimeInterval(seconds - ProcessInfo.processInfo.systemUptime)
    let end = start.addingTimeInterval(Double(samples.count) / rate)
    // Quiet-room statistics use the state before this batch. The live meter
    // needs this batch's own decision, or a one-batch utterance never shows.
    let dbfs = Self.dbfs(samples)
    level(dbfs, start, end)
    try detect(samples, rate: rate, start: start, end: end)
    meter?(dbfs, speechActive)
  }

  private func detect(_ samples: [Float], rate: Double, start: Date, end: Date) throws {
    // 整段都是数字静音（系统没在放声音、麦克风被静音）时不重采样、不跑 VAD：零采样里不可能有人声，
    // 两路一直跑 VAD 是采集端空闲时 CPU 的大头。跳过过的话，下一段有声音时重建流、从这一段重新计时，
    // 否则 VAD 按喂进去的采样数算时间，跳过的那段会让之后的时间戳整体提前。
    if !speechActive, samples.allSatisfy({ $0 == 0 }) { skippedSilence = true; return }
    // 丢帧或设备格式变化时重建流，避免错误的时间戳持续累积。
    if self.rate != rate || skippedSilence || nextTime.map({ abs(start.timeIntervalSince($0)) > 0.2 }) == true {
      skippedSilence = false
      try resetDetection()
      self.rate = rate
      converter = try PCMResampler(rate: rate)
    }
    nextTime = end
    if origin == nil { origin = start }
    guard let converter, let origin else { throw AudioCaptureError("音频重采样器未初始化") }
    pending.append(contentsOf: try converter.convert(samples))
    var offset = 0
    while pending.count - offset >= Self.windowSamples {
      pending.withUnsafeBufferPointer {
        SherpaOnnxVoiceActivityDetectorAcceptWaveform(vad, $0.baseAddress! + offset, Int32(Self.windowSamples))
      }
      processedSamples += Self.windowSamples
      offset += Self.windowSamples
      if SherpaOnnxVoiceActivityDetectorDetected(vad) == 0 {
        activeSpeechStart = nil
      } else if activeSpeechStart == nil {
        activeSpeechStart = Self.detectedSpeechStart(origin: origin, tail: processedSamples, previousSpeechEnd: previousSpeechEnd)
      }
      try drain()
    }
    pending.removeFirst(offset)
  }
  func flush() throws {
    // Stopping or retiring the input ends the resampling stream. Its filter
    // can still hold the last few samples needed for a full 512-sample window.
    if let converter { pending.append(contentsOf: try converter.finish()) }
    if !pending.isEmpty {
      pending.withUnsafeBufferPointer { SherpaOnnxVoiceActivityDetectorAcceptWaveform(vad, $0.baseAddress, Int32($0.count)) }
      pending = []
    }
    SherpaOnnxVoiceActivityDetectorFlush(vad); activeSpeechStart = nil; try drain()
  }
  private func resetDetection() throws {
    try flush()
    SherpaOnnxVoiceActivityDetectorReset(vad)
    origin = nil
    processedSamples = 0
    previousSpeechEnd = 0
  }
  private func drain() throws {
    while SherpaOnnxVoiceActivityDetectorEmpty(vad) == 0 {
      guard let segment = SherpaOnnxVoiceActivityDetectorFront(vad), let origin else { throw AudioCaptureError("VAD 人声段读取失败") }
      defer { SherpaOnnxDestroySpeechSegment(segment); SherpaOnnxVoiceActivityDetectorPop(vad) }
      let audio = Array(UnsafeBufferPointer(start: segment.pointee.samples, count: Int(segment.pointee.n)))
      let startSample = Int(segment.pointee.start)
      previousSpeechEnd = startSample + audio.count
      let start = origin.addingTimeInterval(Double(startSample) / Double(Self.sampleRate))
      try emit(audio, start, origin.addingTimeInterval(Double(previousSpeechEnd) / Double(Self.sampleRate)))
    }
  }
  static func detectedSpeechStart(origin: Date, tail: Int, previousSpeechEnd: Int) -> Date {
    // sherpa-onnx v2.0.1 keeps this much lookback during silence. A prior emitted
    // segment may have advanced the buffer head beyond the lookback boundary.
    let lookback = 2 * windowSamples + Int(minimumSpeechDuration * Float(sampleRate))
    let start = max(tail - lookback, previousSpeechEnd)
    return origin.addingTimeInterval(Double(start) / Double(sampleRate))
  }

  static func dbfs(_ samples: [Float]) -> Double {
    let power = samples.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(max(1, samples.count))
    return 10 * log10(max(1e-16, power))
  }
}
