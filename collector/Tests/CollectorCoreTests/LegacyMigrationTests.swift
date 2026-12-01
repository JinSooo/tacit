import Foundation
import Testing
@testable import CollectorCore

@Test func legacyDataDirectoryUnloadsOldAgentsAndRenamesAtomically() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let legacy = root.appendingPathComponent("Library/Application Support/record-anything", isDirectory: true)
  let next = root.appendingPathComponent("Library/Application Support/tacit", isDirectory: true)
  try FileManager.default.createDirectory(at: legacy, withIntermediateDirectories: true)
  try Data("synthetic-db".utf8).write(to: legacy.appendingPathComponent("history.db"))

  var loaded: Set<String> = ["dev.record-anything.hub", "dev.record-anything.distill", "dev.record-anything.collector"]
  var bootouts: [String] = []
  let migrated = try LegacyMigration.migrateDataDirectoryIfNeeded(home: root, explicitDataDir: nil, launchctl: { args in
    let label = URL(fileURLWithPath: args.last ?? "").lastPathComponent
    if args.first == "print" { return loaded.contains(label) ? 0 : 113 }
    if args.first == "bootout" { loaded.remove(label); bootouts.append(label); return 0 }
    return 0
  }, sleep: { _ in })

  #expect(migrated)
  #expect(loaded.isEmpty)
  #expect(bootouts.sorted() == ["dev.record-anything.collector", "dev.record-anything.distill", "dev.record-anything.hub"])
  #expect(!FileManager.default.fileExists(atPath: legacy.path))
  #expect(try String(contentsOf: next.appendingPathComponent("history.db"), encoding: .utf8) == "synthetic-db")
  // 幂等：再次执行不会重复迁移。
  #expect(try !LegacyMigration.migrateDataDirectoryIfNeeded(home: root, explicitDataDir: nil, launchctl: { _ in 113 }))
}

@Test func legacyUserDefaultsCopiesMissingKeysOnce() {
  let suite = "top.jinso.tacit.test.\(UUID().uuidString)"
  let target = UserDefaults(suiteName: suite)!
  defer { target.removePersistentDomain(forName: suite) }
  target.set("keep-existing", forKey: "timeline.density")

  let copied = LegacyMigration.migrateUserDefaultsIfNeeded(
    target: target,
    legacyValues: ["timeline.density": "legacy-ignored", "app.language": "en", "source.audio.enabled": true]
  )
  #expect(copied)
  #expect(target.string(forKey: "timeline.density") == "keep-existing")
  #expect(target.string(forKey: "app.language") == "en")
  #expect(target.bool(forKey: "source.audio.enabled") == true)

  // 已标记迁移后不再覆盖。
  let second = LegacyMigration.migrateUserDefaultsIfNeeded(
    target: target,
    legacyValues: ["another.key": "value"]
  )
  #expect(!second)
  #expect(target.string(forKey: "another.key") == nil)
}

@Test func securityCLIFallsBackToLegacyKeychainCopiesForwardAndDeletesBoth() throws {
  let secret = String(repeating: "ab", count: 32)
  var store: [String: String] = ["record-anything:viewer-cache-key": secret]
  let runner: SecurityCLI.Runner = { args, stdin in
    if args.first == "find-generic-password" {
      let s = args[args.firstIndex(of: "-s")! + 1]
      let a = args[args.firstIndex(of: "-a")! + 1]
      if let v = store["\(s):\(a)"] { return (0, v) }
      return (44, "")
    }
    if args.first == "-i", let stdin {
      let line = String(decoding: stdin, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      let parts = line.split(separator: " ").map(String.init)
      let s = parts[parts.firstIndex(of: "-s")! + 1]
      let a = parts[parts.firstIndex(of: "-a")! + 1]
      let w = parts[parts.firstIndex(of: "-w")! + 1]
      store["\(s):\(a)"] = w
      return (0, "")
    }
    if args.first == "delete-generic-password" {
      let s = args[args.firstIndex(of: "-s")! + 1]
      let a = args[args.firstIndex(of: "-a")! + 1]
      return store.removeValue(forKey: "\(s):\(a)") != nil ? (0, "") : (44, "")
    }
    return (1, "")
  }

  let found = try SecurityCLI.findGenericPassword(account: "viewer-cache-key", runner: runner)
  #expect(found.status == 0)
  #expect(found.text == secret)
  #expect(store["tacit:viewer-cache-key"] == secret)
  #expect(store["record-anything:viewer-cache-key"] == secret)

  let deleted = try SecurityCLI.deleteGenericPassword(account: "viewer-cache-key", runner: runner)
  #expect(deleted == 0)
  #expect(store.isEmpty)
}
