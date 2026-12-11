import AppKit
import CollectorCore
import Foundation
import Testing
@testable import Collector

@Test func weChatWaitsForTheDayBeforeRememberingAnOldMessage() throws {
  let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
  let calendar = Calendar.current
  let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9)))
  func read(_ separator: String, at time: Date) throws -> [Record] {
    let lines = [
      OCRLine("示例同事", minX: 305, maxX: 365, y: 18, height: 18),
      OCRLine(separator, minX: 630, maxX: 710, y: 65, height: 15),
      OCRLine("样品已送达", minX: 371, maxX: 470, y: 100, height: 15),
      OCRLine("08:20", minX: 650, maxX: 690, y: 160, height: 15),
      OCRLine("上午碰面", minX: 371, maxX: 460, y: 200, height: 15),
    ]
    let view = try #require(WeChatLayout.parse(lines, width: 1053, height: 770))
    return collector.records(view, now: time)
  }
  #expect(try read("16:40", at: now).map(\.body) == ["上午碰面"])
  #expect(try read("16:40", at: now.addingTimeInterval(9 * 3600)).isEmpty)
  let recovered = try read("Yesterday 16:40", at: now)
  let yesterday = try #require(WeChatLayout.resolve("Yesterday 16:40", now: now))
  #expect(recovered.map(\.t_start) == [LocalTime.iso(yesterday)])
  #expect(try read("Yesterday 16:40", at: now).isEmpty)
}

@Test func weChatForwardsACorrectedGroupNameOnceForTheSameMessage() throws {
  let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
  let now = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9)))
  let lines = [
    OCRLine("合成海乌（3）", minX: 305, maxX: 410, y: 18, height: 18),
    OCRLine("08:20", minX: 650, maxX: 690, y: 90, height: 15),
    OCRLine("样品已送达", minX: 885, maxX: 967, y: 165, height: 15),
  ]
  var view = try #require(WeChatLayout.parse(lines, width: 1053, height: 770))
  #expect(collector.records(view, now: now).first?.context?.chat == "合成海乌")
  view.chat = "合成海岛"
  view.sidebarName = true
  let corrected = try #require(collector.records(view, now: now).first)
  #expect(corrected.context?.chat == "合成海岛")
  #expect(corrected.context?.extra?["chat_name_source"] == .string("selected_row"))
  #expect(collector.records(view, now: now).isEmpty)
}

private let longMessage = "请把纸月亮号停到玻璃码头旁边，等彩虹灯点亮以后再把蓝色信封放进木箱里面。"
private let firstOCRVariant = "请把纸月亮号停到坡璃码头旁边，等彩虹灯点亮以后再把篮色信封放进木箱里面。"
private let secondOCRVariant = "请把纸月亮号停到玻璃码头旁边，等彩虹灯点亭以后再把蓝色信封放进木相里面。"

private func readWeChatBubbles(_ texts: [String], separator: String = "08:59", chat: String = "虚构星港",
                               fromMe: Bool = true) throws -> WeChatView {
  let header = OCRLine(chat, minX: 305, maxX: 365, y: 18, height: 18)
  let time = OCRLine(separator, minX: 630, maxX: 690, y: 65, height: 15)
  let bubbles = texts.enumerated().map { index, text in
    OCRLine(text, minX: fromMe ? 645 : 371, maxX: fromMe ? 967 : 720, y: 125 + CGFloat(index * 75), height: 15)
  }
  return try #require(WeChatLayout.parse([header, time] + bubbles, width: 1053, height: 770))
}

@Test func weChatLongOCRVariantsAreRecordedOnlyOnce() throws {
  let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
  let now = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9)))
  let bodies = try [longMessage, firstOCRVariant, secondOCRVariant].enumerated().flatMap { index, text in
    collector.records(try readWeChatBubbles([text]), now: now.addingTimeInterval(Double(index * 8))).map(\.body)
  }
  #expect(bodies == [longMessage])
}

@Test(arguments: ["金额为+¥5.5。", "金额为+¥6.50。", "金额为+¥5.60。"])
func weChatLongOCRKeepsDifferentMeaning(_ suffix: String) throws {
  let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
  let now = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9)))
  let original = longMessage + "金额为+¥5.50。"
  let changed = longMessage + suffix
  let first = collector.records(try readWeChatBubbles([original]), now: now)
  let second = collector.records(try readWeChatBubbles([changed]), now: now.addingTimeInterval(8))
  #expect((first + second).map(\.body) == [original, changed])
  #expect(first.first?.source_ref != second.first?.source_ref)
}

/// 只差标点、正负号或货币符号的读数仍是同一条：识字常读丢这些符号，指纹本来就不含它们（2026-11-10）。
@Test(arguments: ["金额为−¥5.50。", "金额为+$5.50。", "金额为+¥5.50？", "金额为+¥55.0。"])
func weChatLongOCRPunctuationNoiseStaysOneMessage(_ suffix: String) throws {
  let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
  let now = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9)))
  let original = longMessage + "金额为+¥5.50。"
  let first = collector.records(try readWeChatBubbles([original]), now: now)
  let second = collector.records(try readWeChatBubbles([longMessage + suffix]), now: now.addingTimeInterval(8))
  #expect(first.map(\.body) == [original])
  #expect(second.isEmpty)
}

@Test func weChatLongOCRKeepsANearbyNewBubbleInTheSameFrame() throws {
  let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
  let now = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9)))
  let earlier = try readWeChatBubbles([longMessage])
  #expect(collector.records(earlier, now: now).map(\.body) == [longMessage])
  // Previously suppressed OCR text can later appear as a separate bubble.
  let variant = try readWeChatBubbles([firstOCRVariant])
  #expect(collector.records(variant, now: now.addingTimeInterval(8)).isEmpty)
  let both = try readWeChatBubbles([longMessage, firstOCRVariant])
  #expect(collector.records(both, now: now.addingTimeInterval(16)).map(\.body) == [firstOCRVariant])
}

@Test func weChatLongOCRDoesNotMergeAcrossSpeakersChatsOrSeparators() throws {
  let now = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9, minute: 5)))
  let earliest = try readWeChatBubbles([longMessage])
  let laterReads = try [
    readWeChatBubbles([firstOCRVariant], fromMe: false),
    readWeChatBubbles([firstOCRVariant], chat: "虚构云篷"),
    readWeChatBubbles([longMessage], separator: "09:05"),
  ]
  for later in laterReads {
    let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
    let first = collector.records(earliest, now: now)
    let second = collector.records(later, now: now.addingTimeInterval(8))
    #expect(first.count + second.count == 2)
    #expect(first.first?.source_ref != second.first?.source_ref)
  }
}

@Test func weChatLongOCRRetainsLaterReadsAndAccessibilityText() throws {
  let now = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 4, day: 8, hour: 9)))
  let original = try readWeChatBubbles([longMessage])
  let variant = try readWeChatBubbles([firstOCRVariant])
  for (delay, method) in [(31.0, "ocr"), (8.0, "ax")] {
    let collector = WeChatCollector(device: "mac-synthetic", ocr: OCRReader(), send: { _ in })
    #expect(collector.records(original, now: now, method: method).map(\.body) == [longMessage])
    #expect(collector.records(variant, now: now.addingTimeInterval(delay), method: method).map(\.body) == [firstOCRVariant])
  }
}

@Test func weChatRecoversOnlyTheMissingOutgoingBubbleAtItsOwnTime() throws {
  let size = CGSize(width: 1000, height: 730)
  let canvas = try #require(CGContext(data: nil, width: 2000, height: 1460, bitsPerComponent: 8,
    bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  canvas.scaleBy(x: 2, y: 2)
  canvas.setFillColor(gray: 0.12, alpha: 1)
  canvas.fill(CGRect(origin: .zero, size: size))
  let bubble = CGRect(x: 876, y: 148, width: 52, height: 36)
  canvas.setFillColor(red: 0.22, green: 0.82, blue: 0.55, alpha: 1)
  canvas.fill(bubble)
  canvas.move(to: CGPoint(x: bubble.maxX - 1, y: bubble.midY - 5))
  canvas.addLine(to: CGPoint(x: bubble.maxX + 5, y: bubble.midY))
  canvas.addLine(to: CGPoint(x: bubble.maxX - 1, y: bubble.midY + 5))
  canvas.closePath()
  canvas.fillPath()
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(cgContext: canvas, flipped: false)
  ("收妥" as NSString).draw(at: CGPoint(x: 886, y: 155), withAttributes: [
    .font: NSFont.systemFont(ofSize: 15), .foregroundColor: NSColor.black])
  NSGraphicsContext.restoreGraphicsState()
  let image = try #require(canvas.makeImage())
  let firstPass = [
    OCRLine("示例同事", minX: 304, maxX: 370, y: 18, height: 16),
    OCRLine("14:22", minX: 628, maxX: 660, y: 500, height: 14),
    OCRLine("Send", minX: 951, maxX: 983, y: 690, height: 14),
  ]
  let full = WeChatShortBubbleOCR.supplement(firstPass, image: image, size: size)
  let view = try #require(WeChatLayout.parse(full, width: size.width, height: size.height,
                                            image: image, axChat: ("示例同事", false)))
  #expect(view.messages.map(\.text) == ["收妥"])
  #expect(view.messages.first?.fromMe == true)
  #expect(view.messages.first?.shownTime == "14:22")
  #expect(WeChatShortBubbleOCR.supplement(full, image: image, size: size) == full)
}
