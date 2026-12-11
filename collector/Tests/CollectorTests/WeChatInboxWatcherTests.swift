import CollectorCore
import Foundation
import Testing
@testable import Collector

@Suite struct WeChatInboxWatcherTests {
  @MainActor @Test func chatsLeftInTheInboxAreHandedOverOnceAndThenDeleted() async throws {
    let base = FileManager.default.temporaryDirectory.appendingPathComponent("wechat-watch-\(UUID().uuidString)", isDirectory: true)
    let inbox = base.appendingPathComponent("wechat-inbox", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: base) }
    try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    let export = base.appendingPathComponent("聊天记录_20261201_1021.zip")
    try Data("PK".utf8).write(to: export)
    // Shared while Tacit was not running.
    let waiting = try WeChatInbox.store(export, in: inbox)

    var received: [String] = []
    var readable: [Bool] = []
    let watcher = WeChatInboxWatcher(directory: inbox) { urls in
      received += urls.map(\.lastPathComponent)
      readable += urls.map { FileManager.default.fileExists(atPath: $0.path) }
    }
    #expect(watcher.start())
    defer { watcher.stop() }
    #expect(received == [waiting.lastPathComponent])

    let later = try WeChatInbox.store(export, in: inbox)
    for _ in 0..<250 where received.count < 2 { try await Task.sleep(for: .milliseconds(20)) }
    #expect(received == [waiting.lastPathComponent, later.lastPathComponent])
    #expect(readable == [true, true])
    #expect(WeChatInbox.pending(in: inbox).isEmpty)
    #expect(FileManager.default.fileExists(atPath: export.path))
  }
}
