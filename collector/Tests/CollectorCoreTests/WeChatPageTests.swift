import CoreGraphics
import Foundation
import Testing
@testable import CollectorCore

private final class Element: WeChatElement {
  let identifier: String
  let frame: CGRect
  let children: [Element]
  private let text: String
  private(set) var wasRead = false
  var title: String { wasRead = true; return text }
  var value: String { wasRead = true; return text }

  init(_ identifier: String = "", _ text: String = "", frame: CGRect = .zero, _ children: [Element] = []) {
    self.identifier = identifier; self.text = text; self.frame = frame; self.children = children
  }
}

private let window = CGRect(x: 100, y: 50, width: 1000, height: 700)
private let area = CGRect(x: 386, y: 102, width: 700, height: 500)

private func bubble(_ text: String, _ y: Double, height: Double = 57) -> Element {
  Element("chat_bubble_item_view", text, frame: CGRect(x: area.minX, y: area.minY + y, width: area.width, height: height))
}

private func tree(chat: String = "示例小组", group: Bool = true, sessions: [Element] = [], _ items: [Element]) -> Element {
  Element("", "", frame: window, [
    Element("main_window_main_splitter_view", "", [
      Element("session_list", "", sessions),
      Element("current_chat_name_label", chat),
      group ? Element("current_chat_count_label", "3") : Element("more_button"),
      Element("chat_message_list", "", frame: area, items),
      Element("chat_input_field", "还没发的草稿", [Element("", "还没发的草稿")]),
    ]),
  ])
}

private func read(_ root: Element) -> WeChatPage.Read { WeChatPage.read([root], deadline: .distantFuture) }
private func page(_ root: Element) throws -> WeChatPage {
  guard case .page(let page) = read(root) else { throw CancellationError() }
  return page
}

/// 画消息列表的截图：头像和气泡放在每行的左侧或右侧。
private func image(dark: Bool, _ rows: [(y: Double, left: Bool, right: Bool)]) throws -> CGImage {
  let canvas = try #require(CGContext(data: nil, width: 1400, height: 1000, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  canvas.translateBy(x: 0, y: 1000)
  canvas.scaleBy(x: 2, y: -2)
  canvas.setFillColor(gray: dark ? 0.12 : 0.96, alpha: 1)
  canvas.fill(CGRect(x: 0, y: 0, width: 700, height: 500))
  canvas.setFillColor(gray: dark ? 0.2 : 1, alpha: 1)
  for row in rows {
    if row.left { canvas.fill([CGRect(x: 20, y: row.y + 10, width: 36, height: 36), CGRect(x: 70, y: row.y + 10, width: 200, height: 36)]) }
    if row.right { canvas.fill([CGRect(x: 644, y: row.y + 10, width: 36, height: 36), CGRect(x: 430, y: row.y + 10, width: 200, height: 36)]) }
  }
  return try #require(canvas.makeImage())
}

@Test func weChatPageReadsOnlyTheOpenChat() throws {
  let other = Element("session_item_别的聊天", "别的聊天\n不该读到\n09:30")
  let current = Element("session_item_示例小组", "示例小组\n[2] \n[有人@我] 示例同事: 样品已送达\n14:31\n")
  let root = tree(sessions: [other, current], [
    Element("virtual_cell"), bubble("早先的话", -20), Element("", "14:20"), Element("", "示例同事加入了群聊"),
    bubble("Photo", 60), bubble("Animated Stickers [加油]", 60), bubble("收到\n引用 示例同事 的消息 : 样品什么时候到", 120), bubble("样品已送达", 200),
  ])
  let result = try page(root)
  #expect(result.chat == "示例小组")
  #expect(result.isGroup)
  #expect(result.rows.map(\.text) == ["早先的话", "收到", "样品已送达"])
  #expect(result.rows.map(\.shownTime) == ["", "14:20", "14:20"])
  #expect(result.list == WeChatListRow(time: "14:31", preview: "示例同事: 样品已送达"))
  let draft = try #require(root.children[0].children.last)
  #expect(!other.wasRead && !draft.wasRead && !draft.children[0].wasRead)
  #expect(try !page(tree(group: false, [])).isGroup)
}

@Test func weChatPageIgnoresDraftAndAmbiguousSessionRows() throws {
  let draft = Element("session_item_示例小组", "示例小组\n[草稿] 还没发\n14:31")
  let row = Element("session_item_示例小组", "示例小组\n示例同事: 好的\n14:31")
  #expect(try page(tree(sessions: [draft], [bubble("好的", 0)])).list == nil)
  #expect(try page(tree(sessions: [row, row], [bubble("好的", 0)])).list == nil)
  // 往上翻旧消息时，最后一条不在屏幕上，预览说的是另一条。
  #expect(try page(tree(sessions: [row], [bubble("好的", 0), Element("virtual_cell")])).list == nil)
}

@Test func weChatFallsBackToOCROnlyWithoutAnyChatInterface() {
  #expect(read(Element("", "", [Element("", "Weixin")])) == .shell)
  #expect(read(Element("main_window_main_splitter_view", "", [Element("session_list")])) == .idle)
  #expect(WeChatPage.read([tree([bubble("好的", 0)])], deadline: .distantPast) == .idle)
}

@Test func weChatPageMasksAPrivateKeySplitAcrossBubbles() throws {
  let rows = try page(tree([bubble("-----BEGIN PRIVATE KEY-----", 0), bubble("SYNTHETICKEYBODY0000", 60), bubble("先别外传", 120)])).rows
  #expect(rows.map(\.text) == ["[已脱敏:私钥]", "[已脱敏:私钥]", "先别外传"])
}

@Test func weChatTellsSidesFromTheAvatarColumn() throws {
  // 第一行只露出下半截；最后一行两侧都有内容（多选时的勾选框）。
  let result = try page(tree([bubble("甲", -30), bubble("乙", 60), bubble("丙", 120), bubble("丁", 180), bubble("戊", 240)]))
  for dark in [true, false] {
    let shot = try image(dark: dark, [(-30, true, false), (60, false, true), (120, true, false), (240, true, true)])
    #expect(WeChatSpeakers.sides(result, image: shot) == [false, true, false, nil, nil])
  }
}

@Test func weChatDoesNotTrustAScreenshotThatNoLongerMatches() throws {
  let before = try page(tree(chat: "示例同事", group: false, [bubble("下午三点前签收", 0), bubble("好的", 60)]))
  let shot = try image(dark: true, [(0, true, false), (60, false, true)])
  func senders(after: WeChatPage, lines: [OCRLine], live: Bool) -> [Bool] {
    var speakers = WeChatSpeakers()
    _ = speakers.view(before)
    speakers.learn(before, after: after, image: shot, lines: lines, live: live)
    return speakers.view(after).view.messages.map(\.fromMe)
  }
  #expect(senders(after: before, lines: [], live: true) == [false, true])
  // 截图时滚动过。
  let scrolled = try page(tree(chat: "示例同事", group: false, [bubble("下午三点前签收", -60), bubble("好的", 0)]))
  #expect(senders(after: scrolled, lines: [], live: true).isEmpty)
  // 微信在别处时不一定重画：原位对得上的够多才信这张图，只有一句常用语碰巧一样不够。
  func line(_ text: String, _ y: Double) -> OCRLine { OCRLine(text, minX: 84, maxX: 180, y: y, height: 16) }
  #expect(senders(after: before, lines: [line("下午三点前签收", 20), line("好的", 80)], live: false) == [false, true])
  #expect(senders(after: before, lines: [line("下午三点前签收", 20), line("行", 80)], live: false).isEmpty)
  // 图上是别的话，微信在最前面也不信。
  #expect(senders(after: before, lines: [line("另一句话", 20)], live: true).isEmpty)
}

// 识字偶尔漏一个字，几条短消息都对得上也够；一屏都是同一句话时，滚动一格照样对得上，不算。
@Test func weChatChecksTheWholeScreenshotInTheBackground() throws {
  func recognized(_ texts: [String], seen: [String]) throws -> Int {
    let result = try page(tree(chat: "示例同事", group: false, texts.enumerated().map { bubble($1, Double($0) * 60) }))
    let shot = try image(dark: true, texts.indices.map { (Double($0) * 60, $0 % 2 == 0, $0 % 2 == 1) })
    var speakers = WeChatSpeakers()
    _ = speakers.view(result)
    let lines = seen.enumerated().map { OCRLine($1, minX: 84, maxX: 180, y: Double($0) * 60 + 20, height: 16) }
    speakers.learn(result, after: result, image: shot, lines: lines, live: false)
    return speakers.view(result).view.messages.count
  }
  #expect(try recognized(["仓库换锁", "新的钥匙 A3 在前台", "我去拿"], seen: ["仓库换锁", "新的钥匙 A3在台", "我去拿"]) == 3)
  #expect(try recognized(["收到，马上处理", "收到，马上处理"], seen: ["收到，马上处理", "收到，马上处理"]) == 0)
}

// 加载更早的消息后，微信的序号整体后移。画面没动，两条“好的”也不能对调成别人说的。
@Test func weChatRelearnsSendersWhenTheListIsRenumbered() throws {
  func page(_ earlier: Int) throws -> WeChatPage {
    let items = (0..<earlier).map { _ in Element("virtual_cell") } + [bubble("好的", 0), bubble("好的", 60)]
    return try CollectorCoreTests.page(tree(chat: "示例同事", group: false, items))
  }
  let first = try page(1), renumbered = try page(2)
  var speakers = WeChatSpeakers()
  _ = speakers.view(first)
  speakers.learn(first, after: first, image: try image(dark: true, [(0, true, false), (60, false, true)]), lines: [], live: true)
  #expect(speakers.view(first).view.messages.map(\.fromMe) == [false, true])
  #expect(speakers.view(renumbered).view.messages.isEmpty)
}

@Test func weChatGroupNicknamesPreferTheSessionListSpelling() throws {
  let session = Element("session_item_示例小组", "示例小组\n童文科: 样品已送达\n14:31")
  let first = try page(tree(sessions: [session], [bubble("仓库在二楼", 0), bubble("我去拿", 60), bubble("没有昵称的话", 120), bubble("样品已送达", 180)]))
  let shot = try image(dark: true, [(0, true, false), (60, false, true), (120, true, false), (180, true, false)])
  let lines = [
    OCRLine("重文科", minX: 71, maxX: 110, y: 4, height: 13), OCRLine("仓库在二楼", minX: 84, maxX: 160, y: 24, height: 16),
    OCRLine("我去拿", minX: 560, maxX: 620, y: 80, height: 16),
    OCRLine("没有昵称的话", minX: 84, maxX: 180, y: 144, height: 16),
    OCRLine("重文科", minX: 71, maxX: 110, y: 184, height: 13), OCRLine("样品已送达", minX: 84, maxX: 160, y: 204, height: 16),
  ]
  var speakers = WeChatSpeakers()
  // 不截图也能从会话列表知道最后一条是谁说的。
  #expect(speakers.view(first).view.messages.map(\.sender) == ["童文科"])
  speakers.learn(first, after: first, image: shot, lines: lines, live: false)
  let view = speakers.view(first)
  #expect(view.view.messages.map(\.sender) == ["童文科", nil, "童文科"])
  #expect(view.view.messages.map(\.fromMe) == [false, true, false])
  #expect(!view.complete)
}

// 两个字的名字只差一个字，可能就是两个人，不按会话列表的写法改。
@Test func weChatDoesNotRenameAnotherMember() throws {
  let session = Element("session_item_示例小组", "示例小组\n张玮: 样品已经送达\n14:31")
  let result = try page(tree(sessions: [session], [bubble("仓库今天不开门", 0), bubble("样品已经送达", 60)]))
  let lines = [
    OCRLine("张伟", minX: 71, maxX: 100, y: 4, height: 13), OCRLine("仓库今天不开门", minX: 84, maxX: 190, y: 24, height: 16),
    OCRLine("张伟", minX: 71, maxX: 100, y: 64, height: 13), OCRLine("样品已经送达", minX: 84, maxX: 180, y: 84, height: 16),
  ]
  var speakers = WeChatSpeakers()
  _ = speakers.view(result)
  speakers.learn(result, after: result, image: try image(dark: true, [(0, true, false), (60, true, false)]), lines: lines, live: true)
  #expect(speakers.view(result).view.messages.map(\.sender) == ["张伟", "张玮"])
}
