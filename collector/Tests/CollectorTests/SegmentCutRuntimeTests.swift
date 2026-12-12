#if SEGMENT_DELETE_PREVIEW
import AudioStore
import CollectorCore
import CryptoKit
import Foundation
import Testing
@testable import Collector

/// Startup recovery, barriers and the 6.14 delivery loop on this Mac, with a scripted hub.
@Suite(.serialized) struct SegmentCutRuntimeTests {
  /// A finished recording with line proofs, as the worker leaves it after an accepted transcript.
  final class Lab {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("segment-runtime-" + UUID().uuidString)
    let key = SymmetricKey(size: .bits256)
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    let store: AudioStore
    var meta: AudioMetadata
    init() throws {
      store = try AudioStore(dataDirectory: root, key: key)
      meta = AudioMetadata(start: start)
      meta.meeting_periods = []
      let end = start.addingTimeInterval(6)
      for track in [AudioTrack.mic, .sys] {
        let file = "\(track.rawValue)-0001.enc"
        let samples = (0..<96000).map { Float(0.25 * sin(Double($0) * (track == .mic ? 0.18 : 0.31))) }
        try store.capture(samples, file: file, meta: meta, start: start, end: end)
        meta.segments.append(.init(file: file, track: track, start: start, end: end, dbfs: -13))
      }
      meta.t_end = LocalTime.iso(end)
      try meta.transition(to: .closed, at: end)
      try meta.transition(to: .done, at: end)
      meta.recordSavedTranscript(ULID.make())
      try store.writeMetadata(meta)
      let lines = [0..<38400, 38400..<57600, 57600..<96000].map { range -> TranscriptLine in
        var line = TranscriptLine(segment: meta.segments[0], local: "", text: "合成")
        line.clipFrames = range
        return line
      }
      try store.saveSegmentLocators(lines, for: meta, rootID: rootID)
    }
    deinit { try? FileManager.default.removeItem(at: root) }
    var rootID: String { meta.saved_transcript_id! }
    func reopen() throws -> AudioStore { try AudioStore(dataDirectory: root, key: key) }
    func fragments() -> [SegmentPlaybackReference] {
      let epoch = Int64(start.timeIntervalSince1970 * 1e6)
      return [SegmentPlaybackReference(recordID: ULID.make(), sourceRef: "fragment-a", startUs: epoch, endUs: epoch + 2_400_000),
              SegmentPlaybackReference(recordID: ULID.make(), sourceRef: "fragment-b", startUs: epoch + 3_600_000,
                                       endUs: epoch + 6_000_000)]
    }
    func plan(_ op: String = ULID.make()) throws -> SegmentCutPlan {
      let mapping = try store.segmentMapping(for: meta)
      let epoch = Int64(start.timeIntervalSince1970 * 1e6)
      return .init(hub: "hub-lab", opID: op, mapping: mapping, newGeneration: 1,
                   cutUs: (epoch + 2_400_000)..<(epoch + 3_600_000), lineIndices: [1])
    }
  }

  private static let quiet = SegmentCutBarriers(drain: { _ in }, install: { _ in throw SegmentCutError.blocked }, acknowledge: { _ in })

  @MainActor @Test func withdrawalMatchesRootsOriginsAndKinds() {
    let registry = SegmentCutWithdrawal()
    var hits: [String] = []
    let playback = registry.hold(.playback, roots: ["r1"], origins: ["o1"]) { hits.append("playback") }
    let draft = registry.hold(.draft, roots: ["r1"]) { hits.append("draft") }
    _ = registry.hold(.share, roots: ["r2"]) { hits.append("share") }
    #expect(registry.withdraw([.playback], origins: ["o1"]) == [.playback])
    #expect(hits == ["playback"])
    #expect(Set(registry.withdraw(roots: ["r1"])) == [.playback, .draft])
    #expect(registry.withdraw(roots: ["r3"]).isEmpty)
    draft.cancel()
    playback.cancel()
    #expect(registry.withdraw(all: true) == [.share])
    #expect(registry.count == 1)
  }

  /// Drain runs on the storage queue; it must stop the recording's playback before returning.
  @Test func barriersStopPlaybackThenWithdrawDraftsAndShareOnInstall() async throws {
    let lab = try Lab()
    let events = Events()
    let holds = await MainActor.run {
      [SegmentCutWithdrawal.shared.hold(.playback, roots: [lab.rootID], origins: [lab.meta.id]) { events.add("playback") },
       SegmentCutWithdrawal.shared.hold(.draft, roots: [lab.rootID]) { events.add("draft") },
       SegmentCutWithdrawal.shared.hold(.share, roots: [lab.rootID]) { events.add("share") },
       SegmentCutWithdrawal.shared.hold(.draft, roots: ["another"]) { events.add("other draft") }]
    }
    defer { Task { @MainActor in holds.forEach { $0.cancel() } } }
    let installed = Events()
    let barriers = SegmentCutSync.barriers(lab.store) { installed.add($0) }
    let plan = try lab.plan()
    let prepared = try await Task.detached { try lab.store.prepareSegmentCut(plan, for: lab.meta, barriers: barriers) }.value
    #expect(events.all == ["playback"])
    // Without the authenticated fragments the text cannot be installed: stays fenced.
    let decision = SegmentDecision.committed(seq: 1, manifestVersion: try #require(prepared.manifestVersion))
    #expect(throws: SegmentCutError.blocked) {
      try lab.store.resolveSegmentCut(prepared, decision: decision, for: lab.meta, barriers: barriers)
    }
    try lab.store.saveSegmentCutCommit(.init(root: lab.rootID, references: lab.fragments()), opID: plan.opID, origin: lab.meta.id)
    let done = try await Task.detached { try lab.store.resolveSegmentCut(prepared, decision: decision, for: lab.meta, barriers: barriers) }.value
    #expect(done.phase == .acked)
    #expect(Set(events.all) == ["playback", "draft", "share"] && !events.all.contains("other draft"))
    #expect(installed.all == [lab.rootID])
  }

  /// Startup completes a cut that was committed before the app stopped, ahead of any scan or upload.
  @Test func startupRecoveryFinishesACommittedCutOffline() async throws {
    let lab = try Lab()
    let plan = try lab.plan()
    let prepared = try lab.store.prepareSegmentCut(plan, for: lab.meta, barriers: Self.quiet)
    let decision = SegmentDecision.committed(seq: 3, manifestVersion: try #require(prepared.manifestVersion))
    // The commit was received; the app stopped before the text was installed.
    #expect(throws: SegmentCutError.blocked) {
      try lab.store.resolveSegmentCut(prepared, decision: decision, for: lab.meta, barriers: Self.quiet)
    }
    let fragments = lab.fragments()
    try lab.store.saveSegmentCutCommit(.init(root: lab.rootID, references: fragments), opID: plan.opID, origin: lab.meta.id)
    let events = Events()
    let hold = await MainActor.run {
      SegmentCutWithdrawal.shared.hold(.draft, roots: [lab.rootID]) { events.add("draft") }
    }
    defer { Task { @MainActor in hold.cancel() } }
    let restarted = try lab.reopen()
    #expect(try restarted.conversations().isEmpty)
    let results = await Task.detached { SegmentCutSync.recover(restarted) }.value
    #expect(results.map(\.phase) == [.acked])
    #expect(events.all == ["draft"])
    #expect(try restarted.conversations().map(\.id) == [lab.meta.id])
    #expect(throws: SegmentCutError.blocked) {
      try restarted.playbackRecording(reference: lab.meta.id, recordID: lab.rootID, start: lab.meta.t_start,
                                      end: lab.start.addingTimeInterval(6))
    }
    let samples = try restarted.readSamples("mic-0001.enc", meta: lab.meta)
    #expect(samples[38400..<57600].allSatisfy { $0.bitPattern == 0 } && samples[1000..<2000].contains { $0 != 0 })
    // An undecided preparation stays fenced: startup has no network answer.
    let other = try Lab()
    _ = try other.store.prepareSegmentCut(try other.plan(), for: other.meta, barriers: Self.quiet)
    #expect(SegmentCutSync.recover(try other.reopen()).map(\.phase) == [.prepared])
  }

  @Test func recorderAndViewerFollowTheDeliveryProtocol() async throws {
    let lab = try Lab()
    let hub = ScriptedHub(lab: lab, device: "mac-abcdefgh")
    let state = lab.root.appendingPathComponent("segment-cut-sync.json")
    let withdrawn = Events(), installed = Events()
    // A real viewer cache and widget snapshot, cleared like the app does.
    let cacheDir = lab.root.appendingPathComponent("viewer"), widget = lab.root.appendingPathComponent("widget.json")
    let keys = InMemoryProjectionCacheKeyProvider()
    let cache = try ProjectionCache(dataDirectory: cacheDir, widgetSnapshotURL: widget, keyProvider: keys)
    _ = try cache.applyChanges([.init(seq: 1, op: .upsert, kind: .now, id: "now", rev: 1, data: .string("薄荷蜜罐"))],
                               epoch: 1, cursorSeq: 1)
    try Data("合成".utf8).write(to: widget)
    let draft = await MainActor.run {
      SegmentCutWithdrawal.shared.hold(.draft, roots: [lab.rootID]) { withdrawn.add("draft") }
    }
    defer { Task { @MainActor in draft.cancel() } }
    let sync = SegmentCutSync(.init(
      link: { .init(device: "mac-abcdefgh", hub: "hub-lab", send: hub.send) },
      store: { lab.store },
      withdrawUploads: { withdrawn.add("uploads:" + $0.sorted().joined(separator: ",")) },
      withdrawViewer: {
        await MainActor.run { _ = SegmentCutWithdrawal.shared.withdraw(all: true) }
        cache.retire()
        _ = try ProjectionCache.clearLocalCache(in: cacheDir, widgetSnapshotURL: widget)
        withdrawn.add("viewer")
      },
      installed: { installed.add($0) },
      stateFile: state))

    await sync.tick()
    #expect(hub.recorderPhases == ["prepared"])
    #expect(hub.viewerPhases.isEmpty)
    hub.commit()
    await sync.tick()
    #expect(hub.recorderPhases == ["prepared", "blocked", "switched", "cleaned"])
    #expect(hub.viewerPhases == ["blocked", "switched", "cleaned"])
    #expect(withdrawn.all.contains("uploads:" + lab.rootID) && withdrawn.all.contains("viewer"))
    #expect(withdrawn.all.filter { $0 == "draft" }.count >= 1)
    #expect(installed.all == [lab.rootID])
    #expect(!FileManager.default.fileExists(atPath: widget.path))
    let reopened = try ProjectionCache(dataDirectory: cacheDir, widgetSnapshotURL: widget, keyProvider: keys)
    #expect(try reopened.get(kind: .now, id: "now") == nil)
    #expect(hub.capabilities == ["audio_cut_v1"])
    let samples = try lab.reopen().readSamples("sys-0001.enc", meta: lab.meta)
    #expect(samples[38400..<57600].allSatisfy { $0.bitPattern == 0 })
    // Cursors persist: the next pass starts after the acknowledged sequence and repeats nothing.
    await sync.tick()
    #expect(hub.lastAfter == ["recorder": 1, "viewer": 1])
    #expect(hub.recorderPhases.count == 4 && hub.viewerPhases.count == 3)
    #expect(try lab.store.segmentCutCommit(hub.op, origin: lab.meta.id) == nil)
  }

  /// A lost "cleaned" reply is resent from the local receipt; storage is not touched twice.
  @Test func lostAcknowledgementIsResentFromTheReceipt() async throws {
    let lab = try Lab()
    let hub = ScriptedHub(lab: lab, device: "mac-abcdefgh")
    let sync = SegmentCutSync(.init(link: { .init(device: "mac-abcdefgh", hub: "hub-lab", send: hub.send) },
                                    store: { lab.store }, withdrawUploads: { _ in }, withdrawViewer: {},
                                    stateFile: lab.root.appendingPathComponent("state.json")))
    await sync.tick()
    hub.commit()
    hub.dropCleaned = true
    await sync.tick()
    #expect(hub.recorderPhases == ["prepared", "blocked", "switched"])
    hub.dropCleaned = false
    await sync.tick()
    #expect(hub.recorderPhases == ["prepared", "blocked", "switched", "cleaned"])
  }

  @Test(arguments: ["16:00:00+08:00", "00:00:00-08:00"])
  func retainedMicrosecondFragmentsPlayAtOriginalClocks(local: String) async throws {
    let lab = try Lab(), plan = try lab.plan()
    let proof = try lab.store.prepareSegmentCut(plan, for: lab.meta, barriers: Self.quiet)
    let epoch = Int64(lab.start.timeIntervalSince1970) * 1_000_000
    let refs = [
      SegmentPlaybackReference(recordID: ULID.make(), sourceRef: "cut-a", startUs: epoch, endUs: epoch + 2_399_937),
      SegmentPlaybackReference(recordID: ULID.make(), sourceRef: "cut-b", startUs: epoch + 3_600_063, endUs: epoch + 6_000_000),
    ]
    try lab.store.saveSegmentCutCommit(.init(root: lab.rootID, references: refs), opID: plan.opID, origin: lab.meta.id)
    let decision = SegmentDecision.committed(seq: 1, manifestVersion: try #require(proof.manifestVersion))
    _ = try await Task.detached {
      try lab.store.resolveSegmentCut(proof, decision: decision, for: lab.meta, barriers: SegmentCutSync.barriers(lab.store))
    }.value
    let prefix = "2027-01-15T" + local.prefix(6), zone = String(local.suffix(6))
    func row(_ i: Int, _ start: String, _ end: String, _ text: String) -> [String: String] {
      ["id": refs[i].recordID, "revision_id": refs[i].recordID, "device": "mac", "source": "mac.audio",
       "source_ref": refs[i].sourceRef, "t_start": prefix + start + zone, "t_end": prefix + end + zone,
       "body": "[\(local.prefix(6))\(i == 0 ? "00" : "04")] 我：\(text)"]
    }
    let rows = [row(0, "00.000000", "02.399937", "纸船。"), row(1, "03.600063", "06.000000", "纸桥。")]
    let wire: [String: Any] = ["id": "scene", "record_ids": refs.map(\.recordID), "state": "short",
      "start": "2027-01-15T08:00:00.000Z", "end": "2027-01-15T08:00:06.000Z", "points": [], "records": rows,
      "turns": [["at": "2027-01-15T08:00:00.000Z", "speaker": "我", "text": "纸船。纸桥。"]]]
    let decoder = HubJSON.decoder()
    let transcript = ConversationTranscript(try decoder.decode(ConversationDetail.self, from: JSONSerialization.data(withJSONObject: wire)))
    let records = try decoder.decode([HistoryRecord].self, from: JSONSerialization.data(withJSONObject: rows))
    let audio = ConversationAudio(transcript: transcript, records: records, devices: ["mac"],
                                  storage: try lab.reopen(), retentionDays: 0, now: lab.start.addingTimeInterval(10))
    #expect(audio.available == [0])
    let wav = try #require(try audio.bytes(for: 0))
    #expect(wav.count == 44 + 96_000 * 2)
    #expect(wav[(44 + 38_400 * 2)..<(44 + 57_600 * 2)].allSatisfy { $0 == 0 })
    #expect(wav[44..<2_000].contains { $0 != 0 } && wav.suffix(2_000).contains { $0 != 0 })
  }

  @Test func pollingFindsTheFirstRecordingWithoutRestarting() async throws {
    let lab = try Lab()
    let hub = ScriptedHub(lab: lab, device: "mac-abcdefgh")
    let parked = lab.root.appendingPathComponent("staged-audio")
    try FileManager.default.moveItem(at: lab.store.root, to: parked)
    let passes = Events()
    let sync = SegmentCutSync(.init(link: { .init(device: "mac-abcdefgh", hub: "hub-lab", send: hub.send) },
      store: { try? AudioStore.openExisting(dataDirectory: lab.root, key: lab.key) },
      withdrawUploads: { _ in }, withdrawViewer: {}, stateFile: lab.root.appendingPathComponent("state.json")))
    let task = sync.startPolling {
      passes.add("tick")
      return .milliseconds(20)
    }
    defer { task.cancel() }
    for _ in 0..<100 where passes.all.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
    try #require(!passes.all.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: lab.store.root.path))
    try FileManager.default.moveItem(at: parked, to: lab.store.root)
    let count = passes.all.count
    for _ in 0..<100 where passes.all.count < count + 2 { try await Task.sleep(for: .milliseconds(10)) }
    task.cancel()
    await task.value
    #expect(hub.recorderPhases == ["prepared"])
  }

  @Test func refusedPreparationIsRetriedAndNeverReported() async throws {
    let lab = try Lab()
    let hub = ScriptedHub(lab: lab, device: "mac-abcdefgh")
    hub.wrongManifest = true
    let errors = Events()
    let sync = SegmentCutSync(.init(link: { .init(device: "mac-abcdefgh", hub: "hub-lab", send: hub.send) },
                                    store: { lab.store }, withdrawUploads: { _ in }, withdrawViewer: {},
                                    stateFile: lab.root.appendingPathComponent("state.json"), preparationFailed: { errors.add($0) }))
    await sync.tick()
    #expect(errors.all == ["conflict"])
    #expect(hub.recorderPhases.isEmpty)
    #expect(try lab.store.pendingSegmentCuts().isEmpty)
  }
}

final class Events: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []
  func add(_ item: String) { lock.withLock { items.append(item) } }
  var all: [String] { lock.withLock { items } }
}

/// Just enough of the hub's 6.14 delivery queue for one recorder and one viewer.
final class ScriptedHub: @unchecked Sendable {
  let lab: SegmentCutRuntimeTests.Lab
  let device: String
  let op = ULID.make()
  private let lock = NSLock()
  private var proof: String?
  private var committed = false
  private var phases: [String: String] = [:]
  private(set) var recorderPhases: [String] = []
  private(set) var viewerPhases: [String] = []
  private(set) var capabilities: Set<String> = []
  private(set) var lastAfter: [String: Int64] = [:]
  var dropCleaned = false
  var wrongManifest = false
  private let fragments: [(String, String, Int64, Int64)]

  init(lab: SegmentCutRuntimeTests.Lab, device: String) {
    self.lab = lab; self.device = device
    fragments = [(ULID.make(), "fragment-a", 0, 2_400_000), (ULID.make(), "fragment-b", 3_600_000, 6_000_000)]
  }

  func commit() { lock.withLock { committed = true } }

  var send: @Sendable (String, [String: DeviceJSON]) async throws -> Data {
    { [self] op, body in try reply(op, body) }
  }

  private func reply(_ name: String, _ body: [String: DeviceJSON]) throws -> Data {
    try lock.withLock {
      if let capability = body["capability"]?.stringValue { capabilities.insert(capability) }
      let role = body["role"]?.stringValue ?? ""
      let epoch = String(Int64(lab.start.timeIntervalSince1970) * 1_000_000)
      if name == "audio.cut.pull" {
        lastAfter[role] = body["after"]?.intValue
        let after = body["after"]?.intValue ?? 0
        var page: [String: Any] = ["head": committed ? 1 : 0, "more": false, "entry": NSNull()]
        if role == "recorder", !committed {
          let registration = try lab.store.segmentRegistration(for: lab.meta)
          page["decision"] = ["op": op, "state": "preview", "prepare": [[
            "root": registration.root, "revision": registration.root, "owner": device, "origin": registration.origin,
            "manifest": wrongManifest ? "AAAA" : registration.manifest, "ticket": "ticket-1", "epoch": epoch,
            "cut": [2_400_000, 3_600_000], "removed": [["line": 1]], "generation": 0, "expires": 1,
          ]]]
        } else if role == "recorder", after == 0 {
          page["entry"] = ["op": op, "target": device, "role": "recorder", "seq": 1, "phase": phases["recorder"] ?? "pending",
                           "receipt": "receipt-r", "roots": [[
            "root": lab.rootID, "origin": lab.meta.id, "proof": proof ?? "", "epoch": epoch, "generation": 0,
            "versions": [lab.rootID],
            "fragments": fragments.enumerated().map { ["ordinal": $0.offset, "new_id": $0.element.0, "new_ref": $0.element.1,
                                                       "start_us": $0.element.2, "end_us": $0.element.3] },
          ]]]
        } else if role == "viewer", committed, after == 0 {
          page["entry"] = ["op": op, "target": device, "role": "viewer", "seq": 1, "phase": phases["viewer"] ?? "pending",
                           "receipt": "receipt-v", "reset": true]
        }
        return try JSONSerialization.data(withJSONObject: page)
      }
      guard name == "audio.cut.progress", let phase = body["phase"]?.stringValue else {
        throw SegmentCutSync.Refusal(status: 400, code: "invalid_request")
      }
      if phase == "prepared" {
        guard let proofs = body["proofs"]?.arrayValue, proofs.count == 1, body["ticket"] == .string("ticket-1") else {
          throw SegmentCutSync.Refusal(status: 409, code: "changed")
        }
        proof = proofs[0].objectValue?["proof"]?.stringValue
        recorderPhases.append(phase)
        return Data(#"{"phase":"prepared"}"#.utf8)
      }
      guard body["seq"] == .int(1), body["error_code"] == nil,
            body["receipt"] == .string(role == "viewer" ? "receipt-v" : "receipt-r") else {
        throw SegmentCutSync.Refusal(status: 409, code: "invalid_phase")
      }
      if phase == "cleaned" && dropCleaned { throw URLError(.timedOut) }
      if role == "viewer" { viewerPhases.append(phase) } else if phases[role] != phase { recorderPhases.append(phase) }
      phases[role] = phase
      return try JSONSerialization.data(withJSONObject: ["phase": phase])
    }
  }
}
#endif
