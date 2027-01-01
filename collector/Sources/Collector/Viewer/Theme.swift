import AppKit
import SwiftUI
import CollectorCore

/// 圆角三级，嵌套时内层 = 外层 − 间距。
enum Radius {
  static let control: CGFloat = 8
  static let group: CGFloat = 12
  static let floating: CGFloat = 14
}

enum SourceInfo {
  private static let names: [String: String] = [
    "mac.audio": "对话", "windows.audio": "对话", "mac.screen": "屏幕", "windows.screen": "屏幕", "mac.app": "应用", "mac.clipboard": "剪贴板",
    "mac.file": "文件", "mac.calendar": "日历", "mac.shell": "终端", "mac.git": "Git",
    "mac.browser": "浏览器", "windows.browser": "浏览器", "android.audio": "手机录音", "watch.audio": "手表录音",
    "android.notification": "手机聊天", "android.usage": "手机应用", "manual.note": "补写",
    "manual.correction": "修正", "manual.agent": "AI 补写", "manual.media": "导入的媒体",
  ]
  private static let englishNames = [
    "mac.audio": "Conversation", "windows.audio": "Conversation", "mac.screen": "Screen", "windows.screen": "Screen", "mac.app": "App", "mac.clipboard": "Clipboard",
    "mac.file": "File", "mac.calendar": "Calendar", "mac.shell": "Terminal", "mac.git": "Git",
    "mac.browser": "Browser", "windows.browser": "Browser", "android.audio": "Phone recording", "watch.audio": "Apple Watch recording", "android.notification": "Phone chats",
    "android.usage": "Phone apps", "manual.note": "Note", "manual.correction": "Correction", "manual.agent": "AI note",
    "manual.media": "Imported media",
  ]
  static let order = ["mac.screen", "windows.screen", "mac.browser", "windows.browser"] + AgentTools.sessionSources + [
                      "mac.shell", "mac.git"] + AudioSource.sources + ["mac.calendar"] + WeChatSource.sources + [
                      "android.notification", "android.usage", "mac.clipboard", "mac.file", "manual.note", "manual.agent", "manual.media"]
  static func name(_ source: String, catalog: [DataSourceStatus] = []) -> String {
    if let tool = AgentTools.session(source: source) { return tool.label }
    if WeChatSource.contains(source) { return L10n.text(zh: "微信", en: "WeChat") }
    if let name = names[source] { return L10n.text(zh: name, en: englishNames[source] ?? name) }
    if let id = DataSourceCatalog.extensionID(for: source) {
      if let title = catalog.first(where: { $0.id == id })?.title.trimmingCharacters(in: .whitespacesAndNewlines),
         !title.isEmpty, title != source { return title }
      return id
    }
    return L10n.text(zh: "其他来源", en: "Other sources")
  }
  /// 筛选里的来源和显示名。Mac 和 Windows 都有同一种来源时才写是哪一种电脑。
  static func searchSources(_ sources: [String], catalog: [DataSourceStatus] = []) -> [(source: String, name: String)] {
    let all = Set(sources)
    return all.map { source in
      let platform = source.hasPrefix("mac.") ? "Mac" : source.hasPrefix("windows.") ? "Windows" : nil
      let desktopAudio = source == "mac.audio" || source == "windows.audio"
      let label = desktopAudio ? L10n.text(zh: "录音", en: "Recording") : name(source, catalog: catalog)
      let kind = source.drop { $0 != "." }
      guard let platform, all.contains((platform == "Mac" ? "windows" : "mac") + kind) else { return (source, label) }
      return (source, [label, platform].joined(separator: L10n.comma))
    }
    .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
  }

  /// Phosphor 图标名（见 PhosphorGlyphs）。
  static func symbol(_ s: String) -> String {
    if let tool = AgentTools.session(source: s) { return tool.symbol }
    if WeChatSource.contains(s) { return "chats-circle" }
    switch s {
    case "mac.screen", "windows.screen", "mac.app": return "app-window"
    case "mac.browser", "windows.browser": return "globe"
    case "mac.shell": return "terminal-window"
    case "mac.git": return "git-branch"
    case "mac.clipboard": return "clipboard-text"
    case "mac.file": return "file-arrow-down"
    case "manual.media": return "file"
    case "mac.calendar": return "calendar-blank"
    case "mac.audio", "windows.audio", "watch.audio": return "microphone"
    case "android.audio": return "device-mobile-speaker"
    case "android.notification": return "chat-circle-dots"
    case "android.usage": return "device-mobile"
    case "manual.note", "manual.agent": return "pencil-simple-line"
    case "manual.correction": return "note-pencil"
    default: return "circle-dashed"
    }
  }
  static var factLabels: [(kind: String, label: String)] {
    [
      ("next", L10n.text(zh: "下一步", en: "Next steps")),
      ("open", L10n.text(zh: "未决", en: "Open questions")),
      ("decision", L10n.text(zh: "已定", en: "Decisions")),
      ("inference", L10n.text(zh: "推测", en: "Inferences")),
      ("rejected", L10n.text(zh: "否决", en: "Rejected")),
    ]
  }
}

/// 记录里的 app 是 bundle id 时取真实应用图标，取不到再退回来源符号。
@MainActor enum AppIcons {
  private static var cache: [String: NSImage?] = [:]
  static func icon(_ bundle: String?) -> NSImage? {
    guard let bundle, bundle.contains(".") else { return nil }
    if let hit = cache[bundle] { return hit }
    let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle)
      ?? SourceApplication.substitutes[bundle].flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }
    let image = url.map { NSWorkspace.shared.icon(forFile: $0.path) }
    cache[bundle] = image
    return image
  }
  private static var names: [String: String?] = [:]
  static func name(_ bundle: String?) -> String? {
    guard let bundle else { return nil }
    if let hit = names[bundle] { return hit }
    let name = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first?.localizedName
      // 不在运行时按系统语言读应用的 InfoPlist.strings，见 AppNames。
      ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle).map { AppNames.systemLanguageName($0) }
    names[bundle] = name
    return name
  }
}

struct SourceGlyph: View {
  let source: String
  var app: String? = nil
  var size: CGFloat = 22
  var symbol: String? = nil
  var readingScale: CGFloat = 1

  init(source: String, app: String? = nil, size: CGFloat = 22, symbol: String? = nil, readingScale: CGFloat = 1) {
    self.source = source; self.app = app; self.size = size; self.symbol = symbol
    self.readingScale = readingScale
  }

  init(record: HistoryRecord, size: CGFloat = 22, readingScale: CGFloat = 1) {
    self.init(source: record.source, app: record.contextText("app"), size: size, readingScale: readingScale)
  }

  var body: some View {
    let identity = TimelineSourceIdentity(source: source, app: app)
    let glyphSize = TextSize.scaled(size, readingScale)
    if let image = identity.nativeBundles.lazy.compactMap(AppIcons.icon).first {
      let bleed = TextSize.scaled(2, readingScale)
      Image(nsImage: image).resizable().interpolation(.high)
        .frame(width: glyphSize + 2 * bleed, height: glyphSize + 2 * bleed).padding(-bleed)
    } else {
      // 没有应用图标时画无框来源图标（SourceMark.swift）。
      SourceMark(glyph: SourceMarks.glyph(source: source, symbol: symbol ?? identity.symbol), size: glyphSize)
    }
  }
}

extension Font {
  /// 叙述性文字用宋体：系统 serif 设计对中文标点的回退会留出大空隙，宋体自带的标点宽度正确。
  static func serif(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    AppLanguage.current == .zh ? .custom("Songti SC", size: size).weight(weight)
      : .system(size: size, weight: weight, design: .serif)
  }
  static func clock(_ size: CGFloat) -> Font {
    .system(size: size, weight: .medium).monospacedDigit()
  }
  static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font { .system(size: size, weight: weight, design: .monospaced) }
}

/// 透出窗口后面内容的系统材质（和以前系统侧栏一样）。铺在主窗口最底层：各页面自带不透明底色，
/// 只有侧栏下面会透出来；macOS 26 的玻璃侧栏只折射窗口自己的内容，没有这一层就看不到后面的 App。
struct BehindWindowMaterial: NSViewRepresentable {
  @AppStorage(ViewerAppearance.preferenceKey) private var appearance = ViewerAppearance.system
  var material: NSVisualEffectView.Material = .sidebar
  func makeNSView(context: Context) -> NSVisualEffectView {
    let v = NSVisualEffectView()
    v.material = material
    v.blendingMode = .behindWindow
    v.state = .followsWindowActiveState
    return v
  }
  func updateNSView(_ v: NSVisualEffectView, context: Context) {
    v.material = material
    // Returning to System must clear AppKit's own override, too.
    guard let window = v.window, window.appearance?.name != appearance.windowAppearance?.name else { return }
    window.appearance = appearance.windowAppearance
  }
}

extension View {
  /// The border is drawn inside the field so focus never moves the insertion point.
  func readingField(focused: Bool) -> some View {
    modifier(ReadingField(focused: focused))
  }

  /// 内容区分组：纸面底色 + 发丝线，悬停只换底色。
  func card(_ radius: CGFloat = Radius.group, hover: Bool = false) -> some View {
    modifier(CardModifier(radius: radius, hover: hover))
  }

  /// 和设置页的分组同一种底色。
  func settingsGroup() -> some View {
    background(Palette.fill).clipShape(.rect(cornerRadius: Radius.group))
  }

  /// 分块的小标题：比正文小一级、加粗、淡色，靠上面的留白和下面的内容分开，不画线。
  func sectionTitle(readingScale: CGFloat = 1) -> some View {
    font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .semibold)).foregroundStyle(Palette.muted)
  }
}

private struct ReadingField: ViewModifier {
  let focused: Bool
  @Environment(\.viewerAccent) private var accent
  @Environment(\.colorSchemeContrast) private var contrast

  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
    content
      .background(focused ? Palette.paperRaised : Palette.fill, in: shape)
      .overlay {
        shape.strokeBorder(focused ? accent.opacity(contrast == .increased ? 1 : 0.74) : Palette.hairline,
                           lineWidth: focused && contrast == .increased ? 2 : 1)
          .allowsHitTesting(false).accessibilityHidden(true)
      }
  }
}

/// 选中比悬停多一道内轮廓。鼠标和键盘都不改变文字的位置或行高。
struct ReadingRowBackground: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.viewerAccentContainer) private var selection
  @Environment(\.colorSchemeContrast) private var contrast
  let selected: Bool
  let hovering: Bool

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
    shape.fill(selected ? selection : hovering ? Palette.fill.opacity(0.76) : .clear)
      .overlay {
        if selected {
          shape.strokeBorder(accent.opacity(contrast == .increased ? 1 : 0.46), lineWidth: 1)
        }
      }
      .accessibilityHidden(true).allowsHitTesting(false)
  }
}

struct CardModifier: ViewModifier {
  let radius: CGFloat
  let hover: Bool
  @State private var hovering = false
  /// 页面是平的：分组只有底色和发丝线，悬停只换底色，不抬起、不放大。
  func body(content: Content) -> some View {
    content
      .background(hover && hovering ? Palette.fill : Palette.paperRaised, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Palette.hairline, lineWidth: 1))
      .hoverState($hovering, enabled: hover)
  }
}

/// 项目小标签：文件夹图标 + 名字。还没确认的项目用虚线文件夹（和待确认里"新项目"同一个图标）。
struct ProjectTag: View {
  @Environment(\.readingScale) private var readingScale
  let name: String
  var unconfirmed = false
  @ObservedObject private var language = LanguageStore.shared
  var body: some View {
    let size = TextSize.scaled(TextSize.meta, readingScale)
    HStack(spacing: 4) {
      PhIcon(unconfirmed ? "folder-dashed" : "folder", size: size,
             label: unconfirmed ? L10n.unconfirmedProjectStatus : nil)
      Text(name).lineLimit(1)
    }
    .font(.system(size: size, weight: .medium))
    .foregroundStyle(Palette.muted)
    .help(unconfirmed
      ? L10n.text(zh: "项目 \(name)，还没确认", en: "Project \(name), not yet confirmed", lang: language.resolved)
      : L10n.text(zh: "项目 \(name)", en: "Project \(name)", lang: language.resolved))
  }
}

/// 主按钮使用当前强调色。系统的 borderedProminent 在这里不跟随 .tint。
struct AccentButtonStyle: ButtonStyle {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.isEnabled) private var enabled
  @Environment(\.accessibilityReduceMotion) private var reduced

  func makeBody(configuration: Configuration) -> some View {
    let pressed = configuration.isPressed
    let compress = pressed && enabled && !reduced && configuration.role == nil && !Motion.keyboardInput
    configuration.label
      .font(.system(size: TextSize.body, weight: .medium))
      .foregroundStyle(Palette.onAccent)
      .padding(.horizontal, 12).frame(minHeight: 24)
      .background {
        // Only the fill flexes. The text, focus ring and hit target stay still.
        RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
          .fill(accent.opacity(pressed ? 0.86 : 1))
          .scaleEffect(x: compress ? 0.97 : 1, y: compress ? 0.91 : 1)
          .animation(compress || reduced ? nil : Motion.release, value: compress)
      }
      .opacity(enabled ? 1 : 0.5)
      .animation(Motion.quick, value: enabled)
      .contentShape(Rectangle())
  }
}
extension ButtonStyle where Self == AccentButtonStyle {
  static var accent: AccentButtonStyle { AccentButtonStyle() }
}

/// 文字链接：强调色，按下变淡。系统的 .link 固定用系统链接蓝，不跟随 .tint 和 AccentColor。
struct AccentLinkStyle: ButtonStyle {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.isEnabled) private var enabled
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .foregroundStyle(accent)
      .opacity(!enabled ? 0.5 : configuration.isPressed ? 0.7 : 1)
      .pressFeedback(configuration.isPressed)
      .contentShape(Rectangle())
  }
}
extension ButtonStyle where Self == AccentLinkStyle {
  static var accentLink: AccentLinkStyle { AccentLinkStyle() }
}

/// 普通操作按钮：墨色字、浅灰底，悬停、按下逐级加深；破坏性的只把字染成胭脂色。
/// 设置页的按钮都是它（SettingsRow 里自动套上），强调色留给开关、选中和弹窗里的确认。
struct NeutralButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration) }

  private struct Styled: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
      let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
      configuration.label
        .font(.system(size: TextSize.body))
        .foregroundStyle(configuration.role == .destructive ? Palette.attention : Palette.ink)
        .lineLimit(1).fixedSize()
        .padding(.horizontal, 12).frame(minHeight: 24)
        .background(Palette.ink.opacity(configuration.isPressed ? 0.14 : hovering ? 0.1 : 0.06), in: shape)
        .pressFeedback(configuration.isPressed)
        .opacity(enabled ? 1 : 0.5)
        .contentShape(shape)
        .hoverState($hovering, enabled: enabled)
    }
  }
}
extension ButtonStyle where Self == NeutralButtonStyle {
  static var neutral: NeutralButtonStyle { NeutralButtonStyle() }
}

/// 次要的文字操作（改写、撤下、纠错这类改内容的）：暖灰字，悬停变墨色，按下变淡。
/// 跳到别处的链接用 accentLink；同一行里只让跳转带强调色，免得改内容的操作抢了原文的注意。
struct QuietActionStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration) }

  private struct Styled: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
      configuration.label
        .foregroundStyle(hovering ? Palette.ink : Palette.muted)
        .opacity(!enabled ? 0.5 : configuration.isPressed ? 0.7 : 1)
        .pressFeedback(configuration.isPressed)
        .contentShape(Rectangle())
        .hoverState($hovering, enabled: enabled)
    }
  }
}
extension ButtonStyle where Self == QuietActionStyle {
  static var quiet: QuietActionStyle { QuietActionStyle() }
}

/// macOS 26 起，没指定样式的按钮是跟随 .tint 的玻璃胶囊；更早的系统画成不跟主题色的灰白按钮、
/// 工具栏里有字的带框、只有图标的不带框，图标还比文字高。这些地方在旧系统上换成下面自己的样式，新系统不动。
enum SystemLook {
  static var hasGlass: Bool {
    if #available(macOS 26.0, *) { return true }
    return false
  }
}

extension View {
  /// 只在没有液态玻璃的系统上套用 `style`。
  @ViewBuilder func preGlassButtonStyle<S: ButtonStyle>(_ style: S) -> some View {
    if SystemLook.hasGlass { self } else { buttonStyle(style) }
  }
}

/// 旧系统上代替“跟随主题色的默认按钮”：主题色字、主题色浅底，和 macOS 26 上看到的一样。
struct SoftAccentButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration) }

  private struct Styled: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.viewerAccent) private var accent
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
      let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
      configuration.label
        .font(.system(size: TextSize.body))
        .foregroundStyle(accent)
        .lineLimit(1).fixedSize()
        .padding(.horizontal, 12).frame(minHeight: 24)
        .background(accent.opacity(configuration.isPressed ? 0.2 : hovering ? 0.15 : 0.1), in: shape)
        .pressFeedback(configuration.isPressed)
        .opacity(enabled ? 1 : 0.5)
        .contentShape(shape)
        .hoverState($hovering, enabled: enabled)
    }
  }
}

/// 旧系统工具栏里的按钮：每个一样的浅底圆角块，图标和文字都在块里居中，对应 macOS 26 上一个个分开的胶囊。
struct ToolbarChipStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration) }

  private struct Styled: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
      let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
      configuration.label
        .font(.system(size: TextSize.body))
        .foregroundStyle(Palette.ink)
        .lineLimit(1).fixedSize()
        .padding(.horizontal, 6)
        .frame(minWidth: 28, minHeight: 28)
        .background(Palette.ink.opacity(configuration.isPressed ? 0.14 : hovering ? 0.1 : 0.06), in: shape)
        .pressFeedback(configuration.isPressed)
        .opacity(enabled ? 1 : 0.4)
        .contentShape(shape)
        .hoverState($hovering, enabled: enabled)
    }
  }
}

/// 设置里整行可点的一行：悬停垫一层浅底，按下再深一点，和阅读页的行一样有回应。
struct SettingsRowButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.modifier(SettingsRowHighlight(pressed: configuration.isPressed))
  }
}

/// 单行链接也留出足够的点击高度，开关和箭头分开点的行也整行亮起。
struct SettingsRowHighlight: ViewModifier {
  var pressed = false
  @Environment(\.isEnabled) private var enabled
  @State private var hovering = false
  // 分组 Form 已给行的四边留了 10pt。抵消布局留白要放在 Button 外面，放在样式里会缩小点击范围。
  static let formInset: CGFloat = 10

  func body(content: Content) -> some View {
    content
      .frame(minHeight: 32)
      .padding(Self.formInset)
      .contentShape(Rectangle())
      .background(Palette.ink.opacity(pressed ? 0.08 : hovering ? 0.05 : 0),
                  in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .pressFeedback(pressed)
      .hoverState($hovering, enabled: enabled)
  }
}

extension View {
  /// 弹出菜单显示的是当前的值，不是要按的操作：值用墨色，不染强调色。
  func valueMenuTint() -> some View { tint(Palette.ink) }
}

/// 加载中 / 出错 / 空，三种状态统一的占位：一句话，不放大图标（docs/ui.md 第 5 节）。
/// 阅读栏里的用 ReadingNote 靠左排；这个用在没有阅读栏的地方（详细档的列表区、右侧详情），居中。
struct Placeholder: View {
  enum Kind { case loading, error(String, () -> Void), empty(String, String) }
  let kind: Kind
  var readingScale: CGFloat = 1
  var body: some View {
    Group {
      switch kind {
      case .loading:
        DelayedProgress()
      case .error(let message, let retry):
        ReadingNote(readingScale: readingScale, text: message, tone: .problem, alignment: .center, retry: retry)
      case .empty(_, let text):
        ReadingNote(readingScale: readingScale, text: text, alignment: .center)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .padding(40)
  }
}

/// 阅读页里“没有内容”“读不到”的那一句，排在内容本该出现的地方。
/// 平时是宋体淡字，像页面自己在说话；出了问题用胭脂色的正文，后面跟一个“重试”。
struct ReadingNote: View {
  enum Tone { case quiet, problem }
  /// page：整页（或一天）没有内容，宋体那一句；section：一页里的某一块没有内容，正文淡字。
  enum Scale { case page, section }
  var readingScale: CGFloat = 1
  let text: String
  var tone: Tone = .quiet
  var scale: Scale = .page
  var alignment: HorizontalAlignment = .leading
  var retry: (() -> Void)? = nil
  @ObservedObject private var language = LanguageStore.shared

  private var serif: Bool { tone == .quiet && scale == .page }

  var body: some View {
    let size = TextSize.scaled(serif ? TextSize.title : TextSize.reading, readingScale)
    VStack(alignment: alignment, spacing: 8) {
      Text(text)
        .font(serif ? .serif(size) : .system(size: size))
        .lineSpacing(serif ? TextSize.serifLineSpacing(size) : TextSize.readingLineSpacing(size))
        .foregroundStyle(tone == .quiet ? Palette.muted : Palette.attention)
        .multilineTextAlignment(alignment == .center ? .center : .leading)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
      if let retry {
        Button(L10n.text(zh: "重试", en: "Retry", lang: language.resolved), action: retry)
          .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
      }
    }
    .frame(maxWidth: .infinity, alignment: Alignment(horizontal: alignment, vertical: .center))
  }
}

extension View {
  /// 阅读正文：15pt、约 1.8 倍行高（docs/ui.md 第 3 节）。
  func readingText(_ color: Color = Palette.readingBody) -> some View {
    modifier(ReadingTextStyle(color: color))
  }

  /// 标题栏和纸面连成一片：窗口标题栏是透明的（ViewerWindow），这里在它下面铺一层纸色，
  /// 下沿往下渐隐 16pt。滚上去的内容在这里淡出，不和工具栏按钮叠在一起，也不画分隔线。
  func paperTopEdge() -> some View {
    overlay(alignment: .top) {
      GeometryReader { geo in
        VStack(spacing: 0) {
          Palette.paper.frame(height: geo.safeAreaInsets.top)
          LinearGradient(colors: [Palette.paper, Palette.paper.opacity(0)], startPoint: .top, endPoint: .bottom)
            .frame(height: 16)
        }
        .ignoresSafeArea(edges: .top)
      }
      .allowsHitTesting(false)
      .accessibilityHidden(true)
    }
  }
}

// NSSegmentedControl uses white labels on the selection even in Dark Mode.
// Keep the user's hue, with the deeper fill that was paired with white ink.
private struct SegmentTint: ViewModifier {
  @Environment(\.viewerAccent) private var accent

  func body(content: Content) -> some View {
    var light = EnvironmentValues()
    light.colorScheme = .light
    return content.tint(Color(accent.resolve(in: light)))
  }
}

extension View {
  func viewerSegments() -> some View { pickerStyle(.segmented).modifier(SegmentTint()) }
}

private struct ReadingTextStyle: ViewModifier {
  @Environment(\.readingScale) private var readingScale
  let color: Color

  func body(content: Content) -> some View {
    let size = TextSize.scaled(TextSize.reading, readingScale)
    content.font(.system(size: size)).lineSpacing(TextSize.readingLineSpacing(size)).foregroundStyle(color)
  }
}
