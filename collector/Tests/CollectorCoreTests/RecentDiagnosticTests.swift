import CryptoKit
import Foundation
import Testing
@testable import CollectorCore

@Suite struct RecentDiagnosticTests {
  struct RecentFixture: Decodable {
    struct Recording: Decodable { let input, accepted: [String] }
    struct TimeCase: Decodable { let name: String; let offset_ms: Int64; let stored: Bool }
    struct Replay: Decodable { let retries, stored: Int; let new_device_keeps_original_time: Bool }
    struct Batches: Decodable {
      let old_capabilities, new_capabilities, unsupported_capabilities: RecentDiagnosticEvent.Capabilities
      let queued, old_hub, new_hub: [String]
    }
    let valid, invalid: [[String: DeviceJSON]]
    let recording_sequence: [Recording]
    let time_cases: [TimeCase]
    let replay: Replay
    let mixed_batches: Batches
  }

  @Test func sharedRecentEventVocabulary() throws {
    struct ButtonIDs: Decodable {
      struct Entry: Decodable { let `const`: String; let description: String }
      let oneOf: [Entry]
    }
    let registry = try resource("packages/diagnostics/button-ids.json", as: ButtonIDs.self)
    #expect(registry.oneOf.map(\.const) == DiagnosticButton.allCases.map(\.rawValue))
    #expect(registry.oneOf.count <= 20)
    #expect(registry.oneOf.allSatisfy { !$0.description.isEmpty })
    let fixtures = try recentFixture()
    let codec = JSONDecoder()
    for sample in fixtures.valid {
      let wire = sample.merging(["at_ms": .int(1_700_000_000_000)]) { _, value in value }
      let decoded = try codec.decode(OperationRecorder.Event.self, from: JSONEncoder().encode(wire))
      let roundTrip = try codec.decode([String: DeviceJSON].self, from: JSONEncoder().encode(decoded))
      #expect(roundTrip == wire)
    }
    for sample in fixtures.invalid {
      let wire = sample.merging(["at_ms": .int(1_700_000_000_000)]) { _, value in value }
      #expect(throws: DecodingError.self) {
        try codec.decode(OperationRecorder.Event.self, from: JSONEncoder().encode(wire))
      }
    }
    for sequence in fixtures.recording_sequence {
      var previous: RecentDiagnosticEvent.RecordingState?
      let actual = sequence.input.filter { value in
        if RecentDiagnosticEvent.ReadFailure(rawValue: value) != nil { return true }
        guard let state = RecentDiagnosticEvent.RecordingState(rawValue: value), state.follows(previous) else { return false }
        previous = state
        return true
      }
      #expect(actual == sequence.accepted)
    }
  }

  @Test func oldHubDoesNotBlockOldEventsAndLocalHistorySurvivesDeliveryAndBindingChanges() async throws {
    let fixture = try recentFixture()
    let root = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: root) }
    let key = SymmetricKey(size: .bits256)
    let history = OperationRecorder.recentHistory(in: root) { key }
    let previous = try #require(OperationRecorder(directory: root, scope: OperationRecorder.id()) { key })
    let replacement = try #require(OperationRecorder(directory: root, scope: OperationRecorder.id()) { key })
    let now = Date().addingTimeInterval(-1)
    let firstID = OperationRecorder.id()
    let secondID = OperationRecorder.id()
    history.recordRecent(.button(.retry), id: firstID, at: now, alsoEnqueueIn: previous)
    _ = await history.recentButtons(from: now.addingTimeInterval(-1), to: Date())
    await previous.drain()
    previous.recordCaptureState([.pause(true)], at: now)
    history.recordRecent(.button(.openReport), id: secondID, at: now.addingTimeInterval(0.2), alsoEnqueueIn: previous)
    _ = await history.recentButtons(from: now.addingTimeInterval(-1), to: Date())
    await previous.drain()
    let frozen = try #require(await previous.batch(supportsRecentEvents: fixture.mixed_batches.new_capabilities.supportsRecentEvents))
    #expect(try wire(frozen).compactMap { $0["operation"]?.stringValue } == fixture.mixed_batches.queued)
    #expect(!fixture.mixed_batches.unsupported_capabilities.supportsRecentEvents)
    let older = try #require(await previous.batch(supportsRecentEvents: fixture.mixed_batches.old_capabilities.supportsRecentEvents))
    #expect(try wire(older).compactMap { $0["operation"]?.stringValue } == fixture.mixed_batches.old_hub)
    await previous.acknowledge(older)
    #expect(await previous.batch()?.isEmpty == true)

    let newer = try #require(await previous.batch(supportsRecentEvents: true))
    #expect(try wire(newer).compactMap { $0["operation"]?.stringValue } == fixture.mixed_batches.new_hub)
    #expect(try wire(newer).compactMap { $0["trace_key"]?.stringValue } == [firstID, secondID])
    await previous.acknowledge(newer)
    #expect(await previous.batch(supportsRecentEvents: true)?.isEmpty == true)
    #expect(await replacement.batch(supportsRecentEvents: true)?.isEmpty == true)

    let reopened = OperationRecorder.recentHistory(in: root) { key }
    let local = await reopened.recentButtons(from: now.addingTimeInterval(-1), to: Date())
    #expect(local.buttons == [.openReport, .retry])
    #expect(!local.incomplete)
    let encrypted = try Data(contentsOf: root.appendingPathComponent("operation-recent/history.enc"))
    #expect(encrypted.range(of: Data("report.open".utf8)) == nil)
    #expect(encrypted.range(of: Data(firstID.utf8)) == nil)
  }

  @Test func originalTimesExpireWithoutRenewalAndUnavailableKeysNeverWritePlaintext() async throws {
    let fixture = try recentFixture()
    let root = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: root) }
    let key = SymmetricKey(size: .bits256)
    let history = OperationRecorder.recentHistory(in: root) { key }
    let pending = try #require(OperationRecorder(directory: root, scope: OperationRecorder.id()) { key })
    // Put the fixture's simulated receiver clock ahead so all writes start inside today's live retention.
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000) + 60_000
    let now = Date(timeIntervalSince1970: Double(nowMs) / 1000)
    for sample in fixture.time_cases {
      // Use millisecond centers to avoid floating point dropping an exact cutoff millisecond.
      let at = Date(timeIntervalSince1970: (Double(nowMs + sample.offset_ms) + 0.25) / 1000)
      let id = OperationRecorder.id()
      let plan = RecentDiagnosticEvent.button(.retry)
      history.recordRecent(plan, id: id, at: at, alsoEnqueueIn: pending)
      for _ in 0..<fixture.replay.retries { history.recordRecent(plan, id: id, at: at) }
      _ = await history.recentButtons(from: at, to: at, at: Date())
      await pending.drain()
      let page = try #require(await pending.batch(at: now, supportsRecentEvents: true))
      #expect(try wire(page).filter { $0["trace_key"] == .string(id) }.count == (sample.stored ? fixture.replay.stored : 0), Comment(rawValue: sample.name))
      if sample.stored { await pending.acknowledge(page) }
      let observed = await history.recentButtons(from: at, to: at, at: now)
      #expect(observed.buttons.count == (sample.stored ? fixture.replay.stored : 0), Comment(rawValue: sample.name))
    }

    let missingRoot = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: missingRoot) }
    let offline = OperationRecorder.recentHistory(in: missingRoot) { nil }
    offline.recordRecent(.button(.organizeNow))
    let unavailable = await offline.recentButtons(from: Date().addingTimeInterval(-60), to: Date())
    #expect(unavailable.incomplete)
    #expect(unavailable.buttons.isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: missingRoot.appendingPathComponent("operation-recent").path).isEmpty)
  }

  private func wire(_ batch: OperationRecorder.Batch) throws -> [[String: DeviceJSON]] {
    struct Wire: Decodable { let events: [[String: DeviceJSON]] }
    return try JSONDecoder().decode(Wire.self, from: JSONEncoder().encode(batch)).events
  }

  private func recentFixture() throws -> RecentFixture {
    try resource("schema/fixtures/diagnostic-recent-events.json", as: RecentFixture.self)
  }

  private func temporaryDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return url
  }
}

@Suite struct DiagnosticShareTests {
  struct Fixture: Decodable {
    struct Sample: Decodable {
      let category: DiagnosticShare.Category
      let app_version, time_zone, from, to: String
      let system: [Int]
      let chinese, incomplete: Bool
      let recovery: DiagnosticShare.Recovery
      let buttons: [DiagnosticButton]
      let disallowed: [String: String]
      let title, body, url: String
    }
    struct Encoding: Decodable { let title, heading, body, url: String; let essential, details, steps: [String] }
    struct Size: Decodable {
      struct Repetition: Decodable { let text: String; let count: Int; var value: String { String(repeating: text, count: count) } }
      let name, title: String
      let essential, detail: Repetition
      let steps: [Repetition]
      let shown_steps: Int
      let keeps_detail: Bool
      let url_bytes: Int?
    }
    let base_url: String
    let url_limit: Int
    let sample: Sample
    let encoding: Encoding
    let length_cases: [Size]
  }

  @Test func onlyTypedFieldsAppearInThePreviewTheURLAndTheInterceptedOpen() throws {
    let f = try resource("schema/fixtures/diagnostic-share.json", as: Fixture.self)
    let sample = f.sample
    let from = try Date(sample.from, strategy: .iso8601), to = try Date(sample.to, strategy: .iso8601)
    let zone = try #require(TimeZone(identifier: sample.time_zone))
    let os = OperatingSystemVersion(majorVersion: sample.system[0], minorVersion: sample.system[1], patchVersion: sample.system[2])
    let report = DiagnosticShare.make(category: sample.category, appVersion: sample.app_version, systemVersion: os,
      range: from...to, recovery: sample.recovery, buttons: sample.buttons, incomplete: sample.incomplete, chinese: sample.chinese,
      timeZone: zone)

    #expect(report.title == sample.title)
    #expect(report.body == sample.body)
    #expect(report.text == sample.title + "\n\n" + sample.body)
    var opened: [URL] = []
    #expect(opened.isEmpty)
    report.openGitHub { opened.append($0) }
    #expect(opened.map(\.absoluteString) == [sample.url])
    let actual = try #require(opened.first)
    #expect(actual.absoluteString.hasPrefix(f.base_url + "?"))
    let query = try #require(URLComponents(url: actual, resolvingAgainstBaseURL: false)?.queryItems)
    #expect(query == [.init(name: "title", value: sample.title), .init(name: "body", value: sample.body)])

    for (field,value) in sample.disallowed {
      let unsafe = DiagnosticShare.make(category: sample.category, appVersion: value, systemVersion: os,
        range: from...to, recovery: sample.recovery, buttons: sample.buttons, incomplete: sample.incomplete, chinese: sample.chinese)
      #expect(!unsafe.text.contains(field))
      #expect(!unsafe.text.contains(value))
      #expect(unsafe.url?.absoluteString.contains(value) == false)
    }
  }

  @Test func reservedCharactersAndAllByteBudgetBranchesRoundTrip() throws {
    let f = try resource("schema/fixtures/diagnostic-share.json", as: Fixture.self)
    #expect(DiagnosticShare.urlLimit == f.url_limit)
    let encode = f.encoding
    let report = DiagnosticShare.fit(title: encode.title, essential: encode.essential, details: encode.details,
                                     stepHeading: encode.heading, steps: encode.steps)
    #expect(report.url?.absoluteString == encode.url)
    #expect(report.body == encode.body)
    for sample in f.length_cases {
      let details = sample.detail.count == 0 ? [] : [sample.detail.value]
      let report = DiagnosticShare.fit(title: sample.title, essential: [sample.essential.value], details: details,
                                      stepHeading: encode.heading, steps: sample.steps.map(\.value))
      let visibleDetails = sample.keeps_detail ? details : []
      let visibleSteps = sample.shown_steps == 0 ? [] : ["", encode.heading] + sample.steps.prefix(sample.shown_steps).map(\.value)
      #expect(report.body == ([sample.essential.value] + visibleDetails + visibleSteps).joined(separator: "\n"), Comment(rawValue: sample.name))
      #expect(report.url?.absoluteString.utf8.count == sample.url_bytes, Comment(rawValue: sample.name))
      var opened: [URL] = []
      report.openGitHub { opened.append($0) }
      #expect(opened.count == (sample.url_bytes == nil ? 0 : 1))
    }
  }
}

private func resource<T: Decodable>(_ name: String, as type: T.Type, file: String = #filePath) throws -> T {
  let repo = URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent()
  return try JSONDecoder().decode(type, from: Data(contentsOf: repo.appendingPathComponent(name)))
}
