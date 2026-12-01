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
  let view = try #require(WeChatLayout.parse(full, width: size.width, height: size.height))
  #expect(view.messages.map(\.text) == ["收妥"])
  #expect(view.messages.first?.fromMe == true)
  #expect(view.messages.first?.shownTime == "14:22")
  #expect(WeChatShortBubbleOCR.supplement(full, image: image, size: size) == full)
}
