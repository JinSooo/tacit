import AppKit
import SwiftUI
import CollectorCore

/// 全项目的动效语言。动效只用来交代“发生了什么”：东西从哪来、到哪去、和什么有关。
/// 常规交互用三档节奏，只有主按钮松手和完成标记有轻微回弹。
/// 打开“减少动态效果”后，位移、旋转、缩放一律退化成短淡入淡出，数字不滚动。
enum Motion {
  /// 光标进出一行。滚动进行中只熄不亮，熄灭也不做动画。
  @MainActor static func hover(_ inside: Bool, enabled: Bool, hovering: Binding<Bool>) {
    hover(inside, enabled: enabled, hovering: hovering, scrolling: LiveScroll.active)
  }

  @MainActor static func hover(_ inside: Bool, enabled: Bool, hovering: Binding<Bool>, scrolling: Bool) {
    guard enabled || !inside else { return }
    if scrolling {
      guard !inside, hovering.wrappedValue else { return }
      var still = Transaction()
      still.disablesAnimations = true
      withTransaction(still) { hovering.wrappedValue = false }
      return
    }
    withAnimation(quick) { hovering.wrappedValue = inside }
  }

  /// 悬停、松手、图标和文字小换、数字滚动。用户反复做的操作都在这一档。
  static var quick: Animation { reduced ? fade : .smooth(duration: 0.15) }
  // 减少动态效果时，展开、换天、面板这类会挪动位置的变化直接切换；只有悬停、颜色、数字这类原地变化保留短淡换。
  /// 展开收起、内容出现消失、加载变内容、选中块滑动、提示行进出。
  static var standard: Animation? { reduced ? nil : .smooth(duration: 0.26) }
  /// 换天、侧栏、详情栏、面板这类整块换位。
  static var page: Animation? { reduced ? nil : .smooth(duration: 0.32) }
  /// “减少动态效果”下唯一的动画：短淡入淡出，不带位移。
  static let fade = Animation.easeInOut(duration: 0.15)

  /// 系统设置 › 辅助功能 › 显示 › 减少动态效果。
  static var reduced: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

  /// 加载超过这么久才露出“正在读取”，本机读取通常更快，免得转圈一闪而过。
  static let loadingDelay: Duration = .milliseconds(350)

  static func brush(_ time: Double) -> CGFloat {
    let x = min(1, max(0, time))
    if x <= 0.1 { return 0.03 * (1 - pow(1 - x / 0.1, 2)) }
    return 0.03 + 0.97 * (1 - cos(.pi * (x - 0.1) / 0.9)) / 2
  }

  static let welcomeInkDuration = 1.1
  static let welcomeDescriptionDelay = 0.04
  static let welcomeActionsDelay = 0.10
  static let welcomeReveal = Animation.timingCurve(0.2, 0.7, 0.2, 1, duration: 0.24)
  static let welcomeTraceDelay = 0.18
  static let welcomeTraceDuration = 0.84
  static let welcomeTrace = Animation.easeInOut(duration: welcomeTraceDuration).delay(welcomeTraceDelay)
  static let release = Animation.spring(duration: 0.29, bounce: 0.38)
  static let confirmation = Animation.spring(duration: 0.36, bounce: 0.40)
  static let mirrorDuration = 0.28
  static let mirror = Animation.timingCurve(0.28, 0.11, 0.72, 0.89, duration: mirrorDuration)

  @MainActor static var keyboardInput: Bool {
    switch NSApp?.currentEvent?.type {
    case .keyDown, .keyUp, .flagsChanged: true
    default: false
    }
  }

  static let setupCheckFill = Animation.timingCurve(0.2, 0.7, 0.2, 1, duration: 0.15)
  static let setupCheckStroke = Animation.timingCurve(0.5, 0, 0.3, 1, duration: 0.32).delay(0.09)
  static let setupChecksHold: Duration = .milliseconds(550)
  static let setupReadyDelay = 0.09
  static let setupInkDuration = 0.76
  static let setupReadyHold: Duration = .milliseconds(2490)

  static let firstReadInkDelay = 0.16
  static let firstReadInkDuration = 0.9
  static let firstReadSeenDelay: Duration = .seconds(3)

  static let agentCountDelay = 0.3
  static let agentCountDuration = 0.9

  /// 包一层 withAnimation，统一从这里走。
  static func animate<Result>(_ animation: Animation? = standard, _ body: () throws -> Result) rethrows -> Result {
    try withAnimation(animation, body)
  }
}

extension AnyTransition {
  /// Only for short disclosures. Long record lists keep their scroll anchors and draw in place.
  @MainActor static var unfold: AnyTransition {
    guard !Motion.reduced, !Motion.keyboardInput else { return .identity }
    return .asymmetric(insertion: .modifier(active: PaperFold(closed: true), identity: PaperFold(closed: false)),
                       removal: .opacity.animation(Motion.quick))
  }

  /// 展开出来的内容：下面的内容顺滑让位，它自己原地淡入；不位移，免得盖到上面那行字。
  static var reveal: AnyTransition { .opacity }
  /// 页首提示行这类插进来的整行：淡入并从上方轻落 4pt，离开时只淡出。
  static var notice: AnyTransition {
    Motion.reduced ? .opacity : .asymmetric(insertion: .opacity.combined(with: .offset(y: -4)), removal: .opacity)
  }
  /// 换天的内容：新的一天淡入，旧的一天先快速淡掉（0.12 秒），两天的文字不在同一处叠太久。
  /// 方向交给日期栏的数字滚动；整块位移会让每一行的悬停区域逐帧重算，实测 120Hz 下几乎帧帧超时。
  static var dayChange: AnyTransition {
    .asymmetric(insertion: .opacity, removal: AnyTransition.opacity.animation(.easeOut(duration: 0.12)))
  }
}

private struct PaperFold: ViewModifier {
  let closed: Bool
  @Environment(\.accessibilityReduceMotion) private var reduced

  func body(content: Content) -> some View {
    content
      .rotation3DEffect(.degrees(closed && !reduced ? -15 : 0),
                        axis: (x: 1, y: 0, z: 0), anchor: .top, perspective: 0.32)
      .opacity(closed ? 0 : 1)
  }
}

extension View {
  /// 悬停状态：进出都用 quick 淡入淡出，鼠标快速划过时从当前位置接上。
  /// 滚动进行中不点亮新悬停的行，离开的直接熄灭，见 `LiveScroll`。
  func hoverState(_ hovering: Binding<Bool>, enabled: Bool = true) -> some View {
    onHover { Motion.hover($0, enabled: enabled, hovering: hovering) }
  }

  /// 按下反馈：按下即时（不拖手），松手淡出。
  func pressFeedback(_ pressed: Bool) -> some View {
    animation(pressed ? nil : Motion.quick, value: pressed)
  }

  /// 数字变化时逐位滚动（等宽数字，不抖宽度）。
  func rollingNumber<V: Equatable>(_ value: V) -> some View {
    monospacedDigit()
      .contentTransition(Motion.reduced ? .opacity : .numericText())
      .animation(Motion.quick, value: value)
  }
}

/// 展开箭头：全项目只用这一个，朝下的箭头转 180° 表示收起，不换图。
struct DisclosureChevron: View {
  let expanded: Bool
  var size: CGFloat = 11
  @Environment(\.accessibilityReduceMotion) private var reduced
  /// 侧栏式“向右 → 向下”的箭头。
  var sideways = false

  var body: some View {
    PhIcon(sideways ? "caret-right" : "caret-down", size: size)
      .rotationEffect(.degrees(expanded ? (sideways ? 90 : 180) : 0))
      .animation(reduced || Motion.keyboardInput ? nil : Motion.standard, value: expanded)
      .accessibilityHidden(true)
  }
}

/// 先留出位置。短请求不用创建正在转的 NSProgressIndicator，取消时也不补播。
struct DelayedProgress: View {
  var size: ControlSize = .small
  var label: String? = nil
  var showsLabel = false
  @Environment(\.accessibilityReduceMotion) private var reduced
  @ObservedObject private var language = LanguageStore.shared
  @State private var visible = false

  var body: some View {
    let side: CGFloat = size == .mini ? 12 : 16
    let title = label ?? L10n.text(zh: "正在读取", en: "Loading", lang: language.resolved)
    HStack(spacing: 8) {
      Color.clear.frame(width: side, height: side).overlay {
        if visible {
          if reduced { PhIcon("hourglass", size: side) }
          else { ProgressView().controlSize(size) }
        }
      }
      if showsLabel { Text(title) }
    }
    .foregroundStyle(Palette.muted)
    .opacity(visible ? 1 : 0)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(title)
    .accessibilityHidden(!visible)
    .task {
      do { try await Task.sleep(for: Motion.loadingDelay) } catch { return }
      withAnimation(reduced ? nil : Motion.quick) { visible = true }
    }
    .onDisappear { visible = false }
  }
}


/// 应用里有滚动正在进行。内容从光标下滑过时，每一行进出悬停都会带一次动画重画；
/// 一天几十段时这些动画首尾相接，120Hz 下约三成的帧超时（2026-12-14 实测）。滚动期间悬停只熄不亮，
/// 停下后鼠标一动照常，和系统列表一样。触控板和带惯性的滚动有开始和结束通知；
/// 老式滚轮只发滚动中的通知，安静 150 毫秒算停下。
@MainActor final class LiveScroll {
  static let shared = LiveScroll(center: .default)
  static var active: Bool { shared.active }
  static func install() { _ = shared }

  var active: Bool {
    guard let until else { return false }
    return now() < until
  }
  private var until: ContinuousClock.Instant?
  private var gesture = false
  private let now: () -> ContinuousClock.Instant
  private var tokens: [NSObjectProtocol] = []
  private let center: NotificationCenter

  /// 测试用自己的通知中心，不和并行跑的其他滚动测试互相干扰。
  init(center: NotificationCenter, now: @escaping () -> ContinuousClock.Instant = { .now }) {
    self.center = center
    self.now = now
    func on(_ name: Notification.Name, _ change: @escaping @MainActor (LiveScroll) -> Void) -> NSObjectProtocol {
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { if let self { change(self) } }
      }
    }
    tokens = [
      on(NSScrollView.willStartLiveScrollNotification) { $0.scrolled(start: true) },
      on(NSScrollView.didLiveScrollNotification) { $0.scrolled(start: false) },
      on(NSScrollView.didEndLiveScrollNotification) { $0.until = nil },
    ]
  }

  isolated deinit { tokens.forEach(center.removeObserver) }

  private func scrolled(start: Bool) {
    // Only hover reads the state. Measuring from the notification avoids a task per
    // scroll event and a stale flag if the main actor is busy past the deadline.
    let instant = now()
    gesture = start || (gesture && instant < (until ?? instant))
    until = instant + (gesture ? .seconds(1) : .milliseconds(150))
  }
}
