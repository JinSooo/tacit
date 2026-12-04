import Foundation

/// 会话列表里当前聊天那一行：最后一条消息的时间和预览。截图识字读不到，留给能读到它的来源。
public struct WeChatListRow: Equatable, Sendable {
  public var time: String
  public var preview: String
  public init(time: String, preview: String) { self.time = time; self.preview = preview }
}

/// 确定了时间的一条消息。`message.shownTime` 是所属分隔的界面原文，分隔已滚出屏幕时也补上。
public struct WeChatDatedMessage: Equatable, Sendable {
  public var message: WeChatMessage
  /// 所属时间分隔的时刻。
  public var separator: Date
  public var at: Date
}

/// 给一屏微信消息定时间。微信在距上一个分隔满 5 分钟后的第一条消息前才出新分隔，聊得密时分隔很快滚出屏幕，
/// 所以看得见分隔的按分隔算，看不见的和这个聊天之前读到的内容接上才沿用那条的分隔，接不上就不记：
/// 宁可漏记，也不能把昨天的消息记成今天。样例见 schema/fixtures/wechat-times.json。只在内存里，不落盘。
public struct WeChatTimes {
  private struct Group {
    var separator: Date
    var shown: String
    /// 时间来自会话列表，真正的分隔还没见过。
    var listed = false
  }
  private struct Known {
    var who: String
    var text: String
    /// 规整后的内容，逐条比对时不用反复算。
    var key: String
    var group: Group
    var at: Date
    var seen: Date
  }
  private static let span: TimeInterval = 5 * 60
  private static let messageLimit = 200
  private static let chatLimit = 50
  /// 按聊天编号（ChatNameResolver）分开，每个聊天里从早到晚排。
  private var chats: [Int: [Known]] = [:]

  public init() {}

  /// 返回能确定时间的消息，从上到下。`chat` 是 ChatNameResolver 给的编号。
  public mutating func date(_ view: WeChatView, chat: Int, now: Date, list: WeChatListRow? = nil,
                            calendar: Calendar = .current) -> [WeChatDatedMessage] {
    let rows = view.messages
    let now = Date(timeIntervalSince1970: now.timeIntervalSince1970.rounded(.down))
    var known = chats[chat] ?? []
    func who(_ m: WeChatMessage) -> String { m.fromMe ? "\u{1}me" : view.isGroup ? (m.sender ?? "") : "" }
    let keys = rows.map { WeChatLayout.normalized($0.text) }
    let same = rows.indices.map { i in known.map { $0.who == who(rows[i]) && Self.sameMessage($0, rows[i].text, key: keys[i]) } }

    // 看得见分隔的。微信从上到下按时间排：漏了“昨天”的旧标签，即使下午再读，也不能晚于下方早晨的消息。
    var groups = [Group?](repeating: nil, count: rows.count)
    var latest = now.addingTimeInterval(60)
    for i in rows.indices.reversed() {
      guard let at = WeChatLayout.resolve(rows[i].shownTime, now: now, calendar: calendar), at <= latest else { continue }
      latest = at
      groups[i] = Group(separator: at, shown: rows[i].shownTime)
    }

    // 第一个分隔之上的（或整屏都没有分隔）：中间没有分隔，所以和接得上的那条同属一组。
    var limit = now
    let top = rows.prefix { $0.shownTime.isEmpty }.count
    let anchors = (0..<top).map { Self.anchor($0, top: top, same: same, long: keys[$0].count >= 4, known: known) }
    if anchors.contains(where: { $0 != nil }) {
      for i in 0..<top {
        let above = anchors[...i].last { $0 != nil } ?? nil, below = anchors[i...].first { $0 != nil } ?? nil
        guard let group = above ?? below, group.separator == (below ?? group).separator,
              top == rows.count || group.separator < latest else { continue }
        groups[i] = group
      }
    } else if top == rows.count, let list, let last = rows.last, Self.previews(list.preview, last),
              let at = WeChatLayout.resolve(list.time, now: now, calendar: calendar) {
      groups = rows.map { _ in Group(separator: at, shown: list.time, listed: true) }
      limit = min(now, at)
    }

    // 和记住的逐条对上，已经记过的沿用原来的时间。
    var match = [Int?](repeating: nil, count: rows.count)
    var order = [Int](repeating: 0, count: rows.count)
    var start = 0
    while start < rows.count {
      guard let group = groups[start] else { start += 1; continue }
      let end = rows[start...].indices.first { groups[$0]?.separator != group.separator } ?? rows.count
      for i in start..<end { order[i] = i - start }
      let candidates = known.indices.filter { j in
        let other = known[j].group
        return other.separator == group.separator
          || other.listed && !group.listed && (0...Self.span + 60).contains(other.separator.timeIntervalSince(group.separator))
      }
      Self.align(start..<end, candidates[...], same: same, into: &match)
      for i in start..<end { if let j = match[i] { groups[i] = known[j].group } }
      start = end
    }
    let first = match.firstIndex { $0 != nil } ?? rows.count, last = match.lastIndex { $0 != nil } ?? -1
    // 屏幕最上面一条可能只露出半截。没和记住的对上就等它完整露出来。
    if top > 0, match[0] == nil, first < rows.count { groups[0] = nil }

    // 每条最晚的时刻：不晚于现在和下方的分隔，比下一条早。
    var upper = [Date](repeating: now, count: rows.count)
    for i in rows.indices.reversed() {
      guard let group = groups[i] else { continue }
      upper[i] = match[i].map { known[$0].at } ?? limit
      limit = min(limit, upper[i]).addingTimeInterval(-1)
      if order[i] == 0, i >= top { limit = min(limit, group.separator.addingTimeInterval(-1)) }
    }

    // 上一次读到的最后一条还在屏幕上，它下面的就是刚到的。
    let live = last >= 0 && (0...30).contains(now.timeIntervalSince(known[match[last]!].seen))
    var out: [WeChatDatedMessage] = []
    var fresh: [Known] = []
    for i in rows.indices {
      guard let group = groups[i] else { continue }
      var message = rows[i]
      message.shownTime = group.shown
      let at: Date
      if let j = match[i] {
        at = known[j].at
        known[j].seen = now
      } else {
        let arrived = live && i > last && (0...Self.span).contains(now.timeIntervalSince(group.separator))
        // 接在已知消息上面的，只知道比它早，挨着它排。
        let wanted = arrived || (i < top && i < first) ? now : group.separator.addingTimeInterval(Double(order[i]))
        let previous = out.last?.at
        let earliest = previous.map { max(wanted, $0.addingTimeInterval(1)) } ?? wanted
        // 秒数不够分时和上一条同一秒，不倒过来。
        at = max(min(earliest, upper[i]), previous ?? .distantPast)
        fresh.append(Known(who: who(message), text: message.text, key: keys[i], group: group, at: at, seen: now))
      }
      out.append(WeChatDatedMessage(message: message, separator: group.separator, at: at))
    }
    for item in fresh { known.insert(item, at: known.firstIndex { $0.at > item.at } ?? known.count) }
    remember(known, chat: chat)
    return out
  }

  private mutating func remember(_ messages: [Known], chat: Int) {
    var known = messages
    if known.count > Self.messageLimit {
      // 留最近看过的：往上翻旧消息时，正在翻的这几屏也要接得上。
      let cutoff = known.map(\.seen).sorted()[known.count - Self.messageLimit]
      known.removeAll { $0.seen < cutoff }
    }
    guard !known.isEmpty else { return }
    chats[chat] = known
    if chats.count > Self.chatLimit,
       let idle = chats.min(by: { $0.value.map(\.seen).max()! < $1.value.map(\.seen).max()! })?.key { chats[idle] = nil }
  }

  /// 识字抖动沿用 sameText。只有表情没有文字时要求原样相同，否则任何两个表情都算一样。
  private static func sameMessage(_ known: Known, _ text: String, key: String) -> Bool {
    if known.key == key { return !key.isEmpty || known.text == text }
    return min(known.key.count, key.count) >= 20 && WeChatLayout.sameText(known.key, key)
  }

  /// 没有分隔的第 i 条能不能和记住的接上：相邻的一条也相同，或不少于 4 个字且只记得一条。几处都对得上时取连得最长的。
  /// 往上翻旧消息时，“收到谢谢”这类常用句也会碰巧相同。只对上一两条、紧挨着的又对不上的，是碰巧。
  private static func anchor(_ i: Int, top: Int, same: [[Bool]], long: Bool, known: [Known]) -> Group? {
    func run(_ j: Int, _ step: Int) -> (length: Int, broken: Bool) {
      var n = 0, i = i + step, j = j + step
      func sameGroup() -> Bool { known.indices.contains(j) && known[j].group.separator == known[j - step].group.separator }
      while (0..<top).contains(i), sameGroup(), same[i][j] { n += 1; i += step; j += step }
      // 最上面一条可能只露出半截，对不上不算。
      return (n, (1..<top).contains(i) && sameGroup())
    }
    let hits = known.indices.filter { same[i][$0] }
    let runs = hits.compactMap { j -> (group: Group, length: Int)? in
      let up = run(j, -1), down = run(j, 1), length = 1 + up.length + down.length
      guard length >= 2 || hits.count == 1 && long, length >= 3 || !up.broken && !down.broken else { return nil }
      return (known[j].group, length)
    }
    let best = runs.filter { $0.length == runs.map(\.length).max() }
    return Set(best.map(\.group.separator)).count == 1 ? best[0].group : nil
  }

  /// 同一组里按连续相同最长的一段对齐，再对齐它的上面和下面。一样长时取较晚的一段。
  private static func align(_ rows: Range<Int>, _ known: ArraySlice<Int>, same: [[Bool]], into match: inout [Int?]) {
    var best = (row: 0, known: 0, length: 0)
    for i in rows {
      for k in known.indices {
        var n = 0
        while i + n < rows.upperBound, k + n < known.endIndex, same[i + n][known[k + n]] { n += 1 }
        if n > best.length || n == best.length && n > 0 && k > best.known { best = (i, k, n) }
      }
    }
    guard best.length > 0 else { return }
    for n in 0..<best.length { match[best.row + n] = known[best.known + n] }
    align(rows.lowerBound..<best.row, known[..<best.known], same: same, into: &match)
    align(best.row + best.length..<rows.upperBound, known[(best.known + best.length)...], same: same, into: &match)
  }

  /// 会话列表的预览是不是这条消息。群聊里带“昵称: ”，太长时以省略号结尾。“好的”这类短句对上不算。
  private static func previews(_ preview: String, _ m: WeChatMessage) -> Bool {
    let text = WeChatLayout.normalized(m.text), cut = preview.hasSuffix("…") || preview.hasSuffix("...")
    var keys = [WeChatLayout.normalized(preview)]
    if let sender = m.sender.map(WeChatLayout.normalized), keys[0].hasPrefix(sender) { keys.append(String(keys[0].dropFirst(sender.count))) }
    return keys.contains { $0.count >= 4 && (WeChatLayout.sameText($0, text) || cut && text.hasPrefix($0)) }
  }
}
