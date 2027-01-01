import SwiftUI

private struct MediaSource: View {
  let item: MediaItem
  var named = false

  var body: some View {
    HStack(spacing: 6) {
      if item.batch.isPrivate {
        Image(systemName: "lock.fill").accessibilityLabel(words("私密", "Private"))
      }
      if named {
        Label(item.original.kind.label, systemImage: item.original.kind.symbol)
      } else {
        Image(systemName: item.original.kind.symbol).accessibilityLabel(item.original.kind.label)
      }
    }
  }
}

private extension View {
  func confirmMediaRemoval(_ selection: Binding<MediaItem?>, phone: Phone) -> some View {
    alert(words("删除这项导入？", "Delete this import?"),
          isPresented: Binding(get: { selection.wrappedValue != nil },
                               set: { if !$0 { selection.wrappedValue = nil } }),
          presenting: selection.wrappedValue) { item in
      Button(words("取消", "Cancel"), role: .cancel) {}
      Button(words("删除", "Delete"), role: .destructive) {
        guard let library = phone.library else { return }
        Task {
          do {
            try await library.deleteMedia(item.id)
            await phone.refresh()
          } catch { phone.report(error) }
        }
      }
    } message: { item in
      SwiftUI.Text(item.original.name + "\n" + words(
        "将永久删除这份本机副本、识别文字和所有关联。原文件和其他资料保留。按相同私密设置再次选择这个文件也不会恢复。",
        "This permanently deletes this copy, its text and all links. The source and other items stay intact. Selecting the file again with the same privacy setting won’t restore it."))
    }
  }
}

/// A caption must disappear as soon as either side changes, even while
/// recognition, a transcript edit or a deletion is still being displayed.
private struct WordMatches<Content: View>: View {
  let input: MediaWords
  @ViewBuilder var content: ([MediaWords.Match]) -> Content
  @State private var resolved: (MediaWords, [MediaWords.Match])?

  var body: some View {
    content(resolved?.0 == input ? resolved?.1 ?? [] : [])
      .task(id: input) {
        let work = Task.detached(priority: .utility) { [input] in input.matches() }
        let result = await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
        if !Task.isCancelled { resolved = (input, result) }
      }
  }
}

struct LinkedMedia: View {
  @Environment(Phone.self) private var phone
  @State private var choosing = false
  let target: MediaTarget

  var body: some View {
    let items = target.items(in: phone.book, linked: true)
    let speech = items.isEmpty || target.isPrivate ? [] : linkedSpeech()
    VStack(alignment: .leading, spacing: 4) {
      Button {
        phone.stopPlayback()
        choosing = true
      } label: {
        Label(words("关联资料", "Link media"), systemImage: "paperclip")
          .font(.body).foregroundStyle(Paper.accent).frame(minHeight: 44)
      }
      ForEach(items) { item in
        HStack(spacing: 4) {
          if speech.isEmpty || item.original.kind == .audio {
            link(item, match: nil)
          } else {
            WordMatches(input: MediaWords(cues: item.cues, linked: speech)) { matches in
              link(item, match: matches.first)
            }
          }
          Menu {
            Button(words("取消关联，保留资料", "Unlink and keep file")) { unlink(item.id) }
          } label: {
            ActionIcon(name: "ellipsis", label: words("管理关联", "Manage link"))
          }
        }
      }
    }
    .sheet(isPresented: $choosing) { NavigationStack { MediaImportPage(target: target) } }
  }

  private func linkedSpeech() -> [String] {
    switch target.owner {
    case .talk(let id):
      return phone.book.talks.first { $0.id == id && $0.isPrivate != true }?.transcript.compactMap(\.effectiveText) ?? []
    case .record(let id):
      return phone.book.media.first { $0.id == id && !$0.batch.isPrivate }?.cues.filter { $0.kind == .speech }.map(\.text) ?? []
    }
  }

  private func link(_ item: MediaItem, match: MediaWords.Match?) -> some View {
    NavigationLink {
      MediaDetailPage(id: item.id, query: match?.phrase ?? "", target: match?.frame)
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        PreferenceLabel(item.title, item.original.kind.symbol)
        if !item.batch.title.isEmpty { PreferenceNote(item.original.name) }
        if let match {
          PreferenceNote(words("语音中也提到「\(match.phrase)」", "Also spoken here: “\(match.phrase)”"))
        }
      }
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
    }.buttonStyle(.plain)
  }

  private func unlink(_ id: UUID) {
    guard let library = phone.library else { return }
    Task {
      do {
        try await library.unlinkMedia(id, from: target)
        await phone.refresh()
      } catch { phone.report(error) }
    }
  }
}

private struct MediaLink<Content: View>: View {
  @Environment(Phone.self) private var phone
  @State private var removal: MediaItem?
  let item: MediaItem
  var query = ""
  var cue: Int?
  @ViewBuilder var label: () -> Content

  var body: some View {
    NavigationLink { MediaDetailPage(id: item.id, query: query, target: cue) } label: { label() }
      .buttonStyle(.plain)
      .contextMenu {
        Button(role: .destructive) { removal = item } label: {
          Label(words("删除这项导入…", "Delete import…"), systemImage: "trash")
        }
      }
      .confirmMediaRemoval($removal, phone: phone)
  }
}

struct MediaTimelineRow: View {
  let group: MediaGroup

  var body: some View {
    let item = group.first
    if group.items.count == 1 {
      MediaLink(item: item) {
        TimelineReadingRow(start: item.start) {
          MediaSource(item: item)
        } headline: {
          SwiftUI.Text(item.title).font(.headline).foregroundStyle(Paper.ink).lineLimit(2)
        } detail: {
          if !item.excerpt.isEmpty { MatchedText(value: item.excerpt, query: "").lineLimit(2) }
          status(item)
        }
      }
    } else {
      DisclosureGroup {
        LazyVStack(alignment: .leading, spacing: 8) {
          ForEach(group.items) { member in
            MediaLink(item: member) {
              HStack {
                VStack(alignment: .leading, spacing: 4) {
                  PreferenceLabel(member.original.name, member.original.kind.symbol)
                  status(member)
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.footnote).foregroundStyle(Paper.muted)
                  .accessibilityHidden(true)
              }.frame(minHeight: 44).contentShape(Rectangle())
            }
          }
        }.padding(.leading, 16).padding(.bottom, 12)
      } label: {
        TimelineReadingRow(start: item.start) {
          if item.batch.isPrivate { Image(systemName: "lock.fill").accessibilityLabel(words("私密", "Private")) }
          Image(systemName: "rectangle.stack").accessibilityLabel(words("导入", "Import"))
        } headline: {
          SwiftUI.Text(group.title)
            .font(.headline).foregroundStyle(Paper.ink).lineLimit(2)
        } detail: {
          if !item.batch.body.isEmpty { MatchedText(value: item.batch.body, query: "").lineLimit(2) }
          if let failed = group.items.first(where: { $0.state.canRetry }) { status(failed) }
          else if let pending = group.items.first(where: { $0.state == .processing }) { status(pending) }
        }
      }
      .disclosureGroupStyle(PaperDisclosureStyle(itemCount: group.items.count, inlineTab: true))
    }
  }

  @ViewBuilder private func status(_ item: MediaItem) -> some View {
    if item.state != .ready {
      SwiftUI.Text(item.status).font(.footnote).foregroundStyle(item.state.canRetry ? Paper.warning : Paper.muted)
    }
  }
}

struct MediaSearchRow: View {
  let item: MediaItem
  let hit: MediaHit
  let query: String

  var body: some View {
    MediaLink(item: item, query: query, cue: hit.cue) {
      VStack(alignment: .leading, spacing: 8) {
        TimelineByline(start: item.start, end: nil, showsDate: true) {
          MediaSource(item: item, named: true)
          if let cue = hit.cue, item.original.kind != .image, item.cues.indices.contains(cue) {
            SwiftUI.Text(MediaPlayback.clock(Double(item.cues[cue].atMS) / 1000)).monospacedDigit()
          }
        }
        MatchedText.label(item.title, query: query).font(.headline).foregroundStyle(Paper.ink).lineLimit(2)
        if !item.batch.title.isEmpty {
          MatchedText.label(item.original.name, query: query).font(.footnote).foregroundStyle(Paper.muted).lineLimit(2)
        }
        if !hit.excerpt.isEmpty, hit.excerpt != item.original.name { SearchExcerpt(value: hit.excerpt, query: query) }
      }.frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
    }
  }
}

struct MediaDetailPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  let id: UUID
  var query = ""
  var target: Int?
  @State private var removal: MediaItem?
  @State private var player: MediaPlayback?
  @State private var photo: CGImage?
  @State private var previewFailed = false

  private var item: MediaItem? { phone.book.media.first { $0.id == id } }

  var body: some View {
    Group {
      if let item {
        VStack(spacing: 0) {
          // Keep playback controls and end notifications alive even when a
          // search result scrolls to a cue far beyond the first screen.
          if let player {
            MediaPlaybackView(playback: player).padding(.horizontal, 20).padding(.top, 8)
          }
          details(item)
        }
        .page(item.title) {
          Menu {
            Button(role: .destructive) {
              player?.pause(phone)
              removal = item
            } label: { Label(words("删除这项导入…", "Delete import…"), systemImage: "trash") }
          } label: { ActionIcon(name: "ellipsis", label: words("更多", "More")) }
        }
      }
    }
    .confirmMediaRemoval($removal, phone: phone)
    .onChange(of: item == nil, initial: true) { if item == nil { dismiss() } }
    .onDisappear { player?.pause(phone) }
  }

  private func details(_ item: MediaItem) -> some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 18) {
          TimelineByline(start: item.start, end: nil, showsDate: true) { MediaSource(item: item, named: true) }
          if !item.batch.title.isEmpty {
            MatchedText(value: item.original.name, query: query).textSelection(.enabled)
          }
          if !item.batch.body.isEmpty {
            MatchedText(value: item.batch.body, query: query).textSelection(.enabled)
          }
          if player == nil { preview(item) }
          status(item)
          if item.original.kind == .video, let player {
            WordMatches(input: MediaWords(cues: item.cues)) { matches in
              if !matches.isEmpty { pairedTimes(item, matches, player) }
            }
          }
          LinkedMedia(target: MediaTarget(item))
          ForEach(item.cues.indices, id: \.self) { index in
            cueRow(item.cues[index], index: index).id(index)
          }
        }.padding(20)
      }
      .task(id: id) {
        await prepare(item)
        if let target, player != nil, item.cues.indices.contains(target), !Task.isCancelled {
          proxy.scrollTo(target, anchor: .center)
        }
      }
    }
  }

  @ViewBuilder private func preview(_ item: MediaItem) -> some View {
    if let photo {
      Image(decorative: photo, scale: 1).resizable().scaledToFit()
        .accessibilityLabel(item.original.name)
    } else if previewFailed {
      SwiftUI.Text(words("这台 iPhone 无法预览这个文件。", "This iPhone can’t preview this file."))
        .font(Paper.body).foregroundStyle(Paper.warning)
    } else { PaperLoading(words("正在打开…", "Opening…")) }
  }

  private func prepare(_ item: MediaItem) async {
    guard let library = phone.library, player == nil, photo == nil else { return }
    do {
      let reader = MediaReader(item.original, vault: library.vault)
      if item.original.kind == .image {
        let image = try await Task.detached(priority: .userInitiated) { try reader.image() }.value
        if !Task.isCancelled { photo = image }
      } else {
        let start = target.flatMap { item.cues.indices.contains($0) ? item.cues[$0].atMS : nil } ?? 0
        let playback = try await MediaPlayback(reader: reader, startMS: start)
        if !Task.isCancelled { player = playback }
      }
    } catch { previewFailed = true }
  }

  @ViewBuilder private func status(_ item: MediaItem) -> some View {
    if item.state == .processing { PaperLoading(item.status) }
    if item.state.canRetry {
      VStack(alignment: .leading, spacing: 8) {
        SwiftUI.Text(item.failure?.message ?? item.status).font(Paper.body).foregroundStyle(Paper.warning)
        Button(words("重试识别", "Retry recognition")) {
          guard let library = phone.library else { return }
          Task {
            do {
              try await library.retryMedia(id)
              await phone.refresh()
              phone.scheduleMedia()
            } catch { phone.report(error) }
          }
        }.buttonStyle(PaperActionStyle())
      }
    }
    if item.state == .ready && item.cues.isEmpty {
      PreferenceNote(words("没有识别出文字。", "No text recognized."))
    }
  }

  private func pairedTimes(_ item: MediaItem, _ matches: [MediaWords.Match], _ player: MediaPlayback) -> some View {
    DisclosureGroup(words("画面和语音中的相同词句", "Words on screen and in speech")) {
      ForEach(matches, id: \.phrase) { match in
        VStack(alignment: .leading, spacing: 2) {
          SwiftUI.Text(match.phrase).font(Paper.body)
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) { locations(item, match, player) }
            VStack(alignment: .leading, spacing: 0) { locations(item, match, player) }
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }
    }.tint(Paper.accent)
  }

  @ViewBuilder private func locations(_ item: MediaItem, _ match: MediaWords.Match, _ player: MediaPlayback) -> some View {
    ForEach([match.frame, match.speech], id: \.self) { index in
      let cue = item.cues[index]
      let label = cue.kind == .ocr ? words("画面", "Frame") : words("语音", "Speech")
      let atMS = index == match.frame ? match.frameAtMS : cue.atMS
      Button { play(atMS, player) } label: {
        SwiftUI.Text(label + " " + MediaPlayback.clock(Double(atMS) / 1000))
          .monospacedDigit().frame(minHeight: 44)
      }
    }
  }

  private func play(_ atMS: Int, _ player: MediaPlayback) {
    player.seek(to: Double(atMS) / 1000)
    if !player.active { Task { await player.play(phone) } }
  }

  @ViewBuilder private func cueRow(_ cue: MediaCue, index: Int) -> some View {
    let text = MatchedText(value: cue.text, query: query, current: target == index).textSelection(.enabled)
    if let player {
      VStack(alignment: .leading, spacing: 2) {
        Button {
          play(cue.atMS, player)
        } label: {
          HStack(spacing: 6) {
            Image(systemName: "play.fill").accessibilityHidden(true)
            SwiftUI.Text(MediaPlayback.clock(Double(cue.atMS) / 1000)).monospacedDigit()
            SwiftUI.Text(cue.kind == .ocr ? words("画面文字", "On screen") : words("语音", "Speech"))
          }.font(Paper.body).frame(minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityHint(words("从这里播放", "Play from here"))
        text
      }
    } else { text }
  }
}
