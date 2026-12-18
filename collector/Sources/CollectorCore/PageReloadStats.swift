import Foundation

/// 本次运行里主窗口重读、撤下、回位各发生了几次，只留在内存里，写进“复制诊断信息”。
/// 起因是两位用户的时间线会突然连续闪动、本机复现不出来（2026-12-18）：要分清是整页撤下重来、
/// 原地重读换了内容，还是回到阅读位置时来回拉扯。只记固定原因码和次数，不记内容。
public struct PageReloadStats: Equatable, Sendable {
  public enum Reason: String, CaseIterable, Sendable {
    /// 本机修正、删除等写操作之后撤下正文重读。
    case ownEdit = "clear.own_edit"
    /// 同步来的删除让正文整页撤下。
    case syncRemoved = "clear.sync_removed"
    /// 本机缓存整份重置（后台重置、换了后台的数据）。
    case syncReset = "clear.sync_reset"
    /// 换后台、解除配对。
    case backendChanged = "clear.backend"
    /// 同步来的整理结果，页面原地重读。
    case syncRefresh = "refresh.sync"
    /// 合并后真正触发的一次原地重读（同步或本机修改）。
    case contentRefresh = "refresh.content"
    /// 时间线读一次当天内容（含定时重读）。
    case timelineLoad = "timeline.load"
    /// 重读后当天内容确实变了，列表换上新内容。
    case timelineChanged = "timeline.changed"
    /// 回到记住的阅读位置（滚动条被代码挪动）。
    case positionRestore = "position.restore"
  }

  public struct Entry: Equatable, Sendable {
    public fileprivate(set) var total = 0
    /// 任意一个整分钟里最多几次：持续闪动会在这里冒出来，总数看不出来。
    public fileprivate(set) var busiestMinute = 0
    public fileprivate(set) var last: Date?
    fileprivate var minute: Int64?
    fileprivate var inMinute = 0
  }

  public let since: Date
  public private(set) var entries: [Reason: Entry] = [:]

  public init(since: Date = Date()) { self.since = since }

  public mutating func note(_ reason: Reason, at now: Date = Date()) {
    var entry = entries[reason] ?? Entry()
    let minute = Int64((now.timeIntervalSince1970 / 60).rounded(.down))
    if entry.minute == minute { entry.inMinute += 1 } else { entry.minute = minute; entry.inMinute = 1 }
    entry.total += 1
    entry.busiestMinute = max(entry.busiestMinute, entry.inMinute)
    entry.last = now
    entries[reason] = entry
  }

  /// 诊断信息里的一节；什么都没发生时不占行。
  public func lines(timeZone: TimeZone = .current, lang: AppLanguage = .current) -> [String] {
    let rows = Reason.allCases.compactMap { reason -> String? in
      guard let entry = entries[reason], entry.total > 0 else { return nil }
      let last = entry.last.map { LocalTime.iso($0, timeZone: timeZone) } ?? ""
      return L10n.text(zh: "\(reason.rawValue)  \(entry.total) 次，最多一分钟 \(entry.busiestMinute) 次，最近 \(last)",
                       en: "\(reason.rawValue)  \(entry.total) times, at most \(entry.busiestMinute) in a minute, last \(last)",
                       lang: lang)
    }
    guard !rows.isEmpty else { return [] }
    let start = LocalTime.iso(since, timeZone: timeZone)
    return ["", L10n.text(zh: "主窗口重读（本次运行，自 \(start)）", en: "Main window reloads (this run, since \(start))", lang: lang)] + rows
  }
}
