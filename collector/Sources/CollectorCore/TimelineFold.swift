import Foundation

/// 时间线的一行：普通段、淡显的零碎段、专注块，或折成一行的几段零碎内容。
public enum TimelineDisplayRow<Element> {
  case segment(Element, dim: Bool)
  case focus(Element)
  /// 相邻的两段或更多零碎内容，按显示顺序。
  case folded([Element])
}

extension TimelineDisplayRow: Equatable where Element: Equatable {}

/// 零碎段折叠和专注块的显示规则，Mac、Windows 和 Android 共用样例 schema/fixtures/timeline-quiet-focus.json。
public enum TimelineFold {
  /// 按开始时刻从早到晚排，同一时刻保持输入顺序；相邻两段及以上的零碎段折成一行，
  /// 中间夹着专注块或普通段就断开；单独一段零碎内容照常显示但淡显；专注块独占一行、不折叠。
  /// 想新的在上面时，把结果整个倒过来：折叠与否只看相邻，方向无关。
  public static func rows<Element>(_ values: [Element], ordered: Bool = false, item: (Element) -> DayDiary.Item) -> [TimelineDisplayRow<Element>] {
    let sequence = ordered ? values : values.enumerated().sorted { a, b in
      let left = item(a.element).start ?? .distantPast, right = item(b.element).start ?? .distantPast
      return left == right ? a.offset < b.offset : left < right
    }.map(\.element)
    var rows: [TimelineDisplayRow<Element>] = []
    var run: [Element] = []
    func flush() {
      switch run.count {
      case 0: break
      case 1: rows.append(.segment(run[0], dim: true))
      default: rows.append(.folded(run))
      }
      run = []
    }
    for value in sequence {
      let it = item(value)
      if it.isFocus {
        flush()
        rows.append(.focus(value))
      } else if it.isQuiet {
        run.append(value)
      } else {
        flush()
        rows.append(.segment(value, dim: false))
      }
    }
    flush()
    return rows
  }

  /// 折叠行显示的起止：第一段的开始到各段中最晚的结束。
  public static func span(of items: [DayDiary.Item]) -> (start: Date, end: Date)? {
    guard let start = items.compactMap(\.start).min() else { return nil }
    let end = items.compactMap { $0.end ?? $0.start }.max() ?? start
    return (start, max(start, end))
  }
}
