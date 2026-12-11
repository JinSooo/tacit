import Foundation
import Testing
@testable import CollectorCore

@Suite struct WeChatForwardHintTests {
  private func batch(_ messages: [(sender: String, body: String)]) throws -> WeChatForwardBatch {
    let text = messages.enumerated().map { index, message in
      "·\(message.sender)\n2026年12月1日 10:\(String(format: "%02d", index))\n\(message.body)\n"
    }.joined(separator: "\n")
    return WeChatForwardBatch(try #require(WeChatForward.parse(text)))
  }

  private func reads(_ items: [(chat: String, text: String, fromMe: Bool)]) -> [WeChatRecentReads.Entry] {
    let store = WeChatRecentReads()
    for item in items { store.add(chat: item.chat, text: item.text, fromMe: item.fromMe) }
    return store.snapshot()
  }

  @Test func namesTheChatAndOwnerFromMatchingWindowReads() throws {
    let forwarded = try batch([("小松", "周六上午九点在北门集合"), ("小桥", "我带两箱矿泉水"), ("小松", "好的")])
    let seen = reads([("周末爬山群", "周六上午九点在北门集合！", true), ("周末爬山群", "我带两箱 矿泉水", false),
                      ("另一个群", "好的", false)])
    #expect(WeChatForwardHint(batch: forwarded, reads: seen) == WeChatForwardHint(chat: "周末爬山群", owner: "小松"))
  }

  @Test func shortRepliesTiesAndMixedEvidenceGiveNoGuess() throws {
    let short = try batch([("小松", "好的"), ("小桥", "收到")])
    #expect(WeChatForwardHint(batch: short, reads: reads([("周末爬山群", "好的", true), ("周末爬山群", "收到", false)]))
      == WeChatForwardHint())

    let tied = try batch([("小松", "周六上午九点在北门集合"), ("小桥", "我带两箱矿泉水")])
    let twoChats = reads([("周末爬山群", "周六上午九点在北门集合", false), ("家里", "我带两箱矿泉水", false)])
    #expect(WeChatForwardHint(batch: tied, reads: twoChats).chat == nil)

    // The same words read once as the user's and once as someone else's say nothing about who the user is.
    let echoed = reads([("周末爬山群", "周六上午九点在北门集合", true), ("周末爬山群", "周六上午九点在北门集合", false)])
    #expect(WeChatForwardHint(batch: tied, reads: echoed) == WeChatForwardHint(chat: "周末爬山群", owner: nil))

    let twoOwners = reads([("周末爬山群", "周六上午九点在北门集合", true), ("周末爬山群", "我带两箱矿泉水", true)])
    #expect(WeChatForwardHint(batch: tied, reads: twoOwners).owner == nil)
  }

  @Test func mediaPlaceholdersAndAnEmptyReaderAreIgnored() throws {
    let forwarded = try batch([("小松", "[Image] Weixin image_20261201.jpg"), ("小桥", "我带两箱矿泉水")])
    #expect(WeChatForwardHint(batch: forwarded, reads: []) == WeChatForwardHint())
    let seen = reads([("周末爬山群", "[Image] Weixin image_20261201.jpg", true)])
    #expect(WeChatForwardHint(batch: forwarded, reads: seen) == WeChatForwardHint())
  }

  @Test func recentReadsKeepOnlyTheNewestEntries() {
    let store = WeChatRecentReads(limit: 2)
    store.add(chat: "甲", text: "第一条消息内容", fromMe: false)
    store.add(chat: "乙", text: "！！", fromMe: false)
    store.add(chat: "丙", text: "第二条消息内容", fromMe: true)
    store.add(chat: "丁", text: "第三条消息内容", fromMe: false)
    #expect(store.snapshot().map(\.chat) == ["丙", "丁"])
    #expect(store.snapshot().first?.key == "第二条消息内容")
  }
}
