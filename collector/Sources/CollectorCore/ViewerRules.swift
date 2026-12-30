import Foundation

/// 原始记录详情的显示行。屏幕和浏览器的连续短行合为一行，空行和长行保留。
public enum RecordReadingLines {
  public static func display(_ text: String, source: String) -> [String] {
    let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
    guard source == "mac.screen" || source == "windows.screen" || source == "mac.browser" || source == "windows.browser" else { return lines.map(String.init) }

    var result: [String] = []
    var fragments: [String] = []

    func flushFragments() {
      guard !fragments.isEmpty else { return }
      result.append(fragments.joined(separator: " · "))
      fragments.removeAll(keepingCapacity: true)
    }

    for line in lines {
      let fragment = line.trimmingCharacters(in: .whitespaces)
      if !fragment.isEmpty && fragment.count <= 12 {
        fragments.append(fragment)
      } else {
        flushFragments()
        result.append(String(line))
      }
    }
    flushFragments()
    return result
  }
}

/// AI 会话正文按发言拆开，标记的认法和后台的 `sessionDialogue` 一样。只用来排版，复制、引用和修正仍用原文。
public enum SessionDialogue {
  public struct Turn: Equatable, Sendable {
    /// 第一个标记之前的文字没有发言人。
    public let speaker: String?
    public let range: NSRange
    public let time: Date?
  }

  private static let marker = try! NSRegularExpression(pattern: #"(?:^|\n\n)\[(我|AI)\] "#)

  public static func turns(_ body: String, record: HistoryRecord? = nil) -> [Turn] {
    if let record, record.corrects != nil || record.displayedVersion != record.id { return [] }
    let text = body as NSString
    var marks = marker.matches(in: body, range: NSRange(location: 0, length: text.length))
    var times: [Date] = []
    if let record, case .object(let extra) = record.context?["extra"], let clock = extra["session_turn_ms"] {
      // A clock belongs to a specific original, never to a correction or an excerpt.
      guard record.body == body,
            case .string(let value) = clock, marks.first?.range.location == 0 else { return [] }
      let offsets = value.split(separator: ",", omittingEmptySubsequences: false)
      guard offsets.count == marks.count else { return [] }
      let hour = floor(record.start.timeIntervalSince1970 / 3600) * 3600
      var boundaries: [NSTextCheckingResult] = []
      for (mark, offset) in zip(marks, offsets) {
        // A quoted label in the message is not a turn. Keep it in the speaker's original UTF-16 range.
        if offset == "-1", !boundaries.isEmpty { continue }
        guard offset.utf8.count <= 7, offset.utf8.allSatisfy({ (48...57).contains($0) }),
              let ms = Int(offset), ms < 3_600_000 else { return [] }
        let date = Date(timeIntervalSince1970: hour + Double(ms) / 1000)
        if let last = times.last, date < last { return [] }
        times.append(date)
        boundaries.append(mark)
      }
      guard let first = times.first, let last = times.last,
            floor(first.timeIntervalSince1970) == floor(record.start.timeIntervalSince1970),
            floor(last.timeIntervalSince1970) == floor((record.end ?? record.start).timeIntervalSince1970) else { return [] }
      marks = boundaries
    }
    guard let first = marks.first?.range.location else { return [] }
    let lead = first > 0 ? [Turn(speaker: nil, range: NSRange(location: 0, length: first), time: nil)] : []
    return lead + marks.enumerated().map { index, mark in
      let start = NSMaxRange(mark.range), end = index + 1 < marks.count ? marks[index + 1].range.location : text.length
      return Turn(speaker: text.substring(with: mark.range(at: 1)), range: NSRange(location: start, length: end - start),
                  time: times.isEmpty ? nil : times[index])
    }
  }
}

/// 读取记录页的一行：相邻、完全相同的读取（同一工具、同一动作、同样参数、同样成败）合成一行。
public struct AuditGroup: Identifiable, Hashable, Sendable {
  /// 按列表顺序（新的在前），第一条就是最近的一次。
  public let reads: [AuditRead]
  public var id: String { reads[0].id }
  public var latest: AuditRead { reads[0] }
}

public enum AuditGrouping {
  public static func group(_ reads: [AuditRead]) -> [AuditGroup] {
    var groups: [[AuditRead]] = []
    for r in reads {
      if let first = groups.last?.first, same(first, r) { groups[groups.count - 1].append(r) }
      else { groups.append([r]) }
    }
    return groups.map(AuditGroup.init)
  }

  static func same(_ a: AuditRead, _ b: AuditRead) -> Bool {
    a.tool == b.tool && a.kind == b.kind && a.args == b.args && a.ok.value == b.ok.value
      // 改动的 args 里没有编号：接连完成两件不同的事不能合成一行。
      && (a.isLookup || a.resultIds == b.resultIds)
  }
}

/// 回顾的活动条跟随实时采集开关；历史记录仍显示已经采集的内容。
public enum ReviewActivity {
  public static func segmentRecords(_ records: [HistoryRecord]) -> (visible: [HistoryRecord], collapsed: [HistoryRecord]) {
    var visible: [HistoryRecord] = [], collapsed: [HistoryRecord] = []
    for record in records {
      switch Lane.of(record.source) {
      case .screen, .browser: collapsed.append(record)
      default: visible.append(record)
      }
    }
    return visible.isEmpty ? (collapsed, []) : (visible, collapsed)
  }

  public static func visibleRecords(_ records: [HistoryRecord], sources: [DataSourceStatus]) -> [HistoryRecord] {
    let enabled = Set(sources.lazy.filter(\.enabled).map(\.id))
    return records.filter { record in
      if let id = AgentTools.session(source: record.source) == nil ? collectorID[record.source] : "agent-sessions" {
        return enabled.contains(id)
      }
      // 已安装的插件与旧记录用 plugin.ext_... 命名，开关用 ext-...。
      if let id = DataSourceCatalog.extensionID(for: record.source) {
        return enabled.contains(id)
      }
      return true
    }
  }

  // 来源名是记录协议，开关是采集器 ID。截图识字与辅助功能共用屏幕记录，所有 AI 会话共用一个开关。
  private static let collectorID = [
    "mac.screen": "screen", "mac.app": "screen", "mac.browser": "browser",
    "mac.audio": "audio", "mac.wechat": "wechat",
    // 已撤下的来源：开关不再存在，旧记录不进活动条，仍可搜索。
    "mac.calendar": "calendar", "mac.shell": "shell", "mac.git": "git", "mac.file": "files", "mac.clipboard": "clipboard",
  ]
}

/// 打开今天的时间线时补整理：离上次整理超过半小时、之后又有聊天 / AI 会话 / 录音这类记录才请求，
/// 同一窗口半小时内最多请求一次，失败时不会每次刷新都重发。冷却由后台统一处理。
public enum TimelineCatchUp {
  public static let interval: TimeInterval = 30 * 60

  public static func shouldRequest(selection: TimelineDaySelection, cutoff: Date?, lastRequest: Date?, now: Date) -> Bool {
    guard !selection.drafts.isEmpty else { return false }
    if let cutoff, now.timeIntervalSince(cutoff) < interval { return false }
    if let lastRequest, now.timeIntervalSince(lastRequest) < interval { return false }
    return true
  }

  public static func isRunning(_ request: DistillRequestInfo?) -> Bool {
    request?.status == "queued" || request?.status == "running"
  }

  /// 点过“现在整理”、那次还没做完。自动补整理不算：它只整理安静满 30 分钟的段，刚结束的事等它也没用，
  /// 以前它在排队时按钮跟着变灰，用户点不了也看不到结果（2026-12-18 用户报告）。
  public static func isOrganizingNow(_ request: DistillRequestInfo?) -> Bool {
    request?.kind == "organize_now" && isRunning(request)
  }

  /// 哪些草稿行该转圈：“现在整理”覆盖点击前开始的全部草稿；自动补整理只在最新一行示意。
  public static func covers(_ request: DistillRequestInfo?, draftStart: Date?, isNewest: Bool) -> Bool {
    guard let request, isRunning(request) else { return false }
    guard request.kind == "organize_now" else { return isNewest }
    guard let asked = ViewerTime.parse(request.createdAt), let draftStart else { return isNewest }
    return draftStart <= asked
  }
}

/// “现在整理”点下去以后页首那一行（docs/rules/timeline.md「现在整理」）。模型暂停时写原因和几点自动接着整理；
/// 做完后只在有段没整理成时说一句，其余时候草稿原地变成正式段就是回应。
public enum OrganizeNowNotice {
  /// 只管后台会自己接着做的暂停；用量上限、设置有误要另说，返回 nil。
  public static func waiting(kind: String?, until: Date, lang: AppLanguage = .current, calendar: Calendar = .current) -> String? {
    let reason: String
    switch kind {
    case "server_error", "timeout": reason = L10n.text(zh: "模型服务这会儿太忙", en: "The model service is busy right now", lang: lang)
    case "network": reason = L10n.text(zh: "暂时连不上模型服务", en: "The model service can't be reached right now", lang: lang)
    case "rate_limited": reason = L10n.text(zh: "模型服务暂时限流", en: "The model service is limiting requests", lang: lang)
    case "quota": reason = L10n.text(zh: "模型服务的额度用完了", en: "The model service quota ran out", lang: lang)
    default: return nil
    }
    let time = L10n.clock(until, lang: lang, calendar: calendar)
    return L10n.text(zh: "\(reason)，\(time) 自动接着整理。", en: "\(reason). Tacit will continue at \(time).", lang: lang)
  }

  public static func unfinished(_ count: Int?, lang: AppLanguage = .current) -> String? {
    guard let count, count > 0 else { return nil }
    return L10n.text(zh: "\(count) 段没整理成，下一轮自动再试。",
                     en: count == 1 ? "1 draft wasn't organized. Tacit will try again soon." : "\(count) drafts weren't organized. Tacit will try again soon.",
                     lang: lang)
  }
}

/// 展开一段活动后列出的内容：同一个聊天的消息合在一起，像在聊天窗口里那样从头读到尾；其他记录各占一行。
public enum SegmentEntry: Identifiable, Equatable, Sendable {
  case record(HistoryRecord)
  case chat(name: String, messages: [HistoryRecord])

  public var id: String {
    switch self {
    case .record(let record): record.id
    case .chat(_, let messages): "chat/" + (messages.first?.id ?? "")
    }
  }

  /// records 按时间从早到晚排列。读不到正文的消息（例如只有标题的列表）仍按普通记录显示。
  public static func list(_ records: [HistoryRecord]) -> [SegmentEntry] {
    group(records, metadata: false)
  }

  private static func group(_ records: [HistoryRecord], metadata: Bool) -> [SegmentEntry] {
    var entries: [SegmentEntry] = [], chats: [String: [HistoryRecord]] = [:]
    for record in records {
      guard let name = ChatMessage.chat(record), metadata || record.body?.isEmpty == false else { entries.append(.record(record)); continue }
      if chats[name] == nil { entries.append(.chat(name: name, messages: [])) }
      chats[name, default: []].append(record)
    }
    return entries.map { entry in
      guard case .chat(let name, _) = entry else { return entry }
      return .chat(name: name, messages: chats[name] ?? [])
    }
  }

  package static let chatLimit = 40

  /// 详细档先按已有的聊天名和时间选行，避免为预览读取整段正文。跳到末尾时向前补足一屏。
  package static func preview(_ records: [HistoryRecord], target: String?, expanded: Set<String>)
    -> (ids: [String], totals: [String: Int]) {
    var ids: [String] = [], totals: [String: Int] = [:]
    let ordered = records.sorted { ($0.start, $0.id) < ($1.start, $1.id) }
    for entry in group(ordered, metadata: true) {
      switch entry {
      case .record(let record): ids.append(record.id)
      case .chat(let name, let messages):
        totals[name] = messages.count
        let count = expanded.contains(name) ? messages.count : min(chatLimit, messages.count)
        let focus = target.flatMap { id in messages.firstIndex { $0.id == id } } ?? 0
        let start = min(max(0, focus - count / 2), messages.count - count)
        ids.append(contentsOf: messages[start..<(start + count)].map(\.id))
      }
    }
    return (ids, totals)
  }
}

/// 微信每条消息一条记录，正文就是那句话。
public enum ChatMessage {
  public static func chat(_ record: HistoryRecord) -> String? {
    guard WeChatSource.contains(record.source) else { return nil }
    return record.contextText("chat")
  }

  public static func isGroup(_ record: HistoryRecord) -> Bool { extra(record, "group") == "1" }

  public static func speaker(_ record: HistoryRecord, lang: AppLanguage = .current) -> String? {
    if extra(record, "from_me") == "1" { return L10n.speaker("我", lang: lang) }
    guard let sender = extra(record, "sender"), !sender.isEmpty else { return nil }
    return sender
  }

  private static func extra(_ record: HistoryRecord, _ key: String) -> String? {
    guard case .object(let values)? = record.context?["extra"] else { return nil }
    return values[key]?.text
  }
}
