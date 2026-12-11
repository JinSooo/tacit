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
    var marks: [String]
    var screenshot: Bool
    var index: Int?
    var group: Group
    var at: Date
    var seen: Date
  }
  private static let span: TimeInterval = 5 * 60
  private static let messageLimit = 200
  private static let chatLimit = 50
  /// 按聊天编号（ChatNameResolver）分开，每个聊天里从早到晚排。
  private var chats: [Int: [Known]] = [:]
  /// 第一次读的时刻。更早的消息上次运行可能已经记过，不按会话列表的时间再记。
  private var started: Date?
  /// 上一次读的聊天。
  private var current: Int?

  public init() {}

  /// 返回能确定时间的消息，从上到下。`chat` 是 ChatNameResolver 给的编号。
  public mutating func date(_ view: WeChatView, chat: Int, now: Date, list: WeChatListRow? = nil,
                            screenshot: Bool, calendar: Calendar = .current) -> [WeChatDatedMessage] {
    let rows = view.messages
    let now = Date(timeIntervalSince1970: now.timeIntervalSince1970.rounded(.down))
    let started = started ?? now
    self.started = started
    let staying = current == chat
    current = chat
    guard !rows.isEmpty else { return [] }
    var known = chats[chat] ?? []
    func who(_ m: WeChatMessage) -> String { m.fromMe ? "\u{1}me" : view.isGroup ? (m.sender ?? "") : "" }
    let keys = rows.map { WeChatLayout.normalized($0.text) }
    let marks = rows.map { WeChatLayout.messageMarks($0.text) }
    // 规整后完全相同的算同一条（识字常读丢标点）；只有近似时，数字和符号也得一样，且至少一边是截图。
    func sameMessage(_ known: Known, _ row: Int) -> Bool {
      let key = keys[row]
      if known.key == key { return !key.isEmpty || known.text == rows[row].text }
      return known.marks == marks[row] && (screenshot || known.screenshot)
        && min(known.key.count, key.count) >= 20 && WeChatLayout.sameText(known.key, key)
    }
    // 有序号时，序号和内容都没变就是同一条，不用猜。列表重新加载后序号会整体移动，“好的”也会碰巧对上：
    // 有一条内容变了，或者只对上一条短的、它又不是刚才就在屏幕上的，序号就作废。
    var numbered = rows.map { row in row.index.flatMap { n in known.firstIndex { $0.index == n } } }
    let hits = rows.indices.filter { numbered[$0] != nil }
    let lately = known.map(\.seen).max().flatMap { staying && now.timeIntervalSince($0) <= 60 ? $0 : nil }
    let sure = hits.count > 1 || hits.contains { keys[$0].count >= 7 || known[numbered[$0]!].seen == lately }
    if !sure || hits.contains(where: { !sameMessage(known[numbered[$0]!], $0) }) {
      for j in known.indices { known[j].index = nil }
      numbered = rows.map { _ in nil }
    }
    let same = rows.indices.map { i in
      known.map { item in
        if rows[i].index != nil, item.index != nil { return item.index == rows[i].index }
        return item.who == who(rows[i]) && sameMessage(item, i)
      }
    }

    // 看得见分隔的。微信从上到下按时间排：漏了“昨天”的旧标签，即使下午再读，也不能晚于下方早晨的消息。
    var groups = [Group?](repeating: nil, count: rows.count)
    var latest = now.addingTimeInterval(60)
    for i in rows.indices.reversed() {
      guard let at = WeChatLayout.resolve(rows[i].shownTime, now: now, calendar: calendar), at <= latest else { continue }
      latest = at
      groups[i] = Group(separator: at, shown: rows[i].shownTime)
    }
    // 同一个分隔下有一条认得的，整组沿用它的时间：分隔滚走了仍接得上，微信隔夜没刷新的“14:31”也不会变成今天。
    var section = 0
    while section < rows.count {
      let shown = rows[section].shownTime, end = rows[section...].firstIndex { $0.shownTime != shown } ?? rows.count
      if let j = numbered[section..<end].lazy.compactMap({ $0 }).last, shown.isEmpty || shown == known[j].group.shown {
        for i in section..<end { groups[i] = known[j].group }
      }
      section = end
    }

    // 第一个分隔之上的（或整屏都没有分隔）：中间没有分隔，所以整段同属一组。
    var limit = now
    let top = rows.prefix { $0.shownTime.isEmpty }.count
    if top > 0, groups[0] == nil {
      if let group = Self.continued(keys[..<top], same: same, known: known) {
        if top == rows.count || group.separator < latest { for i in 0..<top { groups[i] = group } }
      } else if top == rows.count, let list, let last = rows.last, Self.previews(list.preview, last),
                let at = WeChatLayout.resolve(list.time, now: now, calendar: calendar), at.addingTimeInterval(-Self.span) > started {
        groups = rows.map { _ in Group(separator: at, shown: list.time, listed: true) }
        limit = min(now, at)
      }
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
        let other = known[j].group, later = other.separator.timeIntervalSince(group.separator)
        return later == 0 || other.listed && !group.listed && (0...Self.span + 60).contains(later)
          || group.listed && (0...Self.span + 60).contains(-later)
      }
      Self.align(start..<end, candidates[...], same: same, into: &match)
      for i in start..<end { if let j = match[i] { groups[i] = known[j].group } }
      start = end
    }
    let first = match.firstIndex { $0 != nil } ?? rows.count, last = match.lastIndex { $0 != nil } ?? -1
    // 识字时，屏幕最上面一条可能只露出半截。没和记住的对上就等它完整露出来。
    if top > 0, rows[0].index == nil, match[0] == nil, first < rows.count { groups[0] = nil }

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
        known[j].index = rows[i].index
        // 已经记过的不改口，免得同一条记成两个人说的。
        if known[j].who != who(message) {
          message.fromMe = known[j].who == "\u{1}me"
          message.sender = message.fromMe ? nil : view.isGroup ? known[j].who : view.chat
        }
      } else {
        let arrived = live && i > last && (0...Self.span).contains(now.timeIntervalSince(group.separator))
        // 接在已知消息上面的，只知道比它早，挨着它排。
        let wanted = arrived || (i < top && i < first) ? now : group.separator.addingTimeInterval(Double(order[i]))
        let previous = out.last?.at
        let earliest = previous.map { max(wanted, $0.addingTimeInterval(1)) } ?? wanted
        // 秒数不够分时和上一条同一秒，不倒过来，也不早于自己的分隔（零点刚过时会变成昨天）。
        at = max(min(earliest, upper[i]), previous ?? .distantPast, group.listed ? .distantPast : group.separator)
        fresh.append(Known(who: who(message), text: message.text, key: keys[i], marks: marks[i], screenshot: screenshot,
                           index: message.index, group: group, at: at, seen: now))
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

  /// 没有分隔的几条接在记住的哪一组后面：取连着对得上、字数最多的一段。“收到谢谢”这类常用句在旧消息里也会碰巧相同，
  /// 所以合起来不到 5 个字、单独一条不到 7 个字不算；只对上一两条、紧挨着的又对不上的，也是碰巧。
  private static func continued(_ keys: ArraySlice<String>, same: [[Bool]], known: [Known]) -> Group? {
    func sameGroup(_ a: Int, _ b: Int) -> Bool { known.indices.contains(a) && known[a].group.separator == known[b].group.separator }
    var best: (groups: [Group], count: Int) = ([], 5)
    for i in keys.indices {
      for j in known.indices where same[i][j] {
        var n = 1
        while i + n < keys.endIndex, sameGroup(j + n, j), same[i + n][j + n] { n += 1 }
        // 最上面一条可能只露出半截，对不上不算。
        let broken = i > 1 && sameGroup(j - 1, j) && !same[i - 1][j - 1] || i + n < keys.endIndex && sameGroup(j + n, j)
        let count = keys[i..<i + n].reduce(0) { $0 + $1.count }
        guard count >= (n == 1 ? max(best.count, 7) : best.count), n >= 3 || !broken else { continue }
        best = (count > best.count ? [known[j].group] : best.groups + [known[j].group], count)
      }
    }
    return Set(best.groups.map(\.separator)).count == 1 ? best.groups[0] : nil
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
