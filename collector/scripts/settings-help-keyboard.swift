// Run in a logged-in macOS desktop session with Accessibility and keyboard navigation enabled.
// Open General settings in an isolated Tacit instance, bring it to the foreground, move
// the pointer away from help, then run:
//   swift collector/scripts/settings-help-keyboard.swift PID WINDOW_ID tab|escape [SCREENSHOT_DIR]
import AppKit
import ApplicationServices

struct Failure: Error, CustomStringConvertible {
  let description: String
  init(_ description: String) { self.description = description }
}

struct Control {
  let names: [String]

  init(_ names: String...) { self.names = names }
  func matches(_ focus: String) -> Bool { names.contains(focus) }
}

struct Topic {
  let previous: Control
  let help: Control
  let next: Control
  let notes: Set<String>
}

let login = Control("登录时启动", "Start at login")
let topics = [
  Topic(previous: Control("梅紫", "Plum"), help: Control("了解登录时启动", "About Start at login"), next: login,
        notes: ["关闭后，本次记录会继续。", "Recording continues for this session if you turn this off."]),
  Topic(previous: login, help: Control("了解语言", "About Language"),
        next: Control("跟随系统", "Follow system", "中文", "English", "显示语言", "Display language"),
        notes: ["切换后，新生成的整理结果也会使用所选语言。", "New summaries also use the selected language."]),
]

let args = CommandLine.arguments
guard (4...5).contains(args.count), let pid = Int32(args[1]), let mainID = UInt32(args[2]),
      ["tab", "escape"].contains(args[3]), AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
  fputs("Usage with Accessibility and input permission: swift settings-help-keyboard.swift PID WINDOW_ID tab|escape [SCREENSHOT_DIR]\n", stderr)
  exit(2)
}
let app = AXUIElementCreateApplication(pid)
let screenshots = args.count == 5 ? URL(fileURLWithPath: args[4], isDirectory: true) : nil

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  AXUIElementCopyAttributeValue(element, name as CFString, &value)
  return value
}

func element(_ value: CFTypeRef?) -> AXUIElement? {
  guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return value as! AXUIElement?
}

func label(_ element: AXUIElement) -> String {
  for name in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
    if let value = attribute(element, name) as? String, !value.isEmpty { return value }
  }
  return ""
}

func focus() -> String {
  element(attribute(app, kAXFocusedUIElementAttribute)).map(label) ?? ""
}

func windows() -> [[String: Any]] {
  (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
    .filter { $0[kCGWindowOwnerPID as String] as? Int32 == pid }
}

func bubbles() -> [UInt32] {
  windows().compactMap { window in
    guard let id = window[kCGWindowNumber as String] as? UInt32, id != mainID,
          let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
          (200...350).contains(bounds["Width"] ?? 0), (25...250).contains(bounds["Height"] ?? 0) else { return nil }
    return id
  }
}

func hasNote(_ element: AXUIElement, _ notes: Set<String>, depth: Int = 0) -> Bool {
  guard depth < 20 else { return false }
  if attribute(element, kAXRoleAttribute) as? String == kAXStaticTextRole, notes.contains(label(element)) { return true }
  let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
  return children.contains { hasNote($0, notes, depth: depth + 1) }
}

func key(_ code: CGKeyCode, shift: Bool = false) throws {
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
    throw Failure("The specified Tacit instance lost foreground focus")
  }
  for down in [true, false] {
    guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
      throw Failure("Can't create keyboard event")
    }
    event.flags = shift ? .maskShift : []
    event.post(tap: .cghidEventTap)
  }
}

@discardableResult
func wait(_ timeout: TimeInterval = 0.8, for condition: () -> Bool) -> Bool {
  let deadline = ProcessInfo.processInfo.systemUptime + timeout
  repeat {
    if condition() { return true }
    Thread.sleep(forTimeInterval: 0.04)
  } while ProcessInfo.processInfo.systemUptime < deadline
  return false
}

func screenshot(_ name: String) {
  guard let screenshots,
        let window = windows().first(where: { $0[kCGWindowNumber as String] as? UInt32 == mainID }),
        let bounds = window[kCGWindowBounds as String] as? [String: Int],
        let x = bounds["X"], let y = bounds["Y"], let w = bounds["Width"], let h = bounds["Height"] else { return }
  let task = Process()
  task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  task.arguments = ["-x", "-R\(x),\(y),\(w),\(h)", screenshots.appendingPathComponent("\(name).png").path]
  do { try task.run(); task.waitUntilExit() } catch { print("Screenshot failed: \(error)") }
}

func log(_ key: String) {
  print("\(key): focus=\(focus().debugDescription) bubbles=\(bubbles())")
}

// Setup can pass a preceding help control even on the affected build. Once at the
// desired neighbor, every assertion uses exactly the stated key sequence.
func reach(_ target: Control) throws {
  for _ in 0..<40 {
    if target.matches(focus()), bubbles().isEmpty { return }
    if !bubbles().isEmpty {
      try key(53)
      Thread.sleep(forTimeInterval: 0.27)
    } else {
      try key(48)
      Thread.sleep(forTimeInterval: 0.15)
    }
  }
  throw Failure("Could not reach \(target.names) with real Tab navigation; current focus \(focus())")
}

func open(_ topic: Topic, backwards: Bool = false) throws {
  try key(48, shift: backwards)
  guard wait(for: { !bubbles().isEmpty }),
        wait(for: { hasNote(app, topic.notes) }) else {
    throw Failure("Help text did not appear after \(backwards ? "Shift+Tab" : "Tab")")
  }
  log(backwards ? "Shift+Tab → help" : "Tab → help")
}

func leave(_ help: Control, for neighbor: Control, backwards: Bool) throws {
  try key(48, shift: backwards)
  let reached = wait(for: { neighbor.matches(focus()) && bubbles().isEmpty })
  log(backwards ? "Shift+Tab ← help" : "Tab ← help")
  guard reached else { throw Failure("Leaving \(help.names[0]) should focus one of \(neighbor.names)") }
}

func verifyTab(_ topic: Topic, index: Int) throws {
  try reach(topic.previous)
  log("Before Tab")
  try open(topic)
  screenshot("tab-\(index)-forward-help")
  try leave(topic.help, for: topic.next, backwards: false)
  screenshot("tab-\(index)-next")
  try open(topic, backwards: true)
  screenshot("tab-\(index)-reverse-help")
  try leave(topic.help, for: topic.previous, backwards: true)
  screenshot("tab-\(index)-previous")
}

func verifyEscape(_ topic: Topic, index: Int) throws {
  try reach(topic.previous)
  try open(topic)
  try key(53)
  guard wait(0.3, for: { bubbles().isEmpty }) else { throw Failure("One Escape did not dismiss help") }
  let reopened = wait(1.1, for: { !bubbles().isEmpty })
  log("After one Escape and up to 1.1 s")
  screenshot("escape-\(index)-after-one")
  guard !reopened else { throw Failure("Help reopened after one Escape") }
  guard topic.help.matches(focus()) else { throw Failure("Escape moved focus off the help button") }
  try leave(topic.help, for: topic.next, backwards: false)
  try open(topic, backwards: true)
  screenshot("escape-\(index)-refocused")
}

if let screenshots { try FileManager.default.createDirectory(at: screenshots, withIntermediateDirectories: true) }
guard windows().contains(where: { $0[kCGWindowNumber as String] as? UInt32 == mainID }) else {
  throw Failure("The expected main window is not on screen for the specified process")
}
var failures = 0
for (index, topic) in topics.enumerated() {
  do {
    if args[3] == "tab" { try verifyTab(topic, index: index) }
    else { try verifyEscape(topic, index: index) }
    print("PASS \(args[3]) \(topic.help.names.joined(separator: " / "))")
  } catch {
    failures += 1
    print("FAIL \(args[3]) \(topic.help.names.joined(separator: " / ")): \(error)")
  }
}
exit(failures == 0 ? 0 : 1)
