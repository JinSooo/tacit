import AVFoundation
import Vision

struct MediaAnalysis {
  var durationMS: Int?
  var cues: [MediaCue] = []
  var failure: MediaFailure?
  var failedTracks: Set<MediaCue.Kind> = []

  static func read(_ item: MediaItem, library: Library) async -> Self {
    let reader = MediaReader(item.original, vault: library.vault)
    defer { withExtendedLifetime(reader) {} }
    var result = Self()
    do {
      if item.original.kind == .image {
        let text = try recognize(VNImageRequestHandler(cgImage: reader.image()))
        if !text.isEmpty { result.cues = [MediaCue(kind: .ocr, atMS: 0, text: text)] }
        return result
      }
      let asset = reader.asset
      let time = try await asset.load(.duration)
      guard let duration = Int(exactly: (time.seconds * 1000).rounded()), duration > 0 else {
        throw MediaFailure.unreadable
      }
      result.durationMS = duration
      if item.original.kind == .video {
        do { try await frames(asset, duration: duration, id: item.id, library: library, cues: &result.cues) }
        catch {
          result.failure = .recognition
          result.failedTracks.insert(.ocr)
        }
      }
      if let track = try await asset.loadTracks(withMediaType: .audio).first {
        try Task.checkCancellation()
        try await speech(asset, track: track, id: item.id, library: library, cues: &result.cues)
      } else if item.original.kind == .audio { throw MediaFailure.unsupported }
    } catch {
      result.failure = (error as? MediaFailure) ?? .recognition
      result.failedTracks.insert(item.original.kind == .image ? .ocr : .speech)
    }
    result.cues.sort { $0.atMS < $1.atMS }
    return result
  }

  private static func recognize(_ handler: VNImageRequestHandler) throws -> String {
    try autoreleasepool {
      let request = VNRecognizeTextRequest()
      request.preferBackgroundProcessing = true
      request.recognitionLevel = .accurate
      request.recognitionLanguages = ["zh-Hans", "en-US"]
      request.usesLanguageCorrection = true
      try handler.perform([request])
      let lines = (request.results ?? []).compactMap { observation -> String? in
        guard let first = observation.topCandidates(1).first, first.confidence >= 0.3 else { return nil }
        return first.string.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      return lines.filter { !$0.isEmpty }.joined(separator: "\n")
    }
  }

  // Keep the shared media timeline while bounding Vision to 600 samples.
  static func sampleInterval(durationMS: Int) -> Int {
    durationMS <= 10_000 ? 1000 : max(2000, (durationMS - 1) / 600 + 1)
  }

  struct FrameObservations {
    private(set) var cues: [MediaCue] = []
    private var last: Int?

    mutating func append(_ text: String, atMS: Int) {
      guard !text.isEmpty else { last = nil; return }
      if let last, cues[last].text == text {
        if cues[last].repeatedAtMS == nil { cues[last].repeatedAtMS = [] }
        cues[last].repeatedAtMS?.append(atMS)
      } else {
        last = cues.count
        cues.append(MediaCue(kind: .ocr, atMS: atMS, text: text))
      }
    }
  }

  // Give Vision the same backing surface for every frame of a movie. Passing
  // each generated CGImage directly can retain hundreds of decoded surfaces.
  private static func pixels(_ image: CGImage, reusing cache: inout CVPixelBuffer?) throws -> CVPixelBuffer {
    if cache.map({ CVPixelBufferGetWidth($0) != image.width || CVPixelBufferGetHeight($0) != image.height }) ?? true {
      let options = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
      guard CVPixelBufferCreate(nil, image.width, image.height, kCVPixelFormatType_32BGRA, options, &cache)
              == kCVReturnSuccess else { throw MediaFailure.recognition }
    }
    guard let buffer = cache, CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else {
      throw MediaFailure.recognition
    }
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let address = CVPixelBufferGetBaseAddress(buffer),
          let context = CGContext(data: address, width: image.width, height: image.height, bitsPerComponent: 8,
                                  bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    else { throw MediaFailure.recognition }
    context.setBlendMode(.copy)
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    return buffer
  }

  private static func frames(_ asset: AVURLAsset, duration: Int, id: UUID, library: Library,
                             cues: inout [MediaCue]) async throws {
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw MediaFailure.unsupported }
    let segments = try await track.load(.segments)
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 1920, height: 1920)
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 4)
    var observations = FrameObservations()
    defer { cues.append(contentsOf: observations.cues) }
    var sampled = false
    var buffer: CVPixelBuffer?
    let step = sampleInterval(durationMS: duration)
    var next = 0
    // Skip empty edits: an audio lead-in or tail has no picture to decode.
    for segment in segments where !segment.isEmpty {
      let span = segment.timeMapping.target
      let start = max(next, Int(span.start.convertScale(1000, method: .roundTowardPositiveInfinity).value))
      let end = min(duration, Int(span.end.convertScale(1000, method: .roundTowardPositiveInfinity).value))
      for offset in stride(from: start, to: end, by: step) {
        try Task.checkCancellation()
        try await library.requireMedia(id)
        let frame = try await generator.image(at: CMTime(value: Int64(offset), timescale: 1000))
        let text = try autoreleasepool {
          try recognize(VNImageRequestHandler(cvPixelBuffer: pixels(frame.image, reusing: &buffer)))
        }
        let at = Int(frame.actualTime.convertScale(1000, method: .roundTowardZero).value)
        observations.append(text, atMS: max(0, at))
        sampled = true
        next = offset + min(duration - offset, step)
      }
    }
    if !sampled { throw MediaFailure.recognition }
  }

  private static func speech(_ asset: AVURLAsset, track: AVAssetTrack, id: UUID, library: Library,
                             cues: inout [MediaCue]) async throws {
    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: PCM.rate, AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false
    ])
    guard reader.canAdd(output) else { throw MediaFailure.unsupported }
    defer { if reader.status == .reading { reader.cancelReading() } }
    let next: () async throws -> Packet?
    if #available(iOS 26, *) {
      let provider = reader.outputProvider(for: output)
      try reader.start()
      next = { try await provider.next()?.withUnsafeSampleBuffer { try Packet($0) } }
    } else {
      next = try legacyPackets(reader, output)
    }
    var pending = Data()
    var start = 0
    func flush(final: Bool) async throws {
      try await library.requireMedia(id)
      let (used, lines) = try await library.mediaSpeech(PCM(bytes: pending).samples, final: final, startingAt: start)
      cues.append(contentsOf: lines)
      pending.removeFirst(used * 2)
      start += used
    }
    while let packet = try await next() {
      try Task.checkCancellation()
      // A delayed audio track and a time discontinuity are both audible on
      // the asset clock. Do not collapse a gap and shift every later cue.
      if !pending.isEmpty, abs(packet.start - (start + pending.count / 2)) > 2 {
        try await flush(final: true)
      }
      if pending.isEmpty { start = packet.start }
      pending.append(packet.data)
      if pending.count >= PCM.rate * 2 * 30 { try await flush(final: false) }
    }
    guard reader.status == .completed else { throw MediaFailure.unreadable }
    if !pending.isEmpty { try await flush(final: true) }
  }

  private struct Packet {
    let start: Int
    let data: Data

    init(_ buffer: CMSampleBuffer) throws {
      guard let bytes = buffer.dataBuffer,
            let frame = Int(exactly: (buffer.presentationTimeStamp.seconds * Double(PCM.rate)).rounded()),
            abs(Double(frame)) < Double(Int.max / 2000) else { throw MediaFailure.unreadable }
      start = frame
      let length = CMBlockBufferGetDataLength(bytes)
      guard length > 0, length.isMultiple(of: 2) else { throw MediaFailure.unreadable }
      var pcm = Data(count: length)
      let status = pcm.withUnsafeMutableBytes {
        CMBlockBufferCopyDataBytes(bytes, atOffset: 0, dataLength: length, destination: $0.baseAddress!)
      }
      guard status == noErr else { throw MediaFailure.unreadable }
      data = pcm
    }
  }

  @available(iOS, introduced: 18, obsoleted: 26)
  private static func legacyPackets(_ reader: AVAssetReader, _ output: AVAssetReaderTrackOutput) throws -> () async throws -> Packet? {
    reader.add(output)
    guard reader.startReading() else { throw MediaFailure.unsupported }
    return { try autoreleasepool { try output.copyNextSampleBuffer().map(Packet.init) } }
  }
}

extension Library {
  func requireMedia(_ id: UUID) throws {
    guard media.contains(where: { $0.id == id && $0.state == .processing }) else { throw LocalError.changed }
  }

  func finishMedia(_ id: UUID, analysis: MediaAnalysis) throws {
    // Deletion can win while Vision or the speech engine is working. No
    // callback may re-create the original, its words or its search result.
    guard let index = media.firstIndex(where: { $0.id == id && $0.state == .processing }) else { return }
    var item = media[index]
    item.state = analysis.failure == nil ? .ready : .failed
    item.failure = analysis.failure
    item.durationMS = analysis.durationMS ?? item.durationMS
    if analysis.failure == nil || !analysis.cues.isEmpty {
      // A retry can complete just one track. Keep a prior successful OCR or
      // speech result until its replacement is available.
      var cues = analysis.cues
      if analysis.failure != nil {
        let available = Set(item.cues.map(\.kind))
        cues.removeAll { analysis.failedTracks.contains($0.kind) && available.contains($0.kind) }
        let updated = Set(cues.map(\.kind))
        cues.append(contentsOf: item.cues.filter { !updated.contains($0.kind) })
        cues.sort { $0.atMS < $1.atMS }
      }
      let redacted = MediaText.redacted(cues.map(\.text))
      item.cues = zip(cues, redacted).map { cue, value in
        MediaCue(kind: cue.kind, atMS: cue.atMS, endMS: cue.endMS, text: value, repeatedAtMS: cue.repeatedAtMS)
      }
    }
    do { try vault.put(item, item.key) }
    catch LocalError.storage {
      // The durable state is still processing, so a restart retries it. Let
      // this session offer a retry too, and continue to the next original.
      item = media[index]
      item.state = .failed
      item.failure = .resultStorage
    }
    media[index] = item
  }

  func processNextMedia() async throws -> Bool {
    guard let item = media.first(where: { $0.state == .processing }) else { return false }
    let analysis = await MediaAnalysis.read(item, library: self)
    try Task.checkCancellation()
    try finishMedia(item.id, analysis: analysis)
    return true
  }
}
