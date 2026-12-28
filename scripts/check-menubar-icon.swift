import AppKit

func fail(_ message: String) -> Never { fputs(message + "\n", stderr); exit(1) }

/// Label the connected components of an alpha mask, including the exterior.
func regions(_ image: NSBitmapImageRep, filled: Bool) -> [Int] {
  let w = image.pixelsWide, h = image.pixelsHigh
  var labels = [Int](repeating: 0, count: w * h), count = 0
  func on(_ x: Int, _ y: Int) -> Bool { ((image.colorAt(x: x, y: y)?.alphaComponent ?? 0) >= 0.5) == filled }
  for start in 0..<(w * h) where labels[start] == 0 && on(start % w, start / w) {
    count += 1
    var stack = [start]; labels[start] = count
    while let i = stack.popLast() {
      let x = i % w, y = i / w
      for (nx, ny) in [(x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)] where nx >= 0 && ny >= 0 && nx < w && ny < h {
        let j = ny * w + nx
        if labels[j] == 0 && on(nx, ny) { labels[j] = count; stack.append(j) }
      }
    }
  }
  return labels
}

func check(_ file: URL, size: Int, strokes: Int) {
  let name = file.lastPathComponent + " \(size)px"
  guard let data = try? Data(contentsOf: file), let image = NSBitmapImageRep(data: data),
        image.pixelsWide == size, image.pixelsHigh == size else { fail("图标缺失或尺寸不对 \(name)") }
  let ink = regions(image, filled: true).max()!
  let blank = regions(image, filled: false)
  guard ink == strokes else { fail("\(name) 应有 \(strokes) 块笔画，实际 \(ink) 块") }
  // The gap must still reach the inner bowl even with a pause or warning glyph at the center.
  let inner = size * (size * 2 / 3) + size / 2
  guard blank[0] != 0, blank[inner] == blank[0] else { fail("\(name) 底部开口被糊住了") }
  let cuts = Set(blank).subtracting([0, blank[0]])
  guard cuts.count == 3 else { fail("\(name) 应有 3 道独立的镂空声纹，实际 \(cuts.count) 道") }
}

let root = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "assets/icons/generated/menubar")
for (name, strokes) in [("recording", 1), ("paused", 3), ("warning", 3)] {
  for size in [18, 36, 54] {
    check(root.appendingPathComponent("\(name)-\(size).png"), size: size, strokes: strokes)
  }
}
let res = root.deletingLastPathComponent().appendingPathComponent("android/res")
for (density, size) in [("mdpi", 24), ("hdpi", 36), ("xhdpi", 48), ("xxhdpi", 72), ("xxxhdpi", 96)] {
  check(res.appendingPathComponent("drawable-\(density)/ic_stat_tacit.png"), size: size, strokes: 1)
}
print("Mac 菜单栏 3 种状态 × 3 个尺寸、Android 通知 5 档密度的声纹和开口通过像素检查。")
