import SwiftUI
import Observation
import AppKit
import struct CollectorCore.HubBinding
import struct CollectorCore.ConversationDetail
import struct CollectorCore.ConversationParticipantAlias
import enum CollectorCore.ULID
import enum CollectorCore.L10n

@MainActor @Observable
final class ConversationAliasEdit {
  let root: String
  let index: Int
  let binding: HubBinding.Route?
  private let participant: String
  private var revision: String
  private var expected: String?
  private var original: String
  private var request: (name: String, revision: String)?
  var input: String {
    didSet {
      if ConversationParticipantAlias.normalized(oldValue) != name { teach = false }
    }
  }
  var review: VoiceReview?
  var teach = false
  private(set) var wroteName = false
  var name: String? { ConversationParticipantAlias.normalized(input) }
  var target: VoiceTarget? { revision == root ? .line(root, index) : nil }
  var compare: Bool { original.isEmpty && !wroteName }
  var needsName: Bool { name != original }
  var wantsVoice: Bool { teach && review?.saved == false && name?.isEmpty == false && target != nil }
  var editorHeight: CGFloat = 68
  var busy = false
  var error: String?

  init?(row: ConversationTranscript.RawLine, binding: HubBinding.Route?) {
    guard let participant = ConversationParticipantAlias.number(in: row.text) else { return nil }
    let alias = row.record.participantAliases?.first { $0.participant == participant }
    self.participant = participant
    self.binding = binding
    root = row.record.id
    index = row.index
    revision = row.record.revisionId ?? row.record.id
    expected = alias?.aliasRevision
    original = alias?.name ?? ""
    input = alias?.name ?? ""
  }

  var canSave: Bool {
    !busy && name != nil && (needsName || wantsVoice)
  }

  /// If model inference fails, the saved alias is already authoritative.
  /// Retrying the voice must not write another alias or reuse a stale revision.
  func nameSaved() {
    guard let request else { return }
    original = request.name
    expected = request.revision
    self.request = nil
    wroteName = true
  }

  func payload() -> [String: Any]? {
    guard let name = ConversationParticipantAlias.normalized(input) else { return nil }
    if request?.name != name { request = (name, ULID.make()) }
    guard let request else { return nil }
    return ["v": 1, "record_id": root, "revision_id": revision, "line_index": index,
            "alias_revision": request.revision, "expected_alias_revision": expected as Any? ?? NSNull(), "name": name]
  }

  func adopt(_ record: ConversationDetail.Raw) {
    teach = false
    review = nil
    let lines = (record.body as NSString).components(separatedBy: "\n")
    guard lines.indices.contains(index), ConversationParticipantAlias.number(in: lines[index]) == participant else { return }
    revision = record.revisionId ?? record.id
    let alias = record.participantAliases?.first { $0.participant == participant }
    expected = alias?.aliasRevision
    original = alias?.name ?? ""
    request = nil
  }
}

struct ConversationAliasEditor: View {
  @Bindable var edit: ConversationAliasEdit
  let store: ViewerStore
  let eligible: Bool
  let save: () -> Void
  let cancel: () -> Void
  @FocusState private var focused: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      TextField(L10n.nameConversationParticipant, text: $edit.input)
        .textFieldStyle(.roundedBorder)
        .font(.system(size: TextSize.body))
        .focused($focused)
        .disabled(edit.busy)
        .onSubmit { if edit.canSave { save() } }
      if eligible, let target = edit.target, let library = FamiliarVoiceLibrary(store: store, route: edit.binding) {
        VoiceEditor(edit: edit, target: target, library: library, store: store)
          .disabled(edit.busy)
      }
      if let error = edit.error {
        Text(error).font(.system(size: TextSize.meta)).foregroundStyle(Palette.attention).lineLimit(2)
      }
      HStack(spacing: 8) {
        Spacer()
        Button(L10n.cancel, action: cancel).buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(edit.busy)
        Button(L10n.save, action: save).buttonStyle(.accent).disabled(!edit.canSave)
          .disabledWhileComposing()
      }
    }
    .padding(.vertical, 8)
    .fixedSize(horizontal: false, vertical: true)
    .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { height in
      if height > 0 { edit.editorHeight = height }
    }
    .task { focused = true }
    .onKeyPress(.escape) {
      guard !edit.busy else { return .ignored }
      cancel()
      return .handled
    }
  }
}

/// SwiftUI's selectable Text installs its own AppKit menu. Reserve secondary clicks
/// for this paragraph's action while letting selection and spelling links handle other input.
struct ConversationNameMenu: NSViewRepresentable {
  let action: () -> Void

  func makeNSView(context: Context) -> MenuTarget { MenuTarget() }
  func updateNSView(_ view: MenuTarget, context: Context) { view.action = action }

  final class MenuTarget: NSView {
    var action: () -> Void = {}

    override func hitTest(_ point: NSPoint) -> NSView? {
      guard let event = NSApp.currentEvent,
            event.type == .rightMouseDown || event.type == .leftMouseDown && event.modifierFlags.contains(.control) else { return nil }
      return super.hitTest(point)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
      let menu = NSMenu()
      let item = menu.addItem(withTitle: L10n.nameConversationParticipant, action: #selector(openEditor), keyEquivalent: "")
      item.target = self
      if let selection = window?.firstResponder as? NSTextView, selection.selectedRange().length > 0 {
        let copy = menu.addItem(withTitle: L10n.copy, action: #selector(NSText.copy(_:)), keyEquivalent: "")
        copy.target = selection
      }
      return menu
    }

    @objc private func openEditor() { action() }
  }
}
