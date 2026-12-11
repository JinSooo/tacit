import Foundation

/// 麦克风最近一段的响度和有没有人在说话，只给菜单栏面板的“在听”画声波用（docs/ui.md 第 4 节）。
/// 只在内存里留最后一个值，不存盘、不发出去；半秒没有新值就当作安静。
final class LiveAudioLevel: @unchecked Sendable {
  static let shared = LiveAudioLevel()

  private let lock = NSLock()
  private var loudness = 0.0
  private var speaking = false
  private var updated = Date.distantPast

  /// 录音管线每送来一段就调一次。dBFS 从 -60 到 -15 映射到 0…1。
  func push(dbfs: Double, speaking: Bool, at time: Date = Date()) {
    let value = min(1, max(0, (dbfs + 60) / 45))
    lock.lock(); loudness = value; self.speaking = speaking; updated = time; lock.unlock()
  }

  /// 有人在说话时返回响度，其余返回 0。
  func current(at time: Date = Date()) -> Double {
    lock.lock(); defer { lock.unlock() }
    guard speaking, time.timeIntervalSince(updated) < 0.5 else { return 0 }
    return loudness
  }
}
