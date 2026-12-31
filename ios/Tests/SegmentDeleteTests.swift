import CryptoKit
import XCTest
@testable import Tacit

final class SegmentDeleteTests: XCTestCase {
  private var dir: URL!
  private var vault: Vault!
  private var binding: PhoneBinding!
  private var owner: SegmentDestination!

  override func setUpWithError() throws {
    dir = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    vault = try Vault(file: dir.appending(path: "fictional.sqlite"), key: SymmetricKey(size: .bits256))
    binding = PhoneBinding(device: "android-segmenttest", hub: "fictional-hub", name: "Fictional computer",
                           hubKey: "", identity: Data(), origins: [], role: "view")
    owner = SegmentDestination(binding)
    try vault.put(binding, PhoneBinding.key)
  }

  override func tearDownWithError() throws {
    vault = nil
    try FileManager.default.removeItem(at: dir)
  }

  private func recording(omitCaptureAt index: Int? = nil, session: UUID = UUID(), middle: String = "蓝色纸盒。") throws -> Conversation {
    let base = Date(timeIntervalSince1970: 1_700_000_000.123456)
    let epoch = SegmentCapture.microseconds(base)
    var talk = Conversation(id: UUID(), session: session, admitted: true, speakerNames: ["a": "示例角色"])
    var ledger = PhoneLedger()
    for n in 0..<3 {
      let audio = PCM(Array(repeating: Float(n + 1) / 8, count: 16_001))
      let start = base.addingTimeInterval(Double(n * 2))
      var line = SpokenLine(id: UUID(), start: start, duration: 0.75, cluster: "a")
      line.text = ["花园开门。", middle, "记一下浇水。"][n]
      try vault.put(audio, line.audioKey)
      if index != n {
        try vault.put(SegmentCapture.capture(scene: talk.id, epoch: epoch, start: epoch + Int64(n * 2_000_000),
                                             audio: audio), SegmentCapture.key(line.id))
      }
      var upload = try XCTUnwrap(line.upload(talk: talk, device: owner.device, existing: nil, now: start))
      XCTAssertEqual(try SegmentCapture.apply(to: &upload, vault: vault), index != n)
      try SegmentCapture.recordReceipt(upload, binding: binding, vault: vault)
      upload.delivery.confirmed = true
      ledger.deliveries[line.id] = upload.delivery
      talk.lines.append(line)
    }
    try vault.put(talk, talk.key)
    try vault.put(ledger, PhoneLedger.key(owner.hub))
    return talk
  }

  private func register(_ library: Library, talk: Conversation) async throws -> SegmentScene {
    let pending = try await library.segmentRegistrations(owner)
    XCTAssertEqual(Set(pending.map(\.id)), Set(talk.lines.map(\.id)))
    for root in pending { try await library.segmentRegistered(root, owner: owner) }
    return try await library.segmentScene(talk.id, owner: owner)
  }

  private func prepareFrame(_ scene: SegmentScene, at index: Int = 1) -> (DeviceBody, DeviceBody) {
    let root = scene.roots[index]
    let op = ULID.make(Date())
    let ticket = String(repeating: "a", count: 64)
    let task: DeviceBody = [
      "root": .string(root.root), "revision": .string(root.root), "owner": .string(owner.device),
      "manifest": .string(root.manifest), "generation": .int(scene.generation), "audio": .string("mapped"),
      "origin": .string(scene.origin), "epoch": .string(String(scene.epoch)), "ticket": .string(ticket),
      "cut": root.span.wire, "keep": .array([]),
      "removed": .array([.object(["line": .int(0), "span": root.span.wire])]),
      "samples": .array([.object(["id": .string(root.root), "range": .array([.int(0), .int(Int64(root.capture.frames))])])])
    ]
    let preview: DeviceBody = ["state": .string("preview"), "op": .string(op), "prepare": .array([.object(task)])]
    let replacement: DeviceBody = [
      "root": .string(root.root), "origin": .string(scene.origin), "epoch": .string(String(scene.epoch)),
      "generation": .int(scene.generation), "proof": .string(root.manifest), "versions": .array([.string(root.root)]),
      "fragments": .array([])
    ]
    let entry: DeviceBody = ["role": .string("recorder"), "seq": .int(1), "target": .string(owner.device),
                             "op": .string(op), "roots": .array([.object(replacement)])]
    return (preview, entry)
  }

  func testCaptureAttestsPaddingAndDeclinesDiscontinuousTakes() async throws {
    let clock = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970) - 7200 + 0.123456)
    for contiguous in [true, false] {
      let run = UUID()
      let session = UUID()
      let start = clock.addingTimeInterval(contiguous ? 0 : 3600)
      let first = Take(session: session, run: run, start: start, audio: PCM(Array(repeating: 0, count: PCM.rate)))
      let second = Take(session: session, run: run, start: start.addingTimeInterval(contiguous ? 1 : 1.25),
                        audio: PCM(Array(repeating: 0, count: PCM.rate)))
      try vault.put(first, "take/\(UUID())")
      try vault.put(second, "take/\(UUID())")
      let library = try Library(vault: vault, makeEngine: { SegmentFixtureSpeech() })
      let analyzed = try await library.step(activeRun: nil)
      XCTAssertTrue(analyzed)
      let snapshot = try await library.snapshot()
      let group = try XCTUnwrap(snapshot.talks.max(by: { $0.start < $1.start }))
      let line = try XCTUnwrap(group.lines.first)
      let capture = try vault.load(SegmentCapture.self, SegmentCapture.key(line.id))
      if contiguous {
        let evidence = try XCTUnwrap(capture)
        XCTAssertEqual(evidence.start, SegmentCapture.microseconds(start) + 750_000)
        XCTAssertEqual(evidence.frames, 16_001)
        XCTAssertEqual(evidence.span, SegmentSpan(from: 0, until: 1_000_062))
        XCTAssertEqual(try vault.require(PCM.self, line.audioKey).count, evidence.frames)
      } else {
        XCTAssertNil(capture)
        XCTAssertEqual(group.lines.count, 1)
        XCTAssertEqual(try vault.keys("take/").count, 1)
        let resumed = try await library.step(activeRun: nil)
        XCTAssertTrue(resumed)
        let readback = try await library.snapshot()
        let lines = try XCTUnwrap(readback.talks.first(where: { $0.id == group.id })).lines
        XCTAssertEqual(lines.map(\.start), [start, start.addingTimeInterval(1.25)])
        XCTAssertEqual(lines.map(\.duration), [1, 1])
        for item in lines {
          XCTAssertNil(try vault.load(SegmentCapture.self, SegmentCapture.key(item.id)))
        }
      }
    }
  }

  func testLegacyAndUnregisteredScenesHaveNoEntry() async throws {
    let legacy = try recording(omitCaptureAt: 1)
    let current = try recording()
    let library = try Library(vault: vault)
    for talk in [legacy, current] {
      do {
        _ = try await library.segmentOptions(talk: talk.id)
        XCTFail("A scene without confirmed registration exposed the menu")
      } catch {}
    }
    let pending = try await library.segmentRegistrations(owner)
    XCTAssertEqual(pending.map(\.id), current.lines.map(\.id))
    XCTAssertEqual(pending[0].registration["span"], .array([.int(0), .int(1_000_062)]))
    XCTAssertEqual(pending[0].registration["tracks"]?.arrayValue?.first?["anchors"],
                   .array([.array([.int(0), .int(0)]), .array([.int(1_000_062), .int(16_001)])]))
    for root in pending { try await library.segmentRegistered(root, owner: owner) }
    let options = try await library.segmentOptions(talk: current.id)
    XCTAssertEqual(options.rows.map(\.id), current.lines.map(\.id))
    XCTAssertFalse(options.canRemoveAllRows)
    do {
      _ = try await library.segmentSelection(talk: current.id, from: current.lines[0].id,
                                             through: current.lines[2].id, owner: owner)
      XCTFail("A whole-conversation deletion was admitted to the segment flow")
    } catch {}
  }

  func testOldPhoneHistorySurvivesExpiryWhileSegmentDecisionIsPending() async throws {
    let talk = try recording(middle: "。")
    let library = try Library(vault: vault)
    let before = try await library.storageCloudPlan()
    let scene = try await register(library, talk: talk)
    let prepared = try await library.segmentPrepare(prepareFrame(scene).0, owner: owner)
    let reopened = try Library(vault: vault)
    try await reopened.maintain(at: Date(), opening: true)
    let hidden = try await reopened.snapshot()
    XCTAssertTrue(hidden.talks.isEmpty)
    XCTAssertEqual(try vault.keys("audio/").count, 3)
    try await reopened.segmentAbort(prepared.op, outcome: "cancelled", owner: owner, connection: owner)
    try await reopened.maintain(at: Date())
    let after = try await Library(vault: vault).storageCloudPlan()
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertEqual(after.text.records.first?.lines.map(\.id), talk.lines.map(\.id))
    XCTAssertEqual(after.text.stamp.generation, before.text.stamp.generation)
  }

  func testPrepareDoesNotDeleteAndChangedSamplesCannotProve() async throws {
    let talk = try recording()
    let library = try Library(vault: vault)
    let scene = try await register(library, talk: talk)
    let (task, _) = prepareFrame(scene)
    let line = talk.lines[1]
    let audio = try vault.require(PCM.self, line.audioKey)
    try vault.put(PCM(Array(repeating: 0, count: audio.count)), line.audioKey)
    do {
      _ = try await library.segmentPrepare(task, owner: owner)
      XCTFail("Changed PCM was accepted")
    } catch {}
    XCTAssertNil(try SegmentLedger.load(vault, owner).pending)
    try vault.put(audio, line.audioKey)
    let prepared = try await library.segmentPrepare(task, owner: owner)
    let repeated = try await library.segmentPrepare(task, owner: owner)
    XCTAssertEqual(prepared, repeated)
    XCTAssertEqual(try SegmentLedger.lockedLines(vault), [line.id])
    XCTAssertThrowsError(try SegmentLedger.requireUnlocked([line.id], vault: vault))
    XCTAssertNoThrow(try SegmentLedger.requireUnlocked([talk.lines[0].id], vault: vault))
    let reopened = try Library(vault: vault)
    let waiting = try await reopened.snapshot()
    XCTAssertTrue(waiting.talks.isEmpty)
    let sources = await reopened.intelligenceTalks(scope: talk.id)
    XCTAssertTrue(sources.isEmpty)
    let backup = try await reopened.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertTrue(backup.records.isEmpty)
    do { _ = try await reopened.audio(line.id); XCTFail("Prepared audio was exposed") } catch LocalError.changed {}
    do { try await reopened.erase(.conversation(talk.id)); XCTFail("Erased before commit") } catch LocalError.changed {}
    try await reopened.maintain(at: Date().addingTimeInterval(40 * 86_400))
    XCTAssertEqual(try vault.require(PCM.self, line.audioKey).bytes, audio.bytes)
    try await library.segmentAbort(prepared.op, outcome: "cancelled", owner: owner, connection: owner)
    XCTAssertEqual(try vault.require(PCM.self, line.audioKey).bytes, audio.bytes)
    XCTAssertTrue(try SegmentLedger.lockedLines(vault).isEmpty)
    XCTAssertNotNil(try vault.require(Conversation.self, talk.key).lines[1].text)
    XCTAssertNil(try SegmentLedger.load(vault, owner).pending)
  }

  func testCommittedFirstLineCutRevokesOnlyItsPhoneHandoff() async throws {
    let talk = try recording()
    let first = talk.lines[0]
    let phone = WatchContinuation(event: UUID(), session: talk.session, start: first.start)
    let other = WatchContinuation(event: UUID(), session: UUID(), start: first.start)
    for item in [phone, other] {
      let id = UUID()
      let line = SpokenLine(id: UUID(), start: first.start.addingTimeInterval(-4), duration: 1, cluster: "fixture")
      var watch = Conversation(id: id, session: WatchRecording(interrupted: true).session(for: id), lines: [line])
      watch.bindWatchInterruption(item.event, at: line.end)
      try vault.put(watch, watch.key)
    }
    let library = try Library(vault: vault)
    try await library.recordSwitch(phone)
    try await library.recordSwitch(other)
    let before = try await library.snapshot()
    XCTAssertEqual(Set(before.watchGaps.map(\.id)), [phone.event, other.event])
    let scene = try await register(library, talk: talk)
    let (task, entry) = prepareFrame(scene, at: 0)
    _ = try await library.segmentPrepare(task, owner: owner)
    do {
      try await library.segmentApply(entry, seq: 1, owner: owner, connection: owner) { _, _ in throw LocalError.storage }
      XCTFail("Expected the cut to roll back")
    } catch LocalError.storage {}
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone, other])
    XCTAssertNotNil(try vault.load(PCM.self, first.audioKey))
    await library.beginSwitch(event: phone.event, session: phone.session)
    try await library.segmentApply(entry, seq: 1, owner: owner, connection: owner) { _, _ in }
    XCTAssertNil(try vault.load(PCM.self, first.audioKey))
    XCTAssertNil(try vault.load(SegmentCapture.self, SegmentCapture.key(first.id)))
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines.map(\.id), talk.lines.dropFirst().map(\.id))
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [other])
    try await library.confirmSwitch(phone)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [other])
    let reopened = try await Library(vault: vault).snapshot()
    XCTAssertEqual(reopened.watchGaps.map(\.id), [other.event])
  }

  func testCuttingTheHeadOfALaterConversationKeepsTheSessionOnset() async throws {
    let item = WatchContinuation(event: UUID(), session: UUID(), start: Date(timeIntervalSince1970: 1_699_999_000))
    let first = SpokenLine(id: UUID(), start: item.start, duration: 1, cluster: "fixture")
    let earlier = Conversation(id: UUID(), session: item.session, lines: [first])
    try vault.put(earlier, earlier.key)
    let later = try recording(session: item.session)
    let library = try Library(vault: vault)
    await library.beginSwitch(event: item.event, session: item.session)
    let scene = try await register(library, talk: later)
    let (task, entry) = prepareFrame(scene, at: 0)
    _ = try await library.segmentPrepare(task, owner: owner)
    try await library.segmentApply(entry, seq: 1, owner: owner, connection: owner) { _, _ in }
    XCTAssertNil(try vault.load(PCM.self, later.lines[0].audioKey))
    try await library.confirmSwitch(item)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [item])
  }

  func testOnlyMatchingCommittedReceiptErasesAndRestartCanAcknowledge() async throws {
    let talk = try recording()
    let library = try Library(vault: vault)
    let phone = WatchContinuation(event: UUID(), session: talk.session, start: talk.start)
    try await library.recordSwitch(phone)
    let scene = try await register(library, talk: talk)
    let (task, entry) = prepareFrame(scene)
    let prepared = try await library.segmentPrepare(task, owner: owner)
    let removed = talk.lines[1]
    var wrong = entry
    var roots = try XCTUnwrap(entry["roots"]?.arrayValue?.first?.objectValue)
    roots["fragments"] = .array([.object(["new_id": .string(ULID.make(Date()))])])
    wrong["roots"] = .array([.object(roots)])
    do {
      try await library.segmentApply(wrong, seq: 1, owner: owner, connection: owner) { _, _ in }
      XCTFail("Unexpected fragments were accepted")
    } catch {}
    XCTAssertNotNil(try vault.load(PCM.self, removed.audioKey))
    XCTAssertEqual(try SegmentLedger.load(vault, owner).recorder, 0)

    do {
      try await library.segmentApply(entry, seq: 1, owner: owner, connection: owner) { _, _ in throw LocalError.storage }
      XCTFail("Erasure failure was ignored")
    } catch {}
    XCTAssertNotNil(try vault.load(PCM.self, removed.audioKey))
    XCTAssertNil(try SegmentLedger.load(vault, owner).pending?.appliedSequence)

    try await library.segmentApply(entry, seq: 1, owner: owner, connection: owner) { vault, ids in
      try vault.put(ids, "synthetic-erasure-hook")
    }
    XCTAssertNil(try vault.load(PCM.self, removed.audioKey))
    XCTAssertNil(try vault.load(SegmentCapture.self, SegmentCapture.key(removed.id)))
    XCTAssertEqual(try vault.require(Set<UUID>.self, "synthetic-erasure-hook"), [removed.id])
    XCTAssertEqual(try SegmentLedger.load(vault, owner).recorder, 0)
    XCTAssertEqual(try WatchContinuation.saved(in: vault), [phone])

    let restarted = try Library(vault: vault)
    XCTAssertTrue(try SegmentLedger.lockedLines(vault).isEmpty)
    try await restarted.segmentApply(entry, seq: 1, owner: owner, connection: owner) { _, _ in
      XCTFail("An already applied receipt repeated the erasure hook")
    }
    try await restarted.segmentAcknowledge(prepared.op, seq: 1, role: "recorder", owner: owner, connection: owner)
    let snapshot = try await restarted.snapshot()
    XCTAssertEqual(snapshot.talks.count, 2)
    XCTAssertTrue(snapshot.search("蓝色").isEmpty)
    XCTAssertTrue(snapshot.talks.allSatisfy { $0.speakerNames == nil })
    for line in [talk.lines[0], talk.lines[2]] {
      let kept = try await restarted.audio(line.id, at: talk.end)
      XCTAssertEqual(kept.count, 16_001)
    }
    let next = try await restarted.segmentScene(talk.id, owner: owner)
    XCTAssertEqual(next.generation, 1)
    XCTAssertEqual(next.roots.map(\.id), [talk.lines[0].id, talk.lines[2].id])
  }
}

private final class SegmentFixtureSpeech: SpeechEngine {
  func detect(_ samples: [Float], final: Bool) throws -> Detection {
    if samples.count == PCM.rate {
      return Detection(phrases: [Phrase(interval: 0..<PCM.rate, vector: [1, 0])], consumed: samples.count)
    }
    return Detection(phrases: [Phrase(interval: 16_000..<28_001, vector: [1, 0], leadingSamples: 4_000)],
              consumed: samples.count)
  }

  func text(_ samples: [Float]) throws -> String { "虚构转写。" }
}
