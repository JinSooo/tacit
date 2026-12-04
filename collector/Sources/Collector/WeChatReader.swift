import ApplicationServices
import CollectorCore

/// 只读：不点按、不激活微信、不改任何属性。
struct WeChatAXElement: WeChatElement {
  let raw: AXUIElement

  var identifier: String { string(kAXIdentifierAttribute) }
  var title: String { string(kAXTitleAttribute) }
  var value: String { string(kAXValueAttribute) }
  var children: [WeChatAXElement] { elements(kAXChildrenAttribute) }
  var frame: CGRect {
    var rect = CGRect.zero
    if let value = copy("AXFrame"), CFGetTypeID(value) == AXValueGetTypeID() { AXValueGetValue(value as! AXValue, .cgRect, &rect) }
    return rect
  }

  /// 当前的主窗口在前；看图片时主窗口是图片查看器，聊天在后面的窗口里。
  static func read(pid: pid_t) -> WeChatPage.Read {
    guard AXIsProcessTrusted() else { return .shell }
    let deadline = Date().addingTimeInterval(0.2)
    let app = WeChatAXElement(raw: AXUIElementCreateApplication(pid))
    AXUIElementSetMessagingTimeout(app.raw, 0.25)
    // AXWindows 不含别的桌面上的窗口。
    let windows = app.elements(kAXMainWindowAttribute) + app.elements(kAXWindowsAttribute)
    return WeChatPage.read(windows, deadline: deadline)
  }

  /// 没锁屏，也没切到别的用户。
  static var sessionIsActive: Bool {
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    return session?[kCGSessionOnConsoleKey as String] as? Bool == true && session?["CGSSessionScreenIsLocked"] as? Bool != true
  }

  private func copy(_ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(raw, name as CFString, &value) == .success ? value : nil
  }
  private func string(_ name: String) -> String { copy(name) as? String ?? "" }
  private func elements(_ name: String) -> [WeChatAXElement] {
    guard let value = copy(name) else { return [] }
    if CFGetTypeID(value) == AXUIElementGetTypeID() { return [WeChatAXElement(raw: value as! AXUIElement)] }
    return (value as? [AXUIElement] ?? []).map(WeChatAXElement.init)
  }
}
