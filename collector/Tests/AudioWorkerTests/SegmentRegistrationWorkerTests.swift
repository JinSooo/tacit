#if SEGMENT_DELETE_PREVIEW
import AudioStore
import CollectorCore
import CryptoKit
@testable import AudioAnalysis
import Foundation
import Testing
@testable import ra_audio_worker

/// Registration after an accepted transcript: retried, never blocking, no content in logs.
@Suite struct SegmentRegistrationWorkerTests {
  final class RegisterHub: HubTransport {
    var bodies: [[String: Any]] = []
    var paths: [String] = []
    var fail: Error?
    func request(_ path: String, body: Data?) async throws -> Data {
      paths.append(path)
      if let fail { throw fail }
      bodies.append(try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any] ?? [:])
      return Data(#"{"registered":true}"#.utf8)
    }
  }

  struct Lab {
    let root: URL
    let store: AudioStore
    let meta: AudioMetadata
    init(index: Bool = true, offset: TimeInterval = 0) throws {
      root = FileManager.default.temporaryDirectory.appendingPathComponent("segment-register-" + UUID().uuidString)
      store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
      let start = Date(timeIntervalSince1970: 1_800_000_000 + offset), end = start.addingTimeInterval(6)
      var meta = AudioMetadata(start: start)
      meta.meeting_periods = []
      let samples = (0..<96000).map { Float(0.25 * sin(Double($0) * 0.18)) }
      try store.capture(samples, file: "mic-0001.enc", meta: meta, start: start, end: end)
      meta.segments.append(.init(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -13))
      meta.t_end = LocalTime.iso(end)
      try meta.transition(to: .closed, at: end)
      try meta.transition(to: .done, at: end)
      meta.recordSavedTranscript(ULID.make())
      try store.writeMetadata(meta)
      if index {
        let lines = [0..<38400, 38400..<96000].map { range -> TranscriptLine in
          var line = TranscriptLine(segment: meta.segments[0], local: "", text: "合成")
          line.clipFrames = range
          return line
        }
        try store.saveSegmentLocators(lines, for: meta, rootID: meta.saved_transcript_id!)
      }
      self.meta = meta
    }
    func worker(_ hub: RegisterHub) -> Worker { Worker(store: store, hub: hub, device: "mac-test") { FakeModels() } }
  }

  @Test func fractionalBlockEndSurvivesWholeSecondMetadata() async throws {
    let lab = try Lab(offset: 0.12500025), hub = RegisterHub()
    defer { try? FileManager.default.removeItem(at: lab.root) }
    #expect(lab.meta.t_end == LocalTime.iso(Date(timeIntervalSince1970: 1_800_000_006)))
    #expect(await lab.worker(hub).registerSegmentCut(lab.meta) == .registered)
    let body = try #require(hub.bodies.first)
    #expect(body["span"] as? [Int] == [0, 6_125_001])
    let lines = try #require(body["lines"] as? [[String: Any]])
    #expect(lines.last?["span"] as? [Int] == [2_525_001, 6_125_001])
  }

  @Test func missingClockLogsOnlyCategoryAndStopsRetrying() async throws {
    let lab = try Lab(), hub = RegisterHub()
    defer { try? FileManager.default.removeItem(at: lab.root) }
    let dir = try lab.store.directory(for: lab.meta)
    try FileManager.default.removeItem(at: dir.appendingPathComponent("mic-0001.enc.timing"))
    var log: [String] = []
    let worker = lab.worker(hub)
    #expect(await worker.registerSegmentCut(lab.meta, log: { log.append($0) }) == .rejected)
    #expect(await worker.registerSegmentCut(lab.meta, log: { log.append($0) }) == .skipped)
    #expect(log == ["segment registration rejected: needs_review"])
    #expect(hub.paths.isEmpty)
  }

  @Test func acceptedRootIsRegisteredOnceThroughTheTransport() async throws {
    let lab = try Lab(), hub = RegisterHub()
    defer { try? FileManager.default.removeItem(at: lab.root) }
    #expect(await lab.worker(hub).registerSegmentCut(lab.meta) == .registered)
    #expect(hub.paths == ["/v1/audio/cut/register"])
    let body = try #require(hub.bodies.first)
    #expect(body["origin"] as? String == lab.meta.id && body["root"] as? String == lab.meta.saved_transcript_id)
    #expect(body["device"] == nil && body["owner"] == nil && body["operation_context"] == nil)
    #expect(await lab.worker(hub).registerSegmentCut(lab.meta) == .skipped)
    #expect(hub.paths.count == 1)
  }

  @Test func transientFailuresRetryAndFinalRefusalsStop() async throws {
    let lab = try Lab(), hub = RegisterHub()
    defer { try? FileManager.default.removeItem(at: lab.root) }
    for transient in [WorkerError.pendingDelivery, AudioRequestRefused(status: 503), AudioRequestRefused(status: 401)] as [Error] {
      hub.fail = transient
      #expect(await lab.worker(hub).registerSegmentCut(lab.meta) == .retry)
      #expect(lab.store.segmentRegistrationPending(lab.meta))
    }
    hub.fail = AudioRequestRefused(status: 409)
    #expect(await lab.worker(hub).registerSegmentCut(lab.meta) == .rejected)
    #expect(!lab.store.segmentRegistrationPending(lab.meta))
  }

  @Test func pendingSweepStopsAtTheFirstUnreachableHub() async throws {
    let lab = try Lab(), hub = RegisterHub()
    defer { try? FileManager.default.removeItem(at: lab.root) }
    hub.fail = WorkerError.pendingDelivery
    await lab.worker(hub).registerPendingSegmentCuts()
    #expect(hub.paths.count == 1 && lab.store.segmentRegistrationPending(lab.meta))
    hub.fail = nil
    await lab.worker(hub).registerPendingSegmentCuts()
    #expect(hub.bodies.count == 1 && !lab.store.segmentRegistrationPending(lab.meta))
  }

  @Test func recordingsWithoutLineProofsAreNotSent() async throws {
    let lab = try Lab(index: false), hub = RegisterHub()
    defer { try? FileManager.default.removeItem(at: lab.root) }
    #expect(await lab.worker(hub).registerSegmentCut(lab.meta) == .skipped)
    #expect(hub.paths.isEmpty)
  }

  /// Remote and local Macs with a device link reach the hub through the host proxy.
  @Test func hostProxyForwardsTheRegistrationUnchanged() throws {
    let lab = try Lab()
    defer { try? FileManager.default.removeItem(at: lab.root) }
    let body = try lab.store.segmentRegistration(for: lab.meta).json()
    let (op, fields) = try AudioProxy.translateHTTPPath("/v1/audio/cut/register", body: body)
    #expect(op == "audio.cut.register")
    #expect(try AudioProxy.sanitizeBody(op: op, body: fields, deviceID: "mac-test") == fields)
    var extra = fields
    extra["owner"] = .string("mac-other")
    #expect(throws: StdioChannelError.invalidRequest) { try AudioProxy.sanitizeBody(op: op, body: extra, deviceID: "mac-test") }
  }
}
#endif
