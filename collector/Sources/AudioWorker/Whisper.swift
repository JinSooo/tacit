import Darwin
import Foundation

/// One context per confirmed recovery. The worker passes decrypted 16 kHz mono PCM in memory.
final class Whisper: Transcription {
  private typealias Open = @convention(c) (UnsafePointer<CChar>) -> UnsafeMutableRawPointer?
  private typealias Transcribe = @convention(c) (
    UnsafeMutableRawPointer, UnsafePointer<Float>, Int32,
    UnsafeMutablePointer<UnsafePointer<CChar>?>, UnsafeMutablePointer<UnsafePointer<CChar>?>
  ) -> Int32
  private typealias Close = @convention(c) (UnsafeMutableRawPointer) -> Void

  private let library: UnsafeMutableRawPointer
  private let context: UnsafeMutableRawPointer
  private let recognize: Transcribe
  private let close: Close

  private static let libraryName = "libtacit_whisper.dylib"
  private static var libraryURL: URL {
    if let contents = Bundle.main.executableURL?.deletingLastPathComponent().deletingLastPathComponent(),
       contents.lastPathComponent == "Contents", contents.deletingLastPathComponent().pathExtension == "app" {
      return contents.appendingPathComponent("Frameworks/\(libraryName)")
    }
    // SwiftPM workers run outside an application bundle. Use this build's vendor directory.
    return URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("vendor/whisper/\(libraryName)")
  }

  init(modelDirectory: URL) throws {
    let model = modelDirectory.appendingPathComponent("whisper/ggml-large-v3-turbo-q5_0.bin")
    guard FileManager.default.isReadableFile(atPath: model.path),
          let library = dlopen(Self.libraryURL.path, RTLD_NOW | RTLD_LOCAL | RTLD_FIRST) else {
      throw WorkerError.models
    }
    guard let openSymbol = dlsym(library, "tacit_whisper_open"),
          let transcribeSymbol = dlsym(library, "tacit_whisper_transcribe"),
          let closeSymbol = dlsym(library, "tacit_whisper_close"),
          let context = model.path.withCString(unsafeBitCast(openSymbol, to: Open.self)) else {
      dlclose(library)
      throw WorkerError.models
    }
    self.library = library
    self.context = context
    recognize = unsafeBitCast(transcribeSymbol, to: Transcribe.self)
    close = unsafeBitCast(closeSymbol, to: Close.self)
  }

  deinit {
    close(context)
    dlclose(library)
  }

  func transcribe(_ samples: [Float]) throws -> Recognition {
    guard !samples.isEmpty else { return Recognition(text: "", confidence: nil) }
    guard let count = Int32(exactly: samples.count) else { throw WorkerError.transcription }
    var text: UnsafePointer<CChar>?
    var language: UnsafePointer<CChar>?
    let status = samples.withUnsafeBufferPointer { recognize(context, $0.baseAddress!, count, &text, &language) }
    guard status == 0 else { throw WorkerError.transcription }
    // The library owns these pointers and can replace them on the next recognition call.
    let transcript = text.map { String(cString: $0) } ?? ""
    let detected = language.map { String(cString: $0) }.flatMap { $0.isEmpty ? nil : $0 }
    return Recognition(text: transcript.split(whereSeparator: \.isNewline).joined(separator: " ")
      .trimmingCharacters(in: .whitespaces), confidence: nil, language: detected)
  }
}
