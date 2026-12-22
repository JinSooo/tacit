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
