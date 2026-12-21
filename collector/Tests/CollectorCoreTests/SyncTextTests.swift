import CryptoKit
import Foundation
import Testing
@testable import CollectorCore

private struct SyncFixture: Decodable {
  struct Keys: Decodable {
    let key: String
    let private_key_hex: String
  }

  struct Device: Decodable {
    struct Grant: Decodable { let wire: SyncText.Response }
    struct Copy: Decodable { let message: SyncText.Delivery; let plain: SyncText.Message }
    let device: String
    let box: String
    let private_key_hex: String
    let grant: Grant
    let create: Copy
    let correct: Copy
    let withdraw: Copy
  }

  let epoch: Int64
  let generation: String
  let now: Int64
  struct ClockCase: Decodable { let at: Int64; let valid: Bool }
  let clockCases: [ClockCase]
  struct Watch: Decodable { let header: String; let path: String }
  let watch: Watch
  let space: String
  let hub: Keys
  let phone: Keys
  let mac: Device

  static func load() throws -> Self {
    let collector = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let shared = collector.deletingLastPathComponent().appending(path: "schema/fixtures/sync-text.json")
    return try JSONDecoder().decode(Self.self, from: Data(contentsOf: shared))
  }

  var date: Date { Date(timeIntervalSince1970: Double(now) / 1000) }
  var config: DeviceRelayConfig {
    get throws {
      try .init(url: "https://relay.example", space: space, up: space, down: mac.box,
                token: String(repeating: "a", count: 32), sync: true)
    }
  }

  var privateKey: Curve25519.KeyAgreement.PrivateKey {
    get throws {
      try .init(rawRepresentation: #require(DeviceProtocol.hexDecode(mac.private_key_hex)))
    }
  }

  func open(_ wire: DeviceResponseEnvelope, aad: String, sender: String) throws -> Data {
    try DeviceEnvelope.openResponseEnvelope(wire, requestNonce: aad, recipientPrivateKey: privateKey,
                                           hubPublicKey: DeviceEnvelope.publicKey(base64URL: sender))
  }

  func grant() throws -> SyncText.Grant {
    try SyncText.grant(mac.grant.wire,
                       config: config, device: mac.device, now: date) { try open($0, aad: $1, sender: hub.key) }
  }

  func message(_ copy: Device.Copy, grant: SyncText.Grant) throws -> SyncText.Message {
    try SyncText.message(copy.message, grant: grant, peers: Dictionary(uniqueKeysWithValues: grant.peers.map { ($0.box, $0) }),
                         open: { try open($0, aad: $1, sender: $2) })
  }
}

@Test func syncTextSharedFixtureAuthenticatesGrantAndAllThreeRevisions() throws {
  let f = try SyncFixture.load()
  for check in f.clockCases {
    let clock = Date(timeIntervalSince1970: Double(check.at) / 1000)
    let opened = try? SyncText.grant(f.mac.grant.wire, config: f.config, device: f.mac.device, now: clock,
                                     open: { try f.open($0, aad: $1, sender: f.hub.key) })
    #expect((opened != nil) == check.valid)
  }
  let grant = try f.grant()
  #expect(grant.peers.first?.key == f.phone.key)
  for copy in [f.mac.create, f.mac.correct, f.mac.withdraw] {
    let decoded = try f.message(copy, grant: grant)
    #expect(decoded.record == copy.plain.record)
    #expect(decoded.receipt == copy.message.receipt)
  }

  let delivery = f.mac.create.message
  let altered = SyncText.Delivery(from: delivery.from, slot: delivery.slot,
    rev: delivery.rev + 1, deleted: delivery.deleted, envelope: delivery.envelope)
  let peers = Dictionary(uniqueKeysWithValues: grant.peers.map { ($0.box, $0) })
  #expect(throws: SyncText.Failure.invalid) {
    try SyncText.message(altered, grant: grant, peers: peers, open: { try f.open($0, aad: $1, sender: $2) })
  }
  #expect(throws: (any Error).self) {
    try f.open(delivery.envelope, aad: delivery.slot, sender: f.hub.key)
  }
  #expect(throws: (any Error).self) {
    try f.open(delivery.envelope, aad: f.generation, sender: f.phone.key)
  }
  #expect(throws: SyncText.Failure.invalid) {
    try SyncText.grant(f.mac.grant.wire,
      config: f.config, device: "mac-bbbbbbbb", now: f.date, open: { try f.open($0, aad: $1, sender: f.hub.key) })
  }
  #expect(throws: SyncText.Failure.invalid) {
    try SyncText.grant(f.mac.grant.wire,
      config: f.config, device: f.mac.device, now: grant.expiry, open: { try f.open($0, aad: $1, sender: f.hub.key) })
  }
}

@Test func syncTextCacheSurvivesReopenAndWithdrawalWinsOverLateVersions() throws {
  let f = try SyncFixture.load()
  let grant = try f.grant()
  let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: folder) }
  let key = InMemoryProjectionCacheKeyProvider()
  var cache = try ProjectionCache(dataDirectory: folder, keyProvider: key, clock: { f.date })
  let scope = "fixture-space"
  _ = try cache.configureSync(scope: scope)
  let fence = try cache.syncPoll(scope: scope, now: f.date).fence
  let original = try f.message(f.mac.create, grant: grant)
  let edited = try f.message(f.mac.correct, grant: grant)
  let withdrawn = try f.message(f.mac.withdraw, grant: grant)
  let added = try cache.applySync(scope: scope, fence: fence, grant: grant, messages: [original], now: f.date)
  #expect(added.receipts == [original.receipt])
  let file = try Data(contentsOf: cache.databaseURL)
  let body = try #require(original.record["body"]?.stringValue)
  #expect(file.range(of: Data(body.utf8)) == nil)
  cache.retire()

  cache = try ProjectionCache(dataDirectory: folder, keyProvider: key, clock: { f.date })
  #expect(try cache.syncRows().isEmpty)
  _ = try cache.configureSync(scope: scope)
  let reopened = try cache.syncPoll(scope: scope, now: f.date)
  let rows = try cache.syncRows()
  #expect(rows.first?["body"] == .string(body))
  #expect(rows.first?["sync_preview"] == .bool(true))
  #expect(try cache.historyRecords().isEmpty)
  let updated = try cache.applySync(scope: scope, fence: reopened.fence, grant: grant,
                                    messages: [edited, original], now: f.date)
  #expect(Set(updated.receipts.map(\.rev)) == Set([original.rev, edited.rev]))
  #expect(try cache.syncRows().first?["body"] == edited.record["body"])
  let removed = try cache.applySync(scope: scope, fence: reopened.fence, grant: grant,
                                    messages: [original, withdrawn, edited], now: f.date)
  #expect(removed.removed == [withdrawn.id])
  #expect(try cache.syncRows().isEmpty)
  #expect(try cache.applySync(scope: scope, fence: reopened.fence, grant: grant,
                              messages: [edited], now: f.date).receipts == [edited.receipt])
  #expect(try cache.syncRows().isEmpty)
}

@Test func syncTextCacheFencesResetExpiryAndAuthorizationLoss() throws {
  let f = try SyncFixture.load()
  let grant = try f.grant()
  let original = try f.message(f.mac.create, grant: grant)
  let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: folder) }
  let cache = try ProjectionCache(dataDirectory: folder, keyProvider: InMemoryProjectionCacheKeyProvider(),
                                  clock: { f.date })
  let scope = "fixture-space"
  _ = try cache.configureSync(scope: scope)
  let first = try cache.syncPoll(scope: scope, now: f.date)
  _ = try cache.applySync(scope: scope, fence: first.fence, grant: grant, messages: [original], now: f.date)
  let expired = try cache.syncPoll(scope: scope, now: grant.expiry)
  #expect(expired.removed == [original.id])
  #expect(try cache.syncRows().isEmpty)

  let next = SyncText.Grant(kind: grant.kind, space: grant.space, epoch: grant.epoch + 1,
    generation: DeviceProtocol.base64URLEncode(Data(repeating: 42, count: 16)), device: grant.device,
    box: grant.box, expires: grant.expires, peers: grant.peers)
  _ = try cache.applySync(scope: scope, fence: first.fence, grant: next, messages: [], now: f.date)
  #expect(throws: SyncText.Failure.invalid) {
    try cache.applySync(scope: scope, fence: first.fence, grant: grant, messages: [original], now: f.date)
  }
  try cache.reset(toEpoch: 52)
  #expect(throws: SyncText.Failure.stale) {
    try cache.applySync(scope: scope, fence: first.fence, grant: next, messages: [], now: f.date)
  }
  let reset = try cache.syncPoll(scope: scope, now: f.date)
  #expect(throws: SyncText.Failure.invalid) {
    try cache.applySync(scope: scope, fence: reset.fence, grant: next, messages: [], now: f.date)
  }
  _ = try cache.configureSync(scope: nil)
  #expect(throws: SyncText.Failure.stale) {
    try cache.applySync(scope: scope, fence: reset.fence, grant: next, messages: [], now: f.date)
  }
}

@Test func syncTextOptInRoundTripsWithoutChangingLegacyConfig() throws {
  let f = try SyncFixture.load()
  let enabled = try f.config
  let encode = JSONEncoder(), decode = JSONDecoder()
  #expect(try decode.decode(DeviceRelayConfig.self, from: encode.encode(enabled)) == enabled)
  let metadata = RemoteDeviceLink.Relay(enabled)
  let restored = try decode.decode(RemoteDeviceLink.Relay.self, from: encode.encode(metadata))
  let keys = RemoteDeviceLink.Keys(read: { _ in Data(enabled.token.utf8) }, create: { _, _ in }, remove: { _ in })
  #expect(try restored.config(deviceID: f.mac.device, keys: keys) == enabled)
  let legacy = try DeviceRelayConfig(url: enabled.url, space: enabled.space, up: enabled.up, down: enabled.down, token: enabled.token)
  #expect(try decode.decode(DeviceRelayConfig.self, from: encode.encode(legacy)).sync == nil)
}

private struct NoSyncHub: DeviceTransport {
  let maxEnvelopeBytes = DeviceProtocol.maxEnvelopeBytes
  func send(_ request: SealedDeviceRequest) async throws -> DeviceTransportResponse {
    Issue.record("The local Sync search or detail waited for the hub")
    throw DeviceClientError.transportError("Offline")
  }
}

@Test func syncTextRejectsAPageWithAnUnreadableWithdrawal() async throws {
  let f = try SyncFixture.load()
  let client = try DeviceClient(hubPublicKey: DeviceEnvelope.publicKey(base64URL: f.hub.key),
    deviceID: f.mac.device, keyStore: InMemoryDeviceKeyStore(privateKey: f.privateKey), transport: NoSyncHub())
  let original = f.mac.create.message
  let wrong = SyncText.Delivery(from: original.from, slot: original.slot, rev: 3,
                                deleted: true, envelope: original.envelope)
  let page = SyncText.Response(epoch: f.epoch, generation: f.generation, grant: f.mac.grant.wire.grant,
                               messages: [original, wrong])
  let config = try f.config
  await #expect(throws: SyncText.Failure.invalid) {
    _ = try await client.decodeSyncResponse(page, config: config, device: f.mac.device, now: f.date)
  }
}

@Test func syncTextLocalSearchAndDetailPreferTheFormalRecord() async throws {
  let f = try SyncFixture.load()
  let grant = try f.grant()
  let original = try f.message(f.mac.create, grant: grant)
  let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: folder) }
  let cache = try ProjectionCache(dataDirectory: folder, keyProvider: InMemoryProjectionCacheKeyProvider(),
                                  clock: { f.date })
  let client = try DeviceClient(hubPublicKey: DeviceEnvelope.publicKey(base64URL: f.hub.key),
    deviceID: f.mac.device, keyStore: InMemoryDeviceKeyStore(privateKey: f.privateKey), transport: NoSyncHub())
  let sync = ProjectionSync(client: client, cache: cache, pendingRecords: { [] })
  let scope = "fixture-space"
  _ = try cache.configureSync(scope: scope)
  let fence = try cache.syncPoll(scope: scope, now: f.date).fence
  _ = try cache.applySync(scope: scope, fence: fence, grant: grant, messages: [original], now: f.date)
  let page = try await sync.localSyncSearch(["q": .string("风铃")])
  #expect(page?.records.map(\.id) == [original.id])
  #expect(page?.records.first?.syncPreview == true)
  let detail = try await sync.localSyncRecord(original.id)
  #expect(detail?.records[original.id]?["body"] == original.record["body"])

  var formal = original.record
  formal["body"] = .string("已入库的转写")
  let change: DeviceJSON = .object([
    "epoch": .int(1), "cursor": .int(0), "more": .bool(false), "reset": .bool(false), "changes": .array([]),
    "server_time": .string("2026-12-21T02:00:00Z"), "write_guard": .bool(true),
    "desktop_history": .object(["through": .int(2), "records": .array([.object(formal)])]),
  ])
  let decoder = JSONDecoder()
  _ = try cache.applyPage(decoder.decode(ProjectionPage.self, from: JSONEncoder().encode(change)))
  #expect(try cache.syncRows().isEmpty)
  #expect(try cache.historyRecords().first?["body"] == formal["body"])
  let current = try await sync.localSyncRecord(original.id)
  #expect(current?.records[original.id]?["body"] == formal["body"])
  #expect(current?.records[original.id]?["sync_preview"] == nil)
  let correction = try f.message(f.mac.correct, grant: grant)
  _ = try cache.applySync(scope: scope, fence: fence, grant: grant, messages: [correction], now: f.date)
  #expect(try cache.syncRows().isEmpty)
}

@Test func syncTextCacheClearKeepsOnlyReplayWatermarks() throws {
  let f = try SyncFixture.load()
  let grant = try f.grant()
  let original = try f.message(f.mac.create, grant: grant)
  let corrected = try f.message(f.mac.correct, grant: grant)
  let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: folder) }
  let key = InMemoryProjectionCacheKeyProvider()
  let cache = try ProjectionCache(dataDirectory: folder, keyProvider: key, clock: { f.date })
  let scope = "fixture-space"
  _ = try cache.configureSync(scope: scope)
  let fence = try cache.syncPoll(scope: scope, now: f.date).fence
  _ = try cache.applySync(scope: scope, fence: fence, grant: grant, messages: [original], now: f.date)
  #expect(try cache.retireClearingSyncText())
  #expect(throws: SyncText.Failure.stale) {
    try cache.applySync(scope: scope, fence: fence, grant: grant, messages: [corrected], now: f.date)
  }
  _ = try ProjectionCache.clearLocalCache(in: folder, widgetSnapshotURL: nil, keepDatabase: true)
  let reopened = try ProjectionCache(dataDirectory: folder, keyProvider: key, clock: { f.date })
  _ = try reopened.configureSync(scope: scope)
  let next = try reopened.syncPoll(scope: scope, now: f.date)
  #expect(try reopened.syncRows().isEmpty)
  let duplicate = try reopened.applySync(scope: scope, fence: next.fence, grant: grant, messages: [original, corrected], now: f.date)
  #expect(Set(duplicate.receipts.map(\.rev)) == Set([original.rev, corrected.rev]))
  #expect(try reopened.syncRows().isEmpty)
}

private final class SyncMailboxProtocol: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    do {
      let fixture = try SyncFixture.load()
      let url = try #require(request.url)
      let config = try fixture.config
      let syncPath = "/v1/spaces/\(config.space)/sync"
      #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer \(config.token)")
      let body: Data
      let status: Int
      if url.path == syncPath, request.httpMethod == "GET", url.query != nil {
        #expect(url.query == "wait=20&generation=\(fixture.generation)")
        var reply = fixture.mac.grant.wire
        if request.value(forHTTPHeaderField: fixture.watch.header) == "1" { reply.watch = true }
        body = try JSONEncoder().encode(reply)
        status = 200
      } else if url.path == syncPath + "/ack", request.httpMethod == "POST" {
        #expect(request.value(forHTTPHeaderField: fixture.watch.header) == nil)
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        body = Data(#"{"ok":true}"#.utf8)
        status = 200
      } else if url.path == syncPath && request.httpMethod == "GET" {
        body = Data()
        status = 403
      } else {
        Issue.record("Unexpected Sync mailbox request")
        body = Data()
        status = 400
      }
      let response = try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: body)
      client?.urlProtocolDidFinishLoading(self)
    } catch {
      client?.urlProtocol(self, didFailWithError: error)
    }
  }

  override func stopLoading() {}
}

@Test func syncTextMailboxUsesDeviceScopeAndDistinguishesRevocation() async throws {
  let f = try SyncFixture.load()
  let session = URLSessionConfiguration.ephemeral
  session.protocolClasses = [SyncMailboxProtocol.self]
  let mailbox = SyncTextMailbox(config: try f.config, rateLimit: RelayMailboxRateLimit(clock: { f.date }), session: URLSession(configuration: session))
  let response = try await mailbox.pull(generation: f.generation)
  #expect(response.watch == true)
  let watch = try mailbox.watchRequest(generation: response.generation)
  #expect(watch.url?.absoluteString == "wss://relay.example" + f.watch.path)
  #expect(watch.value(forHTTPHeaderField: "Authorization") == "Bearer \(mailbox.config.token)")
  #expect(throws: (any Error).self) { try mailbox.watchRequest(generation: "?token") }
  let fallback = try await mailbox.pull(generation: f.generation, offerWatch: false)
  #expect(fallback.watch == nil)
  #expect(response.epoch == f.epoch)
  #expect(response.generation == f.generation)
  try await mailbox.acknowledge(.init(generation: f.generation, items: [f.mac.create.message.receipt]))
  await #expect(throws: SyncText.Failure.unauthorized) { try await mailbox.pull(generation: nil) }
}
