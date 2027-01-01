import AudioAnalysis
import AVFoundation
import CollectorCore
import Foundation
import Vision

/// One explicitly imported file. No recording store, speaker matching, preferences or cloud client.
enum MediaImport {
  struct Request {
    enum Kind: String, Decodable { case image, audio, video }
    enum SpeechMode: String, Decodable { case probe, disabled }
    let speechMode: SpeechMode?
    let url: URL
    let token: String
    let kind: Kind
    let mime: String
    let size: Int

    static func read(_ input: FileHandle) throws -> Request {
      var data = Data()
      while let bytes = try input.read(upToCount: 4096), !bytes.isEmpty {
        data.append(bytes)
        guard data.count <= 16_384 else { throw WorkerError.arguments }
      }
      return try Request(data)
    }

    init(_ bytes: Data) throws {
      struct Wire: Decodable {
        let v: Int, url: String, token: String, kind: Kind, mime: String, size: Int
        let speech_mode: SpeechMode?
      }
      guard !bytes.contains(0), !bytes.starts(with: [0xef, 0xbb, 0xbf]),
            let json = String(data: bytes, encoding: .utf8),
            json.range(of: #",\s*}"#, options: .regularExpression) == nil else { throw WorkerError.arguments }
      let wire = try JSONDecoder().decode(Wire.self, from: bytes)
      guard wire.v == 1, (1...(8 * 1024 * 1024 * 1024)).contains(wire.size),
            let url = URL(string: wire.url), let port = url.port, (1...65535).contains(port),
            wire.url == "http://127.0.0.1:\(port)/original",
            wire.token.utf8.count == 64,
            wire.token.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
      else { throw WorkerError.arguments }

      // Never let a playlist or a URL supplied as a content type select the asset parser.
      let types: [String]
      switch wire.kind {
      case .image: types = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]
      case .audio: types = ["audio/wav", "audio/mp4", "audio/mpeg", "audio/aac", "audio/flac", "audio/ogg"]
      case .video: types = ["video/mp4", "video/quicktime", "video/webm"]
      }
      guard types.contains(wire.mime) else { throw WorkerError.arguments }
      self.url = url
      speechMode = wire.speech_mode
      token = wire.token
      kind = wire.kind
      mime = wire.mime
      size = wire.size
    }
  }

  struct Cue: Encodable {
    enum Kind: String, Encodable { case ocr, speech }
    let kind: Kind
    let at_ms: Int
    let end_ms: Int?
    let text: String
    var repeats_ms: [[Int]]?
  }

  struct Reply: Encodable {
    private enum CodingKeys: String, CodingKey { case duration_ms, cues, partial, needs_speech, failed_tracks }
    static let limit = 4 * 1024 * 1024
    var duration_ms: Int?
    private(set) var cues = [Cue]()
    var partial: Bool?
    private var failed_tracks: [Cue.Kind]?
    var needs_speech: Bool?
    // Reserve the envelope, including duration and a possible late failure.
    private var remaining = limit - 128
    private var previousLines: [String: (cue: Int, line: Int)] = [:]

    mutating func failed(_ track: Cue.Kind) {
      partial = true
      failed_tracks = (failed_tracks ?? []) + [track]
    }

    mutating func frame(_ lines: [String], at ms: Int) throws {
      let text = RecordRedaction.string(lines.joined(separator: "\n")).text
      var visible: [String: (cue: Int, line: Int)] = [:]
      var changes: [Substring] = []
      for line in text.split(whereSeparator: \.isNewline) {
        let key = line.filter { !$0.isWhitespace }
        guard !key.isEmpty, visible[key] == nil else { continue }
        if let previous = previousLines[key] {
          visible[key] = previous
          try observe(previous.cue, line: previous.line, at: ms)
        } else {
          visible[key] = (cues.count, changes.count)
          changes.append(line)
        }
      }
      previousLines = visible
      if !changes.isEmpty {
        try append(Cue(kind: .ocr, at_ms: ms, end_ms: nil, text: changes.joined(separator: "\n")))
      }
    }

    // Consecutive frames can share only some of their lines. Keep the actual
    // sample times for each line without indexing or displaying its text twice.
    private mutating func observe(_ index: Int, line: Int, at ms: Int) throws {
      guard ms > (cues[index].repeats_ms?[line].last ?? cues[index].at_ms) else { return }
      if cues[index].repeats_ms == nil {
        let count = cues[index].text.split(separator: "\n").count
        let overhead = 16 + 3 * count
        guard remaining >= overhead else { throw WorkerError.recordTooLarge }
        remaining -= overhead
        cues[index].repeats_ms = Array(repeating: [], count: count)
      }
      let bytes = String(ms).utf8.count + 1
      guard remaining >= bytes else { throw WorkerError.recordTooLarge }
      remaining -= bytes
      cues[index].repeats_ms![line].append(ms)
    }

    mutating func speech(_ text: String, start: Int, end: Int) throws {
      let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard raw.contains(where: { $0.isLetter || $0.isNumber }) else { return }
      try append(Cue(kind: .speech, at_ms: start, end_ms: end, text: RecordRedaction.string(raw).text))
    }

    private mutating func append(_ cue: Cue) throws {
      // Match cleanRecognition in the hub, including JavaScript's string length.
      guard cues.count < 50_000, cue.text.utf16.count <= 200_000 else { throw WorkerError.recordTooLarge }
      let count = try JSONEncoder().encode(cue).count + 1
      guard count <= remaining else { throw WorkerError.recordTooLarge }
      remaining -= count
      cues.append(cue)
    }

    mutating func encoded() throws -> Data {
      guard partial != true || !cues.isEmpty else { throw WorkerError.response }
      cues.sort { $0.at_ms < $1.at_ms }
      let bytes = try JSONEncoder().encode(self)
      guard bytes.count <= Self.limit else { throw WorkerError.recordTooLarge }
      return bytes
    }
  }

  static func run(_ args: [String]) async -> Int32 {
    // Save only the reply descriptor. Native decoders may print paths on either stream.
    let fd = dup(STDOUT_FILENO)
    guard fd >= 0 else { return 1 }
    let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    let sink = open("/dev/null", O_WRONLY)
    guard sink >= 0 else { return 1 }
    defer { close(sink) }
    guard dup2(sink, STDOUT_FILENO) >= 0, dup2(sink, STDERR_FILENO) >= 0,
          args.count == 3, args[1] == "--models", args[2].hasPrefix("/") else { return 1 }
    do {
      let request = try Request.read(.standardInput)
      let models = URL(fileURLWithPath: args[2], isDirectory: true)
      var reply = try await process(request, models: models)
      try output.write(contentsOf: reply.encoded())
      return 0
    } catch { return 1 }
  }

  static func process(_ request: Request, models: URL) async throws -> Reply {
    let source = MediaImportSource(request)
    defer { source.close() }
    var reply = Reply()
    if request.kind == .image {
      try reply.frame(recognize(VNImageRequestHandler(cgImage: source.image())), at: 0)
      return reply
    }
    let asset = source.asset()
    let duration = try await asset.load(.duration)
    guard duration.isNumeric, duration.seconds > 0 else { throw WorkerError.response }
    let ms = duration.convertScale(1000, method: .roundAwayFromZero).value
    guard ms > 0, ms <= 9_007_199_254_740_991 else { throw WorkerError.response }
    reply.duration_ms = Int(ms)
    do {
      if let track = try await asset.loadTracks(withMediaType: .audio).first {
        if request.speechMode == .probe {
          reply.needs_speech = true
          return reply
        }
        guard request.speechMode != .disabled else { throw WorkerError.models }
        try MediaSpeech.transcribe(asset, track: track, directory: models) { text, start, end in
          try reply.speech(text, start: start, end: end)
        }
      } else if request.kind == .audio { throw WorkerError.response }
    } catch { reply.failed(.speech) }
    if request.kind == .video {
      do { try await frames(asset, duration: Int(ms), reply: &reply) }
      catch { reply.failed(.ocr) }
    }
    return reply
  }

  private static func recognize(_ handler: VNImageRequestHandler) throws -> [String] {
    let request = VNRecognizeTextRequest()
    request.preferBackgroundProcessing = true
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true
    try handler.perform([request])
    let lines = (request.results ?? []).compactMap { observation -> OCRLine? in
      guard let candidate = observation.topCandidates(1).first, candidate.confidence >= 0.3 else { return nil }
      let bounds = observation.boundingBox
      return OCRLine(candidate.string.trimmingCharacters(in: .whitespacesAndNewlines),
                     minX: bounds.minX, maxX: bounds.maxX, y: 1 - bounds.maxY, height: bounds.height)
    }
    return OCRLine.redactingPrivateKeys(in: lines).map(\.text)
  }

  // Passing each generated CGImage directly to Vision retains a full-size surface
  // per sample even across autorelease pools. Reuse one BGRA surface for this movie.
  private static func copyFrame(_ image: CGImage, into buffer: inout CVPixelBuffer?) throws -> CVPixelBuffer {
    if buffer.map({ CVPixelBufferGetWidth($0) != image.width || CVPixelBufferGetHeight($0) != image.height }) ?? true {
      let options = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
      guard CVPixelBufferCreate(nil, image.width, image.height, kCVPixelFormatType_32BGRA, options, &buffer)
              == kCVReturnSuccess else { throw WorkerError.response }
    }
    guard let buffer, CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { throw WorkerError.response }
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let address = CVPixelBufferGetBaseAddress(buffer),
          let context = CGContext(data: address, width: image.width, height: image.height, bitsPerComponent: 8,
                                  bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    else { throw WorkerError.response }
    context.setBlendMode(.copy)
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    return buffer
  }

  static func sampleInterval(duration: Int) -> Int {
    duration <= 10_000 ? 1000 : max(2000, (duration - 1) / 600 + 1)
  }

  private static func frames(_ asset: AVAsset, duration: Int, reply: inout Reply) async throws {
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw WorkerError.response }
    let segments = try await track.load(.segments)
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 1920, height: 1920)
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = CMTime(value: 250, timescale: 1000)
    // The asset may begin or end with audio only. Empty edits have no frame to decode.
    var sampled = false
    let step = sampleInterval(duration: duration)
    var nextSample = 0
    var buffer: CVPixelBuffer?
    for segment in segments where !segment.isEmpty {
      let span = segment.timeMapping.target
      let start = max(0, Int(span.start.convertScale(1000, method: .roundTowardPositiveInfinity).value))
      let end = min(duration, Int(span.end.convertScale(1000, method: .roundTowardPositiveInfinity).value))
      for ms in stride(from: max(start, nextSample), to: end, by: step) {
        let frame = try await generator.image(at: CMTime(value: Int64(ms), timescale: 1000))
        try autoreleasepool {
          let actual = frame.actualTime.convertScale(1000, method: .roundTowardZero).value
          let pixels = try copyFrame(frame.image, into: &buffer)
          try reply.frame(recognize(VNImageRequestHandler(cvPixelBuffer: pixels)), at: max(0, Int(actual)))
        }
        sampled = true
        nextSample = ms + step
      }
    }
    guard sampled else { throw WorkerError.response }
  }
}
