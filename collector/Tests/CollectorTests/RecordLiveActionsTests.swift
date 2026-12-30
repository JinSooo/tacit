import AppKit
import SwiftUI
import Testing
import CollectorCore
@testable import Collector

private struct RecordDetailFixture: Decodable {
  let origin: URL
  let token: String
  let agentToken: String
  let id: String
  let version: String
  let sentence: String
}

private actor QuoteReplyHold {
  private(set) var arrived = false
  private var release: CheckedContinuation<Void, Never>?
  func hold() async {
    await withCheckedContinuation { release = $0; arrived = true }
  }
  func finish() { release?.resume(); release = nil }
}

@Test func forwardedChatLinkUsesTheConfirmedRecordTargetAndBinding() async throws {
  let id = "01M80JKPMFC0HCJGB4WNR30G2K"
  let binding = HubBinding(generation: 2, target: .local, phase: .local).route
  let api = HubAPI(base: { URL(string: "http://unused.test")! }, token: { nil }, deviceAction: { op, body, _, route in
    #expect(route == binding)
    let reply: [String: DeviceJSON]
    switch op {
    case "wechat.chat-link.get":
      #expect(body == ["id": .string(id)])
      reply = ["link": .object(["chat": .string("合成导出名"), "target": .string("合成 窗口名")])]
    case "wechat.chat-link.undo":
      #expect(body == ["id": .string(id), "target": .string("合成 窗口名")])
      reply = ["undone": .bool(true)]
    default:
      Issue.record("Unexpected device operation \(op)")
      throw CancellationError()
    }
    return DeviceResponsePayload(status: 200, body: reply, bodyData: try JSONEncoder().encode(reply))
  }, hubRoute: { binding })
  let link = try #require(await api.forwardedChatLink(id, on: binding))
  #expect(link.chat == "合成导出名")
  #expect(link.target == "合成 窗口名")
  await #expect(throws: CancellationError.self) { try await api.undoForwardedChatLink(id, link: link, on: .local) }
  try await api.undoForwardedChatLink(id, link: link, on: binding)
}

@MainActor @Test func nativeRecordQuoteAndAgentReadsOverHTTP() async throws {
  guard ProcessInfo.processInfo.environment["TACIT_RECORD_DETAIL_PROCESS_TEST"] == "1" else { return }
  _ = NSApplication.shared
  let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent()
  let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-record-detail-" + UUID().uuidString)
  try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: scratch) }
  let setup = scratch.appendingPathComponent("fixture.json")
  let process = Process()
  let bun = ProcessInfo.processInfo.environment["TACIT_TEST_BUN"] ??
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".bun/bin/bun").path
  process.executableURL = URL(fileURLWithPath: bun)
  process.arguments = [repository.appendingPathComponent("hub/test/record-detail-fixture.ts").path, setup.path]
  process.environment = ["PATH": "/usr/bin:/bin", "TMPDIR": scratch.path]
  process.standardOutput = FileHandle.standardError
  try process.run()
  defer { if process.isRunning { process.terminate() }; process.waitUntilExit() }
  for _ in 0..<200 {
    if FileManager.default.fileExists(atPath: setup.path) || !process.isRunning { break }
    try await Task.sleep(for: .milliseconds(10))
  }

  let fixture = try JSONDecoder().decode(RecordDetailFixture.self, from: Data(contentsOf: setup))
  var token = fixture.token
  let local = HubAPI(base: { fixture.origin }, token: { token })
  let detail = try await local.record(fixture.id)
  let old = try #require(detail.corrections.first { $0.id == fixture.version })
  #expect(detail.current.id != old.id)
  #expect(try await RecordQuote.canSelect(record: detail.record, version: old, project: nil, api: local, binding: .local))

  // Exercise selection and Copy on the same native read-only text control the inspector embeds.
  let pasteboard = NSPasteboard.withUniqueName()
  defer { pasteboard.releaseGlobally() }
  let originalRange = ((detail.record.body ?? "") as NSString).range(of: fixture.sentence)
  let oldRange = ((old.body ?? "") as NSString).range(of: fixture.sentence)
  var copyTask: Task<Void, Error>?
  let field = RecordQuoteField(text: old.body ?? "", label: "Exact text", selection: .constant(NSRange())) { range in
    copyTask = Task {
      try await RecordQuote.copy(record: detail.record, version: old, range: range, project: nil,
        api: local, binding: .local, pasteboard: pasteboard) { true }
    }
  }
  let host = NSHostingView(rootView: field)
  host.frame = NSRect(x: 0, y: 0, width: 540, height: 200)
  host.layoutSubtreeIfNeeded()
  func editor(in view: NSView) -> RecordQuoteField.TextView? {
    (view as? RecordQuoteField.TextView) ?? view.subviews.lazy.compactMap { editor(in: $0) }.first
  }
  let textView = try #require(editor(in: host))
  #expect(!textView.isEditable)
  #expect(textView.string == old.body)
  textView.setSelectedRange(oldRange)
  textView.copy(nil)
  try await #require(copyTask).value
  let copy = try #require(pasteboard.string(forType: .string))
  #expect(copy.hasPrefix(fixture.sentence + "\n\n"))
  #expect(copy.contains(detail.record.source))
  #expect(copy.contains(detail.record.tStart))
  #expect(copy.contains("Record ID: " + fixture.id))
  #expect(copy.contains("Version ID: " + fixture.version))
  #expect(copy.contains(old.tStart))

  let history = try await local.recordAgentReads(fixture.id, cursor: nil, binding: .local)
  #expect(history.reads.map(\.tool) == ["current-read", "claude-code", "codex"])
  #expect(history.reads.map(\.kind) == [.get, .get, .search])
  #expect(history.reads.allSatisfy { ViewerTime.parse($0.at) != nil })
  let fromOld = try await local.recordAgentReads(fixture.version, cursor: nil, binding: .local)
  #expect(fromOld.reads.map(\.tool) == history.reads.map(\.tool))

  @discardableResult func update(_ method: String, _ path: String, _ body: [String: Any]) async throws -> Data {
    var request = URLRequest(url: fixture.origin.appendingPathComponent(path))
    request.httpMethod = method
    request.setValue("Bearer " + fixture.token, forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, response) = try await URLSession.shared.data(for: request)
    try #require((response as? HTTPURLResponse)?.statusCode == 200)
    return data
  }

  func pair() async throws -> (DeviceClient, HubBinding.Remote, String) {
    let data = try await update("POST", "v1/settings/devices/pairing", ["role": "admin"])
    let result = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let invitation = try DevicePairingInvitation.parse(#require(result["uri"] as? String))
    let origin = try #require(invitation.addresses.first { $0.host == "127.0.0.1" })
    let transport = try DirectDeviceTransport(origin: origin)
    let client = DeviceClient(invitation: invitation, keyStore: InMemoryDeviceKeyStore(), transport: transport)
    let paired = try await client.pair(invitation: invitation, deviceName: "Synthetic Mac", platform: .mac)
    let target = try HubBinding.Remote(hubID: invitation.hubID, hubPublicKey: invitation.hubPublicKeyBase64URL)
    return (client, target, paired.deviceID)
  }

  let (device, target, deviceID) = try await pair()
  _ = try await pair()
  let remoteBinding = HubBinding(generation: 1, target: .remote, phase: .committed, remote: target).route
  var route = remoteBinding
  var hold: QuoteReplyHold?
  let remote = HubAPI(base: { fixture.origin }, token: { nil }, deviceAction: { op, body, timeout, _ in
    do {
      let result = try await device.send(op: op, body: body, timeout: timeout)
      if op == "records.quote" { await hold?.hold() }
      return result
    } catch let error as DeviceClientError {
      throw AdaptiveViewerDataSource.mapDeviceError(error)
    }
  }, hubRoute: { route })
  let permissions = TimelineSecurityEventState()
  await permissions.refresh(using: remote)
  #expect(permissions.adminBinding == remoteBinding)
  let recent = try await remote.previewRecentDeletion(minutes: 15, binding: remoteBinding)
  #expect(try await remote.recordAgentReads(fixture.id, cursor: nil, binding: route).reads.map(\.kind) == [.get, .get, .search])
  #expect(try await local.quoteMarkSelection(fixture.id, version: old.id, range: oldRange, binding: .local, marked: true).marked)
  #expect(try await remote.quoteMarkSelection(fixture.id, version: old.id, range: oldRange, binding: route, marked: true).marked)
  #expect(try await remote.quoteMarkSelection(fixture.id, version: old.id, range: oldRange, binding: route).marked)
  var bounds = HubAPI.RecordQuery()
  bounds.source = detail.record.source
  bounds.from = detail.record.tStart
  bounds.to = detail.record.tStart
  let hits = try await remote.quoteMarks(query: "VIOLET rack", bounds: bounds, cursor: nil, binding: route)
  #expect(hits.marks.count == 1)
  let searchHit = try #require(hits.marks.first)
  let oldLink = QuoteMarkLink(id: searchHit.id, binding: route)
  let liveMark = try await remote.quoteMark(oldLink)
  #expect(liveMark.versionId == old.id)
  #expect(liveMark.range == oldRange)
  #expect(liveMark.isIn(detail))
  let reopened = NSHostingView(rootView: RecordQuoteField(text: old.body ?? "", label: "Exact text",
    selection: .constant(liveMark.range)) { _ in })
  reopened.frame = host.frame
  reopened.layoutSubtreeIfNeeded()
  #expect(editor(in: reopened)?.selectedRange() == oldRange)

  #expect(try await local.quoteMarkSelection(fixture.id, version: detail.record.id, range: originalRange, binding: .local, marked: true).marked)
  let originals = try await local.quoteMarks(query: "", bounds: bounds, cursor: nil, binding: .local)
  let originalMark = try #require(originals.marks.first { $0.versionId == detail.record.id })
  let privateLink = QuoteMarkLink(id: originalMark.id, binding: .local)

  let sent = QuoteReplyHold()
  hold = sent
  pasteboard.clearContents()
  pasteboard.setString("sentinel", forType: .string)
  let pending = Task {
    try await RecordQuote.copy(record: detail.record, version: old, range: oldRange, project: nil,
      api: remote, binding: remoteBinding, pasteboard: pasteboard) { true }
  }
  for _ in 0..<200 {
    if await sent.arrived { break }
    try await Task.sleep(for: .milliseconds(10))
  }
  let didReceive = await sent.arrived
  route = .local
  await sent.finish()
  if !didReceive { pending.cancel() }
  try #require(didReceive)
  await #expect(throws: CancellationError.self) { try await pending.value }
  await #expect(throws: CancellationError.self) { _ = try await remote.quoteMark(oldLink) }
  #expect(pasteboard.string(forType: .string) == "sentinel")
  hold = nil
  route = remoteBinding

  try await update("PUT", "v1/settings/devices/\(deviceID)/role", ["role": "view"])
  await permissions.refresh(using: remote)
  #expect(permissions.adminBinding == nil)
  await #expect(throws: HubError.self) { _ = try await remote.previewRecentDeletion(minutes: 15, binding: route) }
  await #expect(throws: HubError.self) { _ = try await remote.forgetRecent(recent, binding: route) }
  await #expect(throws: HubError.self) { _ = try await remote.recordAgentReads(fixture.id, cursor: nil, binding: route) }
  #expect(try await remote.recordQuote(fixture.id, version: old.id, range: oldRange, project: nil, binding: route).text == fixture.sentence)

  let screenID = ULID.make()
  let screenFields: [String: Any] = [
    "id": screenID, "schema": 1, "device": "mac", "source": "mac.screen", "kind": "event",
    "t_start": "2020-01-01T00:00:00Z", "title": "Synthetic window", "body": "",
    "capture": ["method": "ax"], "sensitivity": "normal",
    "context": ["extra": ["body_expired_at": "2020-01-03T00:00:01Z"]],
  ]
  try await update("POST", "v1/ingest", ["device": "mac", "records": [screenFields]])
  #expect(try await local.record(screenID).record.bodyExpired)
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  var staleFields = screenFields
  staleFields["body"] = "Synthetic window text"
  let staleScreen = try decoder.decode(HistoryRecord.self, from: JSONSerialization.data(withJSONObject: staleFields))
  await #expect(throws: RecordQuote.Unavailable.bodyExpired) {
    _ = try await RecordQuote.canSelect(record: staleScreen, version: staleScreen, project: nil, api: local, binding: .local)
  }
  await #expect(throws: RecordQuote.Unavailable.bodyExpired) {
    try await RecordQuote.copy(record: staleScreen, version: staleScreen, range: NSRange(location: 0, length: 9),
      project: nil, api: local, binding: .local, pasteboard: pasteboard) { true }
  }
  #expect(pasteboard.string(forType: .string) == "sentinel")

  token = fixture.agentToken
  await #expect(throws: HubError.self) {
    try await RecordQuote.copy(record: detail.record, version: old, range: oldRange, project: nil,
      api: local, binding: .local, pasteboard: pasteboard) { true }
  }
  token = fixture.token
  await #expect(throws: HubError.self) {
    _ = try await remote.quoteMarkSelection(fixture.id, version: old.id, range: oldRange, binding: route, marked: false)
  }
  #expect(try await remote.quoteMark(oldLink).isIn(detail))
  try await local.deleteRecord(old.id)
  await #expect(throws: HubError.self) { _ = try await remote.quoteMark(oldLink) }
  await #expect(throws: HubError.self) {
    _ = try await RecordQuote.canSelect(record: detail.record, version: old, project: nil, api: local, binding: .local)
  }
  await #expect(throws: HubError.self) {
    try await RecordQuote.copy(record: detail.record, version: old, range: oldRange, project: nil,
      api: local, binding: .local, pasteboard: pasteboard) { true }
  }
  try await update("POST", "v1/records", [
    "id": ULID.make(), "schema": 1, "device": "mac", "source": "manual.correction", "kind": "event",
    "t_start": "2026-11-08T11:00:00+08:00", "title": "Private fixture", "body": "Synthetic correction",
    "capture": ["method": "manual"], "sensitivity": "private", "corrects": fixture.id,
  ])
  await #expect(throws: HubError.self) {
    try await RecordQuote.copy(record: detail.record, version: detail.record, range: originalRange, project: nil,
      api: local, binding: .local, pasteboard: pasteboard) { true }
  }
  await #expect(throws: HubError.self) { _ = try await local.recordAgentReads(fixture.id, cursor: nil, binding: .local) }
  await #expect(throws: HubError.self) {
    _ = try await RecordQuote.canSelect(record: detail.record, version: detail.record, project: nil, api: remote, binding: route)
  }
  await #expect(throws: HubError.self) { _ = try await local.quoteMark(privateLink) }
  #expect(try await local.quoteMarks(query: "", bounds: bounds, cursor: nil, binding: .local).marks.isEmpty)
  #expect(pasteboard.string(forType: .string) == "sentinel")
}

@MainActor @Test func expiredScreenWireDistinguishesMissingTextAndWithdrawnQuote() throws {
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let record = try decoder.decode(HistoryRecord.self, from: Data("""
  {"id":"synthetic","source":"mac.screen","t_start":"2020-01-01T00:00:00Z","body":"","body_expired":true}
  """.utf8))
  let quote = try decoder.decode(RecordQuote.self, from: Data("""
  {"record_id":"synthetic","version_id":"synthetic","text":"","source":"mac.screen","t_start":"2020-01-01T00:00:00Z","version_source":"mac.screen","version_time":"2020-01-01T00:00:00Z","body_expired":true}
  """.utf8))
  #expect(record.bodyExpired)
  #expect(quote.bodyExpired == true)
}
