import SwiftUI
import Observation
import struct CollectorCore.ConversationLine
import struct CollectorCore.ConversationLineConflict
import struct CollectorCore.ConversationDetail
import struct CollectorCore.HistoryRecord
import enum CollectorCore.LineCorrectionFailure
import struct CollectorCore.HubBinding
import enum CollectorCore.ULID
import enum CollectorCore.LocalTime
import enum CollectorCore.L10n

@MainActor @Observable
final class ConversationLineEdit {
  struct Target {
    let root: String
    let index: Int
    let revision: String
    let body: String
    let line: ConversationLine
  }

  var target: Target
  var input: String
  var conflict: ConversationLineConflict?
  var needsRefresh = false
  var busy = false
  var error: String?
  let binding: HubBinding.Route?
  private var request: (revision: String, body: String, id: String, timestamp: String)?

  init(row: ConversationTranscript.RawLine, binding: HubBinding.Route?) {
    let line = ConversationLine(row.text)
    target = Target(root: row.record.id, index: row.index, revision: row.record.revisionId ?? row.record.id,
                    body: row.record.body, line: line)
    input = line.text
    self.binding = binding
  }

  var canSave: Bool {
    guard !busy else { return false }
    if needsRefresh { return conflict?.currentRevisionId != nil }
    return target.line.replacingText(with: input) != nil
  }

  func record(device: String, current: HistoryRecord) throws -> [String: Any] {
    let body = try ConversationLine.replace(in: target.body, revision: target.revision, expected: target.revision,
                                            index: target.index, original: target.line.text, input: input).get()
    if request?.revision != target.revision || !ConversationLine.exactly(request?.body ?? "", body) {
      request = (target.revision, body, ULID.make(), LocalTime.iso(Date()))
    }
    guard let request else { throw LineCorrectionFailure.invalid }
    return [
      "id": request.id, "schema": 1, "device": device, "source": "manual.correction", "kind": "event",
      "t_start": request.timestamp, "title": current.title, "body": request.body, "corrects": target.root,
      "capture": ["method": "manual"], "sensitivity": current.sensitivity ?? "normal",
      "context": ["extra": ["conversation_line_correction": [
        "expected_revision_id": target.revision, "line_index": target.index, "original_text": target.line.text,
      ]]],
    ]
  }

  func line(in record: ConversationDetail.Raw) -> ConversationLine? {
    let lines = (record.body as NSString).components(separatedBy: "\n")
    guard record.id == target.root, lines.indices.contains(target.index) else { return nil }
    let line = ConversationLine(lines[target.index])
    return ConversationLine.trimmed(line.text).isEmpty ? nil : line
  }

  @discardableResult
  func adopt(_ record: ConversationDetail.Raw) -> Bool {
    guard let line = line(in: record) else { return false }
    let revision = record.revisionId ?? record.id
    target = Target(root: target.root, index: target.index, revision: revision, body: record.body, line: line)
    conflict = ConversationLineConflict(currentRevisionId: revision, currentText: line.text)
    needsRefresh = false
    return true
  }
}

struct ConversationInlineLineEditor: View {
  @Bindable var edit: ConversationLineEdit
  let save: () -> Void
  let cancel: () -> Void
  @FocusState private var focused: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let conflict = edit.conflict {
        Text(L10n.conversationLineCurrent).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
        ScrollView {
          Text(conflict.currentText ?? L10n.recordNotFound)
            .font(.system(size: TextSize.body)).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(height: 38)
      }
      TextField(L10n.editConversationLine, text: $edit.input)
        .textFieldStyle(.roundedBorder)
        .font(.system(size: TextSize.body))
        .focused($focused)
        .disabled(edit.busy)
        .onSubmit { if edit.canSave { save() } }
      if let error = edit.error {
        Text(error).font(.system(size: TextSize.meta)).foregroundStyle(Palette.attention)
          .lineLimit(2).fixedSize(horizontal: false, vertical: true).help(error)
      }
      HStack(spacing: 8) {
        Spacer()
        Button(L10n.cancel, action: cancel).buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(edit.busy)
        Button(edit.needsRefresh ? L10n.retry : L10n.save, action: save)
          .buttonStyle(.accent).disabled(!edit.canSave)
          .disabledWhileComposing()
      }
    }
    .padding(.vertical, 8)
    .task { focused = true }
    .onKeyPress(.escape) {
      guard !edit.busy else { return .ignored }
      cancel()
      return .handled
    }
  }
}
