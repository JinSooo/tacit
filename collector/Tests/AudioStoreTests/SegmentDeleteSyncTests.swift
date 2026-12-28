import CollectorCore
import CryptoKit
import Foundation
import Testing
@testable import AudioStore

@Suite struct SegmentDeleteSyncTests {
  private struct Info: Decodable { let port: Int; let pk, hub: String }
  private typealias Message = [String:DeviceJSON]

  @Test func isolatedRecorder() async throws {
    guard let port = ProcessInfo.processInfo.environment["TACIT_CUT_TEST_PORT"].flatMap(Int.init) else { return }
    let lab = try SegmentDeleteMacTests.Recording()
    _ = try lab.prepared()
    let mapping = try lab.store.segmentMapping(for: lab.meta)
    let keys = Curve25519.KeyAgreement.PrivateKey(), viewerKey = Curve25519.KeyAgreement.PrivateKey()
    func handshake(_ name: String, _ body: [String:String]) async throws -> Data {
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/" + name)!)
      request.httpMethod = "POST"
      request.httpBody = try JSONEncoder().encode(body)
      return try await URLSession(configuration: .ephemeral).data(for: request).0
    }
    let reply = try await handshake("mac", [
      "pk": DeviceEnvelope.publicKeyBase64URL(keys.publicKey), "viewer": DeviceEnvelope.publicKeyBase64URL(viewerKey.publicKey),
      "root": mapping.originalRootID, "origin": mapping.originID, "manifest": mapping.fileVersion.base64EncodedString()
    ])
    let info = try JSONDecoder().decode(Info.self, from: reply)
    let device = "mac-abcdefgh", viewer = "mac-cdefghij"
    func client(_ id: String, _ key: Curve25519.KeyAgreement.PrivateKey) throws -> DeviceClient {
      try DeviceClient(hubPublicKeyBase64URL: info.pk, deviceID: id, keyStore: InMemoryDeviceKeyStore(privateKey: key),
                       transport: DirectDeviceTransport(origin: URL(string: "http://127.0.0.1:\(info.port)")!))
    }
    let recorder = try client(device, keys), reader = try client(viewer, viewerKey)
    func send(_ op: String, _ data: Message, viewing: Bool = false) async throws -> DeviceResponsePayload {
      var body = data
      body["role"] = .string(viewing ? "viewer" : "recorder")
      body["capability"] = .string("audio_cut_v1")
      body["v"] = .int(1)
      return try await (viewing ? reader : recorder).send(op: "audio.cut." + op, body: body)
    }
    func pull(_ viewing: Bool = false) async throws -> SegmentDeleteSync {
      try await send("pull", ["after":.int(0)], viewing: viewing).decodeBody(SegmentDeleteSync.self)
    }
    let cacheDir = lab.root.appendingPathComponent("viewer"), widget = lab.root.appendingPathComponent("widget")
    let provider = InMemoryProjectionCacheKeyProvider()
    let cache = try ProjectionCache(dataDirectory: cacheDir, widgetSnapshotURL: widget, keyProvider: provider)
    _ = try cache.applyChanges([.init(seq: 1, op: .upsert, kind: .now, id: "now", rev: 1,
                                      data: .string("薄荷蜜罐"))], epoch: 1, cursorSeq: 1)
    try Data("合成".utf8).write(to: widget)
    #expect(try cache.get(kind: .now, id: "now") != nil)
    let memory = RawReadMemoryCache()
    memory.set("search", data: Data("薄荷蜜罐".utf8))
    let outbox = try OutboxStore(dataDirectory: lab.root, key: lab.key)
    var old = Record(device: device, source: "mac.audio", kind: "span", start: lab.start,
                     context: nil, title: "合成", body: "薄荷蜜罐", capture: .init(method: "asr"))
    old.id = mapping.originalRootID
    _ = try outbox.append(old)
    let first = try await pull()
    let decision = try #require(first.decision)
    let task = try #require(decision.prepare.first)
    let plan = try decision.plan(hub: info.hub, device: device, mapping: mapping)
    let peer = SegmentDeleteMacTests.Peer()
    let prepared = try lab.store.prepareSegmentCut(plan, for: lab.meta, barriers: peer.hooks)
    let proof = SegmentDeleteSync.Entry.proof(try #require(prepared.manifestVersion))
    _ = try await send("progress", ["op":.string(plan.opID), "phase":.string("prepared"), "ticket":.string(task.ticket),
        "proofs":.array([.object(["root":.string(task.root),"manifest":.string(task.manifest),
                                  "generation":.int(Int64(mapping.generation)), "proof":.string(proof)])])])
    func report(_ page: SegmentDeleteSync.Entry, _ phase: String) async throws {
      _ = try await send("progress", ["op":.string(plan.opID),"seq":.int(page.seq),
        "receipt":.string(page.receipt),"phase":.string(phase)], viewing: page.role == "viewer")
    }
    // Keep the viewer online, independently of the disconnected recorder clients.
    let deadline = ContinuousClock.now.advanced(by: .seconds(40))
    var page = try await pull(true)
    try #require(page.entry == nil)
    _ = try await handshake("viewer-ready", [:])
    var retriedWithdrawal = false
    while page.entry == nil && ContinuousClock.now < deadline {
      try await Task.sleep(for: .milliseconds(50))
      do {
        page = try await pull(true)
      } catch DeviceClientError.operationError("audio.cut.pull", 409, _) where !retriedWithdrawal {
        // A read overlapping this single commit must discard its stale response.
        retriedWithdrawal = true
      }
    }
    let start = ContinuousClock.now
    let reset = try #require(page.entry)
    try #require(reset.reset == true && reset.target == viewer && reset.seq == 1 && reset.op == plan.opID)
    try await report(reset, "blocked")
    try reset.withdrawViewer(device: viewer, cache: cache, memory: memory, drain: {})
    memory.set("late-reply", data: Data("薄荷蜜罐".utf8))
    #expect(memory.count == 0)
    #expect(throws: (any Error).self) {
      try cache.applyChanges([], epoch: 1, cursorSeq: 2)
    }
    #expect(!FileManager.default.fileExists(atPath: widget.path))
    let reopened = try ProjectionCache(dataDirectory: cacheDir, widgetSnapshotURL: widget, keyProvider: provider)
    #expect(try reopened.get(kind: .now, id: "now") == nil)
    let elapsed = start.duration(to: .now)
    #expect(elapsed < .seconds(1))
    try await report(reset, "switched")
    try await report(reset, "cleaned")
    _ = try await handshake("resume-mac", [:])
    let committed = try await pull()
    let entry = try #require(committed.entry)
    let (final, refs) = try entry.commit(device: device, hub: info.hub, root: task.root, prepared: prepared)
    try #require(refs.count == 2 && entry.seq == 1)
    peer.replacements = refs
    try await report(entry, "blocked")
    // Deliberately lose the first completion; M must not record ACKED before a network reply.
    try entry.withdrawUploads(device: device, outbox: outbox)
    let restored = try OutboxStore(dataDirectory: lab.root, key: lab.key)
    #expect(restored.restore(limit: 1).records.isEmpty)
    peer.failAck = true
    let store = try lab.reopen()
    #expect(throws: SegmentDeleteMacTests.Failure.interrupt) {
      try store.resolveSegmentCut(prepared, decision: final, for: lab.meta, barriers: peer.hooks)
    }
    try await report(entry, "switched")
    try await report(entry, "cleaned")
    peer.failAck = false
    let done = try lab.reopen().resolveSegmentCut(prepared, decision: final, for: lab.meta, barriers: peer.hooks)
    #expect(done.phase == .acked)
    let check = try lab.reopen()
    #expect(throws: SegmentCutError.blocked) {
      try check.playbackRecording(reference: lab.meta.id, recordID: task.root, start: lab.meta.t_start,
                                  end: lab.start.addingTimeInterval(6))
    }
    let (_, generation) = try check.playbackRecording(reference: refs[0].sourceRef, recordID: refs[0].recordID,
                                                       start: lab.meta.t_start, end: lab.start.addingTimeInterval(2.4))
    #expect(generation == 1)
    for track in lab.meta.segments {
      let samples = try check.readSamples(track.file, meta: lab.meta)
      #expect(samples.count == 96000 && samples[38400..<57600].allSatisfy { $0.bitPattern == 0 })
      #expect(try !lab.disk.exists(lab.disk.directory.appendingPathComponent(track.file)))
    }
    print("SegmentDeleteSync Swift recorder seq=1 acked; viewer seq=1 cache+widget removed in", elapsed)
  }
}
