import AppKit
import SwiftUI

extension View {
  /// 写入已发出时，取消不能撤回它。锁住同一份表单，失败时再让用户接着改。
  func awaitingSave(_ sending: Bool) -> some View {
    disabled(sending).interactiveDismissDisabled(sending)
  }

  /// 选字时，输入框已经显示了拼音，SwiftUI 绑定却仍是前半句。只暂停提交，保留输入焦点。
  func disabledWhileComposing() -> some View { modifier(CommittedInput()) }
}

private struct CommittedInput: ViewModifier {
  @State private var composing = false

  func body(content: Content) -> some View {
    content.disabled(composing).background(Observer(composing: $composing).frame(width: 0, height: 0))
  }

  private struct Observer: NSViewRepresentable {
    @Binding var composing: Bool

    func makeNSView(context: Context) -> Anchor { Anchor() }
    func updateNSView(_ view: Anchor, context: Context) { view.composing = $composing }

    final class Anchor: NSView {
      var composing: Binding<Bool>?

      override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        let center = NotificationCenter.default
        // 标记文本变化时选区会动，正文的 didChange 要等选字后才发。
        for name in [NSTextView.didChangeSelectionNotification, NSText.didEndEditingNotification] {
          center.removeObserver(self, name: name, object: nil)
          if window != nil { center.addObserver(self, selector: #selector(changed), name: name, object: nil) }
        }
      }

      @objc private func changed(_ note: Notification) {
        guard let window, let editor = note.object as? NSTextView, editor.window === window, let composing else { return }
        let focused = window.firstResponder as? NSTextView
        let ending = note.name == NSText.didEndEditingNotification && focused === editor
        // Esc 清空拼音的最后一次选区通知里，hasMarkedText 仍为真，但标记范围已经清零。
        let marked = !ending && (focused?.markedRange().length ?? 0) > 0
        if composing.wrappedValue != marked { composing.wrappedValue = marked }
      }
    }
  }
}
