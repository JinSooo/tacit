import AppKit

func fail(_ message: String) -> Never { fputs(message + "\n", stderr); exit(1) }

/// 数连通块：filled 为 true 数笔画，为 false 数空白。
func regions(_ image: NSBitmapImageRep, filled: Bool) -> Int {
  let w = image.pixelsWide, h = image.pixelsHigh
  var seen = [Bool](repeating: false, count: w * h), count = 0
  func on(_ x: Int, _ y: Int) -> Bool { ((image.colorAt(x: x, y: y)?.alphaComponent ?? 0) >= 0.5) == filled }
  for start in 0..<(w * h) where !seen[start] && on(start % w, start / w) {
    count += 1
    var stack = [start]; seen[start] = true
    while let i = stack.popLast() {
      let x = i % w, y = i / w
      for (nx, ny) in [(x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)] where nx >= 0 && ny >= 0 && nx < w && ny < h {
        let j = ny * w + nx
        if !seen[j] && on(nx, ny) { seen[j] = true; stack.append(j) }
      }
    }
  }
  return count
}

// 菜单栏圆相：笔画连成一笔、开口真的开着（圈里的空白和外面连通），暂停和缺权限在圈里各多两块。
let root = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "assets/icons/generated/menubar")
for (name, strokes) in [("recording", 1), ("paused", 3), ("warning", 3)] {
  for size in [18, 36, 54] {
    guard let data = try? Data(contentsOf: root.appendingPathComponent("\(name)-\(size).png")),
          let image = NSBitmapImageRep(data: data) else { fail("缺少菜单栏图标：\(name) \(size)px") }
    let ink = regions(image, filled: true), blank = regions(image, filled: false)
    guard ink == strokes else { fail("菜单栏 \(name) \(size)px 应有 \(strokes) 块笔画，实际 \(ink) 块") }
    guard blank == 1 else { fail("菜单栏 \(name) \(size)px 的圆相开口被糊住了（空白分成 \(blank) 块）") }
  }
}
print("Mac 菜单栏圆相图标：3 种状态 × 18 / 36 / 54px 像素回归通过。")
