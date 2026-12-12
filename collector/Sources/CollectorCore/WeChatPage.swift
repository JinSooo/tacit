import CoreGraphics
import Foundation

/// 微信提供给读屏软件的一个界面元素。属性用到才读：草稿和别的会话的文字从不读取。
public protocol WeChatElement {
  var identifier: String { get }
  var title: String { get }
  var value: String { get }
  var frame: CGRect { get }
  var children: [Self] { get }
}

/// 微信里正打开的聊天，来自辅助功能。
public struct WeChatPage: Equatable, Sendable {
  public struct Row: Equatable, Sendable {
    /// 在整个消息列表里的序号，滚动和来新消息时不变。
    var index: Int
    var text: String
    var shownTime: String
    /// 相对消息列表的可见范围。
    var frame: CGRect
    /// 序号以外的内容和位置。
    var placed: Row { var row = self; row.index = 0; return row }
  }
  public enum Read: Equatable, Sendable {
    case page(WeChatPage)
    /// 读得到界面，但没打开聊天；或者元素太多、太慢，这次不用。
    case idle
    /// 找不到聊天界面，只有窗口外壳。
    case shell
  }

  public var window: CGRect
  /// 是不是微信当前的主窗口。
  public var isMain: Bool
  public var chat: String
  public var isGroup: Bool
  /// 消息列表的可见范围，相对窗口。
  public var area: CGRect
  public var rows: [Row]
  /// 会话列表里这个聊天的最后一句。最后一条消息不在屏幕上时为空。
  public var list: WeChatListRow?

  private static let sessionPrefix = "session_item_"
  private static let maxElements = 3000
  private static let maxDepth = 60
  /// 图片、视频、表情和语音没有文字，微信给的是这些占位字；表情后面可能带“ [名字]”。
  private static let placeholder = #"^(图片|视频|Photo|Image|Video|(语音|Audio|Voice)([ ,，]*\d+ ?["″秒s]?)?|(表情|动画表情|自定义表情|Stickers?|Animated Stickers|Custom Stickers)( \[.*\])?)$"#

  /// `windows` 第一个是当前的主窗口。
  public static func read<E: WeChatElement>(_ windows: [E], deadline: Date) -> Read {
    var visited = 0, found = false
    for (order, window) in windows.enumerated() {
      var name: E?, messages: E?, isGroup = false, sessions: [(id: String, element: E)] = []
      var stack = [(element: window, depth: 0)]
      while let (element, depth) = stack.popLast() {
        visited += 1
        guard visited <= maxElements, depth <= maxDepth, Date() < deadline else { return .idle }
        let id = element.identifier
        switch id {
        case "chat_input_field": continue
        case "current_chat_name_label": name = element
        case "current_chat_count_label": isGroup = true
        case "chat_message_list": messages = element; continue
        case "main_window_main_splitter_view": found = true
        case _ where id.hasPrefix(sessionPrefix): sessions.append((id, element)); continue
        default: break
        }
        stack += element.children.map { ($0, depth + 1) }
      }
      if name != nil || messages != nil || !sessions.isEmpty { found = true }
      guard let name = name?.value, !ChatNames.normalize(name).isEmpty, let messages else { continue }
      let window = window.frame, area = messages.frame
      var shown = "", rows: [Row] = []
      let items = messages.children
      for (index, item) in items.enumerated() {
        visited += 1
        guard visited <= maxElements, Date() < deadline else { return .idle }
        switch item.identifier {
        case "chat_bubble_item_view":
          rows.append(Row(index: index, text: item.title, shownTime: shown, frame: item.frame.offsetBy(dx: -area.minX, dy: -area.minY)))
        case "":
          let text = item.title.trimmingCharacters(in: .whitespaces)
          if WeChatLayout.looksLikeTime(text) { shown = text }
        default: break
        }
      }
      let current = sessions.filter { $0.id == sessionPrefix + name }
      let summary = current.count == 1 && rows.last?.index == items.count - 1 ? current[0].element.title : ""
      // 整页先一起遮私钥，再拆消息。
      let clean = RecordRedaction.screenRead([[name], [summary]] + rows.map { [$0.text] }).map { $0.joined(separator: "\n") }
      for i in rows.indices { rows[i].text = ownText(clean[i + 2]) }
      let list = rows.last.flatMap { $0.text.isEmpty ? nil : listRow(clean[1]) }
      return .page(WeChatPage(window: window, isMain: order == 0, chat: ChatNames.normalize(clean[0]), isGroup: isGroup,
                              area: area.offsetBy(dx: -window.minX, dy: -window.minY),
                              rows: rows.filter { !$0.text.isEmpty }, list: list))
    }
    return found ? .idle : .shell
  }

  /// 从窗口截图里裁出消息列表，输入框和会话列表不进识字。
  public func crop(_ image: CGImage) -> CGImage? {
    let scale = CGFloat(image.width) / window.width
    return image.cropping(to: area.applying(CGAffineTransform(scaleX: scale, y: scale)))
  }

  /// 去掉引用的别人的话；没有文字的消息返回空。
  private static func ownText(_ title: String) -> String {
    let text = title.replacingOccurrences(of: #"\n(引用 .+ 的[消訊]息|Quote .+'s message) ?: [\s\S]*$"#, with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return text.range(of: placeholder, options: .regularExpression) == nil ? text : ""
  }

  /// 一行会话是“名字、[未读数]、最后一句、时间、免打扰”，未读数和“[有人@我]”也可能写在最后一句开头。
  private static func listRow(_ title: String) -> WeChatListRow? {
    let lines = title.components(separatedBy: "\n")
    guard let time = lines.lastIndex(where: WeChatLayout.looksLikeTime), time > 1 else { return nil }
    let preview = lines[1..<time].joined(separator: " ")
      .replacingOccurrences(of: #"^(\[(\d+[^\]]*|有人@我|[^\]]*[Mm]entioned[^\]]*)\]\s*)+"#, with: "", options: .regularExpression)
    guard !preview.isEmpty, !preview.hasPrefix("[草稿]"), !preview.hasPrefix("[Draft]") else { return nil }
    return WeChatListRow(time: lines[time], preview: preview)
  }

  /// 群聊的最后一句写成“昵称: 内容”，自己发的没有昵称。和最后一条对得上时，这就是准确的昵称。
  var lastNickname: String? {
    guard isGroup, let last = rows.last, let preview = list?.preview, let colon = preview.range(of: ": ") else { return nil }
    let said = WeChatLayout.normalized(String(preview[colon.upperBound...])), text = WeChatLayout.normalized(last.text)
    guard !said.isEmpty, said == text || said.count >= 8 && text.hasPrefix(said) else { return nil }
    return String(preview[..<colon.lowerBound])
  }
}

/// 辅助功能不说是谁发的，每一行都是整行宽。截图里头像在左是对方、在右是自己；分清的记住，滚动时不重复截图。
public struct WeChatSpeakers {
  private enum Speaker: Equatable { case me, other(String) }
  private var last: WeChatPage?
  private var known: [Int: (text: String, speaker: Speaker)] = [:]
  /// 识字读错的昵称对应的准确写法，按聊天分开。
  private var corrections: [[String]: String] = [:]
  /// 会话列表里见过的昵称，真有这个人，不当成错字。
  private var members: Set<[String]> = []

  public init() {}

  /// 这一页里分得清是谁发的消息，以及还有没有分不清的。
  public mutating func view(_ page: WeChatPage) -> (view: WeChatView, complete: Bool) {
    // 加载更早的消息会让序号整体后移：内容对不上，画面没动、序号却变了，或者只碰上一条不在上一屏里的短句，就从头认。
    let hits = page.rows.filter { known[$0.index] != nil }, before = last?.rows ?? []
    let sure = hits.count != 1 || WeChatLayout.normalized(hits[0].text).count >= 7 || before.contains { $0.index == hits[0].index }
    if last?.chat != page.chat || before != page.rows && before.map(\.placed) == page.rows.map(\.placed)
      || !sure || hits.contains(where: { known[$0.index]!.text != $0.text }) { known = [:] }
    last = page
    if let last = page.rows.last, let nickname = page.lastNickname {
      members.insert([page.chat, nickname])
      corrections[[page.chat, nickname]] = nil
      if known[last.index] == nil { known[last.index] = (last.text, .other(nickname)) }
    }
    let messages = page.rows.compactMap { row -> WeChatMessage? in
      guard let speaker = known[row.index]?.speaker else { return nil }
      var sender: String?
      if case .other(let name) = speaker { sender = name }
      return WeChatMessage(sender: sender, fromMe: speaker == .me, text: row.text, shownTime: row.shownTime, index: row.index)
    }
    return (WeChatView(chat: page.chat, isGroup: page.isGroup, messages: messages, sidebarName: true), messages.count == page.rows.count)
  }

  /// `image` 只截消息列表的可见范围，`lines` 是从中识出的字，`after` 是截图之后再读的一页。
  /// 微信被挡住或在别的桌面时不重画，截图会停在旧画面；刚切聊天或来新消息时，画面也会慢一拍。所以先核对整页：
  /// 图上同一位置也是这句话的，至少两条共 6 个字，或者一条 10 个字，并且比对不上的多；
  /// 微信一直在最前面（`live`）时，没有对不上的也行。
  public mutating func learn(_ page: WeChatPage, after: WeChatPage, image: CGImage, lines: [OCRLine], live: Bool) {
    guard page == after else { return }
    let lines = OCRLine.redactingPrivateKeys(in: lines)
    guard let background = WeChatOCRBackground(image: image, width: page.area.width, height: page.area.height) else { return }
    let visible = lines.filter { !background.isImageText($0) }.sorted { $0.y < $1.y }
    let sides = Self.sides(page, image: image)
    var nicknames = [String?](repeating: nil, count: page.rows.count)
    var agreed: [Int] = [], disagreed = 0
    for (i, row) in page.rows.enumerated() {
      var found = visible.filter { (row.frame.minY..<row.frame.maxY).contains($0.y + $0.height / 2) }
      // 昵称在气泡上方，从气泡边缘开始；正文更靠右。
      if page.isGroup, sides[i] == false, let first = found.first, (60..<76).contains(first.minX) {
        nicknames[i] = first.text
        found.removeFirst()
      }
      guard row.frame.minY >= 0, row.frame.maxY <= page.area.height else { continue }
      let seen = found.map(\.text).joined(), count = WeChatLayout.normalized(row.text).count
      if WeChatLayout.sameText(seen, row.text) {
        // 这一屏里重复的话，滚动一格照样对得上，不能当证据。
        if count > 0, page.rows.filter({ WeChatLayout.sameText($0.text, row.text) }).count == 1 { agreed.append(count) }
      } else if Self.differ(seen, row.text) { disagreed += count }
    }
    let total = agreed.reduce(0, +)
    guard total >= (agreed.count > 1 ? 6 : 10) && total > disagreed || live && disagreed == 0 else { return }
    if let seen = nicknames.last ?? nil, let exact = page.lastNickname, seen.count > 2, !members.contains([page.chat, seen]),
       ChatNameResolver.near(seen, exact) {
      corrections[[page.chat, seen]] = exact
    }
    for (i, row) in page.rows.enumerated() where known[row.index] == nil {
      if sides[i] == true { known[row.index] = (row.text, .me) }
      else if sides[i] == false, !page.isGroup { known[row.index] = (row.text, .other(page.chat)) }
      else if let nickname = nicknames[i] { known[row.index] = (row.text, .other(corrections[[page.chat, nickname]] ?? nickname)) }
    }
  }

  /// 图上这一行明显是别的话。表情没有字，引用和链接会多出说明，短句容易认错或漏认，都不算。
  private static func differ(_ line: String, _ text: String) -> Bool {
    let seen = WeChatLayout.normalized(line).prefix(200), text = WeChatLayout.normalized(text).prefix(200)
    let common = (seen.count + text.count - text.difference(from: seen).count) / 2
    return min(seen.count, text.count) >= 3 && common * 2 < min(seen.count, text.count)
  }

  /// 每行左右两侧头像和气泡边缘那一窄列，恰好一侧有内容才算数：true 是自己，false 是对方。
  static func sides(_ page: WeChatPage, image: CGImage) -> [Bool?] {
    let width = Int(page.area.width), height = Int(page.area.height)
    guard width > 200, height > 0,
          let canvas = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                 space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
          let rgb = canvas.data?.assumingMemoryBound(to: UInt8.self) else { return page.rows.map { _ in nil } }
    canvas.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return page.rows.map { row in
      let top = max(0, Int(row.frame.minY)), bottom = min(height, Int(row.frame.maxY))
      guard top < bottom else { return nil }
      func busy(_ columns: Range<Int>) -> Bool {
        var count = 0
        for y in top..<bottom {
          let background = (y * width + 6) * 4
          for x in columns {
            let at = (y * width + x) * 4
            if (0..<3).reduce(0, { $0 + abs(Int(rgb[at + $1]) - Int(rgb[background + $1])) }) > 12 { count += 1 }
          }
        }
        return count > 20
      }
      let left = busy(14..<80), right = busy(width - 80..<width - 14)
      return left == right ? nil : right
    }
  }
}
