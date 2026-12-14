import AudioAnalysis
import CollectorCore
import Darwin
import Foundation

protocol PreciseTranscription {
  func transcribe(_ samples: [Float], terms: [String]) throws -> Recognition
}

/// One native context per worker, kept off the capture and UI processes.
final class Qwen: PreciseTranscription {
  private typealias Open = @convention(c) (UnsafePointer<CChar>, UnsafePointer<CChar>) -> UnsafeMutableRawPointer?
  private typealias SetPrompt = @convention(c) (UnsafeMutableRawPointer, UnsafePointer<CChar>) -> Int32
  private let setPrompt: SetPrompt
  private typealias Decode = @convention(c) (UnsafeMutableRawPointer, UnsafePointer<Float>, Int32) -> UnsafeMutablePointer<CChar>?
  private typealias Close = @convention(c) (UnsafeMutableRawPointer) -> Void
  private let library, context: UnsafeMutableRawPointer
  private let decode: Decode
  private let close: Close

  init(models: URL, quality: TranscriptionQuality) throws {
    guard let directory = quality.installed(in: models),
          let handle = dlopen(qwenLibraryURL(for: Bundle.main.executableURL).path, RTLD_NOW | RTLD_LOCAL | RTLD_FIRST)
    else { throw WorkerError.models }
    guard let start = dlsym(handle, "tacit_qwen_open"), let run = dlsym(handle, "tacit_qwen_decode"),
          let update = dlsym(handle, "tacit_qwen_set_prompt"), let stop = dlsym(handle, "tacit_qwen_close"),
          let loaded = unsafeBitCast(start, to: Open.self)(directory.path, "") else {
      dlclose(handle)
      throw WorkerError.models
    }
    library = handle
    context = loaded
    setPrompt = unsafeBitCast(update, to: SetPrompt.self)
    decode = unsafeBitCast(run, to: Decode.self)
    close = unsafeBitCast(stop, to: Close.self)
  }

  deinit { close(context); dlclose(library) }

  func transcribe(_ samples: [Float], terms: [String]) throws -> Recognition {
    guard setPrompt(context, TranscriptionQuality.prompt(terms)) == 0 else { throw WorkerError.transcription }
    var parts: [String] = []
    try samples.withUnsafeBufferPointer { buffer in
      let chunk = 30 * 16_000
      for offset in stride(from: 0, to: samples.count, by: chunk) {
        let count = min(chunk, samples.count - offset)
        guard let result = decode(context, buffer.baseAddress!.advanced(by: offset), Int32(count)) else {
          throw WorkerError.transcription
        }
        defer { free(result) }
        guard let text = String(validatingUTF8: result), let line = TranscriptionQuality.line(text) else {
          throw WorkerError.transcription
        }
        parts.append(line)
      }
    }
    guard !parts.isEmpty else { throw WorkerError.transcription }
    return Recognition(text: parts.joined(separator: " "), confidence: nil)
  }
}
