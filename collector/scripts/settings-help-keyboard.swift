// Run in a logged-in macOS desktop session with Accessibility and keyboard navigation enabled.
// Open General settings in an isolated Tacit instance, bring it to the foreground, and
// move the pointer away from help. Run each mode with the PID and CGWindowID of that window:
//   swift collector/scripts/settings-help-keyboard.swift PID WINDOW_ID tab|escape [SCREENSHOT_DIR]
import AppKit
import ApplicationServices

struct Failure: Error, CustomStringConvertible {
  let description: String
  init(_ description: String) { self.description = description }
}

struct Topic {
  let help: [String]
  let notes: Set<String>
}

let topics = [
  Topic(help: ["了解开机自启", "About Start at login"],
        notes: ["关闭后，本次记录会继续。", "Recording continues for this session if you turn this off."]),
  Topic(help: ["了解语言", "About Language"],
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

func focus() -> AXUIElement? {
  element(attribute(app, kAXFocusedUIElementAttribute))
}

func focused(_ topic: Topic) -> Bool {
  focus().map { topic.help.contains(label($0)) } ?? false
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

func find(_ element: AXUIElement, depth: Int = 0, matching predicate: (AXUIElement) -> Bool) -> AXUIElement? {
  guard depth < 20 else { return nil }
  if predicate(element) { return element }
  let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
  for child in children {
    if let match = find(child, depth: depth + 1, matching: predicate) { return match }
  }
  return nil
}

func hasNote(_ topic: Topic) -> Bool {
  find(app) { attribute($0, kAXRoleAttribute) as? String == kAXStaticTextRole && topic.notes.contains(label($0)) } != nil
}

func helpButton(_ topic: Topic) throws -> AXUIElement {
  guard let button = find(app, matching: {
    attribute($0, kAXRoleAttribute) as? String == kAXButtonRole && topic.help.contains(label($0))
  }) else { throw Failure("Could not locate the General settings help button for \(topic.help)") }
  return button
}

func helpCenter(_ topic: Topic) throws -> CGPoint {
  let button = try helpButton(topic)
  guard let position = attribute(button, kAXPositionAttribute), let size = attribute(button, kAXSizeAttribute) else {
    throw Failure("Could not locate the help button bounds for \(topic.help)")
  }
  var point = CGPoint.zero
  var dimensions = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
        AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { throw Failure("Could not read help button bounds") }
  return CGPoint(x: point.x + dimensions.width / 2, y: point.y + dimensions.height / 2)
}

func movePointer(to point: CGPoint) {
  CGWarpMouseCursorPosition(point)
  CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?
    .post(tap: .cghidEventTap)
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
  print("\(key): focus=\((focus().map(label) ?? "").debugDescription) bubbles=\(bubbles())")
}

func tab(backwards: Bool = false) throws -> AXUIElement {
  let previous = focus()
  try key(48, shift: backwards)
  var next: AXUIElement?
  guard wait(for: {
    next = focus()
    return next.map { candidate in previous.map { !CFEqual($0, candidate) } ?? true } ?? false
  }), let next else { throw Failure("\(backwards ? "Shift+Tab" : "Tab") did not move keyboard focus") }
  return next
}

func checkOpen(_ topic: Topic, backwards: Bool = false) throws {
  guard focused(topic), wait(for: { !bubbles().isEmpty && hasNote(topic) }) else {
    throw Failure("\(topic.help) did not take focus and show its help text after \(backwards ? "Shift+Tab" : "Tab")")
  }
  log(backwards ? "Shift+Tab → help" : "Tab → help")
}

// Discover the predecessor with real Tab navigation. The login switch is disabled in a
// clean fixture, and the appearance and text-size rows contribute their own focus stops.
func enter(_ topic: Topic) throws -> AXUIElement {
  _ = try helpButton(topic)
  for _ in 0..<60 {
    let previous = focus()
    _ = try tab()
    if focused(topic), let previous {
      try checkOpen(topic)
      return previous
    }
  }
  throw Failure("Could not reach \(topic.help) by Tab. Check macOS Keyboard navigation.")
}

@discardableResult
func leave(_ topic: Topic, backwards: Bool = false) throws -> AXUIElement {
  let neighbor = try tab(backwards: backwards)
  guard !focused(topic), wait(for: { !hasNote(topic) }) else {
    throw Failure("Leaving \(topic.help) did not close its help text")
  }
  log(backwards ? "Shift+Tab ← help" : "Tab ← help")
  return neighbor
}

func verifyTab(_ topic: Topic, index: Int) throws {
  let previous = try enter(topic)
  screenshot("tab-\(index)-forward-help")
  let next = try leave(topic)
  guard !CFEqual(previous, next) else { throw Failure("Tab and Shift+Tab led to the same control") }
  screenshot("tab-\(index)-next")
  _ = try tab(backwards: true)
  try checkOpen(topic, backwards: true)
  screenshot("tab-\(index)-reverse-help")
  let returned = try leave(topic, backwards: true)
  guard CFEqual(previous, returned) else { throw Failure("Shift+Tab did not return to the original control") }
  screenshot("tab-\(index)-previous")
}

func dismissWithEscape(_ topic: Topic, screenshotName: String) throws {
  try key(53)
  let dismissed = wait(0.3, for: { bubbles().isEmpty })
  log("After one Escape")
  guard dismissed else { throw Failure("One Escape did not dismiss help") }
  let reopened = wait(1.1, for: { !bubbles().isEmpty })
  log("After up to 1.1 s")
  screenshot(screenshotName)
  guard !reopened else { throw Failure("Help reopened after one Escape") }
  guard focused(topic) else { throw Failure("Escape moved focus off the help button") }
}

func verifyEscape(_ topic: Topic, index: Int) throws {
  _ = try enter(topic)
  try dismissWithEscape(topic, screenshotName: "escape-\(index)-after-one")
  try leave(topic)
  _ = try tab(backwards: true)
  try checkOpen(topic, backwards: true)
  screenshot("escape-\(index)-refocused")
}

func verifyEscapeWhileAnotherHelpIsHovered() throws {
  let hovered = topics[0], keyboard = topics[1]
  _ = try enter(hovered)
  try leave(hovered, backwards: true)
  guard let originalPointer = CGEvent(source: nil)?.location else { throw Failure("Could not read pointer location") }
  defer { movePointer(to: originalPointer) }
  movePointer(to: try helpCenter(hovered))
  guard wait(for: { hasNote(hovered) }) else { throw Failure("Pointer hover did not open the first help") }
  _ = try enter(keyboard)
  guard wait(for: { bubbles().count == 2 && hasNote(hovered) }) else {
    throw Failure("Both keyboard and pointer help must be visible before Escape")
  }
  screenshot("escape-hover-before")
  try dismissWithEscape(keyboard, screenshotName: "escape-hover-after-one")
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
    print("PASS \(args[3]) \(topic.help.joined(separator: " / "))")
  } catch {
    failures += 1
    print("FAIL \(args[3]) \(topic.help.joined(separator: " / ")): \(error)")
  }
}
if args[3] == "escape", failures == 0 {
  do {
    try verifyEscapeWhileAnotherHelpIsHovered()
    print("PASS escape with another help hovered")
  } catch {
    failures += 1
    print("FAIL escape with another help hovered: \(error)")
  }
}
exit(failures == 0 ? 0 : 1)
