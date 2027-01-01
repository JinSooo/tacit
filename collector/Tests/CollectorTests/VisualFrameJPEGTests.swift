import AppKit
import CollectorCore
import CoreText
import CryptoKit
import Testing
@testable import Collector

private func syntheticFrameJPEG(progressive: Bool = false) throws -> Data {
  // Odd dimensions exercise padded edge blocks. Include small text, flat areas
  // and saturated color transitions in both the luma and chroma tables.
  let space = try #require(CGColorSpace(name: CGColorSpace.displayP3))
  let context = try #require(CGContext(data: nil, width: 509, height: 317, bitsPerComponent: 8,
    bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  context.setFillColor(red: 0.97, green: 0.96, blue: 0.95, alpha: 1)
  context.fill(CGRect(x: 0, y: 0, width: 509, height: 317))
  for row in 0..<13 {
    let y = 9 + row * 24
    context.setFillColor(red: row.isMultiple(of: 2) ? 0.2 : 0.9, green: 0.4, blue: 0.7, alpha: 1)
    context.fill(CGRect(x: 323, y: y, width: 11 + row * 12, height: 13))
    context.textPosition = CGPoint(x: 11, y: y)
    let label = NSAttributedString(string: "检验项目 \(row) · Sample #\(row * 37) · 0.78",
                                   attributes: [.font: NSFont.systemFont(ofSize: 13)])
    CTLineDraw(CTLineCreateWithAttributedString(label), context)
  }
  let bitmap = NSBitmapImageRep(cgImage: try #require(context.makeImage()))
  return try #require(bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.78, .progressive: progressive]))
}

private func renderedFramePixels(_ data: Data) throws -> Data {
  let preview = try #require(NSImage(data: data))
  let image = try #require(preview.cgImage(forProposedRect: nil, context: nil, hints: nil))
  try #require(image.width == 509 && image.height == 317)
  let space = try #require(CGColorSpace(name: CGColorSpace.sRGB))
  let context = try #require(CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
    bytesPerRow: 4 * image.width, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
  return Data(bytes: try #require(context.data), count: context.bytesPerRow * image.height)
}

@Test func visualFrameJPEGPreservesPixelsAndBothVaultGenerations() throws {
  let original = try syntheticFrameJPEG()
  let compact = VisualFrameJPEG.forStorage(original)
  #expect(compact.count < original.count)
  #expect(compact.starts(with: [0xff, 0xd8, 0xff])) // Mac backup reader's JPEG signature
  #expect(try renderedFramePixels(compact) == renderedFramePixels(original))

  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let vault = FrameVault(root: root, key: { key })
  let oldID = ULID.make(), newID = ULID.make()
  try vault.write(original, id: oldID)
  let oldFile = try Data(contentsOf: vault.file(oldID))
  try vault.write(compact, id: newID)
  let newFile = try Data(contentsOf: vault.file(newID))
  #expect(newFile.count < oldFile.count)
  #expect(!newFile.contains(compact))
  #expect(try Data(contentsOf: vault.file(oldID)) == oldFile)
  #expect(try vault.read(oldID, days: 30) == original)
  #expect(try vault.read(newID, days: 30) == compact)
}

@Test func visualFrameJPEGKeepsUnsupportedDamagedAndAlreadyCompactBytes() throws {
  let original = try syntheticFrameJPEG()
  let compact = VisualFrameJPEG.forStorage(original)
  var truncated = Data(original.dropLast(19))
  truncated.append(contentsOf: [0xff, 0xd9])
  let progressive = try syntheticFrameJPEG(progressive: true)
  for bytes in [compact, progressive, truncated, Data([0xff, 0xd8, 0xff, 0xc4, 0, 1, 0xff, 0xd9]), Data()] {
    #expect(VisualFrameJPEG.forStorage(bytes) == bytes)
  }
}
