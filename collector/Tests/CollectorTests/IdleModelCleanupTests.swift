import CryptoKit
import Foundation
import Testing
@testable import Collector
@testable import CollectorCore

/// Keep the production paths, allowlist, checksums and allocation accounting in
/// the test path. Only the payloads and their expected digests are synthetic.
private struct ModelFixture {
  typealias Model = TranscriptionQuality.Model
  let directory: URL
  var models: URL { directory.appendingPathComponent("models") }
  let presets: [Model]
  var cleanup: IdleModelCleanup { .init(in: directory, presets: presets) }

  static func payload(_ file: String, compact: Bool) -> Data {
    Data(repeating: file.utf8.first!, count: compact ? 5_123 : 9_678)
  }

  init(compact: Bool = false) throws {
    // Foundation shortens /private/var back to /var, a symlink on macOS.
    let physical = try #require(realpath(FileManager.default.temporaryDirectory.path, nil))
    defer { free(physical) }
    directory = URL(fileURLWithPath: String(cString: physical)).appendingPathComponent(UUID().uuidString)
    func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    presets = try [TranscriptionQuality.precise, .high].map { quality in
      let model = try #require(quality.model)
      let files = model.files.map { file -> Model.File in
        let full = Self.payload(file.file, compact: false), small = Self.payload(file.file, compact: true)
        return Model.File(file: file.file, bytes: Int64(full.count), sha256: digest(full),
                          compact: file.compact == nil ? nil : .init(bytes: Int64(small.count), sha256: digest(small)))
      }
      return Model(quality: model.quality, directory: model.directory, name: model.name, files: files)
    }
    for model in presets {
      let path = models.appendingPathComponent(model.directory)
      try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
      for file in model.files {
        try Self.payload(file.file, compact: compact && file.compact != nil).write(to: path.appendingPathComponent(file.file))
      }
    }
  }

  func folder(_ quality: TranscriptionQuality) -> URL { models.appendingPathComponent(quality.model!.directory) }
  var weights: URL { folder(.precise).appendingPathComponent("model.safetensors") }
  func dispose() { try? FileManager.default.removeItem(at: directory) }
  func select(_ quality: String?, cloud: Bool = false) throws {
    var settings = CloudTranscriptionSettings(mode: cloud ? .cloud : .local)
    settings.quality = quality
    try settings.save(in: directory)
  }
}

@Suite struct IdleModelCleanupTests {
  @Test func interruptedDownloadDoesNotHideInstalledFilesOrAuthorizeDeletingScratch() throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/desktop-model-staging.json"))
    let cases = try #require(try JSONSerialization.jsonObject(with: data) as? [[Any]])
    for entry in cases {
      let name = try #require(entry.first as? String), allowed = try #require(entry.last as? Bool)
      let fixture = try ModelFixture()
      defer { fixture.dispose() }
      let directory = fixture.folder(.precise).appendingPathComponent(name)
      try Data([0]).write(to: directory)
      #expect(!fixture.cleanup.previews().contains { $0.quality == .precise })
      try FileManager.default.removeItem(at: directory)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
      let unfinished = directory.appendingPathComponent("model.safetensors")
      try Data([17]).write(to: unfinished)
      let preview = fixture.cleanup.previews().first { $0.quality == .precise }
      #expect((preview != nil) == allowed, "unexpected result for \(name)")
      if let preview {
        #expect(fixture.cleanup.remove(preview) == .removed)
        #expect(!FileManager.default.fileExists(atPath: fixture.weights.path))
      }
      #expect(try Data(contentsOf: unfinished) == Data([17]))
    }
  }

  @Test func sharedEligibility() throws {
    struct Rule: Decodable { let candidate, selected: String; let busy, eligible: Bool }
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/desktop-model-cleanup.json"))
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    for rule in try JSONDecoder().decode([Rule].self, from: data) {
      let candidate = try #require(TranscriptionQuality(rawValue: rule.candidate))
      let selected = try #require(TranscriptionQuality(rawValue: rule.selected))
      #expect(IdleModelCleanup.eligible(candidate, selected: selected, busy: rule.busy) == rule.eligible)
      try fixture.select(rule.selected, cloud: true)
      let use = rule.busy ? try TranscriptionModelUse(in: fixture.directory) : nil
      defer { use?.release() }
      #expect(fixture.cleanup.previews().contains { $0.quality == candidate } == rule.eligible)
    }
  }

  @Test(arguments: [false, true])
  func removesOnlyConfirmedCopyAndCountsAllocatedBytes(compact: Bool) throws {
    let fixture = try ModelFixture(compact: compact)
    defer { fixture.dispose() }
    try fixture.select("fast")
    let untouched = ["audio/example.enc", "transcript.txt", "backups/example.enc", "transcription-settings.json",
                     "models/other/personal.data"] + AudioModelDownload.files.map { "models/" + $0 }
    var originals = [URL: Data]()
    for name in untouched {
      let path = fixture.directory.appendingPathComponent(name)
      try FileManager.default.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
      if !FileManager.default.fileExists(atPath: path.path) { try Data(name.utf8).write(to: path) }
      originals[path] = try Data(contentsOf: path)
    }
    let cleanup = fixture.cleanup
    let previews = cleanup.previews()
    let precise = try #require(previews.first { $0.quality == .precise })
    let high = try #require(previews.first { $0.quality == .high })
    let files = try FileManager.default.contentsOfDirectory(at: fixture.folder(.precise), includingPropertiesForKeys: nil)
    let allocated = try files.reduce(Int64(0)) { try $0 + #require(try ReclaimableFile.read($1)).bytes }
    #expect(precise.bytes == allocated)
    #expect(precise.name == TranscriptionQuality.precise.model?.name)
    #expect(cleanup.remove(precise) == .removed)
    #expect(!FileManager.default.fileExists(atPath: fixture.folder(.precise).path))
    #expect(cleanup.previews() == [high])
    #expect(cleanup.remove(precise) == .changed)
    #expect(cleanup.remove(high) == .removed)
    #expect(cleanup.previews().isEmpty)
    #expect(AudioModelDownload.isReady(in: fixture.directory))
    for (url, expected) in originals { #expect(try Data(contentsOf: url) == expected) }
  }

  @Test func preferenceChangesAndConcurrentConsumersCancelConfirmation() throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let cleanup = fixture.cleanup
    let preview = try #require(cleanup.previews().first)
    try fixture.select("precise", cloud: true)
    #expect(CloudTranscriptionSettings.load(in: fixture.directory).localQuality == .fast)
    #expect(cleanup.remove(preview) == .changed)
    #expect(cleanup.previews().map(\.quality) == [.high])
    try fixture.select("unrecognized")
    #expect(cleanup.previews().isEmpty)
    try Data("invalid".utf8).write(to: fixture.directory.appendingPathComponent("transcription-settings.json"))
    #expect(cleanup.previews().isEmpty)
    try fixture.select(nil)
    let download = try TranscriptionModelUse(in: fixture.directory)
    let worker = try TranscriptionModelUse(in: fixture.directory)
    download.release()
    #expect(cleanup.previews().isEmpty)
    #expect(cleanup.remove(preview) == .changed)
    worker.release()
    #expect(cleanup.remove(preview) == .removed)
  }

  @Test func firstShardCanBeRemovedWithoutFinishingTheDownload() throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let folder = fixture.folder(.high)
    let files = try #require(TranscriptionQuality.high.model?.files)
    for file in files.dropFirst() { try FileManager.default.removeItem(at: folder.appendingPathComponent(file.file)) }
    let first = folder.appendingPathComponent(files[0].file)
    let cleanup = fixture.cleanup
    let shard = try #require(cleanup.previews().first { $0.quality == .high })
    let bytes = try #require(try ReclaimableFile.read(first)).bytes
    #expect(shard.bytes == bytes)
    try fixture.select("high")
    #expect(cleanup.remove(shard) == .changed)
    try fixture.select("fast")
    try ModelFixture.payload(files[1].file, compact: false).write(to: folder.appendingPathComponent(files[1].file))
    #expect(cleanup.remove(shard) == .changed)
    #expect(FileManager.default.fileExists(atPath: first.path))
    let updated = try #require(cleanup.previews().first { $0.quality == .high })
    #expect(cleanup.remove(updated) == .removed)
    #expect(!FileManager.default.fileExists(atPath: folder.path))
    #expect(FileManager.default.fileExists(atPath: fixture.weights.path))
  }

  @Test(arguments: [false, true], [TranscriptionQuality.precise, .high])
  func interruptedDetachCanBeReconfirmedWithoutTouchingReinstalledModel(selected: Bool, quality: TranscriptionQuality) throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let prefix = quality == .precise ? ".removing-" : ".removing-high-"
    let target = fixture.models.appendingPathComponent(prefix + UUID().uuidString)
    let unknown = fixture.models.appendingPathComponent(".removing-not-a-model")
    let installed = fixture.folder(quality)
    let weights = installed.appendingPathComponent(try #require(quality.model?.files.first?.file))
    let expected = try Data(contentsOf: weights)
    try FileManager.default.moveItem(at: installed, to: target)
    try FileManager.default.copyItem(at: target, to: unknown)
    let interrupted = try #require(fixture.cleanup.previews().first { $0.quality == quality })
    try FileManager.default.copyItem(at: target, to: installed)
    if selected { try fixture.select(quality.rawValue) }
    let removable = fixture.cleanup.previews().filter { $0.quality == quality }
    #expect(removable.contains(interrupted))
    #expect(removable.contains { !$0.detached } == !selected)
    #expect(fixture.cleanup.remove(interrupted) == .removed)
    #expect(!FileManager.default.fileExists(atPath: target.path))
    #expect(try Data(contentsOf: weights) == expected)
    #expect(FileManager.default.fileExists(atPath: unknown.path))
    #expect(fixture.cleanup.previews().count == (selected ? 1 : 2))
  }

  @Test(arguments: [false, true]) func selectedInstallCannotReferBackToARemoval(linkFile: Bool) throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let fm = FileManager.default
    let target = fixture.models.appendingPathComponent(".removing-precise-" + UUID().uuidString)
    let installed = fixture.folder(.precise)
    try fm.moveItem(at: installed, to: target)
    let approved = try #require(fixture.cleanup.previews().first { $0.detached })
    if linkFile {
      try fm.copyItem(at: target, to: installed)
      try fm.removeItem(at: fixture.weights)
      try fm.createSymbolicLink(at: fixture.weights, withDestinationURL: target.appendingPathComponent("model.safetensors"))
    } else {
      try fm.createSymbolicLink(at: installed, withDestinationURL: target)
    }
    try fixture.select("precise")
    #expect(!fixture.cleanup.previews().contains(approved))
    #expect(fixture.cleanup.remove(approved) == .changed)
    #expect(try Data(contentsOf: fixture.weights) == ModelFixture.payload("model.safetensors", compact: false))
  }

  @Test func sameLengthUserFileCannotPassTheDigestOrReplaceAnApprovedCopy() throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let cleanup = fixture.cleanup
    let preview = try #require(cleanup.previews().first)
    let original = try Data(contentsOf: fixture.weights)
    try original.write(to: fixture.weights, options: .atomic)
    #expect(cleanup.remove(preview) == .changed)
    let replacement = Data(repeating: 42, count: original.count)
    try replacement.write(to: fixture.weights)
    let sameSize = try #require(cleanup.previews().first)
    #expect(cleanup.remove(sameSize) == .failed)
    #expect(try Data(contentsOf: fixture.weights) == replacement)
    try replacement.dropLast().write(to: fixture.weights)
    #expect(cleanup.previews().map(\.quality) == [.high])
  }

  @Test(arguments: ["notes.txt", ".download-interrupted", ".tied-compacting", ".DS_Store"])
  func unexpectedEntriesProtectTheEntireModel(_ name: String) throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let cleanup = fixture.cleanup
    let preview = try #require(cleanup.previews().first)
    let extra = fixture.folder(.precise).appendingPathComponent(name)
    try Data(name.utf8).write(to: extra)
    #expect(cleanup.remove(preview) == .changed)
    #expect(cleanup.previews().map(\.quality) == [.high])
    #expect(try Data(contentsOf: extra) == Data(name.utf8))
    #expect(FileManager.default.fileExists(atPath: fixture.weights.path))
  }

  @Test func differentlyCapitalizedFolderIsNotAPresetOnCaseInsensitiveVolumes() throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let cleanup = fixture.cleanup
    let preview = try #require(cleanup.previews().first)
    let path = fixture.folder(.precise)
    let other = fixture.models.appendingPathComponent(path.lastPathComponent.uppercased())
    try FileManager.default.moveItem(at: path, to: other)
    #expect(cleanup.remove(preview) == .changed)
    #expect(cleanup.previews().map(\.quality) == [.high])
    #expect(FileManager.default.fileExists(atPath: other.path))
  }

  @Test(arguments: ["models", "model", "file", "hardlink", "settings"])
  func refusesLinkedCopiesAndPreferences(_ kind: String) throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    try fixture.select("fast")
    let cleanup = fixture.cleanup
    let preview = try #require(cleanup.previews().first)
    let path: URL
    switch kind {
    case "models": path = fixture.models
    case "model": path = fixture.folder(.precise)
    case "settings": path = fixture.directory.appendingPathComponent("transcription-settings.json")
    default: path = fixture.weights
    }
    let target = fixture.directory.appendingPathComponent("personal")
    try FileManager.default.moveItem(at: path, to: target)
    if kind == "hardlink" { try FileManager.default.linkItem(at: target, to: path) }
    else { try FileManager.default.createSymbolicLink(at: path, withDestinationURL: target) }
    #expect(!cleanup.previews().contains { $0.quality == .precise })
    #expect(cleanup.remove(preview) == .changed)
    #expect(FileManager.default.fileExists(atPath: target.path))
    #expect(try Data(contentsOf: fixture.weights) == ModelFixture.payload("model.safetensors", compact: false))
  }

  @Test func linkedDataDirectoryStillAllowsTranscriptionButNeverCleanup() throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let link = fixture.directory.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: fixture.directory)
    defer { try? FileManager.default.removeItem(at: link) }
    let throughLink = IdleModelCleanup(in: link, presets: fixture.presets)
    let approved = try #require(fixture.cleanup.previews().first)
    do {
      let lease = try TranscriptionModelUse(in: link)
      defer { lease.release() }
      #expect(fixture.cleanup.previews().isEmpty)
      var settings = CloudTranscriptionSettings()
      settings.quality = "high"
      try settings.save(in: link)
      #expect(CloudTranscriptionSettings.load(in: fixture.directory) == settings)
    }
    #expect(!fixture.cleanup.previews().isEmpty)
    #expect(throughLink.previews().isEmpty)
    #expect(throughLink.remove(approved) == .changed)
    #expect(FileManager.default.fileExists(atPath: fixture.weights.path))
  }

  @MainActor @Test func rowRefreshesItsParentOnlyWhenFilesChange() async throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let state = IdleModelCleanupState(cleanup: fixture.cleanup)
    let end = ContinuousClock.now + .seconds(3)
    while state.previews.count < 2, ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(10)) }
    let preview = try #require(state.previews.first)
    var changes = 0
    let use = try TranscriptionModelUse(in: fixture.directory)
    await state.remove(preview) { changes += 1 }
    #expect(state.warning != nil && changes == 0)
    use.release()
    await state.remove(preview) { changes += 1 }
    #expect(changes == 1 && state.warning == nil)
    #expect(!FileManager.default.fileExists(atPath: fixture.folder(.precise).path))
  }

  @MainActor @Test func failedSecondUnlinkPreservesRemainingFilesAndRefreshesTheParent() async throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    // A real per-file ACL, unrelated to the model's length or SHA-256.
    let blocked = fixture.folder(.precise).appendingPathComponent("vocab.json")
    func permissions(_ args: [String]) throws {
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/bin/chmod")
      process.arguments = args + [blocked.path]
      try process.run()
      process.waitUntilExit()
      try #require(process.terminationStatus == 0)
    }
    try permissions(["+a", "everyone deny delete"])
    defer { if FileManager.default.fileExists(atPath: blocked.path) { try? permissions(["-N"]) } }
    let state = IdleModelCleanupState(cleanup: fixture.cleanup)
    let end = ContinuousClock.now + .seconds(3)
    while state.previews.count < 2, ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(10)) }
    let preview = try #require(state.previews.first)
    var changes = 0
    await state.remove(preview) { changes += 1 }
    #expect(changes == 1 && state.warning != nil)
    #expect(!FileManager.default.fileExists(atPath: fixture.weights.path))
    #expect(try Data(contentsOf: blocked) == ModelFixture.payload("vocab.json", compact: false))
    let remainder = try #require(fixture.cleanup.previews().first { $0.quality == .precise })
    try permissions(["-N"])
    #expect(fixture.cleanup.remove(remainder) == .changed)
    let latest = try #require(fixture.cleanup.previews().first { $0.quality == .precise })
    #expect(fixture.cleanup.remove(latest) == .removed)
    #expect(fixture.cleanup.previews().map(\.quality) == [.high])
  }

  @Test func downloadAndSelectionHoldTheModelUntilHandoffAndAllowRedownload() async throws {
    let fixture = try ModelFixture()
    defer { fixture.dispose() }
    let preset = try #require(TranscriptionQuality.precise.model)
    let cleanup = fixture.cleanup
    let preview = try #require(cleanup.previews().first)
    let marker = fixture.directory.appendingPathComponent("requested")
    let proceed = fixture.directory.appendingPathComponent("proceed")
    let command = fixture.directory.appendingPathComponent("fixture-bun")
    let executable = fixture.directory.appendingPathComponent("Fixture.app/Contents/MacOS/fixture")
    let library = fixture.directory.appendingPathComponent("Fixture.app/Contents/Frameworks/libtacit_qwen.dylib")
    try FileManager.default.createDirectory(at: library.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("fixture".utf8).write(to: library)
    let script = """
    #!/bin/sh
    set -eu
    [ "$1" = "$RA_DATA_DIR/hub/src/cli.ts" ] && [ "$2" = precise-models ] || exit 2
    if [ "${3:-}" = --installed-only ]; then
      exit 20
    fi
    [ "$#" = 2 ] || exit 2
    if [ -f "$RA_DATA_DIR/fail" ]; then
      printf '%s\\n' 'audio_models_error:network' >&2
      exit 1
    fi
    touch "$RA_DATA_DIR/requested"
    n=0
    while [ ! -f "$RA_DATA_DIR/proceed" ]; do
      n=$((n+1))
      [ "$n" -lt 500 ] || exit 3
      sleep 0.01
    done
    if [ -d "$RA_DATA_DIR/staged" ]; then
      mv "$RA_DATA_DIR/staged" "$RA_DATA_DIR/models/\(preset.directory)"
    fi
    """
    try script.write(to: command, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: command.path)
    let config = Config(dataDir: fixture.directory, repo: fixture.directory.path, bun: command.path)
    let preparing = Task { try await AudioModelDownload.prepareTranscription(.precise, config: config, allowDownload: true, executable: executable) }
    let end = ContinuousClock.now + .seconds(4)
    while !FileManager.default.fileExists(atPath: marker.path), ContinuousClock.now < end {
      try await Task.sleep(for: .milliseconds(10))
    }
    try #require(FileManager.default.fileExists(atPath: marker.path))
    #expect(cleanup.remove(preview) == .changed)
    try Data().write(to: proceed)
    let handoff = try #require(try await preparing.value)
    #expect(cleanup.remove(preview) == .changed)
    try fixture.select("precise")
    handoff.release()
    #expect(cleanup.remove(preview) == .changed)
    try fixture.select("fast")
    let fail = fixture.directory.appendingPathComponent("fail")
    try Data().write(to: fail)
    await #expect(throws: RecoveryModelDownloadError.network) {
      _ = try await AudioModelDownload.prepareTranscription(.precise, config: config, allowDownload: true, executable: executable)
    }
    try FileManager.default.removeItem(at: fail)
    #expect(cleanup.remove(preview) == .removed)
    #expect(!TranscriptionQuality.precise.isInstalled(config))
    try FileManager.default.removeItem(at: marker)
    await #expect(throws: AudioModelDownload.PreparationError.downloadRequired) {
      _ = try await AudioModelDownload.prepareTranscription(.precise, config: config, allowDownload: false, executable: executable)
    }
    #expect(!FileManager.default.fileExists(atPath: marker.path))

    // Simulate the normal installer with sparse files at the real preset sizes.
    let staged = fixture.directory.appendingPathComponent("staged")
    try FileManager.default.createDirectory(at: staged, withIntermediateDirectories: true)
    for file in preset.files {
      let url = staged.appendingPathComponent(file.file)
      try Data(repeating: 2, count: 4096).write(to: url)
      let handle = try FileHandle(forWritingTo: url)
      try handle.truncate(atOffset: UInt64(file.compact?.bytes ?? file.bytes))
      try handle.close()
    }
    let installed = try #require(try await AudioModelDownload.prepareTranscription(.precise, config: config, allowDownload: true, executable: executable))
    installed.release()
    #expect(TranscriptionQuality.precise.isInstalled(config))
    let fresh = try #require(IdleModelCleanup(in: fixture.directory).previews().first)
    #expect(fresh.quality == .precise && fresh.bytes > 0 && fresh.bytes < 1_000_000)
    #expect(cleanup.remove(preview) == .changed)
    #expect(TranscriptionQuality.precise.isInstalled(config))
  }
}
