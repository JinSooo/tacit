import CryptoKit
import XCTest
@testable import Tacit

private actor Downloads {
  let folder: URL
  var requested: [URL] = []
  private var responses: [URL: Data] = [:]

  init(_ folder: URL) { self.folder = folder }

  func serve(_ data: Data, at url: URL) { responses[url] = data }

  func get(_ url: URL) async throws -> URL {
    requested.append(url)
    try await Task.sleep(for: .milliseconds(10))
    guard let data = responses[url] else { throw URLError(.notConnectedToInternet) }
    let temporary = folder.appending(path: "download-" + UUID().uuidString)
    try data.write(to: temporary)
    return temporary
  }
}

final class SpeechInstallerTests: XCTestCase {
  private let first = URL(string: "https://primary.invalid/one")!
  private let mirror = URL(string: "https://mirror.invalid/one")!
  private let second = URL(string: "https://primary.invalid/two")!
  private let good = Data("synthetic model".utf8)
  private let bad = Data("incorrect model".utf8)

  private func resource(_ name: String, _ urls: [URL], optional: Bool = false) -> SpeechResource {
    SpeechResource(file: name, bytes: good.count,
                   sha256: SHA256.hash(data: good).map { String(format: "%02x", $0) }.joined(),
                   optional: optional, urls: urls)
  }

  private func directory() throws -> URL {
    let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    return root
  }

  func testBadHashFailsOverAndFailedDownloadResumesFromVerifiedFiles() async throws {
    XCTAssertNil(Bundle.main.url(forResource: "Speech", withExtension: nil))
    let root = try directory(), dir = root.appending(path: "Speech")
    let files = [resource("one", [first, mirror]), resource("sub/two", [second])]
    let probe = Downloads(root)
    await probe.serve(bad, at: first)
    await probe.serve(good, at: mirror)
    let installer = SpeechInstaller(directory: dir, resources: files) { url, _ in try await probe.get(url) }
    let total = try await installer.missingBytes()
    XCTAssertEqual(total, 2 * good.count)
    do { _ = try await installer.prepare(); XCTFail("Incomplete installation") }
    catch SpeechSetupError.unavailable {}
    XCTAssertEqual(try Data(contentsOf: dir.appending(path: "one")), good)
    let remaining = try await installer.missingBytes()
    XCTAssertEqual(remaining, good.count)
    XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appending(path: "sub/two").path))
    await probe.serve(good, at: second)
    async let a = installer.prepare()
    async let b = installer.prepare()
    let (one, two) = try await (a, b)
    XCTAssertEqual(one.directory, two.directory)
    let complete = try await installer.missingBytes()
    XCTAssertEqual(complete, 0)
    let downloads = await probe.requested
    XCTAssertEqual(downloads, [first, mirror, second, second])
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), ["Speech"])
    let offline = SpeechInstaller(directory: dir, resources: files) { _, _ in
      XCTFail("A verified file was fetched again"); throw SpeechSetupError.unavailable
    }
    _ = try await offline.prepare()
    // A later launch must reject a corrupted file with the right length.
    try bad.write(to: dir.appending(path: "one"))
    let damaged = SpeechInstaller(directory: dir, resources: files) { _, _ in throw URLError(.notConnectedToInternet) }
    do { _ = try await damaged.prepare(); XCTFail("Damaged model was accepted") }
    catch SpeechSetupError.unavailable {}
    XCTAssertEqual(try Data(contentsOf: dir.appending(path: "sub/two")), good)
  }

  @MainActor func testExplicitRetryCanInstallWithNoNewMicrophoneBlocks() async throws {
    let root = try directory(), probe = Downloads(root)
    let models = root.appending(path: "Speech")
    let installer = SpeechInstaller(directory: models, resources: [resource("one", [first])]) { url, _ in
      try await probe.get(url)
    }
    let vault = try Vault(file: root.appending(path: "fixture.sqlite"), key: SymmetricKey(size: .bits256))
    let suite = "SpeechRetry-" + UUID().uuidString
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    let phone = Phone()
    phone.connect(try Library(vault: vault, installer: installer), microphone: try Microphone(vault: vault, preferences: prefs))
    do { try await phone.prepareSpeech(); XCTFail("Offline install succeeded") }
    catch SpeechSetupError.unavailable {}
    XCTAssertEqual(phone.speechSetup, .waiting)
    // A foreground transition or a backoff timeout must leave the manual
    // retry visible. There is no recording to trigger another download.
    phone.resumePendingWork()
    await phone.refresh()
    XCTAssertEqual(phone.speechSetup, .waiting)
    await probe.serve(good, at: first)
    phone.retrySpeechSetup()
    phone.retrySpeechSetup()
    let deadline = ContinuousClock.now + .seconds(5)
    while phone.speechSetup != .ready && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertEqual(phone.speechSetup, .ready)
    XCTAssertFalse(phone.enabled)
    let requests = await probe.requested
    XCTAssertEqual(requests, [first, first])
    XCTAssertEqual(try Data(contentsOf: models.appending(path: "one")), good)
  }

  func testOptionalTaggerFailureAllowsTranscription() async throws {
    let root = try directory()
    let files = [resource("one", [first]), resource("tagger", [second], optional: true)]
    try good.write(to: root.appending(path: "one"))
    let installer = SpeechInstaller(directory: root, resources: files) { _, _ in throw URLError(.timedOut) }
    let result = try await installer.prepare()
    XCTAssertFalse(result.music)
  }
}
