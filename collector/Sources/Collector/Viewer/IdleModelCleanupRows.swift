import CollectorCore
import SwiftUI

struct IdleModelCleanupRows: View {
  @StateObject private var state: IdleModelCleanupState
  let onChange: () -> Void

  init(delegate: AppDelegate, onChange: @escaping () -> Void) {
    _state = StateObject(wrappedValue: IdleModelCleanupState(cleanup: .init(in: delegate.config.dataDir)))
    self.onChange = onChange
  }

  var body: some View {
    ForEach(state.previews, id: \.folderName) { preview in
      let size = preview.bytes.formatted(.byteCount(style: .file, spellsOutZero: false).locale(AppLanguage.current.locale()))
      let remaining = preview.detached || preview.incomplete
      let label = remaining ? L10n.text(zh: "\(preview.name) 残留文件", en: "Leftover files for \(preview.name)") : preview.name
      SettingsRow {
        HStack {
          Text(size).monospacedDigit().foregroundStyle(Palette.muted)
          Button(state.removing == preview.folderName ? L10n.Settings.inProgress : L10n.Settings.remove + "…") {
            state.pending = preview
          }
            .disabled(state.removing != nil)
            .accessibilityLabel(L10n.text(zh: "移除 \(label)…", en: "Remove \(label)…"))
        }
        .alert(L10n.text(zh: "移除 \(label)（\(size)）？", en: "Remove \(label) (\(size))?"),
               isPresented: Binding(get: { state.pending?.folderName == preview.folderName },
                                    set: { if !$0 { state.pending = nil } }),
               presenting: state.pending) { confirmed in
          Button(L10n.Settings.remove) {
            Task { await state.remove(confirmed, onChange: onChange) }
          }
          Button(L10n.cancel, role: .cancel) {}
        } message: { _ in
          Text(remaining ? L10n.text(zh: "只移除未完成下载或上次移除时留下的文件，录音和文字会保留。",
                                      en: "Only files left by an interrupted download or removal will be removed. Recordings and transcripts stay intact.")
            : L10n.text(zh: "只移除这台 Mac 上的模型，录音和文字会保留，下次使用时需重新下载。",
                        en: "Only the model on this Mac will be removed. Recordings and transcripts stay intact. You’ll need to download the model again to use it."))
        }
      } label: {
        Text(L10n.text(zh: "\(preview.quality.title)转写模型", en: "\(preview.quality.title) transcription model"))
        Text(label).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
      }
    }
    if let warning = state.warning { SettingsMessage(text: warning) }
  }
}

/// A grouped form has no row to attach a refresh task to when all models
/// are busy. Keep checking while the settings page is mounted and visible.
@MainActor final class IdleModelCleanupState: ObservableObject {
  @Published private(set) var previews: [IdleModelCleanup.Preview] = []
  @Published var pending: IdleModelCleanup.Preview?
  @Published private(set) var removing: String?
  @Published private(set) var warning: String?
  private let cleanup: IdleModelCleanup
  private var refresh: Task<Void, Never>?

  init(cleanup: IdleModelCleanup) {
    self.cleanup = cleanup
    startRefreshing()
  }

  deinit { refresh?.cancel() }

  private func startRefreshing() {
    refresh = Task { [weak self, cleanup] in
      while !Task.isCancelled {
        if self?.pending == nil {
          let latest = await Task.detached(priority: .utility) { cleanup.previews() }.value
          guard !Task.isCancelled else { return }
          if self?.pending == nil, latest != self?.previews { self?.previews = latest }
        }
        await WindowVisibility.pause(.seconds(15))
      }
    }
  }

  func remove(_ confirmed: IdleModelCleanup.Preview, onChange: () -> Void) async {
    guard removing == nil else { return }
    refresh?.cancel()
    pending = nil
    removing = confirmed.folderName
    warning = nil
    await refresh?.value
    let outcome = await Task.detached(priority: .utility) { [cleanup] in cleanup.remove(confirmed) }.value
    removing = nil
    switch outcome {
    case .removed, .partial:
      previews.removeAll { $0.folderName == confirmed.folderName }
      if outcome == .partial {
        warning = L10n.text(zh: "部分文件未能移除，请核对剩余大小后重试。", en: "Some files remain. Check the remaining size and try again.")
      }
      onChange()
    case .changed:
      warning = L10n.text(zh: "模型或使用状态已变化，未移除。", en: "The model or its use changed. Nothing was removed.")
    case .failed:
      warning = L10n.text(zh: "未能安全移除模型，已保留文件。", en: "The model couldn’t be removed safely. Its files were kept.")
    }
    startRefreshing()
  }
}
