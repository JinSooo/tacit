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
  #expect(IncrementalBackup.saveArguments(for: nil) == ["--media", "include"])
}

@Test func backupMediaStatusPreservesCountsAndOldTextOnlyProfiles() throws {
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/backup-media.json").standardizedFileURL
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  decoder.dateDecodingStrategy = .custom { _ in Date(timeIntervalSince1970: 0) }
  let saved = try decoder.decode(IncrementalBackup.Status.self, from: Data(contentsOf: file))
  #expect(saved.last?.media?.recordings == 1)
  #expect(saved.last?.media?.frames == 1)
  #expect(saved.last?.media?.pending == 1)
  let old = try decoder.decode(IncrementalBackup.Status.self, from: Data(#"{"path":"test"}"#.utf8))
  #expect(old.last == nil)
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
    #expect(draft.endpoint.isEmpty == (preset != .jianguoyun))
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
