#if os(iOS)
import SherpaOnnxC
#else
import CSherpa
import CollectorCore
#endif
import Darwin
import Foundation

enum MusicTaggingPolicy {
  static let sampleRate = 16_000
  static let windowSamples = 3 * sampleRate
  // The 16 kHz CED model needs 16 feature frames. Reject shorter input
  // before crossing the C API, where an invalid shape can throw in C++.
  static let acceptedSamples = 2_480...windowSamples
  static let topK = 10
  // AudioSet indices from class_labels_indices.csv, shared with Android's AudioPolicy.music.
  static let categories = [137, 27, 266, 254, 216]

  static func isMusic(_ probabilities: [Int: Float]) -> Bool {
    categories.contains { (probabilities[$0] ?? 0) >= 0.4 }
  }

  // Speech (0) against the vocal classes Singing (27), Song (266) and Vocal music (254).
  static let speech = 0
  static let vocalCategories = [27, 266, 254]
  static let speechOverMusicMinimum: Float = 0.5

  /// Music that is mostly someone talking over it, not singing along: only this may pass on the user's voiceprint.
  static func isSpeechOverMusic(_ probabilities: [Int: Float]) -> Bool {
    let speech = probabilities[speech] ?? 0
    let vocal = vocalCategories.map { probabilities[$0] ?? 0 }.max() ?? 0
    return speech >= speechOverMusicMinimum && speech > vocal
  }

  static func window(_ samples: [Float]) -> ArraySlice<Float> {
    let start = max(0, (samples.count - windowSamples) / 2)
    return samples[start..<min(samples.count, start + windowSamples)]
  }
}

enum MusicTaggingError: Error { case load, inference }

package protocol MusicTagging {
  func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float]
}

final class SherpaMusicTagger: MusicTagging {
  private let tagger: OpaquePointer

  static func files(in directory: URL) -> (model: URL, labels: URL) {
    (directory.appendingPathComponent("model.int8.onnx"), directory.appendingPathComponent("class_labels_indices.csv"))
  }

  init(directory: URL) throws {
    let files = Self.files(in: directory)
    let strings = Strings()
    var config = SherpaOnnxAudioTaggingConfig()
    config.model.ced = strings.c(files.model.path)
    config.model.num_threads = 1
    config.model.provider = strings.c("cpu")
    config.labels = strings.c(files.labels.path)
    config.top_k = Int32(MusicTaggingPolicy.topK)
    #if os(iOS)
    let create = TacitCreateAudioTagging
    #else
    let create = SherpaOnnxCreateAudioTagging
    #endif
    guard let tagger = withExtendedLifetime(strings, { create(&config) }) else {
      throw MusicTaggingError.load
    }
    self.tagger = tagger
  }

  deinit { SherpaOnnxDestroyAudioTagging(tagger) }

  func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float] {
    try probabilities(window, topK: MusicTaggingPolicy.topK)
  }

  func probabilities(_ window: ArraySlice<Float>, topK: Int) throws -> [Int: Float] {
    guard MusicTaggingPolicy.acceptedSamples.contains(window.count), window.allSatisfy(\.isFinite),
          let stream = SherpaOnnxAudioTaggingCreateOfflineStream(tagger) else { throw MusicTaggingError.inference }
    defer { SherpaOnnxDestroyOfflineStream(stream) }
    window.withUnsafeBufferPointer {
      SherpaOnnxAcceptWaveformOffline(stream, Int32(MusicTaggingPolicy.sampleRate), $0.baseAddress, Int32($0.count))
    }
    #if os(iOS)
    let compute = TacitAudioTaggingCompute
    #else
    let compute = SherpaOnnxAudioTaggingCompute
    #endif
    guard let events = compute(tagger, stream, Int32(topK)) else {
      throw MusicTaggingError.inference
    }
    defer { SherpaOnnxAudioTaggingFreeResults(events) }
    var probabilities: [Int: Float] = [:]
    for i in 0..<topK {
      guard let event = events[i]?.pointee else { break }
      guard event.prob.isFinite else { throw MusicTaggingError.inference }
      probabilities[Int(event.index)] = event.prob
    }
    guard !probabilities.isEmpty else { throw MusicTaggingError.inference }
    return probabilities
  }
}

#if os(macOS)
/// CED can throw a C++ exception through the C API. A crashed tagger drops just that prediction.
package final class MusicTaggerProcess: MusicTagging {
  private struct Session {
    let process: Process
    let channel: StdioLineChannel

    func stop() {
      if process.isRunning { process.terminate() }
    }
  }

  private static let ready = Data("ready".utf8)
  private static let failed = Data("failed".utf8)
  private let executable: URL
  private let directory: URL
  private var session: Session?

  package static func load(directory: URL, executable: URL) throws -> MusicTaggerProcess? {
    let files = SherpaMusicTagger.files(in: directory)
    guard [files.model, files.labels].allSatisfy({ FileManager.default.isReadableFile(atPath: $0.path) }) else { return nil }
    return try MusicTaggerProcess(directory: directory, executable: executable)
  }

  private init(directory: URL, executable: URL) throws {
    self.directory = directory
    self.executable = executable
    session = try start()
  }

  deinit { session?.stop() }

  private func start() throws -> Session {
    let process = Process(), input = Pipe(), output = Pipe()
    process.executableURL = executable
    process.qualityOfService = .utility
    process.arguments = ["--tag-music", directory.path]
    process.standardInput = input; process.standardOutput = output; process.standardError = FileHandle.nullDevice
    let readFD = fcntl(output.fileHandleForReading.fileDescriptor, F_DUPFD_CLOEXEC, 3)
    guard readFD >= 0 else { throw MusicTaggingError.load }
    let writeFD = fcntl(input.fileHandleForWriting.fileDescriptor, F_DUPFD_CLOEXEC, 3)
    guard writeFD >= 0 else { close(readFD); throw MusicTaggingError.load }
    let channel = StdioLineChannel(readFD: readFD, writeFD: writeFD, closeOnDeinit: true)
    try process.run()
    try? input.fileHandleForWriting.close()
    try? output.fileHandleForReading.close()
    let session = Session(process: process, channel: channel)
    do {
      guard try channel.readLine(maxBytes: 64) == Self.ready else { throw MusicTaggingError.load }
      return session
    } catch {
      session.stop()
      throw error
    }
  }

  package func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float] {
    guard MusicTaggingPolicy.acceptedSamples.contains(window.count) else { throw MusicTaggingError.inference }
    let current = try session ?? start()
    session = current
    let bytes = window.withUnsafeBufferPointer { Data(buffer: $0) }
    let response: Data
    do {
      try current.channel.writeLine(bytes.base64EncodedData())
      guard let line = try current.channel.readLine(maxBytes: 4096) else { throw MusicTaggingError.inference }
      response = line
    } catch {
      current.stop()
      session = nil
      throw error
    }
    guard response != Self.failed else { throw MusicTaggingError.inference }
    return try JSONDecoder().decode([Int: Float].self, from: response)
  }

  package static func serve(directory: URL) throws {
    let channel = StdioLineChannel.captureStandardIO()
    let tagger = try SherpaMusicTagger(directory: directory)
    try channel.writeLine(ready)
    let maxBytes = (MusicTaggingPolicy.windowSamples * MemoryLayout<Float>.size + 2) / 3 * 4
    while let line = try channel.readLine(maxBytes: maxBytes) {
      let response: Data
      do {
        guard let bytes = Data(base64Encoded: line), bytes.count.isMultiple(of: MemoryLayout<Float>.size) else {
          throw MusicTaggingError.inference
        }
        var samples = [Float](repeating: 0, count: bytes.count / MemoryLayout<Float>.size)
        _ = samples.withUnsafeMutableBytes { bytes.copyBytes(to: $0) }
        response = try JSONEncoder().encode(tagger.probabilities(samples[...]))
      } catch {
        response = failed
      }
      try channel.writeLine(response)
    }
  }
}
#endif
