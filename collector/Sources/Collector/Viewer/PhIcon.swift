import AppKit
import CoreText
import SwiftUI
import CollectorCore

/// Phosphor 图标字体（MIT，随 app 放在 Resources/Phosphor）。笔画用 Regular，原来用实心符号的地方用 Fill。
enum Phosphor {
  static let regular = "Phosphor"
  static let fill = "Phosphor-Fill"

  /// 启动时注册到本进程；失败只记日志，图标位置会空着。
  static func register() {
    guard let dir = Bundle.main.resourceURL?.appendingPathComponent("Phosphor") else { return }
    for file in ["Phosphor.ttf", "Phosphor-Fill.ttf"] {
      let url = dir.appendingPathComponent(file)
      var error: Unmanaged<CFError>?
      if !CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error) {
        let e = error?.takeRetainedValue()
        // 重复注册（同一进程再调一次）不算失败。
        if let e, CFErrorGetCode(e) == CTFontManagerError.alreadyRegistered.rawValue { continue }
        NSLog("tacit: 注册图标字体失败 \(url.path)：\(e.map { String(describing: $0) } ?? "未知错误")")
      }
    }
  }
}

extension Phosphor {
  private static var cache: [String: NSImage] = [:]

  /// size × size 的模板图，墨迹在方框里居中。按名字、字重、尺寸缓存；只在主线程调用。
  static func image(_ name: String, fill: Bool = false, size: CGFloat) -> NSImage {
    let key = "\(name)|\(fill)|\(size)"
    if let hit = cache[key] { return hit }
    let font = CTFontCreateWithName((fill ? Phosphor.fill : Phosphor.regular) as CFString, size, nil)
    let path = PhosphorGlyphs.path(name, font: font)
    let image = NSImage(size: NSSize(width: size, height: size), flipped: false) { _ in
      guard let path, let cg = NSGraphicsContext.current?.cgContext else { return true }
      cg.addPath(path); cg.setFillColor(.black); cg.fillPath()
      return true
    }
    image.isTemplate = true
    cache[key] = image
    return image
  }
}

/// 单个 Phosphor 图标。用 `.foregroundStyle` 上色，尺寸只认 `size`（外层 `.font` 不影响它）。
/// 画成墨迹居中的模板图，在任何容器里都按方框居中，不依赖字体行高。和文字按基线对齐时，
/// 基线以字形本身为准，透明外框只负责对齐。
/// 工具栏按钮里图标偏上（2026-11-10 用户报告）的根因不在这里，而是构建记错了 SDK 版本，见 swift.sh。
/// 图标对辅助功能隐藏，名字由外层按钮的 `.accessibilityLabel` 或 Label 的文字提供。
/// 只有图标的 `Menu` 例外：里面全是隐藏内容时整个菜单对旁白消失，名字要写在图标上（`label`）。
struct PhIcon: View {
  let name: String
  var fill = false
  var size: CGFloat = 13
  var label: String?

  init(_ name: String, fill: Bool = false, size: CGFloat = 13, label: String? = nil) {
    self.name = name
    self.fill = fill
    self.size = size
    self.label = label
  }

  var body: some View {
    let box: CGFloat = size == Self.toolbar ? 24 : size == 12 ? 16 : size
    Image(nsImage: Phosphor.image(name, fill: fill, size: size))
      .renderingMode(.template)
      .frame(width: box, height: box)
      .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + size * 0.4375 }
      .alignmentGuide(.lastTextBaseline) { $0[VerticalAlignment.center] + size * 0.4375 }
      .accessibilityLabel(label ?? "")
      .accessibilityHidden(label == nil)
  }
}

/// 工具栏按钮里图标的统一尺寸，和系统工具栏符号看起来一样大。
extension PhIcon {
  static let toolbar: CGFloat = 18
}

struct PrivateRecordIcon: View {
  @Environment(\.readingScale) private var readingScale
  var body: some View {
    PhIcon("lock", size: TextSize.scaled(12, readingScale), label: L10n.privateRecordStatus)
      .foregroundStyle(Palette.muted).help(L10n.privateRecordHelp)
  }
}
