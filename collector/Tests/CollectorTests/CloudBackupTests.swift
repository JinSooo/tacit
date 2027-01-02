import AppKit
import UniformTypeIdentifiers
import Foundation
import Testing
@testable import Collector

@Test func cloudBackupCredentialsStayOutOfProcessArguments() throws {
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/cloud-backup.json").standardizedFileURL
  let cases = try JSONDecoder().decode([[String: String]].self, from: Data(contentsOf: file))
  for item in cases {
    let provider = try #require(IncrementalBackup.Cloud.Provider(rawValue: item["provider"]!))
    var cloud = IncrementalBackup.Cloud(provider: provider, endpoint: item["endpoint"]!, bucket: item["bucket"]!, region: item["region"]!)
    #expect(!cloud.ready)
    cloud.username = "fixture"
    cloud.password = UUID().uuidString
    #expect(cloud.ready)
    let source = IncrementalBackup.Source.cloud(cloud)
    #expect(source.arguments == ["--cloud-stdin"])
    #expect(IncrementalBackup.saveArguments(for: source) == ["--cloud-stdin", "--media", "include"])
    let input = try #require(try source.input())
    let save = try JSONDecoder().decode([String: String].self, from: Data(input.utf8))
    #expect(save == item.merging(["username": cloud.username, "password": cloud.password]) { _, new in new })
    let key = UUID().uuidString
    let restore = try #require(try source.input(key: key))
    #expect(try JSONDecoder().decode([String: String].self, from: Data(restore.utf8))["secret"] == key)
  }
}

@Test func newBackupsIncludeLocalMediaAndKeepExistingRestorePaths() throws {
  let folder = URL(fileURLWithPath: "/tmp/example backup")
  let local = IncrementalBackup.Source.folder(folder)
  #expect(IncrementalBackup.saveArguments(for: local) == ["--output", folder.path, "--media", "include"])
  #expect(local.arguments == ["--bundle", folder.path])
  #expect(IncrementalBackup.saveArguments(for: nil).isEmpty)
  #expect(IncrementalBackup.saveArguments(for: nil, expand: true) == ["--media", "include"])
}

@Test func desktopExpansionUsesTheSelectionShownWhenTheDialogOpened() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let script = root.appendingPathComponent("mock-bun")
  let selection = String(repeating: "5a", count: 32)
  let handler = """
  #!/bin/sh
  [ "$4" = save ] || exit 1
  if [ "$#" = 6 ] && [ "$RA_BACKUP_SELECTION" = inspect ]; then
    echo '{"path":"S3 · storage.example","cloud":true,"selection_id":"\(selection)"}'
  elif [ "$#" = 8 ] && [ "$7" = --media ] && [ "$8" = include ] && [ "$RA_BACKUP_SELECTION" = "\(selection)" ]; then
    echo '{"path":"S3 · storage.example","cloud":true,"include_media":true}'
  else
    echo backup_selection_changed >&2
    exit 1
  fi
  """
  try handler.write(to: script, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: script.path)
  let config = Config(dataDir: root, repo: root.path, bun: script.path)
  let kept = try await IncrementalBackup.backUp(config: config)
  #expect(kept.scope == .text)
  let expanded = try await IncrementalBackup.backUp(config: config, expanding: kept)
  #expect(expanded.scope == .all)
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let stale = try decoder.decode(IncrementalBackup.Status.self, from:
    Data(#"{"path":"S3 · storage.example","cloud":true,"selection_id":"changed"}"#.utf8))
  #expect(!kept.sameSelection(as: stale))
  do {
    _ = try await IncrementalBackup.backUp(config: config, expanding: stale)
    Issue.record("An expired approval must not select a new cloud destination.")
  } catch let error as IncrementalBackup.Failure {
    #expect(error.code == "backup_selection_changed")
  }
}

@Test func desktopBackupScopesAreIndependentOfLastCounts() throws {
  struct Example: Decodable {
    let recordings, screenshots: Bool
    let status: IncrementalBackup.Status
  }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/backup-scopes.json").standardizedFileURL
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let cases = try decoder.decode([Example].self, from: Data(contentsOf: file))
  for item in cases {
    let scope = item.status.scope
    #expect(scope.includesAudio == item.recordings)
    #expect((scope == .frames || scope == .all) == item.screenshots)
    #expect((scope.addition == nil) == (item.recordings && item.screenshots))
    #expect(item.status.sameSelection(as: item.status))
    #expect(!item.status.sameSelection(as: nil))
    for other in cases where other.status.scope != scope {
      #expect(!item.status.sameSelection(as: other.status))
    }
  }
}

@Test func backupMediaStatusPreservesCountsAndOldTextOnlyProfiles() throws {
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/backup-media.json").standardizedFileURL
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  decoder.dateDecodingStrategy = .custom { _ in Date(timeIntervalSince1970: 0) }
  let saved = try decoder.decode(IncrementalBackup.Status.self, from: Data(contentsOf: file))
  #expect(saved.scope == .all)
  #expect(saved.last?.media?.recordings == 1)
  #expect(saved.last?.media?.frames == 1)
  #expect(saved.last?.media?.pending == 1)
  let old = try decoder.decode(IncrementalBackup.Status.self, from: Data(#"{"path":"test"}"#.utf8))
  #expect(old.last == nil)
  #expect(old.scope == .text)
}

private struct BackupProvidersFixture: Decodable {
  struct Preset: Decodable {
    let id: String
    let provider: String
    let endpoint: String
    let region: String
    let storageBytes: Int64
    let monthlyUploadBytes: Int64
  }
  struct Retention: Decodable {
    let defaultKeep: Int
    let minKeep: Int
    let maxKeep: Int
  }
  let presets: [Preset]
  let retention: Retention
}

@Test func backupCloudPresetsMatchSharedFixture() throws {
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/backup-providers.json").standardizedFileURL
  let fixture = try JSONDecoder().decode(BackupProvidersFixture.self, from: Data(contentsOf: file))
  #expect(Set(fixture.presets.map(\.id)) == Set(IncrementalBackup.CloudPreset.allCases.filter { $0 != .s3 && $0 != .webdav }.map(\.rawValue)))
  for entry in fixture.presets {
    let preset = try #require(IncrementalBackup.CloudPreset(rawValue: entry.id))
    var draft = IncrementalBackup.CloudDraft(preset: preset)
    #expect(draft.endpoint.isEmpty == (preset != .jianguoyun && preset != .pan123))
    #expect(draft.target == nil)
    draft.username = "example-key"
    draft.password = "example-secret"
    draft.account = "0123456789abcdef0123456789abcdef"
    draft.bucket = "sample-library"
    if preset == .b2 { draft.region = "us-west-004" }
    if preset == .infinicloud { draft.endpoint = "https://sample.infini-cloud.net/dav/folder/" }
    let target = try #require(draft.target)
    let endpoint = entry.endpoint.isEmpty ? draft.endpoint : entry.endpoint
      .replacingOccurrences(of: "{account}", with: draft.account)
      .replacingOccurrences(of: "{region}", with: draft.region)
    #expect(target.provider.rawValue == entry.provider)
    #expect(target.endpoint == endpoint)
    #expect(target.region == entry.region.replacingOccurrences(of: "{region}", with: draft.region))
    #expect((preset.storageBytes ?? 0) == entry.storageBytes)
    #expect((preset.monthlyUploadBytes ?? 0) == entry.monthlyUploadBytes)
    let source = IncrementalBackup.Source.cloud(target)
    let body = try #require(try source.input())
    let payload = try JSONDecoder().decode([String: String].self, from: Data(body.utf8))
    #expect(payload["preset"] == nil && payload["account"] == nil)
    #expect(payload["endpoint"] == endpoint)
  }
  #expect(BackupSpaceInspection.defaultKeep == fixture.retention.defaultKeep)
  #expect(BackupSpaceInspection.validKeep == fixture.retention.minKeep...fixture.retention.maxKeep)
}

@Test func backupCloudPresetChangesClearCredentialsAndValidateTargets() throws {
  var draft = IncrementalBackup.CloudDraft()
  draft.account = "1234.example.com"
  draft.bucket = "sample-library"
  draft.username = "example-user"
  draft.password = "example-secret"
  #expect(draft.target == nil)
  draft.account = "0123456789ABCDEF0123456789ABCDEF"
  #expect(draft.target?.endpoint == "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com")
  draft.select(.b2)
  #expect([draft.region, draft.endpoint, draft.account, draft.bucket, draft.username, draft.password].allSatisfy { $0.isEmpty })
  draft.region = "us-west-004/path"
  draft.bucket = "sample-library"
  draft.username = "example-key"
  draft.password = "example-secret"
  #expect(draft.target == nil)
  draft.select(.jianguoyun)
  #expect([draft.region, draft.account, draft.bucket, draft.username, draft.password].allSatisfy { $0.isEmpty })
  draft.endpoint += "existing/"
  draft.username = "example@example.invalid"
  draft.password = "example-password"
  #expect(draft.target?.endpoint == "https://dav.jianguoyun.com/dav/existing/")
  draft.endpoint = "https://elsewhere.example/dav/"
  #expect(draft.target == nil)
  draft.select(.infinicloud)
  #expect(draft.endpoint.isEmpty)
  draft.username = "example"
  draft.password = "example-password"
  for endpoint in ["storage.example/dav/", "http://storage.example/dav/", "https://me@storage.example/dav/",
                   "https://storage.example/dav/?id=3", "https://storage.example/dav/#id",
                   "https://sample.teracloud.jp.example/dav/", "https://sample.infini-cloud.net:1234/dav/"] {
    draft.endpoint = endpoint
    #expect(draft.target == nil)
  }
  draft.endpoint = "https://sample.teracloud.jp/dav/personal%20folder/"
  #expect(draft.target != nil)
  draft.username = "example:user"
  #expect(draft.target == nil)
  draft.select(.pan123)
  #expect(draft.username.isEmpty && draft.password.isEmpty)
  draft.username = "sample"
  draft.password = "sample-app-password"
  for address in ["http://webdav.123pan.cn/webdav/", "https://webdav.123pan.cn.other.example/webdav/",
                  "https://webdav.123pan.cn:8080/webdav", "https://webdav.123pan.cn/other",
                  "https://webdav.123pan.cn/webdav/a/%2e%2e/b", "https://webdav.123pan.cn/webdav/%2Fother",
                  "https://webdav.123pan.cn/webdav/%252e%252e", "https://webdav.123pan.cn/webdav/%5cother",
                  "https://webdav.123pan.cn@other.example/webdav/"] {
    draft.endpoint = address
    #expect(draft.target == nil)
  }
  draft.endpoint = "https://webdav.123pan.cn/webdav/Library%20B/"
  #expect(draft.target?.endpoint == draft.endpoint)
  draft.select(.webdav)
  draft.endpoint = "http://localhost:8080/dav/"
  draft.username = "example"
  draft.password = "example-password"
  #expect(draft.target != nil)
  draft.select(.s3)
  draft.endpoint = "https://storage.example/folder/"
  draft.bucket = "sample-library"
  draft.username = "example-key"
  draft.password = "example-secret"
  #expect(draft.target == nil)
  draft.endpoint = "https://storage.example"
  #expect(draft.target != nil)
}

@Test func driveFolderAndFileUseDifferentActionsAndKeepTheConfiguredDestinationDistinct() throws {
  let url = URL(fileURLWithPath: "/Sample Drive/Backups")
  let automatic = IncrementalBackup.DriveChoice.automatic
  #expect(automatic.action == "save")
  #expect(automatic.arguments(url) == ["--output", url.path, "--drive", "--media", "include"])
  #expect(IncrementalBackup.DriveChoice.file.action == "pack")
  #expect(IncrementalBackup.DriveChoice.file.arguments(url) == ["--output", url.path])
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let drive = try decoder.decode(IncrementalBackup.Status.self, from:
    Data(#"{"drive":true,"store":"garden","path":"/drive","include_media":true}"#.utf8))
  let folder = try decoder.decode(IncrementalBackup.Status.self, from:
    Data(#"{"store":"garden","path":"/drive","include_media":true}"#.utf8))
  #expect(drive.drive == true && drive.cloud == nil)
  #expect(drive.scope == .all)
  #expect(!drive.sameSelection(as: folder))
  let result = try decoder.decode(IncrementalBackup.DriveFile.self, from:
    Data(#"{"path":"/drive/Test.tacit-backup","records":781,"written_bytes":10954,"media":{"recordings":2,"frames":5,"pending":1}}"#.utf8))
  #expect(result.writtenBytes == 10954 && result.media.pending == 1)
}

@Test @MainActor func recoveryChooserAcceptsBothFoldersAndDesktopFiles() async {
  let result = await IncrementalBackup.pickFolder(acceptsBackupFile: true) { panel, reply in
    #expect(panel.canChooseFiles && panel.canChooseDirectories)
    #expect(panel.allowedContentTypes.contains { $0.preferredFilenameExtension == "tacit-backup" })
    reply(.cancel)
  }
  #expect(result == nil)
}
