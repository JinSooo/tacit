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
  @State private var usageRevision = 0

  private struct Feedback {
    let text: String
    var warning = true
  }

  var body: some View {
    LocalStorageSection(directory: delegate.config.dataDir, revision: usageRevision)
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
      IdleModelCleanupRows(delegate: delegate) { usageRevision += 1 }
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
        } message: { preview in Text(L10n.Settings.savedAudioRemovalNote(Self.formatted(preview.bytes))) }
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

  fileprivate static func formatted(_ bytes: Int64) -> String {
    bytes.formatted(.byteCount(style: .file, spellsOutZero: false).locale(AppLanguage.current.locale()))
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
    defer { cacheBusy = false; usageRevision += 1 }
    do {
      let removed = try await delegate.clearLocalViewerCache()
      cacheFeedback = .init(text: L10n.Settings.spaceFreed(Self.formatted(removed)), warning: false)
    } catch { cacheFeedback = .init(text: L10n.Settings.spaceCleanupFailed) }
    await loadCache()
  }

  private func clearAudio(_ preview: AudioCoordinator.SavedAudio) async {
    audioBusy = true
    audioFeedback = nil
    defer { audioBusy = false; usageRevision += 1 }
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

/// The inventory is informational. Each cleanup action checks its own eligibility.
struct LocalStorageSection: View {
  let directory: URL
  let revision: Int
  @State var expanded = false
  @State private var retry = 0
  @State private var usage: Result<LocalStorageUsage, Error>?

  var body: some View {
    Section {
      SettingsRow(L10n.text(zh: "本机数据占用", en: "Data on this Mac")) {
        HStack {
          switch usage {
          case .success(let snapshot):
            Text(SpaceCleanupSettings.formatted(snapshot.total)).monospacedDigit()
            if snapshot.total > 0 {
              Button(expanded ? L10n.text(zh: "收起明细", en: "Hide details") : L10n.text(zh: "查看明细", en: "Show details")) {
                expanded.toggle()
              }
            }
          case .failure:
            Text(L10n.text(zh: "暂时无法统计", en: "Size unavailable")).foregroundStyle(Palette.muted)
            Button(L10n.Settings.retry) { retry += 1 }
          case nil:
            Text(L10n.text(zh: "正在计算…", en: "Calculating…")).foregroundStyle(Palette.muted)
          }
        }
      }
      if expanded, case .success(let snapshot) = usage {
        ForEach(LocalStorageUsage.Category.allCases, id: \.self) { category in
          if snapshot[category] > 0 {
            SettingsRow {
              Text(SpaceCleanupSettings.formatted(snapshot[category])).monospacedDigit().foregroundStyle(Palette.muted)
            } label: {
              Text(category.title)
              if category == .remoteAudio {
                Text(L10n.text(zh: "不包含在这台 Mac 的自动备份中", en: "Excluded from automatic backups on this Mac"))
                  .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
              }
            }
          }
        }
      }
    }
    .task(id: [revision, retry]) {
      usage = nil
      while !Task.isCancelled {
        do {
          let snapshot = try await LocalStorageUsage.read(in: directory)
          try Task.checkCancellation()
          usage = .success(snapshot)
        } catch {
          guard !Task.isCancelled else { return }
          usage = .failure(error)
        }
        await WindowVisibility.pause(.seconds(60))
      }
    }
  }
}

private extension LocalStorageUsage.Category {
  var title: String {
    switch self {
    case .models: L10n.text(zh: "本机模型", en: "Local models")
    case .history: L10n.text(zh: "历史记录与索引", en: "History and indexes")
    case .audio: L10n.text(zh: "录音", en: "Recordings")
    case .remoteAudio: L10n.text(zh: "连接其他电脑时的录音", en: "Recordings made while connected to another computer")
    case .frames: L10n.text(zh: "窗口截图", en: "Window screenshots")
    case .imports: L10n.text(zh: "导入的文件", en: "Imported files")
    case .other: L10n.text(zh: "其他数据", en: "Other data")
    }
  }
}
