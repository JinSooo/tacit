import AppKit
import SwiftUI
import CollectorCore

/// The save button can be pressed before the field loses focus. Resolve the visible
/// text, including incomplete edits, instead of falling back to the previous time.
struct NoteClock {
  var date: Date
  var draft: String?
  var editing = false

  var value: Date? {
    guard let draft else { return date }
    guard let parsed = Self.parse(draft, on: date) else { return nil }
    return Calendar.current.isDate(parsed, equalTo: date, toGranularity: .minute) ? date : parsed
  }

  var selection: Date {
    get { value ?? date }
    set { date = newValue; draft = nil }
  }

  var text: String { draft ?? (editing ? Self.digits(date) : L10n.clock(date)) }

  // Keep the localized 12/24-hour display, but use four digits when typing.
  static func digits(_ date: Date) -> String { L10n.clock(date, lang: .zh) }

  static func parse(_ text: String, on day: Date, calendar: Calendar = .current) -> Date? {
    let input = text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "：", with: ":")
    guard input.range(of: #"^([0-9]{4}|[0-9]{1,2}:[0-9]{2})$"#, options: .regularExpression) != nil else { return nil }
    let digits = input.filter { $0 != ":" }
    guard let hour = Int(digits.dropLast(2)), hour < 24, let minute = Int(digits.suffix(2)), minute < 60,
          let result = calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day, matchingPolicy: .strict),
          calendar.isDate(result, inSameDayAs: day) else { return nil }
    return result
  }
}

struct NoteTimes {
  var start: NoteClock
  var end: NoteClock
  var hasEnd = false

  init(start: Date = .now) {
    self.start = NoteClock(date: start)
    end = self.start
  }

  var incomplete: Bool {
    (start.editing && start.value == nil && start.text.count < 4) ||
      (hasEnd && end.editing && end.value == nil && end.text.count < 4)
  }

  var problem: String? {
    guard let start = start.value, !hasEnd || end.value != nil else {
      return L10n.text(zh: "请输入有效时间，例如 09:30。", en: "Enter a valid time, such as 09:30.")
    }
    if start > .now {
      return L10n.text(zh: "开始时间不能晚于现在。", en: "The start time can’t be in the future.")
    }
    if hasEnd, let end = end.value, end < start {
      return L10n.text(zh: "结束时间不能早于开始时间。", en: "The end time can’t be before the start time.")
    }
    return nil
  }
}

struct NoteClockField: View {
  @Environment(\.viewerAccent) private var accent
  let label: String
  @Binding var time: NoteClock

  @State private var focusRequest = false

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
    HStack(spacing: 8) {
      PhIcon("clock", size: 15).foregroundStyle(Palette.muted)
      ClockEditor(label: label, time: $time, focusRequest: focusRequest)
        .frame(width: AppLanguage.current == .zh ? 48 : 76, height: 20)
    }
    .padding(.horizontal, 10).frame(height: 32)
    .background(Palette.paperRaised, in: shape)
    .overlay(shape.strokeBorder(time.editing ? accent : Palette.ink.opacity(0.2), lineWidth: time.editing ? 2 : 1))
    .contentShape(shape)
    .onTapGesture { focusRequest.toggle() }
  }
}

/// Use a single field editor so typing "0930" replaces both parts of the clock.
private struct ClockEditor: NSViewRepresentable {
  let label: String
  @Binding var time: NoteClock
  let focusRequest: Bool

  func makeNSView(context: Context) -> Field {
    let field = Field()
    field.isBordered = false
    field.drawsBackground = false
    field.focusRingType = .none
    field.font = .monospacedDigitSystemFont(ofSize: TextSize.body + 1, weight: .regular)
    field.usesSingleLineMode = true
    field.cell?.isScrollable = true
    field.delegate = field
    field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return field
  }

  func updateNSView(_ field: Field, context: Context) {
    let focus = field.model.map { $0.focusRequest != focusRequest } ?? false
    field.model = self
    field.setAccessibilityLabel(label)
    if let editor = field.currentEditor() {
      if time.draft == nil && editor.string != time.text { editor.string = time.text }
    } else {
      let text = time.text
      if field.stringValue != text { field.stringValue = text }
      if focus { field.window?.makeFirstResponder(field) }
    }
  }

  final class Field: NSTextField, NSTextFieldDelegate {
    var model: ClockEditor?

    // AppKit gives the field focus before sending the initial click. Consume that
    // click so it cannot replace the selection with a caret in the old time.
    private var focusClick: Int?

    override func mouseDown(with event: NSEvent) {
      if event.eventNumber == focusClick {
        focusClick = nil
        currentEditor()?.selectAll(nil)
      } else {
        super.mouseDown(with: event)
      }
    }

    override func becomeFirstResponder() -> Bool {
      guard super.becomeFirstResponder() else { return false }
      let event = NSApp.currentEvent
      focusClick = event?.type == .leftMouseDown ? event?.eventNumber : nil
      if let model, let editor = currentEditor() {
        model.time.editing = true
        editor.string = model.time.text
        editor.selectAll(nil)
      }
      return true
    }

    func controlTextDidChange(_ notification: Notification) {
      guard let model, let editor = currentEditor() else { return }
      model.time.draft = editor.string
      if editor.string.count == 4, !editor.string.contains(":"), let value = model.time.value {
        let formatted = NoteClock.digits(value)
        editor.string = formatted
        editor.selectedRange = NSRange(location: formatted.utf16.count, length: 0)
        model.time.draft = formatted
      }
    }

    func controlTextDidEndEditing(_ notification: Notification) {
      guard let model else { return }
      if let value = model.time.value { model.time.selection = value }
      model.time.editing = false
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
      let up = command == #selector(NSResponder.moveUp(_:))
      guard (up || command == #selector(NSResponder.moveDown(_:))), let model, let value = model.time.value else {
        return false
      }
      let selection = textView.selectedRange()
      let text = textView.string as NSString
      let hours = selection.length < text.length && selection.location <= text.range(of: ":").location
      let calendar = Calendar.current
      guard let moved = calendar.date(byAdding: hours ? .hour : .minute, value: up ? 1 : -1, to: value),
            calendar.isDate(value, inSameDayAs: moved) else { return true }
      let formatted = NoteClock.digits(moved)
      model.time.draft = formatted
      textView.string = formatted
      textView.setSelectedRange(NSRange(location: hours ? 0 : 3, length: 2))
      return true
    }
  }
}
