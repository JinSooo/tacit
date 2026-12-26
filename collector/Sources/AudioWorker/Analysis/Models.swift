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
package protocol Inference: Transcription {
  func embedding(_ samples: [Float]) throws -> [Float]
  func makeRelistener(language: String) throws -> any Transcription
}
package extension Inference {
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
  package func transcribe(_ samples: [Float]) throws -> Recognition {
    let recognizer = try transcriptionModel()
    guard !samples.isEmpty, samples.count <= Int(Int32.max), let stream = SherpaOnnxCreateOfflineStream(recognizer) else { throw WorkerError.transcription }
    defer { SherpaOnnxDestroyOfflineStream(stream) }
    samples.withUnsafeBufferPointer { SherpaOnnxAcceptWaveformOffline(stream, 16000, $0.baseAddress, Int32($0.count)) }
    SherpaOnnxDecodeOfflineStream(recognizer, stream)
    guard let result = SherpaOnnxGetOfflineStreamResult(stream) else { throw WorkerError.transcription }
    defer { SherpaOnnxDestroyOfflineRecognizerResult(result) }
    let value = result.pointee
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
