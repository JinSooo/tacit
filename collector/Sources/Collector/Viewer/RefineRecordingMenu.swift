import AudioStore
import CollectorCore
import SwiftUI

/// Scoped to this conversation. A one-off choice never changes the recording preferences.
struct RefineRecordingMenu: View {
  let roots: [String]
  let route: HubBinding.Route
  let coordinator: AudioCoordinator
  let stop: () -> Void
  let refresh: (ConversationDetail) -> Void
  @Environment(ViewerStore.self) private var store
  private struct Choice {
    let quality: TranscriptionQuality
    let download: Bool
  }
  @State private var pending: Choice?
  @State private var running = false
  @State private var notice: String?
  @State private var visible = false

  private var title: String { L10n.text(zh: "重新转写", en: "Transcribe again") }
  var body: some View {
    Group {
      if running {
        HStack(spacing: 6) {
          ProgressView().controlSize(.small)
          Text(L10n.text(zh: "正在重新转写…", en: "Transcribing…"))
        }.foregroundStyle(.secondary)
      } else {
        Menu(title) {
          ForEach([TranscriptionQuality.precise, .high], id: \.self) { level in
            Button(level.title + " · " + (level.model?.name ?? "") +
                   (level.isInstalled(coordinator.config) ? "" : " ↓ " + level.size)) {
              pending = Choice(quality: level, download: !level.isInstalled(coordinator.config))
            }
          }
        }
        .menuStyle(.borderlessButton).fixedSize()
        .confirmationDialog(title, isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                            titleVisibility: .visible, presenting: pending) { choice in
          Button(choice.download ? L10n.text(zh: "下载并转写", en: "Download and transcribe") : title) { start(choice) }
        } message: { choice in
          let quality = choice.quality
          let download = choice.download ? L10n.text(zh: "需下载 \(quality.size)。", en: "Requires a \(quality.size) download. ") : ""
          Text(download + L10n.text(zh: "用「\(quality.title)」处理这台 Mac 上仍有原声、能定位到原句且未经手动修改的部分。只更新可读稿，原文和默认设置不变。",
            en: "Use \(quality.title) for unedited parts with original audio and sentence timings on this Mac. Only the reading copy changes. The original and your defaults stay the same."))
        }
      }
    }
    .font(.system(size: TextSize.meta))
    .onAppear { visible = true }
    .onDisappear { visible = false }
    .alert(title, isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
      Button(L10n.text(zh: "好", en: "OK")) { notice = nil }
    } message: { Text(notice ?? "") }
  }

  private func start(_ choice: Choice) {
    guard !running, let first = roots.first, store.api.currentBinding == route else { return }
    running = true
    stop()
    Task { @MainActor in
      defer { running = false }
      var partial = false
      do {
        try await coordinator.refineRecording(roots, quality: choice.quality, allowDownload: choice.download, on: route)
      } catch AudioModelDownload.PreparationError.downloadRequired {
        if visible, store.api.currentBinding == route { pending = Choice(quality: choice.quality, download: true) }
        return
      } catch AudioCoordinator.RefinementError.partial {
        partial = true
      } catch AudioError.busy {
        notice = L10n.text(zh: "正在处理其他录音，请稍后重试。", en: "Processing another recording. Try again shortly.")
        return
      } catch {
        notice = L10n.text(zh: "未能重新转写，已保留原稿。", en: "Could not transcribe again. Your previous text is unchanged.")
        return
      }
      guard visible, store.api.currentBinding == route else { return }
      guard let fresh = try? await store.dataSource.conversation(first) else {
        notice = L10n.text(zh: "可读稿已更新，请重新打开这场对话。", en: "Reading copy updated. Reopen the conversation.")
        return
      }
      guard visible, store.api.currentBinding == route else { return }
      refresh(fresh)
      if partial {
        notice = L10n.text(zh: "部分内容已更新，其余保留原稿。", en: "Some parts were updated. The rest were left unchanged.")
      }
    }
  }
}
