import SwiftUI

enum PaperMotion {
  static let quick = Animation.easeOut(duration: 0.15)
  static let unfold = Animation.smooth(duration: 0.26)
  static let turn = Animation.easeOut(duration: 0.32)
  static let release = Animation.spring(duration: 0.29, bounce: 0.32)
  static let signature = Animation.linear(duration: 1.04)
  static let outline = Animation.linear(duration: 0.78)
}

struct PaperActionStyle: ButtonStyle {
  @Environment(\.isEnabled) private var enabled
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var primary = false

  func makeBody(configuration: Configuration) -> some View {
    let pressed = configuration.isPressed
    let indent = primary && pressed && !reduceMotion
    let color = primary ? Paper.accent.opacity(pressed ? 0.84 : 1) : Paper.ink.opacity(pressed ? 0.14 : 0.06)
    configuration.label
      .font(Paper.body.weight(primary ? .semibold : .regular))
      .foregroundStyle(primary ? Paper.onAccent : Paper.ink)
      .padding(.horizontal, 16).padding(.vertical, 8)
      .frame(minWidth: 48, minHeight: 44)
      .background {
        // Deform the ink alone. The label, layout and touch target never shrink.
        RoundedRectangle(cornerRadius: 8).fill(color)
          .scaleEffect(x: indent ? 0.965 : 1, y: indent ? 0.91 : 1)
          .animation(pressed || reduceMotion ? nil : (primary ? PaperMotion.release : PaperMotion.quick), value: pressed)
      }
      .contentShape(Rectangle())
      .opacity(enabled ? 1 : 0.48)
  }
}

/// Wait only on the indicator. Cancellation and any surrounding controls stay live.
struct PaperLoading: View {
  let title: String
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var visible = false

  init(_ title: String) { self.title = title }

  var body: some View {
    HStack(spacing: 8) {
      if !reduceMotion {
        Color.clear.frame(width: 16, height: 16)
          .overlay { if visible { ProgressView().controlSize(.small) } }
          .accessibilityHidden(true)
      }
      SwiftUI.Text(title).fixedSize(horizontal: false, vertical: true)
    }
    .font(Paper.body).foregroundStyle(Paper.muted)
    .opacity(visible ? 1 : 0).accessibilityHidden(!visible)
    .task {
      do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
      withAnimation(reduceMotion ? nil : PaperMotion.quick) { visible = true }
    }
  }
}

struct ConfirmationMark: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var complete = false

  var body: some View {
    let settled = complete || reduceMotion
    Path { path in
      path.move(to: CGPoint(x: 2, y: 9))
      path.addLine(to: CGPoint(x: 7, y: 14))
      path.addLine(to: CGPoint(x: 16, y: 3))
    }
    .trim(from: 0, to: settled ? 1 : 0)
    .stroke(Paper.accent, style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
    .animation(reduceMotion ? nil : PaperMotion.quick, value: complete)
    .scaleEffect(x: settled ? 1 : 0.94, y: settled ? 1 : 0.72)
    .animation(reduceMotion ? nil : PaperMotion.release, value: complete)
    .frame(width: 18, height: 18).accessibilityHidden(true)
    .onAppear { complete = true }
  }
}

struct PaperCopyLabel: View {
  let title: String
  @Binding var copied: UUID?

  var body: some View {
    let done = words("已复制", "Copied")
    let caption = copied == nil ? title : done
    Label {
      ZStack(alignment: .leading) {
        SwiftUI.Text(copied == nil ? done : title).hidden().accessibilityHidden(true)
        SwiftUI.Text(caption).contentTransition(.identity)
      }
    } icon: {
      Image(systemName: "doc.on.doc")
        .opacity(copied == nil ? 1 : 0)
        .overlay { if let copied { ConfirmationMark().id(copied) } }
    }
    .accessibilityLabel(caption)
    .task(id: copied) {
      guard copied != nil else { return }
      do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
      copied = nil
    }
    .onDisappear { copied = nil }
  }
}

extension View {
  func paperInput(focused: Bool) -> some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    return padding(.leading, 14)
      .frame(minHeight: 48)
      .background(focused ? Paper.raised : Paper.ink.opacity(0.05), in: shape)
      .overlay {
        shape.strokeBorder(focused ? Paper.accent.opacity(0.75) : Paper.ink.opacity(0.1), lineWidth: 1)
          .allowsHitTesting(false).accessibilityHidden(true)
      }
  }

  func paperEdge() -> some View {
    overlay(alignment: .bottom) {
      LinearGradient(colors: [Paper.canvas, Paper.canvas.opacity(0)], startPoint: .top, endPoint: .bottom)
        .frame(height: 16).offset(y: 16).allowsHitTesting(false).accessibilityHidden(true)
    }
  }

  func preparationStroke(when active: Bool) -> some View {
    modifier(PreparationStroke(active: active))
  }
}

/// Reserve the trailing slot so the text never shifts with the first character.
struct ClearInput: View {
  let empty: Bool
  let action: () -> Void

  var body: some View {
    if empty {
      Color.clear.frame(width: 48, height: 48).allowsHitTesting(false)
    } else {
      Button(action: action) {
        ActionIcon(name: "xmark.circle.fill", label: words("清空", "Clear")).foregroundStyle(Paper.muted)
      }
    }
  }
}

/// Draw only on the transition into preparation, never on appearance or a refresh.
private struct PreparationStroke: ViewModifier {
  let active: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var showStroke = false

  func body(content: Content) -> some View {
    content.overlay {
      if active && showStroke && !reduceMotion {
        Sweep().padding(1).allowsHitTesting(false).accessibilityHidden(true)
      }
    }
    .onChange(of: active) { showStroke = active && !reduceMotion }
    .onChange(of: reduceMotion) { if reduceMotion { showStroke = false } }
    .onDisappear { showStroke = false }
  }

  private struct Sweep: View {
    @State private var progress: CGFloat = 0

    var body: some View {
      StrokeTrail(progress: progress)
        .onAppear { withAnimation(PaperMotion.outline) { progress = 1 } }
    }
  }

  private struct StrokeTrail: View, Animatable {
    var progress: CGFloat
    var animatableData: CGFloat {
      get { progress }
      set { progress = newValue }
    }

    var body: some View {
      let head = progress * 1.2
      ZStack {
        ForEach(0..<5) { index in
          let end = head - CGFloat(index) * 0.04
          RoundedRectangle(cornerRadius: 8)
            .trim(from: max(0, min(end - 0.04, 1)), to: max(0, min(end, 1)))
            .stroke(Paper.onAccent.opacity(0.86 - Double(index) * 0.16), lineWidth: 1.5)
        }
      }
    }
  }
}

extension EnvironmentValues {
  /// Only the disclosure label inherits this. Never repeat the tab inside its children.
  @Entry var timelineFoldTab: PaperDisclosureStyle.FoldTab?
}

/// The hinge is confined to a small paper tab. Long reading columns stay flat.
struct PaperDisclosureStyle: DisclosureGroupStyle {
  let itemCount: Int
  var inlineTab = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        withAnimation(reduceMotion ? nil : PaperMotion.unfold) { configuration.isExpanded.toggle() }
      } label: {
        let tab = FoldTab(expanded: configuration.isExpanded, itemCount: itemCount, reduceMotion: reduceMotion)
        HStack(spacing: 12) {
          configuration.label.environment(\.timelineFoldTab, inlineTab ? tab : nil)
            .frame(maxWidth: .infinity, alignment: .leading)
          if !inlineTab { tab }
        }
        .frame(minHeight: 48).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityValue(configuration.isExpanded ? words("已展开", "Expanded") : words("已收起", "Collapsed"))
      // Clip to the space already opened by the disclosure. Otherwise the
      // entering lines fade over the next row as the stack moves it down.
      VStack(spacing: 0) {
        if configuration.isExpanded {
          configuration.content.transition(reduceMotion ? .identity : .opacity)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .clipped()
    }
  }

  struct FoldTab: View {
    let expanded: Bool
    let itemCount: Int
    let reduceMotion: Bool

    var body: some View {
      ZStack {
        ForEach(0..<min(3, itemCount), id: \.self) { layer in
          let inset = CGFloat(layer) * 3
          let edge = CGFloat(layer) * 4
          Path { path in
            path.move(to: CGPoint(x: inset, y: 17 + edge))
            path.addQuadCurve(to: CGPoint(x: 5 + inset, y: 21 + edge), control: CGPoint(x: inset, y: 21 + edge))
            path.addLine(to: CGPoint(x: 31 - inset, y: 21 + edge))
            path.addQuadCurve(to: CGPoint(x: 36 - inset, y: 17 + edge), control: CGPoint(x: 36 - inset, y: 21 + edge))
          }
          .stroke(Paper.accent.opacity(0.48 - Double(layer) * 0.12), lineWidth: 1)
          .rotation3DEffect(.degrees(expanded && !reduceMotion ? 84 : 0), axis: (x: 1, y: 0, z: 0),
                            anchor: .top, perspective: 0.55)
          .opacity(expanded ? 0 : 1)
        }
        Image(systemName: "chevron.down").font(.footnote.weight(.semibold))
          .dynamicTypeSize(...DynamicTypeSize.accessibility1)
          .foregroundStyle(Paper.accent)
          .rotationEffect(.degrees(expanded ? 180 : 0))
          .offset(y: expanded || reduceMotion ? 0 : -4)
      }
      .frame(width: 36, height: 32)
      .accessibilityHidden(true)
    }
  }
}
