import SwiftUI

func words(_ zh: String, _ en: String) -> String {
  Bundle.main.preferredLocalizations.first?.hasPrefix("zh") == true ? zh : en
}

enum Paper {
  private static func tone(_ light: UInt32, _ dark: UInt32) -> Color {
    Color(uiColor: UIColor { style in
      let rgb = style.userInterfaceStyle == .dark ? dark : light
      return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                     blue: CGFloat(rgb & 255) / 255, alpha: 1)
    })
  }
  static let canvas = tone(0xfafafa, 0x111114)
  static let raised = tone(0xffffff, 0x1D1D21)
  static let ink = tone(0x121215, 0xf5f5f6)
  static let text = tone(0x38383E, 0xd4d4da)
  static let muted = tone(0x616169, 0xacacb5)
  static let accent = tone(0xb8350b, 0xff8c5d)
  static let onAccent = tone(0xffffff, 0x111114)
  static let searchMark = tone(0xffdaa8, 0x66371e)
  static let playback = tone(0xffece3, 0x41271f)
  static let warning = tone(0xb11b48, 0xff889f)
  static let title = Font.title2.weight(.semibold)
  static let quote = Font.system(.title3, design: .serif)
  static let body = Font.callout

  // iOS's serif falls back to sans for Chinese. The bundled subset is for
  // calendar labels and the fixed empty lines only, never for a transcript.
  static func pageType(_ style: Font.TextStyle, size: CGFloat) -> Font {
    if Bundle.main.preferredLocalizations.first?.hasPrefix("zh") == true {
      return .custom("TacitPage-Regular", size: size, relativeTo: style)
    }
    return .system(style, design: .serif, weight: style == .title ? .semibold : nil)
  }
}

extension MediaKind {
  var label: String {
    switch self {
    case .image: words("照片", "Photo")
    case .audio: words("音频", "Audio")
    case .video: words("视频", "Video")
    }
  }

  var symbol: String {
    switch self {
    case .image: "photo"
    case .audio: "waveform"
    case .video: "film"
    }
  }
}
