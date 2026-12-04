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
  }

  private static let marker = try! NSRegularExpression(pattern: #"(?:^|\n\n)\[(我|AI)\] "#)

  public static func turns(_ body: String) -> [Turn] {
    let text = body as NSString
    let marks = marker.matches(in: body, range: NSRange(location: 0, length: text.length))
    guard let first = marks.first?.range.location else { return [] }
    let lead = first > 0 ? [Turn(speaker: nil, range: NSRange(location: 0, length: first))] : []
    return lead + marks.enumerated().map { index, mark in
      let start = NSMaxRange(mark.range), end = index + 1 < marks.count ? marks[index + 1].range.location : text.length
      return Turn(speaker: text.substring(with: mark.range(at: 1)), range: NSRange(location: start, length: end - start))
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
  }
}

/// 使用天数由后台按所有设备的历史记录计算，客户端不按日历时间推算倒计时。
public enum PendingArchive {
  public static func notice(createdAt: String?) -> String? {
    guard let createdAt, ViewerTime.parse(createdAt) != nil else { return nil }
    return "继续使用后会自动归档"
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
      if record.source.hasPrefix("plugin.ext_") {
        let id = record.source.dropFirst("plugin.".count).replacingOccurrences(of: "_", with: "-")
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
    var entries: [SegmentEntry] = [], places: [String: Int] = [:]
    for record in records {
      guard let name = ChatMessage.chat(record), record.body?.isEmpty == false else { entries.append(.record(record)); continue }
      if let place = places[name], case .chat(_, let messages) = entries[place] {
        entries[place] = .chat(name: name, messages: messages + [record])
      } else {
        places[name] = entries.count
        entries.append(.chat(name: name, messages: [record]))
      }
    }
    return entries
  }
}

/// 微信每条消息一条记录，正文就是那句话。
public enum ChatMessage {
  public static func chat(_ record: HistoryRecord) -> String? {
    guard record.source == "mac.wechat" || record.source == "windows.wechat" else { return nil }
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
