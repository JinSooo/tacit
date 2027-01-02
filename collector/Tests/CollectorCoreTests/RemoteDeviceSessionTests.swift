import CryptoKit
import Foundation
import os
import Testing
@testable import CollectorCore

private final class RelayTestState: @unchecked Sendable {
  private let lock = NSLock()
  private var values: [String: Data] = [:]
  private var instant = Date()
  private var reads = 0
  var readCount: Int { lock.withLock { reads } }
  var keys: RemoteDeviceLink.Keys {
    .init(read: { key in self.lock.withLock { self.reads += 1; return self.values[key] } },
          create: { key, value in self.lock.withLock { self.values[key] = value } },
          remove: { key in self.lock.withLock { self.values[key] = nil } })
  }
  var now: Date { lock.withLock { instant } }
  func setNow(_ date: Date) { lock.withLock { instant = date } }
  func advance(_ seconds: TimeInterval) { lock.withLock { instant.addTimeInterval(seconds) } }
}

private final class RelayBackoffURLProtocol: URLProtocol, @unchecked Sendable {
  struct Reply {
    let status: Int
    let retryAfter: String?
    let body: Data

    init(status: Int = 200, retryAfter: String? = nil, body: Data = Data(#"{"messages":[]}"#.utf8)) {
      self.status = status
      self.retryAfter = retryAfter
      self.body = body
    }
  }

  struct State {
    var reply = Reply()
    var pending: [Reply] = []
    var requests: [URLRequest] = []
  }

  static let state = OSAllocatedUnfairLock(initialState: State())

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let reply = Self.state.withLock {
      $0.requests.append(request)
      return $0.pending.isEmpty ? $0.reply : $0.pending.removeFirst()
    }
    let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: nil,
                                   headerFields: reply.retryAfter.map { ["Retry-After": $0] })!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: reply.body)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

private actor RelayBox: RelayMailboxClient {
  var sent: [(String, Data)] = []
  var down: [(String, Data)] = []
  var deleted: [String] = []
  var downloaded: [String] = []
  private var suspendGetID: String?
  private var suspendedGet: CheckedContinuation<Void, Never>?
  var nextError: RelayMailboxError?
  private var suspendedPut: CheckedContinuation<Void, Never>?
  private var suspendPut = false

  func failNext(_ error: RelayMailboxError) { nextError = error }
  func deliver(id: String, wire: Data) { down.append((id, wire)) }
  func listDownMessages(after: String?, limit: Int) -> (messages: [RelayMessageMeta], next: String?) {
    (down.map { .init(id: $0.0, size: $0.1.count) }, nil)
  }
  func getDownMessage(id: String) async throws -> Data {
    downloaded.append(id)
    if id == suspendGetID {
      suspendGetID = nil
      await withCheckedContinuation { suspendedGet = $0 }
    }
    guard let data = down.first(where: { $0.0 == id })?.1 else { throw RelayMailboxError.notFound }
    return data
  }
  func deleteDownMessage(id: String) {
    deleted.append(id)
    down.removeAll { $0.0 == id }
  }
  func pauseGet(_ id: String) { suspendGetID = id }
  func resumeGet() {
    suspendedGet?.resume()
    suspendedGet = nil
    suspendGetID = nil
  }
  func suspendNextPut() { suspendPut = true }
  func resumePut() {
    suspendedPut?.resume()
    suspendedPut = nil
  }
  func putUpMessage(id: String, data: Data) async throws {
    sent.append((id, data))
    if suspendPut {
      suspendPut = false
      await withCheckedContinuation { suspendedPut = $0 }
    }
    if let nextError {
      self.nextError = nil
      throw nextError
    }
  }
}

private struct RelayTestDirect: DeviceTransport {
  let maxEnvelopeBytes = DeviceProtocol.maxEnvelopeBytes
  let perform: @Sendable (SealedDeviceRequest) throws -> DeviceTransportResponse
  func send(_ request: SealedDeviceRequest) async throws -> DeviceTransportResponse { try perform(request) }
}

private struct RelayFixture {
  let directory: URL
  let hub = Curve25519.KeyAgreement.PrivateKey()
  let device = Curve25519.KeyAgreement.PrivateKey()
  let state = RelayTestState()
  let firstBox = RelayBox()
  let secondBox = RelayBox()
  let first: DeviceRelayConfig
  let second: DeviceRelayConfig
  let access: RemoteDeviceAccess
  let route: HubBinding.Route
  let link: RemoteDeviceLink
  let outbox: URL

  init(addresses: [URL] = [], writeGate: RemoteSwitchWriteGate? = nil) throws {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-relay-" + UUID().uuidString)
    first = try Self.config()
    second = try Self.config()
    let remote = try HubBinding.Remote(hubID: DeviceProtocol.hubID(for: hub.publicKey),
      hubPublicKey: DeviceEnvelope.publicKeyBase64URL(hub.publicKey))
    let parent = directory.appendingPathComponent(remote.dir, isDirectory: true)
    link = try RemoteDeviceLink(identity: remote, deviceID: "mac-abcd2345", addresses: addresses)
    let preparing = HubBinding(generation: 0, target: .remote, phase: .preparing, remote: remote)
    let committed = HubBinding(generation: 1, target: .remote, phase: .committed, remote: remote)
    route = committed.route
    outbox = directory.appendingPathComponent("outbox-1-\(remote.hub_id)/outbox", isDirectory: true)
    try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: outbox, withIntermediateDirectories: true)
    try preparing.write(to: directory, replacing: .legacyLocal)
    try committed.write(to: directory, replacing: preparing)
    try BindingFile.write(JSONEncoder().encode(link), named: LocalDeviceLink.File.collector.rawValue, in: parent)
    try BindingFile.write(JSONEncoder().encode(RemoteDeviceLink.Relay(first)), named: "relay.json", in: parent)
    try state.keys.create(RemoteDeviceLink.Keys.account(.mac, hubID: remote.hub_id), device.rawRepresentation)
    try state.keys.create(RemoteDeviceLink.Relay.account(deviceID: link.device_id), Data(first.token.utf8))
    access = RemoteDeviceAccess(dataDirectory: directory, keys: state.keys, writeGate: writeGate)
  }

  private static func config() throws -> DeviceRelayConfig {
    try .init(url: "http://127.0.0.1:48669", space: DeviceEnvelope.randomNonce(),
              up: DeviceEnvelope.randomNonce(), down: DeviceEnvelope.randomNonce(),
              token: DeviceEnvelope.randomNonce() + DeviceEnvelope.randomNonce())
  }

  func session(limit: Int = 1_048_576, http: URLSession? = nil, direct: @escaping RemoteDeviceAccess.TransportFactory = { _ in
    throw RemoteDeviceSession.Failure.unavailable
  }) throws -> RemoteDeviceSession {
    let firstSpace = first.space
    let firstBox = firstBox
    let secondBox = secondBox
    return try RemoteDeviceSession(access: access, route: route, link: link,
      revision: access.credentialRevision(for: route), transport: direct,
      mailboxServices: .init(open: { config, rateLimit in
        if let http { return HTTPRelayMailboxClient(config: config, session: http, rateLimit: rateLimit) }
        return config.space == firstSpace ? firstBox : secondBox
      }, limit: { config, rateLimit in
        if let http {
          return try await HTTPRelayMailboxClient(config: config, session: http, rateLimit: rateLimit).messageByteLimit()
        }
        return limit
      }, automatic: false), clock: { [state] in state.now })
  }

  func record(_ body: String = "synthetic relay data") throws -> Record {
    let record = Record(device: "mac", source: "mac.screen", kind: "event", start: state.now,
                        context: nil, title: "Fixture", body: body, capture: .init(method: "ax"))
    // The relay stage observes the queue's durable file identity. The real
    // encrypted OutboxStore is exercised by the process test.
    try Data([0]).write(to: outbox.appendingPathComponent(record.id + ".enc"))
    return record
  }

  func wire(_ plaintext: [String: DeviceJSON], id: String) throws -> Data {
    let envelope = try DeviceEnvelope.sealResponsePlaintext(JSONEncoder().encode(plaintext), requestNonce: id,
      senderPrivateKey: hub, recipientPublicKey: device.publicKey)
    return try JSONEncoder().encode(envelope)
  }

  func reply(_ id: String, accepted: Int) throws -> Data {
    try wire(["status": .int(200), "body": .object([
      "accepted": .int(Int64(accepted)), "duplicates": .int(0), "rejected": .array([]),
    ])], id: id)
  }

  func remove() { try? FileManager.default.removeItem(at: directory) }
}

private func enqueueCapture(_ records: [Record], session: RemoteDeviceSession) async throws {
  do {
    _ = try await session.sendCapture(records)
    Issue.record("Relay PUT is not a delivery receipt")
  } catch RemoteDeviceSession.Failure.awaitingReceipt {}
}

@Test func sharedRelayReusesCiphertextAfterLostPutAndDoesNotDeleteIncompleteReceipt() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let record = try f.record()
  let first = try f.session()
  let key = SymmetricKey(size: .bits256)
  let scope = OperationRecorder.scope(route: f.route, device: f.link.device_id, identity: f.link.hub_pk)
  let diagnostics = try #require(OperationRecorder(directory: f.directory, scope: scope, attemptWaitMilliseconds: 10_000) { key })
  await first.setCaptureRecorder(diagnostics)
  try await enqueueCapture([record], session: first)
  await f.firstBox.failNext(.transportError("dropped response"))
  await first.runPump()
  let attempt = try #require(await f.firstBox.sent.first)
  let envelope = try JSONDecoder().decode(DeviceRequestEnvelope.self, from: attempt.1)
  let body = try DeviceEnvelope.openRequestEnvelope(envelope, recipientPrivateKey: f.hub, senderPublicKey: f.device.publicKey)
  let request = try JSONDecoder().decode([String: DeviceJSON].self, from: body)
  let context = try #require(request["body"]?.objectValue?["operation_context"]?.objectValue)
  #expect(context["operation"] == .string("sync.upload"))
  let recovered = try f.session()
  let reopened = try #require(OperationRecorder(directory: f.directory, scope: scope, attemptWaitMilliseconds: 10_000) { key })
  await recovered.setCaptureRecorder(reopened)
  await recovered.runPump()
  let submissions = await f.firstBox.sent
  #expect(submissions.count == 2)
  #expect(submissions.last?.0 == attempt.0)
  #expect(submissions.last?.1 == attempt.1)
  let batch = try #require(await reopened.batch())
  let trace = try JSONDecoder().decode([String: DeviceJSON].self, from: JSONEncoder().encode(batch))
  let events = try #require(trace["events"]?.arrayValue)
  #expect(events.allSatisfy { $0.objectValue?["trace_key"] == context["trace_key"] })
  #expect(events.last?.objectValue?["attrs"]?.objectValue?["status"] == .string("requeued"))

  await f.firstBox.deliver(id: attempt.0, wire: try f.reply(attempt.0, accepted: 0))
  await recovered.runPump()
  #expect(try await recovered.completedCapture() == nil)
  #expect(await f.firstBox.deleted.isEmpty)
  await f.firstBox.deleteDownMessage(id: attempt.0)
  let earlyID = try DeviceEnvelope.randomNonce()
  let unknownID = try DeviceEnvelope.randomNonce()
  await f.firstBox.deliver(id: earlyID, wire: try f.reply(earlyID, accepted: 1))
  await f.firstBox.deliver(id: unknownID, wire: try f.wire(["kind": .string("future.event")], id: unknownID))
  await f.firstBox.deliver(id: attempt.0, wire: try f.reply(attempt.0, accepted: 1))
  await recovered.runPump()
  let delivered = try #require(try await recovered.completedCapture())
  #expect(delivered.ids == [record.id])
  #expect(await f.firstBox.deleted == [attempt.0]) // only the fixture removed the invalid response
  try await recovered.confirmCapture(nonce: attempt.0)
  await recovered.runPump()
  #expect(await f.firstBox.deleted == [attempt.0, attempt.0])
  await f.firstBox.deliver(id: attempt.0, wire: try f.reply(attempt.0, accepted: 1))
  await recovered.runPump()
  #expect(await f.firstBox.deleted == [attempt.0, attempt.0, attempt.0])
  #expect(try await recovered.completedCapture() == nil)
}

@Test func sharedRelayRetiresOldBoxAndSettlesItsReceipt() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let record = try f.record()
  try await enqueueCapture([record], session: session)
  await session.runPump()
  let nonce = try #require(await f.firstBox.sent.first?.0)
  let change = try DeviceEnvelope.randomNonce()
  let config = try JSONDecoder().decode(DeviceJSON.self, from: JSONEncoder().encode(f.second))
  await f.firstBox.deliver(id: change, wire: try f.wire(["kind": .string("relay.moved"), "relay": config], id: change))
  await session.runPump()
  #expect(try await session.selectedEndpoint() == .relay(f.second))
  let restarted = try f.session()
  try await enqueueCapture([try f.record("new space")], session: restarted)
  await restarted.runPump()
  #expect(await f.secondBox.sent.count == 1)
  await f.firstBox.deliver(id: nonce, wire: try f.reply(nonce, accepted: 1))
  await restarted.runPump()
  #expect(try await restarted.completedCapture()?.ids == [record.id])
  try await restarted.confirmCapture(nonce: nonce)
  await restarted.runPump()
  #expect(await f.firstBox.deleted.contains(nonce))
}

@Test func sharedRelaySkipsOversizedCaptureAndDoesNotRestoreEvictedCiphertext() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session(limit: 2048)
  let big = try f.record(String(repeating: "z", count: 5000))
  let small = try f.record()
  try await enqueueCapture([big, small], session: session)
  await session.runPump()
  #expect(try await session.reservedCaptureIDs() == [small.id])
  #expect(await f.firstBox.sent.count == 1)
  try FileManager.default.removeItem(at: f.outbox.appendingPathComponent(small.id + ".enc"))
  f.state.advance(86_401)
  await session.runPump()
  #expect(try await session.unknownCaptureOutcomes() == 1)
  #expect(await f.firstBox.sent.count == 1)
  #expect(FileManager.default.fileExists(atPath: f.outbox.appendingPathComponent(big.id + ".enc").path))
}

@Test func rateLimitRecordsInFlight429AfterSuccessResetsExpiredCooldown() throws {
  let state = RelayTestState()
  let space = "fixture"
  let limit = RelayMailboxRateLimit(clock: { state.now })
  limit.afterResponse(space, previous: nil, status: 429, retryAfter: nil, publicHello: false)
  state.advance(60)

  let first = try #require(try limit.beforeRequest(space))
  let second = try #require(try limit.beforeRequest(space))
  let third = try #require(try limit.beforeRequest(space))
  let fourth = try #require(try limit.beforeRequest(space))
  limit.afterResponse(space, previous: first, status: 200, retryAfter: nil, publicHello: false)
  limit.afterResponse(space, previous: second, status: 429, retryAfter: nil, publicHello: false)

  state.advance(30)
  limit.afterResponse(space, previous: third, status: 200, retryAfter: nil, publicHello: false)
  limit.afterResponse(space, previous: fourth, status: 429, retryAfter: "7200", publicHello: false)
  #expect(throws: RelayMailboxError.rateLimited(status: 429)) { try limit.beforeRequest(space) }
  state.advance(30)
  #expect(try limit.beforeRequest(space)?.delay == 60)
}

@Suite(.serialized)
private struct RelayHTTPBackoffTests {
  private let server = RelayBackoffURLProtocol.state
  private let hello = Data(#"{"tacit_relay":1,"limits":{"message_bytes":1048576}}"#.utf8)

  private func makeSession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [RelayBackoffURLProtocol.self]
    return URLSession(configuration: config)
  }

  @Test func sharedRelayBackoffUsesContractFixtures() async throws {
    struct Sample: Decodable {
      struct Response: Decodable {
        let status: Int
        let retryAfter: String?
        let pauseSeconds: TimeInterval
      }
      let name: String
      let now: Date
      let responses: [Response]
    }

    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/relay-backoff.json")
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    let samples = try decoder.decode([Sample].self, from: Data(contentsOf: file))
    let http = makeSession()
    defer { http.invalidateAndCancel() }

    for sample in samples {
      let fixture = try RelayFixture()
      defer { fixture.remove() }
      fixture.state.setNow(sample.now)
      let session = try fixture.session(http: http)
      server.withLock { $0 = .init() }

      for (index, response) in sample.responses.enumerated() {
        server.withLock { $0.reply = .init(status: response.status, retryAfter: response.retryAfter) }
        await session.runPump()
        #expect(server.withLock { $0.requests.count } == index + 1, "\(sample.name) response \(index)")

        if response.pauseSeconds > 0 {
          let end = fixture.state.now.addingTimeInterval(response.pauseSeconds)
          fixture.state.setNow(end.addingTimeInterval(-0.001))
          await session.runPump()
          #expect(server.withLock { $0.requests.count } == index + 1, "\(sample.name) cooldown \(index)")
          fixture.state.setNow(end)
        }
      }
      server.withLock { $0.reply = .init(status: 200, retryAfter: nil) }
      await session.runPump()
      #expect(server.withLock { $0.requests.count } == sample.responses.count + 1, "\(sample.name) final response")
    }
  }

  @Test func mailboxesShareCooldownOnlyWithinTheirSpace() async throws {
    let fixture = try RelayFixture()
    defer { fixture.remove() }
    let http = makeSession()
    defer { http.invalidateAndCancel() }
    let limit = RelayMailboxRateLimit(clock: { fixture.state.now })
    let sibling = try DeviceRelayConfig(url: fixture.first.url, space: fixture.first.space,
      up: fixture.second.up, down: fixture.second.down, token: fixture.first.token)
    let first = HTTPRelayMailboxClient(config: fixture.first, session: http, rateLimit: limit)
    let sameSpace = HTTPRelayMailboxClient(config: sibling, session: http, rateLimit: limit)
    let otherSpace = HTTPRelayMailboxClient(config: fixture.second, session: http, rateLimit: limit)
    server.withLock { $0 = .init(pending: [.init(status: 429)]) }

    await #expect(throws: RelayMailboxError.rateLimited(status: 429)) {
      try await first.listDownMessages()
    }
    await #expect(throws: RelayMailboxError.rateLimited(status: 429)) {
      try await sameSpace.listDownMessages()
    }
    _ = try await otherSpace.listDownMessages()
    #expect(server.withLock { $0.requests.count } == 2)

    fixture.state.advance(60)
    _ = try await sameSpace.listDownMessages()
    #expect(server.withLock { $0.requests.compactMap { $0.url?.path } } == [
      "/v1/spaces/\(fixture.first.space)/boxes/\(fixture.first.down)/messages",
      "/v1/spaces/\(fixture.second.space)/boxes/\(fixture.second.down)/messages",
      "/v1/spaces/\(sibling.space)/boxes/\(sibling.down)/messages",
    ])
  }

  @Test func fullMailboxStillDownloadsAndDeletesReceiptsAfterRejectedPut() async throws {
    struct Page: Encodable { let messages: [RelayMessageMeta] }

    let fixture = try RelayFixture()
    defer { fixture.remove() }
    let http = makeSession()
    defer { http.invalidateAndCancel() }
    let session = try fixture.session(http: http)
    let record = try fixture.record()
    server.withLock { $0 = .init(pending: [.init(body: hello), .init(), .init(status: 507)]) }
    try await enqueueCapture([record], session: session)
    await session.runPump()
    let sent = server.withLock { $0.requests }
    #expect(sent.compactMap(\.httpMethod) == ["GET", "GET", "PUT"])
    let nonce = try #require(sent.last?.url?.lastPathComponent)
    let receipt = try fixture.reply(nonce, accepted: 1)
    let page = try JSONEncoder().encode(Page(messages: [.init(id: nonce, size: receipt.count)]))
    server.withLock { $0.pending = [.init(body: page), .init(body: receipt)] }

    await session.runPump()
    #expect(try await session.completedCapture()?.ids == [record.id])
    try await session.confirmCapture(nonce: nonce)
    server.withLock { $0.pending = [.init(), .init(status: 204, body: Data())] }
    await session.runPump()

    #expect(server.withLock { $0.requests.compactMap(\.httpMethod) } == [
      "GET", "GET", "PUT", "GET", "GET", "GET", "DELETE",
    ])
    #expect(server.withLock { $0.requests.last?.url?.lastPathComponent } == nonce)
  }

  @Test func publicHelloDoesNotResetTheExpiredSpaceDelay() async throws {
    let fixture = try RelayFixture()
    defer { fixture.remove() }
    let http = makeSession()
    defer { http.invalidateAndCancel() }
    let session = try fixture.session(http: http)
    server.withLock { $0 = .init(pending: [.init(status: 429), .init(body: hello), .init(status: 429)]) }

    await session.runPump()
    fixture.state.advance(60)
    #expect(try await session.recordBatchBudget() > 0)
    await session.runPump()
    let paths = server.withLock { $0.requests.compactMap { $0.url?.path } }
    let list = "/v1/spaces/\(fixture.first.space)/boxes/\(fixture.first.down)/messages"
    #expect(paths == [list, "/v1/hello", list])

    let end = fixture.state.now.addingTimeInterval(120)
    fixture.state.setNow(end.addingTimeInterval(-0.001))
    await session.runPump()
    #expect(server.withLock { $0.requests.count } == 3)
    fixture.state.setNow(end)
    await session.runPump()
    #expect(server.withLock { $0.requests.count } == 4)
  }
}

@Test func sharedRelayNeverReroutesAForbiddenIngestOrUncertainDelete() async throws {
  let f = try RelayFixture(addresses: [URL(string: "http://127.0.0.1:48668")!])
  defer { f.remove() }
  let session = try f.session { _ in
    RelayTestDirect { request in
      if request.operation == "delete" { throw DeviceClientError.transportError("response lost") }
      return DeviceTransportResponse(statusCode: 403)
    }
  }
  let record = try f.record()
  await #expect(throws: DeviceClientError.plaintextError(status: 403, message: nil)) {
    _ = try await session.sendCapture([record])
  }
  let client = try await session.clientInBackground()
  await #expect(throws: DeviceClientError.transportError("response lost")) {
    _ = try await client.send(op: "delete", body: ["ids": .array([.string(record.id)])])
  }
  await session.runPump()
  #expect(await f.firstBox.sent.isEmpty)
}

@Test(arguments: [400, 403, 409, 429])
func relayRegressionReleasesRequestRejectionWithoutDroppingCapture(status: Int) async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let record = try f.record()
  try await enqueueCapture([record], session: session)
  await session.runPump()
  let nonce = try #require(await f.firstBox.sent.first?.0)
  await f.firstBox.deliver(id: nonce, wire: try f.wire(["status": .int(Int64(status)), "body": .object([:])], id: nonce))
  await session.runPump()

  let restarted = try f.session()
  let done = try #require(try await restarted.completedCapture())
  #expect(done.ids == [record.id])
  #expect(done.nonce == nonce)
  #expect(done.rejectedStatus == status)
  try await restarted.releaseRejectedCapture(nonce: nonce, status: status)
  await restarted.runPump()
  #expect(try await restarted.completedCapture() == nil)
  #expect(FileManager.default.fileExists(atPath: f.outbox.appendingPathComponent(record.id + ".enc").path))
  #expect(try await restarted.reservedCaptureIDs().isEmpty)
  let again = try f.session()
  await #expect(throws: DeviceClientError.operationError(op: "ingest", status: status, message: nil)) {
    _ = try await again.sendCapture([record])
  }
  f.state.advance(31)
  try await enqueueCapture([record], session: again)
  await again.runPump()
  #expect(await f.firstBox.sent.count == 2)
  #expect(try await again.reservedCaptureIDs() == [record.id])
}

@Test func publicSentenceCorrectionCanReceiveAConflictThroughTheMailbox() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let edit: [String: DeviceJSON] = [
    "source": .string("manual.correction"), "sensitivity": .string("normal"),
    "context": .object(["extra": .object(["conversation_line_correction": .object([
      "expected_revision_id": .string("fixture-base"), "line_index": .int(0), "original_text": .string("Old line"),
    ])])]),
  ]
  await #expect(throws: RemoteDeviceSession.Failure.unavailable) {
    _ = try await client.send(op: "records.create", body: ["source": .string("manual.correction")], timeout: 1)
  }
  var privateEdit = edit
  privateEdit["sensitivity"] = .string("private")
  await #expect(throws: RemoteDeviceSession.Failure.unavailable) {
    _ = try await client.send(op: "records.create", body: privateEdit, timeout: 1)
  }
  let request = Task { try await client.send(op: "records.create", body: edit, timeout: 5) }
  defer { request.cancel() }
  let delivery = try await f.waitForDelivery(op: "records.create")
  await session.runPump()
  await f.firstBox.deliver(id: delivery.nonce, wire: try f.wire(
    ["status": .int(409), "body": .object(["current_revision_id": .string("fixture-current"), "current_text": .null])],
    id: delivery.nonce))
  await session.runPump()
  let response = try await request.value
  #expect(response.status == 409)
  #expect(response.body["current_revision_id"] == .string("fixture-current"))
  #expect(response.body["current_text"] == .null)
}

@Test func publicSpeakerCorrectionTravelsThroughTheMailbox() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let edit: [String: DeviceJSON] = [
    "source": .string("manual.correction"), "sensitivity": .string("normal"),
    "context": .object(["extra": .object([ConversationSpeaker.metadataKey: .object([
      "expected_revision_id": .string("fixture-base"), "line_index": .int(0), "original_text": .string("Old line"),
      "original_speaker": .string("对方 1"),
    ])])]),
  ]
  let request = Task { try await client.send(op: "records.create", body: edit, timeout: 5) }
  defer { request.cancel() }
  let delivery = try await f.waitForDelivery(op: "records.create")
  await session.runPump()
  await f.firstBox.deliver(id: delivery.nonce, wire: try f.wire(
    ["status": .int(200), "body": .object(["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])])],
    id: delivery.nonce))
  await session.runPump()
  #expect(try await request.value.status == 200)
}

private extension RelayFixture {
  func journal() throws -> RemoteRelayJournal {
    let key = try access.relayJournalKey(for: route, link: link, revision: access.credentialRevision(for: route))
    return try RemoteRelayJournal.load(key: key, in: directory.appendingPathComponent("remote-\(link.hub_id)"),
      name: "relay-delivery-\(route.generation).enc", route: route, deviceID: link.device_id)
  }

  func waitForDelivery(op: String, excluding nonce: String? = nil) async throws -> RemoteRelayJournal.Delivery {
    for _ in 0..<200 {
      if let entry = try journal().deliveries.first(where: { $0.operation == op && $0.nonce != nonce }) { return entry }
      try await Task.sleep(for: .milliseconds(10))
    }
    throw RemoteDeviceSession.Failure.awaitingReceipt
  }
}

@Test(arguments: ["project.evidence", "project.evidence.get", "records.quote", "records.agent-reads", "decision.history", "decision.history.get",
                  "quote-marks.list", "quote-marks.get", "quote-marks.selection", "conversations.detail"])
func liveReadsOverRelayCheckAgainAfterAnUnclaimedReply(op: String) async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let id = DeviceJSON.string("01JC8K2M4N6P8Q0R2S4T6V8W0X")
  var body: [String: DeviceJSON] = [:]
  if op.hasPrefix("project.") { body["project_id"] = .string("garden") }
  if op.hasPrefix("decision.") { body["thread_id"] = .string("garden") }
  if op == "decision.history.get" { body["fact_id"] = id }
  if op == "conversations.detail" { body = ["record_id": id, "detail_pages": .bool(true)] }
  if op == "project.evidence.get" || op.hasPrefix("records.") { body["record_id"] = id }
  if op == "quote-marks.get" { body["id"] = id }
  if op == "records.quote" || op == "quote-marks.selection" {
    body["record_id"] = id
    body["version_id"] = id
    body["start"] = .int(0)
    body["end"] = .int(10)
  }
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
  let fingerprint = Data(SHA256.hash(data: Data(op.utf8) + Data([0]) + (try encoder.encode(body))))
  let oldNonce = try DeviceEnvelope.randomNonce()
  var old = RemoteRelayJournal.Delivery(nonce: oldNonce, operation: op, recordIDs: [], mailbox: RemoteRelayMailbox(f.first),
    createdAt: f.state.now, capture: false, fingerprint: fingerprint, putConfirmed: true)
  old.reply = try f.wire(["status": .int(200), "body": .object(["result": .string("previously visible")])], id: oldNonce)
  var journal = try f.journal()
  journal.deliveries = [old]
  let key = try f.access.relayJournalKey(for: f.route, link: f.link, revision: f.access.credentialRevision(for: f.route))
  try journal.save(key: key, in: f.directory.appendingPathComponent("remote-\(f.link.hub_id)"),
                   name: "relay-delivery-\(f.route.generation).enc")

  let session = try f.session()
  let client = try await session.clientInBackground()
  let fetch = Task { try await client.send(op: op, body: body, timeout: 3) }
  defer { fetch.cancel() }
  let fresh = try await f.waitForDelivery(op: op, excluding: oldNonce)
  await session.runPump()
  await f.firstBox.deliver(id: fresh.nonce, wire: try f.wire(
    ["status": .int(200), "body": .object(["result": .string("withdrawn")])], id: fresh.nonce))
  await session.runPump()
  #expect(try await fetch.value.body["result"] == .string("withdrawn"))
  #expect(try f.journal().deliveries.isEmpty)
}

@Test func detailContinuationOverRelayResealsOnlyThePublicRequest() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let page: [String: DeviceJSON] = [
    "record_id": .string("01JC8K2M4N6P8Q0R2S4T6V8W0X"), "detail_pages": .bool(true),
    "cursor": .object(["offset": .int(512), "sha256": .string(String(repeating: "c", count: 64))]),
  ]
  let task = Task {
    try await client.send(op: "conversations.detail", body: page.merging(["include_private": .bool(true)]) { _, b in b }, timeout: 3)
  }
  defer { task.cancel() }
  let delivery = try await f.waitForDelivery(op: "conversations.detail")
  await session.runPump()
  let sent = try #require(await f.firstBox.sent.first)
  let envelope = try JSONDecoder().decode(DeviceRequestEnvelope.self, from: sent.1)
  let plain = try DeviceEnvelope.openRequestEnvelope(envelope, recipientPrivateKey: f.hub, senderPublicKey: f.device.publicKey)
  let request = try JSONDecoder().decode([String: DeviceJSON].self, from: plain)
  #expect(request["body"]?.objectValue == page)
  await f.firstBox.deliver(id: delivery.nonce, wire: try f.wire(
    ["status": .int(200), "body": .object(["result": .string("visible")])], id: delivery.nonce))
  await session.runPump()
  #expect(try await task.value.body["result"] == .string("visible"))
}

@Test func relayRecoveryWaitsForTheReceiptForTheSelectedTranscript() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let id = try f.record().id
  func selection(_ transcript: String) -> [String: DeviceJSON] {
    ["verify_audio_duplicate": .bool(true), "records": .array([.object([
      "id": .string(id), "source_ref": .string(id), "source": .string("mac.audio"), "body": .string(transcript),
    ])])]
  }
  let first = Task { try await client.send(op: "ingest", body: selection("合成的第一段"), timeout: 0.05) }
  let a = try await f.waitForDelivery(op: "ingest")
  await session.runPump()
  await #expect(throws: RemoteDeviceSession.Failure.awaitingReceipt) { _ = try await first.value }
  await f.firstBox.deliver(id: a.nonce, wire: try f.wire(["status": .int(200), "body": .object([
    "accepted": .int(1), "duplicates": .int(0), "rejected": .array([]),
  ])], id: a.nonce))
  await session.runPump()

  let second = Task { try await session.sendIngest(selection("合成的第二段")) }
  defer { second.cancel() }
  let b = try await f.waitForDelivery(op: "ingest", excluding: a.nonce)
  await session.runPump()
  let answer: [String: DeviceJSON] = [
    "accepted": .int(0), "duplicates": .int(1), "verified_duplicates": .int(0), "rejected": .array([]),
  ]
  await f.firstBox.deliver(id: b.nonce, wire: try f.wire(["status": .int(200), "body": .object(answer)], id: b.nonce))
  await session.runPump()
  #expect(try await second.value.body == answer)
}

@Test func relayRegressionDeliversFreshPageForTheSameCursor() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  // Each reply is close to a real relay page limit. Keeping all the pages
  // would exceed the journal snapshot limit before this loop finishes.
  let page = String(repeating: "x", count: 635_000)
  for cursorValue in 1...11 {
    let fetch = Task { try await client.send(op: "projection.pull", body: ["cursor": .int(5)], timeout: 2) }
    defer { fetch.cancel() }
    let pending = try await f.waitForDelivery(op: "projection.pull")
    await session.runPump()
    await f.firstBox.deliver(id: pending.nonce, wire: try f.wire(
      ["status": .int(200), "body": .object(["cursor": .int(Int64(cursorValue)), "page": .string(page)])], id: pending.nonce))
    await session.runPump()
    #expect(try await fetch.value.body["cursor"] == .int(Int64(cursorValue)))
    try #require(try f.journal().deliveries.isEmpty)
  }
}

@Test func relayRegressionPumpStopsSubmittingDuringSwitchPause() async throws {
  let gate = RemoteSwitchWriteGate()
  let f = try RelayFixture(writeGate: gate)
  defer { f.remove() }
  let session = try f.session()
  let record = try f.record()
  try await enqueueCapture([record], session: session)
  gate.setPaused(true)
  await session.runPump()
  #expect(gate.isIdle)
  #expect(await f.firstBox.sent.isEmpty)
  #expect(!FileManager.default.fileExists(atPath: f.outbox.appendingPathComponent(".submitted-" + record.id).path))
  gate.setPaused(false)
  await session.runPump()
  #expect(await f.firstBox.sent.count == 1)
}

@Test func relayRegressionAudioWaitReleasesSwitchAfterPause() async throws {
  let gate = RemoteSwitchWriteGate()
  let f = try RelayFixture(writeGate: gate)
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let sync = Task {
    try gate.begin()
    defer { gate.end() }
    return try await client.send(op: "audio.sync", timeout: 2)
  }
  defer { sync.cancel() }
  _ = try await f.waitForDelivery(op: "audio.sync")
  gate.setPaused(true)
  for _ in 0..<75 where !gate.isIdle { try await Task.sleep(for: .milliseconds(10)) }
  #expect(gate.isIdle)
  await #expect(throws: RemoteSwitchWriteGate.Paused.self) { _ = try await sync.value }
}

@Test func relayRegressionRetriesMissingDeleteAfterProcessRestart() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  try await enqueueCapture([try f.record()], session: session)
  await session.runPump()
  let nonce = try #require(await f.firstBox.sent.first?.0)
  await f.firstBox.deliver(id: nonce, wire: try f.reply(nonce, accepted: 1))
  await session.runPump()
  try await session.confirmCapture(nonce: nonce)
  // The mailbox has deleted the reply, but the process died before it could save that fact.
  await f.firstBox.deleteDownMessage(id: nonce)
  let restarted = try f.session()
  await restarted.runPump()
  #expect(try f.journal().deliveries.isEmpty)
  #expect(await f.firstBox.deleted == [nonce, nonce])
  #expect(try await restarted.unknownCaptureOutcomes() == 0)
}

@Test func relayRegressionExpiresRetiredBoxAndCountsUnknownCapture() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let record = try f.record()
  let missing = try f.record()
  try await enqueueCapture([record, missing], session: session)
  await session.runPump()

  let change = try DeviceEnvelope.randomNonce()
  let next = try JSONDecoder().decode(DeviceJSON.self, from: JSONEncoder().encode(f.second))
  await f.firstBox.deliver(id: change, wire: try f.wire(["kind": .string("relay.moved"), "relay": next], id: change))
  await session.runPump()
  f.state.advance(7 * 86_400 + 1)
  try FileManager.default.removeItem(at: f.outbox.appendingPathComponent(missing.id + ".enc"))

  let restarted = try f.session()
  await restarted.runPump()
  #expect(try f.journal().deliveries.isEmpty)
  #expect(try f.journal().retired.isEmpty)
  #expect(try await restarted.unknownCaptureOutcomes() == 1)
  #expect(try await restarted.reservedCaptureIDs().isEmpty)
  try await enqueueCapture([record], session: restarted)
  await restarted.runPump()
  #expect(await f.secondBox.sent.count == 1)
  #expect(try await restarted.unknownCaptureOutcomes() == 1)
}

@Test func relayRegressionResealsAfterPersistentExponentialDelay() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let call = Task { try await client.send(op: "audio.sync", timeout: 0.05) }
  _ = try await f.waitForDelivery(op: "audio.sync")
  await #expect(throws: RemoteDeviceSession.Failure.awaitingReceipt) { _ = try await call.value }
  await session.runPump()

  let firstNonce = try #require(await f.firstBox.sent.last?.0)
  await f.firstBox.deliver(id: firstNonce, wire: try f.wire(["status": .int(503), "body": .object([:])], id: firstNonce))
  await session.runPump()
  #expect(await f.firstBox.sent.count == 1)
  let restarted = try f.session()
  f.state.advance(29)
  await restarted.runPump()
  #expect(await f.firstBox.sent.count == 1)
  f.state.advance(2)
  await restarted.runPump()
  #expect(await f.firstBox.sent.count == 2)
  let secondNonce = try #require(await f.firstBox.sent.last?.0)
  #expect(secondNonce != firstNonce)
  await f.firstBox.deliver(id: secondNonce, wire: try f.wire(["status": .int(503), "body": .object([:])], id: secondNonce))
  await restarted.runPump()
  f.state.advance(59)
  await restarted.runPump()
  #expect(await f.firstBox.sent.count == 2)
  f.state.advance(2)
  await restarted.runPump()
  #expect(await f.firstBox.sent.count == 3)
}

@Test func relayRegressionCredentialsAreCachedAcrossEndpointChecks() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  #expect(try await session.selectedEndpoint() == .relay(f.first))

  let restarted = try f.session()
  let before = f.state.readCount
  _ = try await restarted.clientInBackground()
  _ = try await restarted.clientInBackground()
  #expect(try await restarted.selectedEndpoint() == .relay(f.first))
  #expect(try await restarted.selectedEndpoint() == .relay(f.first))
  await restarted.runPump()
  #expect(f.state.readCount - before == 1)
}

@Test func relayRegressionEvictedRecordDoesNotSupersedeConfirmedBatch() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let evicted = try f.record("evicted")
  let retained = try f.record("retained")
  try await enqueueCapture([evicted, retained], session: session)
  await session.runPump()
  let nonce = try #require(await f.firstBox.sent.first?.0)
  try FileManager.default.removeItem(at: f.outbox.appendingPathComponent(evicted.id + ".enc"))

  for _ in 0..<2 {
    #expect(try await session.reservedCaptureIDs().contains(retained.id))
    #expect(try await session.unknownCaptureOutcomes() == 1)
    await session.runPump()
  }
  await f.firstBox.deliver(id: nonce, wire: try f.reply(nonce, accepted: 2))
  await session.runPump()
  #expect(try await session.completedCapture()?.ids == [evicted.id, retained.id])
  #expect(try await session.unknownCaptureOutcomes() == 0)
  try await session.confirmCapture(nonce: nonce)
  #expect(try await f.session().unknownCaptureOutcomes() == 0)
  #expect(await f.firstBox.sent.count == 1)
}

@Test func relayRegressionMailbox413ReleasesSlotAndReportsError() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  for value in 1...6 {
    let fetch = Task {
      try await client.send(op: "history.import.batch", body: ["batch": .int(Int64(value))], timeout: 2)
    }
    defer { fetch.cancel() }
    _ = try await f.waitForDelivery(op: "history.import.batch")
    await f.firstBox.failNext(.httpError(status: 413))
    await session.runPump()
    await #expect(throws: DeviceClientError.envelopeTooLarge(message: "信箱请求太大，需重新分批")) {
      _ = try await fetch.value
    }
    #expect(try f.journal().deliveries.isEmpty)
  }
}

@Test(arguments: [false, true])
func relayRegressionBindingChangeDiscardsSharedSession(freeze: Bool) async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  weak let released = try f.access.session(for: f.route, link: f.link) { _ in
    throw RemoteDeviceSession.Failure.unavailable
  }
  try #require(released != nil)
  if freeze {
    f.access.freeze(f.route)
  } else {
    let committed = try HubBinding.read(from: f.directory)
    let switching = HubBinding(generation: committed.generation, target: .remote, phase: .switching_back,
                               remote: committed.remote)
    try switching.write(to: f.directory, replacing: committed)
    try HubBinding(generation: 2, target: .local, phase: .local, remote: nil).write(to: f.directory, replacing: switching)
    #expect(try f.access.route().remote == nil)
  }
  for _ in 0..<100 where released != nil { try await Task.sleep(for: .milliseconds(10)) }
  #expect(released == nil)
}

@Test func relayRegressionMarksOnlyRecordsInsideTheSealedBatchAsSubmitted() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session(limit: 2048)
  // Both records fit individually, but not together.
  let body = String(repeating: "x", count: 800)
  let records = try [f.record(body), f.record(body)]
  let budget = try await session.recordBatchBudget()
  #expect(records.allSatisfy { session.captureRecordFits($0, budget: budget) })

  try await enqueueCapture(records, session: session)
  await session.runPump()
  #expect(try await session.reservedCaptureIDs() == [records[0].id])
  let files = try FileManager.default.contentsOfDirectory(atPath: f.outbox.path)
  #expect(files.filter { $0.hasPrefix(".submitted-") } == [".submitted-" + records[0].id])
  #expect(files.contains(records[1].id + ".enc")) // no marker means copyForSwitch considers it never submitted
}

@Test func relayRegressionInFlightPutHoldsSwitchLeaseThroughConfirmation() async throws {
  let gate = RemoteSwitchWriteGate()
  let f = try RelayFixture(writeGate: gate)
  defer { f.remove() }
  let session = try f.session()
  try await enqueueCapture([try f.record()], session: session)

  await f.firstBox.suspendNextPut()
  let pump = Task { await session.runPump() }
  for _ in 0..<100 {
    if await !f.firstBox.sent.isEmpty { break }
    try? await Task.sleep(for: .milliseconds(10))
  }
  gate.setPaused(true)
  #expect(await f.firstBox.sent.count == 1)
  #expect(!gate.isIdle)

  await f.firstBox.resumePut()
  await pump.value
  #expect(gate.isIdle)
  #expect(try f.journal().deliveries.first?.putConfirmed == true)
}

@Test func relayRegressionDirectRouteWinsOverUnclaimedMailboxReply() async throws {
  let origin = try #require(URL(string: "http://127.0.0.1:48690"))
  let f = try RelayFixture(addresses: [origin])
  defer { f.remove() }
  let directAvailableAt = f.state.now.addingTimeInterval(1)
  let session = try f.session { _ in
    guard f.state.now >= directAvailableAt else { throw RemoteDeviceSession.Failure.unavailable }
    return RelayTestDirect { request in
      let reply = try f.wire(["status": .int(200), "body": .object(["path": .string("direct")])], id: request.nonce)
      return DeviceTransportResponse(statusCode: 200, body: reply)
    }
  }
  let client = try await session.clientInBackground()
  let call = Task { try await client.send(op: "status.get", timeout: 0.05) }
  let pending = try await f.waitForDelivery(op: "status.get")
  await #expect(throws: RemoteDeviceSession.Failure.awaitingReceipt) { _ = try await call.value }
  await session.runPump()
  await f.firstBox.deliver(id: pending.nonce, wire: try f.wire(
    ["status": .int(200), "body": .object(["path": .string("relay")])], id: pending.nonce))
  await session.runPump()
  try #require(try f.journal().deliveries.first?.reply != nil)

  f.state.advance(2)
  await session.networkChanged()
  #expect(try await client.send(op: "status.get", timeout: 2).body["path"] == .string("direct"))
}

@Test func relayRegressionExpiredCaptureIsReleasedBeforeFirstPump() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let record = try f.record()
  try await enqueueCapture([record], session: session)
  await session.runPump()
  let file = f.outbox.appendingPathComponent(record.id + ".enc")
  try FileManager.default.removeItem(at: file)
  _ = try await session.reservedCaptureIDs()
  #expect(try await session.unknownCaptureOutcomes() == 1)
  try Data([0]).write(to: file) // The same durable ID is available for retry again.
  f.state.advance(30 * 86_400 + 1)

  let restarted = try f.session()
  #expect(try await restarted.reservedCaptureIDs().isEmpty)
  #expect(try await restarted.unknownCaptureOutcomes() == 0)
  #expect(try f.journal().deliveries.isEmpty)
}

@Test(arguments: ["history.import.changes", "history.import.verify", "history.import.status", "status.get",
                 "history.import.batch", "history.import.finish"])
func historyMailboxNeverReusesConsumedReply(op: String) async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let previousNonce = try DeviceEnvelope.randomNonce()
  let body: [String: DeviceJSON] = ["session_id": .string(UUID().uuidString)]
  let encoded = try JSONEncoder().encode(body)
  let fingerprint = Data(SHA256.hash(data: Data(op.utf8) + Data([0]) + encoded))
  let box = RemoteRelayMailbox(f.first)
  var entry = RemoteRelayJournal.Delivery(nonce: previousNonce, operation: op, recordIDs: [],
    mailbox: box, createdAt: f.state.now, capture: false, fingerprint: fingerprint, body: nil, wire: nil)
  entry.putConfirmed = true
  entry.queueConfirmed = true // Durable reply left by the pre-D delivery code.
  let refused = op == "history.import.batch" || op == "history.import.finish"
  entry.reply = try f.wire(["status": .int(refused ? 403 : 200),
                           "body": .object(["error": .string("authorization_expired")])], id: previousNonce)
  var journal = try f.journal()
  journal.deliveries = [entry]
  let key = try f.access.relayJournalKey(for: f.route, link: f.link, revision: f.access.credentialRevision(for: f.route))
  try journal.save(key: key, in: f.directory.appendingPathComponent("remote-\(f.link.hub_id)"),
                   name: "relay-delivery-\(f.route.generation).enc")
  let session = try f.session()
  let client = try await session.clientInBackground()
  let fetch = Task { try await client.send(op: op, body: body, timeout: 3) }
  defer { fetch.cancel() }
  var fresh: RemoteRelayJournal.Delivery?
  for _ in 0..<100 {
    fresh = try f.journal().deliveries.first { $0.operation == op && $0.nonce != previousNonce }
    if fresh != nil { break }
    try await Task.sleep(for: .milliseconds(10))
  }
  let pending = try #require(fresh)
  await session.runPump()
  await f.firstBox.deliver(id: pending.nonce, wire: try f.wire(
    ["status": .int(200), "body": .object(["fresh": .bool(true)])], id: pending.nonce))
  await session.runPump()
  #expect(try await fetch.value.body["fresh"] == .bool(true))
  #expect(await f.firstBox.sent.map(\.0) == [pending.nonce])
}

@Test func historyMailboxSwitchBackRequiresFreshUnclaimedReply() async throws {
  let op = "history.import.changes"
  let gate = RemoteSwitchWriteGate()
  gate.setPaused(true)
  let f = try RelayFixture(writeGate: gate)
  defer { f.remove() }
  let previousNonce = try DeviceEnvelope.randomNonce()
  let body: [String: DeviceJSON] = ["session_id": .string(UUID().uuidString)]
  let encoded = try JSONEncoder().encode(body)
  let fingerprint = Data(SHA256.hash(data: Data(op.utf8) + Data([0]) + encoded))
  let box = RemoteRelayMailbox(f.first)
  var entry = RemoteRelayJournal.Delivery(nonce: previousNonce, operation: op, recordIDs: [],
    mailbox: box, createdAt: f.state.now, capture: false, fingerprint: fingerprint, body: nil, wire: nil)
  entry.putConfirmed = true
  entry.queueConfirmed = false // The earlier caller timed out before receiving this reply.
  entry.reply = try f.wire(["status": .int(200), "body": .object(["fresh": .bool(false)])], id: previousNonce)
  var journal = try f.journal()
  let backlog = try (0..<5).map { _ in
    RemoteRelayJournal.Delivery(nonce: try DeviceEnvelope.randomNonce(), operation: "history.import.batch",
      recordIDs: [], mailbox: box, createdAt: f.state.now, capture: false, fingerprint: Data(), putConfirmed: true)
  }
  journal.deliveries = [entry] + backlog
  let key = try f.access.relayJournalKey(for: f.route, link: f.link, revision: f.access.credentialRevision(for: f.route))
  try journal.save(key: key, in: f.directory.appendingPathComponent("remote-\(f.link.hub_id)"),
                   name: "relay-delivery-\(f.route.generation).enc")
  let session = try f.session()
  let client = try await session.clientInBackground()
  let fetch = Task { try await client.send(op: op, body: body, timeout: 3) }
  defer { fetch.cancel() }
  var fresh: RemoteRelayJournal.Delivery?
  for _ in 0..<100 {
    fresh = try f.journal().deliveries.first { $0.operation == op && $0.nonce != previousNonce }
    if fresh != nil { break }
    try await Task.sleep(for: .milliseconds(10))
  }
  let pending = try #require(fresh)
  await session.runPump()
  await f.firstBox.deliver(id: pending.nonce, wire: try f.wire(
    ["status": .int(200), "body": .object(["fresh": .bool(true)])], id: pending.nonce))
  await session.runPump()
  #expect(try await fetch.value.body["fresh"] == .bool(true))
  #expect(await f.firstBox.sent.map(\.0) == [pending.nonce])
  #expect(try f.journal().deliveries.filter { $0.operation == "history.import.batch" }.count == 5)
}

@Test func relayCapture413SplitsAndIsolatesASingleRecordUntilDirectReturns() async throws {
  let f = try RelayFixture(addresses: [URL(string: "http://127.0.0.1:48705")!])
  defer { f.remove() }
  let session = try f.session()
  let large = try f.record("synthetic reply too large"), small = try f.record()
  try await enqueueCapture([large, small], session: session)
  await session.runPump()
  let batch = try #require(await f.firstBox.sent.first?.0)
  await f.firstBox.deliver(id: batch, wire: try f.wire(["status": .int(413), "body": .object([:])], id: batch))
  await session.runPump()
  let denied = try #require(try await session.completedCapture())
  #expect(denied.ids == [large.id, small.id])
  try await session.releaseRejectedCapture(nonce: batch, status: 413)
  f.state.advance(31)
  let restarted = try f.session()
  #expect(try await restarted.captureBatchLimits().count == 1)
  try await enqueueCapture([large, small], session: restarted)
  await restarted.runPump()
  let single = try #require(await f.firstBox.sent.last?.0)
  #expect(single != batch)
  await f.firstBox.deliver(id: single, wire: try f.wire(["status": .int(413), "body": .object([:])], id: single))
  await restarted.runPump()
  #expect(try await restarted.completedCapture()?.ids == [large.id])
  try await restarted.releaseRejectedCapture(nonce: single, status: 413)
  f.state.advance(61)
  #expect(try await restarted.captureBatchLimits().requiresDirect == [large.id])
  #expect(FileManager.default.fileExists(atPath: f.outbox.appendingPathComponent(large.id + ".enc").path))
  try await enqueueCapture([large, small], session: restarted)
  await restarted.runPump()
  #expect(try await restarted.reservedCaptureIDs() == [small.id])
  let direct = try f.session { _ in RelayTestDirect { _ in DeviceTransportResponse(statusCode: 200) } }
  #expect(try await direct.captureBatchLimits().requiresDirect.isEmpty)
  #expect(try await direct.captureBatchLimits().count == 200)
}

@Test func relayDeletesDeliveredReplyInSameMultiMessagePump() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let first = Task { try await client.send(op: "history.import.changes", timeout: 4) }
  defer { first.cancel() }
  let firstEntry = try await f.waitForDelivery(op: "history.import.changes")
  let second = Task { try await client.send(op: "history.import.status", timeout: 4) }
  defer { second.cancel() }
  let secondEntry = try await f.waitForDelivery(op: "history.import.status")
  await session.runPump()
  for entry in [firstEntry, secondEntry] {
    await f.firstBox.deliver(id: entry.nonce, wire: try f.wire(
      ["status": .int(200), "body": .object(["marker": .string(entry.operation)])], id: entry.nonce))
  }
  await f.firstBox.pauseGet(secondEntry.nonce)
  let pump = Task { await session.runPump() }
  defer { Task { await f.firstBox.resumeGet() } }
  #expect(try await first.value.body["marker"] == .string(firstEntry.operation))
  let firstStored = try f.journal().deliveries.first { $0.nonce == firstEntry.nonce }
  #expect(firstStored?.queueConfirmed == true && firstStored?.reply == nil)
  await f.firstBox.resumeGet()
  await pump.value
  #expect(try await second.value.body["marker"] == .string(secondEntry.operation))
  #expect(Set(await f.firstBox.deleted) == [firstEntry.nonce, secondEntry.nonce])
  await session.runPump()
  #expect(await f.firstBox.downloaded == [firstEntry.nonce, secondEntry.nonce])
}

@Test func relayAdvancesSameOperationBackoffOnceThenDirectSuccessClearsIt() async throws {
  let f = try RelayFixture(addresses: [URL(string: "http://127.0.0.1:48705")!])
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let first = Task { try await client.send(op: "status.get", body: ["fixture": .int(1)], timeout: 0.05) }
  _ = try await f.waitForDelivery(op: "status.get")
  await #expect(throws: RemoteDeviceSession.Failure.awaitingReceipt) { _ = try await first.value }
  let second = Task { try await client.send(op: "status.get", body: ["fixture": .int(2)], timeout: 0.05) }
  await #expect(throws: RemoteDeviceSession.Failure.awaitingReceipt) { _ = try await second.value }
  await session.runPump()
  let sent = await f.firstBox.sent
  try #require(sent.count == 2)
  for (index, (id, _)) in sent.enumerated() {
    await f.firstBox.deliver(id: id, wire: try f.wire(
      ["status": .int(index == 0 ? 503 : 200), "body": .object([:])], id: id))
  }
  await session.runPump()
  #expect(try f.journal().retryDelays?["status.get"]?.seconds == 30)

  let direct = try f.session { _ in
    RelayTestDirect { request in DeviceTransportResponse(statusCode: 200, body: try f.wire(
      ["status": .int(200), "body": .object([:])], id: request.nonce)) }
  }
  let viaDirect = try await direct.clientInBackground()
  #expect(try await viaDirect.send(op: "status.get").status == 200)
  #expect(try f.journal().retryDelays?["status.get"] == nil)

  let relay = try f.session()
  await relay.runPump()
  let latest = try #require(await f.firstBox.sent.last?.0)
  try #require(!sent.contains(where: { $0.0 == latest }))
  await f.firstBox.deliver(id: latest, wire: try f.wire(["status": .int(503), "body": .object([:])], id: latest))
  await relay.runPump()
  #expect(try f.journal().retryDelays?["status.get"]?.seconds == 30)
}

// 2026-11-24 终审回归：探测超时不占用信箱队列，迟到回执不能确认下一次探测。
@Test func selectedRelayDoesNotCountAsConnectedWithoutAuthenticatedReply() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let old = Task { await session.connectionState(timeout: 0.10) }
  let previous = try await f.waitForDelivery(op: "status.get").nonce
  await session.runPump()
  #expect(await old.value == .unconfirmed(.relay))
  for _ in 0..<5 {
    #expect(await session.connectionState(timeout: 0.01) == .unconfirmed(.relay))
  }
  #expect(try f.journal().deliveries.isEmpty)
  await f.firstBox.deliver(id: previous, wire: try f.wire(["status": .int(200), "body": .object([:])], id: previous))
  let check = Task { await session.connectionState(timeout: 2) }
  let nonce = try await f.waitForDelivery(op: "status.get").nonce
  #expect(nonce != previous)
  await session.runPump()
  await f.firstBox.deliver(id: nonce, wire: try f.wire(["status": .int(200), "body": .object([:])], id: nonce))
  await session.runPump()
  #expect(await check.value == .connected(.relay))
}

// 2026-11-24 终审回归：已有退避时，同轮成功回执和 503 不会提前续投。
@Test func finalReviewMixedReceiptsPreserveExistingRelayBackoff() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  for index in 1...3 {
    await #expect(throws: RemoteDeviceSession.Failure.awaitingReceipt) {
      _ = try await client.send(op: "status.get", body: ["fixture": .int(Int64(index))], timeout: 0.01)
    }
  }
  await session.runPump()
  let ids = await f.firstBox.sent.map { $0.0 }
  try #require(ids.count == 3)
  func deliver(_ index: Int, _ status: Int64) async throws {
    let id = ids[index]
    await f.firstBox.deliver(id: id, wire: try f.wire(["status": .int(status), "body": .object([:])], id: id))
  }
  try await deliver(0, 503)
  await session.runPump()
  let until = try #require(f.journal().retryDelays?["status.get"]?.until)
  try await deliver(1, 200)
  try await deliver(2, 503)
  await session.runPump()
  #expect(try f.journal().retryDelays?["status.get"]?.until == until)
  #expect(await f.firstBox.sent.count == 3)
}

private actor ModelTestTransport: DeviceTransport {
  let maxEnvelopeBytes = DeviceProtocol.maxEnvelopeBytes
  let makeReply: @Sendable (SealedDeviceRequest) throws -> DeviceTransportResponse
  var requestCount = 0

  init(makeReply: @escaping @Sendable (SealedDeviceRequest) throws -> DeviceTransportResponse) {
    self.makeReply = makeReply
  }

  func send(_ request: SealedDeviceRequest) async throws -> DeviceTransportResponse {
    if request.operation == "settings.models.test" {
      requestCount += 1
      try await Task.sleep(for: .milliseconds(400))
    }
    return try makeReply(request)
  }
}

@Test func modelConnectionTestSerializesDifferentTiers() async throws {
  let f = try RelayFixture(addresses: [URL(string: "http://127.0.0.1:48729")!])
  defer { f.remove() }
  let transport = ModelTestTransport { sealed in
    DeviceTransportResponse(statusCode: 200, body: try f.wire(
      ["status": .int(200), "body": .object([:])], id: sealed.nonce))
  }
  let session = try f.session { _ in transport }
  let client = try await session.clientInBackground()
  let first = Task { try await client.send(op: "settings.models.test", body: ["tier": .string("minute")]) }
  for _ in 0..<150 {
    if await transport.requestCount > 0 { break }
    try await Task.sleep(for: .milliseconds(5))
  }
  await #expect(throws: DeviceClientError.operationError(op: "settings.models.test", status: 409, message: "上一次测试还没结束")) {
    _ = try await client.send(op: "settings.models.test", body: ["tier": .string("hour")])
  }
  #expect(try await first.value.status == 200)
  #expect(await transport.requestCount == 1)
}

@Test func relayCaptureAdaptsToLowerHTTPPutLimitEvenIfAdvertisementIsUnchanged() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let records = [try f.record("first"), try f.record("second")]
  try await enqueueCapture(records, session: session)
  await f.firstBox.failNext(.httpError(status: 413))
  await session.runPump()
  #expect(try await session.captureBatchLimits().count == 1)
  #expect(try await session.reservedCaptureIDs().isEmpty)
  let restarted = try f.session()
  try await enqueueCapture(records, session: restarted)
  await f.firstBox.failNext(.httpError(status: 413))
  await restarted.runPump()
  #expect(try await restarted.captureBatchLimits().requiresDirect == [records[0].id])
  #expect(try await restarted.reservedCaptureIDs().isEmpty)
  #expect(await f.firstBox.sent.count == 2)
}

@Test func sealedDiagnosticPublishDoesNotFreezeBindingAfterAuthorizationFailure() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let first = try f.session()
  let client = try await first.clientInBackground()
  let body: [String: DeviceJSON] = ["events": .array([]), "gaps": .array([])]
  let publish = Task { try await client.send(op: OperationRecorder.publishOp, body: body, timeout: 4) }
  defer { publish.cancel() }
  let delivery = try await f.waitForDelivery(op: OperationRecorder.publishOp)
  await first.runPump()
  let sent = try #require(await f.firstBox.sent.first)
  let envelope = try JSONDecoder().decode(DeviceRequestEnvelope.self, from: sent.1)
  let plain = try DeviceEnvelope.openRequestEnvelope(envelope, recipientPrivateKey: f.hub, senderPublicKey: f.device.publicKey)
  let request = try JSONDecoder().decode([String: DeviceJSON].self, from: plain)
  #expect(request["op"] == .string(OperationRecorder.publishOp))
  #expect(request["body"]?.objectValue == body)

  await f.firstBox.deliver(id: delivery.nonce, wire: try f.wire(["status": .int(401), "body": .object([:])], id: delivery.nonce))
  await first.runPump()
  await #expect(throws: DeviceClientError.self) { _ = try await publish.value }

  let next = Task { try await client.send(op: OperationRecorder.publishOp, body: body, timeout: 4) }
  defer { next.cancel() }
  let replacement = try await f.waitForDelivery(op: OperationRecorder.publishOp, excluding: delivery.nonce)
  await first.runPump()
  let receipt: [String: DeviceJSON] = ["accepted": .int(0), "gaps": .int(0)]
  await f.firstBox.deliver(id: replacement.nonce, wire: try f.wire(["status": .int(200), "body": .object(receipt)], id: replacement.nonce))
  await first.runPump()
  #expect(try await next.value.body == receipt)
}

@Test func directDiagnosticPublishFailureLeavesCaptureIdentityUsable() async throws {
  let origin = URL(string: "http://127.0.0.1:48670")!
  let f = try RelayFixture(addresses: [origin])
  defer { f.remove() }
  let uploads = OSAllocatedUnfairLock(initialState: 0)
  let session = try f.session(direct: { url in
    #expect(url == origin)
    return RelayTestDirect { request in
      // The background capability probe can land in this window when the machine is busy; every diagnostic
      // request fails here, and capture must still work.
      if let operation = request.operation, OperationRecorder.isDiagnosticTransportOp(operation) {
        return DeviceTransportResponse(statusCode: 401, body: Data())
      }
      // A verified upload can start an independent configuration refresh before
      // sendCapture returns. Only the upload gets a record receipt.
      if request.operation == "relay" {
        return DeviceTransportResponse(statusCode: 503, body: Data())
      }
      try #require(request.operation == "ingest")
      uploads.withLock { $0 += 1 }
      return DeviceTransportResponse(statusCode: 200, body: try f.reply(request.nonce, accepted: 1))
    }
  })
  let client = try await session.clientInBackground()
  await #expect(throws: DeviceClientError.self) {
    _ = try await client.send(op: OperationRecorder.publishOp, body: ["events": .array([])])
  }
  let record = try f.record()
  let result = try await session.sendCapture([record])
  #expect(uploads.withLock { $0 } == 1)
  #expect(result.ids == [record.id])
  #expect(DeliveryReceipt.decode(result.body, batchCount: 1)?.accepted == 1)
}

@Test func diagnosticCapabilityAndLegacyPublicationCanShareAMailboxAndShortEvidenceExpires() async throws {
  let f = try RelayFixture()
  defer { f.remove() }
  let session = try f.session()
  let client = try await session.clientInBackground()
  let probe = Task { try await client.send(op: RecentDiagnosticEvent.capabilityOp, timeout: 4) }
  defer { probe.cancel() }
  let capability = try await f.waitForDelivery(op: RecentDiagnosticEvent.capabilityOp)
  let legacy = Task { try await client.send(op: OperationRecorder.publishOp, body: ["events": .array([])], timeout: 4) }
  defer { legacy.cancel() }
  let legacyDelivery = try await f.waitForDelivery(op: OperationRecorder.publishOp)
  await session.runPump()
  // An old Hub can reject the probe while acknowledging the old publication.
  await f.firstBox.deliver(id: capability.nonce, wire: try f.wire(["status": .int(400), "body": .object([:])], id: capability.nonce))
  let receipt: [String: DeviceJSON] = ["accepted": .int(0), "gaps": .int(0)]
  await f.firstBox.deliver(id: legacyDelivery.nonce, wire: try f.wire(["status": .int(200), "body": .object(receipt)], id: legacyDelivery.nonce))
  await session.runPump()
  await #expect(throws: DeviceClientError.self) { _ = try await probe.value }
  #expect(try await legacy.value.body == receipt)

  let at = f.state.now.addingTimeInterval(1 - RecentDiagnosticEvent.retention)
  let event: DeviceJSON = .object([
    "operation": .string("ui.button"), "trace_key": .string(OperationRecorder.id()), "at_ms": .int(Int64(at.timeIntervalSince1970 * 1000)),
    "seq": .int(1), "phase": .string("result"), "outcome": .string("succeeded"), "attrs": .object(["button_id": .string("retry")]),
  ])
  let batch = Task { try await client.send(op: OperationRecorder.publishOp, body: ["events": .array([event])], timeout: 1) }
  defer { batch.cancel() }
  let short = try await f.waitForDelivery(op: OperationRecorder.publishOp, excluding: legacyDelivery.nonce)
  f.state.advance(2)
  await session.runPump()
  #expect(try f.journal().deliveries.allSatisfy { $0.nonce != short.nonce })
  await #expect(throws: RemoteDeviceSession.Failure.self) { _ = try await batch.value }
}

@Test func linkedRecordingTransferStaysDirectAndPreservesAuthenticatedConflicts() async throws {
  let origin = URL(string: "https://hub.invalid")!
  let f = try RelayFixture(addresses: [origin])
  defer { f.remove() }
  let body: [String: DeviceJSON] = [
    "action": .string("chunk"), "offset": .int(12), "data": .string(String(repeating: "X", count: 700_000))
  ]
  let reply: [String: DeviceJSON] = ["next": .int(24), "reason": .string("offset")]
  let direct = OSAllocatedUnfairLock(initialState: true)
  let session = try f.session { url in
    guard direct.withLock({ $0 }) else { throw RemoteDeviceSession.Failure.unavailable }
    #expect(url == origin)
    return RelayTestDirect { request in
      let data = try DeviceEnvelope.openRequestEnvelope(request.envelope, recipientPrivateKey: f.hub,
                                                        senderPublicKey: f.device.publicKey)
      let decoded = try JSONDecoder().decode([String: DeviceJSON].self, from: data)
      #expect(decoded["op"] == .string("backup.transfer"))
      #expect(decoded["body"]?.objectValue == body)
      return DeviceTransportResponse(statusCode: 200, body: try f.wire(
        ["status": .int(409), "body": .object(reply)], id: request.nonce))
    }
  }
  let client = try await session.recordingBackupClient(validateViewer: {})
  #expect(try await session.hasDirectRecordingBackupRoute())
  let response = try await client.send(op: "backup.transfer", body: body)
  #expect(response.status == 409 && response.body == reply)
  direct.withLock { $0 = false }
  await session.networkChanged()
  #expect(try await !session.hasDirectRecordingBackupRoute())
  await #expect(throws: RemoteDeviceSession.Failure.unavailable) {
    _ = try await client.send(op: "backup.transfer", body: body)
  }
  // The paired relay works, but even the journal must remain untouched.
  #expect(!RemoteDeviceSession.hasJournal(in: f.directory, for: f.route))
  await session.runPump()
  #expect(await f.firstBox.sent.isEmpty)
  #expect(await f.secondBox.sent.isEmpty)
}

@Test(arguments: [401, 403])
func linkedRecordingTransferHonorsPermissionFailure(status: Int) async throws {
  let f = try RelayFixture(addresses: [URL(string: "https://hub.invalid")!])
  defer { f.remove() }
  let session = try f.session { _ in
    RelayTestDirect { request in
      DeviceTransportResponse(statusCode: 200, body: try f.wire(
        ["status": .int(Int64(status)), "body": .object([:])], id: request.nonce))
    }
  }
  let client = try await session.recordingBackupClient(validateViewer: {})
  let expected: DeviceClientError = status == 401 ? .deviceRemoved(message: nil)
    : .operationError(op: "backup.transfer", status: 403, message: nil)
  await #expect(throws: expected) {
    _ = try await client.send(op: "backup.transfer", body: ["action": .string("status")])
  }
  if status == 401 {
    #expect(throws: RemoteDeviceAccess.Failure.frozen) { try f.access.validate(f.route) }
  } else {
    // A denied backup may not freeze ordinary capture.
    try f.access.validate(f.route)
  }
  #expect(!RemoteDeviceSession.hasJournal(in: f.directory, for: f.route))
}

@Test func linkedRecordingTransferRejectsSwitchAndReplacedCredentialsBeforeSending() async throws {
  let gate = RemoteSwitchWriteGate()
  let f = try RelayFixture(addresses: [URL(string: "https://hub.invalid")!], writeGate: gate)
  defer { f.remove() }
  let session = try f.session { _ in
    Issue.record("A stale transfer must not probe or send")
    throw RemoteDeviceSession.Failure.unavailable
  }
  let client = try await session.recordingBackupClient(validateViewer: {})
  let body: [String: DeviceJSON] = ["action": .string("begin")]
  gate.setPaused(true)
  await #expect(throws: HubBinding.Failure.changed) { _ = try await client.send(op: "backup.transfer", body: body) }
  gate.setPaused(false)
  gate.setReturning(true)
  #expect(throws: HubBinding.Failure.changed) { try session.validateRecordingBackup() }
  gate.setReturning(false)
  let binding = try HubBinding.read(from: f.directory)
  let returning = HubBinding(generation: binding.generation, target: .remote, phase: .switching_back, remote: binding.remote)
  try returning.write(to: f.directory, replacing: binding)
  #expect(returning.route == binding.route)
  await #expect(throws: HubBinding.Failure.changed) { _ = try await client.send(op: "backup.transfer", body: body) }
  try binding.write(to: f.directory, replacing: returning)
  let identity = try #require(binding.remote)
  let replacement = try RemoteDeviceLink(identity: identity, deviceID: "mac-bbbb2345", addresses: f.link.addresses)
  try BindingFile.write(JSONEncoder().encode(replacement), named: LocalDeviceLink.File.collector.rawValue,
                        in: f.directory.appendingPathComponent(identity.dir))
  await #expect(throws: HubBinding.Failure.changed) { _ = try await client.send(op: "backup.transfer", body: body) }
  #expect(!RemoteDeviceSession.hasJournal(in: f.directory, for: f.route))
}

@Test(arguments: [false, true])
func linkedRecordingSessionRequiresCurrentViewerPermission(desktopReset: Bool) async throws {
  let f = try RelayFixture(addresses: [URL(string: "https://hub.invalid")!])
  defer { f.remove() }
  let allowed = OSAllocatedUnfairLock(initialState: true)
  let session = try f.session { _ in
    RelayTestDirect { request in
      var body: [String: DeviceJSON]
      let revoked = !allowed.withLock { $0 }
      switch request.operation {
      case "projection.pull":
        body = ["epoch": .int(1), "cursor": .int(0), "changes": .array([]), "more": .bool(false),
                "reset": .bool(false), "server_time": .string(DeviceProtocol.formatRFC3339(f.state.now))]
        if desktopReset && revoked {
          body["kind"] = .string("projection.reset")
          body["reset"] = .bool(true)
        }
      case "projection.ack": body = ["ok": .bool(true)]
      default: return DeviceTransportResponse(statusCode: 503)
      }
      let status: Int64 = revoked && !desktopReset ? 403 : 200
      return DeviceTransportResponse(statusCode: 200, body: try f.wire(
        ["status": .int(status), "body": .object(body)], id: request.nonce))
    }
  }
  let client = try await session.clientInBackground()
  let cache = try ProjectionCache(dataDirectory: f.directory, keyProvider: InMemoryProjectionCacheKeyProvider())
  let sync = ProjectionSync(client: client, cache: cache, deviceSession: session,
                            pendingRecords: { [] }, retireOnAccessLoss: true)
  #expect(await sync.recordingBackupSession == nil)
  let local = try #require(await sync.pendingRecordingControl)
  try local.check()
  _ = try await sync.pullToLatest()
  #expect(await sync.pendingRecordingControl == nil)
  let grant = try #require(await sync.recordingBackupSession)
  #expect(grant.session === session && grant.allowed())
  allowed.withLock { $0 = false }
  await #expect(throws: DeviceClientError.self) { _ = try await sync.pullToLatest() }
  #expect(await sync.recordingBackupSession == nil)
  #expect(await sync.pendingRecordingControl == nil)
  #expect(throws: (any Error).self) { try local.check() }
  #expect(!grant.allowed())
  if desktopReset {
    allowed.withLock { $0 = true }
    _ = try await sync.pullToLatest()
    #expect(await sync.recordingBackupSession?.session === session)
    #expect(!grant.allowed())
  }
}

@Test func linkedRecordingTransferRechecksViewerAfterSelectingTheRoute() async throws {
  let f = try RelayFixture(addresses: [URL(string: "https://hub.invalid")!])
  defer { f.remove() }
  let allowed = OSAllocatedUnfairLock(initialState: true)
  let session = try f.session { _ in
    allowed.withLock { $0 = false }
    return RelayTestDirect { _ in
      Issue.record("A revoked viewer sent a backup request")
      throw RemoteDeviceSession.Failure.unavailable
    }
  }
  let client = try await session.recordingBackupClient {
    guard allowed.withLock({ $0 }) else { throw HubBinding.Failure.changed }
  }
  let normal = try await session.clientInBackground()
  let body: [String: DeviceJSON] = ["action": .string("status")]
  await #expect(throws: RemoteDeviceSession.Failure.unavailable) {
    _ = try await normal.send(op: "backup.transfer", body: body)
  }
  await #expect(throws: RemoteDeviceSession.Failure.unavailable) {
    _ = try await client.send(op: "status.get", body: body)
  }
  #expect(allowed.withLock { $0 })
  await #expect(throws: HubBinding.Failure.changed) { _ = try await client.send(op: "backup.transfer", body: body) }
  #expect(!RemoteDeviceSession.hasJournal(in: f.directory, for: f.route))
}
