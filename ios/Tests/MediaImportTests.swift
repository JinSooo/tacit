import AVFoundation
import CryptoKit
import SQLite3
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import Tacit

private func newOriginal(_ url: URL, name: String? = nil, isPrivate: Bool = false, in vault: Vault) throws -> MediaOriginal {
  guard case .staged(let original) = try MediaOriginal.prepare(url, name: name, isPrivate: isPrivate, in: vault) else {
    throw LocalError.changed
  }
  return original
}

final class MediaImportTests: XCTestCase {
  private var scratch: StorageScratch!
  private var folder: URL { scratch.url }
  private let key = SymmetricKey(size: .bits256)
  private var database: URL { folder.appending(path: "library.sqlite") }

  override func setUpWithError() throws { scratch = try StorageScratch() }
  override func tearDown() async throws {
    let released = { [weak scratch] in scratch == nil }
    scratch = nil
    if try await !waitForAudioTestVault(released) { XCTFail("A media callback retained the test library") }
  }

  // AVFoundation may release its reader on a different queue. Close every
  // SQLite handle before removing its WAL, including after a simulated reopen.
  private func openVault() throws -> Vault {
    try Vault(file: database, key: key, retaining: scratch)
  }

  private func fixture(_ name: String, _ ext: String? = nil) throws -> URL {
    try XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: ext))
  }

  private func imageFile(_ text: String = "NORTH GATE 603") throws -> URL {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 360), format: format)
    let image = renderer.pngData { context in
      UIColor.white.setFill()
      context.fill(CGRect(x: 0, y: 0, width: 1200, height: 360))
      text.draw(at: CGPoint(x: 80, y: 110), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 106),
                                                          .foregroundColor: UIColor.black])
    }
    let url = folder.appending(path: "window.png")
    try image.write(to: url)
    return url
  }

  @MainActor func testSystemShareUsesIndependentEncryptedInboxAndHonorsExistingReceipts() async throws {
    let vault = try openVault(), library = try Library(vault: vault)
    let root = folder.appending(path: "incoming", directoryHint: .isDirectory)
    let inbox = MediaInbox(directory: root, key: SymmetricKey(size: .bits256))
    let image = try imageFile()
    let bytes = try Data(contentsOf: image)
    let provider = try XCTUnwrap(NSItemProvider(contentsOf: image))
    let batch = MediaBatch(title: "Indigo test pavilion", body: "East wing", isPrivate: true,
                           start: Date(timeIntervalSince1970: 1_765_000_080))
    try await inbox.accept(provider, name: "indigo sample.png", batch: batch, position: 2)
    let id = try XCTUnwrap(inbox.pending().first)
    let db = root.appending(path: id).appending(path: "incoming.sqlite")
    let sealed = try Data(contentsOf: db)
    XCTAssertNil(sealed.range(of: Data(batch.title.utf8)))
    XCTAssertNil(sealed.range(of: Data("indigo sample.png".utf8)))
    XCTAssertNil(sealed.range(of: bytes.prefix(128)))
    XCTAssertEqual(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    let unavailable = MediaInbox(directory: root, key: key)
    do {
      _ = try await unavailable.intake(id, into: library)
      XCTFail("A different key must leave the delivery for retry")
    } catch {}
    XCTAssertEqual(try inbox.pending(), [id])
    // Simulate interruption immediately after committing inside the app.
    let replay = folder.appending(path: "replay")
    try FileManager.default.copyItem(at: root.appending(path: id), to: replay)
    let saved = try await inbox.intake(id, into: library)
    guard case .added(let original) = saved else { return XCTFail("File not imported") }
    XCTAssertTrue(try inbox.pending().isEmpty)
    let snapshot = try await library.snapshot()
    let item = try XCTUnwrap(snapshot.media.first)
    XCTAssertEqual(item.batch.id, batch.id)
    XCTAssertEqual(item.batch.start, batch.start)
    XCTAssertEqual(item.position, 2)
    XCTAssertTrue(item.batch.isPrivate)
    XCTAssertEqual(try item.original.bytes(0..<bytes.count, in: vault), bytes)
    try FileManager.default.copyItem(at: replay, to: root.appending(path: id))
    let duplicate = try await inbox.intake(id, into: library)
    XCTAssertEqual(duplicate, .duplicate(original))
    try await library.deleteMedia(original)
    try FileManager.default.copyItem(at: replay, to: root.appending(path: id))
    let removed = try await inbox.intake(id, into: library)
    XCTAssertEqual(removed, .removed)
    let after = try await library.snapshot()
    XCTAssertTrue(after.media.isEmpty)
    XCTAssertTrue(try inbox.pending().isEmpty)
    XCTAssertEqual(try Data(contentsOf: image), bytes)
  }

  func testSystemShareIgnoresPartialWritesButNeverExpiresAQueuedFile() throws {
    let root = folder.appending(path: "incoming", directoryHint: .isDirectory)
    let inbox = MediaInbox(directory: root, key: key)
    let audio = try fixture("test-voice", "wav")
    try inbox.stage(audio, name: "demo.wav", batch: MediaBatch(), position: 0)
    let working = root.appending(path: ".writing-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: working, withIntermediateDirectories: false)
    XCTAssertThrowsError(try inbox.stage(audio, name: "demo.mp4", batch: MediaBatch(), position: 1))
    let published = try inbox.pending()
    XCTAssertEqual(published.count, 1)
    XCTAssertTrue(FileManager.default.fileExists(atPath: working.path))
    XCTAssertEqual(try inbox.pending(now: Date().addingTimeInterval(172_800)), published)
    XCTAssertFalse(FileManager.default.fileExists(atPath: working.path))
  }

  func testLegacyDeliveriesPrecedeNewSharesAndKeepTheFirstMetadata() async throws {
    let inbox = MediaInbox(directory: folder.appending(path: "incoming", directoryHint: .isDirectory), key: key)
    let audio = try fixture("test-reply", "wav")
    let first = MediaBatch(title: "North dock", body: "Original note", start: Date(timeIntervalSince1970: 1_765_000_080))
    let later = MediaBatch(title: "Another title", body: "Backdated", start: first.start.addingTimeInterval(-3600))
    // The old extension published UUID-only directories with no sequence.
    // Make lexical order and the editable date disagree with delivery order.
    let old = ["FFFFFFFF-FFFF-4FFF-BFFF-FFFFFFFFFFFF", "00000000-0000-4000-8000-000000000000"]
    for (offset, id) in old.enumerated() {
      let path = inbox.directory.appending(path: id, directoryHint: .isDirectory)
      try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
      try autoreleasepool {
        let vault = try Vault(file: path.appending(path: "incoming.sqlite"), key: key)
        let original = try newOriginal(audio, in: vault)
        let entry = MediaInbox.Entry(original: original, batch: offset == 0 ? first : later, position: offset)
        try vault.put(entry, "share/" + id)
        try vault.checkpoint()
      }
      let date = first.start.addingTimeInterval(Double(offset))
      try FileManager.default.setAttributes([.creationDate: date, .modificationDate: date], ofItemAtPath: path.path)
    }
    try inbox.stage(audio, name: "copy.wav", batch: later, position: 0)
    let library = try Library(vault: openVault())
    let queued = try inbox.pending()
    XCTAssertEqual(queued.count, 3)
    XCTAssertEqual(Array(queued.prefix(2)), old)
    for id in queued { _ = try await inbox.intake(id, into: library) }
    let book = try await library.snapshot()
    XCTAssertEqual(book.media.count, 1)
    let item = try XCTUnwrap(book.media.first)
    XCTAssertEqual(item.batch.id, first.id)
    XCTAssertEqual(item.title, first.title)
    XCTAssertEqual(item.batch.body, first.body)
    XCTAssertEqual(item.start, first.start)
    XCTAssertTrue(try inbox.pending().isEmpty)
  }

  func testSystemSharePublicationOrderSurvivesRetriesAndConcurrentWriters() async throws {
    let inbox = MediaInbox(directory: folder.appending(path: "incoming", directoryHint: .isDirectory), key: key)
    let audio = try fixture("test-reply", "wav")
    let first = MediaBatch(title: "First share", body: "First note", start: Date(timeIntervalSince1970: 1_765_000_080))
    let later = MediaBatch(title: "Backdated copy", start: first.start.addingTimeInterval(-3600))
    try inbox.stage(audio, name: "first.wav", batch: first, position: 2)
    let head = try XCTUnwrap(inbox.pending().first)
    try await withThrowingTaskGroup(of: Void.self) { group in
      for i in 0..<8 {
        group.addTask {
          try inbox.stage(audio, name: "copy.wav", batch: later, position: i)
        }
      }
      try await group.waitForAll()
    }
    let before = try inbox.pending()
    XCTAssertEqual(before.count, 9)
    XCTAssertEqual(before.first, head)
    // The published order must survive indistinguishable filesystem times.
    for name in before {
      try FileManager.default.setAttributes([.creationDate: first.start, .modificationDate: first.start],
                                            ofItemAtPath: inbox.directory.appending(path: name).path)
    }
    XCTAssertEqual(try inbox.pending(), before)
    let library = try Library(vault: openVault())
    let wrong = MediaInbox(directory: inbox.directory, key: SymmetricKey(size: .bits256))
    do {
      _ = try await wrong.intake(head, into: library)
      XCTFail("The first delivery must still be queued")
    } catch {}
    try inbox.stage(audio, name: "last.wav", batch: later, position: 0)
    let reopened = MediaInbox(directory: inbox.directory, key: key)
    let queued = try reopened.pending()
    XCTAssertEqual(queued.count, 10)
    XCTAssertEqual(Array(queued.dropLast()), before)
    for id in queued { _ = try await reopened.intake(id, into: library) }
    let book = try await library.snapshot()
    XCTAssertEqual(book.media.map(\.batch.id), [first.id])
    XCTAssertEqual(book.media.first?.original.name, "first.wav")
    XCTAssertTrue(try reopened.pending().isEmpty)
  }

  @MainActor func testShareArrivingDuringIntakeTriggersOneRescanEvenWithAnUnreadableFile() async throws {
    let f = try PhoneAudioFixture(self, wanted: false, makeEngine: { SyntheticSpeech() })
    let inbox = MediaInbox(directory: folder.appending(path: "incoming", directoryHint: .isDirectory), key: key)
    var scans = 0
    f.phone.sharedMediaSnapshot = {
      scans += 1
      guard scans <= 2 else { XCTFail("An unreadable file must not request another scan"); return nil }
      return (inbox, try inbox.pending())
    }
    let first = try fixture("test-reply", "wav"), next = try fixture("test-voice", "wav")
    try inbox.stage(first, name: "first.wav", batch: MediaBatch(), position: 0)
    let release = await f.holdVault(for: self)
    let job = Task { await f.phone.receiveSharedMedia() }
    // The main actor can't return here until pending() has taken its snapshot
    // and the first intake has yielded to the blocked library.
    try await f.until { scans == 1 }
    try inbox.stage(next, name: "second.wav", batch: MediaBatch(), position: 0)
    let readable = Set(try inbox.pending())
    let damaged = MediaInbox(directory: inbox.directory, key: SymmetricKey(size: .bits256))
    try damaged.stage(first, name: "unreadable.wav", batch: MediaBatch(), position: 1)
    let retry = try XCTUnwrap(inbox.pending().first { !readable.contains($0) })
    await f.phone.receiveSharedMedia()
    await f.phone.receiveSharedMedia()
    XCTAssertEqual(scans, 1)
    release.signal()
    await job.value
    try await f.until { f.phone.error != nil && f.phone.book.media.count == 2 }
    XCTAssertEqual(scans, 2)
    XCTAssertEqual(Set(f.phone.book.media.map(\.original.name)), ["first.wav", "second.wav"])
    XCTAssertEqual(try inbox.pending(), [retry])
  }

  @MainActor func testShareRequestedDuringRestoreOrRemovalIsAcceptedOnceWhenFinished() async throws {
    let source = try PhoneAudioFixture(self, wanted: false, talks: [PhoneAudioFixture.talk()])
    let prepared = try await StoragePreparedRestore(source.library.storageSnapshot(includePrivate: true, includeAudio: true))
    XCTAssertGreaterThan(prepared.summary.audio, 0)
    for restoring in [true, false] {
      let f = try PhoneAudioFixture(self, wanted: false, makeEngine: { SyntheticSpeech() })
      let root = folder.appending(path: restoring ? "restore" : "remove", directoryHint: .isDirectory)
      let inbox = MediaInbox(directory: root, key: key)
      try inbox.stage(fixture("test-reply", "wav"), name: "sample.wav", batch: MediaBatch(), position: 0)
      var scans = 0
      f.phone.sharedMediaSnapshot = { scans += 1; return (inbox, try inbox.pending()) }
      let release = await f.holdVault(for: self)
      let job = Task {
        if restoring {
          let result = try await f.phone.restoreLocal(prepared)
          XCTAssertEqual(result.audio, prepared.summary.audio)
        } else {
          let removed = await f.phone.delete(.since(Date().addingTimeInterval(-60)))
          XCTAssertTrue(removed)
        }
      }
      try await f.until { restoring ? f.phone.restoringAudio : f.phone.removalInProgress }
      await f.phone.receiveSharedMedia()
      await f.phone.receiveSharedMedia()
      XCTAssertEqual(scans, 0)
      release.signal()
      try await job.value
      try await f.until { f.phone.book.media.count == 1 }
      XCTAssertEqual(scans, 1)
      XCTAssertEqual(f.phone.book.media.first?.original.name, "sample.wav")
      XCTAssertTrue(try inbox.pending().isEmpty)
    }
  }

  @MainActor func testRemovalInterruptingTheSnapshotResumesIntakeWithoutAnotherRequest() async throws {
    let f = try PhoneAudioFixture(self, wanted: false, makeEngine: { SyntheticSpeech() })
    let inbox = MediaInbox(directory: folder.appending(path: "incoming", directoryHint: .isDirectory), key: key)
    try inbox.stage(fixture("test-reply", "wav"), name: "sample.wav", batch: MediaBatch(), position: 0)
    var scans = 0
    var snapshot: CheckedContinuation<Void, Never>?
    f.phone.sharedMediaSnapshot = {
      let ids = try inbox.pending()
      scans += 1
      if scans == 1 { await withCheckedContinuation { snapshot = $0 } }
      return (inbox, ids)
    }
    let receive = Task { await f.phone.receiveSharedMedia() }
    try await f.until { snapshot != nil }
    let release = await f.holdVault(for: self)
    let removal = Task { await f.phone.delete(.since(Date().addingTimeInterval(-60))) }
    try await f.until { f.phone.removalInProgress }
    try XCTUnwrap(snapshot).resume()
    await receive.value
    XCTAssertEqual(scans, 1)
    XCTAssertEqual(try inbox.pending().count, 1)
    release.signal()
    let removed = await removal.value
    XCTAssertTrue(removed)
    try await f.until { f.phone.book.media.count == 1 }
    XCTAssertEqual(scans, 2)
    XCTAssertTrue(try inbox.pending().isEmpty)
  }

  #if targetEnvironment(simulator)
  func testShareExtensionIsEmbeddedWithASeparateGroupKey() throws {
    let app = Bundle.main
    let group = try XCTUnwrap(app.object(forInfoDictionaryKey: "TacitMediaGroup") as? String)
    XCTAssertEqual(group, "group." + (app.bundleIdentifier ?? "") + ".media")
    let plug = try XCTUnwrap(Bundle(url: XCTUnwrap(app.builtInPlugInsURL).appending(path: "TacitShare.appex")))
    XCTAssertEqual(plug.object(forInfoDictionaryKey: "TacitMediaGroup") as? String, group)
    XCTAssertEqual(plug.bundleIdentifier, (app.bundleIdentifier ?? "") + ".share")
    let shared = try XCTUnwrap(MediaInbox.shared(create: true))
    let other = try Vault.deviceKey(create: false, inboxGroup: group)
    XCTAssertEqual(shared.key, other)
    XCTAssertNotEqual(shared.key, key)
  }
  #endif

  func testSystemDecodersReadEncryptedOriginalWithoutNeedingPickedFile() async throws {
    let vault = try openVault()
    let image = try imageFile()
    let photo = try newOriginal(image, in: vault)
    try FileManager.default.removeItem(at: image)
    let cg = try MediaReader(photo, vault: vault).image(maxPixels: 600)
    XCTAssertEqual(cg.width, 600)
    XCTAssertEqual(cg.height, 180)
    let audio = try newOriginal(fixture("test-voice", "wav"), in: vault)
    let reader = MediaReader(audio, vault: vault)
    defer { withExtendedLifetime(reader) {} }
    let duration = try await reader.asset.load(.duration)
    XCTAssertGreaterThan(duration.seconds, 3)
    let tracks = try await reader.asset.loadTracks(withMediaType: .audio)
    XCTAssertEqual(tracks.count, 1)
  }

  func testMediaContract() throws {
    struct Contract: Decodable {
      struct Status: Decodable { let state: String; let saved, retry: Bool }
      struct Sampling: Decodable { let duration_ms, interval_ms: Int }
      struct Observation: Decodable {
        struct Frame: Decodable {
          let at: Int
          let text: String
          init(from decoder: Decoder) throws {
            var pair = try decoder.unkeyedContainer()
            at = try pair.decode(Int.self)
            text = try pair.decode(String.self)
          }
        }
        let frames: [Frame]
        let at_ms: Int
        let speech: String
        let frame_at_ms: Int?
      }
      struct Words: Decodable {
        let picture, speech: String
        let at_ms: Int
        let repeat_ms: Int?
        let linked: Bool?
        let match: String?
      }
      struct Metadata: Decodable { let group_id: UUID; let file_name, title, body, sensitivity: String; let size: Int }
      struct Info: Decodable {
        struct Item: Decodable { let kind: MediaKind; let cues: [MediaCue]; let duration_ms: Int }
        let items: [Item]
      }
      let source: String
      let video_sampling: [Sampling]
      let frame_observations: [Observation]
      let shared_words: [Words]
      let max_bytes: Int
      let metadata: Metadata
      let extensions: [String: [String]]
      let states: [Status]
      let info: Info
    }
    let sample = try JSONDecoder().decode(Contract.self, from: Data(contentsOf: fixture("MediaImportFixture", "json")))
    XCTAssertEqual(sample.source, MediaItem.source)
    XCTAssertEqual(sample.max_bytes, MediaOriginal.maxBytes)
    for example in sample.shared_words {
      var frames = [MediaCue(kind: .ocr, atMS: 0, text: example.picture)]
      if let at = example.repeat_ms { frames.append(MediaCue(kind: .ocr, atMS: at, text: example.picture)) }
      let speech = MediaCue(kind: .speech, atMS: example.at_ms, text: example.speech)
      let words = example.linked == true ? MediaWords(cues: frames, linked: [speech.text]) : MediaWords(cues: frames + [speech])
      let first = words.matches().first
      XCTAssertEqual(first?.phrase, example.match)
      if let first {
        XCTAssertEqual(first.frameAtMS, example.repeat_ms ?? 0)
        XCTAssertEqual(frames[first.frame].atMS, first.frameAtMS)
      }
    }
    XCTAssertFalse(sample.frame_observations.isEmpty)
    for (index, example) in sample.frame_observations.enumerated() {
      var observations = MediaAnalysis.FrameObservations()
      for frame in example.frames { observations.append(frame.text, atMS: frame.at) }
      let speech = MediaCue(kind: .speech, atMS: example.at_ms, text: example.speech)
      let match = MediaWords(cues: observations.cues + [speech]).matches().first
      XCTAssertEqual(match?.frameAtMS, example.frame_at_ms, "frame_observations[\(index)]")
      if let match {
        XCTAssertEqual(observations.cues[match.frame].kind, .ocr)
        XCTAssertEqual(match.speech, observations.cues.count)
        XCTAssertTrue(example.frames.contains { $0.at == match.frameAtMS && $0.text == observations.cues[match.frame].text })
      }
    }
    for timing in sample.video_sampling {
      XCTAssertEqual(MediaAnalysis.sampleInterval(durationMS: timing.duration_ms), timing.interval_ms)
    }
    XCTAssertEqual(Set(sample.extensions.keys), Set(MediaKind.allCases.map(\.rawValue)))
    for kind in MediaKind.allCases {
      XCTAssertEqual(sample.extensions[kind.rawValue], kind.extensions)
      for ext in kind.extensions { XCTAssertEqual(MediaKind.matching(ext.uppercased()), kind) }
    }
    XCTAssertEqual(Set(sample.states.map(\.state)), Set(MediaState.allCases.map(\.rawValue)))
    for expected in sample.states {
      let actual = try XCTUnwrap(MediaState(rawValue: expected.state))
      XCTAssertEqual(actual.saved, expected.saved)
      XCTAssertEqual(actual.canRetry, expected.retry)
    }
    let item = try XCTUnwrap(sample.info.items.first)
    let name = sample.metadata.file_name as NSString
    XCTAssertEqual(item.kind, MediaKind.matching(name.pathExtension))
    XCTAssertTrue(sample.metadata.size > 0)
    let metadata = MediaBatch(title: sample.metadata.title, body: sample.metadata.body,
                              isPrivate: sample.metadata.sensitivity == "private")
    XCTAssertEqual(metadata.title, "展厅入口")
    XCTAssertEqual(metadata.body, "第二版演示")
    XCTAssertFalse(metadata.isPrivate)
    XCTAssertEqual(item.cues.map(\.kind), [.speech, .ocr])
    XCTAssertEqual(item.cues.map(\.atMS), [3400, 18000])
    XCTAssertEqual(item.cues.first?.endMS, 6200)
    XCTAssertNil(item.cues.last?.repeatedAtMS)
    XCTAssertTrue(item.cues.allSatisfy { $0.atMS < item.duration_ms })
  }

  func testRepeatedCaptionUsesObservedTimesOnlyAndBreaksOnBlankFrames() throws {
    let title = "琥珀展台"
    var frames = MediaAnalysis.FrameObservations()
    frames.append(title, atMS: 0)
    frames.append(title, atMS: 52_000)
    XCTAssertEqual(frames.cues.count, 1)
    XCTAssertEqual(frames.cues.first?.repeatedAtMS, [52_000])
    func match(_ at: Int) -> MediaWords.Match? {
      let speech = MediaCue(kind: .speech, atMS: at, text: title)
      return MediaWords(cues: frames.cues + [speech]).matches().first
    }
    XCTAssertEqual(match(15_000)?.frameAtMS, 0)
    XCTAssertNil(match(15_001))
    XCTAssertNil(match(26_000))
    XCTAssertEqual(match(37_000)?.frameAtMS, 52_000)
    frames.append("", atMS: 54_000)
    frames.append(title, atMS: 56_000)
    XCTAssertEqual(frames.cues.map(\.atMS), [0, 56_000])
    XCTAssertEqual(match(54_000)?.frameAtMS, 52_000)
    XCTAssertEqual(match(54_001)?.frameAtMS, 56_000)
    XCTAssertEqual(match(54_001)?.frame, 1)
    XCTAssertEqual(MediaWords(cues: frames.cues, linked: [title]).matches().first?.frameAtMS, 0)
  }

  func testEveryFixtureExtensionCanReachThePickerAndOpenWith() throws {
    let handlers = try XCTUnwrap(Bundle.main.infoDictionary?["CFBundleDocumentTypes"] as? [[String: Any]])
    let identifiers = handlers.filter { $0["CFBundleTypeRole"] as? String == "Viewer" }
      .flatMap { $0["LSItemContentTypes"] as? [String] ?? [] }
    let types = identifiers.compactMap { UTType($0) }
    XCTAssertTrue(identifiers.contains("public.zip-archive"))
    for ext in MediaKind.allCases.flatMap(\.extensions) {
      let file = try XCTUnwrap(UTType(filenameExtension: ext))
      XCTAssertTrue(MediaKind.pickerTypes.contains(where: { file.conforms(to: $0) }), ext)
      XCTAssertTrue(types.contains(where: { file.conforms(to: $0) }), "Open With: \(ext) (\(file.identifier))")
    }
  }

  @MainActor func testPickerSourcesFormOneOrderedGroupEvenWithAnInvalidFileAndARepeat() async throws {
    let vault = try openVault()
    let library = try Library(vault: vault)
    let image = try imageFile()
    let provider = try XCTUnwrap(NSItemProvider(contentsOf: image))
    provider.suggestedName = "Photo sample"
    let rejected = folder.appending(path: "renamed.mp4")
    try Data("#EXTM3U\n#EXTINF:1\nsample.mp4".utf8).write(to: rejected)
    let voice = try fixture("test-voice", "wav")
    let choices: [MediaSelection.Source] = [.photo(provider), .file(rejected), .file(voice), .file(image)]
    let batch = MediaBatch(title: "画廊", body: "向东走", isPrivate: true)
    var results: [Result<MediaSave, MediaFailure>] = []
    for (index, source) in choices.enumerated() {
      results.append(await MediaSelection(source: source).save(in: library, batch: batch, position: index))
    }
    let book = try await library.snapshot()
    let first = try XCTUnwrap(book.media.first)
    let last = try XCTUnwrap(book.media.last)
    XCTAssertEqual(results, [.success(.added(first.id)), .failure(.unsupported),
                             .success(.added(last.id)), .success(.duplicate(first.id))])
    XCTAssertEqual(book.media.map(\.position), [0, 2])
    XCTAssertEqual(book.media.map(\.original.kind), [.image, .audio])
    XCTAssertEqual(book.mediaMatches("向东走").map(\.id), [first.id, last.id])
    XCTAssertNil(TimelineRecordingWeekDay(date: batch.start.day, day: nil, book: book))
    let talk = PhoneAudioFixture.talk(start: batch.start.addingTimeInterval(-30))
    let rows = TimelineEntry.ordered(talks: [talk], messages: [], groups: [], media: book.media.reversed())
    XCTAssertEqual(rows.map(\.id), [.media(batch.id), .recording(talk.id)])
    guard case .media(let group) = rows.first else { return XCTFail("Missing media group") }
    XCTAssertEqual(group.items.map(\.id), [first.id, last.id])
    try await library.deleteMedia(first.id)
    let after = try await library.snapshot()
    XCTAssertEqual(after.mediaMatches("画廊").map(\.id), [last.id])
    XCTAssertTrue(try vault.keys("media/staging/").isEmpty)
  }

  @MainActor func testMediaPlaybackPausesRecordingAndHonorsRouteLossAndInterruption() async throws {
    let f = try PhoneAudioFixture(self)
    let vault = try openVault()
    let original = try newOriginal(fixture("test-voice", "wav"), in: vault)
    let playback = try await MediaPlayback(reader: MediaReader(original, vault: vault), startMS: 1250)
    playback.player.isMuted = true
    XCTAssertFalse(playback.player.allowsExternalPlayback)
    XCTAssertEqual(playback.position, 1.25)
    f.audio.accessoryOutputs = ["sample-headphones"]
    f.mic.foreground()
    try f.audio.feed(0..<4)
    await playback.play(f.phone)
    XCTAssertTrue(playback.active)
    XCTAssertEqual(f.phone.status, .listening)
    XCTAssertNil(f.audio.writer)
    try await f.until { playback.player.currentTime().seconds > 1.3 }
    playback.seek(to: 2.5)
    try await f.until { playback.player.currentTime().seconds >= 2.49 }
    f.mic.tick()
    XCTAssertNil(f.audio.writer)
    f.audio.accessoryOutputs = []
    f.mic.tick()
    XCTAssertFalse(playback.active)
    XCTAssertEqual(playback.player.rate, 0)
    try await f.until { f.audio.writer != nil }
    XCTAssertEqual(try f.takes().map(\.audio.count).reduce(0, +), PCM.rate)
    try f.audio.feed(0..<2)
    await playback.play(f.phone)
    XCTAssertTrue(playback.active)
    f.mic.receive(.interrupted)
    XCTAssertEqual(playback.player.rate, 0)
    XCTAssertFalse(playback.active)
    f.mic.receive(.ended(resume: false))
    XCTAssertEqual(f.phone.status, .paused)
    XCTAssertNil(f.audio.writer)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
  }

  func testStereoInputCrossesThirtySecondBoundaryWithoutRepeatingOrLosingSamples() async throws {
    let source = folder.appending(path: "sample.wav")
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
    let packet = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000))
    packet.frameLength = packet.frameCapacity
    let channels = try XCTUnwrap(packet.floatChannelData)
    for i in 0..<48_000 {
      channels[0][i] = 0.125 * sin(Float(i) * 2 * .pi / 96)
      channels[1][i] = 0
    }
    do {
      let writer = try AVAudioFile(forWriting: source, settings: [
        AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48_000,
        AVNumberOfChannelsKey: 2, AVLinearPCMBitDepthKey: 16
      ])
      for _ in 0..<33 { try writer.write(from: packet) }
    }
    let vault = try openVault()
    let recognizer = SyntheticSpeech()
    recognizer.holdSamples = PCM.rate
    let library = try Library(vault: vault, makeEngine: { recognizer })
    let original = try newOriginal(source, in: vault)
    XCTAssertGreaterThan(original.size, MediaOriginal.blockSize * 10)
    _ = try await library.saveMedia(.staged(original), batch: MediaBatch(), position: 0)
    _ = try await library.processNextMedia()
    let book = try await library.snapshot()
    let item = try XCTUnwrap(book.media.first)
    XCTAssertEqual(item.state, .ready)
    XCTAssertEqual(item.durationMS, 33_000)
    XCTAssertEqual(item.cues.first?.atMS, 0)
    XCTAssertEqual(try XCTUnwrap(item.cues.last?.endMS), 33_000, accuracy: 3)
    for (first, next) in zip(item.cues, item.cues.dropFirst()) {
      XCTAssertEqual(first.endMS, next.atMS)
    }
    XCTAssertEqual(recognizer.heard.reduce(0, +), 33 * PCM.rate, accuracy: 48)
  }

  func testSavingOneItemAtATimeKeepsOriginalEncryptedAndOutOfRecordingQueues() async throws {
    let vault = try openVault()
    let library = try Library(vault: vault)
    let picked = folder.appending(path: "north-dock.WAV")
    let voice = try Data(contentsOf: fixture("test-voice", "wav"))
    let data = voice + Data(repeating: 0x47, count: 1_100_000)
    try data.write(to: picked)
    let secret = "sk-" + String(repeating: "Z5x", count: 8)
    let batch = MediaBatch(title: "  River Sample  ", body: "船舱 \(secret)", isPrivate: true)
    let original = try newOriginal(picked, isPrivate: true, in: vault)
    let result = try await library.saveMedia(.staged(original), batch: batch, position: 0)
    XCTAssertEqual(result, .added(original.id))
    guard case .duplicate(let match) = try MediaOriginal.prepare(picked, name: "other.wav", isPrivate: true, in: vault) else {
      return XCTFail("A repeated selection must not stage a second large original")
    }
    XCTAssertEqual(match, original.id)
    var distinct = data
    distinct[distinct.count - 1] ^= 1
    let changed = folder.appending(path: "changed.wav")
    try distinct.write(to: changed)
    let different = try newOriginal(changed, isPrivate: true, in: vault)
    XCTAssertEqual(try different.bytes((data.count - 1)..<data.count, in: vault), Data(distinct.suffix(1)))
    try FileManager.default.removeItem(at: changed)
    _ = try await library.saveMedia(.staged(different), batch: MediaBatch(isPrivate: true), position: 0)
    try await library.deleteMedia(different.id)
    let invalid = folder.appending(path: "bad.mp4")
    try Data("Not a movie".utf8).write(to: invalid)
    XCTAssertThrowsError(try newOriginal(invalid, in: vault))
    let second = try newOriginal(fixture("test-reply", "wav"), isPrivate: true, in: vault)
    _ = try await library.saveMedia(.staged(second), batch: batch, position: 2)
    let regular = try newOriginal(fixture("test-onset", "wav"), in: vault)
    _ = try await library.saveMedia(.staged(regular), batch: MediaBatch(title: "Wind", start: batch.start), position: 0)
    let book = try await library.snapshot()
    let week = try XCTUnwrap(TimelineRecordingWeekDay(date: batch.start.day, day: nil, book: book))
    XCTAssertEqual(week.media.map(\.id), [regular.id])
    XCTAssertEqual(week.count, 1)
    XCTAssertEqual(week.text, "Wind")
    let group = book.media.filter { $0.batch.id == batch.id }
    XCTAssertEqual(group.map(\.id), [original.id, second.id])
    XCTAssertTrue(group.allSatisfy { $0.batch.isPrivate && $0.state == .processing && $0.batch.title == "River Sample" })
    XCTAssertEqual(book.mediaMatches("river").map(\.id), [original.id, second.id])
    XCTAssertEqual(book.mediaMatches("船舱").map(\.id), [original.id, second.id])
    XCTAssertEqual(book.mediaMatches("north-dock").map(\.id), [original.id])
    XCTAssertTrue(book.mediaMatches(secret).isEmpty)
    XCTAssertTrue(book.talks.isEmpty)
    let backup = try await library.storageCloudPlan()
    XCTAssertTrue(backup.audio.isEmpty)
    XCTAssertEqual(backup.text.summary.lines, 0)
    let local = try await library.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(local.summary.lines, 0)
    let binding = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                               identity: Data(), origins: [], role: "view")
    try vault.put(binding, PhoneBinding.key)
    let queue = try await library.uploadBatch(for: binding)
    XCTAssertTrue(queue.isEmpty)
    try await library.maintain(at: Date().addingTimeInterval(90 * 86400), opening: true)
    let cleanup = try await library.storageCleanupPreview(capturing: false)
    XCTAssertEqual(cleanup.bytes, 0)
    XCTAssertEqual(try original.bytes(520_000..<530_000, in: vault), data[520_000..<530_000])
    XCTAssertEqual(try original.bytes(0..<data.count, in: vault), data)
    XCTAssertEqual(try Data(contentsOf: picked), data)
    for file in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) where file != picked {
      let bytes = try Data(contentsOf: file)
      for value in ["River Sample", "north-dock", secret] {
        XCTAssertNil(bytes.range(of: Data(value.utf8)))
      }
      XCTAssertNil(bytes.range(of: data.prefix(2048)))
    }
  }

  @MainActor func testPrivacyScopesHaveIndependentOriginalsReceiptsAndTombstones() async throws {
    let vault = try openVault()
    for firstPrivate in [true, false] {
      let library = try Library(vault: vault)
      let url = try fixture(firstPrivate ? "test-voice" : "test-reply", "wav")
      let data = try Data(contentsOf: url)
      let choice = MediaSelection(source: .file(url))
      let first = MediaBatch(title: "Ferry", isPrivate: firstPrivate)
      let second = MediaBatch(title: "Orchard", isPrivate: !firstPrivate)
      guard case .success(.added(let a)) = await choice.save(in: library, batch: first, position: 0),
            case .success(.added(let b)) = await choice.save(in: library, batch: second, position: 0) else {
        return XCTFail("Neither privacy level may discover or reuse the other copy")
      }
      XCTAssertNotEqual(a, b)
      let book = try await library.snapshot()
      XCTAssertEqual(book.media.first(where: { $0.id == a })?.batch.isPrivate, firstPrivate)
      XCTAssertEqual(book.media.first(where: { $0.id == b })?.batch.isPrivate, !firstPrivate)
      let same = await choice.save(in: library, batch: first, position: 1)
      XCTAssertEqual(same, .success(.duplicate(a)))
      try await library.deleteMedia(a)
      let reopened = try Library(vault: openVault())
      let skipped = await choice.save(in: reopened, batch: first, position: 0)
      let live = await choice.save(in: reopened, batch: second, position: 0)
      XCTAssertEqual(skipped, .success(.removed))
      XCTAssertEqual(live, .success(.duplicate(b)))
      let remaining = try await reopened.snapshot()
      XCTAssertTrue(remaining.mediaMatches("Ferry").isEmpty)
      let original = try XCTUnwrap(remaining.media.first(where: { $0.id == b })?.original)
      XCTAssertEqual(try original.bytes(0..<data.count, in: vault), data)
      XCTAssertTrue(try vault.keys(MediaOriginal.blocks(a)).isEmpty)
      try await reopened.deleteMedia(b)
    }
    XCTAssertEqual(try vault.keys("media/receipt/").count, 4)
    XCTAssertTrue(try vault.keys("media/blocks/").isEmpty)
  }

  @MainActor func testOneOriginalLinksToMultipleTalksAndRecordsWithoutEnteringBackupOrSync() async throws {
    let vault = try openVault()
    let a = PhoneAudioFixture.talk()
    let b = PhoneAudioFixture.talk(start: a.start.addingTimeInterval(120))
    var hidden = PhoneAudioFixture.talk(start: b.start.addingTimeInterval(120))
    hidden.isPrivate = true
    for talk in [a, b, hidden] { try vault.put(talk, talk.key) }
    let library = try Library(vault: vault)
    let url = try imageFile()
    let first = try newOriginal(url, in: vault)
    let concurrent = try newOriginal(url, in: vault)
    let targetA = MediaTarget(a), targetB = MediaTarget(b)
    let initial = try await library.saveMedia(.staged(first), batch: MediaBatch(title: "Dock sign"), position: 0, to: targetA)
    let next = try await library.saveMedia(.staged(concurrent), batch: MediaBatch(title: "Another title"), position: 0, to: targetB)
    XCTAssertEqual(initial, .added(first.id))
    XCTAssertEqual(next, .linked(first.id))
    let repeated = await MediaSelection(source: .file(url)).save(in: library, batch: MediaBatch(), position: 0, to: targetB)
    XCTAssertEqual(repeated, .success(.duplicate(first.id)))
    let imageBook = try await library.snapshot()
    XCTAssertEqual(imageBook.media.count, 1)
    XCTAssertTrue(try vault.keys(MediaOriginal.blocks(concurrent.id)).isEmpty)
    let saved = try XCTUnwrap(imageBook.media.first)
    XCTAssertEqual(saved.title, "Dock sign")
    XCTAssertTrue(MediaTarget(hidden).items(in: imageBook, linked: false).isEmpty)
    let chosen = MediaSelection(source: .saved(saved))
    let refused = await chosen.save(in: library, batch: MediaBatch(isPrivate: true), position: 0, to: MediaTarget(hidden))
    XCTAssertEqual(refused, .failure(.unavailable))
    let selfLink = await chosen.save(in: library, batch: MediaBatch(), position: 0, to: MediaTarget(saved))
    XCTAssertEqual(selfLink, .failure(.selfLink))
    let other = try newOriginal(fixture("test-voice", "wav"), in: vault)
    _ = try await library.saveMedia(.staged(other), batch: MediaBatch(), position: 0)
    let ownerBook = try await library.snapshot()
    let owner = MediaTarget(try XCTUnwrap(ownerBook.media.first { $0.id == other.id }))
    XCTAssertEqual(owner.items(in: ownerBook, linked: false).map(\.id), [saved.id])
    let linked = await chosen.save(in: library, batch: MediaBatch(), position: 0, to: owner)
    XCTAssertEqual(linked, .success(.linked(first.id)))
    try await library.finishMedia(other.id, analysis: MediaAnalysis(failure: .missingModel))
    let reopened = try Library(vault: openVault())
    let book = try await reopened.snapshot()
    for target in [targetA, targetB, owner] { XCTAssertEqual(target.items(in: book, linked: true).map(\.id), [first.id]) }
    let archive = try await reopened.storageSnapshot(includePrivate: true, includeAudio: false)
    XCTAssertEqual(archive.records.count, 3)
    let binding = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                               identity: Data(), origins: [], role: "view")
    try vault.put(binding, PhoneBinding.key)
    let queue = try await reopened.uploadBatch(for: binding)
    XCTAssertFalse(queue.isEmpty)
    for data in [try JSONEncoder().encode(archive), try JSONEncoder().encode(queue.map(\.wire))] {
      for value in [first.id.uuidString, "Dock sign", "linkedMedia"] {
        XCTAssertNil(data.range(of: Data(value.utf8)))
      }
    }
    try await reopened.unlinkMedia(first.id, from: targetB)
    let unlinked = try await reopened.snapshot()
    XCTAssertTrue(targetB.items(in: unlinked, linked: true).isEmpty)
    XCTAssertEqual(targetA.items(in: unlinked, linked: true).map(\.id), [first.id])
    let again = await chosen.save(in: reopened, batch: MediaBatch(), position: 0, to: targetB)
    XCTAssertEqual(again, .success(.linked(first.id)))
    try await reopened.erase(.conversation(a.id))
    let withoutA = try await reopened.snapshot()
    XCTAssertNil(withoutA.talks.first(where: { $0.id == a.id }))
    XCTAssertEqual(targetB.items(in: withoutA, linked: true).map(\.id), [first.id])
    try await reopened.deleteMedia(first.id)
    let end = try await Library(vault: openVault()).snapshot()
    XCTAssertNil(end.talks.first(where: { $0.id == b.id })?.linkedMedia)
    XCTAssertNil(end.media.first(where: { $0.id == other.id })?.linkedMedia)
    XCTAssertEqual(end.media.map(\.id), [other.id])
    let retry = await MediaSelection(source: .file(url)).save(in: reopened, batch: MediaBatch(), position: 0, to: targetB)
    XCTAssertEqual(retry, .success(.removed))
  }

  @MainActor func testStaleTargetOrChangedPrivacyRollsBackTheEntireItem() async throws {
    let vault = try openVault()
    var talk = PhoneAudioFixture.talk()
    let normal = MediaTarget(talk)
    talk.isPrivate = true
    try vault.put(talk, talk.key)
    let library = try Library(vault: vault)
    let url = try imageFile()
    let choice = MediaSelection(source: .file(url))
    let stale = await choice.save(in: library, batch: MediaBatch(), position: 0, to: normal)
    XCTAssertEqual(stale, .failure(.unavailable))
    let noTarget = await choice.save(in: library, batch: MediaBatch(), position: 0, to: MediaTarget(PhoneAudioFixture.talk()))
    XCTAssertEqual(noTarget, .failure(.unavailable))
    let wrongScope = try newOriginal(url, isPrivate: true, in: vault)
    do {
      _ = try await library.saveMedia(.staged(wrongScope), batch: MediaBatch(), position: 0)
      XCTFail("The privacy scope must be bound during staging")
    } catch MediaFailure.unavailable {}
    XCTAssertTrue(try vault.keys("media/").isEmpty)
    let target = MediaTarget(talk)
    guard case .success(.added(let id)) = await choice.save(in: library, batch: MediaBatch(isPrivate: true), position: 0, to: target)
    else { return XCTFail("The valid private target should accept a private import") }
    let book = try await library.snapshot()
    XCTAssertEqual(target.items(in: book, linked: true).map(\.id), [id])
    XCTAssertTrue(normal.items(in: book, linked: true).isEmpty)
    var linkedTalk = try XCTUnwrap(book.talks.first)
    linkedTalk.isPrivate = false
    XCTAssertNil(linkedTalk.linkedMedia)
  }

  func testDuplicateAndCrashRecoveryAndErasureSurviveRestart() async throws {
    let vault = try openVault()
    let library = try Library(vault: vault)
    let url = try fixture("test-voice", "wav")
    let data = try Data(contentsOf: url)
    let first = try newOriginal(url, in: vault)
    let copy = try newOriginal(url, name: "another.wav", in: vault)
    async let save = library.saveMedia(.staged(first), batch: MediaBatch(title: "A"), position: 0)
    async let repeatSave = library.saveMedia(.staged(copy), batch: MediaBatch(title: "B"), position: 0)
    let results = try await [save, repeatSave]
    let initial = try await library.snapshot()
    XCTAssertEqual(initial.media.count, 1)
    let saved = try XCTUnwrap(initial.media.first)
    XCTAssertTrue(results.contains(.added(saved.id)))
    XCTAssertTrue(results.contains(.duplicate(saved.id)))
    let interrupted = try newOriginal(fixture("test-reply", "wav"), in: vault)
    let reopened = try Library(vault: openVault())
    let book = try await reopened.snapshot()
    XCTAssertEqual(book.media.map(\.id), [saved.id])
    XCTAssertThrowsError(try interrupted.bytes(0..<10, in: vault))
    XCTAssertEqual(try saved.original.bytes(0..<data.count, in: vault), data)
    try await reopened.deleteMedia(saved.id)
    try await reopened.deleteMedia(saved.id)
    XCTAssertThrowsError(try saved.original.bytes(0..<1, in: vault))
    let next = try Library(vault: openVault())
    guard case .removed = try MediaOriginal.prepare(url, isPrivate: false, in: vault) else {
      return XCTFail("A tombstone must reject a new copy before staging")
    }
    let erased = try await next.snapshot()
    XCTAssertTrue(erased.media.isEmpty)
    XCTAssertTrue(try vault.keys("media/blocks/").isEmpty)
    XCTAssertTrue(try vault.keys("media/staging/").isEmpty)
    XCTAssertEqual(try Data(contentsOf: url), data)
  }

  func testVisionReadsPhotoAndSearchReturnsItsOriginal() async throws {
    let vault = try openVault()
    let library = try Library(vault: vault)
    let file = try imageFile()
    let photo = try newOriginal(file, isPrivate: true, in: vault)
    _ = try await library.saveMedia(.staged(photo), batch: MediaBatch(isPrivate: true), position: 0)
    _ = try await library.processNextMedia()
    let book = try await library.snapshot()
    let item = try XCTUnwrap(book.media.first)
    XCTAssertEqual(item.state, .ready)
    XCTAssertEqual(item.cues.first?.kind, .ocr)
    XCTAssertEqual(book.mediaMatches("gate").first?.id, photo.id)
    XCTAssertEqual(book.mediaMatches("603").first?.cue, 0)
    XCTAssertTrue(book.talks.isEmpty)
  }

  func testMissingModelDoesNotDownloadAndRetryUsesLocalSpeechAfterReopen() async throws {
    let vault = try openVault()
    let missing = SpeechInstaller(directory: folder.appending(path: "absent")) { _, _ in
      XCTFail("An import must not fetch models")
      throw URLError(.notConnectedToInternet)
    }
    let library = try Library(vault: vault, installer: missing)
    let file = try fixture("test-voice", "wav")
    let audio = try newOriginal(file, in: vault)
    _ = try await library.saveMedia(.staged(audio), batch: MediaBatch(title: "样本"), position: 0)
    _ = try await library.processNextMedia()
    let failed = try await library.snapshot()
    let item = try XCTUnwrap(failed.media.first)
    XCTAssertEqual(item.state, .failed)
    XCTAssertEqual(item.failure, .missingModel)
    XCTAssertGreaterThan(item.durationMS ?? 0, 3000)
    XCTAssertEqual(try item.original.bytes(0..<audio.size, in: vault), try Data(contentsOf: file))
    let installed = SpeechInstaller(directory: try fixture("Speech")) { _, _ in
      XCTFail("Unexpected network request")
      throw URLError(.notConnectedToInternet)
    }
    let recovered = try Library(vault: vault, installer: installed)
    try await recovered.retryMedia(item.id)
    let restart = try Library(vault: vault, installer: installed)
    _ = try await restart.processNextMedia()
    let book = try await restart.snapshot()
    let recognized = try XCTUnwrap(book.media.first)
    XCTAssertEqual(recognized.state, .ready)
    XCTAssertEqual(recognized.id, item.id)
    XCTAssertEqual(recognized.cues.first?.kind, .speech)
    XCTAssertTrue(recognized.cues.contains { $0.text.contains("会议室") })
    XCTAssertEqual(book.mediaMatches("会议室").first?.id, item.id)
    XCTAssertTrue(book.talks.isEmpty)
    XCTAssertNil(book.candidate)
    XCTAssertFalse(book.confirmed)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(try vault.keys("take/").isEmpty)
  }

  func testLateResultCannotRepublishDeletedMediaOrRawSecrets() async throws {
    let vault = try openVault()
    let library = try Library(vault: vault)
    let image = try newOriginal(imageFile(), in: vault)
    _ = try await library.saveMedia(.staged(image), batch: MediaBatch(), position: 0)
    let secret = "sk-" + String(repeating: "Z5x", count: 8)
    let analysis = MediaAnalysis(cues: [MediaCue(kind: .ocr, atMS: 0, text: "Dock \(secret)")], failure: .recognition)
    try await library.finishMedia(image.id, analysis: analysis)
    let partial = try await library.snapshot()
    XCTAssertTrue(partial.mediaMatches(secret).isEmpty)
    XCTAssertEqual(partial.mediaMatches("dock").count, 1)
    try await library.retryMedia(image.id)
    try await library.deleteMedia(image.id)
    try await library.finishMedia(image.id, analysis: analysis)
    let reopened = try Library(vault: openVault())
    let book = try await reopened.snapshot()
    XCTAssertTrue(book.media.isEmpty)
    XCTAssertTrue(book.mediaMatches("dock").isEmpty)
  }

  func testAFieldOrFrameBreakDoesNotExposeCredentialText() throws {
    let sample = String(repeating: "Fictional", count: 3)
    let batch = MediaBatch(title: "密码", body: sample)
    XCTAssertFalse(batch.body.contains(sample))
    let cues = MediaText.redacted(["One", "Bearer", sample, "Two"])
    XCTAssertEqual(cues.count, 4)
    XCTAssertFalse(cues.joined().contains(sample))
    XCTAssertEqual(cues.first, "One")
    XCTAssertEqual(cues.last, "Two")
    let split = MediaText.redacted(["East gate\n密码", sample + "\nWest gate", ""])
    XCTAssertEqual(split.first, "East gate\n密码")
    XCTAssertTrue(split[1].hasSuffix("\nWest gate"))
    XCTAssertFalse(split.joined().contains(sample))
    XCTAssertEqual(split.last, "")
  }

  func testRetryNeverRemovesReadableResultsFromAnUnavailableTrack() async throws {
    struct Contract: Decodable {
      struct Retry: Decodable {
        struct Cue: Decodable { let at_ms: Int; let text: String }
        let ocr, speech: Cue
      }
      let partial_retry: Retry
    }
    let sample = try JSONDecoder().decode(Contract.self, from: Data(contentsOf: fixture("MediaImportFixture", "json"))).partial_retry
    let vault = try openVault()
    let library = try Library(vault: vault)
    let original = try newOriginal(fixture("test-voice", "wav"), in: vault)
    _ = try await library.saveMedia(.staged(original), batch: MediaBatch(), position: 0)
    let slide = MediaCue(kind: .ocr, atMS: sample.ocr.at_ms, text: sample.ocr.text,
                         repeatedAtMS: [sample.ocr.at_ms + 2000])
    let voice = MediaCue(kind: .speech, atMS: sample.speech.at_ms, endMS: 3800, text: sample.speech.text)
    try await library.finishMedia(original.id, analysis: MediaAnalysis(cues: [slide], failure: .missingModel))
    for replacement in [[voice], [slide], []] {
      try await library.retryMedia(original.id)
      try await library.finishMedia(original.id, analysis: MediaAnalysis(cues: replacement, failure: .recognition))
      let reopened = try Library(vault: openVault())
      let book = try await reopened.snapshot()
      XCTAssertEqual(book.media.first?.cues, [slide, voice])
      XCTAssertEqual(book.mediaMatches(slide.text).first?.cue, 0)
      XCTAssertEqual(book.mediaMatches(voice.text).first?.cue, 1)
      XCTAssertTrue(book.media.first?.state.canRetry == true)
    }
    for failed in [slide, voice] {
      try await library.retryMedia(original.id)
      let prefix = MediaCue(kind: failed.kind, atMS: 0, text: "只读到开头")
      try await library.finishMedia(original.id, analysis: MediaAnalysis(
        cues: [prefix], failure: .recognition, failedTracks: [failed.kind]
      ))
      let reopened = try Library(vault: openVault())
      let book = try await reopened.snapshot()
      XCTAssertEqual(book.media.first?.cues, [slide, voice])
    }
  }

  func testRecognitionWriteFailureKeepsOriginalAndAllowsRetryWithoutBlockingTheNextFile() async throws {
    let vault = try openVault()
    let library = try Library(vault: vault, makeEngine: { SyntheticSpeech() })
    let first = try newOriginal(fixture("test-voice", "wav"), in: vault)
    let second = try newOriginal(fixture("test-reply", "wav"), in: vault)
    let batch = MediaBatch()
    _ = try await library.saveMedia(.staged(first), batch: batch, position: 0)
    _ = try await library.saveMedia(.staged(second), batch: batch, position: 1)
    var connection: OpaquePointer?
    XCTAssertEqual(sqlite3_open(database.path, &connection), SQLITE_OK)
    defer { sqlite3_close(connection) }
    let fault = """
      CREATE TRIGGER no_space BEFORE UPDATE ON vault WHEN NEW.id = 'media/item/\(first.id.uuidString)'
      BEGIN SELECT RAISE(ABORT, 'fixture: full'); END
      """
    XCTAssertEqual(sqlite3_exec(connection, fault, nil, nil, nil), SQLITE_OK)
    _ = try await library.processNextMedia()
    _ = try await library.processNextMedia()
    let partial = try await library.snapshot()
    XCTAssertEqual(partial.media.map(\.state), [.failed, .ready])
    XCTAssertEqual(partial.media.first?.failure, .resultStorage)
    XCTAssertFalse(try first.bytes(0..<1024, in: vault).isEmpty)
    XCTAssertEqual(sqlite3_exec(connection, "DROP TRIGGER no_space", nil, nil, nil), SQLITE_OK)
    try await library.retryMedia(first.id)
    _ = try await library.processNextMedia()
    let restarted = try Library(vault: openVault())
    let after = try await restarted.snapshot()
    XCTAssertEqual(after.media.map(\.state), [.ready, .ready])
    XCTAssertEqual(after.mediaMatches("会议室").map(\.id), [first.id, second.id])
  }

  @available(iOS 26, *)
  private func movie(seconds: Int = 8) async throws -> URL {
    let video = folder.appending(path: "slides.mov")
    let writer = try AVAssetWriter(outputURL: video, fileType: .mov)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
      AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 1200, AVVideoHeightKey: 360
    ])
    let receiver = writer.inputPixelBufferReceiver(for: input, pixelBufferAttributes: nil)
    try writer.start()
    writer.startSession(atSourceTime: .zero)
    for index in 0..<seconds {
      let png = try imageFile(index < 3 ? "SOUTH PIER 123" : "NORTH GATE 603")
      let slide = try XCTUnwrap(UIImage(data: Data(contentsOf: png))?.cgImage)
      var pixel: CVPixelBuffer?
      CVPixelBufferCreate(nil, 1200, 360, kCVPixelFormatType_32BGRA, nil, &pixel)
      let buffer = try XCTUnwrap(pixel)
      CVPixelBufferLockBaseAddress(buffer, [])
      let context = try XCTUnwrap(CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: 1200, height: 360,
                                             bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                                             space: CGColorSpaceCreateDeviceRGB(),
                                             bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue))
      context.draw(slide, in: CGRect(x: 0, y: 0, width: 1200, height: 360))
      CVPixelBufferUnlockBaseAddress(buffer, [])
      try await receiver.append(CVReadOnlyPixelBuffer(unsafeBuffer: buffer), with: CMTime(value: Int64(index), timescale: 1))
    }
    writer.endSession(atSourceTime: CMTime(value: Int64(seconds), timescale: 1))
    receiver.finish()
    await writer.finishWriting()
    if let error = writer.error { throw error }
    let composition = AVMutableComposition()
    for (source, kind, offset) in [(video, AVMediaType.video, 0), (try fixture("test-voice", "wav"), .audio, 1)] {
      let asset = AVURLAsset(url: source)
      let tracks = try await asset.loadTracks(withMediaType: kind)
      let track = try XCTUnwrap(tracks.first)
      let time = try await track.load(.timeRange)
      let out = try XCTUnwrap(composition.addMutableTrack(withMediaType: kind, preferredTrackID: kCMPersistentTrackID_Invalid))
      try out.insertTimeRange(time, of: track, at: CMTime(value: Int64(offset), timescale: 1))
    }
    let result = folder.appending(path: "showcase.mov")
    let export = try XCTUnwrap(AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetPassthrough))
    try await export.export(to: result, as: .mov)
    return result
  }

  func testSpeechAndScreenWordsUseTheVideoClock() async throws {
    guard #available(iOS 26, *) else { throw XCTSkip("The synthetic movie writer requires iOS 26") }
    let vault = try openVault()
    let models = try fixture("Speech")
    let library = try Library(vault: vault, makeEngine: { try OfflineSpeech(folder: models) })
    let movie = try await movie()
    let clip = try newOriginal(movie, in: vault)
    _ = try await library.saveMedia(.staged(clip), batch: MediaBatch(), position: 0)
    try FileManager.default.removeItem(at: movie)
    _ = try await library.processNextMedia()
    let book = try await library.snapshot()
    let result = try XCTUnwrap(book.media.first)
    XCTAssertEqual(result.state, .ready)
    XCTAssertEqual(result.durationMS, 8000)
    let speech = try XCTUnwrap(book.mediaMatches("会议室").first?.cue)
    XCTAssertEqual(result.cues[speech].atMS, 1000, accuracy: 50)
    XCTAssertEqual(result.cues.filter { $0.kind == .ocr }.count, 2)
    let screen = try XCTUnwrap(book.mediaMatches("gate").first?.cue)
    XCTAssertEqual(result.cues[screen].atMS, 3000, accuracy: 50)
    XCTAssertEqual(result.cues.map(\.atMS), result.cues.map(\.atMS).sorted())
  }

  @MainActor func testLongStaticVideoKeepsOneCaptionAndTheClosestFrameAfterReopen() async throws {
    guard #available(iOS 26, *) else { throw XCTSkip("The synthetic movie writer requires iOS 26") }
    let vault = try openVault()
    let library = try Library(vault: vault, makeEngine: { SyntheticSpeech() })
    let clip = try newOriginal(try await movie(seconds: 26), in: vault)
    _ = try await library.saveMedia(.staged(clip), batch: MediaBatch(), position: 0)
    _ = try await library.processNextMedia()
    let reopened = try Library(vault: openVault())
    let book = try await reopened.snapshot()
    let item = try XCTUnwrap(book.media.first)
    XCTAssertEqual(item.state, .ready)
    let frames = item.cues.filter { $0.kind == .ocr }
    XCTAssertEqual(frames.count, 2)
    XCTAssertEqual(frames.last?.atMS, 4000)
    let speech = MediaCue(kind: .speech, atMS: 22_600, text: "Check the north gate.")
    let match = try XCTUnwrap(MediaWords(cues: frames + [speech]).matches().first)
    XCTAssertEqual(match.phrase, "north gate")
    XCTAssertEqual(frames[match.frame].atMS, 4000)
    XCTAssertEqual(match.frameAtMS, 22_000)
    let playback = try await MediaPlayback(reader: MediaReader(clip, vault: vault), startMS: match.frameAtMS)
    XCTAssertEqual(playback.position, 22)
    XCTAssertEqual(MediaPlayback.clock(playback.position), "0:22")
  }
}

extension RecordingRenderTests {
  @MainActor func testLinkedMediaInAPrivateConversationOnNarrowPhone() async throws {
    var talk = PhoneAudioFixture.talk()
    talk.isPrivate = true
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    let target = MediaTarget(talk)
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "test-voice", withExtension: "wav"))
    let other = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "test-reply", withExtension: "wav"))
    let batch = MediaBatch(title: "展厅北门", isPrivate: true)
    let audio = try newOriginal(url, isPrivate: true, in: f.vault)
    let reply = try newOriginal(other, isPrivate: true, in: f.vault)
    _ = try await f.library.saveMedia(.staged(audio), batch: batch, position: 0, to: target)
    _ = try await f.library.saveMedia(.staged(reply), batch: batch, position: 1)
    await f.phone.loadLocalRecords()
    XCTAssertEqual(target.items(in: f.phone.book, linked: true).map(\.id), [audio.id])
    XCTAssertEqual(target.items(in: f.phone.book, linked: false).map(\.id), [reply.id])
    let narrow = CGSize(width: 320, height: 660)
    try await render(ConversationPage(id: talk.id, target: nil, query: ""), phone: f.phone,
                     name: "media-linked-talk", size: narrow)
    try await render(MediaImportPage(target: target), phone: f.phone, name: "media-link-picker", size: narrow, dark: true)
  }

  @MainActor func testMediaImportAndPlaybackAtNarrowWidths() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "test-voice", withExtension: "wav"))
    let other = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "test-reply", withExtension: "wav"))
    let batch = MediaBatch(title: "展厅入口", body: "第二版演示", isPrivate: true)
    let audio = try newOriginal(url, isPrivate: true, in: f.vault)
    let reply = try newOriginal(other, isPrivate: true, in: f.vault)
    _ = try await f.library.saveMedia(.staged(audio), batch: batch, position: 0)
    _ = try await f.library.saveMedia(.staged(reply), batch: batch, position: 1)
    let line = MediaCue(kind: .speech, atMS: 1200, endMS: 2800, text: "左侧入口暂时保留。")
    try await f.library.finishMedia(audio.id, analysis: MediaAnalysis(cues: [line]))
    try await f.library.finishMedia(reply.id, analysis: MediaAnalysis(failure: .missingModel))
    await f.phone.loadLocalRecords()
    let narrow = CGSize(width: 320, height: 650)
    try await render(MediaImportPage(received: [url, other]), phone: f.phone, name: "media-choose", size: narrow)
    try await render(Timeline(), phone: f.phone, name: "media-timeline", size: narrow, dark: true)
    let page = MediaDetailPage(id: audio.id, query: "入口", target: 0)
    try await render(page, phone: f.phone, name: "media-audio", size: narrow, type: .accessibility1, settle: 450)
  }
}
