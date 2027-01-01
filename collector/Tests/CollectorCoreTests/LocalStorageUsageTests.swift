import Darwin
import Foundation
import Testing
@testable import CollectorCore

@Test func localStorageUsageMatchesSharedDesktopCategories() async throws {
  let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/local-storage-usage.json").standardizedFileURL
  let examples = try JSONDecoder().decode([String: [[String]]].self, from: Data(contentsOf: fixture))
  for key in ["common", "desktop"] {
    for row in try #require(examples[key]) {
      let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      defer { try? FileManager.default.removeItem(at: root) }
      let file = root.appendingPathComponent(row[0])
      try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data(repeating: 1, count: 8_192).write(to: file)
      let actual = try await LocalStorageUsage.read(in: root)
      let category = try #require(LocalStorageUsage.Category(rawValue: row[1]))
      #expect(actual.total > 0 && actual[category] == actual.total, "Unexpected category for \(row[0])")
    }
  }
}

@Test func localStorageUsageCountsAllocatedBlocksOnceAndDoesNotFollowLinks() async throws {
  let fm = FileManager.default
  let base = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? fm.removeItem(at: base) }
  let data = base.appendingPathComponent("test")
  try fm.createDirectory(at: data, withIntermediateDirectories: true)
  let empty = try await LocalStorageUsage.read(in: data)
  #expect(empty.total == 0)
  func write(_ path: String, _ count: Int) throws -> Int64 {
    let url = base.appendingPathComponent(path)
    try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data(repeating: 5, count: count).write(to: url)
    var attr = stat()
    try #require(lstat(url.path, &attr) == 0)
    return Int64(attr.st_blocks) * 512
  }

  let models = try write("test/models/weights", 4307)
  let history = try write("test/history.db", 9811) + write("test/history.db-wal", 5000)
  let audio = try write("test/audio/day/id/audio.pack", 1007)
  let frames = try write("test/visual-frames/1.frame", 6203)
  let logs = try write("test/.log", 802)
  let sparse = data.appendingPathComponent("audio/day/id/audio.pack")
  let handle = try FileHandle(forWritingTo: sparse)
  try handle.truncate(atOffset: 50_000_000)
  try handle.close()
  var attr = stat()
  try #require(lstat(sparse.path, &attr) == 0)
  let blocks = Int64(attr.st_blocks) * 512
  #expect(audio > 0)
  _ = try write("outside/untouched", 40_000)
  try fm.linkItem(at: sparse, to: data.appendingPathComponent("audio/day/second-name"))
  try fm.linkItem(at: sparse, to: data.appendingPathComponent("alias"))
  try fm.createSymbolicLink(at: data.appendingPathComponent("shortcut"), withDestinationURL: base.appendingPathComponent("outside"))
  try fm.createSymbolicLink(at: data.appendingPathComponent("models/loop"), withDestinationURL: base)
  try fm.createSymbolicLink(at: data.appendingPathComponent("models/extra"), withDestinationURL: base.appendingPathComponent("outside/untouched"))
  let usage = try await LocalStorageUsage.read(in: data)
  #expect(usage[.models] == models)
  #expect(usage[.history] == history)
  #expect(usage[.audio] == blocks)
  #expect(usage[.frames] == frames)
  #expect(usage[.other] == logs)
  #expect(usage.total == models + history + blocks + frames + logs)
  #expect(fm.fileExists(atPath: sparse.path))
  await #expect(throws: POSIXError.self) {
    try await LocalStorageUsage.read(in: data.appendingPathComponent("shortcut"))
  }
  await #expect(throws: POSIXError.self) {
    try await LocalStorageUsage.read(in: data.appendingPathComponent("missing"))
  }
}
