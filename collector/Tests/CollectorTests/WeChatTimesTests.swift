import Foundation
import Testing
@testable import CollectorCore
@testable import Collector

private struct Fixture: Decodable {
  struct Fingerprint: Decodable { var chat: String; var sender: String?; var me: Bool?; var text: String; var separator: String; var ref: String }
  struct Row: Decodable { var time: String?; var me: Bool?; var text: String? }
  struct List: Decodable { var time: String; var preview: String }
  struct New: Decodable { var text: String; var from: String; var to: String; var sameRefAsBefore: Bool? }
  struct Read: Decodable { var now: String; var chat: String?; var restart: Bool?; var list: List?; var rows: [Row]; var new: [New] }
  struct Case: Decodable { var name: String; var chat: String; var reads: [Read] }
  var fingerprints: [Fingerprint]
  var cases: [Case]

  static func load() throws -> Fixture {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/wechat-times.json").standardizedFileURL
    return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file))
  }
}

private func local(_ text: String) throws -> Date {
  let format = DateFormatter()
  format.locale = Locale(identifier: "en_US_POSIX")
  format.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
  return try #require(format.date(from: text))
}

private func collector() -> WeChatCollector { WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in }) }

/// 一行一条：`@14:31` 是时间分隔，`>` 开头是自己发的。`from` 是第一条在微信列表里的序号，空行占着序号，是还没认出谁说的一条。
private func view(_ chat: String, _ rows: [String], from: Int? = nil) -> WeChatView {
  var shown = "", messages: [WeChatMessage] = [], count = 0
  for row in rows {
    if row.hasPrefix("@") { shown = String(row.dropFirst()); continue }
    defer { count += 1 }
    guard !row.isEmpty else { continue }
    let me = row.hasPrefix(">")
    messages.append(WeChatMessage(sender: me ? nil : chat, fromMe: me, text: me ? String(row.dropFirst()) : row, shownTime: shown,
                                  index: from.map { $0 + count }))
  }
  return WeChatView(chat: chat, isGroup: false, messages: messages)
}

@Test func weChatSharedFingerprints() throws {
  for item in try Fixture.load().fingerprints {
    let message = WeChatMessage(sender: item.sender, fromMe: item.me ?? false, text: item.text, shownTime: "")
    #expect("fp:" + WeChatLayout.fingerprint(chat: item.chat, message: message, separator: item.separator) == item.ref)
  }
}

@Test func weChatSharedTimeCases() throws {
  for item in try Fixture.load().cases {
    var reader = collector()
    var refs: [String: String] = [:]
    for read in item.reads {
      if read.restart == true { reader = collector() }
      let rows = read.rows.map { row in row.time.map { "@" + $0 } ?? (row.me == true ? ">" : "") + (row.text ?? "") }
      let chat = read.chat ?? item.chat
      let records = reader.records(view(chat, rows), now: try local(read.now), list: read.list.map { WeChatListRow(time: $0.time, preview: $0.preview) })
      let name = Comment(rawValue: "\(item.name) @ \(read.now)")
      #expect(records.map(\.body) == read.new.map(\.text), name)
      #expect(zip(records, records.dropFirst()).allSatisfy { $0.t_start < $1.t_start }, name)
      for (record, expected) in zip(records, read.new) {
        let from = LocalTime.iso(try local(expected.from)), to = LocalTime.iso(try local(expected.to))
        #expect(record.t_start >= from && record.t_start <= to, name)
        if expected.sameRefAsBefore == true { #expect(record.source_ref == refs[expected.text], name) }
        refs[expected.text] = record.source_ref
      }
    }
  }
}

// 屏幕最上面只露出半截的长消息、识字漏掉后补出来的一条，都不能打乱或重复已记下的内容。
@Test func weChatKeepsOrderAndSkipsACutOffTopBubble() throws {
  let reader = collector()
  let now = try local("2026-04-08T14:33:00")
  func read(_ seconds: Double, _ rows: [String]) -> [Record] { reader.records(view("示例同事", rows), now: now.addingTimeInterval(seconds)) }
  #expect(read(0, ["@14:31", "送货单第一行\n送货单第二行", ">好的", "下午记得签收", ">好的"]).count == 3)
  let next = read(8, ["送货单第二行", ">好的", "下午记得签收", ">好的", "仓库在二楼", ">我去拿"])
  #expect(next.map(\.body) == ["仓库在二楼", "我去拿"])
  #expect(next.map(\.t_start) == [LocalTime.iso(now.addingTimeInterval(7)), LocalTime.iso(now.addingTimeInterval(8))])
  #expect(next.allSatisfy { $0.context?.extra?["shown_time"] == .string("14:31") })
  // 隔了一分钟才再看：不能说是刚到的，但仍排在上一条后面。
  let later = read(68, ["仓库在二楼", ">我去拿", "门禁卡在前台"])
  #expect(later.map(\.t_start) == [LocalTime.iso(now.addingTimeInterval(9))])
}

// 先用会话列表的时间记下，往上翻见到真正的分隔后还是同一条。
@Test func weChatListDatedMessagesAreNotRepeatedUnderTheirSeparator() throws {
  let reader = collector()
  let now = try local("2026-04-08T14:53:05")
  _ = reader.records(view("另一位示例", []), now: now.addingTimeInterval(-900))
  let first = reader.records(view("示例同事", ["合同发我一份", ">稍等我找一下"]), now: now, list: WeChatListRow(time: "14:52", preview: "稍等我找一下"))
  #expect(first.count == 2)
  let scrolled = reader.records(view("示例同事", ["@14:50", "在忙吗", "合同发我一份", ">稍等我找一下"]), now: now.addingTimeInterval(8))
  #expect(scrolled.map(\.body) == ["在忙吗"])
  // 往回翻到旧消息，最下面恰好也是“好的”：不能按列表时间记成今天。
  let old = reader.records(view("另一位示例", ["旧方案先留着", ">好的"]), now: now, list: WeChatListRow(time: "14:52", preview: "好的"))
  #expect(old.isEmpty)
}

// 直接读微信文字时有序号：晚一步才认出是谁说的照样记下，隔夜没刷新的“14:31”也不会变成今天。
@Test func weChatFollowsMessagesByTheirPlaceInTheList() throws {
  let reader = collector()
  let now = try local("2026-04-08T14:33:00")
  func read(_ seconds: Double, _ rows: [String]) -> [String] {
    reader.records(view("示例同事", rows, from: 5), now: now.addingTimeInterval(seconds), method: "ax").map(\.body)
  }
  #expect(read(0, ["@14:31", "仓库在二楼", "", ">下午去拿"]) == ["仓库在二楼", "下午去拿"])
  #expect(read(8, ["仓库在二楼", "钥匙在前台", ">下午去拿"]) == ["钥匙在前台"])
  #expect(read(16, ["仓库在二楼", "钥匙在前台", ">下午去拿", "记得锁门"]) == ["记得锁门"])
  #expect(read(86_400, ["@14:31", "仓库在二楼", "钥匙在前台", ">下午去拿", "记得锁门"]).isEmpty)
}

// 微信重新加载列表后序号会变，碰巧对上一条“好的”，不能让今天这一屏沿用昨天的时间。
@Test func weChatDoesNotDateAReloadedListByOneSharedReply() throws {
  let reader = collector()
  func read(_ now: String, _ rows: [String], from: Int) throws -> [Record] {
    reader.records(view("示例同事", rows, from: from), now: try local(now), method: "ax")
  }
  _ = try read("2026-04-08T10:01:00", ["@10:00", "好的", "钥匙放在前台抽屉", ">我中午去拿"], from: 12)
  let today = try read("2026-04-09T09:01:00", ["@09:00", "今天的快递到了吗", ">还没有看到", "好的"], from: 10)
  #expect(today.map { String($0.t_start.prefix(16)) } == ["2026-04-09T09:00", "2026-04-09T09:00", "2026-04-09T09:00"])
}

// 直接读到的文字是准的，只差一个字也是两个聊天、两条消息。
@Test func weChatTrustsTextItReadsDirectly() throws {
  let reader = collector()
  let now = try local("2026-04-08T14:33:00")
  let notices = ["样品 A001 已经到前台，请本周五之前来领取", "样品 A002 已经到前台，请本周五之前来领取"]
  let records = ["产品一组", "产品二组"].flatMap { reader.records(view($0, ["@14:31"] + notices, from: 0), now: now, method: "ax") }
  #expect(records.map(\.context?.chat) == ["产品一组", "产品一组", "产品二组", "产品二组"])
  #expect(records.map(\.body) == notices + notices)
}

// 翻到上周的内容，里面恰好也有一句今天说过的常用句：不能整屏跟着记成今天。
@Test func weChatCommonPhraseInOldMessagesDoesNotDateThemToday() throws {
  let reader = collector()
  let now = try local("2026-04-08T14:33:00")
  _ = reader.records(view("示例同事", ["@14:31", "送货单改好了", ">收到谢谢", "下午记得签收"]), now: now)
  let old = reader.records(view("示例同事", ["旧合同先留着", ">好的", "报价下周再定", ">收到谢谢", "周末愉快"]), now: now.addingTimeInterval(8))
  #expect(old.isEmpty)
}
