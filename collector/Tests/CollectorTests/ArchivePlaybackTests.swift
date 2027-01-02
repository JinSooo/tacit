import AudioStore
import AVFoundation
import CollectorCore
import CryptoKit
import XCTest
@testable import Collector

final class ArchivePlaybackTests: XCTestCase {
  private struct Fixture: Decodable {
    struct Scenario: Decodable { let name: String, authorized: Bool }
    let start, end, body: String
    let frames, sample_rate, first, limit, line: Int
    let cases: [Scenario]
  }

  func testOnlySelectedFramesReachTheSilentPlayer() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/archive-playback.json").standardizedFileURL
    let sample = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    let id = "01J00000000000000000000001", grant = String(repeating: "a", count: 64)
    let line = try ArchivePlayback.Selection(["id": id, "revision": id, "line": sample.line, "grant": grant])
    let selected = sample.first..<sample.limit
    let input = (0..<sample.frames).map { i -> Float in
      selected.contains(i) ? Float((i % 701) - 350) / 500 : 0.95
    }
    let aac = try AudioCodec.encode(input)
    let recorded = WorkerLogic.trimPadding(try AudioCodec.decode(aac))
    let expected = WorkerLogic.wav(Array(recorded[selected]))
    func packet(_ token: String, _ first: Int, _ limit: Int, _ count: Int) throws -> Data {
      var data = try JSONSerialization.data(withJSONObject: [
        "codec": "aac", "grant": token, "first": first, "limit": limit, "count": count, "bytes": aac.count,
      ])
      data.append(10)
      data.append(aac)
      return data
    }
    for scenario in sample.cases {
      let token = scenario.name == "registered" ? grant : "withdrawn"
      let message = try packet(token, sample.first, sample.limit, sample.frames)
      if scenario.authorized {
        let slice = try ArchivePlayback.audio(message, for: line)
        XCTAssertEqual(slice, expected)
        XCTAssertEqual(slice.count, 44 + selected.count * 2)
        // Initializing the player validates the in-memory WAV. Never call play().
        let player = try AVAudioPlayer(data: slice)
        XCTAssertFalse(player.isPlaying)
        XCTAssertEqual(player.duration, Double(selected.count) / Double(sample.sample_rate), accuracy: 0.0001)
      } else {
        XCTAssertThrowsError(try ArchivePlayback.audio(message, for: line))
      }
    }
    XCTAssertThrowsError(try ArchivePlayback.audio(packet(grant, -1, sample.limit, sample.frames), for: line))
    XCTAssertThrowsError(try ArchivePlayback.audio(packet(grant, sample.first, sample.frames + 1, sample.frames), for: line))
    XCTAssertThrowsError(try ArchivePlayback.audio(packet(grant, sample.first, sample.limit, sample.frames * 2), for: line))
    XCTAssertThrowsError(try ArchivePlayback.audio(packet(grant, sample.first, sample.limit, sample.frames).dropLast(), for: line))
    XCTAssertThrowsError(try ArchivePlayback.Selection(["id": id, "revision": id, "line": 0, "grant": grant, "from": 0]))
  }

  func testRealCaptureThroughArchiveAndAnonymousPipesWithNoLocalOriginal() async throws {
    let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../..").standardizedFileURL
    let sample = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: repo.appendingPathComponent("schema/fixtures/archive-playback.json")))
    let manager = FileManager.default
    let lab = manager.temporaryDirectory.appendingPathComponent("ArchivePlaybackTest-" + UUID().uuidString)
    try manager.createDirectory(at: lab, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? manager.removeItem(at: lab) }
    let directory = lab.appendingPathComponent("library")
    try manager.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    let key = SymmetricKey(data: Data(repeating: 0xaa, count: 32))
    let token = directory.appendingPathComponent("token")
    try Data(String(repeating: "a", count: 64).utf8).write(to: token)
    try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: token.path)
    let store = try AudioStore(dataDirectory: directory, key: key)
    let start = try XCTUnwrap(AudioPolicy.date(sample.start)), end = try XCTUnwrap(AudioPolicy.date(sample.end))
    var meta = AudioMetadata(start: start)
    meta.t_start = sample.start
    meta.meeting_periods = []
    let segment = AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -20)
    let signal = (0..<sample.frames).map { Float(0.25 * sin(Double($0) * 0.18)) }
    try store.capture(signal, file: segment.file, meta: meta, start: start, end: end)
    meta.segments = [segment]
    meta.t_end = sample.end
    try meta.transition(to: .closed, at: end)
    try meta.transition(to: .done, at: end)
    let id = ULID.make()
    meta.recordSavedTranscript(id)
    try store.writeMetadata(meta)
    var line = TranscriptLine(segment: segment, local: "me", text: sample.body)
    line.clipFrames = sample.first..<sample.limit
    try store.saveSegmentLocators([line], for: meta, rootID: id)
    let proof = try store.segmentRegistration(for: meta).json()
    let sealed = try AES.GCM.seal(proof, using: key, authenticating: Data("test-only".utf8))
    try XCTUnwrap(sealed.combined).write(to: directory.appendingPathComponent("registration.enc"))
    let original = try store.readSegment(segment.file, meta: meta)
    let decoded = WorkerLogic.trimPadding(try AudioCodec.decode(original))
    let expected = WorkerLogic.wav(Array(decoded[sample.first..<sample.limit]))
    let empty = directory.appendingPathComponent("audio/" + sample.start.prefix(10) + "/" + meta.id)
    XCTAssertFalse(try manager.contentsOfDirectory(atPath: empty.path).isEmpty)
    let executable = directory.appendingPathComponent("synthetic-host")
    let program = """
    #!/bin/sh
    export RA_SECRET_BACKEND=sealed-file
    exec bun --no-install hub/test/archive-playback-native.ts "$@"
    """
    try Data(program.utf8).write(to: executable)
    try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: executable.path)
    let config = Config(dataDir: directory, repo: repo.path, bun: executable.path)
    let route = try config.hubRoute()
    let grants = try await ArchivePlayback.available([["id": id, "revision": id]], config, route)
    let selection = try XCTUnwrap(grants.first)
    let wav = try await ArchivePlayback.load(selection, config, route)
    XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent("packet.sha256")), Data(SHA256.hash(data: original)))
    // The system decoder can round a few samples one PCM16 unit differently
    // on another thread, even from the same AAC bytes. Check the exact packet
    // above, the WAV header and length, and every sample at its own offset.
    XCTAssertEqual(wav.prefix(44), expected.prefix(44))
    XCTAssertEqual(wav.count, expected.count)
    func value(_ data: Data, _ index: Int) -> Int {
      Int(Int16(bitPattern: UInt16(data[index]) | UInt16(data[index + 1]) << 8))
    }
    for index in stride(from: 44, to: min(wav.count, expected.count) - 1, by: 2) {
      if abs(value(wav, index) - value(expected, index)) > 1 {
        XCTFail("Different audio at frame \((index - 44) / 2)")
        break
      }
    }
    XCTAssertTrue(try manager.contentsOfDirectory(atPath: empty.path).isEmpty)

    // Stop must cancel a blocked fetch without reaching the audio device.
    try Data().write(to: directory.appendingPathComponent("defer"))
    let blocked = Task { try await ArchivePlayback.load(selection, config, route) }
    let waiting = directory.appendingPathComponent("waiting")
    for _ in 0..<500 where !manager.fileExists(atPath: waiting.path) { try await Task.sleep(for: .milliseconds(10)) }
    blocked.cancel()
    XCTAssertTrue(manager.fileExists(atPath: waiting.path))
    do { _ = try await blocked.value; XCTFail("Cancelled download returned audio") } catch {}
    try manager.removeItem(at: directory.appendingPathComponent("defer"))
    try Data().write(to: directory.appendingPathComponent("withdraw-after-read"))
    do { _ = try await ArchivePlayback.load(selection, config, route); XCTFail("Withdrawn grant reached playback") } catch {}
    XCTAssertTrue(manager.fileExists(atPath: directory.appendingPathComponent("withdrawn").path))
  }
}
