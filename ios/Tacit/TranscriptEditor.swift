import SwiftUI
import UIKit
import UniformTypeIdentifiers

enum TranscriptEditorRequest: Identifiable {
  case text(SpokenLine)
  case speaker(SpokenLine)
  case name(SpokenLine, TranscriptSpeaker)
  case restoreText(SpokenLine)

  var line: SpokenLine {
    switch self {
    case .text(let line), .speaker(let line), .name(let line, _), .restoreText(let line): return line
    }
  }

  var id: UUID { line.id }

  var title: String {
    switch self {
    case .text: return words("改这句", "Edit sentence")
    case .speaker: return words("改说话人", "Change speaker")
    case .name: return words("这是谁", "Name this speaker")
    case .restoreText: return words("恢复原文", "Restore original wording")
    }
  }
}

struct TranscriptEditor: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  let talkID: UUID
  let request: TranscriptEditorRequest
  @State private var draft = ""
  @State private var previousName: String?
  @State private var example: VoiceExample?
  @State private var saving = false
  @State private var error: String?

  private var talk: Conversation? { phone.book.talks.first { $0.id == talkID } }

  var body: some View {
    NavigationStack {
      Form {
        if let talk {
          switch request {
          case .text:
            Section {
              TextEditor(text: $draft).frame(minHeight: 130).accessibilityLabel(request.title)
            }
          case .speaker(let line):
            Section {
              ForEach(talk.speakerChoices(for: line), id: \.label) { speaker in
                Button { save(.speaker(speaker)) } label: {
                  VStack(alignment: .leading, spacing: 4) {
                    SwiftUI.Text(talk.speakerLabel(speaker))
                    if talk.speakerName(speaker) != nil {
                      SwiftUI.Text(speaker.label).font(.footnote).foregroundStyle(Paper.muted)
                    }
                  }
                }
              }
              if line.speakerCorrection != nil {
                let original = talk.originalSpeaker(for: line)
                Button { save(.speaker(nil)) } label: {
                  VStack(alignment: .leading, spacing: 4) {
                    SwiftUI.Text(words("恢复原来的说话人", "Restore original speaker"))
                    SwiftUI.Text(talk.speakerLabel(original, for: line)).font(.footnote).foregroundStyle(Paper.muted)
                  }
                }
              }
            }
          case .name(let line, let speaker):
            TextField(speaker.label, text: $draft)
              .autocorrectionDisabled().textInputAutocapitalization(.words)
            VoiceEditorOptions(talk: talk, line: line, draft: $draft, example: $example)
            if previousName != nil {
              Button(words("恢复说话人编号", "Restore speaker number")) { save(.name(speaker, before: previousName, input: "")) }
            }
          case .restoreText(let line):
            SwiftUI.Text(line.originalText ?? "").font(Paper.body)
          }
        } else {
          SwiftUI.Text(words("这场对话已删除。", "Conversation removed."))
        }
        if let error { SwiftUI.Text(error).foregroundStyle(Paper.warning) }
      }.disabled(saving)
      .navigationTitle(request.title).toolbarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(words("取消", "Cancel")) { dismiss() }.disabled(saving)
        }
        ToolbarItem(placement: .confirmationAction) { saveButton }
      }
      .interactiveDismissDisabled(saving)
      .onAppear {
        switch request {
        case .text(let line): draft = line.effectiveText ?? ""
        case .name(_, let speaker):
          previousName = talk?.speakerName(speaker)
          draft = previousName ?? ""
        default: break
        }
      }
    }
  }

  @ViewBuilder
  private var saveButton: some View {
    if talk != nil {
      switch request {
      case .text(let line):
        Button(words("保存", "Save")) { save(.text(draft)) }
          .disabled(saving || TranscriptLineVersion.exact(TranscriptEdit.validText(draft), line.effectiveText))
      case .speaker: EmptyView()
      case .name(_, let speaker):
        Button(words("保存", "Save")) { save(.name(speaker, before: previousName, input: draft)) }
          .disabled(saving || (example == nil && TranscriptEdit.validName(draft) == (previousName ?? "")))
      case .restoreText:
        Button(words("恢复", "Restore")) { save(.text(nil)) }.disabled(saving)
      }
    }
  }

  private func save(_ change: TranscriptEdit) {
    guard !saving, let library = phone.library else { return }
    saving = true
    error = nil
    Task {
      defer { saving = false }
      do {
        var selection: VoiceExample?
        if case .name(_, _, let name) = change, !name.isEmpty, let example {
          selection = example
          try await library.prepareVoiceComparison()
        }
        try await library.editTranscript(talk: talkID, version: TranscriptLineVersion(line: request.line), change: change,
                                         remembering: selection)
        await phone.refresh()
        dismiss()
      } catch TranscriptEditError.invalidText {
        error = words("请输入一行文字，最多 1000 个字符。", "Enter one line of text, up to 1,000 characters.")
      } catch TranscriptEditError.invalidName {
        error = words("请用不超过 32 个字符的名字，且不要使用说话人编号。", "Enter a name of up to 32 characters without a speaker number.")
      } catch LocalError.changed {
        error = words("这句已变化。请关闭编辑并重新打开。", "This sentence changed. Close the editor and reopen it.")
        await phone.refresh()
      } catch where example != nil {
        self.error = words("没有保存，取消记住声音后可以只保存名字。", "Nothing saved. Turn off Remember to save only the name.")
      } catch {
        self.error = words("保存失败，请检查本机存储空间后重试。", "Couldn’t save. Check available storage and try again.")
      }
    }
  }
}

struct TranscriptShareSheet: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  let talkID: UUID
  // The summary owner can pass the current, revision-checked brief here.
  var summary: String? = nil
  @State private var whole = false
  @State private var copied: UUID?

  var body: some View {
    NavigationStack {
      Group {
        if let talk = phone.book.talks.first(where: { $0.id == talkID }),
           let preview = TranscriptPreview(talk, summary: summary) {
          let text = whole && !preview.whole.isEmpty ? preview.whole : preview.first
          VStack(alignment: .leading, spacing: 12) {
            if talk.isPrivate == true {
              Label(words("私密记录", "Private record"), systemImage: "lock")
                .font(.footnote).foregroundStyle(Paper.warning)
            }
            if !preview.whole.isEmpty {
              let scope = preview.fromSummary ? words("仅摘要", "Summary only") : words("仅第一段", "First paragraph")
              TranscriptChoice(original: $whole, scope: scope)
                .onChange(of: whole) { copied = nil }
            }
            ScrollView {
              if whole, !preview.whole.isEmpty {
                LazyVStack(alignment: .leading, spacing: 24) {
                  ForEach(Array(preview.turns.enumerated()), id: \.offset) { _, turn in
                    VStack(alignment: .leading, spacing: 6) {
                      if !turn.speaker.isEmpty {
                        SwiftUI.Text(turn.speaker).font(.subheadline.weight(.semibold)).foregroundStyle(Paper.ink)
                          .accessibilityAddTraits(.isHeader)
                      }
                      SwiftUI.Text(turn.text).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
                    }
                  }
                }.padding(.vertical, 8)
              } else {
                SwiftUI.Text(text).font(.system(.body, design: .serif)).foregroundStyle(Paper.text).lineSpacing(7)
                  .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 8)
              }
            }.id(whole)
          }.padding(20)
            .toolbar {
              ToolbarItemGroup(placement: .bottomBar) {
                Button {
                  Task { await copy(previewText: text) }
                } label: {
                  PaperCopyLabel(title: words("复制", "Copy"), copied: $copied)
                }
                Spacer()
                ShareLink(item: text) { Label(words("分享", "Share"), systemImage: "square.and.arrow.up") }
              }
            }
        } else {
          SwiftUI.Text(words("这场对话已删除。", "Conversation removed.")).foregroundStyle(Paper.muted)
        }
      }
      .navigationTitle(words("分享预览", "Share preview")).toolbarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(words("完成", "Done")) { dismiss() }
        }
      }
      .onChange(of: phone.book.revision) { copied = nil }
    }
  }

  private func copy(previewText: String) async {
    let copyWhole = whole
    guard let library = phone.library, let talk = await library.currentTranscriptTalk(talkID),
          let live = TranscriptPreview(talk, summary: summary),
          TranscriptLineVersion.exact(copyWhole ? live.whole : live.first, previewText), whole == copyWhole else {
      phone.report(LocalError.changed)
      await phone.refresh()
      return
    }
    copyTranscript(previewText)
    copied = UUID()
  }
}

@MainActor
func copyTranscript(_ text: String) {
  UIPasteboard.general.setItems([[UTType.plainText.identifier: text]], options: [.localOnly: true])
}
