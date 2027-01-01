import CollectorCore
import Foundation
import Testing
@testable import Collector

/// Real Swift transport, HTTP handler, media vault and index. Only recognition is scripted.
/// In an isolated collector checkout the test can use the matching Hub sources from another checkout.
struct MediaServiceTests {
  private static let root = ProcessInfo.processInfo.environment["TACIT_TEST_MEDIA_ROOT"].map { URL(fileURLWithPath: $0) } ??
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../..").standardizedFileURL

  @Test(.enabled(if: FileManager.default.fileExists(atPath: root.appendingPathComponent("hub/src/media/service.ts").path),
                 "Requires Hub media sources in this checkout or TACIT_TEST_MEDIA_ROOT"))
  func localImportLinksSearchesRetriesAndDeletesOnlyTheManagedCopy() async throws {
    let env = ProcessInfo.processInfo.environment
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent("media-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? FileManager.default.removeItem(at: temp) }
    let ready = temp.appendingPathComponent("fixture.json")
    let credential = UUID().uuidString
    let process = Process()
    process.currentDirectoryURL = Self.root
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.environment = ["PATH": env["PATH"] ?? "/usr/bin:/bin", "HOME": temp.path,
                           "TMPDIR": temp.path, "TACIT_TEST_AUTH": credential]
    process.arguments = [env["BUN_PATH"] ?? "bun", "-e", """
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { HubDB } from "./hub/src/db.ts";
      import { createHandler } from "./hub/src/server.ts";
      import { fixture } from "./hub/test/helpers.ts";
      import { stopMedia } from "./hub/src/media/service.ts";
      const dir = process.env.TMPDIR;
      const db = new HubDB(join(dir, "history.db"), crypto.randomUUID());
      const anchor = fixture({source:"manual.note",title:"展厅布置",t_start:"2026-02-03T09:00:00+08:00"});
      if (db.ingest([anchor]).accepted !== 1) throw Error("fixture");
      let handle, attempts = 0;
      const endpoint = Bun.serve({hostname:"127.0.0.1", port:0, fetch: async req => {
        const result = await handle(req);
        if (result.status === 206 && new URL(req.url).pathname.endsWith("/original") &&
            req.headers.get("Range")?.startsWith("bytes=0-")) writeFileSync(join(dir,"inspector-read"), "");
        return result;
      }});
      handle = createHandler({db, token:process.env.TACIT_TEST_AUTH, port:endpoint.port,
        mode:"mac",env:{RA_DATA_DIR:dir},settings:{dataDir:dir},
        mediaWorker:async () => {
          if (!attempts++) throw Error("incomplete fixture");
          return {duration_ms:96000,cues:[{kind:"speech",at_ms:3400,end_ms:6200,text:"展厅北门"}]};
        }});
      writeFileSync(join(dir,"fixture.json"), JSON.stringify({port:endpoint.port,id:anchor.id}));
      process.on("SIGTERM", () => { stopMedia(db); endpoint.stop(true); db.close(); process.exit(0); });
      """]
    try process.run()
    defer { if process.isRunning { process.terminate(); process.waitUntilExit() } }
    for _ in 0..<300 where process.isRunning && !FileManager.default.fileExists(atPath: ready.path) {
      try await Task.sleep(for: .milliseconds(20))
    }
    struct Fixture: Decodable { let port: Int; let id: String }
    try #require(process.isRunning && FileManager.default.fileExists(atPath: ready.path))
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: ready))
    let origin = try #require(URL(string: "http://127.0.0.1:\(fixture.port)"))
    let api = HubAPI(base: { origin }, token: { credential })
    let client = try #require(api.localMedia(on: .local))
    let file = temp.appendingPathComponent("展厅讲解.wav")
    let bytes = MediaPlaybackTests.silence(seconds: 96)
    try bytes.write(to: file)
    let input = try MediaImportFile(url: file)
    var metadata = MediaImportOptions()
    let day = try #require(ViewerTime.parse("2026-02-03T09:00:00+08:00"))
    metadata.occurredAt = day
    metadata.title = "展馆讲解"
    metadata.body = "北侧入口"
    metadata.attachTo = fixture.id
    let receipt = try await client.upload(input, options: metadata)
    #expect(!receipt.duplicate && receipt.kind == .audio)
    let id = receipt.id
    func read(_ state: MediaState) async throws -> ImportedMedia {
      for _ in 0..<100 {
        if let item = try await client.items(for: id).first(where: { $0.id == id && $0.state == state }) { return item }
        try await Task.sleep(for: .milliseconds(30))
      }
      throw URLError(.timedOut)
    }
    let failed = try await read(.failed)
    #expect(failed.hasOriginal && failed.attachTo == fixture.id)
    let range = 1_048_560..<1_048_592
    #expect(try await client.original(failed, range: range) == bytes.subdata(in: range))
    #expect(try await client.items(for: fixture.id).map(\.id) == [id])
    try await client.retry(id)
    let recognized = try await read(.ready)
    #expect(recognized.cues?.first?.atMs == 3400)
    let record = try await api.record(id)
    #expect(record.record.mediaGroup == metadata.groupID.uuidString.lowercased())
    #expect(record.record.mediaKind == .audio)
    #expect(recognized.linkedRecords(for: record.record) == [fixture.id])
    let timed = try #require(MediaTranscript(item: recognized, original: record.record.body ?? ""))
    #expect(timed.note == metadata.body)
    let marker = temp.appendingPathComponent("inspector-read")
    try #require(!FileManager.default.fileExists(atPath: marker.path))
    try await MediaRenderingTests.inspectAudio(id: id, api: api, originalRead: marker)
    let duplicate = try await client.upload(input, options: metadata)
    #expect(duplicate.duplicate && duplicate.id == id)
    let search = try await client.attachmentCandidates(query: "展厅北门", cursor: nil)
    #expect(search.records.map(\.id) == [id])
    #expect(try await client.matchesProjection([id], on: day, calendar: .current))
    let diary = try await HTTPViewerDataSource(api: api).readingDiary(day)
    let selection = TimelineDaySelection(diary: diary, isToday: false, now: day.addingTimeInterval(86400))
    #expect(selection.imports.first?.recordIds == [id])
    var privateOptions = metadata
    privateOptions.isPrivate = true
    privateOptions.attachTo = nil
    let privateReceipt = try await client.upload(input, options: privateOptions)
    #expect(privateReceipt.id != id)
    #expect(try await api.record(privateReceipt.id).record.sensitivity == "private")
    let local = try await HTTPViewerDataSource(api: api).readingDiary(day)
    let groups = TimelineDaySelection(diary: local, isToday: false).imports
    #expect(groups.count == 2 && groups.allSatisfy { $0.recordIds?.count == 1 })
    #expect(try await client.group(ids: [id]).map(\.id) == [id])
    #expect(try await !client.matchesProjection([id], on: day, calendar: .current))
    // A local reader can immediately see a private import while the projection is still empty.
    // Reading it must neither publish it to the shared cache nor expose it to a non-private reader.
    let cache = try ProjectionCache(dataDirectory: temp.appendingPathComponent("projection"), widgetSnapshotURL: nil,
                                    keyProvider: InMemoryProjectionCacheKeyProvider(), clock: { day })
    try cache.reset(toEpoch: 1)
    let device = try DeviceClient(hubPublicKeyBase64URL: DeviceProtocol.base64URLEncode(Data(repeating: 6, count: 32)),
      deviceID: "mac-abcdef23", keyStore: InMemoryDeviceKeyStore(), transport: DirectDeviceTransport(origin: origin))
    let sync = ProjectionSync(client: device, cache: cache, clock: { day })
    let http = HTTPViewerDataSource(api: api, clock: { day })
    let reader = CachedViewerDataSource(sync: sync, httpFallback: http, clock: { day })
    let shared = CachedViewerDataSource(sync: sync, httpFallback: http, includePrivate: false, clock: { day })
    let foreground = try await reader.readingDiary(day)
    let visible = TimelineDaySelection(diary: foreground, isToday: true, now: day)
    #expect(Set(visible.imports.flatMap { $0.recordIds ?? [] }) == [id, privateReceipt.id])
    #expect(visible.drafts.contains { $0.recordIds?.contains(fixture.id) == true })
    #expect(try await reader.diary(day)?.drafts?.isEmpty != false)
    #expect(try await shared.readingDiary(day)?.drafts?.isEmpty != false)
    #expect(try cache.get(kind: .day, id: TimelineDay.key(day)) == nil)
    try await client.delete(privateReceipt.id)
    try await client.delete(id)
    #expect(try await client.items(for: fixture.id).isEmpty)
    #expect(try await client.items(for: id).isEmpty)
    await #expect(throws: HubError.self) { try await client.original(recognized, range: 0..<16) }
    #expect(try await api.record(fixture.id).record.title == "展厅布置")
    #expect(try Data(contentsOf: file) == bytes)
    #expect(try await client.matchesProjection([], on: day, calendar: .current))
  }
}
