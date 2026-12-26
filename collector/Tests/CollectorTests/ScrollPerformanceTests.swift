import Foundation
import AppKit
import SwiftUI
import Testing
@testable import Collector

/// 时间线滚动掉帧（2026-12-14 用户报告）：时间线页的外层视图收了一个闭包做的 `Binding`。
/// SwiftUI 无法比较这种 Binding，滚动时把整页判成“变了”，6 秒滚动重算整页 70 次、详细档的行 3000 多次。
/// 外层只存能比较的值，选中的日子直接从 store 读。
@MainActor @Test func timelinePageHoldsNoClosureBindingThatRebuildsItWhileScrolling() {
  let day = Calendar.current.startOfDay(for: .now)
  let content = ReviewDayContent(reading: ReviewDayReading(day: day), today: day, now: .now, refresh: 0)
  let children = Mirror(reflecting: content).children
  #expect(children.contains { $0.label == "reading" }, "反射读得到存储属性，下面的检查才有意义")
  let bindings = children.filter { String(describing: type(of: $0.value)).hasPrefix("Binding<") }.compactMap(\.label)
  #expect(bindings.isEmpty, "外层时间线收了 Binding：\(bindings)")
}

/// 同一次报告的第二个原因：内容从光标下滑过时，每一行进出悬停都带动画重画，滚动中连续掉帧。
/// 滚动期间悬停只熄不亮；触控板有开始和结束通知，老式滚轮只发滚动中的通知、安静一会儿算停下。
@MainActor @Test func hoverStaysOffWhileAScrollIsInProgress() async throws {
  let center = NotificationCenter()
  let live = LiveScroll(center: center)
  let scroll = NSScrollView()
  var lit = false
  let hovering = Binding(get: { lit }, set: { lit = $0 })
  func hover(_ inside: Bool) { Motion.hover(inside, enabled: true, hovering: hovering, scrolling: live.active) }

  hover(true)
  #expect(lit, "没在滚动时照常点亮")
  center.post(name: NSScrollView.willStartLiveScrollNotification, object: scroll)
  hover(false)
  #expect(!lit, "滚动中离开的行熄灭")
  center.post(name: NSScrollView.didLiveScrollNotification, object: scroll)
  hover(true)
  #expect(!lit, "触控板滚动中滑进来的行不点亮")
  center.post(name: NSScrollView.didEndLiveScrollNotification, object: scroll)
  hover(true)
  #expect(lit, "停下后照常点亮")

  hover(false)
  center.post(name: NSScrollView.didLiveScrollNotification, object: scroll)
  hover(true)
  #expect(!lit, "老式滚轮滚动中不点亮")
  // 安静 150 毫秒算停下；测试机忙时多等一会儿。
  let deadline = ContinuousClock.now + .seconds(5)
  while live.active, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(50)) }
  hover(true)
  #expect(lit, "滚轮安静一会儿后照常点亮")
}

@MainActor @Test func scrollExpiryUsesTheLastEventEvenWithoutAMainActorTurn() {
  var instant = ContinuousClock.now
  let center = NotificationCenter()
  let live = LiveScroll(center: center, now: { instant })
  let scroll = NSScrollView()
  center.post(name: NSScrollView.willStartLiveScrollNotification, object: scroll)
  instant += .milliseconds(999)
  #expect(live.active)
  // The view was replaced without an end notification.
  instant += .milliseconds(1)
  #expect(!live.active)
  for _ in 0..<10 {
    center.post(name: NSScrollView.didLiveScrollNotification, object: scroll)
    instant += .milliseconds(149)
    #expect(live.active)
  }
  instant += .milliseconds(1)
  #expect(!live.active)
}

/// 谈话原文也会在滚动时掉帧：光标停在哪一句原来记在整场共用的播放对象里，每一句都读它，
/// 光标换一句，铺开的几十句全部重算（420 句的谈话滚 6 秒重算约 6500 次）。现在每句自己记（TurnHover）。
@MainActor @Test func transcriptHoverIsNotSharedAcrossTurns() {
  let children = Mirror(reflecting: ConversationPartPlayback()).children.compactMap(\.label)
  #expect(children.contains { $0.contains("available") }, "反射读得到存储属性，下面的检查才有意义")
  #expect(!children.contains { $0.lowercased().contains("hover") }, "播放对象又记了整场共用的悬停：\(children)")
}
