import AVFoundation
import CollectorCore
import ImageIO
import Testing
import UniformTypeIdentifiers
import os
@testable import Collector

@Suite(.serialized) struct MediaPlaybackTests {
  @Test @MainActor func imageIOReadsAuthenticatedPagesWithoutAPreviewFile() async throws {
    let width = 1024, height = 768
    let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                         space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    let pixels = try #require(context.data).assumingMemoryBound(to: UInt32.self)
    var sample: UInt32 = 161
    for at in 0..<(width * height) {
      sample = sample &* 1664525 &+ 1013904223
      pixels[at] = sample
    }
    let bytes = NSMutableData()
    let file = try #require(CGImageDestinationCreateWithData(bytes, UTType.png.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(file, try #require(context.makeImage()), nil)
    try #require(CGImageDestinationFinalize(file))
    try #require(bytes.length > 1_048_576)
    let (client, item) = try MediaRangeSource.load(bytes as Data, kind: "image", mime: "image/png")
    let preview = await MediaPreview.thumbnail(item, client: client, pixels: 128)
    let thumb = try #require(preview)
    #expect(thumb.width == 128 && thumb.height == 96)
    let reads = MediaRangeSource.ranges
    #expect(reads.first?.lowerBound == 0)
    #expect(reads.contains { $0.upperBound == bytes.length })
    #expect(reads.allSatisfy { $0.count <= 1_048_576 })
  }

  /// A silent RIFF fixture. Loading samples at the far end exercises CoreMedia seek and decoding
  /// without opening a window, changing output volume or sending anything to a speaker.
  @Test @MainActor func avFoundationReadsAndSeeksAnOpaqueAsset() async throws {
    let (client, item) = try MediaRangeSource.load(Self.silence(seconds: 96), kind: "audio", mime: "audio/wav")
    let loader = MediaAssetLoader(item, client: client)
    defer { loader.stop() }
    #expect(loader.asset.url.scheme == "tacit-media")
    #expect(!loader.asset.url.absoluteString.contains(item.id))
    #expect(!loader.asset.url.absoluteString.contains(MediaRangeSource.credential))
    let duration = try await loader.asset.load(.duration)
    #expect(abs(duration.seconds - 96) < 0.01)
    let tracks = try await loader.asset.loadTracks(withMediaType: .audio)
    let track = try #require(tracks.first)
    let reader = try AVAssetReader(asset: loader.asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
    reader.add(output)
    let start = CMTime(value: 91_250, timescale: 1000)
    reader.timeRange = CMTimeRange(start: start, duration: CMTime(value: 500, timescale: 1000))
    try #require(reader.startReading())
    let packet = await Task.detached { output.copyNextSampleBuffer()?.presentationTimeStamp.seconds }.value
    #expect(abs(try #require(packet) - 91.25) < 0.001)
    reader.cancelReading()
    let ranges = MediaRangeSource.ranges
    #expect(!ranges.isEmpty)
    #expect(ranges.allSatisfy { $0.count <= 1_048_576 })
    #expect(ranges.contains { $0.contains(44 + 91_250 * 16) })
  }

  @Test @MainActor func thePlayerStartsPausedAndCanSeekSilently() async throws {
    let (client, item) = try MediaRangeSource.load(Self.silence(seconds: 96), kind: "audio", mime: "audio/wav")
    let playback = MediaPlayback(item, client: client)
    defer { playback.stop() }
    for _ in 0..<150 where playback.playerItem.status == .unknown { try await Task.sleep(for: .milliseconds(20)) }
    try #require(playback.playerItem.status == .readyToPlay)
    #expect(!playback.player.allowsExternalPlayback && playback.player.rate == 0)
    #expect((playback.playerItem.asset as? AVURLAsset)?.url.scheme == "tacit-media")
    playback.seek(seconds: 39.5)
    for _ in 0..<150 where playback.player.currentTime().seconds < 39.49 { try await Task.sleep(for: .milliseconds(20)) }
    #expect(abs(playback.player.currentTime().seconds - 39.5) < 0.01 && playback.player.rate == 0)
  }

  @Test func recognizedCuesRespectUTF16AndKeepAllUserText() throws {
    let item = try #require(MediaFixture.load().0.info.items.first)
    let note = "🎥 试拍\n[00:00:03] ASR 用户写的字"
    let text = note + "\n\n[00:00:03] ASR 左侧入口暂时保留\n[00:00:18] OCR 展厅北门"
    let transcript = try #require(MediaTranscript(item: item, original: text))
    #expect(transcript.note == note)
    #expect(transcript.cue(atUTF16: 0) == nil)
    #expect(transcript.cue(atUTF16: (text as NSString).range(of: "入口").location)?.atMs == 3400)
    #expect(transcript.cue(atUTF16: (text as NSString).range(of: "北门").location)?.atMs == 18000)
    #expect(transcript.cue(atUTF16: text.utf16.count) == nil)
    #expect(MediaTranscript(item: item, original: text + "补充") == nil)
    #expect(MediaTranscript(item: item, original: note) == nil)
  }

  @Test @MainActor func aVideoFrameIsDecodedThroughTheSameAuthenticatedLoader() async throws {
    let segments = MovieSegments()
    let writer = AVAssetWriter(contentType: .mpeg4Movie)
    writer.delegate = segments
    writer.outputFileTypeProfile = .mpeg4AppleHLS
    writer.preferredOutputSegmentInterval = CMTime(value: 1, timescale: 1)
    writer.initialSegmentStartTime = .zero
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
      AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 128, AVVideoHeightKey: 96,
      AVVideoCompressionPropertiesKey: [AVVideoAllowFrameReorderingKey: false, AVVideoMaxKeyFrameIntervalKey: 2],
    ])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
      kCVPixelBufferWidthKey as String: 128, kCVPixelBufferHeightKey as String: 96,
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ])
    writer.add(input)
    try #require(writer.startWriting())
    writer.startSession(atSourceTime: .zero)
    let pool = try #require(adaptor.pixelBufferPool)
    for frame in 0..<4 {
      for _ in 0..<100 where !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(10)) }
      try #require(input.isReadyForMoreMediaData)
      var buffer: CVPixelBuffer?
      try #require(CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess)
      let pixels = try #require(buffer)
      CVPixelBufferLockBaseAddress(pixels, [])
      let base = try #require(CVPixelBufferGetBaseAddress(pixels))
      memset(base, frame < 2 ? 50 : 180, CVPixelBufferGetBytesPerRow(pixels) * 96)
      CVPixelBufferUnlockBaseAddress(pixels, [])
      try #require(adaptor.append(pixels, withPresentationTime: CMTime(value: Int64(frame), timescale: 2)))
    }
    input.markAsFinished()
    await writer.finishWriting()
    try #require(writer.status == .completed)
    let (client, item) = try MediaRangeSource.load(segments.data, kind: "video", mime: "video/mp4")
    let frame = await MediaPreview.thumbnail(item, client: client, pixels: 64)
    let thumb = try #require(frame)
    #expect(thumb.width == 64 && thumb.height == 48)
    #expect(!MediaRangeSource.ranges.isEmpty)
  }

  static func silence(seconds: UInt32) -> Data {
    let size: UInt32 = seconds * 16_000
    var data = Data()
    func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
    data.append(Data("RIFF".utf8))
    append(size + 36)
    data.append(Data("WAVEfmt ".utf8))
    append(UInt32(16)); append(UInt16(1)); append(UInt16(1)); append(UInt32(8000))
    append(UInt32(16000)); append(UInt16(2)); append(UInt16(16))
    data.append(Data("data".utf8))
    append(size)
    data.append(Data(repeating: 0, count: Int(size)))
    return data
  }
}

private final class MovieSegments: NSObject, AVAssetWriterDelegate {
  private let chunks = OSAllocatedUnfairLock(initialState: Data())
  var data: Data { chunks.withLock { $0 } }
  func assetWriter(_ writer: AVAssetWriter, didOutputSegmentData data: Data, segmentType: AVAssetSegmentType) {
    chunks.withLock { $0.append(data) }
  }
}

private final class MediaRangeSource: URLProtocol, @unchecked Sendable {
  static let credential = UUID().uuidString
  private static let id = "01K6400000000000000000000A"
  private static let state = OSAllocatedUnfairLock(initialState: (bytes: Data(), ranges: [Range<Int>]()))
  static var ranges: [Range<Int>] { state.withLock { $0.ranges } }

  static func load(_ bytes: Data, kind: String, mime: String) throws -> (LocalMediaClient, ImportedMedia) {
    state.withLock { $0 = (bytes, []) }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Self.self]
    let api = HubAPI(base: { URL(string: "http://127.0.0.1:47201")! }, token: { credential }, configuration: config)
    let client = try #require(api.localMedia(on: .local))
    let info: [String: Any] = ["id": id, "title": "Demo", "kind": kind, "size": bytes.count, "state": "ready", "mime": mime]
    return (client, try HubJSON.decoder().decode(ImportedMedia.self, from: JSONSerialization.data(withJSONObject: info)))
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let bytes = Self.state.withLock { $0.bytes }
    guard let url = request.url, url.path == "/v1/media/\(Self.id)/original", url.query == nil,
          request.value(forHTTPHeaderField: "Authorization") == "Bearer " + Self.credential,
          let range = request.value(forHTTPHeaderField: "Range")?.wholeMatch(of: #/bytes=(\d+)-(\d+)/#),
          let lower = Int(range.1), let upper = Int(range.2), lower <= upper, upper < bytes.count else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    let selected = lower..<(upper + 1)
    Self.state.withLock { $0.ranges.append(selected) }
    let fields = ["Content-Range": "bytes \(lower)-\(upper)/\(bytes.count)", "Content-Length": String(selected.count)]
    let response = HTTPURLResponse(url: url, statusCode: 206, httpVersion: nil, headerFields: fields)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: bytes.subdata(in: selected))
    client?.urlProtocolDidFinishLoading(self)
  }
}
