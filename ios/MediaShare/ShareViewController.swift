import SwiftUI
import UIKit

/// Only the selected providers and an encrypted inbox are available here.
/// No history, recognition model, network requests, or forced app launch.
final class ShareViewController: UIViewController {
  override func viewDidLoad() {
    super.viewDidLoad()
    let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
    let view = ShareForm(files: providers) { [weak self] saved in
      if saved { self?.extensionContext?.completeRequest(returningItems: nil) }
      else { self?.extensionContext?.cancelRequest(withError: CocoaError(.userCancelled)) }
    }
    let host = UIHostingController(rootView: view)
    addChild(host)
    self.view.addSubview(host.view)
    host.view.frame = self.view.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    host.didMove(toParent: self)
  }
}

private struct ShareForm: View {
  let files: [NSItemProvider]
  let finish: (Bool) -> Void
  @State private var title = ""
  @State private var note = ""
  @State private var occurredAt = Date()
  @State private var isPrivate = false
  @State private var saving = false
  @State private var batch: MediaBatch?
  @State private var saved = Set<Int>()
  @State private var issues: [Int: String] = [:]

  private func name(_ index: Int) -> String {
    if let name = files[index].suggestedName, !name.isEmpty { return name }
    let type = MediaInbox.kind(files[index])?.label ?? words("资料", "File")
    return "\(type) \(index + 1)"
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField(words("标题（选填）", "Title (optional)"), text: $title)
          TextField(words("说明（选填）", "Note (optional)"), text: $note, axis: .vertical).lineLimit(1...5)
          DatePicker(words("时间", "Time"), selection: $occurredAt, in: ...Date())
          Toggle(words("私密", "Private"), isOn: $isPrivate)
        } footer: {
          SwiftUI.Text(words("仅在这部 iPhone 上加密暂存。下次打开 Tacit 时，文件会加入时间线并在本机识别。",
                             "Encrypted on this iPhone. Open Tacit to add these files to the timeline and recognize them locally."))
        }.disabled(saving || !saved.isEmpty)
        Section {
          ForEach(files.indices, id: \.self) { index in
            HStack {
              Image(systemName: MediaInbox.kind(files[index])?.symbol ?? "doc")
                .foregroundStyle(Paper.muted).frame(width: 24).accessibilityHidden(true)
              VStack(alignment: .leading) {
                SwiftUI.Text(name(index)).lineLimit(2).truncationMode(.middle)
                if let message = issues[index] { SwiftUI.Text(message).font(.footnote).foregroundStyle(.secondary) }
              }
              Spacer()
              if saved.contains(index) {
                Image(systemName: "checkmark").accessibilityLabel(words("已暂存", "Queued"))
              }
            }
          }
        }
      }
      .navigationTitle(words("存到 Tacit", "Save to Tacit"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(saved.isEmpty ? words("取消", "Cancel") : words("完成", "Done")) { finish(!saved.isEmpty) }
            .disabled(saving)
        }
        ToolbarItem(placement: .confirmationAction) {
          if saving { ProgressView() }
          else {
            Button(issues.isEmpty ? words("保存", "Save") : words("重试", "Retry")) {
              saving = true
              Task { await save() }
            }.disabled(files.isEmpty)
          }
        }
      }
    }.tint(Paper.accent).interactiveDismissDisabled(saving)
  }

  @MainActor private func save() async {
    defer { saving = false }
    let selection = batch ?? MediaBatch(title: title, body: note, isPrivate: isPrivate, start: occurredAt)
    for index in files.indices where !saved.contains(index) {
      issues[index] = nil
      do {
        guard let inbox = try MediaInbox.shared(create: true) else { throw LocalError.key }
        try await inbox.accept(files[index], name: name(index), batch: selection, position: index)
        batch = selection
        saved.insert(index)
      } catch MediaFailure.unsupported {
        issues[index] = words("不支持这个文件格式", "Unsupported file format")
      } catch MediaFailure.tooLarge {
        issues[index] = words("单个文件不能超过 8 GiB", "Each file must be 8 GiB or smaller")
      } catch {
        issues[index] = words("未保存。请检查文件和可用空间，或打开 Tacit 导入。", "Couldn’t save. Check the file and free space or import from Tacit.")
      }
    }
    if saved.count == files.count { finish(true) }
  }
}
