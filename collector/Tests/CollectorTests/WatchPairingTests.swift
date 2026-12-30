import Foundation
import Testing
@testable import Collector
@testable import CollectorCore

private struct Examples: Decodable {
  let now: String
  let waiting, verify, approved, paired, idle, replaced: WatchPairing.Reply
  let watch: DeviceSettings.Device
  let invalidCodes, invalidAddresses, validAddresses: [String]
  static func load() throws -> Self {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/watch-desktop-pairing.json").standardizedFileURL
    return try HubJSON.decoder().decode(Self.self, from: Data(contentsOf: file))
  }
  var time: Date { ViewerTime.parse(now)! }
  func reply(_ state: String, code: String? = nil, device: String? = nil) -> WatchPairing.Reply {
    .init(state: state, session: waiting.session, expiresAt: waiting.expiresAt, addrs: [], code: code, deviceId: device, ok: nil)
  }
}

@MainActor struct WatchPairingTests {
  @Test func pairingNeedsAVisibleMatchingCodeAndBothApprovals() async throws {
    let f = try Examples.load()
    var calls: [WatchPairing.Action] = []
    var reply = f.waiting
    let model = WatchPairing(now: { f.time }) { calls.append($0); return reply }
    await model.refresh()
    #expect(calls.isEmpty)
    await model.start()
    #expect(model.step == .waiting(["192.168.1.46", "192.168.204.176:49152"]))
    await model.approve("00734186")
    #expect(calls == [.create])
    reply = f.verify
    await model.refresh()
    #expect(model.step == .verify("00734186"))
    await model.approve("00734185")
    #expect(calls == [.create, .read])
    reply = f.approved
    await model.approve("00734186")
    #expect(model.step == .approved("00734186"))
    await model.approve("00734186")
    reply = f.paired
    await model.refresh()
    #expect(model.step == .paired)
    #expect(model.expires == nil)
    await model.refresh()
    model.dismiss()
    #expect(calls == [.create, .read, .approve("desk-sample", "00734186"), .read])
  }

  @Test func replacedExpiredAndMalformedRepliesWithdrawTheComparison() async throws {
    let f = try Examples.load()
    var invalid = [f.idle, f.replaced, f.reply("unknown"), f.reply("paired", device: "mac-ax6bcd27"),
                   f.reply("approved", code: "00999999"), f.reply("waiting")]
    invalid += f.invalidCodes.map { f.reply("verify", code: $0) }
    for other in invalid {
      var next = f.waiting
      var calls: [WatchPairing.Action] = []
      let model = WatchPairing(now: { f.time }) { calls.append($0); return next }
      await model.start()
      next = f.verify
      await model.refresh()
      next = other
      await model.refresh()
      await model.approve("00734186")
      await model.refresh()
      #expect(calls == [.create, .read, .read])
      #expect(model.step.code == nil && model.step != .paired && model.expires == nil)
      next = f.waiting
      await model.start()
      #expect(model.step == .waiting(f.waiting.addrs!))
      #expect(!calls.contains(.cancel("other-desk-sample")))
    }
    var now = f.time
    let model = WatchPairing(now: { now }) { action in
      if case .approve = action { Issue.record("An expired code must never be submitted") }
      return action == .create ? f.waiting : f.verify
    }
    await model.start()
    await model.refresh()
    now = try #require(model.expires)
    await model.approve("00734186")
    #expect(model.step == .stopped(.expired))
  }

  @Test func lostApprovalIsReadBackAndConflictsNeverReplayIt() async throws {
    let f = try Examples.load()
    for status in [0, 409] {
      var read = f.verify
      var count = 0
      let model = WatchPairing(now: { f.time }) { action in
        switch action {
        case .create: return f.waiting
        case .read: return read
        case .approve: count += 1; throw HubError(status: status)
        case .cancel: throw CancellationError()
        }
      }
      await model.start()
      await model.refresh()
      await model.approve("00734186")
      await model.approve("00734186")
      if status == 0 { #expect(model.warning == .checking) }
      read = f.paired
      await model.refresh()
      #expect(model.step == (status == 0 ? .paired : .stopped(.ended)))
      #expect(count == 1)
    }
  }

  @Test func createNeedsItsOwnReplyAndFiltersUnusableAddresses() async throws {
    let f = try Examples.load()
    var attempts = 0
    var calls: [WatchPairing.Action] = []
    let model = WatchPairing(now: { f.time }) { action in
      calls.append(action)
      guard action == .create else { return f.idle }
      attempts += 1
      if attempts == 1 { throw URLError(.timedOut) }
      let valid = attempts == 2 ? [] : f.validAddresses
      return .init(state: "waiting", session: f.waiting.session, expiresAt: f.waiting.expiresAt,
                   addrs: f.invalidAddresses + valid + valid, code: nil, deviceId: nil, ok: nil)
    }
    await model.start()
    await model.refresh()
    #expect(model.step == .stopped(.unavailable))
    #expect(calls == [.create])
    await model.start()
    #expect(model.step == .stopped(.noAddress))
    await model.start()
    #expect(model.step == .waiting(f.validAddresses))
    #expect(calls == [.create, .create, .cancel("desk-sample"), .create])
  }

  @Test func readFailurePausesConfirmationAndCannotReopenAnApprovedCode() async throws {
    let f = try Examples.load()
    var unavailable = false
    var approvals = 0
    let model = WatchPairing(now: { f.time }) { action in
      switch action {
      case .create: return f.waiting
      case .read:
        if unavailable { throw URLError(.timedOut) }
        return f.verify
      case .approve: approvals += 1; return f.approved
      case .cancel: return f.idle
      }
    }
    await model.start()
    await model.refresh()
    unavailable = true
    await model.refresh()
    await model.approve("00734186")
    #expect(model.warning == .checking && approvals == 0)
    unavailable = false
    await model.refresh()
    #expect(model.warning == nil)
    await model.approve("00734186")
    #expect(model.step == .approved("00734186"))
    await model.refresh()
    await model.approve("00734186")
    #expect(model.step == .stopped(.ended) && approvals == 1)
  }

  @Test func canCloseWhileCreatingAndCancelOnlyTheLateSession() async throws {
    let f = try Examples.load()
    let gate = AsyncStream<Void>.makeStream()
    defer { gate.continuation.finish() }
    var calls: [WatchPairing.Action] = []
    let model = WatchPairing(now: { f.time }) { action in
      calls.append(action)
      if action == .create {
        for await _ in gate.stream { break }
        return f.waiting
      }
      return f.idle
    }
    let creation = Task { await model.start() }
    for _ in 0..<100 where calls.isEmpty { await Task.yield() }
    try #require(calls == [.create])
    #expect(await model.cancel())
    gate.continuation.finish()
    await creation.value
    await model.refresh()
    #expect(model.expires == nil)
    #expect(calls == [.create, .cancel("desk-sample")])
  }

  @Test func unsupportedServiceNeedsAnUpdateAndNeverFallsBackToOrdinaryPairing() async {
    let model = WatchPairing { action in
      #expect(action == .create)
      throw HubError(status: 404)
    }
    await model.start()
    await model.refresh()
    #expect(model.step == .stopped(.updateRequired))
  }

  @Test func expiryRemainsVisibleUnlessTheWatchFinishedInTime() async throws {
    let f = try Examples.load()
    for final in [f.idle, f.paired] {
      var now = f.time
      let model = WatchPairing(now: { now }) { action in
        switch action {
        case .create: return f.waiting
        case .read: return now == f.time ? f.verify : final
        case .approve: return f.approved
        case .cancel: return f.idle
        }
      }
      await model.start()
      await model.refresh()
      await model.approve("00734186")
      now = try #require(model.expires)
      await model.refresh()
      #expect(model.step == (final.state == "paired" ? .paired : .stopped(.expired)))
    }
  }

  @Test func lateReadCannotUndoApprovalOrCancellation() async throws {
    let f = try Examples.load()
    var pending: CheckedContinuation<WatchPairing.Reply, Never>?
    var pause = false
    var attempts = 0
    let model = WatchPairing(now: { f.time }) { action in
      switch action {
      case .create: return f.waiting
      case .read:
        if pause { return await withCheckedContinuation { pending = $0 } }
        return f.verify
      case .approve: return f.approved
      case .cancel(let id):
        #expect(id == "desk-sample")
        attempts += 1
        if attempts == 1 { throw URLError(.timedOut) }
        return try HubJSON.decoder().decode(WatchPairing.Reply.self, from: Data(#"{"ok":true}"#.utf8))
      }
    }
    await model.start()
    await model.refresh()
    pause = true
    let poll = Task { await model.refresh() }
    for _ in 0..<100 where pending == nil { await Task.yield() }
    let suspended = try #require(pending)
    await model.approve("00734186")
    suspended.resume(returning: f.verify)
    await poll.value
    #expect(model.step == .approved("00734186"))
    #expect(await model.cancel() == false)
    #expect(model.warning == .cancelFailed)
    #expect(await model.cancel())
    model.dismiss()
    await model.refresh()
    #expect(attempts == 2)
  }

  @Test func watchListAllowsNamesAndRemovalOnly() throws {
    let watch = try Examples.load().watch
    let settings = DeviceSettings(hubId: nil, lan: .init(open: false, port: 47824, addrs: []), pairing: nil, devices: [watch])
    #expect(settings.displayedDevices.map(\.id) == [watch.id])
    #expect(settings.displayNames[watch.id] == "Apple Watch")
    #expect(settings.relayPeerCount == 0)
    #expect(watch.offeredRoles(isCurrent: false).isEmpty)
    #expect(watch.canRemove(isCurrent: false))
    #expect(HistoryDeviceFilter.label(watch.id) == "Apple Watch")
    var invalid = watch
    invalid.role = .admin
    let wrongRole = DeviceSettings(hubId: nil, lan: settings.lan, pairing: nil, devices: [invalid])
    #expect(wrongRole.displayedDevices.isEmpty)
    #expect(!DeviceSettings.isWatchID("mac-ax6bcd27"))
  }

  @Test func nativeCallsAreLocalBoundAndSeparateFromOrdinaryInvites() async throws {
    var route = HubBinding.Route.local
    var origin = URL(string: "http://127.0.0.1:47823")!
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [WatchRequestStub.self]
    let api = HubAPI(base: { origin }, token: { WatchRequestStub.credential }, configuration: config, busyRetryDelays: [],
                     deviceAction: { _, _, _, _ in Issue.record("Unexpected device operation"); throw CancellationError() },
                     hubRoute: { route })
    let binding = try #require(api.watchPairingBinding)
    #expect(try await api.watchPairing(.create, on: binding).state == "waiting")
    #expect(try await api.watchPairing(.read, on: binding).state == "verify")
    #expect(try await api.watchPairing(.approve("desk-sample", "00734186"), on: binding).state == "approved")
    #expect(try await api.watchPairing(.cancel("desk-sample"), on: binding).ok == true)
    try await api.renameDevice("watch-ax6bcd27", name: "Studio watch", on: binding)
    try await api.removeDevice("watch-ax6bcd27", on: binding)
    await #expect(throws: HubError.self) { try await api.removeDevice("watch-ax6bcd27") }
    route = HubBinding(generation: 7, target: .local, phase: .local).route
    await #expect(throws: HubError.self) { try await api.watchPairing(.create, on: binding) }
    await #expect(throws: HubError.self) { try await api.removeDevice("watch-ax6bcd27", on: binding) }
    let key = Data(repeating: 17, count: 32)
    let remote = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key), hubPublicKey: DeviceProtocol.base64URLEncode(key))
    route = HubBinding(generation: 8, target: .remote, phase: .committed, remote: remote).route
    #expect(api.watchPairingBinding == nil)
    await #expect(throws: HubError.self) { try await api.watchPairing(.read, on: route) }
    await #expect(throws: HubError.self) { try await api.renameDevice("watch-ax6bcd27", name: "Studio watch", on: route) }
    await #expect(throws: HubError.self) { try await api.removeDevice("watch-ax6bcd27", on: route) }
    route = .local
    origin = URL(string: "https://example.invalid")!
    #expect(api.watchPairingBinding == nil)
    await #expect(throws: HubError.self) { try await api.watchPairing(.read, on: route) }
  }
}

/// URLProtocol handles every request in memory. This test never starts a listener.
private final class WatchRequestStub: URLProtocol, @unchecked Sendable {
  static let credential = UUID().uuidString
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let root = "/v1/settings/devices/watch"
    let url = request.url!
    let body = payload().flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
    let json: String
    switch (request.httpMethod, url.path) {
    case ("POST", root) where body == [:]: json = #"{"state":"waiting"}"#
    case ("GET", root) where body == nil: json = #"{"state":"verify"}"#
    case ("POST", root + "/approve") where body == ["session": "desk-sample", "code": "00734186"]: json = #"{"state":"approved"}"#
    case ("POST", root + "/cancel") where body == ["session": "desk-sample"]: json = #"{"ok":true}"#
    case ("PUT", root + "-ax6bcd27/name") where body == ["name": "Studio watch"]: json = #"{"ok":true}"#
    case ("DELETE", root + "-ax6bcd27") where body == nil: json = #"{"ok":true}"#
    default: json = "{}"
    }
    let authorized = request.value(forHTTPHeaderField: "Authorization") == "Bearer " + Self.credential
    let ok = authorized && url.host == "127.0.0.1" && url.query == nil && json != "{}"
    client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: ok ? 200 : 400, httpVersion: nil, headerFields: nil)!,
                        cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(json.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  private func payload() -> Data? {
    if let data = request.httpBody { return data }
    guard let stream = request.httpBodyStream else { return nil }
    stream.open()
    defer { stream.close() }
    var bytes = [UInt8](repeating: 0, count: 1024)
    let count = stream.read(&bytes, maxLength: bytes.count)
    return count > 0 ? Data(bytes.prefix(count)) : nil
  }
}
