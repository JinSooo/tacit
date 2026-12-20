import CoreGraphics

/// Sample the screenshot in the same top-left, window-point coordinates as OCR.
struct WeChatOCRBackground {
  private let raster: CGContext
  private let rgb: UnsafePointer<UInt8>

  // Sample through the text and one to three points above and below it, where
  // a text bubble still has padding. Extra samples there avoid penalizing dense glyphs.
  private static let padding = 3.0
  private static let innerPadding = 1.0
  private static let columns = 9
  // Allow about 4% per RGB channel for rasterization. A majority of the
  // samples must share one color, leaving room for glyphs and bubble edges.
  private static let colorTolerance = 10
  // The window, labels and incoming bubbles have neutral backgrounds in both
  // appearances. Outgoing bubbles and the selected row use shades of green.
  private static let neutralChroma = 16
  private static let greenOverRed = 18
  private static let greenOverBlue = 8

  init?(image: CGImage, width: Double, height: Double) {
    guard width >= 1, height >= 1,
          let raster = CGContext(data: nil, width: Int(width), height: Int(height), bitsPerComponent: 8,
                                 bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                 bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
          let bytes = raster.data else { return nil }
    raster.interpolationQuality = .none
    raster.draw(image, in: CGRect(x: 0, y: 0, width: raster.width, height: raster.height))
    self.raster = raster
    self.rgb = UnsafePointer(bytes.assumingMemoryBound(to: UInt8.self))
  }

  func isImageText(_ line: OCRLine) -> Bool {
    backgroundColor(of: line) == nil
  }

  func hasGreenBackground(_ line: OCRLine) -> Bool {
    backgroundColor(of: line)?.isGreen == true
  }

  private func backgroundColor(of line: OCRLine) -> Color? {
    let box = CGRect(x: line.minX, y: line.y, width: line.maxX - line.minX, height: line.height)
      .intersection(CGRect(x: 0, y: 0, width: raster.width, height: raster.height))
    guard !box.isEmpty else { return nil }
    let rows = [box.minY - Self.padding, box.minY - Self.innerPadding, box.minY + box.height / 4,
                box.midY, box.maxY - box.height / 4, box.maxY + Self.innerPadding, box.maxY + Self.padding]
    let samples = rows.filter { $0 >= 0 && $0 < Double(raster.height) }.flatMap { y in
      (0..<Self.columns).map { column in
        color(x: box.minX + box.width * (Double(column) + 0.5) / Double(Self.columns), y: y)
      }
    }
    return samples.first { candidate in
      guard candidate.isChatBackground else { return false }
      return samples.lazy.filter { candidate.distance(to: $0) <= Self.colorTolerance }.count > samples.count / 2
    }
  }

  /// Selected-row highlight, sampled in the gutter beside the timestamp.
  func isSelectedRow(x: Double, y: Double) -> Bool {
    guard x >= 0, x < Double(raster.width), y >= 0, y < Double(raster.height) else { return false }
    let pixel = color(x: x, y: y)
    // Keep the stronger highlight test used to distinguish selection from gray rows.
    return pixel.green > pixel.red + 55 && pixel.green > pixel.blue + 30
  }

  private func color(x: Double, y: Double) -> Color {
    let offset = Int(y) * raster.bytesPerRow + Int(x) * 4
    return Color(red: Int(rgb[offset]), green: Int(rgb[offset + 1]), blue: Int(rgb[offset + 2]))
  }

  private struct Color {
    let red: Int
    let green: Int
    let blue: Int

    var isChatBackground: Bool {
      max(red, green, blue) - min(red, green, blue) <= neutralChroma || isGreen
    }

    var isGreen: Bool {
      green >= red + greenOverRed && green >= blue + greenOverBlue
    }

    func distance(to other: Color) -> Int {
      max(abs(red - other.red), abs(green - other.green), abs(blue - other.blue))
    }
  }
}
