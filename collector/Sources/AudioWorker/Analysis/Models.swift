import Foundation
#if os(iOS)
import SherpaOnnxC
#else
import CSherpa
import CollectorCore
#endif

package enum WorkerError: String, Error { case arguments, models, embedding, transcription, http, response, cache, recordTooLarge, pendingDelivery, deliveryPaused }
final class Strings {
  var pointers: [UnsafeMutablePointer<CChar>] = []
  func c(_ value: String) -> UnsafePointer<CChar> { let p = strdup(value)!; pointers.append(p); return UnsafePointer(p) }
  deinit { pointers.forEach { free($0) } }
}
package struct Recognition: Codable {
  package let text: String
  package let confidence: Double?
  package var language: String?

  package init(text: String, confidence: Double?, language: String? = nil) {
    self.text = text
    self.confidence = confidence
    self.language = language
  }
}
package protocol Transcription {
  func transcribe(_ samples: [Float]) throws -> Recognition
}
// A missing or malformed token array is unknown, never punctuation.
package enum WordTiming {
  case punctuation
  case word(String, at: Float)
}
package protocol Inference: Transcription {
  func embedding(_ samples: [Float]) throws -> [Float]
  func timedText(_ samples: [Float]) throws -> (text: String, timing: WordTiming?)
  func wordTiming(_ samples: [Float]) throws -> WordTiming?
  func makeRelistener(language: String) throws -> any Transcription
}
package extension Inference {
  func timedText(_ samples: [Float]) throws -> (text: String, timing: WordTiming?) {
    (try transcribe(samples).text, nil)
  }
  func wordTiming(_ samples: [Float]) throws -> WordTiming? { try timedText(samples).timing }
  func makeRelistener(language: String) throws -> any Transcription { throw WorkerError.models }
  func embedding(_ window: VoiceWindow, in samples: [Float]) throws -> [Float] {
    guard window.offset >= 0, window.offset <= samples.count, window.count > 0,
          window.count <= samples.count - window.offset else { throw WorkerError.cache }
    return try embedding(Array(samples[window.offset..<(window.offset + window.count)]))
  }
}
package final class Models: Inference {
  let strings = Strings()
  let directory: URL
  private let speakerModelFile: URL
  private let language: String
  private var recognizer: OpaquePointer?
  private var extractor: OpaquePointer?
  package init(directory: URL, speakerModelFile: URL? = nil, language: String = "auto") throws {
    self.directory = directory
    self.speakerModelFile = speakerModelFile ??
      directory.appendingPathComponent("3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx")
    self.language = language
  }
  package func makeRelistener(language: String) throws -> any Transcription {
    let relistener = try Models(directory: directory, speakerModelFile: speakerModelFile, language: language)
    _ = try relistener.transcriptionModel()
    return relistener
  }
  private func speakerModel() throws -> OpaquePointer {
    if let extractor { return extractor }
    let file = speakerModelFile
    guard FileManager.default.isReadableFile(atPath: file.path) else { throw WorkerError.models }
    var ec = SherpaOnnxSpeakerEmbeddingExtractorConfig()
    ec.model = strings.c(file.path); ec.num_threads = 4; ec.provider = strings.c("cpu")
    guard let value = SherpaOnnxCreateSpeakerEmbeddingExtractor(&ec) else { throw WorkerError.models }
    guard SherpaOnnxSpeakerEmbeddingExtractorDim(value) == 512 else {
      SherpaOnnxDestroySpeakerEmbeddingExtractor(value); throw WorkerError.models
    }
    extractor = value; return value
  }
  private func transcriptionModel() throws -> OpaquePointer {
    if let recognizer { return recognizer }
    let model = directory.appendingPathComponent("sense-voice/model.int8.onnx")
    let tokens = directory.appendingPathComponent("sense-voice/tokens.txt")
    guard [model, tokens].allSatisfy({ FileManager.default.isReadableFile(atPath: $0.path) }) else { throw WorkerError.models }
    var rc = SherpaOnnxOfflineRecognizerConfig()
    rc.feat_config.sample_rate = 16000; rc.feat_config.feature_dim = 80
    rc.model_config.sense_voice.model = strings.c(model.path)
    rc.model_config.sense_voice.language = strings.c(language); rc.model_config.sense_voice.use_itn = 1
    rc.model_config.tokens = strings.c(tokens.path)
    rc.model_config.num_threads = 4; rc.model_config.provider = strings.c("cpu"); rc.decoding_method = strings.c("greedy_search")
    guard let value = SherpaOnnxCreateOfflineRecognizer(&rc) else { throw WorkerError.models }
    recognizer = value; return value
  }
  deinit {
    if let recognizer { SherpaOnnxDestroyOfflineRecognizer(recognizer) }
    if let extractor { SherpaOnnxDestroySpeakerEmbeddingExtractor(extractor) }
  }
  package func embedding(_ samples: [Float]) throws -> [Float] {
    let extractor = try speakerModel()
    guard let stream = SherpaOnnxSpeakerEmbeddingExtractorCreateStream(extractor) else { throw WorkerError.embedding }
    defer { SherpaOnnxDestroyOnlineStream(stream) }
    samples.withUnsafeBufferPointer { SherpaOnnxOnlineStreamAcceptWaveform(stream, 16000, $0.baseAddress, Int32($0.count)) }
    SherpaOnnxOnlineStreamInputFinished(stream)
    guard SherpaOnnxSpeakerEmbeddingExtractorIsReady(extractor, stream) != 0,
          let vector = SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding(extractor, stream) else { throw WorkerError.embedding }
    defer { SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(vector) }
    let result = WorkerLogic.unit(Array(UnsafeBufferPointer(start: vector, count: 512)))
    guard result.count == 512 else { throw WorkerError.embedding }; return result
  }
  private func decode<T>(_ samples: [Float], read: (SherpaOnnxOfflineRecognizerResult) -> T) throws -> T {
    let recognizer = try transcriptionModel()
    guard !samples.isEmpty, samples.count <= Int(Int32.max), let stream = SherpaOnnxCreateOfflineStream(recognizer) else { throw WorkerError.transcription }
    defer { SherpaOnnxDestroyOfflineStream(stream) }
    samples.withUnsafeBufferPointer { SherpaOnnxAcceptWaveformOffline(stream, 16000, $0.baseAddress, Int32($0.count)) }
    SherpaOnnxDecodeOfflineStream(recognizer, stream)
    guard let result = SherpaOnnxGetOfflineStreamResult(stream) else { throw WorkerError.transcription }
    defer { SherpaOnnxDestroyOfflineRecognizerResult(result) }
    return read(result.pointee)
  }

  // Read the parallel token arrays while the native result is alive.
  // Punctuation often lands at the end of the recording, even for a word
  // the model emitted entirely in a zero prefix. No timing is persisted.
  private func timing(_ value: SherpaOnnxOfflineRecognizerResult) -> WordTiming? {
    guard value.count > 0, let times = value.timestamps, let tokens = value.tokens_arr,
          let bytes = value.text, let text = String(validatingCString: bytes) else { return nil }
    var last: Float?
    for i in 0..<Int(value.count) {
      guard let bytes = tokens[i], let token = String(validatingCString: bytes),
            !token.isEmpty, times[i].isFinite, times[i] >= 0 else { return nil }
      if token.contains(where: { $0.isLetter || $0.isNumber }) {
        last = max(last ?? 0, times[i])
      }
    }
    if let last { return .word(text, at: last) }
    let mark = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return mark == "." || mark == "。" ? .punctuation : nil
  }

  package func timedText(_ samples: [Float]) throws -> (text: String, timing: WordTiming?) {
    // The native decoder can turn a stuck input into a word. Excluding
    // zero padding, require a bit-exact DC or two-sample loop for the
    // entire signal, at least 20 ms. Any actual variation goes through.
    if let start = samples.firstIndex(where: { $0 != 0 }),
       let last = samples.lastIndex(where: { $0 != 0 }), last - start >= 319,
       ((start + 2)...last).allSatisfy({ samples[$0] == samples[$0 - 2] }) {
      return ("", nil)
    }
    return try decode(samples) { (recognition($0).text, timing($0)) }
  }

  package func wordTiming(_ samples: [Float]) throws -> WordTiming? {
    try decode(samples, read: timing)
  }

  package func transcribe(_ samples: [Float]) throws -> Recognition {
    try decode(samples, read: recognition)
  }

  private func recognition(_ value: SherpaOnnxOfflineRecognizerResult) -> Recognition {
    var confidence: Double?
    if value.count > 0, let probabilities = value.ys_log_probs {
      let scores = Array(UnsafeBufferPointer(start: probabilities, count: Int(value.count)))
      if scores.allSatisfy({ $0.isFinite && $0 <= 0 }) {
        confidence = scores.reduce(0.0) { $0 + exp(Double($1)) } / Double(scores.count)
      }
    }
    let detected = value.lang.map { String(cString: $0).trimmingCharacters(in: CharacterSet(charactersIn: "<|>")).lowercased() }
    let language = detected.flatMap { ["zh", "yue", "en", "ja", "ko"].contains($0) ? $0 : nil }
    return Recognition(text: String(cString: value.text).split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces),
      confidence: confidence, language: language)
  }
}
