import AppKit
import SwiftUI
import CollectorCore

/// A sheet has its own NSH engine and only the actions currently visible in
/// that sheet. Input values, credentials, file URLs and restore-point IDs stay
/// in Swift. NSH sees labels, enabled states and indexes into the current menu.
@MainActor struct NSHForm: NSViewRepresentable {
  typealias Object = NSHSurface.Object
  typealias Action = @MainActor (Int?) async -> Void

  let title: String
  var busy = false
  private var rows = [Object]()
  private var footer = [Object]()
  private var actions = [String: Action]()
  private var fields = [String: AnyView]()

  init(_ title: String, busy: Bool = false) {
    self.title = title
    self.busy = busy
  }

  mutating func note(_ id: String, _ text: String?, warning: Bool = false) {
    guard let text, !text.isEmpty else { return }
    rows.append(["type": "note", "id": id, "text": text, "warning": warning])
  }

  mutating func value(_ id: String, _ label: String, _ detail: String? = nil, warning: Bool = false) {
    rows.append(["type": "value", "id": id, "label": label, "text": detail ?? "", "warning": warning])
  }

  mutating func field(_ id: String, _ title: String, text: Binding<String>,
                      secure: Bool = false, prompt: String = "") {
    rows.append(["type": "field", "id": id, "label": title])
    fields[id] = AnyView(MacFormInput(title: title, prompt: prompt, secure: secure, text: text).disabled(busy))
  }

  mutating func select(_ id: String, _ label: String, titles: [String], selected: Int?,
                       change: @escaping @MainActor (Int) -> Void) {
    rows.append(["type": "select", "id": id, "label": label, "titles": titles, "selected": selected ?? -1])
    actions[id] = { index in
      guard let index, titles.indices.contains(index) else { return }
      change(index)
    }
  }

  mutating func button(_ id: String, _ label: String, primary: Bool = false, danger: Bool = false, enabled: Bool = true,
                       footer atBottom: Bool = false, perform: @escaping @MainActor () async -> Void) {
    let item: Object = ["type": "button", "id": id, "label": label, "primary": primary, "danger": danger, "enabled": enabled]
    if atBottom { footer.append(item) } else { rows.append(item) }
    if enabled { actions[id] = { _ in await perform() } }
  }

  var presentation: Object { ["title": title, "busy": busy, "rows": rows, "footer": footer] }

  @MainActor final class Coordinator {
    var form: NSHForm
    var surface: NSHSurface?
    private var revision = 0
    private var submitting = false
    init(_ form: NSHForm) { self.form = form }

    var state: Object { form.presentation.merging(["revision": revision]) { _, value in value } }

    func update(_ next: NSHForm) {
      let changed = !NSDictionary(dictionary: form.presentation).isEqual(to: next.presentation)
      form = next
      if changed {
        revision += 1
        surface?.send("form-state", state)
      }
    }

    func receive(_ command: String, _ args: Object) async throws -> Any? {
      guard !WindowVisibility.sessionLocked else { throw NSHFailure.denied }
      if command == "form_ready" { return state }
      guard command == "form_action", !submitting, !form.busy, args["revision"] as? Int == revision,
            let id = args["id"] as? String, let action = form.actions[id] else { throw NSHFailure.changed }
      submitting = true
      defer { submitting = false }
      await action(args["index"] as? Int)
      return nil
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeNSView(context: Context) -> NSView {
    let coordinator = context.coordinator
    var params = NSHDialog.parameters("sheet")
    params["state"] = coordinator.state
    let surface = NSHSurface(params: params, control: { [weak coordinator] props in
      guard let coordinator, let key = props["field"] as? String, let input = coordinator.form.fields[key]
        else { return AnyView(EmptyView()) }
      return input
    }) { [weak coordinator] command, args in
      guard let coordinator else { throw NSHFailure.cancelled }
      return try await coordinator.receive(command, args)
    }
    coordinator.surface = surface
    return surface.view
  }

  func updateNSView(_ view: NSView, context: Context) { context.coordinator.update(self) }
  static func dismantleNSView(_ view: NSView, coordinator: Coordinator) {
    coordinator.surface?.stop()
    coordinator.surface = nil
  }
}

private struct MacFormInput: View {
  let title: String
  let prompt: String
  let secure: Bool
  @Binding var text: String

  var body: some View {
    Group {
      if secure { SecureField("", text: $text) }
      else { TextField(title, text: $text, prompt: Text(verbatim: prompt)) }
    }
    .accessibilityLabel(Text(verbatim: title))
    .labelsHidden()
    .textFieldStyle(.roundedBorder)
    .controlSize(.large)
  }
}
