import Foundation
import ImageIO
import Network
import os
import Testing
@testable import AudioAnalysis
@testable import ra_audio_worker

@Test func mediaImportSamplingUsesTheSharedMovieTimeline() throws {
  let root = (0..<4).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
  let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/media-import.json"))
  let contract = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
  let samples = try #require(contract["video_sampling"] as? [[String: Int]])
  for sample in samples {
    let duration = try #require(sample["duration_ms"])
    #expect(MediaImport.sampleInterval(duration: duration) == sample["interval_ms"])
  }
}

@Test func mediaImportPreservesActualFrameTimesWithoutRepeatingTheText() throws {
  let root = (0..<4).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
  let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/media-import.json"))
  let contract = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
  for sample in try #require(contract["frame_observations"] as? [[String: Any]]) {
    let frames = try #require(sample["frames"] as? [[Any]])
    var reply = MediaImport.Reply()
    for pair in frames {
      try reply.frame([try #require(pair[1] as? String)], at: try #require(pair[0] as? Int))
    }
    let json = try #require(try JSONSerialization.jsonObject(with: reply.encoded()) as? [String: Any])
    let cues = try #require(json["cues"] as? [[String: Any]])
    let samples = try cues.filter { $0["text"] as? String == "琥珀展台" }.flatMap { cue in
      [try #require(cue["at_ms"] as? Int)] + ((cue["repeats_ms"] as? [[Int]])?.first ?? [])
    }
    #expect(samples == frames.filter { $0[1] as? String == "琥珀展台" }.compactMap { $0[0] as? Int })
    if frames.count > 10 { #expect(cues.count == 1) }
  }
}

private func importMessage(_ changes: [String: Any] = [:]) throws -> Data {
  var fields: [String: Any] = [
    "v": 1, "url": "http://127.0.0.1:43567/original", "token": String(repeating: "ab19", count: 16),
    "kind": "video", "mime": "video/mp4", "size": 148_932,
  ]
  fields.merge(changes) { _, value in value }
  return try JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys, .prettyPrinted])
}

@Test func mediaImportAcceptsOneUTF8MessageThroughEOF() throws {
  let valid = try importMessage()
  let pipe = Pipe()
  try pipe.fileHandleForWriting.write(contentsOf: valid + Data("\n".utf8))
  try pipe.fileHandleForWriting.close()
  let request = try MediaImport.Request.read(pipe.fileHandleForReading)
  #expect(request.kind == .video)
  #expect(request.url.port == 43567)
  #expect(request.size == 148_932)
  let text = String(decoding: valid, as: UTF8.self)
  for invalid in [Data(), valid + valid, valid + Data([0]), Data([0xef, 0xbb, 0xbf]) + valid,
                  Data([0xff]) + valid, text.data(using: .utf16)!,
                  Data((text.dropLast() + ",}").utf8)] {
    #expect(throws: (any Error).self) { try MediaImport.Request(invalid) }
  }
}

@Test func mediaImportOnlyAcceptsTheSingleLoopbackOriginal() throws {
  for url in [
    "file:///original", "http://localhost:1/original", "http://127.0.0.2:1/original",
    "http://127.0.0.1:1@other.invalid/original", "http://user@127.0.0.1:1/original",
    "http://127.0.0.1/original", "http://127.0.0.1:0/original", "http://127.0.0.1:65536/original",
    "http://127.0.0.1:1/original?x", "http://127.0.0.1:1/original#x",
    "http://127.0.0.1:1/other/../original", "http://127.0.0.1:1/%6friginal",
  ] {
    #expect(throws: WorkerError.arguments) { try MediaImport.Request(importMessage(["url": url])) }
  }
  let bad: [[String: Any]] = [
    ["token": String(repeating: "A", count: 64)], ["token": String(repeating: "a", count: 63)],
    ["token": String(repeating: "b", count: 63) + "\n"], ["token": String(repeating: "g", count: 64)],
    ["size": 0], ["size": -1], ["v": 2], ["mime": "application/vnd.apple.mpegurl"],
    ["kind": "audio", "mime": "video/mp4"], ["kind": "image", "mime": "image/svg+xml"],
  ]
  for fields in bad {
    #expect(throws: WorkerError.arguments) { try MediaImport.Request(importMessage(fields)) }
  }
}

@Test func mediaImportOrdersCuesAndOnlyAddsNewVisibleText() throws {
  var reply = MediaImport.Reply()
  reply.duration_ms = 25_000
  try reply.speech("左侧入口暂时保留", start: 3400, end: 6200)
  try reply.speech("。", start: 6300, end: 6800)
  try reply.frame(["展厅", "北区 102", "北区 102"], at: 0)
  try reply.frame(["北区102", "展厅"], at: 2000)
  try reply.frame(["展厅", "北区 103"], at: 4000)
  try reply.frame([], at: 6000)
  try reply.frame(["展厅"], at: 8000)
  try reply.frame(["展厅", "展厅北门"], at: 18000)
  let json = try JSONSerialization.jsonObject(with: reply.encoded()) as? [String: Any]
  #expect(json?["duration_ms"] as? Int == 25_000)
  #expect(json?["partial"] == nil)
  let cues = try #require(json?["cues"] as? [[String: Any]])
  #expect(cues.compactMap { $0["at_ms"] as? Int } == [0, 3400, 4000, 8000, 18000])
  #expect(cues.compactMap { $0["end_ms"] as? Int } == [6200])
  #expect(cues.first?["repeats_ms"] as? [[Int]] == [[2000, 4000], [2000]])
  #expect(cues.compactMap { $0["kind"] as? String } == ["ocr", "speech", "ocr", "ocr", "ocr"])
  #expect(cues.compactMap { $0["text"] as? String } ==
    ["展厅\n北区 102", "左侧入口暂时保留", "北区 103", "展厅", "展厅北门"])
}

@Test func mediaImportKeepsUsefulPartialResultsAndRedactsBothChannels() throws {
  var reply = MediaImport.Reply()
  #expect(String(decoding: try reply.encoded(), as: UTF8.self) == #"{"cues":[]}"#)
  reply.failed(.speech)
  #expect(throws: WorkerError.response) { try reply.encoded() }
  let secret = "Synthetic" + (0..<16).map { String($0, radix: 16) }.joined()
  try reply.frame(["测试", "Bearer " + secret], at: 0)
  try reply.speech("token=" + secret, start: 1400, end: 2400)
  let data = try reply.encoded()
  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
  #expect(json?["partial"] as? Bool == true)
  #expect(json?["failed_tracks"] as? [String] == ["speech"])
  #expect((json?["cues"] as? [Any])?.count == 2)
  #expect(reply.cues.allSatisfy { $0.text.contains("[已脱敏:") })
  #expect(!String(decoding: data, as: UTF8.self).contains(secret))
}

@Test func mediaImportStopsBeforeEscapedJSONExceedsFourMiB() throws {
  var reply = MediaImport.Reply()
  let text = "展厅" + String(repeating: "\"\\", count: 50_000)
  #expect(throws: WorkerError.recordTooLarge) {
    for n in 0..<25 { try reply.speech(text, start: n * 1000, end: n * 1000 + 700) }
  }
  reply.partial = true
  let encoded = try reply.encoded()
  #expect(encoded.count <= 4 * 1024 * 1024)
  #expect(encoded.count > 3 * 1024 * 1024)
  let json = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
  #expect(json?["partial"] as? Bool == true)
  #expect((json?["cues"] as? [Any])?.isEmpty == false)
}

@Test(arguments: ["valid", "redirect", "wrong-range", "short", "overflow", "ignored-range"])
func mediaImportReadsOnlyTheAuthorizedRange(_ mode: String) async throws {
  let context = try #require(CGContext(data: nil, width: 32, height: 24, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  let bytes = NSMutableData()
  let sink = try #require(CGImageDestinationCreateWithData(bytes, "public.png" as CFString, 1, nil))
  CGImageDestinationAddImage(sink, try #require(context.makeImage()), nil)
  try #require(CGImageDestinationFinalize(sink))
  let size = bytes.length
  let status = mode == "ignored-range" ? "200 OK" : "206 Partial Content"
  let length = mode == "wrong-range" ? size + 1 : size
  let headers = "HTTP/1.1 \(status)\r\nContent-Range: bytes 0-\(size-1)/\(length)\r\nConnection: close\r\n"
  let response: Data
  switch mode {
  case "redirect":
    response = Data("HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
  case "overflow":
    response = Data((headers + "\r\n").utf8) + (bytes as Data) + Data([1])
  default:
    response = Data((headers + "Content-Length: \(size)\r\n\r\n").utf8)
      + (bytes as Data).prefix(mode == "short" ? size - 1 : size)
  }
  let parameters = NWParameters.tcp
  parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
  let server = try NWListener(using: parameters)
  defer { server.cancel() }
  let queue = DispatchQueue(label: "media-import.synthetic")
  let requests = OSAllocatedUnfairLock(initialState: [Bool]())
  let token = String(repeating: "ab19", count: 16)
  server.newConnectionHandler = { connection in
    connection.start(queue: queue)
    connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, _ in
      let request = String(decoding: data ?? Data(), as: UTF8.self).lowercased().components(separatedBy: "\r\n")
      let valid = request.first == "get /original http/1.1" && request.contains("authorization: bearer " + token)
        && request.contains("range: bytes=0-\(size - 1)")
      requests.withLock { $0.append(valid) }
      connection.send(content: response, contentContext: .finalMessage, isComplete: true,
                      completion: .contentProcessed { _ in connection.cancel() })
    }
  }
  let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
    server.stateUpdateHandler = { state in
      switch state {
      case .ready:
        server.stateUpdateHandler = nil
        continuation.resume(returning: server.port!.rawValue)
      case .failed(let error):
        server.stateUpdateHandler = nil
        continuation.resume(throwing: error)
      default: break
      }
    }
    server.start(queue: queue)
  }
  let request = try MediaImport.Request(importMessage([
    "url": "http://127.0.0.1:\(port)/original", "kind": "image", "mime": "image/png", "size": size,
  ]))
  let source = MediaImportSource(request)
  defer { source.close() }
  if mode == "valid" {
    let image = try source.image()
    #expect(image.width == 32 && image.height == 24)
  } else {
    #expect(throws: (any Error).self) { try source.image() }
  }
  let seen = requests.withLock { $0 }
  #expect(!seen.isEmpty && seen.allSatisfy { $0 })
}
