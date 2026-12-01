import SwiftUI
import CollectorCore

struct SpaceCleanupSettings: View {
  let delegate: AppDelegate
  let route: HubBinding.Route?
  @State private var cacheBytes: Int64?
  @State private var audio: AudioCoordinator.SavedAudio?
  @State private var cacheBusy = false
  @State private var audioBusy = false
  @State private var checking = false
  @State private var checkedHistory = false
  @State private var audioLoaded = false
  @State private var showAudioConfirmation = false
  @State private var cacheFeedback: Feedback?
  @State private var audioFeedback: Feedback?

  private struct Feedback {
    let text: String
    var warning = true
  }

  var body: some View {
    Section {
      SettingsRow {
        HStack {
          byteCount(cacheBytes)
          Button(cacheBusy ? L10n.Settings.inProgress : L10n.Settings.clearCache) { Task { await clearCache() } }
            .disabled(cacheBusy || (cacheBytes ?? 0) == 0)
        }
      } label: {
        Text(L10n.Settings.viewerCache)
        Text(L10n.Settings.viewerCacheNote).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
      }
      if let cacheFeedback { SettingsMessage(text: cacheFeedback.text, warning: cacheFeedback.warning) }
      SettingsRow(L10n.Settings.savedOriginalAudio) {
        HStack {
          byteCount(audio?.bytes)
          if audioLoaded && (audio == nil || audio?.needsCheck == true) {
            Button(checking ? L10n.Settings.checking : L10n.Settings.checkSavedTranscripts) { Task { await checkAudio() } }
              .disabled(checking || audioBusy)
          }
          Button(audioBusy ? L10n.Settings.inProgress : L10n.Settings.deleteEllipsis, role: .destructive) {
            showAudioConfirmation = true
          }
          .disabled(checking || audioBusy || (audio?.bytes ?? 0) == 0)
        }
        .alert(L10n.Settings.confirmSavedAudioRemoval, isPresented: $showAudioConfirmation, presenting: audio) { preview in
          Button(L10n.Settings.delete, role: .destructive) { Task { await clearAudio(preview) } }
          Button(L10n.cancel, role: .cancel) {}
        } message: { _ in Text(L10n.Settings.savedAudioRemovalNote) }
      }
      if let audioFeedback { SettingsMessage(text: audioFeedback.text, warning: audioFeedback.warning) }
    } header: { Text(L10n.Settings.spaceCleanup) }
    .task(id: route) {
      cacheBytes = nil
      audio = nil
      checkedHistory = false
      audioLoaded = false
      showAudioConfirmation = false
      while !Task.isCancelled {
        if !cacheBusy { await loadCache() }
        if !checkedHistory, !checking, !audioBusy, !showAudioConfirmation { await loadAudio() }
        await WindowVisibility.pause(.seconds(15))
      }
    }
  }

  private func byteCount(_ bytes: Int64?) -> some View {
    Text(bytes.map(Self.formatted) ?? "–").monospacedDigit().foregroundStyle(Palette.muted)
  }

  private static func formatted(_ bytes: Int64) -> String {
    let format = ByteCountFormatter()
    format.countStyle = .file
    format.allowsNonnumericFormatting = false
    return format.string(fromByteCount: bytes)
  }

  private func loadCache() async {
    do {
      let bytes = try await delegate.viewerDataSource.reclaimableCacheBytes()
      guard !Task.isCancelled else { return }
      cacheBytes = bytes
      if cacheFeedback?.text == L10n.Settings.spaceCheckFailed { cacheFeedback = nil }
    } catch {
      guard !Task.isCancelled else { return }
      cacheBytes = nil
      cacheFeedback = .init(text: L10n.Settings.spaceCheckFailed)
    }
  }

  private func loadAudio() async {
    do {
      let updated = try await delegate.audio.reclaimableAudio()
      guard !Task.isCancelled, !showAudioConfirmation, !checking else { return }
      audio = updated
      audioLoaded = true
      if audioFeedback?.text == L10n.Settings.spaceCheckFailed { audioFeedback = nil }
    } catch AudioError.busy {
      return
    } catch {
      guard !Task.isCancelled else { return }
      audio = nil
      audioLoaded = true
      audioFeedback = .init(text: L10n.Settings.spaceCheckFailed)
    }
  }

  private func checkAudio() async {
    checking = true
    audioFeedback = nil
    defer { checking = false }
    do {
      audio = try await delegate.audio.reclaimableAudio(checkingHistoryWith: delegate.api)
      checkedHistory = true
    } catch AudioError.busy {
      audioFeedback = .init(text: L10n.Settings.audioCleanupBusy)
    } catch {
      audioFeedback = .init(text: L10n.Settings.spaceCheckFailed)
    }
  }

  private func clearCache() async {
    guard !cacheBusy else { return }
    cacheBusy = true
    cacheFeedback = nil
    defer { cacheBusy = false }
    do {
      let removed = try await delegate.clearLocalViewerCache()
      cacheFeedback = .init(text: L10n.Settings.spaceFreed(Self.formatted(removed)), warning: false)
    } catch { cacheFeedback = .init(text: L10n.Settings.spaceCleanupFailed) }
    await loadCache()
  }

  private func clearAudio(_ preview: AudioCoordinator.SavedAudio) async {
    audioBusy = true
    audioFeedback = nil
    defer { audioBusy = false }
    do {
      let removed = try await delegate.audio.clearSavedAudio(preview, api: delegate.api)
      checkedHistory = false
      await loadAudio()
      audioFeedback = removed == 0 && preview.bytes > 0
        ? .init(text: L10n.Settings.savedAudioChanged)
        : .init(text: L10n.Settings.spaceFreed(Self.formatted(removed)), warning: false)
    } catch AudioError.busy {
      audioFeedback = .init(text: L10n.Settings.audioCleanupBusy)
    } catch {
      checkedHistory = false
      await loadAudio()
      audioFeedback = .init(text: L10n.Settings.spaceCleanupFailed)
    }
  }
}
