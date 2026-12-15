import Foundation
import Testing
@testable import Collector

/// Exercise the actual Bun and Swift endpoints. A worker can also exit without sending “done”.
@Test(arguments: [false, true])
@MainActor func menuBarFollowsLocalSummaryUntilCompletionOrExit(workerExits: Bool) async throws {
  let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: directory) }
  let activity = LocalSummaryActivity {}
  activity.observe(directory)
  defer { activity.stop() }

  let input = Pipe(), worker = Process()
  worker.currentDirectoryURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  worker.executableURL = URL(fileURLWithPath: "/usr/bin/env")
  worker.arguments = [ProcessInfo.processInfo.environment["BUN_PATH"] ?? "bun", "-e", """
    import { beginMacSummary } from "./hub/src/llm/mac-summary.ts";
    const end = beginMacSummary(process.argv[1]);
    if (!end) process.exit(1);
    for await (const line of console) {
      if (line === "exit") process.exit(0);
      end();
    }
    """, directory.path]
  worker.standardInput = input
  try worker.run()
  defer {
    try? input.fileHandleForWriting.close()
    if worker.isRunning { worker.terminate() }
  }
  func waitForActivity(_ expected: Bool) async throws {
    for _ in 0..<250 {
      if activity.active == expected { return }
      try await Task.sleep(for: .milliseconds(20))
    }
    try #require(activity.active == expected)
  }
  try await waitForActivity(true)
  try input.fileHandleForWriting.write(contentsOf: Data((workerExits ? "exit\n" : "done\n").utf8))
  try await waitForActivity(false)
  if !workerExits { #expect(worker.isRunning) }
}
