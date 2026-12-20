import CoreGraphics
import CoreText
import Foundation
import Testing
@testable import CollectorCore

// 坐标照 2026-11-10 真实截图实测的版面（深色模式，窗口 1053×770），文字全是合成的。
private let W = 1053.0, H = 770.0
private func line(_ text: String, _ minX: Double, _ maxX: Double, _ y: Double, h: Double = 15) -> OCRLine {
  OCRLine(text, minX: minX, maxX: maxX, y: y, height: h)
}
/// 会话列表：名字在 x≈118，时间列右边缘对齐在 279–281。
private let sidebar: [OCRLine] = [
  line("Search", 98, 139, 23, h: 11),
  line("合成会话甲", 118, 202, 69), line("12:38", 251, 279, 70, h: 10),
  line("白塔群合成预览", 118, 272, 89),
  line("合成会话乙", 117, 172, 133), line("12:18", 249, 279, 135, h: 11),
  line("合成会话丙", 118, 196, 219), line("Yesterday 19:22", 202, 279, 265, h: 11),
  line("合成会话丁", 118, 176, 349), line("11/03", 249, 279, 395, h: 11),
]

@Test func weChatGroupChatSplitsIntoMessagesWithSendersAndSkipsSidebarQuoteDraftAndImageText() throws {
  let lines = sidebar + [
    line("合成项目群（19）", 304, 502, 19, h: 18),
    line("合成甲", 360, 409, 52, h: 14), line("上面这条在第一个时间分隔之前", 370, 523, 78),
    line("17:00", 652, 686, 210, h: 14),
    line("合成乙", 358, 384, 246, h: 14), line("第一行", 370, 473, 277), line("第二行", 370, 470, 296),
    line("合成甲", 357, 395, 404, h: 16), line("工具栏收起后和菜单栏融合", 370, 450, 435),
    line("合成乙：被引用的内容", 361, 537, 466, h: 20),
    line("我发的消息", 880, 966, 493, h: 17),
    line("图里的小字", 753, 923, 520, h: 8),
    line("输入框草稿", 306, 504, 592, h: 18),
    line("行", 955, 970, 625), line("Send", 987, 1018, 731, h: 13),
  ]
  let view = try #require(WeChatLayout.parse(lines, width: W, height: H))
  #expect(view.chat == "合成项目群")
  #expect(view.isGroup)
  #expect(view.messages == [
    WeChatMessage(sender: "合成甲", fromMe: false, text: "上面这条在第一个时间分隔之前", shownTime: ""),
    WeChatMessage(sender: "合成乙", fromMe: false, text: "第一行\n第二行", shownTime: "17:00"),
    WeChatMessage(sender: "合成甲", fromMe: false, text: "工具栏收起后和菜单栏融合", shownTime: "17:00"),
    WeChatMessage(sender: nil, fromMe: true, text: "我发的消息", shownTime: "17:00"),
    WeChatMessage(sender: nil, fromMe: true, text: "行", shownTime: "17:00"),
  ])
  // 通用 OCR 去掉会话列表：这次归错就是因为列表里别的群的预览（"白塔群…"）混进了正文。
  #expect(!WeChatLayout.chatAreaLines(lines, width: W).contains { $0.text.contains("白塔群") })
  #expect(WeChatLayout.chatAreaLines(lines, width: W).contains { $0.text == "工具栏收起后和菜单栏融合" })
}

@Test func weChatDirectChatUsesChatNameAsSenderAndWideWindowKeepsOffsets() throws {
  let wide = 1728.0
  let lines = [
    line("合成同事", 305, 363, 18, h: 18),
    line("Yesterday 15:33", 957, 1060, 115, h: 15),
    line("对方说的话", 372, 618, 241, h: 20),
    line("我回的很长一段话", 1027, 1640, 339, h: 18),
  ]
  let view = try #require(WeChatLayout.parse(lines, width: wide, height: 1084))
  #expect(view.chat == "合成同事")
  #expect(!view.isGroup)
  #expect(view.messages == [
    WeChatMessage(sender: "合成同事", fromMe: false, text: "对方说的话", shownTime: "Yesterday 15:33"),
    WeChatMessage(sender: nil, fromMe: true, text: "我回的很长一段话", shownTime: "Yesterday 15:33"),
  ])
}

@Test func weChatNotAChatViewAndFingerprintStability() {
  #expect(WeChatLayout.parse(sidebar, width: W, height: H) == nil)
  let m = WeChatMessage(sender: "合成乙", fromMe: false, text: "好的", shownTime: "17:00")
  func ref(_ chat: String, _ message: WeChatMessage) -> String {
    WeChatLayout.fingerprint(chat: chat, message: message, separator: "2026-11-10 17:00")
  }
  #expect(ref("群", m) == ref("群", m))
  #expect(ref("群", m) != ref("别的群", m))
  var mine = m; mine.fromMe = true; mine.sender = nil
  #expect(ref("群", m) != ref("群", mine))
}

@Test func weChatShownTimeResolvesToDates() {
  var cal = Calendar(identifier: .gregorian); cal.timeZone = TimeZone(identifier: "Asia/Shanghai")!
  let now = cal.date(from: DateComponents(year: 2026, month: 11, day: 10, hour: 16, minute: 0))! // 星期二
  func at(_ d: Int, _ h: Int, _ m: Int, month: Int = 11) -> Date { cal.date(from: DateComponents(year: 2026, month: month, day: d, hour: h, minute: m))! }
  #expect(WeChatLayout.resolve("15:33", now: now, calendar: cal) == at(10, 15, 33))
  #expect(WeChatLayout.resolve("昨天 15:33", now: now, calendar: cal) == at(9, 15, 33))
  #expect(WeChatLayout.resolve("Yesterday 12:17", now: now, calendar: cal) == at(9, 12, 17))
  #expect(WeChatLayout.resolve("星期日 10:00", now: now, calendar: cal) == at(8, 10, 0))
  #expect(WeChatLayout.resolve("11/03 09:57", now: now, calendar: cal) == at(3, 9, 57))
  #expect(WeChatLayout.resolve("11月3日 09:57", now: now, calendar: cal) == at(3, 9, 57))
  #expect(WeChatLayout.looksLikeTime("11月3日 09:57"))
  #expect(WeChatLayout.resolve("2025/12/31 23:00", now: now, calendar: cal) == cal.date(from: DateComponents(year: 2025, month: 12, day: 31, hour: 23)))
  #expect(WeChatLayout.resolve("17:30", now: now, calendar: cal) == nil)   // 还没到的时刻
  #expect(WeChatLayout.resolve("02/30 09:57", now: now, calendar: cal) == nil)
  #expect(WeChatLayout.resolve("11/03", now: now, calendar: cal) == nil)   // 只有日期
}

// 回归：同一条长消息两次识别差一个字，指纹不同，入库了两次（2026-11-10 真机）。
@Test func weChatOCRJitterIsTreatedAsTheSameMessage() {
  let a = WeChatMessage(sender: "合成乙", fromMe: false, text: "合成的一段长消息，内容大约一百字。第二行 v3.6.beta", shownTime: "11:11")
  var b = a; b.text = "合成的一段长消息，内容大约一百字第二行 v3.6.beta"
  let minute = "2026-11-10 11:11"
  #expect(WeChatLayout.fingerprint(chat: "群", message: a, separator: minute) == WeChatLayout.fingerprint(chat: "群", message: b, separator: minute))
  let long = String(repeating: "合成文字", count: 25)
  #expect(WeChatLayout.sameText(long + "字", long + "子"))
  #expect(WeChatLayout.sameText(long, long + "多"))
  #expect(!WeChatLayout.sameText("好的", "不行"))
  #expect(!WeChatLayout.sameText(long, String(repeating: "别的内容", count: 25)))
}

@Test func weChatChatNameNormalizationAndComparison() {
  for (raw, expected) in [(" C 王小棠 \n", "C王小棠"), ("C 童小禾", "C童小禾"), ("示 例 一分部 晨星测试", "示例一分部晨星测试"), ("群 123 A", "群123 A"), (" File   Transfer ", "File Transfer"), ("C王小棠", "C王小棠")] {
    #expect(ChatNames.normalize(raw) == expected)
  }
  #expect(ChatNames.key("C 王小棠") == ChatNames.key("C王小棠"))
  #expect(ChatNames.key("File Transfer") == ChatNames.key("FileTransfer"))
}

@Test func weChatRejectsNoiseWithoutFallingBackToAnotherTitle() throws {
  let rejected = ["←品", "←→品", "●••", "●", "→群", "‹群", "›群", "<群", ">群", "", "  "]
  for name in rejected {
    #expect(!ChatNames.isValid(name))
    let lines = [line(name, 304, 400, 19, h: 18), line("真实会话", 500, 600, 19, h: 18), line("正文", 370, 470, 100)]
    #expect(WeChatLayout.parse(lines, width: W, height: H) == nil)
  }
  for name in ["File Transfer", "示例一分部晨星测试", "C王小棠"] {
    #expect(ChatNames.isValid(name))
    let view = try #require(WeChatLayout.parse([line(name, 304, 500, 19, h: 18), line("正文", 370, 470, 100)], width: W, height: H))
    #expect(view.chat == name)
    #expect(view.messages.count == 1)
  }
  // 单字标题多半是图标被认成了字：会话列表里也有同名一行才算聊天（2026-11-26）。
  for name in ["図", "群"] {
    #expect(ChatNames.isValid(name))
    #expect(WeChatLayout.parse([line(name, 304, 500, 19, h: 18), line("正文", 370, 470, 100)], width: W, height: H) == nil)
    #expect(WeChatLayout.parse(sidebar + [line(name, 304, 500, 19, h: 18), line("正文", 370, 470, 100)], width: W, height: H) == nil)
    let listed = sidebar + [line(name, 118, 140, 433), line("12:01", 251, 279, 434, h: 10)]
    let view = try #require(WeChatLayout.parse(listed + [line(name, 304, 500, 19, h: 18), line("正文", 370, 470, 100)], width: W, height: H))
    #expect(view.chat == name)
  }
  let view = try #require(WeChatLayout.parse([line("C 王小棠（19）", 304, 600, 19, h: 18)], width: W, height: H))
  #expect(view.chat == "C王小棠")
  #expect(view.isGroup)
}

@Test func weChatFilePreviewsAreNotChats() {
  for name in ["2026010112000000001.pdf", "合成小甲-简历-定稿V2-20260102（1）.pdf", "报告.PDF", "表格.xlsx", "归档.ZIP", "照片.JPEG", "视频.MOV", "文档.docx", "演示.pptx", "说明.txt", "归档.rar", "照片.png", "照片.jpg", "视频.mp4", "旧文档.doc", "旧表格.xls", "旧演示.ppt"] {
    #expect(ChatNames.isFilePreview(name))
    #expect(!ChatNames.isValid(name))
    #expect(WeChatLayout.parse([line(name, 304, 800, 19, h: 18), line("文件内容", 370, 470, 100)], width: W, height: H) == nil)
  }
  for name in ["File Transfer", "示例一分部晨星测试", "C王小棠", "pdf讨论群", "文档.pdf讨论"] {
    #expect(!ChatNames.isFilePreview(name))
  }
}

@Test func weChatReadsTheMainWindowAndSkipsViewers() {
  #expect(WeChatLayout.windowRank("Weixin") == 0)
  #expect(WeChatLayout.windowRank("微信") == 0)
  #expect(WeChatLayout.windowRank("Photos and Videos") == nil)
  #expect(WeChatLayout.windowRank("报告.pdf") == nil)
  #expect(WeChatLayout.windowRank("合成会话甲") == 1)
}

private func view(_ chat: String, _ texts: [String], time: String = "17:00", group: Bool = false) -> WeChatView {
  WeChatView(chat: chat, isGroup: group, messages: texts.map { WeChatMessage(sender: group ? "合成甲" : chat, fromMe: false, text: $0, shownTime: time) })
}

@Test func misreadChatNamesSharingAMessageBecomeOneChat() {
  var names = ChatNameResolver()
  // 2026-11-26 真实情况的合成版：同一屏消息先后被读成三种名字。
  let first = names.resolve(view("C合成文科", ["展板明天上午送到", "好的"]))
  #expect(first.chat == "C合成文科")
  let misread = names.resolve(view("C合戊文科", ["展板明天上午送到", "好的"]))
  #expect(misread == first)
  _ = names.resolve(view("C合成文科", ["展板明天上午送到"]))
  #expect(names.resolve(view("C合戊文料", ["展板明天上午送到"])) == first)
  // 多数读法换了时，编号不变，名字跟着多数走。
  for _ in 0..<5 { _ = names.resolve(view("C合戊文科", ["展板明天上午送到"])) }
  #expect(names.resolve(view("C合成文科", ["展板明天上午送到"])) == ("C合戊文科", first.cluster))
}

@Test func differentChatsAreNotMergedOnNamesOrShortMessagesAlone() {
  var names = ChatNameResolver()
  let a = names.resolve(view("合成张伟群", ["收到"]))
  // 名字只差一个字，但只共有一条很短的消息：不能认定是同一个聊天。
  let b = names.resolve(view("合成张玮群", ["收到"]))
  #expect(a.cluster != b.cluster)
  // 共有一条实在的消息，但名字差得远：也不合并。
  let c = names.resolve(view("合成项目甲", ["展板明天上午送到"]))
  let d = names.resolve(view("另一个讨论组", ["展板明天上午送到"]))
  #expect(c.cluster != d.cluster)
  #expect(!ChatNameResolver.near("図", "国"))
  #expect(!ChatNameResolver.near("合成项目1群", "合成项目10群"))
  // 没有时间分隔的同一句话不算证据。
  let e = names.resolve(view("合成甲组", ["展板明天上午送到"], time: ""))
  let f = names.resolve(view("合成乙组", ["展板明天上午送到"], time: ""))
  #expect(e.cluster != f.cluster)
  #expect(ChatNameResolver.near("AlTeam", "AITeam"))
  #expect(ChatNameResolver.near("定制开发—示例设备检测系统", "定制开发一示例设备检测系统"))
}

@Test func weChatRedactsWholeOCRFrameBeforeDroppingSmallPrivateKeyFooter() throws {
  let payload = "FictionalChatChunk75+/"
  let continued = "FictionalChatChunk84+/"
  let lines = [
    line("合成同事", 305, 363, 18, h: 18),
    line("-----END PRIVATE KEY-----", 372, 520, 162, h: 8),
    line(payload, 372, 618, 241, h: 20),
    line(continued, 372, 598, 264, h: 20),
    line("另一条普通消息", 372, 528, 330, h: 20),
  ]
  let view = try #require(WeChatLayout.parse(lines, width: W, height: H))
  #expect(!view.messages.contains { $0.text.contains(payload) || $0.text.contains(continued) })
  #expect(view.messages.map(\.text) == ["[已脱敏:私钥]", "另一条普通消息"])
}

@Test func weChatCrossChecksTheGroupWithOnlyTheHighlightedSidebarRow() throws {
  let context = try #require(CGContext(data: nil, width: Int(W), height: Int(H), bitsPerComponent: 8,
    bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  context.setFillColor(gray: 0.2, alpha: 1)
  context.fill(CGRect(x: 0, y: 0, width: W, height: H))
  context.setFillColor(red: 0.05, green: 0.65, blue: 0.36, alpha: 1)
  context.fill(CGRect(x: 60, y: H - 180, width: 230, height: 55))
  let image = try #require(context.makeImage())
  func read(_ selected: String, timeY: Double = 135) -> WeChatView? {
    let rows = [line("合成海鸟", 118, 210, 69), line("09:15", 247, 279, 70, h: 12),
                line(selected, 118, 211, 133), line("08:20", 247, 279, timeY, h: 12),
                line("合成海岛", 118, 210, 156),
                line("别的群", 118, 190, 219), line("08:11", 247, 279, 220, h: 12),
                line("合成海乌（8）", 304, 440, 19, h: 18)]
    return WeChatLayout.parse(rows, width: W, height: H, image: image)
  }
  let checked = try #require(read("合成海岛"))
  #expect(checked.chat == "合成海岛" && checked.sidebarName)
  for unusable in ["合成海…", "其他频道", "合成海..."] {
    #expect(read(unusable) == nil)
  }
  #expect(read("合成海岛", timeY: 205) == nil)

  var names = ChatNameResolver()
  for _ in 0..<3 { _ = names.resolve(view("合成海乌", ["展板明天上午送到"], group: true)) }
  var correct = view(checked.chat, ["展板明天上午送到"], group: true)
  correct.sidebarName = checked.sidebarName
  #expect(names.resolve(correct).chat == checked.chat)
  #expect(names.resolve(view("合成海乌", ["另一条消息"], group: true)).chat == checked.chat)
}

@Test(arguments: [false, true])
func weChatOCRSkipsImageTextAndKeepsBothTextBubbles(dark: Bool) throws {
  let canvas = try weChatOCRCanvas(dark: dark)
  let colors = [CGColor(red: 0.86, green: 0.24, blue: 0.57, alpha: 1),
                CGColor(red: 0.12, green: 0.52, blue: 0.91, alpha: 1)]
  let gradient = try #require(CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray,
                                         locations: nil))
  func fill(_ color: CGColor, _ rect: CGRect) {
    canvas.setFillColor(color)
    canvas.fill(rect)
  }
  // Coordinates in this fixture follow Vision, with the origin at the top left.
  canvas.saveGState()
  canvas.clip(to: CGRect(x: 350, y: 66, width: 212, height: 88))
  canvas.drawLinearGradient(gradient, start: CGPoint(x: 350, y: 66), end: CGPoint(x: 562, y: 154),
                            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
  canvas.restoreGState()
  fill(CGColor(gray: dark ? 0.17 : 1, alpha: 1), CGRect(x: 356, y: 232, width: 190, height: 36))
  let green = dark ? CGColor(red: 0.15, green: 0.36, blue: 0.25, alpha: 1)
                   : CGColor(red: 0.50, green: 0.90, blue: 0.32, alpha: 1)
  fill(green, CGRect(x: 856, y: 305, width: 127, height: 36))
  let rows = sidebar + [
    line("合成会話乙", 304, 410, 19, h: 18),
    line("08:20", 652, 686, 51),
    line("架空ミカ", 357, 436, 77, h: 18),
    line("ゲーム開始", 370, 545, 104, h: 18),
    line("样品放在门口", 370, 540, 242),
    line("我去取样品", 870, 968, 315),
  ]
  // Render the ink but feed stable OCR boxes to test classification independently of Vision.
  canvas.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
  for row in rows {
    let whiteInk = dark || row.y == 77 || row.y == 104
    let styles: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("PingFang SC" as CFString, row.height, nil),
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: whiteInk ? 1 : 0, alpha: 1),
    ]
    let ink = CTLineCreateWithAttributedString(NSAttributedString(string: row.text, attributes: styles))
    canvas.textPosition = CGPoint(x: row.minX, y: row.y + row.height)
    CTLineDraw(ink, canvas)
  }
  let image = try #require(canvas.makeImage())
  let view = try #require(WeChatLayout.parse(rows, width: W, height: H, image: image))
  #expect(view.chat == "合成会话乙")
  #expect(view.messages == [
    WeChatMessage(sender: "合成会话乙", fromMe: false, text: "样品放在门口", shownTime: "08:20"),
    WeChatMessage(sender: nil, fromMe: true, text: "我去取样品", shownTime: "08:20"),
  ])
}

@Test func weChatOCRRejectsATitleThatDisagreesWithTheSelectedConversation() throws {
  let canvas = try weChatOCRCanvas()
  let image = try #require(canvas.makeImage())
  let rows = sidebar + [line("合成错误标题", 304, 484, 19, h: 18)]
  #expect(WeChatLayout.parse(rows, width: W, height: H, image: image) == nil)
}

@Test func weChatOCRFallsBackOnlyToANearbyAXName() throws {
  let canvas = try weChatOCRCanvas()
  let image = try #require(canvas.makeImage())
  let rows = [line("合成会話乙", 304, 430, 19, h: 18), line("样品放在门口", 370, 540, 242)]
  for frame in [rows, rows + sidebar.map({ row in
    row.text == "合成会话乙" ? line("完全不同的频道", 117, 210, 133) : row
  })] {
    #expect(WeChatLayout.parse(frame, width: W, height: H, image: image) == nil)
    #expect(WeChatLayout.parse(frame, width: W, height: H, image: image, axChat: ("别的会话", false)) == nil)
    let view = try #require(WeChatLayout.parse(frame, width: W, height: H, image: image, axChat: ("合成会话乙", false)))
    #expect(view.chat == "合成会话乙" && view.axName && !view.sidebarName)
    #expect(view.messages.map(\.sender) == ["合成会话乙"])
  }
}

@Test func weChatOCRImageTextCannotNameAGroupSpeaker() throws {
  let canvas = try weChatOCRCanvas()
  let colors = [CGColor(gray: 0.1, alpha: 1), CGColor(gray: 0.9, alpha: 1)]
  let gradient = try #require(CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray,
                                         locations: nil))
  canvas.saveGState()
  canvas.clip(to: CGRect(x: 350, y: 204, width: 130, height: 31))
  canvas.drawLinearGradient(gradient, start: CGPoint(x: 350, y: 204), end: CGPoint(x: 480, y: 204), options: [])
  canvas.restoreGState()
  let image = try #require(canvas.makeImage())
  let rows = sidebar + [
    line("合成会话乙（8）", 304, 440, 19, h: 18),
    line("幻灯片署名", 357, 460, 211),
    line("没有看清发言人的正文", 370, 510, 249),
    line("合成成员", 357, 435, 300),
    line("正常的群聊消息", 370, 510, 331),
  ]
  let view = try #require(WeChatLayout.parse(rows, width: W, height: H, image: image))
  #expect(view.messages == [WeChatMessage(sender: "合成成员", fromMe: false, text: "正常的群聊消息", shownTime: "")])
}

@Test(arguments: [false, true], [320.0, 400.0])
func weChatOCRKeepsBubbleOwnersWithSidebarHidden(dark: Bool, width: Double) throws {
  let canvas = try weChatOCRCanvas(dark: dark, width: width, hasSidebar: false)
  let center = (104 - 15 + width) / 2
  let right = width - 84
  // Both OCR boxes start in the incoming column and end at the outgoing margin.
  canvas.setFillColor(gray: dark ? 0.17 : 1, alpha: 1)
  canvas.fill(CGRect(x: 157, y: 150, width: right - 144, height: 36))
  canvas.setFillColor(dark ? CGColor(red: 0.15, green: 0.36, blue: 0.25, alpha: 1)
                            : CGColor(red: 0.50, green: 0.90, blue: 0.32, alpha: 1))
  canvas.fill(CGRect(x: 157, y: 226, width: right - 144, height: 36))
  let image = try #require(canvas.makeImage())
  let rows = [
    line("合成灯荅群（8）", 104, 222, 19, h: 18),
    line("08:20", center - 18, center + 18, 66),
    line("合成成员", 157, 219, 126),
    line("蓝纸放在桌上", 170, right, 160),
    line("引用框里的名字", 157, 253, 207),
    line("我收到蓝纸了", 170, right, 236),
    line("没看清发送人的内容", 170, right - 8, 311),
    line("未发送的草稿", 107, 209, 645),
  ]
  #expect(WeChatLayout.parse(rows, width: width, height: H, image: image) == nil)
  #expect(WeChatLayout.parse(rows, width: width, height: H, image: image, axChat: ("合成纸飞机群", true)) == nil)
  let view = try #require(WeChatLayout.parse(rows, width: width, height: H, image: image,
                                            axChat: ("合成灯塔群", true)))
  #expect(view.chat == "合成灯塔群" && view.isGroup && view.axName && !view.sidebarName)
  #expect(view.messages == [
    WeChatMessage(sender: "合成成员", fromMe: false, text: "蓝纸放在桌上", shownTime: "08:20"),
    WeChatMessage(sender: nil, fromMe: true, text: "我收到蓝纸了", shownTime: "08:20"),
  ])
}

private func weChatOCRCanvas(dark: Bool = false, width: Double = W, hasSidebar: Bool = true) throws -> CGContext {
  let canvas = try #require(CGContext(data: nil, width: Int(width), height: Int(H), bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  canvas.translateBy(x: 0, y: H)
  canvas.scaleBy(x: 1, y: -1)
  canvas.setFillColor(gray: dark ? 0.09 : 0.93, alpha: 1)
  canvas.fill(CGRect(x: 0, y: 0, width: width, height: H))
  if hasSidebar {
    canvas.setFillColor(red: 0.05, green: 0.65, blue: 0.36, alpha: 1)
    canvas.fill(CGRect(x: 60, y: 125, width: 230, height: 55))
  }
  return canvas
}

@Test func weChatJoinsDateAndTimeReadAsSeparateBoxesOnOneLine() throws {
  let rows = [line("示例同事", 305, 365, 18), line("16:40", 676, 710, 85),
              line("Yesterday", 623, 673, 86), line("样品已送达", 371, 460, 130)]
  let chat = try #require(WeChatLayout.parse(rows, width: W, height: H))
  #expect(chat.messages.map(\.shownTime) == ["Yesterday 16:40"])
}
