import AVFoundation
import CryptoKit
import ImageIO
import Security
import SwiftUI
import Synchronization
import WatchKit
import XCTest
@testable import Tacit_Watch

@MainActor
final class SyntheticMic: WristInput {
  var permitted = true
  var permissionDenied: Bool { !permitted }
  var permissionGranted: Bool { permitted }
  var running = false
  var routeChanged = false
  var sampleRate = 48_000.0
  var segmentFrames = WristWriter.segmentFrames
  var starts = 0
  var onStart: (() -> Void)?
  var writer: WristWriter?
  var onRequest: (() -> Void)?
  var sampleTime: Int64 = 0

  func requestPermission() async -> Bool {
    onRequest?()
    return permitted
  }

  func start(box: WristOutbox, recipient: Data?, resumedFrom: UUID?,
             event: @escaping @Sendable (UUID, WristWriter.Event) -> Void) throws -> WristWriter {
    starts += 1
    let writer = try WristWriter(box: box, start: Date(), recipient: recipient, rate: sampleRate,
                                 segmentFrames: segmentFrames, resumedFrom: resumedFrom, event: event)
    self.writer = writer
    running = true
    sampleTime = 0
    onStart?()
    return writer
  }

  func send(_ count: Int, silent: Bool = false) {
    let audio = (0..<count).map { silent ? Float(0) : 0.2 * sin(Float($0) * 2 * .pi / 96) }
    audio.withUnsafeBufferPointer {
      writer?.accept($0.baseAddress, count: count, rate: sampleRate, at: sampleTime)
    }
    sampleTime += Int64(count)
  }

  func stop() {
    running = false
    writer = nil
  }
}

final class WatchExperienceTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private var box: WristOutbox { WristOutbox(root: root, deviceKey: key) }

  override func setUpWithError() throws { _ = try WristTransfer.directory(root) }
  override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

  @MainActor private func wait(_ condition: () -> Bool) async throws {
    for _ in 0..<150 {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTFail("Recorder did not reach expected state")
  }

  #if targetEnvironment(simulator)
  @MainActor func testFirstOfflineUseCreatesDeviceOnlyKeyAndNeverReplacesALostKey() async throws {
    let account = "wrist-test-\(UUID())"
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword, kSecAttrService: try XCTUnwrap(Bundle.main.bundleIdentifier),
      kSecAttrAccount: account
    ]
    defer { SecItemDelete(query as CFDictionary) }
    let first = try WristOutbox.open(root: root, account: account)
    let mic = SyntheticMic()
    let recorder = WristRecorder(input: mic)
    recorder.foreground = true
    await recorder.start(box: first, recipient: nil)
    mic.send(12_000)
    try await wait { recorder.phase == .recording }
    recorder.stop()
    try await wait { recorder.phase == .idle }
    let pending = try WristOutbox.open(root: root, account: account).pending()
    let entry = try XCTUnwrap(pending.entries.first)
    XCTAssertNil(entry.recipient)
    XCTAssertEqual(entry.audio.frames, 4_000, accuracy: 1)
    var read = query
    read[kSecReturnAttributes] = true
    var result: CFTypeRef?
    XCTAssertEqual(SecItemCopyMatching(read as CFDictionary, &result), errSecSuccess)
    let attributes = try XCTUnwrap(result as? [CFString: Any])
    XCTAssertEqual(attributes[kSecAttrAccessible] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
    XCTAssertEqual(SecItemDelete(query as CFDictionary), errSecSuccess)
    XCTAssertThrowsError(try WristOutbox.open(root: root, account: account))
    XCTAssertEqual(SecItemCopyMatching(read as CFDictionary, nil), errSecItemNotFound)
    XCTAssertTrue(FileManager.default.fileExists(atPath: first.file(entry.id).path))
  }

  @MainActor func testUpgradeProtectsAnExistingChoiceWithoutRewritingItsCredentials() throws {
    let account = "wrist-upgrade-\(UUID())"
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword, kSecAttrService: try XCTUnwrap(Bundle.main.bundleIdentifier),
      kSecAttrAccount: account
    ]
    defer { SecItemDelete(query as CFDictionary) }
    let prior = try WristOutbox.open(root: root, account: account)
    let computer = wristTestComputer()
    try prior.select(computer)
    let marker = root.appending(path: "destination.required")
    let destination = root.appending(path: "destination.sealed")
    let credentials = try Data(contentsOf: destination)
    try FileManager.default.removeItem(at: marker) // On-disk state of a previous build.
    let upgraded = try WristOutbox.open(root: root, account: account)
    XCTAssertEqual(try upgraded.computer(), computer)
    XCTAssertEqual(try Data(contentsOf: destination), credentials)
    XCTAssertTrue(try Data(contentsOf: marker).isEmpty)
    try FileManager.default.removeItem(at: destination)
    let queue = WristDesktopQueue()
    try queue.load(WristOutbox.open(root: root, account: account))
    XCTAssertEqual(queue.captureRecipient, WristComputer.watchOnly)
  }

  @MainActor func testLegacyDesktopOriginalPreventsPhoneFallbackWhenBothChoiceFilesAreMissing() throws {
    let account = "wrist-upgrade-\(UUID())"
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword, kSecAttrService: try XCTUnwrap(Bundle.main.bundleIdentifier),
      kSecAttrAccount: account
    ]
    defer { SecItemDelete(query as CFDictionary) }
    let prior = try WristOutbox.open(root: root, account: account)
    let desktop = wristTestComputer()
    let draft = try WristDraft(box: prior, start: .now, recipient: desktop.recipient)
    try draft.append(Data(repeating: 8, count: 512))
    let original = try XCTUnwrap(draft.finish(interrupted: false))
    let upgraded = try WristOutbox.open(root: root, account: account)
    let queue = WristDesktopQueue()
    try queue.load(upgraded)
    XCTAssertTrue(queue.pairingUnreadable)
    XCTAssertEqual(queue.captureRecipient, WristComputer.watchOnly)
    let local = try WristDraft(box: upgraded, start: .now, recipient: queue.captureRecipient)
    try local.append(Data(repeating: 9, count: 512))
    let copy = try XCTUnwrap(local.finish(interrupted: false))
    try queue.select(nil, box: upgraded)
    XCTAssertFalse(queue.pairingUnreadable)
    XCTAssertNil(queue.captureRecipient)
    let phone = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    XCTAssertThrowsError(try upgraded.prepare(for: copy.id, recipient: phone, retention: 7))
    XCTAssertEqual(try upgraded.load(original.id).recipient, desktop.recipient)
    XCTAssertNil(try WristOutbox.open(root: root, account: account).computer())
  }
  #endif

  #if WRIST_PACED && targetEnvironment(simulator)
  // A separate opt-in run. Unlike accelerated storage tests, this keeps
  // the normal progress watchdog alive across a real 30-minute rollover.
  // No audio session, physical microphone or wireless link is exercised.
  @MainActor func testPacedCaptureAcrossARealHalfHourBoundary() async throws {
    let rate = WristTransfer.rate, slice = WristTransfer.rate / 50
    let seconds = 1_802, tail = 739
    let mic = SyntheticMic()
    mic.sampleRate = Double(rate)
    let recorder = WristRecorder(input: mic)
    recorder.foreground = true
    let destination = wristTestComputer()
    var disk = box
    let longestWrite = Mutex(Duration.zero)
    let write = disk.disk.write
    disk.disk.write = { handle, data in
      let begin = ContinuousClock.now
      try write(handle, data)
      let elapsed = ContinuousClock.now - begin
      longestWrite.withLock { $0 = max($0, elapsed) }
    }
    try disk.select(destination)
    let total = seconds * rate + tail
    var original = SHA256()
    var seed: UInt32 = 42
    // Vary the quiet signal for each packet. An accidental repeat of the
    // preceding sample buffer must fail the final comparison.
    var pcm = [Int16](repeating: 0, count: slice)
    var floats = [Float](repeating: 0, count: slice)
    await recorder.start(box: disk, recipient: destination.recipient)
    defer { if mic.running { recorder.stop() } }
    let writer = try XCTUnwrap(mic.writer)
    let started = ContinuousClock.now
    var deadline = started
    var latest = Duration.zero
    for offset in stride(from: 0, to: total, by: slice) {
      let count = min(slice, total - offset)
      for i in 0..<count {
        seed = seed &* 1_664_525 &+ 1_013_904_223
        let value = Int16(truncatingIfNeeded: seed >> 16) >> ((offset / rate) % 5 + 1)
        pcm[i] = value.littleEndian
        floats[i] = Float(value) / 32_768
      }
      pcm.withUnsafeBytes { original.update(bufferPointer: UnsafeRawBufferPointer(rebasing: $0.prefix(count * 2))) }
      deadline += .microseconds(Int64(count * 1_000_000 / rate))
      try await Task.sleep(until: deadline, tolerance: .milliseconds(1), clock: .continuous)
      latest = max(latest, ContinuousClock.now - deadline)
      guard mic.running else { return XCTFail("Stopped at \(offset) frames: \(String(describing: recorder.problem))") }
      writer.accept(floats, count: count, rate: mic.sampleRate, at: Int64(offset))
      // Exercise the recorder's lifecycle state only, not OS suspension.
      if offset == rate * 15 { recorder.foreground = false }
      if offset == rate * 1_801 { recorder.foreground = true }
      if offset > 0, offset.isMultiple(of: rate * 60) {
        XCTAssertTrue(recorder.hasLiveInput)
        XCTAssertEqual(mic.starts, 1)
        print("[wrist-paced] minute=\(offset / rate / 60) storedFrames=\(recorder.frames) maxLate=\(latest) maxWrite=\(longestWrite.withLock { $0 })")
      }
    }
    recorder.stop()
    try await wait { recorder.phase == .idle }
    XCTAssertNil(recorder.problem)
    XCTAssertEqual(recorder.frames, Int64(total))
    let entries = try disk.pending().entries
    XCTAssertEqual(entries.map(\.audio.frames), [1_800 * rate, 2 * rate + tail])
    XCTAssertEqual(Set(entries.compactMap(\.scene)).count, 1)
    var readback = SHA256()
    for entry in entries {
      XCTAssertEqual(entry.recipient, destination.recipient)
      XCTAssertFalse(entry.audio.interrupted)
      try entry.audio.read(disk.file(entry.id)) { readback.update(data: $0) }
    }
    XCTAssertEqual(readback.finalize(), original.finalize())
    XCTAssertGreaterThanOrEqual(ContinuousClock.now - started, .seconds(seconds))
    print("[wrist-paced] frames=\(total) files=\(entries.count) starts=\(mic.starts) elapsed=\(ContinuousClock.now - started)")
  }
  #endif

  @MainActor func testOfflineFirstTapRequiresConsentAndActualFramesAndSavesTail() async throws {
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source)
    await recorder.start(box: box, recipient: nil)
    XCTAssertFalse(source.running)
    recorder.foreground = true
    source.permitted = false
    await recorder.start(box: box, recipient: nil)
    XCTAssertEqual(recorder.problem, .denied)
    XCTAssertTrue(try box.pending().entries.isEmpty)
    source.permitted = true
    recorder.foreground = true
    XCTAssertNil(recorder.problem)
    source.onRequest = { recorder.foreground = false }
    await recorder.start(box: box, recipient: nil)
    XCTAssertFalse(source.running)
    source.onRequest = nil
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    XCTAssertEqual(recorder.phase, .starting)
    XCTAssertEqual(recorder.frames, 0)
    source.send(12_000)
    try await wait { recorder.phase == .recording }
    XCTAssertGreaterThan(recorder.frames, 0)
    XCTAssertTrue(try box.pending(recoverDrafts: false).entries.isEmpty)
    source.send(12_000)
    recorder.stop()
    try await wait { recorder.phase == .idle }
    let entry = try XCTUnwrap(box.pending().entries.first)
    XCTAssertNil(entry.recipient)
    XCTAssertEqual(entry.audio.frames, 8000, accuracy: 1)
    XCTAssertEqual(Int64(entry.audio.frames), recorder.frames)
    XCTAssertFalse(entry.audio.interrupted)
    XCTAssertEqual(try entry.audio.read(box.file(entry.id)).frames, entry.audio.frames)
    XCTAssertFalse(source.running)
  }

  @MainActor func testClockBreakStopsAndDoesNotRestartInBackground() async throws {
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source)
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    source.send(12_000)
    try await wait { recorder.phase == .recording }
    recorder.foreground = false
    source.sampleTime += 48_000
    source.send(12_000)
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .interrupted)
    XCTAssertFalse(source.running)
    XCTAssertEqual(try box.pending().entries.first?.audio.interrupted, true)
    recorder.foreground = true
    XCTAssertFalse(source.running)
  }

  @MainActor func testDeadInputNeverClaimsSavedAudio() async throws {
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source)
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    source.send(8000, silent: true)
    recorder.stop()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .input)
    XCTAssertNil(recorder.lastSaved)
    XCTAssertTrue(try box.pending().entries.isEmpty)
  }

  @MainActor func testStopWhileOpeningNeverLeavesMicrophoneRunningOrCreatesEmptyRecording() async throws {
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source)
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    XCTAssertEqual(recorder.phase, .starting)
    recorder.stop()
    XCTAssertFalse(source.running)
    recorder.stop()
    try await wait { recorder.phase == .idle }
    XCTAssertNil(recorder.lastSaved)
    XCTAssertTrue(try box.pending().entries.isEmpty)

    await recorder.start(box: box, recipient: nil)
    source.send(2400)
    recorder.stop()
    try await wait { recorder.phase == .idle }
    let memo = try XCTUnwrap(box.pending().entries.first)
    XCTAssertEqual(memo.audio.frames, 800, accuracy: 1)
    XCTAssertFalse(source.running)
  }

  /// Real SwiftUI rendering in the watchOS test host. These attachments cover
  /// content bounds, not the system status bar or physical device interaction.
  @MainActor func testWatchFrames() async throws {
    #if DEBUG
    try await wait { WristScreen.geometry != nil }
    let host = try XCTUnwrap(WristScreen.geometry)
    let device = WKInterfaceDevice.current().screenBounds.size
    print("Wrist viewport \(host.size), safe insets \(host.insets), screen \(device)")
    XCTAssertLessThanOrEqual(host.size.height, device.height)
    #endif
    func attach(_ image: CGImage, as name: String) throws {
      let data = NSMutableData()
      let target = try XCTUnwrap(CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil))
      CGImageDestinationAddImage(target, image, nil)
      XCTAssertTrue(CGImageDestinationFinalize(target))
      let attachment = XCTAttachment(data: data as Data, uniformTypeIdentifier: "public.png")
      attachment.name = name + ".png"
      attachment.lifetime = .keepAlways
      add(attachment)
    }
    @discardableResult
    func capture(_ name: String, _ phase: WristRecorder.Phase, _ status: WristDelivery = .init(),
                 issue: WristRecorder.Problem? = nil, size: CGSize = CGSize(width: 162, height: 160),
                 language: String = "zh-Hans", type: DynamicTypeSize = .large, dark: Bool = true,
                 reduced: Bool = false, frames: Int = 71 * WristTransfer.rate,
                 quiet: Bool = false, transferred: Bool = false, resuming: Bool = false) throws -> Int {
      var insets = EdgeInsets()
      #if DEBUG
      if size == host.size { insets = host.insets }
      #endif
      let layout = WristFaceLayout(size: size, insets: insets)
      let face = WristFace(layout: layout, phase: phase, frames: Int64(frames), problem: issue,
                           delivery: status, reduceMotion: reduced, action: {}, quiet: quiet, transferred: transferred,
                           resuming: resuming, computer: {}, linked: status.direct)
        .environment(\.locale, Locale(identifier: language))
        .environment(\.colorScheme, dark ? .dark : .light)
        .environment(\.dynamicTypeSize, type)
        .frame(width: size.width, height: size.height)
      let renderer = ImageRenderer(content: face)
      renderer.scale = 2
      let image = try XCTUnwrap(renderer.cgImage)
      // A 49 mm host can have a 160.5 pt viewport. Convert to pixels first.
      XCTAssertEqual(image.width, Int((size.width * renderer.scale).rounded()))
      XCTAssertEqual(image.height, Int((size.height * renderer.scale).rounded()))
      // Check the actual painted control as well as the reserved touch areas.
      XCTAssertGreaterThanOrEqual(layout.side, 44)
      XCTAssertLessThanOrEqual(layout.center.y + layout.side / 2, size.height - WristFaceLayout.footer)
      XCTAssertEqual(layout.center.y + insets.top, (size.height + insets.top + insets.bottom) / 2, accuracy: 0.5)
      var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
      let top = try pixels.withUnsafeMutableBytes { data -> Int in
        let context = try XCTUnwrap(CGContext(data: data.baseAddress, width: image.width, height: image.height,
          bitsPerComponent: 8, bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        // Ignore the separate status controls. They can have a warm tint too.
        let cutoff = Int((size.height - WristFaceLayout.footer) * renderer.scale)
        var left = image.width, right = 0, first = image.height, last = 0
        for y in 0..<cutoff {
          for x in 0..<image.width {
            let offset = (y * image.width + x) * 4
            if Int(data[offset]) - Int(data[offset + 2]) > 60 {
              left = min(left, x)
              right = max(right, x)
              first = min(first, y)
              last = max(last, y)
            }
          }
        }
        XCTAssertGreaterThan(right - left, 80, "\(name) did not display its record control")
        XCTAssertEqual(CGFloat(right + left + 1) / 2, layout.center.x * renderer.scale, accuracy: 1, name)
        XCTAssertEqual(CGFloat(first + last + 1) / 2, layout.center.y * renderer.scale, accuracy: 1, name)
        return first
      }
      try attach(image, as: name)
      return top
    }
    try capture("01-idle", .idle)
    try capture("02-starting", .starting)
    try capture("03-recording", .recording)
    try capture("04-recording", .recording, frames: 72 * WristTransfer.rate)
    try capture("05-saving", .saving)
    try capture("06-pending", .idle, .init(state: .waiting, pending: 2))
    try capture("07-received", .idle, .init(state: .sent))
    try capture("08-offline", .idle, .init(state: .openPhone, pending: 1), type: .xxxLarge)
    try capture("09-denied", .idle, issue: .denied, language: "en", type: .xxxLarge)
    try capture("10-reduced", .recording, language: "en", type: .xxLarge, reduced: true, frames: 3665 * WristTransfer.rate)
    try capture("11-large", .idle, .init(state: .retry, pending: 1), size: CGSize(width: 205, height: 210), language: "en")
    try capture("12-light", .idle, .init(state: .expired, pending: 1), dark: false)
    try capture("13-interrupted", .idle, issue: .interrupted, type: .xLarge)
    #if DEBUG
    let idle = try capture("14-host-idle", .idle, size: host.size)
    let opening = try capture("15-host-opening", .starting, size: host.size)
    let recording = try capture("16-host-recording", .recording, size: host.size)
    try capture("17-host-denied", .idle, issue: .denied, size: host.size, language: "en", type: .xxxLarge)
    try capture("18-host-offline", .idle, .init(state: .openPhone, pending: 2), size: host.size, type: .xxxLarge)
    try capture("19-host-opening-en", .starting, size: host.size, language: "en", type: .xxxLarge, reduced: true)
    try capture("20-host-recording-en", .recording, size: host.size, language: "en", type: .xxxLarge, reduced: true)
    let saving = try capture("21-host-saving", .saving, size: host.size)
    let saved = try capture("22-host-saved", .idle, .init(state: .waiting, pending: 1), size: host.size)
    let pending = try capture("23-host-open", .idle, .init(state: .openPhone, pending: 1), size: host.size)
    try capture("24-host-denied-zh", .idle, issue: .denied, size: host.size, type: .xxxLarge)
    let received = try capture("25-host-received", .idle, .init(state: .sent), size: host.size)
    let quiet = try capture("52-wrist-down", .recording, size: host.size, quiet: true)
    let offer = try capture("53-handoff", .idle, .init(state: .waiting, pending: 3), size: host.size, transferred: true)
    let paused = try capture("54-interruption", .idle, .init(state: .waiting, pending: 1), issue: .interrupted, size: host.size)
    try capture("55-interruption-en", .idle, issue: .interrupted, size: host.size, language: "en", type: .xxxLarge)
    try capture("56-handoff-confirmed", .idle, .init(state: .sent), size: host.size, transferred: true)
    let waiting = try capture("57-waiting-resume", .idle, issue: .interrupted, size: host.size, resuming: true)
    let draining = try capture("58-draining", .saving, issue: .interrupted, size: host.size, resuming: true)
    try capture("59-handoff-expired", .idle, .init(state: .expired, pending: 2),
                size: host.size, transferred: true)
    try capture("60-handoff-storage", .idle, .init(state: .waiting, pending: 3), issue: .storage,
                size: host.size, transferred: true)
    try capture("61-handoff-one", .idle, .init(state: .waiting, pending: 1), size: host.size,
                language: "en", type: .xxxLarge, transferred: true)
    XCTAssertEqual(waiting, draining)
    XCTAssertEqual(waiting, paused)
    for top in [quiet, offer, paused] { XCTAssertLessThanOrEqual(abs(top - idle), 1) }
    // Neither an actionable status nor an arriving receipt should move
    // the Record button under a finger as a second memo is started.
    for top in [opening, recording, saving, saved, pending, received] {
      XCTAssertLessThanOrEqual(abs(top - idle), 1, "Record control moved during recording or delivery")
    }
    try capture("26-host-expired", .idle, .init(state: .expired, pending: 2), size: host.size, type: .xxxLarge)
    try capture("27-host-expired-en", .idle, .init(state: .expired, pending: 2), size: host.size,
                language: "en", type: .xxxLarge)
    try capture("28-host-changed-en", .idle, .init(state: .changed, pending: 2), size: host.size,
                language: "en", type: .xxxLarge)
    try capture("29-host-storage", .idle, issue: .storage, size: host.size, language: "en", type: .xxxLarge)
    try capture("30-host-locked", .idle, .init(state: .locked), size: host.size, language: "en", type: .xxxLarge)
    // The List/ScrollView containers are system-owned. Render the same
    // production row/actions at the measured content width, at full height.
    func contents<V: View>(_ name: String, _ content: V, language: String = "zh-Hans",
                           type: DynamicTypeSize = .large) throws {
      let view = content
        .environment(\.locale, Locale(identifier: language))
        .environment(\.colorScheme, .dark)
        .environment(\.dynamicTypeSize, type)
        .padding(.horizontal, 5)
        .frame(width: host.size.width)
        .fixedSize(horizontal: false, vertical: true)
        .background(.black)
      let renderer = ImageRenderer(content: view)
      renderer.scale = 2
      let image = try XCTUnwrap(renderer.cgImage)
      XCTAssertEqual(image.width, Int(host.size.width * 2))
      try attach(image, as: name)
    }
    let item = WristCopy(id: UUID(), start: Date(timeIntervalSince1970: 1798611050), duration: 73,
                         interrupted: false, state: .stalled)
    try contents("31-copy-retry", WristCopyActions(item: item, failed: false, retry: {}, ask: {}))
    try contents("32-copy-cancel-first", WristCopyConfirmation(item: item, cancel: {}, confirm: {}))
    try contents("33-copy-cancel-en", WristCopyConfirmation(item: item, cancel: {}, confirm: {}), language: "en", type: .xxxLarge)
    let changed = WristCopy(id: UUID(), start: item.start, duration: 0.4, state: .changed)
    try contents("34-copy-changed", WristCopyActions(item: changed, failed: false, retry: {}, ask: {}), type: .xxxLarge)
    try contents("35-copy-changed-en", WristCopyActions(item: changed, failed: false, retry: {}, ask: {}),
                 language: "en", type: .xxxLarge)
    try capture("36-host-stalled", .idle, .init(state: .stalled, pending: 1), size: host.size)
    try capture("37-fractional-height", .recording, size: CGSize(width: 207, height: 160.5))
    try contents("38-copy-expired", WristCopyActions(item: WristCopy(id: UUID(), start: item.start, duration: 73,
                                                                     state: .expired), failed: false, retry: {}, ask: {}))
    try capture("39-host-removed", .idle, .init(state: .removed, pending: 1), size: host.size, type: .xxxLarge)
    try capture("40-host-removed-en", .idle, .init(state: .removed, pending: 1), size: host.size,
                language: "en", type: .xxxLarge, reduced: true)
    let removed = WristCopy(id: UUID(), start: item.start, duration: 73, state: .removed)
    try contents("41-copy-removed", WristCopyActions(item: removed, failed: false, retry: {}, ask: {}), type: .xxxLarge)
    try contents("42-copy-removed-confirm", WristCopyConfirmation(item: removed, cancel: {}, confirm: {}))
    try capture("43-day", .recording, size: host.size, frames: 86_400 * WristTransfer.rate)
    try capture("44-day-en", .recording, size: host.size, language: "en", type: .xxxLarge,
                frames: 86_400 * WristTransfer.rate)
    try capture("45-thermal", .idle, issue: .thermal, size: host.size, type: .xxxLarge)
    try capture("46-thermal-en", .idle, issue: .thermal, size: host.size, language: "en", type: .xxxLarge)
    try capture("47-denied-pending", .idle, .init(state: .waiting, pending: 3), issue: .denied, size: host.size)
    try capture("48-interrupted-pending", .idle, .init(state: .waiting, pending: 3, interrupted: true),
                issue: .interrupted, size: host.size, type: .xxxLarge)
    try capture("49-requesting", .requesting, size: host.size)
    try capture("50-unlock", .idle, .init(state: .unlockPhone, pending: 2), size: host.size)
    try capture("51-damaged", .idle, .init(state: .damaged, pending: 1), size: host.size)
    try capture("52-connected", .idle, .init(state: .waiting, pending: 3, direct: true), size: host.size)
    try capture("53-offline", .idle, .init(state: .retry, pending: 48, direct: true), size: host.size, type: .xxxLarge)
    try capture("54-onset", .starting, .init(state: .waiting, pending: 1, direct: true), size: host.size, frames: 0)
    try capture("55-live", .recording, size: host.size, frames: 16_000)
    try capture("56-live", .recording, size: host.size, frames: 32_000)
    // The two screens must be comparable side by side, including leading zeros.
    struct Pairing: Decodable {
      struct Challenge: Decodable { let addrs: [String]; let code: String }
      let verify: Challenge
    }
    let sample = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "watch-desktop-pairing", withExtension: "json"))
    let challenge = try JSONDecoder().decode(Pairing.self, from: Data(contentsOf: sample)).verify
    let address = try XCTUnwrap(challenge.addrs.first)
    try contents("57-address", WristAddress(address: .constant(address), changing: false, busy: false, action: {}))
    try contents("58-verify", WristCode(code: challenge.code, waiting: false, accept: {}, cancel: {}))
    try contents("59-waiting", WristCode(code: challenge.code, waiting: true, accept: {}, cancel: {}))
    try contents("60-verify-en", WristCode(code: challenge.code, waiting: false, accept: {}, cancel: {}),
                 language: "en", type: .xxxLarge)
    var direct = WristCopy(id: UUID(), start: item.start, duration: 73, upload: .init(state: .consent))
    var player = WristListening(listen: { _ in }, stop: {})
    try contents("61-local", WristCopyActions(item: direct, failed: false, retry: {}, ask: {}, authorize: {}, player: player))
    try contents("62-consent", WristConsent(cancel: {}, confirm: {}))
    try contents("63-consent-en", WristConsent(cancel: {}, confirm: {}), language: "en", type: .xxxLarge)
    direct.upload = .init(state: .ready)
    try contents("64-ready", WristCopyActions(item: direct, failed: false, retry: {}, ask: {}, authorize: {}, player: player))
    player.active = direct.id
    player.preparing = true
    try contents("66-route", WristCopyActions(item: direct, failed: false, retry: {}, ask: {}, player: player))
    player.preparing = false
    player.elapsed = 23
    try contents("67-listening", WristCopyActions(item: direct, failed: false, retry: {}, ask: {}, player: player))
    player.elapsed = 24
    try contents("68-listening", WristCopyActions(item: direct, failed: false, retry: {}, ask: {}, player: player))
    player.active = nil
    player.failed = true
    try contents("69-listen-error", WristCopyActions(item: direct, failed: false, retry: {}, ask: {}, player: player),
                 language: "en", type: .xxxLarge)
    try contents("70-address", WristAddress(address: .constant(""), changing: false, busy: false, action: {}))
    try contents("71-address-en", WristAddress(address: .constant("192.168.200.253:49994"), changing: true, busy: false, action: {}),
                 language: "en", type: .xxxLarge)
    try contents("65-remove", WristCopyConfirmation(item: direct, cancel: {}, confirm: {}))
    try capture("72-pairing-issue", .idle, .init(pairingUnreadable: true), size: host.size)
    try contents("73-recover", WristPairingRecovery(reconnect: {}, usePhone: {}))
    try contents("74-recover-en", WristPairingRecovery(reconnect: {}, usePhone: {}),
                 language: "en", type: .xxxLarge)
    let local = WristCopy(id: UUID(), start: item.start, duration: 73,
                          upload: .init(), watchOnly: true, detached: true)
    let listen = WristListening(listen: { _ in }, stop: {})
    try contents("75-local-only", WristCopyActions(item: local, failed: false, retry: {}, ask: {}, player: listen))
    try contents("76-local-delete", WristCopyConfirmation(item: local, cancel: {}, confirm: {}))
    try contents("77-local-delete-en", WristCopyConfirmation(item: local, cancel: {}, confirm: {}),
                 language: "en", type: .xxxLarge)
    try contents("78-local-delete-large", WristCopyConfirmation(item: local, cancel: {}, confirm: {}), type: .xxxLarge)
    try contents("79-recover-large", WristPairingRecovery(reconnect: {}, usePhone: {}), type: .xxxLarge)
    try contents("80-local-only-en", WristCopyActions(item: local, failed: false, retry: {}, ask: {}, player: listen),
                 language: "en", type: .xxxLarge)
    #endif
  }
}

extension WatchExperienceTests {
  @MainActor func testUnchangedRouteDoesNotInterruptHealthyRecording() async throws {
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source)
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    source.send(12_000)
    try await wait { recorder.phase == .recording }
    recorder.foreground = false
    for reason in [AVAudioSession.RouteChangeReason.newDeviceAvailable, .oldDeviceUnavailable, .categoryChange] {
      NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: nil,
        userInfo: [AVAudioSessionRouteChangeReasonKey: reason.rawValue])
      XCTAssertTrue(source.running)
      XCTAssertEqual(recorder.phase, .recording)
    }
    recorder.stop()
    try await wait { recorder.phase == .idle }
    XCTAssertFalse(try XCTUnwrap(box.pending().entries.first).audio.interrupted)
  }

  @MainActor func testInterruptionWhileAwaitingPermissionCancelsRequest() async throws {
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source)
    recorder.foreground = true
    source.onRequest = {
      NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: nil,
        userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
    }
    await recorder.start(box: box, recipient: nil)
    XCTAssertFalse(source.running)
    XCTAssertEqual(recorder.phase, .idle)
    XCTAssertEqual(recorder.problem, .interrupted)
    recorder.stop()
    try await wait { recorder.phase == .idle }
  }
}

extension WatchExperienceTests {
  @MainActor func testChangedInputOrStoppedEngineClosesOnceWithoutBackgroundRestart() async throws {
    for lostEngine in [false, true] {
      let source = SyntheticMic()
      let recorder = WristRecorder(input: source)
      recorder.foreground = true
      await recorder.start(box: box, recipient: nil)
      source.send(12_000)
      try await wait { recorder.phase == .recording }
      recorder.foreground = false
      source.routeChanged = !lostEngine
      source.running = !lostEngine
      NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: nil,
        userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.newDeviceAvailable.rawValue])
      try await wait { recorder.phase == .idle }
      XCTAssertEqual(recorder.problem, .interrupted)
      XCTAssertTrue(try box.load(XCTUnwrap(recorder.lastSaved)).audio.interrupted)
      source.routeChanged = false
      NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: nil,
        userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
                   AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue])
      recorder.foreground = true
      XCTAssertFalse(source.running)
      XCTAssertEqual(source.starts, 1)
    }
  }

  @MainActor func testInterruptionInsideEngineStartStopsWithoutReportingSuccess() async throws {
    let source = SyntheticMic()
    source.onStart = {
      NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereLostNotification, object: nil)
    }
    let recorder = WristRecorder(input: source)
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    try await wait { recorder.phase == .idle }
    XCTAssertFalse(source.running)
    XCTAssertNil(recorder.lastSaved)
    XCTAssertEqual(recorder.problem, .interrupted)
    XCTAssertTrue(try box.pending().entries.isEmpty)
  }

  @MainActor func testOldLocalCopyDoesNotReportANewComputerAsDisconnected() async throws {
    let disk = box, old = wristTestComputer(), current = wristTestComputer()
    let draft = try WristDraft(box: disk, start: .now, recipient: old.recipient)
    try draft.append(Data(count: 16_000))
    let audio = try XCTUnwrap(draft.finish(interrupted: false))
    try disk.select(current)
    let courier = WatchCourier(recorder: WristRecorder(input: SyntheticMic()), box: disk, session: nil)
    courier.desktop.network = WristNetwork { _, _ in XCTFail("Never redirect an old original"); return Data() }
    defer { courier.setActive(false) }
    courier.setActive(true)
    try await wait { courier.copies.count == 1 }
    let copy = try XCTUnwrap(courier.copies.first)
    XCTAssertTrue(copy.detached)
    XCTAssertFalse(copy.canRetry)
    XCTAssertEqual(courier.delivery.pending, 1)
    XCTAssertNotEqual(courier.delivery.state, .changed, "A local copy says nothing about the current connection")
    XCTAssertEqual(try disk.load(audio.id).recipient, old.recipient)
    XCTAssertNil(courier.desktop.sending)
  }

  @MainActor func testMissingDestinationAfterPairingCannotSilentlySelectThePhoneAfterRelaunch() throws {
    let disk = box
    let queue = WristDesktopQueue()
    try queue.load(disk)
    XCTAssertNil(queue.captureRecipient)
    XCTAssertFalse(queue.pairingUnreadable)
    let original = wristTestComputer()
    try queue.select(original, box: disk)
    XCTAssertEqual(queue.captureRecipient, original.recipient)
    try FileManager.default.removeItem(at: root.appending(path: "destination.sealed"))
    let restarted = WristDesktopQueue()
    let reopened = WristOutbox(root: root, deviceKey: disk.deviceKey)
    try restarted.load(reopened)
    XCTAssertTrue(restarted.pairingUnreadable)
    XCTAssertEqual(restarted.captureRecipient, WristComputer.watchOnly)
    try FileManager.default.removeItem(at: root.appending(path: "destination.required"))
    try queue.load(disk)
    XCTAssertEqual(queue.captureRecipient, WristComputer.watchOnly, "The active session remembers its selection")
    try restarted.load(reopened)
    XCTAssertTrue(restarted.pairingUnreadable)
    // Only an explicit choice may resume delivery to the paired phone.
    try restarted.select(nil, box: reopened)
    XCTAssertFalse(restarted.pairingUnreadable)
    XCTAssertNil(restarted.captureRecipient)
    let again = WristDesktopQueue()
    try again.load(reopened)
    XCTAssertFalse(again.pairingUnreadable)
    XCTAssertNil(again.captureRecipient)
  }

  @MainActor func testInterruptedChoiceWriteNeverSelectsAnUnconfirmedRecipient() throws {
    let queue = WristDesktopQueue()
    var full = box
    let write = full.disk.writeMetadata
    full.disk.writeMetadata = { data, url in
      if url.lastPathComponent == "destination.sealed" { throw CocoaError(.fileWriteOutOfSpace) }
      try write(data, url)
    }
    let first = wristTestComputer(), second = wristTestComputer()
    XCTAssertThrowsError(try queue.select(first, box: full))
    try queue.load(box)
    XCTAssertTrue(queue.pairingUnreadable)
    XCTAssertEqual(queue.captureRecipient, WristComputer.watchOnly)
    try queue.select(first, box: box)
    XCTAssertThrowsError(try queue.select(second, box: full))
    XCTAssertThrowsError(try queue.select(nil, box: full))
    try queue.load(box)
    XCTAssertEqual(queue.captureRecipient, first.recipient)
    XCTAssertFalse(queue.pairingUnreadable)
  }

  @MainActor func testUnreadableDestinationLeavesLocalRecordingAndReviewAvailableWithoutRerouting() async throws {
    let mic = SyntheticMic()
    let disk = box, original = wristTestComputer(), other = wristTestComputer()
    try disk.select(original)
    let draft = try WristDraft(box: disk, start: Date().addingTimeInterval(-3), recipient: original.recipient)
    let firstPCM = Data(repeating: 23, count: 8_000)
    try draft.append(firstPCM)
    let first = try XCTUnwrap(draft.finish(interrupted: false))
    let destination = root.appending(path: "destination.sealed")
    try Data(count: 25).write(to: destination)
    let courier = WatchCourier(recorder: WristRecorder(input: mic), box: disk, session: nil)
    courier.desktop.network = WristNetwork { _, _ in XCTFail("No computer authorized for these copies"); return Data() }
    defer { courier.setActive(false) }
    courier.setActive(true)
    await courier.receiveBackground()
    XCTAssertEqual(courier.copies.map(\.id), [first.id])
    XCTAssertNotEqual(courier.delivery.state, .locked)
    XCTAssertTrue(courier.delivery.pairingUnreadable)
    XCTAssertNil(courier.desktop.computer)
    courier.press()
    try await wait { mic.running }
    guard mic.running else { return }
    mic.send(12_000)
    try await wait { courier.recorder.phase == .recording }
    courier.press()
    try await wait { courier.recorder.phase == .idle && courier.copies.count == 2 }
    let second = try XCTUnwrap(courier.recorder.lastSaved)
    XCTAssertNotEqual(second, first.id)
    XCTAssertEqual(try Data(contentsOf: destination), Data(count: 25), "Do not overwrite a damaged binding")
    try courier.selectComputer(other)
    await courier.receiveBackground()
    XCTAssertFalse(courier.delivery.pairingUnreadable)
    XCTAssertEqual(courier.copies.filter(\.watchOnly).map(\.id), [second])
    XCTAssertTrue(courier.copies.allSatisfy { $0.detached && !$0.canRetry })
    let phone = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    for id in [first.id, second] {
      XCTAssertThrowsError(try disk.prepare(for: id, recipient: phone, retention: 7))
      XCTAssertThrowsError(try disk.setUpload(.init(), id: id, for: other))
      var samples = Data()
      try disk.load(id).audio.read(disk.file(id)) { samples.append($0) }
      if id == first.id { XCTAssertEqual(samples, firstPCM) }
      else { XCTAssertEqual(samples.count / 2, 4_000, accuracy: 1) }
    }
    XCTAssertEqual(try disk.load(first.id).recipient, original.recipient)
    XCTAssertEqual(try disk.computer(), other)
  }

  @MainActor func testRisingHeatPausesInFlightDesktopWorkUntilCooling() async throws {
    var heat = ProcessInfo.ThermalState.nominal
    let disk = box, peer = wristTestComputer(), mic = SyntheticMic()
    try disk.select(peer)
    let draft = try WristDraft(box: disk, start: .now, recipient: peer.recipient)
    try draft.append(Data(count: 16_000))
    let memo = try XCTUnwrap(draft.finish(interrupted: false))
    let courier = WatchCourier(recorder: WristRecorder(input: mic, thermalState: { heat }), box: disk, session: nil)
    let started = expectation(description: "Metadata request started")
    courier.desktop.network = WristNetwork { _, _ in
      started.fulfill()
      try await Task.sleep(for: .seconds(30))
      throw WristComputer.Failure.connection
    }
    defer { courier.setActive(false) }
    courier.setActive(true)
    await fulfillment(of: [started], timeout: 3)
    XCTAssertEqual(courier.desktop.sending, memo.id)
    heat = .serious
    NotificationCenter.default.post(name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    await courier.receiveBackground()
    XCTAssertNil(courier.desktop.sending)
    XCTAssertFalse(try XCTUnwrap(courier.copies.first).queued)
    XCTAssertNil(try disk.load(memo.id).upload)
    let resumed = expectation(description: "Retry only after cooling")
    courier.desktop.network = WristNetwork { _, _ in
      resumed.fulfill()
      throw WristComputer.Failure.connection
    }
    heat = .nominal
    NotificationCenter.default.post(name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    await fulfillment(of: [resumed], timeout: 3)
    XCTAssertFalse(mic.running)
    XCTAssertEqual(try disk.load(memo.id).audio.frames, 8_000)
  }

  @MainActor func testHeatClosesAndPreservesActualAudioUntilAnotherTap() async throws {
    var heat = ProcessInfo.ThermalState.nominal
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source, thermalState: { heat })
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    source.send(12_000)
    try await wait { recorder.phase == .recording }
    recorder.foreground = false
    heat = .serious
    NotificationCenter.default.post(name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    XCTAssertTrue(source.running)
    source.send(12_000, silent: true)
    heat = .critical
    NotificationCenter.default.post(name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .thermal)
    XCTAssertFalse(source.running)
    let saved = try box.load(XCTUnwrap(recorder.lastSaved))
    XCTAssertTrue(saved.audio.interrupted)
    XCTAssertEqual(saved.audio.frames, 8_000, accuracy: 1)
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    XCTAssertFalse(source.running)
    XCTAssertEqual(recorder.problem, .thermal)
    heat = .nominal
    NotificationCenter.default.post(name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    XCTAssertEqual(source.starts, 1)
    XCTAssertFalse(source.running)
    await recorder.start(box: box, recipient: nil)
    XCTAssertTrue(source.running)
    recorder.stop()
    try await wait { recorder.phase == .idle }
  }

  @MainActor func testLowStorageBlocksStartAndClosesWithDurablePrefixDuringCapture() async throws {
    var box = self.box
    let marker = root.appending(path: "low")
    box.disk.freeBytes = { _ in FileManager.default.fileExists(atPath: marker.path) ? 1_048_576 : 128 * 1_048_576 }
    try Data().write(to: marker)
    let source = SyntheticMic()
    let recorder = WristRecorder(input: source)
    recorder.foreground = true
    await recorder.start(box: box, recipient: nil)
    XCTAssertEqual(recorder.problem, .storage)
    XCTAssertEqual(source.starts, 0)
    XCTAssertTrue(try box.pending().entries.isEmpty)
    try FileManager.default.removeItem(at: marker)
    await recorder.start(box: box, recipient: nil)
    XCTAssertTrue(source.running)
    try Data().write(to: marker)
    let samples = [Float](repeating: 0.25, count: 48_000)
    for second in 0..<32 {
      source.writer?.accept(samples, count: samples.count, rate: 48_000, at: Int64(second * samples.count))
      // These accelerated callbacks each contain a full second. Keep the
      // bursts below the copy budget so this reaches the 30 s free-space
      // check with the last two seconds still queued for the storage drain.
      if (second + 1).isMultiple(of: 8), second < 31 {
        try await wait { recorder.frames >= Int64(second - 1) * 16_000 }
      }
    }
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(recorder.problem, .storage)
    XCTAssertFalse(source.running)
    let saved = try box.load(XCTUnwrap(recorder.lastSaved))
    XCTAssertTrue(saved.audio.interrupted)
    XCTAssertEqual(saved.audio.frames, 32 * 16_000, accuracy: 1)
    XCTAssertEqual(try saved.audio.read(box.file(saved.id)).frames, saved.audio.frames)
    try FileManager.default.removeItem(at: marker)
    recorder.foreground = true
    XCTAssertFalse(source.running)
    XCTAssertEqual(source.starts, 1)
  }
}

private final class RecoveryBarrier: @unchecked Sendable {
  let entered = DispatchSemaphore(value: 0)
  let resume = DispatchSemaphore(value: 0)
  private let lock = NSLock()
  private var first = true

  func scan(_ box: WristOutbox, repair: Bool) throws -> WristOutbox.Inventory {
    XCTAssertFalse(Thread.isMainThread)
    if repair, lock.withLock({ defer { first = false }; return first }) {
      entered.signal()
      guard resume.wait(timeout: .now() + 5) == .success else { throw CocoaError(.fileReadUnknown) }
      try Task.checkCancellation()
    }
    return try box.pending(recoverDrafts: repair)
  }
}

extension WatchExperienceTests {
  @MainActor func testRecoveryYieldsToTapAndNeverRepairsARecordingOrBackgroundWake() async throws {
    let now = Date(timeIntervalSince1970: 1_720_000_000)
    let done = try WristDraft(box: box, start: now, recipient: nil)
    try done.append(Data(repeating: 27, count: 800))
    let previous = try XCTUnwrap(done.finish(interrupted: false))
    let stale: UUID
    do {
      let draft = try WristDraft(box: box, start: now.addingTimeInterval(60), recipient: nil)
      try draft.append(Data(repeating: 42, count: 800))
      stale = draft.entry.id
    }
    let barrier = RecoveryBarrier()
    let source = SyntheticMic()
    source.segmentFrames = 4_000
    let recorder = WristRecorder(input: source, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil) { try barrier.scan($0, repair: $1) }
    await courier.receiveBackground()
    XCTAssertEqual(courier.copies.map(\.id), [previous.id])
    XCTAssertFalse(try box.load(stale).finished)
    courier.setActive(true)
    try await wait { barrier.entered.wait(timeout: .now()) == .success }
    XCTAssertThrowsError(try courier.removeLocalCopy(previous.id))
    XCTAssertTrue(FileManager.default.fileExists(atPath: box.file(previous.id).path))
    courier.press()
    await Task.yield()
    XCTAssertFalse(source.running)
    barrier.resume.signal()
    try await wait { source.running }
    source.send(48_000)
    try await wait { recorder.frames >= 12_000 && courier.copies.count >= 4 }
    XCTAssertThrowsError(try courier.removeLocalCopy(previous.id))
    XCTAssertEqual(source.starts, 1)
    courier.setActive(false)
    await courier.receiveBackground()
    XCTAssertTrue(source.running)
    XCTAssertFalse(try box.load(stale).finished)
    XCTAssertFalse(courier.copies.contains(where: { $0.id == stale }))
    source.send(24_000)
    courier.setActive(true)
    courier.press()
    try await wait { recorder.phase == .idle && courier.copies.count == 8 }
    XCTAssertEqual(recorder.frames, 24_000)
    XCTAssertEqual(source.starts, 1)
    XCTAssertEqual(courier.copies.filter(\.interrupted).map(\.id), [stale])
    XCTAssertTrue(try box.load(stale).finished)
    XCTAssertEqual(try box.pending().entries.dropFirst(2).map(\.audio.frames), Array(repeating: 4000, count: 6))
    try courier.removeLocalCopy(previous.id)
    try await wait { courier.copies.count == 7 }
    XCTAssertFalse(FileManager.default.fileExists(atPath: box.folder(previous.id).path))
    XCTAssertEqual(try box.load(stale).audio.frames, 400)
  }

  @MainActor func testCancellingWhileRecoveringNeverOpensTheMicAfterTheWait() async throws {
    for event in ["second tap", "interruption", "reset", "thermal"] {
      let barrier = RecoveryBarrier()
      let mic = SyntheticMic()
      var requests = 0
      mic.onRequest = { requests += 1 }
      var heat = ProcessInfo.ThermalState.nominal
      let recorder = WristRecorder(input: mic, thermalState: { heat })
      let courier = WatchCourier(recorder: recorder, box: box, session: nil) { try barrier.scan($0, repair: $1) }
      courier.setActive(true)
      try await wait { barrier.entered.wait(timeout: .now()) == .success }
      courier.press()
      XCTAssertEqual(recorder.phase, .starting, event)
      await Task.yield()
      switch event {
      case "second tap": courier.press()
      case "interruption":
        recorder.interrupted(.began)
        recorder.interrupted(.ended(shouldResume: true))
      case "reset": NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
      default:
        heat = .critical
        NotificationCenter.default.post(name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
        heat = .nominal
      }
      barrier.resume.signal()
      await courier.receiveBackground()
      await Task.yield()
      XCTAssertEqual(requests, 0, event)
      XCTAssertEqual(mic.starts, 0, event)
      XCTAssertFalse(mic.running, event)
      XCTAssertEqual(recorder.phase, .idle, event)
      XCTAssertNil(recorder.resumeToken, event)
      XCTAssertNil(recorder.pendingInput)
      XCTAssertTrue(try box.pending().entries.isEmpty, event)
      courier.setActive(false)
    }
  }

  @MainActor func testAnImmediateFreshTapDuringTheSameRecoveryIsTheOnlyOneThatCanRecord() async throws {
    let barrier = RecoveryBarrier()
    let mic = SyntheticMic()
    var requests = 0
    mic.onRequest = { requests += 1 }
    let recorder = WristRecorder(input: mic, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil) { try barrier.scan($0, repair: $1) }
    courier.setActive(true)
    try await wait { barrier.entered.wait(timeout: .now()) == .success }
    courier.press()
    let first = try XCTUnwrap(recorder.pendingInput)
    courier.press()
    XCTAssertEqual(recorder.phase, .idle)
    courier.press()
    let latest = try XCTUnwrap(recorder.pendingInput)
    XCTAssertNotEqual(first, latest)
    await Task.yield()
    XCTAssertEqual(requests, 0)
    barrier.resume.signal()
    try await wait { mic.running }
    mic.send(12_000)
    try await wait { recorder.phase == .recording }
    XCTAssertNil(recorder.pendingInput)
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(requests, 1)
    XCTAssertEqual(mic.starts, 1)
    XCTAssertEqual(try box.pending().entries.map(\.audio.frames), [4_000])
  }

  @MainActor func testLeavingForegroundWhileWaitingForRecoveryDoesNotOpenMicLater() async throws {
    let barrier = RecoveryBarrier()
    let mic = SyntheticMic()
    let recorder = WristRecorder(input: mic, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil) { try barrier.scan($0, repair: $1) }
    courier.setActive(true)
    try await wait { barrier.entered.wait(timeout: .now()) == .success }
    courier.press()
    courier.setActive(false)
    barrier.resume.signal()
    await courier.receiveBackground()
    courier.setActive(true)
    await courier.receiveBackground()
    XCTAssertEqual(recorder.phase, .idle)
    XCTAssertEqual(mic.starts, 0)
    XCTAssertTrue(try box.pending().entries.isEmpty)
    courier.press()
    try await wait { mic.running }
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(mic.starts, 1)
  }
}

extension WatchExperienceTests {
  @MainActor func testInterruptionAndLiveRelayAreMutuallyExclusiveAndOldStopCannotWin() async throws {
    for choice in ["resume", "phone", "cancelWhileSaving", "cancelWhenReady", "cancelOpening"] {
      let input = SyntheticMic()
      let recorder = WristRecorder(input: input, thermalState: { .nominal })
      let courier = WatchCourier(recorder: recorder, box: box, session: nil)
      courier.link.isCharging = { false }
      courier.setActive(true)
      courier.press()
      try await wait { input.running }
      input.send(16_000)
      try await wait { recorder.phase == .recording }
      guard case let .changed(live?) = courier.link.answer(.inspect),
            case let .reserved(old) = courier.link.answer(.reserve(live)) else { return XCTFail(choice) }
      let start = ContinuousClock.now
      recorder.interrupted(.began)
      XCTAssertNotNil(recorder.resumeToken)
      if choice == "cancelWhileSaving" { courier.press() }
      try await wait { recorder.phase == .idle }
      let prior = try XCTUnwrap(recorder.lastSaved)
      XCTAssertEqual(courier.link.answer(.take(old)), .unavailable, choice)
      if choice != "cancelWhileSaving" {
        guard case let .changed(interrupted?) = courier.link.answer(.inspect),
              case let .reserved(permit) = courier.link.answer(.reserve(interrupted)) else { return XCTFail(choice) }
        XCTAssertEqual(interrupted.state, .interrupted)
        XCTAssertEqual(interrupted.revision, try box.load(prior).audio.interruption)
        XCTAssertEqual(interrupted.session, live.session)
        if choice == "phone" { XCTAssertEqual(courier.link.answer(.take(permit)), .accepted) }
        if choice == "cancelWhenReady" { courier.press() }
        recorder.interrupted(.ended(shouldResume: true))
        if choice == "cancelOpening" { courier.press() }
        if choice == "resume" {
          try await wait { input.running }
          input.send(16_000)
          try await wait { recorder.phase == .recording }
          let elapsed = start.duration(to: .now)
          XCTAssertLessThan(elapsed, .seconds(6))
          print("[watch-resume] synthetic input, interruption → durable return \(elapsed)")
          XCTAssertEqual(courier.link.answer(.take(permit)), .unavailable)
          guard case let .changed(resumed?) = courier.link.answer(.inspect) else { return XCTFail() }
          XCTAssertEqual(resumed.session, live.session)
          XCTAssertNotEqual(resumed.revision, live.revision)
          XCTAssertEqual(input.starts, 2)
          XCTAssertTrue(input.running)
          courier.press()
          try await wait { recorder.phase == .idle }
          let next = try XCTUnwrap(recorder.lastSaved)
          let a = try box.load(prior).audio
          let b = try box.load(next).audio
          XCTAssertEqual(b.resumedFrom, prior)
          XCTAssertEqual(Int(recorder.frames), a.frames + b.frames)
          continue
        }
      }
      recorder.interrupted(.ended(shouldResume: true))
      courier.setActive(false)
      courier.setActive(true)
      try await Task.sleep(for: .milliseconds(70))
      XCTAssertEqual(input.starts, 1, choice)
      XCTAssertFalse(input.running)
      XCTAssertNil(recorder.resumeToken)
      XCTAssertNil(recorder.problem)
      XCTAssertEqual(courier.link.onPhone, choice == "phone")
      XCTAssertFalse(courier.link.interrupted)
    }
  }

  @MainActor func testDeletingInterruptedCopyCancelsItsOfferAndNextTapStartsFresh() async throws {
    let input = SyntheticMic()
    let recorder = WristRecorder(input: input, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil)
    courier.link.isCharging = { false }
    courier.setActive(true)
    courier.press()
    try await wait { input.running }
    input.send(22_000)
    try await wait { recorder.phase == .recording }
    recorder.stop(reason: .interrupted)
    try await wait { recorder.phase == .idle && courier.link.interrupted && courier.copies.count == 1 }
    let deleted = try XCTUnwrap(recorder.lastSaved)
    guard case let .changed(offer?) = courier.link.answer(.inspect),
          case let .reserved(permit) = courier.link.answer(.reserve(offer)) else { return XCTFail() }
    try courier.removeLocalCopy(deleted)
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    XCTAssertFalse(courier.link.interrupted)
    XCTAssertNil(recorder.problem)
    courier.press()
    try await wait { input.running || recorder.problem != nil }
    XCTAssertTrue(input.running, "An explicit new recording must not need the deleted file")
    guard input.running else { return }
    input.send(16_000)
    try await wait { recorder.phase == .recording }
    XCTAssertEqual(courier.link.answer(.take(permit)), .unavailable)
    courier.press()
    try await wait { recorder.phase == .idle }
    let saved = try XCTUnwrap(recorder.lastSaved)
    XCTAssertNil(try box.load(saved).audio.resumedFrom)
    XCTAssertFalse(FileManager.default.fileExists(atPath: box.folder(deleted).path))
  }

  @MainActor func testOnlyFirstFileAfterInterruptionLinksToItsPredecessor() async throws {
    let input = SyntheticMic()
    input.segmentFrames = 4_000
    let recorder = WristRecorder(input: input, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil)
    courier.link.isCharging = { false }
    courier.setActive(true)
    courier.press()
    try await wait { input.running }
    input.send(15_000)
    try await wait { recorder.phase == .recording }
    recorder.stop(reason: .interrupted)
    try await wait { recorder.phase == .idle && courier.link.interrupted }
    let before = try XCTUnwrap(recorder.lastSaved)
    courier.press()
    try await wait { input.running }
    input.send(47_000)
    try await wait { recorder.phase == .recording }
    courier.press()
    try await wait { recorder.phase == .idle }
    let entries = try box.pending().entries
    XCTAssertGreaterThan(entries.count, 3)
    XCTAssertEqual(entries.compactMap(\.audio.resumedFrom), [before])
    XCTAssertTrue(try box.load(before).audio.interrupted)
    XCTAssertFalse(courier.link.interrupted)
  }

  @MainActor func testCancellingTheReturnBeforeFirstAudioKeepsTheConfirmedPhoneHandoff() async throws {
    let barrier = RecoveryBarrier()
    let mic = SyntheticMic()
    let recorder = WristRecorder(input: mic, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil) { try barrier.scan($0, repair: $1) }
    courier.link.isCharging = { false }
    courier.setActive(true)
    courier.press()
    try await wait { mic.running }
    mic.send(12_000)
    try await wait { recorder.phase == .recording }
    guard case let .changed(source?) = courier.link.answer(.inspect),
          case let .reserved(permit) = courier.link.answer(.reserve(source)) else { return XCTFail() }
    courier.setActive(false)
    XCTAssertEqual(courier.link.answer(.take(permit)), .accepted)
    try await wait { recorder.phase == .idle }
    courier.setActive(true)
    try await wait { barrier.entered.wait(timeout: .now()) == .success }

    // Cancel once while repairing an old file and again after engine start,
    // when the watch has yet to commit any audio for the return.
    courier.press()
    courier.press()
    let afterCancel = courier.link.answer(.inspect)
    barrier.resume.signal()
    XCTAssertEqual(afterCancel, .transferred(source.session))
    courier.press()
    try await wait { mic.running }
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(courier.link.answer(.inspect), .transferred(source.session))
    XCTAssertEqual(courier.link.answer(.resolve(permit)), .accepted)

    courier.press()
    try await wait { mic.running }
    XCTAssertEqual(courier.link.answer(.inspect, ready: false), .transferred(source.session))
    mic.send(12_000)
    try await wait { recorder.phase == .recording }
    guard case let .changed(live?) = courier.link.answer(.inspect) else { return XCTFail() }
    XCTAssertEqual(live.returningFrom, source.session)
    XCTAssertEqual(courier.link.answer(.take(permit)), .unavailable)
    XCTAssertTrue(mic.running)
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    XCTAssertEqual(try box.pending().entries.count, 2)
  }

  @MainActor func testLiveHandoffKeepsInputRunningUntilCommittedAndNeverRetakesNewMic() async throws {
    let input = SyntheticMic()
    let recorder = WristRecorder(input: input, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil)
    var pluggedIn = false
    courier.link.isCharging = { pluggedIn }
    courier.setActive(true)
    courier.press()
    try await wait { input.running }
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    input.send(22_000)
    try await wait { recorder.phase == .recording }
    guard case let .changed(source?) = courier.link.answer(.inspect),
          case let .reserved(first) = courier.link.answer(.reserve(source)) else { return XCTFail() }
    XCTAssertTrue(input.running)
    pluggedIn = true
    XCTAssertEqual(courier.link.answer(.take(first)), .unavailable)
    XCTAssertTrue(input.running)
    guard case let .changed(charging?) = courier.link.answer(.inspect),
          case let .reserved(second) = courier.link.answer(.reserve(charging)) else { return XCTFail() }
    XCTAssertEqual(charging.state, .charging)
    courier.setActive(false)
    XCTAssertEqual(courier.link.answer(.take(second)), .accepted)
    XCTAssertFalse(input.running)
    try await wait { recorder.phase == .idle }
    XCTAssertTrue(courier.link.onPhone)
    let entry = try XCTUnwrap(box.pending().entries.first)
    XCTAssertGreaterThan(entry.audio.frames, 0)
    XCTAssertFalse(entry.audio.interrupted)
    pluggedIn = false
    courier.setActive(true)
    courier.press()
    try await wait { input.running }
    input.send(12_000)
    try await wait { recorder.phase == .recording }
    guard case let .changed(returned?) = courier.link.answer(.inspect) else { return XCTFail() }
    XCTAssertEqual(returned.returningFrom, source.session)
    XCTAssertNotEqual(returned.session, source.session)
    XCTAssertEqual(courier.link.answer(.take(second)), .unavailable)
    XCTAssertTrue(input.running)
    courier.press()
    try await wait { recorder.phase == .idle }
    XCTAssertEqual(courier.link.answer(.inspect), .changed(nil))
    XCTAssertEqual(try box.pending().entries.count, 2)
  }
}
