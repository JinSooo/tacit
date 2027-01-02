import Combine
import Foundation

/// 麦克风最近一段的响度和有没有人在说话，只给菜单栏面板的“在听”画声波用（docs/ui.md 第 4 节）。
/// 只在内存里留最后一个值。输入回调在音频队列上，只有打开的面板订阅。
final class LiveAudioLevel: @unchecked Sendable {
  static let shared = LiveAudioLevel()

  struct Sample: Sendable {
    let loudness: Double
    let time: Date

    // Normal input batches span about 512 ms. Allow for a partial callback at the boundary.
    var quietAt: Date { time.addingTimeInterval(loudness > 0 ? 0.6 : 0) }
    var settledAt: Date { quietAt.addingTimeInterval(0.4) }
    func level(at date: Date) -> Double { date < quietAt ? loudness : 0 }
  }

  private let latest = CurrentValueSubject<Sample, Never>(Sample(loudness: 0, time: .distantPast))
  let updates: AnyPublisher<Sample, Never>
  var currentLevel: Double { latest.value.level(at: .now) }

  init() {
    updates = latest.receive(on: DispatchQueue.main).eraseToAnyPublisher()
  }

  /// 录音管线每送来一段就调一次。dBFS 从 -60 到 -15 映射到 0…1。
  func push(dbfs: Double, speaking: Bool, at time: Date = Date()) {
    let value = speaking ? min(1, max(0, (dbfs + 60) / 45)) : 0
    guard value > 0 || latest.value.loudness > 0 else { return }
    latest.send(Sample(loudness: value, time: time))
  }
}
