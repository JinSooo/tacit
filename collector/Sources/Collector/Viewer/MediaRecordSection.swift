import CollectorCore
import SwiftUI

/// The player and the clickable transcript must always refer to the same original.
@MainActor struct MediaSelection {
  let item: ImportedMedia
  let playback: MediaPlayback?
  let transcript: MediaTranscript?
}

extension ImportedMedia.Match {
  var speechFocus: RecordSearchFocus? {
    if let versionId, ImportedMedia.validID(versionId), let lineIndex, lineIndex >= 0 {
      return RecordSearchFocus(version: versionId, query: phrase, participantLine: lineIndex)
    }
    guard let speechAtMs, speechAtMs >= 0 else { return nil }
    return RecordSearchFocus(version: recordId, query: phrase, mediaAtMs: speechAtMs)
  }
}

extension RecordSearchFocus {
  /// Recognition can have been retried since the user saw the source image.
  func selectedSpeech(in item: ImportedMedia) -> ImportedMedia.Cue? {
    guard item.id == version, let mediaAtMs, !query.isEmpty else { return nil }
    func normalized(_ text: String) -> String {
      text.precomposedStringWithCompatibilityMapping.lowercased()
        .split { $0 == " " || $0 == "\t" }.joined(separator: " ")
    }
    let phrase = normalized(query)
    return item.cues?.first {
      $0.kind == "speech" && $0.atMs == mediaAtMs && normalized($0.text).contains(phrase)
    }
  }
}

struct MediaRecordSection: View {
  let record: HistoryRecord
  let conversation: [String]
  let client: LocalMediaClient
  @Binding var selection: MediaSelection?
  var focus: RecordSearchFocus? = nil
  let recognitionFinished: () -> Void
  @Environment(ViewerStore.self) private var store
  @Environment(\.readingScale) private var scale
  @State private var related: [ImportedMedia] = []
  @State private var retrying = false
  @State private var problem: String?
  @State private var reload = 0

  private var primary: MediaSelection? { selection?.item.id == record.id ? selection : nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let primary {
        original(primary)
      } else if record.isImportedMedia && problem == nil {
        DelayedProgress(label: L10n.loadingOriginalRecords)
      }
      if let problem {
        HStack {
          Text(problem).foregroundStyle(Palette.attention)
          Button(L10n.retry) { reload += 1 }.buttonStyle(.quiet)
        }
      }
      if !related.isEmpty { MediaRows(items: related, client: client) }
    }
    .padding(.top, record.isImportedMedia || !related.isEmpty ? 12 : 0)
    .font(.system(size: TextSize.scaled(TextSize.body, scale)))
    .task(id: [reload, store.revision, store.contentRefresh]) { await load() }
    .onChange(of: record.body) {
      if let primary {
        selection = MediaSelection(item: primary.item, playback: primary.playback,
          transcript: MediaTranscript(item: primary.item, original: record.body ?? ""))
      }
    }
    .onDisappear {
      if let primary { primary.playback?.stop(); selection = nil }
      related = []
    }
  }

  @ViewBuilder private func original(_ selected: MediaSelection) -> some View {
    let item = selected.item
    if !item.hasOriginal {
      Text(MediaWords.unavailable).foregroundStyle(Palette.muted)
    } else if item.kind == .image {
      MediaPhotograph(item: item, client: client)
    } else if let playback = selected.playback {
      MediaPlayerControls(playback: playback, video: item.kind == .video)
      if let cue = focus?.selectedSpeech(in: item) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Button(L10n.text(zh: "语音 ", en: "Speech ") + ImportedMedia.Cue.clock(cue.atMs)) {
            playback.jump(to: cue)
          }.buttonStyle(.accentLink)
          Text(cue.text).lineLimit(3)
        }.frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    if item.state != .ready {
      HStack(spacing: 12) {
        Text(MediaWords.state(item.state)).foregroundStyle(item.state.canRetry ? Palette.attention : Palette.muted)
        if item.hasOriginal && item.state.canRetry {
          Button(MediaWords.retry) { retrying = true; reload += 1 }.buttonStyle(.accentLink).disabled(retrying)
        }
      }
    }
    if let projects = item.projects, !projects.isEmpty {
      Text(projects.joined(separator: " · ")).foregroundStyle(Palette.muted)
    }
    if let tags = item.tags, !tags.isEmpty {
      Text(tags.map { "#" + $0 }.joined(separator: "   ")).foregroundStyle(Palette.muted)
    }
    if let matches = item.matches, !matches.isEmpty {
      DisclosureGroup(L10n.text(zh: "画面和语音中的相同词句", en: "Words in both picture and speech")) {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(matches, id: \.phrase) { match in
            HStack(spacing: 12) {
              Text(match.phrase).lineLimit(1)
              if item.kind == .video, let playback = selected.playback {
                Button(L10n.text(zh: "画面 ", en: "Frame ") + ImportedMedia.Cue.clock(match.frameAtMs)) {
                  playback.play(at: match.frameAtMs)
                }.buttonStyle(.accentLink)
              }
              if match.recordId == item.id, let ms = match.speechAtMs, let playback = selected.playback {
                Button(L10n.text(zh: "语音 ", en: "Speech ") + ImportedMedia.Cue.clock(ms)) {
                  playback.play(at: ms)
                }.buttonStyle(.accentLink)
              } else if match.recordId != item.id, ImportedMedia.validID(match.recordId) {
                Button(speechLabel(match)) { store.openLinkedRecord(match.recordId, using: client, focus: match.speechFocus) }
                  .buttonStyle(.accentLink)
              }
            }
          }
        }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
      }
    }
    let targets = item.linkedRecords(for: record)
    ForEach(Array(targets.enumerated()), id: \.element) { index, id in
      Button(targets.count == 1 ? MediaWords.attachment : "\(MediaWords.attachment) \(index + 1)") {
        store.openLinkedRecord(id, using: client)
      }
      .buttonStyle(.accentLink)
    }
    let versions = (item.versions ?? []).filter { $0 != item.id && ImportedMedia.validID($0) }
    ForEach(Array(versions.enumerated()), id: \.element) { index, id in
      let title = L10n.text(zh: "查看其他版本", en: "View another version")
      Button(versions.count == 1 ? title : "\(title) \(index + 1)") {
        store.openLinkedRecord(id, using: client)
      }.buttonStyle(.accentLink)
    }
  }

  private func speechLabel(_ match: ImportedMedia.Match) -> String {
    let label = L10n.text(zh: "查看发言", en: "View speech")
    if let ms = match.speechAtMs { return label + " " + ImportedMedia.Cue.clock(ms) }
    if let raw = match.spokenAt, let date = try? Date(raw, strategy: .iso8601.time(includingFractionalSeconds: true)) {
      return label + " " + L10n.clock(date, seconds: true)
    }
    return label
  }

  private func load() async {
    problem = nil
    let requestedRetry = retrying
    do {
      if retrying {
        defer { retrying = false }
        try await client.retry(record.id)
      }
      repeat {
        let response = try await client.linked(to: record.id, conversation: conversation)
        guard !Task.isCancelled, client.isCurrent else { return }
        related = response.filter { $0.id != record.id }
        guard record.isImportedMedia else { return }
        guard let item = response.first(where: { $0.id == record.id }) else {
          primary?.playback?.stop()
          selection = nil
          problem = MediaWords.unavailable
          return
        }
        let prior = primary?.item.state ?? record.mediaState
        if primary?.item != item {
          let playback: MediaPlayback?
          if item.hasOriginal && item.kind != .image {
            playback = primary?.playback ?? MediaPlayback(item, client: client)
          } else {
            primary?.playback?.stop()
            playback = nil
          }
          selection = MediaSelection(item: item, playback: playback,
                                     transcript: MediaTranscript(item: item, original: record.body ?? ""))
        }
        if item.state != .processing {
          if prior == .processing || requestedRetry { recognitionFinished() }
          return
        }
        await WindowVisibility.pause(.seconds(4))
      } while !Task.isCancelled && client.isCurrent
    } catch {
      guard !Task.isCancelled, client.isCurrent else { return }
      if record.isImportedMedia || !related.isEmpty { problem = MediaWords.loadFailed }
    }
  }
}

private struct MediaPhotograph: View {
  let item: ImportedMedia
  let client: LocalMediaClient
  @State private var image: CGImage?
  @State private var enlarged = false
  @State private var failed = false
  @State private var reload = 0

  var body: some View {
    Group {
      if let image {
        Button { enlarged = true } label: {
          Image(decorative: image, scale: 2).resizable().scaledToFit()
            .frame(maxWidth: .infinity, maxHeight: 360, alignment: .leading)
        }
        .buttonStyle(.plain).accessibilityLabel(MediaWords.original)
        .sheet(isPresented: $enlarged) {
          MediaPhotoSheet(item: item, client: client, preview: image)
        }
      } else if failed {
        HStack {
          Text(MediaWords.loadFailed).foregroundStyle(Palette.attention)
          Button(L10n.retry) { reload += 1 }.buttonStyle(.quiet)
        }
      } else {
        DelayedProgress(label: L10n.loadingOriginalRecords)
      }
    }
    .task(id: reload) {
      failed = false
      let thumb = await MediaPreview.thumbnail(item, client: client, pixels: 1440)
      guard !Task.isCancelled, client.isCurrent else { return }
      image = thumb
      failed = thumb == nil
    }
  }
}

private struct MediaPhotoSheet: View {
  let item: ImportedMedia
  let client: LocalMediaClient
  let preview: CGImage
  @State private var image: CGImage?
  @State private var actualSize = false
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    let photo = image ?? preview
    VStack(spacing: 12) {
      HStack(spacing: 12) {
        Text(item.title).lineLimit(1).truncationMode(.middle)
        Spacer()
        Button(actualSize ? L10n.text(zh: "适合窗口", en: "Fit") : L10n.text(zh: "放大", en: "Zoom in")) {
          actualSize.toggle()
        }.buttonStyle(.quiet)
        Button(L10n.Settings.close) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
      }
      if actualSize {
        ScrollView([.horizontal, .vertical]) { Image(decorative: photo, scale: 1) }
      } else {
        Image(decorative: photo, scale: 1).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .padding(20).frame(width: 760, height: 540)
    .task { image = await MediaPreview.thumbnail(item, client: client, pixels: 4096) }
  }
}
