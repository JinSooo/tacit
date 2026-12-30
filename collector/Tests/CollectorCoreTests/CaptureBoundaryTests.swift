import Foundation
import Testing
@testable import CollectorCore

@Test func pendingOCRSurvivesAQuickDetourButNotClosingAndReopeningTheSameWindow() throws {
  let s = Segmenter(device: "fixture")
  _ = s.observe(obs(0, "Garden"))
  _ = s.observe(obs(16, "Garden"))
  let garden = try #require(s.currentID)
  _ = s.observe(obs(17, "Chart"))
  let chart = try #require(s.currentID)
  #expect(s.retains(garden) && s.retains(chart))
  _ = s.observe(obs(20, "Garden"))
  #expect(s.currentID == garden && !s.retains(chart))
  _ = s.observe(obs(25, "Chart"))
  _ = s.observe(obs(41, "Chart"))
  #expect(!s.retains(garden))
  let last = try #require(s.currentID)
  _ = s.flush()
  _ = s.observe(obs(42, "Chart"))
  #expect(!s.retains(last))
}

@Test func identicalFramesKeepTheSameOCRCadenceAndNewTextResetsIt() {
  var normal = OCRSchedule(), reuse = OCRSchedule()
  let start = Date(timeIntervalSince1970: 1_000)
  for index in 0..<6 {
    let now = start.addingTimeInterval(Double(150 * index))
    let lines = [index == 5 ? "北侧" : "南侧"]
    normal.started("w", now: now)
    reuse.started("w", now: now)
    normal.finished("w", lines: lines)
    if index == 0 || index == 5 { reuse.finished("w", lines: lines) } else { reuse.unchanged("w") }
    for seconds in [15, 16, 30, 31, 60, 61, 120, 121] {
      let stamp = now.addingTimeInterval(Double(seconds))
      #expect(normal.due("w", now: stamp) == reuse.due("w", now: stamp))
    }
  }
}

@Test func ocrBackoffHandlesComposedWindowTitlesAndLineBoundaries() {
  var schedule = OCRSchedule()
  let start = Date(timeIntervalSince1970: 1_000)
  let a = "Café", b = "Cafe\u{301}"
  schedule.started(a, now: start)
  schedule.finished(a, lines: [a, "西侧"])
  #expect(!schedule.due(b, now: start.addingTimeInterval(5)))
  schedule.started(b, now: start.addingTimeInterval(16))
  schedule.finished(b, lines: [b, "西侧"])
  #expect(!schedule.due(a, now: start.addingTimeInterval(44)))
  schedule.started(a, now: start.addingTimeInterval(47))
  schedule.finished(a, lines: [a + "西侧"])
  #expect(schedule.due(b, now: start.addingTimeInterval(63)))
}

@Test func textAreaTailDoesNotRetainCredentialTails() {
  #expect(Text.captureSuffix("说明 AKIA1234567890ABCDEF 后续内容", limit: 12) == " 后续内容")
  let key = "-----BEGIN PRIVATE KEY-----\n" + String(repeating: "AbCd0123\n", count: 100) + "-----END PRIVATE KEY-----\n后续内容"
  #expect(Text.captureSuffix(key, limit: 100) == "\n后续内容")
}

@Test func ocrBacksOffWhileWindowTextStaysTheSame() {
  var schedule = OCRSchedule()
  let start = Date(timeIntervalSince1970: 1_000)
  func run(at seconds: TimeInterval, _ lines: [String]) -> Bool {
    let now = start.addingTimeInterval(seconds)
    guard schedule.due("w", now: now) else { return false }
    schedule.started("w", now: now); schedule.finished("w", lines: lines); return true
  }
  #expect(run(at: 0, ["a"]))
  #expect(!run(at: 15, ["a"]))
  #expect(run(at: 16, ["a"]))         // 第二次相同：间隔变 30 秒
  #expect(!run(at: 45, ["a"]))
  #expect(run(at: 47, ["a"]))         // 60 秒
  #expect(run(at: 108, ["a"]))        // 120 秒，到顶
  #expect(!run(at: 228, ["a"]))
  #expect(run(at: 229, ["b"]))        // 文字变了，回到 15 秒
  #expect(run(at: 245, ["b"]))
  #expect(schedule.due("other", now: start))
}
