import AppKit
import SwiftUI
import Foundation
import Testing
@testable import AudioStore
@testable import Collector
@testable import CollectorCore

@MainActor @Suite struct MacReaderTests {
  typealias Object = MacReader.Object

  @Test func smallDisplayKeepsWindowControlsInsideTheWorkAreaAfterRestore() {
    _ = NSApplication.shared
    let visible = NSRect(x: -1024, y: 73, width: 1024, height: 670)
    let window = NSWindow(contentRect: NSRect(x: -1200, y: 0, width: 1360, height: 880),
                          styleMask: [.titled, .closable, .resizable, .fullSizeContentView], backing: .buffered, defer: true)
    window.isReleasedWhenClosed = false
    defer { window.close() }
    let host = NSHostingController(rootView: AnyView(Text("A fictional day")))
    host.sizingOptions = []
    ViewerWindow.install(host, in: window)
    window.minSize = ViewerWindow.minimumContentSize
    ViewerWindow.constrain(window, in: visible)
    window.contentView?.layoutSubtreeIfNeeded()
    #expect(visible.contains(window.frame))
    #expect(window.minSize == NSSize(width: 1024, height: 640))
    let desktop = NSRect(x: 0, y: 74, width: 1512, height: 874)
    ViewerWindow.constrain(window, in: desktop)
    window.contentView?.layoutSubtreeIfNeeded()
    #expect(desktop.contains(window.frame))
    #expect(window.frame.width >= ViewerWindow.minimumContentSize.width)
    #expect(window.minSize == ViewerWindow.minimumContentSize)
  }

  private func request(_ path: String, _ method: String = "GET", on binding: HubBinding.Route = .local,
                       query: [String: String] = [:], body: Object? = nil) throws -> MacReaderRequest {
    var input: Object = ["method": method, "path": path, "query": query]
    input["body"] = body
    return try MacReaderRequest(input, binding: binding, device: "fictional-mac")
  }

  @Test @MainActor func windowOpeningReusesOnlyMatchingLocalReadsOnce() async throws {
    let date = "2026-03-03"
    let path = "/v1/days/" + date
    let input = try request(path)
    func opening(_ route: HubBinding.Route = .local) -> OpeningDays? {
      OpeningDays(day: date, binding: route, revision: 4, refresh: 7) { Data($0.utf8) }
    }
    let first = try #require(opening())
    #expect(try first.take(request(path, query: ["extra": "1"]), revision: 4, refresh: 7) == nil)
    #expect(try first.take(request(path, query: ["sync_search": "1"]), revision: 4, refresh: 7) == nil)
    let pending = try #require(first.take(input, revision: 4, refresh: 7))
    #expect(try await pending.value == Data(path.utf8))
    #expect(first.take(input, revision: 4, refresh: 7) == nil)
    first.cancel()
    for (revision, refresh) in [(5, 7), (4, 8)] {
      let next = try #require(opening())
      #expect(next.take(input, revision: revision, refresh: refresh) == nil)
      #expect(next.take(input, revision: 4, refresh: 7) == nil)
    }
    let switched = try #require(opening())
    let changed = HubBinding(generation: 9, target: .local, phase: .local).route
    #expect(try switched.take(request(path, on: changed), revision: 4, refresh: 7) == nil)
    #expect(switched.take(input, revision: 4, refresh: 7) == nil)
    let identity = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: Data(repeating: 1, count: 32)),
      hubPublicKey: DeviceProtocol.base64URLEncode(Data(repeating: 1, count: 32)))
    #expect(opening(HubBinding(generation: 8, target: .remote, phase: .committed, remote: identity).route) == nil)
    let closed = try #require(opening())
    closed.cancel()
    #expect(closed.take(input, revision: 4, refresh: 7) == nil)
  }

  @Test func requestsOnlyAddressBundledReaderOperations() throws {
    for path in ["https://example.invalid/v1/status", "/v1//records", "/v1/records/..",
                 "/v1/records/a%2Fb", "/v1/records/%2E%2E", "/v1/status?test=true", "/v1/unknown"] {
      #expect(throws: NSHFailure.self) { try request(path) }
    }
    #expect(throws: NSHFailure.invalid) { try request("/v1/projects", body: ["test": 1]) }
    #expect(throws: NSHFailure.denied) { try request("/v1/status", "DELETE") }
    #expect(throws: NSHFailure.denied) { try request("/v1/records", "POST", body: ["source": "mac.screen"]) }
    let note = try request("/v1/records", "POST", body: ["source": "manual.note", "device": "other", "text": "海湾"])
    let data = try #require(note.data)
    let body = try #require(JSONSerialization.jsonObject(with: data) as? Object)
    #expect(body["device"] as? String == "fictional-mac")
    #expect(body["text"] as? String == "海湾")
  }

  @Test func mcpKeyNeverEntersTheWindowReply() throws {
    let data = Data(#"{"secret":"tacit_mcp_example","id":"test","extra":"ignore"}"#.utf8)
    for copied in [true, false] {
      let reply = try MacReader.mcpKeyReply(data) { value in
        #expect(value == "tacit_mcp_example")
        return copied
      }
      let body = try #require(reply["body"] as? Object)
      #expect(body["copied"] as? Bool == copied)
      #expect(body["id"] as? String == "test")
      #expect(body.count == 2)
    }
  }

  @Test func localOnlyOperationsAndStaleSelectionsNeverCrossARebind() throws {
    let key = Data(repeating: 7, count: 32)
    let identity = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key),
                                         hubPublicKey: DeviceProtocol.base64URLEncode(key))
    let current = HubBinding(generation: 8, target: .local, phase: .local).route
    let paired = HubBinding(generation: 8, target: .remote, phase: .committed, remote: identity).route
    let pin = ["backend_generation": "8"]
    #expect(try request("/v1/diagnostic-cases", "POST", on: paired, query: pin).timeout == 95)
    #expect(try request("/v1/diagnostic-cases/demo", on: current, query: pin).timeout == nil)
    for (method, suffix) in [("GET", ""), ("POST", "/keys"), ("DELETE", "/keys/0123456789abcdef"),
                             ("PUT", "/sharing"), ("POST", "/retry")] {
      let path = "/v1/settings/mcp" + suffix
      #expect(throws: NSHFailure.changed) { try request(path, method, on: current) }
      #expect(throws: NSHFailure.denied) { try request(path, method, on: paired, query: pin) }
      #expect(try request(path, method, on: current, query: pin).operation() == nil)
    }
    let grant = "/v1/settings/devices/android-example/backup"
    for (method, suffix) in [("GET", ""), ("GET", "/status"), ("POST", ""), ("POST", "/note"),
                             ("GET", "/01J00000000000000000000001"), ("DELETE", "/01J00000000000000000000001")] {
      let path = "/v1/saved-passages" + suffix
      #expect(throws: NSHFailure.changed) { try request(path, method, on: current) }
      #expect(throws: NSHFailure.denied) { try request(path, method, on: paired, query: pin) }
      #expect(try request(path, method, on: current, query: pin).operation() == nil)
    }
    #expect(throws: NSHFailure.changed) { try request(grant, "PUT", on: current) }
    #expect(throws: NSHFailure.denied) { try request(grant, "PUT", on: paired, query: pin) }
    #expect(try request(grant, "PUT", on: current, query: pin).operation() == nil)
    for path in ["/v1/media/01JF2P1WA9MF7JD8E9G9C8K1WH", "/v1/settings/devices/watch"] {
      #expect(throws: NSHFailure.changed) { try request(path, on: current) }
      #expect(throws: NSHFailure.denied) { try request(path, on: paired, query: pin) }
      #expect(try request(path, on: current, query: pin).query.isEmpty)
    }
    for path in ["/v1/audio/cut/preview", "/v1/audio/cut/commit", "/v1/privacy/forget"] {
      #expect(throws: NSHFailure.changed) { try request(path, "POST", on: current, query: ["backend_generation": "7"]) }
      #expect(try request(path, "POST", on: current, query: pin).query.isEmpty)
    }
    #expect(throws: NSHFailure.changed) { try request("/v1/status", on: paired, query: ["backend_generation": "2"]) }
  }

  @Test func reopenCanOnlyRestoreReadingCoordinates() throws {
    let input: Object = ["day": "2026-12-31", "detailed": true, "id": "example", "detailY": 95.5,
                        "recordY": Double.infinity, "conversationY": -8.0, "query": "松林", "body": "正文",
                        "draft": "草稿", "device": String(repeating: "x", count: 181)]
    let place = try #require(MacReader.Place(input, binding: .local, revision: 7))
    #expect(place.revision == 7 && place.binding == .local)
    #expect(place.state["id"] as? String == "example")
    #expect(place.state["detailY"] as? Double == 95.5)
    #expect(place.state["recordY"] as? Double == 0)
    #expect(place.state["conversationY"] as? Double == 0)
    #expect(Set(place.state.keys) == ["day", "detailed", "id", "detailY", "simpleY", "recordY", "conversationY"])
    #expect(MacReader.Place(input, binding: nil, revision: 7) == nil)
    #expect(MacReader.Place(["day": "not-a-date"], binding: .local, revision: 7) == nil)
  }

  @Test func anAudioRecoverySelectionMustMatchTheCurrentNativeClips() throws {
    let time = Date(timeIntervalSince1970: 1_800_000_000)
    let clips: [RecoverableRecording.Clip] = (0..<3).map { index in
      let start = time.addingTimeInterval(Double(index) * 10)
      return .init(segment: .init(file: "private-file-\(index).enc", track: .mic, start: start,
                                  end: start.addingTimeInterval(5), dbfs: -20), fingerprint: "match-\(index)")
    }
    let item = RecoverableRecording(id: "fictional", start: LocalTime.iso(time), end: LocalTime.iso(time.addingTimeInterval(25)),
                                    reason: .skipped, version: "current", clips: clips)
    var selection = MacReaderAudio.row(item)
    #expect(!String(decoding: try JSONSerialization.data(withJSONObject: selection), as: UTF8.self).contains("private-file"))
    let choices = try #require(selection["clips"] as? [Object])
    selection["clips"] = [choices[0], choices[2]]
    let request = try MacReaderAudio.request(selection, rows: [item])
    #expect(request.clips == [clips[0], clips[2]])
    for invalid in [[choices[1], choices[1]], [choices[2], choices[0]], [], [["segment": ["file": "99"], "fingerprint": "match-0"]]] {
      selection["clips"] = invalid
      #expect(throws: NSHFailure.changed) { try MacReaderAudio.request(selection, rows: [item]) }
    }
    selection["clips"] = choices
    selection["version"] = "older"
    #expect(throws: NSHFailure.changed) { try MacReaderAudio.request(selection, rows: [item]) }
  }

  @Test func permissionsBelongToTheirSourcesAndDisabledRowsStayQuiet() throws {
    func item(_ id: String, _ enabled: Bool) -> DataSourceStatus {
      .init(id: id, title: id, kind: .builtin, enabled: enabled, permission: .denied,
            permissionName: id == "audio" ? "麦克风" : "录屏", lastRun: nil, detail: "", ok: false, canRunNow: false)
    }
    var snapshot = CaptureSnapshot()
    snapshot.sources = [item("audio", false), item("ocr", true)]
    let rows = MacReader.sourceRows(snapshot)
    #expect(rows["audio"]?["permission"] == nil)
    #expect(rows["audio"]?["attention"] as? Bool == false)
    #expect(rows["ocr"]?["permission"] != nil)
    #expect(rows["ocr"]?["attention"] as? Bool == true)
  }

  @Test func publicIssuePreviewCanOnlyOpenTheCurrentApprovedDraft() async throws {
    let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil)
    let reader = MacReader(store: store)
    let instant = 1_795_000_000_000.0
    let draft = try await reader.diagnosticAction("mac_issue", [
      "category": "timeline_load", "from": instant - 60_000, "to": instant, "body": "not part of preview"
    ]) as? Object
    let url = try #require(draft?["url"] as? String)
    let text = try #require(draft?["text"] as? String)
    #expect(text == reader.issuePreview?.text)
    #expect(!text.contains("not part of preview"))
    #expect(url == reader.issuePreview?.url?.absoluteString)
    await #expect(throws: NSHFailure.denied) {
      _ = try await reader.diagnosticAction("diagnostic_open_issue", ["url": "https://example.org/"])
    }
    reader.withdraw()
    try #require(reader.issuePreview == nil)
    await #expect(throws: NSHFailure.denied) {
      _ = try await reader.diagnosticAction("diagnostic_open_issue", ["url": url])
    }
  }

  @Test func secureSheetNeverSerializesInputAndRejectsStalePickerActions() async throws {
    var changed = -1
    var sheet = NSHForm("Verify")
    sheet.field("key", "Paste key", text: .constant("fictional-sensitive-value"), secure: true)
    sheet.select("point", "Point", titles: ["June", "July"], selected: 0) { changed = $0 }
    var submitted = false
    sheet.button("submit", "Verify", enabled: false, footer: true) { submitted = true }
    let owner = NSHForm.Coordinator(sheet)
    let first = try JSONSerialization.data(withJSONObject: owner.state)
    let rendered = String(decoding: first, as: UTF8.self)
    #expect(!rendered.contains("fictional-sensitive-value"))
    _ = try await owner.receive("form_action", ["id": "point", "index": 2, "revision": 0])
    #expect(changed == -1)
    _ = try await owner.receive("form_action", ["id": "point", "index": 1, "revision": 0])
    #expect(changed == 1)
    await #expect(throws: NSHFailure.changed) {
      _ = try await owner.receive("form_action", ["id": "submit", "revision": 0])
    }
    #expect(!submitted)
    var replaced = NSHForm("Verify")
    replaced.select("point", "Point", titles: ["December", "January"], selected: 1) { changed = $0 }
    owner.update(replaced)
    await #expect(throws: NSHFailure.changed) {
      _ = try await owner.receive("form_action", ["id": "point", "index": 0, "revision": 0])
    }
    #expect(changed == 1)
  }

  @Test func clearingTheReaderRevokesFileSelectionsAndPlayback() async throws {
    let suite = "test.tacit.nsh.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
    let reader = MacReader(store: store)
    let previous = reader.audio.scope
    reader.selectedFolder = .init(url: FileManager.default.temporaryDirectory, exporting: true, includesPrivate: false)
    reader.lastMedia = Data([0])
    reader.withdraw()
    #expect(reader.selectedFolder == nil && reader.lastMedia == nil)
    #expect(reader.audio.scope != previous)
    #expect(throws: NSHFailure.denied) { try reader.selectMicrophone("unlisted") }
    #expect(throws: NSHFailure.denied) { try reader.requestPermission("unknown") }
    reader.stop()
    reader.stop()
  }

  @Test func reminderAndEditingHintsSurviveWindowRecreationWithoutCountingExtraLaunches() async throws {
    let suite = "test.tacit.reminders.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
    for _ in 1...4 {
      let reader = MacReader(store: store)
      _ = try await reader.perform("save_preference", ["key": "tacit.hint.timeline", "value": "1"])
      reader.stop()
    }
    #expect(preferences.integer(forKey: EditHints.Kind.timeline.key) == 1)
    let reader = MacReader(store: store)
    defer { reader.stop() }
    for (key, value) in [("firstAgentRead", "1"), ("backupSnoozedUntil", "1"), ("hint.conversation", "-1"),
                         ("setupCollapsedWith", "models|microphone")] {
      _ = try await reader.perform("save_preference", ["key": "tacit." + key, "value": value])
    }
    let restored = MacReader(store: store).preferences
    #expect(restored["tacit.firstAgentRead"] == "1")
    #expect(restored["tacit.setupCollapsedWith"] == "models|microphone")
    #expect(restored["tacit.hint.conversation"] == "-1")
    let until = try #require(restored["tacit.backupSnoozedUntil"].flatMap(Double.init))
    #expect(until > Date().timeIntervalSince1970 * 1000)
  }

  @Test func serviceWizardShowsOnlyPublicInvitationDetailsAndRequiresPhoneAcknowledgement() async throws {
    let fixture = try WizardFixture()
    fixture.connectWithPhones()
    let model = fixture.model()
    let viewer = fixture.viewer(model)
    func page() -> MacReaderService.Page { MacReaderService.Page(viewer) }
    func run(_ id: String) async throws {
      let work = try #require(page().actions[id])
      await work()
    }
    try await run("connect")
    #expect(page().actions["check"] == nil)
    model.invitationText = try fixture.invite()
    let projected = try JSONSerialization.data(withJSONObject: page().data, options: [.withoutEscapingSlashes])
    #expect(!String(decoding: projected, as: UTF8.self).contains(model.invitationText))
    try await run("check")
    try await run("continue")
    let rows = try #require(page().data["rows"] as? [Object])
    for phone in fixture.phones { #expect(rows.contains { $0["title"] as? String == phone.name }) }
    #expect(page().actions["switch"] == nil)
    try await run("phones")
    #expect(page().actions["switch"] != nil)
    try await run("cancel")
    #expect(page().actions["switch"] == nil)
  }

  @Test func sameSecondRestorePointsRemainDistinctWithoutExposingIdentifiers() {
    let time = Date(timeIntervalSince1970: 1_800_000_000)
    let points = [IncrementalBackup.Point(id: "fixture-alpha", createdAt: time, sealed: true),
                  IncrementalBackup.Point(id: "fixture-beta", createdAt: time, sealed: false),
                  IncrementalBackup.Point(id: "fixture-gamma", createdAt: time.addingTimeInterval(-1), sealed: true)]
    let titles = IncrementalBackup.Point.menuTitles(points)
    #expect(titles.count == 3)
    #expect(Set(titles).count == 3)
    #expect(!titles.joined().contains("fixture"))
    #expect(titles.last == Fmt.dateTimeSeconds(points[2].createdAt))
  }

  @Test func backupScopeFollowsTheCurrentSettingAndShowsPartialMediaInThePreviousPoint() throws {
    let sample = #"""
      {"path":"Garden","drive":true,"selection_id":"local-garden","media_scope":"audio","requires_cut_key":true,
       "last":{"created_at":"2026-12-31T12:12:00Z","records":17,"media":{"recordings":5,"frames":0,"pending":2}}}
      """#
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    decoder.dateDecodingStrategy = .iso8601
    let input = try decoder.decode(IncrementalBackup.Status.self, from: Data(sample.utf8))
    let state = MacReaderBackup.snapshot(input)
    #expect(JSONSerialization.isValidJSONObject(state))
    #expect(state["drive"] as? Bool == true)
    #expect(state["media_scope"] as? String == "audio")
    #expect(state["selection_id"] as? String == "local-garden")
    #expect(state["requires_cut_key"] as? Bool == true)
    let saved = try #require(state["last"] as? Object)
    #expect(saved["records"] as? Int == 17)
    #expect((saved["media"] as? Object)?["pending"] as? Int == 2)
  }

  @Test func changingTranscriptionProviderPreservesTheInstalledQuality() throws {
    var settings = CloudTranscriptionSettings(mode: .local)
    settings.quality = "precise"
    var update: Object = ["mode": "cloud", "preset": settings.preset, "workspaceID": "", "model": "", "baseURL": "", "quality": "high"]
    let next = try MacReaderTranscription.update(update, current: settings)
    #expect(next.quality == "precise" && next.mode == .cloud)
    let summary = MacReaderTranscription.snapshot(next, installed: ["fast", "precise"], hasKey: true)
    #expect(summary["hasKey"] as? Bool == true)
    #expect(summary["key"] == nil)
    let editor = try #require(summary["settings"] as? Object)
    #expect(editor["key"] == nil && editor["quality"] as? String == "precise")
    update["preset"] = "unknown-provider"
    #expect(throws: NSHFailure.invalid) { try MacReaderTranscription.update(update, current: settings) }
  }

  @Test func screeningRulesRoundTripThroughAnIsolatedMacAndRejectStaleCommands() async throws {
    let suite = "test.tacit.exclusions.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { defaults.removePersistentDomain(forName: suite); try? FileManager.default.removeItem(at: root) }
    let app = AppDelegate(config: Config(dataDir: root, bun: ""), settings: defaults)
    defer { withExtendedLifetime(app) {} }
    let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "test", controls: app, preferences: defaults)
    let reader = MacReader(store: store)
    defer { reader.stop() }
    let add: Object = ["kind": "site", "value": "https://Garden.example.org/fiction", "excluded": true]
    _ = try await reader.perform("set_screen_exclusion", add)
    let stored = try #require(ScreenExclusionStore(directory: root).snapshot?.active.first)
    #expect(stored.value == "garden.example.org")
    var remove: Object = ["kind": "site", "value": stored.value, "excluded": false, "since": stored.since-1]
    await #expect(throws: NSHFailure.changed) { try await reader.perform("set_screen_exclusion", remove) }
    #expect(ScreenExclusionStore(directory: root).snapshot?.active == [stored])
    remove["since"] = stored.since
    _ = try await reader.perform("set_screen_exclusion", remove)
    #expect(ScreenExclusionStore(directory: root).snapshot?.active.isEmpty == true)
    let view = reader.screen.options(reader)
    let old = try #require(view["revision"] as? Int)
    defaults.set(17, forKey: VisualOptions.daysKey)
    let stale: Object = ["change": ["days": 3], "revision": old]
    await #expect(throws: NSHFailure.changed) { try await reader.perform("visual_update", stale) }
    #expect(VisualOptions(defaults).days == 17)
    reader.stop()
    await #expect(throws: NSHFailure.changed) { try await reader.perform("mac_transcription_key", ["preset": "not-current"]) }
  }

  @Test func linkedRecordingStatusIsBoundToThisReaderAndCannotOpenLocalBackupActions() async throws {
    let f = try LinkedRecordingBackupTests.Fixture("""
    assert action == 'status'
    emit(dict(result=result))
    """)
    defer { f.remove() }
    let suite = "test.tacit.linked-reader.\(UUID())"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let app = AppDelegate(config: f.config, settings: defaults)
    app.linkedRecordings = LinkedRecordingBackup(config: f.config, gate: f.gate) { f.target() }
    let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil },
                     deviceAction: { _, _, _, _ in throw CancellationError() }, hubRoute: { f.route })
    let reader = MacReader(store: ViewerStore(api: api, device: "synthetic", controls: app, preferences: defaults))
    _ = NSApplication.shared
    _ = reader.start()
    defer { reader.stop(); withExtendedLifetime(app) {} }
    let command = "settings_linked_recordings"
    let result = try await reader.perform(command, ["generation": f.route.generation, "action": "status"])
    let data = try #require(result as? Data)
    let value = try JSONDecoder().decode([String: DeviceJSON].self, from: data)
    #expect(value == ["available": .bool(true), "enabled": .bool(false)])
    await #expect(throws: NSHFailure.changed) {
      _ = try await reader.perform(command, ["generation": f.route.generation - 1, "action": "enable", "slot": f.slot])
    }
    await #expect(throws: NSHFailure.denied) {
      _ = try await reader.perform("mac_backup_sheet", ["sheet": "restore"])
    }
    #expect(reader.store.systemSheet == nil)
    // The device may still be linked when a lock or deletion withdraws this page.
    app.linkedRecordings = LinkedRecordingBackup(config: f.config, gate: f.gate) { [weak reader] in
      await reader?.withdraw()
      return f.target()
    }
    await #expect(throws: NSHFailure.changed) {
      _ = try await reader.perform(command, ["generation": f.route.generation, "action": "status"])
    }
  }
}
