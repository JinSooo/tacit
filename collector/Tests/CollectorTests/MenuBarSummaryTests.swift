import AppKit
import CollectorCore
import Foundation
import Testing
@testable import Collector

@Test @MainActor func menuBarKeepsStaticImagesAndHonorsCaptureOverrides() throws {
  let icon = MenuBarIcon()
  defer { icon.stop() }
  let button = NSStatusBarButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
  icon.show(on: button, capture: .recording, summarizing: false)
  let idle = try #require(button.image)
  icon.show(on: button, capture: .recording, summarizing: false)
  #expect(button.image === idle)
  #expect(button.accessibilityLabel() == "Tacit")
  icon.show(on: button, capture: .recording, summarizing: true, reduced: true)
  let summary = try #require(button.image)
  #expect(summary !== idle)
  #expect(button.accessibilityLabel() == "Tacit" + L10n.comma + L10n.summarizing)
  icon.show(on: button, capture: .recording, summarizing: true, reduced: true)
  #expect(button.image === summary)
  icon.show(on: button, capture: .paused, summarizing: true)
  let paused = try #require(button.image)
  #expect(paused !== idle && paused !== summary)
  #expect(button.accessibilityLabel() == "Tacit")
  icon.show(on: button, capture: .paused, summarizing: false)
  #expect(button.image === paused)
  icon.show(on: button, capture: .warning, summarizing: true)
  let warning = try #require(button.image)
  #expect(warning !== paused && warning !== summary)
  #expect(button.accessibilityLabel() == "Tacit")
  icon.show(on: button, capture: .recording, summarizing: false)
  #expect(button.image === idle)
}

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
