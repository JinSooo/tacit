@testable import CollectorCore
import Foundation
import Testing
@testable import Collector

struct MediaFixture: Decodable {
  struct State: Decodable { let state: MediaState; let saved: Bool; let retry: Bool }
  struct Info: Decodable { let items: [ImportedMedia] }
  let source: String
  let extensions: [String: [String]]
  let states: [State]
  let linkedPassages: [String: ImportedMedia.Match]
  let info: Info

  static func load() throws -> (MediaFixture, [String: Any]) {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/media-import.json").standardizedFileURL
    let data = try Data(contentsOf: url)
    return (try HubJSON.decoder().decode(Self.self, from: data), try #require(JSONSerialization.jsonObject(with: data) as? [String: Any]))
  }
}

@Suite(.serialized) struct MediaImportTests {
  @Test func linkedSpeechKeepsTheRevisionAndRejectsAChangedUtterance() throws {
    let (fixture, _) = try MediaFixture.load()
    let talk = try #require(fixture.linkedPassages["conversation"])
    let search = try #require(talk.speechFocus)
    #expect(search.version == talk.versionId)
    #expect(search.participantLine == 2)
    #expect(search.mediaAtMs == nil)
    let focus = try #require(fixture.linkedPassages["imported"]?.speechFocus)
    let movie = try #require(fixture.info.items.first)
    let cue = try #require(focus.selectedSpeech(in: movie))
    #expect(cue.atMs == 3400)
    #expect(focus.matchRange(in: cue.text) == nil)
    let changed = RecordSearchFocus(version: movie.id, query: "另一句话", mediaAtMs: cue.atMs)
    #expect(changed.selectedSpeech(in: movie) == nil)
    let other = RecordSearchFocus(version: talk.recordId, query: focus.query, mediaAtMs: cue.atMs)
    #expect(other.selectedSpeech(in: movie) == nil)
  }

  @Test func matchesSharedFormatsStatesAndMetadata() throws {
    let (fixture, json) = try MediaFixture.load()
    #expect(ImportedMedia.source == fixture.source)
    #expect(ImportedMedia.sizes.upperBound == json["max_bytes"] as? Int)
    #expect(Dictionary(uniqueKeysWithValues: MediaKind.allCases.map { ($0.rawValue, $0.extensions) }) == fixture.extensions)
    for state in fixture.states {
      #expect(state.state.saved == state.saved)
      #expect(state.state.canRetry == state.retry)
    }
    let metadata = try #require(json["metadata"] as? [String: Any])
    let url = try sample("demo.mp4", bytes: Data(repeating: 1, count: 148932))
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    let file = try MediaImportFile(url: url)
    var options = MediaImportOptions()
    options.groupID = try #require(UUID(uuidString: "9f634ad1-2a31-4cc1-9fa4-16630d29342a"))
    options.title = "展厅入口"
    options.body = "第二版演示"
    let result = try #require(JSONSerialization.jsonObject(with: options.metadata(for: file)) as? NSDictionary)
    #expect(result.isEqual(to: metadata))
    #expect(file.kind == .video)
    let item = try #require(fixture.info.items.first)
    #expect(item.hasOriginal)
    #expect(item.cues?.map(\.atMs) == [3400, 18000])
    #expect(item.durationMs == 25_000)
  }

  @Test func streamsEachChunkWithItsConfirmedOffsetAndNoPath() async throws {
    let url = try sample("讲解.MP3", bytes: Data(0..<11))
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    let client = try #require(MediaStub.api().localMedia(on: .local))
    var options = MediaImportOptions()
    options.isPrivate = true
    options.occurredAt = Date(timeIntervalSince1970: 1_700_000_000)
    options.attachTo = MediaStub.id
    let saved = try await client.upload(MediaImportFile(url: url), options: options)
    #expect(saved.duplicate && saved.id == MediaStub.id && saved.state == .processing)
    let requests = MediaStub.received
    #expect(requests.map(\.path) == ["/v1/media/import", "/v1/media/upload/batch?offset=0",
                                    "/v1/media/upload/batch?offset=4", "/v1/media/upload/batch?offset=8"])
    #expect(requests.dropFirst().map(\.body) == [Data(0..<4), Data(4..<8), Data(8..<11)])
    #expect(requests.dropFirst().allSatisfy { $0.method == "PUT" && $0.type == "application/octet-stream" })
    let first = try #require(requests.first)
    #expect(first.method == "POST" && first.type == "application/json")
    #expect(!String(decoding: first.body, as: UTF8.self).contains(url.deletingLastPathComponent().path))
    let fields = try #require(JSONSerialization.jsonObject(with: first.body) as? [String: Any])
    #expect(fields["sensitivity"] as? String == "private")
    #expect(fields["file_name"] as? String == "讲解.MP3")
    #expect(fields["attach_to"] as? String == MediaStub.id)
    #expect((fields["occurred_at"] as? String).flatMap { ViewerTime.parse($0) } == options.occurredAt)
    #expect(fields["title"] == nil && fields["body"] == nil)
  }

  @Test func stopsAtUnconfirmedBytesOrAChangedFile() async throws {
    let url = try sample("clip.wav", bytes: Data(0..<9))
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    let file = try MediaImportFile(url: url)
    for mode: MediaStub.Mode in [.badOffset, .badChunk, .failedLast, .noReceipt, .badUploadPath] {
      let client = try #require(MediaStub.api(mode).localMedia(on: .local))
      await #expect(throws: (any Error).self) { try await client.upload(file, options: .init()) }
      let count = mode == .badOffset ? 2 : mode == .failedLast || mode == .noReceipt ? 4 : 1
      #expect(MediaStub.received.count == count)
    }
    let client = try #require(MediaStub.api().localMedia(on: .local))
    try Data(1..<10).write(to: url, options: .atomic)
    await #expect(throws: MediaImportFile.Failure.changed) { try await client.upload(file, options: .init()) }
    #expect(MediaStub.received.isEmpty)
    try Data().write(to: url)
    #expect(throws: MediaImportFile.Failure.empty) { try MediaImportFile(url: url) }
    #expect(throws: MediaImportFile.Failure.unsupported) { try MediaImportFile(url: url.appendingPathExtension("txt")) }
    let link = url.deletingLastPathComponent().appendingPathComponent("link.wav")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: url)
    #expect(throws: MediaImportFile.Failure.unreadable) { try MediaImportFile(url: link) }
  }

  @Test func pinsOneLocalBindingAndChecksEveryTransfer() async throws {
    let url = try sample("clip.wav", bytes: Data(0..<9))
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    let gate = RemoteSwitchWriteGate()
    let api = MediaStub.api(gate: gate)
    let client = try #require(api.localMedia(on: .local))
    let file = try MediaImportFile(url: url)
    await #expect(throws: CancellationError.self) {
      try await client.upload(file, options: .init()) { _ in
        MediaStub.route = HubBinding(generation: 1, target: .local, phase: .local).route
      }
    }
    #expect(MediaStub.received.count == 2 && gate.isIdle)
    #expect(api.localMedia(on: .local) == nil)
    let key = Data(repeating: 4, count: 32)
    let remote = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key),
                                       hubPublicKey: DeviceProtocol.base64URLEncode(key))
    MediaStub.route = HubBinding(generation: 2, target: .remote, phase: .committed, remote: remote).route
    #expect(api.localMedia(on: MediaStub.route) == nil)
    await #expect(throws: CancellationError.self) { try await client.delete(MediaStub.id) }
    MediaStub.route = .local
    MediaStub.origin = URL(string: "https://example.invalid")!
    #expect(api.localMedia(on: .local) == nil)
    await #expect(throws: CancellationError.self) { try await client.retry(MediaStub.id) }
    #expect(MediaStub.received.count == 2)
    let next = try #require(MediaStub.api(gate: gate).localMedia(on: .local))
    gate.setPaused(true)
    await #expect(throws: RemoteSwitchWriteGate.Paused.self) { try await next.upload(file, options: .init()) }
    #expect(MediaStub.received.isEmpty)
  }

  @Test func readsExactRangesThenRetriesAndDeletesOnlyTheTacitCopy() async throws {
    let client = try #require(MediaStub.api().localMedia(on: .local))
    let items = try await client.items(for: MediaStub.id)
    let item = try #require(items.first)
    #expect(try await client.original(item, range: 7..<13) == Data(7..<13))
    #expect(MediaStub.received.last?.range == "bytes=7-12")
    try await client.retry(item.id)
    #expect(MediaStub.received.last?.path == "/v1/media/\(item.id)/retry")
    try await client.delete(item.id)
    #expect(try await client.items(for: MediaStub.id).isEmpty)
    #expect(MediaStub.received.map(\.method) == ["GET", "GET", "POST", "DELETE", "GET"])
    await #expect(throws: HubError.self) { try await client.delete("../other") }
    let broken = try #require(MediaStub.api(.badRange).localMedia(on: .local))
    await #expect(throws: HubError.self) { try await broken.original(item, range: 7..<13) }
  }

  @Test @MainActor func retriesOnlyUnconfirmedFilesAndKeepsPrivateAttachmentAndBatchIdentity() async throws {
    let first = try sample("first.wav", bytes: Data(0..<9))
    let folder = first.deletingLastPathComponent()
    defer { try? FileManager.default.removeItem(at: folder) }
    let second = folder.appendingPathComponent("second.mp3")
    try Data(1...10).write(to: second)
    let chosen = try HubJSON.decoder().decode(HistoryRecord.self, from: Data(#"""
      {"id":"01K6400000000000000000000B","title":"谈话","t_start":"2026-04-08T20:30:00Z","source":"mac.audio","sensitivity":"private"}
      """#.utf8))
    let client = try #require(MediaStub.api(.secondUploadFails).localMedia(on: .local))
    let batch = MediaImportBatch(binding: .local, client: client, urls: [first, first, second, folder.appendingPathComponent("bad.txt")],
                                 attachment: chosen)
    await batch.prepare()
    try #require(batch.entries.count == 3)
    #expect(batch.requiresPrivate && batch.canSubmit)
    var updates = 0
    batch.submit { updates += 1 }
    batch.submit { Issue.record("A second click started a concurrent upload") }
    for _ in 0..<200 where batch.phase == .saving { try await Task.sleep(for: .milliseconds(10)) }
    try #require(batch.phase == .finished && updates == 1)
    if case .saved = batch.entries[0].state {} else { Issue.record("First file should be saved") }
    if case .failed = batch.entries[1].state {} else { Issue.record("Expected per-file error") }
    if case .invalid = batch.entries[2].state {} else { Issue.record("Unsupported file should not be uploaded") }
    try #require(batch.canSubmit)
    batch.submit { updates += 1 }
    for _ in 0..<200 where batch.phase == .saving { try await Task.sleep(for: .milliseconds(10)) }
    #expect(batch.phase == .finished && !batch.canSubmit && updates == 2)
    let metadata = try MediaStub.received.filter { $0.method == "POST" }.map { request in
      try #require(JSONSerialization.jsonObject(with: request.body) as? [String: Any])
    }
    #expect(metadata.compactMap { $0["file_name"] as? String } == ["first.wav", "second.mp3", "second.mp3"])
    for fields in metadata {
      #expect(fields["group_id"] as? String == batch.id.uuidString.lowercased())
      #expect(fields["sensitivity"] as? String == "private")
      #expect(fields["attach_to"] as? String == chosen.id)
      let time = try #require(fields["occurred_at"] as? String)
      #expect(ViewerTime.parse(time) != nil)
    }
    #expect(try Data(contentsOf: first) == Data(0..<9))
  }

  @Test @MainActor func dragOpensOneBatchAndChangingBindingsClosesItBeforeAnyRead() throws {
    let suite = "MediaImportTests.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: MediaStub.api(), device: "fixture", controls: nil, preferences: defaults)
    let file = URL(fileURLWithPath: "/fixture/drop.mp3")
    let day = try #require(ViewerTime.parse("2026-04-10T12:00:00+08:00"))
    store.reviewDay = day
    store.beginMediaImport([file])
    let opened = try #require(store.mediaImport)
    #expect(opened.entries.map(\.url) == [file])
    #expect(Calendar.current.isDate(opened.times.start.date, inSameDayAs: day))
    #expect(!store.canBeginMediaImport)
    MediaStub.route = HubBinding(generation: 19, target: .local, phase: .local).route
    store.resetForBindingChange()
    #expect(store.mediaImport == nil && !opened.client.isCurrent)
    let key = Data(repeating: 6, count: 32)
    let remote = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key),
                                       hubPublicKey: DeviceProtocol.base64URLEncode(key))
    MediaStub.route = HubBinding(generation: 20, target: .remote, phase: .committed, remote: remote).route
    store.beginMediaImport([file])
    #expect(store.mediaImport == nil && !store.canBeginMediaImport)
    #expect(MediaStub.received.isEmpty)
  }

  @Test func resolvesLinkedConversationMembersAndRespectsFilteredGroups() async throws {
    let client = try #require(MediaStub.api().localMedia(on: .local))
    let other = "01K6400000000000000000000B"
    let attached = try await client.linked(to: other, conversation: [MediaStub.id, other, MediaStub.id])
    #expect(attached.map(\.id) == [MediaStub.id])
    #expect(MediaStub.received.map(\.path) == ["/v1/media/\(other)", "/v1/media/\(MediaStub.id)"])
    #expect(try await client.group(ids: [MediaStub.id]).map(\.id) == [MediaStub.id])
    let page = try await client.attachmentCandidates(query: "C++", cursor: "a+b")
    #expect(page.records.isEmpty)
    let query = try #require(MediaStub.received.last?.path)
    #expect(query.contains("q=C%2B%2B") && query.contains("cursor=a%2Bb"))
    #expect(try await client.matchesProjection([], on: Date(), calendar: .current))
    #expect(try await !client.matchesProjection([MediaStub.id], on: Date(), calendar: .current))
  }

  private func sample(_ name: String, bytes: Data) throws -> URL {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let file = dir.appendingPathComponent(name)
    try bytes.write(to: file)
    return file
  }
}

/// All requests, including those meant to fail, terminate in memory.
private final class MediaStub: URLProtocol, @unchecked Sendable {
  static let id = "01K6400000000000000000000A"
  static let credential = UUID().uuidString
  enum Mode { case ok, badOffset, badChunk, badUploadPath, failedLast, noReceipt, badRange, secondUploadFails }
  struct Request {
    var method: String
    var path: String
    var type: String?
    var range: String?
    var body: Data
  }
  nonisolated(unsafe) static var origin = URL(string: "http://127.0.0.1:47101")!
  nonisolated(unsafe) static var route = HubBinding.Route.local
  nonisolated(unsafe) static var received: [Request] = []
  nonisolated(unsafe) static var mode = Mode.ok
  static func api(_ mode: Mode = .ok, gate: RemoteSwitchWriteGate? = nil) -> HubAPI {
    origin = URL(string: "http://127.0.0.1:47101")!
    received = []
    route = .local
    self.mode = mode
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Self.self]
    return HubAPI(base: { origin }, token: { credential }, configuration: config,
                  deviceAction: { _, _, _, _ in Issue.record("Unexpected device operation"); throw CancellationError() },
                  hubRoute: { route }, writeGate: gate)
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    guard let url = request.url, request.value(forHTTPHeaderField: "Authorization") == "Bearer " + Self.credential,
          !url.absoluteString.contains(Self.credential), url.host == "127.0.0.1",
          request.value(forHTTPHeaderField: "Cache-Control") == "no-store" else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    let path = url.path + (url.query.map { "?" + $0 } ?? "")
    let range = request.value(forHTTPHeaderField: "Range")
    Self.received.append(.init(method: request.httpMethod ?? "", path: path,
                               type: request.value(forHTTPHeaderField: "Content-Type"), range: range, body: payload()))
    let id = Self.id
    var headers: [String: String] = [:]
    var status = 200
    var data: Data
    switch (request.httpMethod, path) {
    case ("POST", "/v1/media/import"):
      let size = Self.mode == .badChunk ? 0 : 4
      let upload = Self.mode == .badUploadPath ? "../bad" : "batch"
      data = Data("{\"chunk_size\":\(size),\"upload\":\"\(upload)\"}".utf8)
    case ("PUT", "/v1/media/upload/batch?offset=0"):
      data = Data((Self.mode == .badOffset ? #"{"offset":5}"# : #"{"offset":4}"#).utf8)
    case ("PUT", "/v1/media/upload/batch?offset=4"): data = Data(#"{"offset":8}"#.utf8)
    case ("PUT", "/v1/media/upload/batch?offset=8"):
      let second = Self.mode == .secondUploadFails && Self.received.count(where: { $0.method == "POST" }) == 2
      status = Self.mode == .failedLast || second ? 500 : 201
      data = Data((Self.mode == .noReceipt ? #"{"offset":9}"# :
        #"{"id":"\#(id)","kind":"audio","state":"processing","duplicate":true}"#).utf8)
    case ("GET", "/v1/media/\(id)"):
      if !Self.received.contains(where: { $0.method == "DELETE" }),
         let (_, json) = try? MediaFixture.load(), let info = json["info"], let bytes = try? JSONSerialization.data(withJSONObject: info) {
        data = bytes
      } else { data = Data(#"{"items":[]}"#.utf8) }
    case ("GET", "/v1/media/01K6400000000000000000000B"): data = Data(#"{"items":[]}"#.utf8)
    case ("GET", _) where url.path == "/v1/records": data = Data(#"{"records":[]}"#.utf8)
    case ("GET", "/v1/media/\(id)/original") where range == "bytes=7-12":
      status = 206
      headers["Content-Range"] = Self.mode == .badRange ? "bytes 6-11/148932" : "bytes 7-12/148932"
      data = Data(7..<13)
    case ("POST", "/v1/media/\(id)/retry"), ("DELETE", "/v1/media/\(id)"): data = Data("{}".utf8)
    default: status = 404; data = Data()
    }
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: headers)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }

  private func payload() -> Data {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return Data() }
    stream.open()
    defer { stream.close() }
    var bytes = [UInt8](repeating: 0, count: 4096), data = Data()
    while true {
      let count = stream.read(&bytes, maxLength: bytes.count)
      if count <= 0 { return data }
      data.append(contentsOf: bytes.prefix(count))
    }
  }
}
