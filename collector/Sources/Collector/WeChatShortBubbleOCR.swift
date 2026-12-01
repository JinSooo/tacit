import CollectorCore
import CoreGraphics
import Vision

/// 全窗口识字有时漏掉自己发的短回复。只补读位置和底色都符合的单行气泡。
enum WeChatShortBubbleOCR {
  static func supplement(_ lines: [OCRLine], image: CGImage, size: CGSize) -> [OCRLine] {
    let width = Int(size.width), height = Int(size.height)
    let stripWidth = 200
    guard width > stripWidth, height > 45 else { return lines }
    let sx = CGFloat(image.width) / size.width, sy = CGFloat(image.height) / size.height
    let originX = width - stripWidth
    let strip = CGRect(x: CGFloat(originX) * sx, y: 0, width: CGFloat(stripWidth) * sx, height: CGFloat(image.height))
    guard let sample = image.cropping(to: strip),
          let raster = CGContext(data: nil, width: stripWidth, height: height, bitsPerComponent: 8, bytesPerRow: stripWidth * 4,
                                 space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
          let rgb = raster.data?.assumingMemoryBound(to: UInt8.self) else { return lines }
    raster.draw(sample, in: CGRect(x: 0, y: 0, width: stripWidth, height: height))
    func green(_ x: Int, _ y: Int) -> Bool {
      let i = (y * stripWidth + x) * 4, g = Int(rgb[i + 1])
      return g >= 110 && g > Int(rgb[i]) + 55 && g > Int(rgb[i + 2]) + 25
    }

    // 扫气泡右侧内边距（文字和头像之间），在顶部的空白处量出左右边缘。
    let edge = stripWidth - 82
    var result = lines, y = 45
    while y < height {
      guard green(edge, y) else { y += 1; continue }
      let top = y
      while y < height && green(edge, y) { y += 1 }
      guard (24...48).contains(y - top) else { continue }
      let row = top + 4
      var left = edge, right = edge
      while left > 0 && green(left - 1, row) { left -= 1 }
      while right + 1 < stripWidth && green(right + 1, row) { right += 1 }
      guard left > 0, (65...80).contains(stripWidth - right), (24...120).contains(right - left) else { continue }
      // 自己发的文字气泡右侧中间有尖角；同色的矩形图片或控件不参与补读。
      let tip = right + 2
      guard !green(tip, row), !green(tip, y - 5),
            ((top + y) / 2 - 2...(top + y) / 2 + 2).contains(where: { green(tip, $0) }) else { continue }
      let bubble = CGRect(x: originX + left - 3, y: top - 2, width: right - left + 7, height: y - top + 4)
      guard !lines.contains(where: { bubble.intersects(CGRect(x: $0.minX, y: $0.y, width: $0.maxX - $0.minX, height: $0.height)) }) else { continue }
      let pixels = CGRect(x: bubble.minX * sx, y: bubble.minY * sy, width: bubble.width * sx, height: bubble.height * sy).integral
      guard let crop = image.cropping(to: pixels) else { continue }
      let request = VNRecognizeTextRequest()
      request.recognitionLevel = .accurate
      request.recognitionLanguages = ["zh-Hans", "en-US"]
      request.usesLanguageCorrection = true
      guard (try? VNImageRequestHandler(cgImage: crop).perform([request])) != nil,
            let observations = request.results, observations.count == 1, let observation = observations.first,
            let candidate = observation.topCandidates(1).first, candidate.confidence >= 0.3 else { continue }
      let box = observation.boundingBox
      result.append(OCRLine(candidate.string,
                            minX: (pixels.minX + box.minX * pixels.width) / sx,
                            maxX: (pixels.minX + box.maxX * pixels.width) / sx,
                            y: (pixels.minY + (1 - box.maxY) * pixels.height) / sy,
                            height: box.height * pixels.height / sy))
    }
    return result
  }
}
