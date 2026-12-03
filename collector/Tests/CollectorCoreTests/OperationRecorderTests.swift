import CryptoKit
import Foundation
import Testing
@testable import CollectorCore

@Suite struct OperationRecorderTests {
  @Test func captureObservationsUseIndependentResultsAndBindingPrivateReferences() async throws {
    let root = try directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let key = SymmetricKey(size: .bits256)
    let first = try recorder(root, key: key)
    let second = try recorder(root, key: key, identity: "replacement-hub")
    let now = Date(timeIntervalSince1970: (Date().timeIntervalSince1970 * 1_000).rounded(.down) / 1_000)
    let privateID = "ext-synthetic-private-name-and-path"
    let extensions: [CaptureStateObservation] = [
      .source(.extensionSource(privateID), enabled: false),
      .permission(.extensionSource(privateID), .notRequired),
      .source(.extensionSource("ext-another-fixture"), enabled: true),
    ]
    first.recordCaptureState([.pause(true)] + extensions, at: now)

    let page = try #require(await first.batch())
    let wire = try JSONEncoder().encode(page)
    let events = try #require(try encoded(page)["events"]?.arrayValue).compactMap(\.objectValue)
    try #require(events.count == 4)
    let keys = events.compactMap { $0["trace_key"]?.stringValue }
    #expect(Set(keys).count == 4 && keys.allSatisfy(OperationRecorder.isID))
    for event in events {
      #expect(event["operation"] == .string("capture.state"))
      #expect(event["seq"] == .int(1))
      #expect(event["phase"] == .string("result"))
      #expect(event["outcome"] == .string("succeeded"))
      #expect(event["at_ms"] == .int(Int64(now.timeIntervalSince1970 * 1_000)))
    }
    let attrs = events.compactMap { $0["attrs"]?.objectValue }
    try #require(attrs.count == 4)
    #expect(attrs[0] == ["control": .string("pause"), "target": .string("collector"), "value": .string("paused")])
    let ref = try #require(attrs[1]["source_ref"]?.stringValue)
    #expect(OperationRecorder.isID(ref))
    #expect(attrs[1] == ["control": .string("source"), "target": .string("extension"),
                         "value": .string("disabled"), "source_ref": .string(ref)])
    #expect(attrs[2] == ["control": .string("permission"), "target": .string("extension"),
                         "value": .string("not_required"), "source_ref": .string(ref)])
    #expect(attrs[3]["source_ref"] != .string(ref))
    #expect(wire.range(of: Data(privateID.utf8)) == nil)
    let ciphertext = try Data(contentsOf: root.appendingPathComponent("operation-outbox-\(first.scope).enc"))
    #expect(ciphertext.range(of: Data(ref.utf8)) == nil)

    second.recordCaptureState(extensions, at: now)
    let otherPage = try #require(await second.batch())
    let otherEvents = try #require(try encoded(otherPage)["events"]?.arrayValue)
    #expect(otherEvents.count == 3)
    #expect(otherEvents.first?.objectValue?["attrs"]?.objectValue?["source_ref"] != .string(ref))
    let retry = try #require(await first.batch())
    #expect(try encoded(retry) == encoded(page))
    #expect(page.matches(Data(#"{"accepted":4,"gaps":0}"#.utf8)))
    await first.acknowledge(page)
    #expect(await first.batch()?.isEmpty == true)

    // Later observations derive the same reference with no stored plugin identity.
    let reopened = try recorder(root, key: key)
    reopened.recordCaptureState([.source(.extensionSource(privateID), enabled: true)], at: now)
    let newPage = try #require(await reopened.batch())
    let change = try #require(try encoded(newPage)["events"]?.arrayValue?.first?.objectValue)
    #expect(change["attrs"]?.objectValue?["source_ref"] == .string(ref))
  }

  @Test func captureBaselineRefreshesAfterADayAndRetriesAfterAStorageFailure() async throws {
    let root = try directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let healthy = try recorder(root, key: SymmetricKey(size: .bits256))
    let unavailable = try #require(OperationRecorder(directory: root, scope: healthy.scope) { nil })
    let now = Date()
    let first = now.addingTimeInterval(-86_400)
    unavailable.recordCaptureState([.pause(false)], at: first)
    healthy.recordCaptureState([.pause(false)], at: first.addingTimeInterval(-1))
    healthy.recordCaptureState([.pause(false)], at: now.addingTimeInterval(-2))
    healthy.recordCaptureState([.pause(false)], at: now)
    let page = try #require(await healthy.batch())
    let envelope = try encoded(page)
    #expect(envelope["events"]?.arrayValue?.count == 2)
    #expect(envelope["gaps"]?.arrayValue?.first?.objectValue?["dropped"] == .int(1))
  }

  @Test func storageUnavailableIsReportedAfterTheNextSuccessfulOpen() async throws {
    let root = try directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let healthy = try recorder(root, key: SymmetricKey(size: .bits256))
    let unavailable = try #require(OperationRecorder(directory: root, scope: healthy.scope) { nil })
    unavailable.trace(.upload).queued()
    await unavailable.drain()
    let batch = try #require(await healthy.batch())
    let gaps = try #require(try encoded(batch)["gaps"]?.arrayValue)
    #expect(gaps.count == 1)
    #expect(gaps.first?.objectValue?["dropped"] == .int(1))
    await healthy.acknowledge(batch)
    #expect(await healthy.batch()?.isEmpty == true)
  }

  @Test func anExpiredFrozenPageAndAnInactiveBindingAreRemoved() async throws {
    let root = try directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let recorder = try recorder(root, key: SymmetricKey(size: .bits256))
    recorder.trace(.plugin).queued()
    let page = try #require(await recorder.batch())
    #expect(!page.isEmpty)
    let later = Date().addingTimeInterval(31 * 86_400)
    #expect(await recorder.batch(at: later)?.isEmpty == true)
    let file = root.appendingPathComponent("operation-outbox-\(recorder.scope).enc")
    OperationRecorder.removeExpiredFiles(in: root, at: later)
    #expect(!FileManager.default.fileExists(atPath: file.path))
  }

  @Test func restartKeepsAttemptSequenceAndRetriesTheSameFrozenBatch() async throws {
    let root = try directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let key = SymmetricKey(size: .bits256)
    let first = try recorder(root, key: key)
    let anchor = "synthetic-history-id-never-written"
    let trace = first.trace(.upload, subject: anchor)
    trace.queued()
    _ = await trace.attempt(.init(status: .sending, recordCount: 1))
    let initialBatch = try #require(await first.batch())
    let initial = try encoded(initialBatch)
    let events = try #require(initial["events"]?.arrayValue)
    #expect(events.compactMap { $0.objectValue?["phase"]?.stringValue } == ["intent", "accepted", "attempt"])
    let traceKey = try #require(events.first?.objectValue?["trace_key"]?.stringValue)

    let reopened = try recorder(root, key: key)
    let continued = reopened.trace(.upload, subject: anchor)
    _ = await continued.attempt()
    continued.record(.result, .succeeded, .init(status: .acknowledged, duplicates: 1))
    continued.record(.error, .running, .init(code: .network))

    let retry = try #require(await reopened.batch())
    #expect(try encoded(retry) == initial)
    #expect(!retry.matches(Data(#"{"accepted":2,"gaps":0}"#.utf8)))
    #expect(retry.matches(Data(#"{"accepted":3,"gaps":0}"#.utf8)))
    await reopened.acknowledge(retry)
    let rest = try #require(await reopened.batch())
    let later = try #require(encoded(rest)["events"]?.arrayValue)
    #expect(later.count == 2)
    #expect(later.compactMap { $0.objectValue?["trace_key"]?.stringValue } == [traceKey, traceKey])
    #expect(later.compactMap { $0.objectValue?["seq"] } == [.int(4), .int(5)])
    #expect(later.last?.objectValue?["phase"] == .string("result"))

    let file = root.appendingPathComponent("operation-outbox-\(first.scope).enc")
    let ciphertext = try Data(contentsOf: file)
    #expect(ciphertext.range(of: Data(anchor.utf8)) == nil)
    #expect(ciphertext.range(of: Data(traceKey.utf8)) == nil)
    #expect(ciphertext.range(of: Data("sync.upload".utf8)) == nil)
    let replacement = try recorder(root, key: key, identity: "different-hub")
    #expect(await replacement.batch()?.isEmpty == true)
    let wrongKey = try recorder(root, key: SymmetricKey(size: .bits256))
    #expect(await wrongKey.batch() == nil)
  }

  @Test func overflowKeepsTheInFlightPageAndReportsLoss() async throws {
    let root = try directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let recorder = try recorder(root, key: SymmetricKey(size: .bits256))
    let trace = recorder.trace(.plugin)
    for _ in 0..<70 { trace.record(.state, .running, .init(status: .processing)) }
    let first = try #require(await recorder.batch())
    #expect(try encoded(first)["events"]?.arrayValue?.count == 64)
    for _ in 0..<455 { trace.record(.state, .running, .init(status: .processing)) }
    let repeatPage = try #require(await recorder.batch())
    #expect(try encoded(repeatPage) == encoded(first))
    await recorder.acknowledge(first)
    let next = try #require(await recorder.batch())
    let gap = try #require(encoded(next)["gaps"]?.arrayValue?.first?.objectValue)
    #expect(gap["dropped"] == .int(15))
    #expect(gap["id"]?.stringValue?.count == 32)
  }

  @Test func audioProxyAcceptsOnlyAWellFormedAudioContextAndKeepsRecoveryFlag() throws {
    let context: DeviceJSON = .object(["trace_key": .string(String(repeating: "a", count: 32)),
                                       "operation": .string("audio.transcribe"), "seq": .int(3)])
    let record: DeviceJSON = .object(["source": .string("mac.audio"), "device": .string("mac-test")])
    let request: [String: DeviceJSON] = ["records": .array([record]), "operation_context": context,
                                         "verify_audio_duplicate": .bool(true)]
    let clean = try AudioProxy.sanitizeBody(op: "ingest", body: request, deviceID: "mac-fixture")
    #expect(clean["operation_context"] == context)
    #expect(clean["verify_audio_duplicate"] == .bool(true))
    #expect(clean["records"]?.arrayValue?.first?.objectValue?["device"] == .string("mac-fixture"))
    let forged: DeviceJSON = .object(["trace_key": .string("synthetic path"), "operation": .string("plugin.run"), "seq": .int(1)])
    #expect(try AudioProxy.sanitizeBody(op: "audio.embeddings", body: ["operation_context": forged],
                                      deviceID: "mac-fixture")["operation_context"] == nil)
    #expect(throws: StdioChannelError.unsupportedOp) {
      try AudioProxy.sanitizeBody(op: "operations.publish", body: [:], deviceID: "mac-fixture")
    }
  }

  private func directory() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("operations-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    return root
  }

  private func recorder(_ root: URL, key: SymmetricKey, identity: String = "synthetic-hub") throws -> OperationRecorder {
    let scope = OperationRecorder.scope(route: .local, device: "mac-demo", identity: identity)
    return try #require(OperationRecorder(directory: root, scope: scope) { key })
  }

  private func encoded(_ batch: OperationRecorder.Batch) throws -> [String: DeviceJSON] {
    try JSONDecoder().decode([String: DeviceJSON].self, from: JSONEncoder().encode(batch))
  }
}
