import CoreGraphics
import CryptoKit
import Foundation

/// OCR 识别出的一行文字。坐标是窗口内的点，原点在左上。
public struct OCRLine: Equatable, Sendable {
  public var text: String
  public var minX: Double
  public var maxX: Double
  public var y: Double
  public var height: Double
  public init(_ text: String, minX: Double, maxX: Double, y: Double, height: Double) {
    self.text = text; self.minX = minX; self.maxX = maxX; self.y = y; self.height = height
  }
  public var midX: Double { (minX + maxX) / 2 }

  public static func redactingPrivateKeys(in lines: [OCRLine]) -> [OCRLine] {
    // Keep one field per box so a marker in a tiny box can't suppress text in another bubble.
    let sanitized = RecordRedaction.screenRead(lines.map { [$0.text] })
    return zip(lines, sanitized).map { line, rows in
      var clean = line
      clean.text = rows.joined(separator: "\n")
      return clean
    }
  }
}

public struct WeChatMessage: Equatable, Sendable {
  /// 群聊里是昵称，单聊里是对方（会话名）；自己发的为 nil。
  public var sender: String?
  public var fromMe: Bool
  public var text: String
  /// 这条消息上方最近的时间分隔（界面原文，例如"昨天 15:33"）。分隔不在这一屏里时为空。
  public var shownTime: String
  /// 在微信消息列表里的序号，只有辅助功能读得到。
  public var index: Int?
}

public struct WeChatView: Equatable, Sendable {
  public var chat: String
  public var isGroup: Bool
  public var messages: [WeChatMessage]
  public var sidebarName = false
  public internal(set) var axName = false
}

/// 微信 4.x 主窗口的版面（2026-11-10 用真实截图实测，深色模式，窗口宽 1053 和 1728 两种）：
/// - 左边是图标栏和会话列表，列表右侧的时间列右对齐，右边缘在 x≈280；
/// - 聊天区标题在 x≈304、y≈20，群聊标题末尾带"（人数）"；
/// - 别人的昵称在标题左边缘右侧约 53pt，正文约 66pt；昵称下面紧跟正文，引用框在昵称那一列但下面不跟正文；
/// - 自己发的消息右对齐，右边缘距窗口右边约 84pt；时间分隔在聊天区居中；
/// - 聊天里的图片不参与解析；正常文字多为 13–20pt；
/// - 输入框里的草稿从标题左边缘附近开始。
/// 这些都是相对标题左边缘和窗口右边缘的固定距离，不随窗口宽度缩放。浅色模式和窄窗口没有实测。
public enum WeChatLayout {
  static let titleMaxY = 45.0
  static let nicknameOffset = 40.0...60.0
  static let textOffset = 61.0...75.0
  static let ownRightMargin = 70.0...100.0
  static let minTextHeight = 10.0
  static let bubbleLineGap = 32.0

  /// 时间分隔或会话列表里的时间："15:33""昨天 15:33""Yesterday 12:17""11/03""星期二"。
  static func looksLikeTime(_ s: String) -> Bool {
    let t = s.trimmingCharacters(in: .whitespaces)
    if t.range(of: #"^\d{1,2}[:：]\d{2}$"#, options: .regularExpression) != nil { return true }
    if t.range(of: #"^\d{1,4}[/年-]\d{1,2}([/月-]\d{1,2}日?)?( \d{1,2}:\d{2})?$"#, options: .regularExpression) != nil { return true }
    if t.range(of: #"^\d{1,2}月\d{1,2}日( ?\d{1,2}:\d{2})?$"#, options: .regularExpression) != nil { return true }
    if t.range(of: #"^(昨天|前天|今天|星期.|周.|Yesterday|Today|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)( ?\d{1,2}:\d{2})?$"#, options: .regularExpression) != nil { return true }
    return false
  }

  /// 挑哪个微信窗口来读：主窗口优先；图片查看器和文件预览不读，它们的工具栏图标会被认成“品”“凹”这类单字，
  /// 图里的文字会被当成聊天消息（2026-11-26 真实数据 14 天 87 条）。其他窗口（独立聊天窗口等）排在主窗口后面。
  public static func windowRank(_ title: String) -> Int? {
    let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
    if ["Weixin", "WeChat", "微信"].contains(t) { return 0 }
    if ["Photos and Videos", "图片和视频", "图片与视频", "图片", "视频"].contains(t) || ChatNames.isFilePreview(t) { return nil }
    return 1
  }

  /// 聊天区标题：窗口顶部、横向最靠左但在会话列表右边的一行。没有会话列表（窄窗口）时就是顶部最左的一行。
  static func title(_ lines: [OCRLine], width: Double) -> OCRLine? {
    let top = lines.filter { $0.y < titleMaxY && $0.height >= 12 && !looksLikeTime($0.text) && $0.maxX < width - 60 }
    let left = sidebarRight(lines, width: width) ?? 0
    return top.filter { $0.minX > left }.min { $0.minX < $1.minX }
  }

  /// 会话列表右边缘：窗口左半边里，三行以上右边缘对齐（±4pt）的时间列。
  public static func sidebarRight(_ lines: [OCRLine], width: Double) -> Double? {
    let times = lines.filter { looksLikeTime($0.text) && $0.maxX < width * 0.5 && $0.y > titleMaxY }
    var best: (x: Double, n: Int)?
    for t in times {
      let n = times.filter { abs($0.maxX - t.maxX) <= 4 }.count
      if n >= 3, best.map({ n > $0.n }) ?? true { best = (t.maxX, n) }
    }
    return best?.x
  }

  /// 通用 OCR 用：去掉会话列表和顶部、底部以外的杂项，只留聊天区的文字。认不出版面时原样返回。
  public static func chatAreaLines(_ lines: [OCRLine], width: Double) -> [OCRLine] {
    guard let right = sidebarRight(lines, width: width) ?? title(lines, width: width).map({ $0.minX - 15 }) else { return lines }
    return lines.filter { $0.minX > right + 5 }
  }

  /// 从时间列右侧的空白取选中行底色，只核对同一行的名称，不读下一行的预览。
  private static func selectedName(_ lines: [OCRLine], title: String, left: Double, width: Double,
                                   background: WeChatOCRBackground) -> String? {
    let right = sidebarRight(lines, width: width)
    let times = lines.filter { line in
      line.y > titleMaxY && line.maxX < left - 10 && looksLikeTime(line.text) &&
        (right.map { abs(line.maxX - $0) <= 4 } ?? true)
    }
    let selected = times.filter { time in
      background.isSelectedRow(x: (right ?? time.maxX) + 3, y: time.y + time.height / 2)
    }
    guard selected.count == 1, let time = selected.first else { return nil }
    let names = lines.filter {
      $0.height >= 12 && $0.maxX < time.minX && abs(($0.y + $0.height / 2) - (time.y + time.height / 2)) < 6
    }.map { ChatNames.normalize($0.text) }.filter {
      ChatNames.isValid($0) && !$0.hasSuffix("…") && !$0.hasSuffix("...") && ChatNameResolver.near(ChatNames.key($0), ChatNames.key(title))
    }
    return names.count == 1 ? names.first : nil
  }

  /// 把一屏聊天拆成消息。认不出聊天区标题时返回 nil（不是聊天界面，例如通讯录、朋友圈）。
  /// 第一个时间分隔之上的消息（或整屏都没有分隔时的全部消息）时间留空，由 WeChatTimes 判断。
  public static func parse(_ frame: [OCRLine], width: Double, height: Double, image: CGImage? = nil,
                           axChat: (name: String, isGroup: Bool)? = nil) -> WeChatView? {
    var lines = OCRLine.redactingPrivateKeys(in: frame)
    let background = image.flatMap { WeChatOCRBackground(image: $0, width: width, height: height) }
    if image != nil && background == nil { return nil }
    if let background { lines.removeAll(where: background.isImageText) }
    guard let title = title(lines, width: width) else { return nil }
    let left = title.minX
    var chat = title.text.trimmingCharacters(in: .whitespacesAndNewlines)
    var isGroup = false
    if let r = chat.range(of: #"\s*[（(]\d+[）)]$"#, options: .regularExpression) { chat.removeSubrange(r); isGroup = true }
    chat = ChatNames.normalize(chat)
    guard ChatNames.isValid(chat) else { return nil }
    var listed = false, axName = false
    if let background {
      if let selected = selectedName(lines, title: chat, left: left, width: width, background: background) {
        chat = selected
        listed = true
      } else if let axChat, ChatNames.isValid(axChat.name),
                ChatNameResolver.near(ChatNames.key(chat), ChatNames.key(axChat.name)) {
        chat = axChat.name
        isGroup = axChat.isGroup
        axName = true
      } else {
        return nil
      }
    } else if ChatNames.key(chat).count == 1 {
      guard let right = sidebarRight(lines, width: width),
            lines.contains(where: { $0.maxX <= right + 4 && $0.y > titleMaxY && ChatNames.key($0.text) == ChatNames.key(chat) })
      else { return nil }
    }
    let chatCenter = (left - 15 + width) / 2
    let sendRow = lines.filter { $0.minX > width - 100 && $0.maxX > width - ownRightMargin.lowerBound && $0.y > height * 0.7 }.map(\.y).min()
    var body = lines
      .filter { $0.y > title.y + title.height + 4 && $0.minX > left - 10 && $0.height >= minTextHeight }
      .filter { l in sendRow.map { l.y < $0 - 12 } ?? true }
      // 输入框草稿：从标题左边缘附近开始，在别人消息那一列的左边。
      .filter { $0.minX > left + 30 }
      .sorted { $0.y < $1.y }

    // Vision 有时把同一行的日期和钟点分成两个框。先拼回居中的时间分隔，再给下方气泡定时间。
    let dates = body.indices.filter { looksLikeTime(body[$0].text) && !body[$0].text.contains(":") && !body[$0].text.contains("：") }
    var joinedPrefixes = Set<Int>()
    for i in body.indices {
      let clock = body[i]
      guard clock.text.range(of: #"^\d{1,2}[:：]\d{2}$"#, options: .regularExpression) != nil else { continue }
      let prefixes = dates.filter { index in
        let date = body[index]
        return abs((date.y + date.height / 2) - (clock.y + clock.height / 2)) <= 4 &&
          (-2...12).contains(clock.minX - date.maxX) && abs((date.minX + clock.maxX) / 2 - chatCenter) < 30
      }
      if prefixes.count == 1, let index = prefixes.first {
        let prefix = body[index]
        joinedPrefixes.insert(index)
        body[i].text = prefix.text + " " + clock.text.replacingOccurrences(of: "：", with: ":")
        body[i].minX = prefix.minX
      }
    }

    body = body.indices.filter { !joinedPrefixes.contains($0) }.map { body[$0] }

    enum Kind { case time, other, mine, unknown }
    func kind(_ l: OCRLine) -> Kind {
      if abs(l.midX - chatCenter) < 30, looksLikeTime(l.text) { return .time }
      let incomingColumn = textOffset.contains(l.minX - left)
      if ownRightMargin.contains(width - l.maxX) {
        // 窄窗里的气泡可以同时贴到两侧，用绿色底区分自己发的消息。
        if incomingColumn, let background { return background.hasGreenBackground(l) ? .mine : .other }
        if l.minX > chatCenter - 40 { return .mine }
      }
      return incomingColumn ? .other : .unknown
    }
    let kinds = body.map(kind)

    var messages: [WeChatMessage] = []
    var shown: String?, nickname: String?
    var current: (msg: WeChatMessage, lastY: Double, column: Kind)?
    func flush() {
      if var message = current?.msg {
        let rows = message.text.components(separatedBy: "\n")
        message.text = RecordRedaction.collapsePrivateKeyMarkerLines(rows).joined(separator: "\n")
        messages.append(message)
      }
      current = nil
    }
    for i in body.indices {
      let l = body[i], k = kinds[i]
      switch k {
      case .time:
        flush(); shown = l.text.trimmingCharacters(in: .whitespaces); nickname = nil
      case .other, .mine:
        let text = l.text.trimmingCharacters(in: .whitespaces)
        if let c = current, c.column == k, l.y - c.lastY <= bubbleLineGap {
          current!.msg.text += "\n" + text; current!.lastY = l.y; continue
        }
        flush()
        let sender = k == .mine ? nil : (isGroup ? nickname : chat)
        current = (WeChatMessage(sender: sender, fromMe: k == .mine, text: text, shownTime: shown ?? ""), l.y, k)
        if k == .other { nickname = nil }
      case .unknown:
        flush()
        // 只有下方紧跟一条收到的正文才算昵称，避免把引用框里的名字当成发言人。
        if isGroup, nicknameOffset.contains(l.minX - left),
           i + 1 < body.count, kinds[i + 1] == .other, body[i + 1].y - l.y < 45 {
          nickname = l.text.trimmingCharacters(in: .whitespaces)
        }
      }
    }
    flush()
    // 群聊里别人发的、没认出昵称的消息不记：发送人不清楚，容易张冠李戴。
    messages = messages.filter { $0.fromMe || $0.sender != nil }
    return WeChatView(chat: chat, isGroup: isGroup, messages: messages, sidebarName: listed, axName: axName)
  }

  /// 去重用的指纹：会话、发送人、内容、所属时间分隔的本地日期和分钟。来回切换会话、上下滚动、隔天再看都算同一条。
  /// 内容先去掉空白和标点：同一条长消息两次识别常差一个句点或空格（2026-11-10 实测）。
  /// 不把问号、正负号这类符号加回来：识字同样会读丢它们，而且换指纹会让升级后重读的旧消息再存一份、
  /// 删过的消息绕过墓碑（2026-12-11 Claude 决定）。
  public static func fingerprint(chat: String, message m: WeChatMessage, separator: String) -> String {
    let key = [ChatNames.key(chat), m.fromMe ? "\u{1}me" : (m.sender ?? ""), normalized(m.text), separator].joined(separator: "\u{0}")
    return SHA256.hash(data: Data(key.utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
  }

  private static let amount = #"[+-]?\s*[$¥€£]?\s*[+-]?\s*(?:\d+(?:[.,:]\d+)*|\.\d+)\s*%?(?:\s*[$¥€£])?"#
  private static let amounts = try! NSRegularExpression(pattern: "\(amount)(?:\\s*[-+*/×÷]\\s*\(amount))*")

  /// 与转发去重的 marksOf 一样，每个数连同符号比较，分开记以免把「1 23」和「12 3」看成同一个数。
  static func messageMarks(_ body: String) -> [String] {
    let text = body.precomposedStringWithCompatibilityMapping.map { "−–—".contains($0) ? "-" : $0 }
    let value = String(text)
    let numbers = amounts.matches(in: value, range: NSRange(value.startIndex..., in: value)).compactMap { match in
      Range(match.range, in: value).map { value[$0].filter { !$0.isWhitespace } }
    }
    return numbers + value.filter { "?!".contains($0) }.map(String.init)
  }

  /// 时间分隔写进指纹的形式：本地的 yyyy-MM-dd HH:mm。
  public static func minute(_ separator: Date, timeZone: TimeZone = .current) -> String {
    LocalTime.iso(separator, timeZone: timeZone).prefix(16).replacingOccurrences(of: "T", with: " ")
  }

  /// 只留文字和数字。
  public static func normalized(_ s: String) -> String {
    String(s.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(Character.init))
  }

  /// 两次识别是不是同一条消息：20 字以上的规整后差别不超过 5%（至少容忍 1 个字）；短消息必须完全一致，
  /// 否则"好的""不行"这种也会被当成同一条。指纹没对上时再用它兜一层。
  public static func sameText(_ a: String, _ b: String) -> Bool {
    let x = Array(normalized(a)), y = Array(normalized(b))
    if min(x.count, y.count) < 20 { return x == y }
    return withinEdits(x, y, limit: max(1, max(x.count, y.count) / 20))
  }

  /// 连续几次截图能把同一条长消息读错两个字，即使正文不足 40 字。
  public static func sameRecentOCRText(_ a: String, _ b: String) -> Bool {
    let x = Array(normalized(a)), y = Array(normalized(b))
    guard min(x.count, y.count) >= 20, messageMarks(a) == messageMarks(b) else { return false }
    return withinEdits(x, y, limit: max(2, max(x.count, y.count) / 20))
  }

  private static func withinEdits(_ x: [Character], _ y: [Character], limit: Int) -> Bool {
    if abs(x.count - y.count) > limit { return false }
    // 带宽限制的编辑距离。
    var prev = Array(0...y.count)
    for i in 1...max(x.count, 1) where !x.isEmpty {
      var cur = [i] + Array(repeating: limit + 1, count: y.count)
      let lo = max(1, i - limit), hi = min(y.count, i + limit)
      if lo <= hi {
        for j in lo...hi {
          cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] == y[j - 1] ? 0 : 1))
        }
      }
      if cur.min()! > limit { return false }
      prev = cur
    }
    return x.isEmpty ? y.count <= limit : prev[y.count] <= limit
  }

  /// 把界面上的时间分隔换成具体时刻；认不出或只有日期时返回 nil，等时间分隔完整后再记。
  public static func resolve(_ shown: String, now: Date, calendar: Calendar = .current) -> Date? {
    let t = shown.trimmingCharacters(in: .whitespaces)
    guard let m = t.range(of: #"(\d{1,2})[:：](\d{2})$"#, options: .regularExpression) else { return nil }
    let parts = t[m].split(whereSeparator: { $0 == ":" || $0 == "：" }).compactMap { Int($0) }
    guard parts.count == 2, (0..<24).contains(parts[0]), (0..<60).contains(parts[1]) else { return nil }
    let prefix = t[..<m.lowerBound].trimmingCharacters(in: .whitespaces)
    var day = calendar.startOfDay(for: now)
    switch prefix {
    case "", "今天", "Today": break
    case "昨天", "Yesterday": day = calendar.date(byAdding: .day, value: -1, to: day)!
    case "前天": day = calendar.date(byAdding: .day, value: -2, to: day)!
    default:
      // 今年更早的日子显示成“8月26日 09:57”（Windows 微信 4.2.1.10 实测），没有年份。
      if let d = (prefix.range(of: #"^(\d{1,4})[/年-](\d{1,2})(?:[/月-](\d{1,2})日?)?$"#, options: .regularExpression)
        ?? prefix.range(of: #"^\d{1,2}月\d{1,2}日$"#, options: .regularExpression)).map({ String(prefix[$0]) }) {
        let n = d.split(whereSeparator: { "/年月日-".contains($0) }).compactMap { Int($0) }
        var c = calendar.dateComponents([.year], from: now)
        if n.count == 3 { c.year = n[0] < 100 ? 2000 + n[0] : n[0]; c.month = n[1]; c.day = n[2] }
        else if n.count == 2 { c.month = n[0]; c.day = n[1] }
        else { return nil }
        guard let date = calendar.date(from: c), calendar.component(.month, from: date) == c.month,
              calendar.component(.day, from: date) == c.day else { return nil }
        day = date
      } else if let w = weekday(prefix) {
        // 本周内的星期几：往前找最近的那天（不含今天）。
        for back in 1...7 {
          let d = calendar.date(byAdding: .day, value: -back, to: day)!
          if calendar.component(.weekday, from: d) == w { day = d; break }
        }
      } else { return nil }
    }
    guard let at = calendar.date(bySettingHour: parts[0], minute: parts[1], second: 0, of: day) else { return nil }
    return at > now.addingTimeInterval(60) ? nil : at
  }

  static func weekday(_ s: String) -> Int? {
    let zh = ["日": 1, "天": 1, "一": 2, "二": 3, "三": 4, "四": 5, "五": 6, "六": 7]
    if s.hasPrefix("星期") || s.hasPrefix("周"), let ch = s.last.map(String.init) { return zh[ch] }
    let en = ["Sunday": 1, "Monday": 2, "Tuesday": 3, "Wednesday": 4, "Thursday": 5, "Friday": 6, "Saturday": 7]
    return en[s]
  }
}
