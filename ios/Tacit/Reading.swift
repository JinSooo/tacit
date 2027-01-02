import SwiftUI

struct PlayButton: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(Phone.self) private var phone
  let id: UUID
  @ScaledMetric(relativeTo: .body) private var playSize: CGFloat = 30
  let time: String?
  let inPlayer: Bool

  init(id: UUID, at time: String? = nil, inPlayer: Bool = false) {
    self.id = id
    self.time = time
    self.inPlayer = inPlayer
  }

  var body: some View {
    let loading = phone.loadingClip == id
    let playing = phone.playing == id
    let selected = playing || loading
    let prominent = playing && !inPlayer
    let size = min(42, max(28, playSize))
    let label = loading ? words("取消回听", "Cancel playback") :
      playing ? words("停止回听", "Stop playback") : words("回听", "Play recording")
    Button {
      phone.play(id)
    } label: {
      Image(systemName: selected ? "stop.fill" : "play.fill")
        .font(.system(size: size * 0.4, weight: .medium))
        .contentTransition(.identity)
        .offset(x: selected ? 0 : 1)
        .foregroundStyle(prominent ? Paper.onAccent : loading ? Paper.accent : Paper.text)
        .frame(width: size, height: size)
        .background {
          Circle().fill(prominent ? Paper.accent : Paper.ink.opacity(0.06))
            .animation(reduceMotion ? nil : PaperMotion.quick, value: playing)
        }
        .frame(width: 48, height: 48).contentShape(Rectangle())
    }
    .accessibilityLabel([label, time].compactMap { $0 }.joined(separator: " "))
    .accessibilityHint(!selected && phone.status == .recording ?
      words("回听时会暂停录音", "Recording pauses during playback") : "")
  }
}

extension Conversation {
  // Direct search hits, playback and citations can all open below the header.
  func sentenceDate(_ line: SpokenLine) -> String? {
    Calendar.current.isDate(start, inSameDayAs: end) ? nil : line.start.calendarLabel(month: .abbreviated)
  }

  func sentenceTime(_ line: SpokenLine) -> String {
    (sentenceDate(line).map { $0 + " " } ?? "") + line.start.sentenceClock
  }

  var timeSpan: String {
    let first = start.clock, last = end.clock
    return first == last ? first : first + " – " + last
  }

  func transcriptionReason(confirmed: Bool) -> String {
    if pendingWatchAudio { return words("已保存，等待本机处理", "Saved. Waiting for on-device processing.") }
    if watchRecording != nil && lines.contains(where: { $0.failed && $0.cluster == WatchRecording.pending }) {
      return words("部分录音未能处理", "Some audio couldn’t be processed")
    }
    if lines.contains(where: { $0.failed }) { return words("转写没有返回文字", "No transcript available") }
    if awaitingText { return words("等待转写", "Waiting for transcription") }
    if watchRecording != nil {
      if !lines.contains(where: \.canPlay) {
        return words("原声已不在这台 iPhone 上", "Audio is no longer on this iPhone")
      }
      return words("可回听或在本机转写", "Play or transcribe on this iPhone")
    }
    if lines.contains(where: { $0.isQuietReply && $0.canPlay && !$0.manual && !$0.hasPublishedText(admitted: admitted) }) {
      return words("声音较轻，可先回听", "Quiet audio. Listen first.")
    }
    if !confirmed { return words("还未确认你的声音", "Your voice hasn’t been confirmed") }
    if lines.contains(where: \.matched) { return words("你的发言不足 20 秒", "You spoke for less than 20 seconds") }
    return words("没有认出你的声音", "Your voice wasn’t identified")
  }
}

struct TalkLink: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  let talk: Conversation
  var hit: SearchHit?
  var query = ""
  var repeatedExcerpt = false

  var body: some View {
    NavigationLink {
      ConversationPage(id: talk.id, target: hit?.line.id, query: query)
    } label: {
      if let hit {
        VStack(alignment: .leading, spacing: 8) {
          TimelineByline(start: talk.start, end: talk.end, showsDate: true) { source }
          let speaker = talk.speakerLabel(talk.effectiveSpeaker(for: hit.line), for: hit.line)
          if speaker.range(of: query, options: [.literal, .caseInsensitive]) != nil {
            MatchedText(value: speaker, query: query).lineLimit(1)
          }
          SearchExcerpt(value: hit.line.effectiveText ?? "", query: query)
          if let subject = talk.activityDescription ?? phone.intelligenceSummary(talk)?.title,
             subject != hit.line.effectiveText {
            SwiftUI.Text(subject).font(.footnote).foregroundStyle(Paper.muted).lineLimit(2)
          }
          if hit.count > 1 {
            SwiftUI.Text(words("\(hit.count) 处匹配", "\(hit.count) matches")).font(.footnote).foregroundStyle(Paper.muted)
          }
        }
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
      } else {
        let summary = talk.activityDescription == nil ? phone.intelligenceSummary(talk) : nil
        TimelineReadingRow(start: talk.start, end: talk.end) {
          source
        } headline: {
          if let description = talk.activityDescription {
            SwiftUI.Text(description).font(.headline).lineSpacing(4).foregroundStyle(Paper.ink).lineLimit(3)
          } else if let summary {
            SwiftUI.Text(summary.title).font(.headline).foregroundStyle(Paper.ink).lineLimit(2)
          } else if let excerpt = talk.excerpt {
            SwiftUI.Text(excerpt).font(.body).lineSpacing(4).foregroundStyle(Paper.ink)
              .lineLimit(repeatedExcerpt || typeSize.isAccessibilitySize ? nil : 3)
          } else {
            SwiftUI.Text(talk.preview ?? talk.transcriptionReason(confirmed: phone.book.confirmed))
              .font(Paper.body).foregroundStyle(Paper.muted).lineLimit(2)
          }
        } detail: {
          if let summary {
            SwiftUI.Text(summary.summary).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(4).lineLimit(3)
          }
        }
      }
    }.buttonStyle(.plain)
    .modifier(ActivityControls(talk: talk))
  }

  private var source: some View {
    HStack(spacing: 10) {
      if talk.pinned == true {
        Image(systemName: "star.fill").foregroundStyle(Paper.accent).accessibilityLabel(words("重点", "Highlight"))
      }
      if talk.isPrivate == true {
        Image(systemName: "lock.fill").accessibilityLabel(words("私密", "Private"))
      }
      if talk.watchRecording != nil {
        Label("Apple Watch", systemImage: "applewatch")
      } else if hit != nil {
        Label(words("手机录音", "Phone recording"), systemImage: "iphone")
      } else {
        Image("RecordingSource").resizable().scaledToFit()
          .frame(width: 17, height: 17).foregroundStyle(Paper.muted)
          .accessibilityLabel(repeatedExcerpt ? words("本机录音", "Local recording") : words("录音", "Recording"))
      }
    }
  }
}

struct SearchExcerpt: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let value: String
  let query: String

  var body: some View {
    let large = typeSize.isAccessibilitySize
    let leading = large ? 0 : (typeSize > .large ? 6 : 12)
    MatchedText(value: searchPreview(value, matching: query, leading: leading), query: query)
      .lineLimit(large ? 3 : 2)
  }
}

struct MatchedText: View {
  let value: String
  let query: String
  var current = false

  static func highlighted(_ value: String, query: String, current: Bool) -> AttributedString {
    var text = AttributedString(value)
    guard !query.isEmpty else { return text }
    var rest = value.startIndex..<value.endIndex
    while let range = value.range(of: query, options: [.literal, .caseInsensitive], range: rest),
          let converted = Range(range, in: text), range.upperBound > rest.lowerBound {
      text[converted].foregroundColor = current ? Paper.onAccent : Paper.ink
      text[converted].backgroundColor = current ? Paper.accent : Paper.searchMark
      if current { text[converted].underlineStyle = .single }
      rest = range.upperBound..<value.endIndex
    }
    return text
  }
  static func label(_ value: String, query: String, current: Bool = false) -> SwiftUI.Text {
    guard !query.isEmpty else { return SwiftUI.Text(value) }
    return SwiftUI.Text(highlighted(value, query: query, current: current))
  }
  var body: some View {
    Self.label(value, query: query, current: current)
      .font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
  }
}

/// Resolve a row by its position in the exact book that was searched. Retain
/// only the matches, not a second copy of every conversation in the library.
struct PhoneSearchResults {
  struct Row<Hit: Identifiable>: Identifiable where Hit.ID == UUID {
    let offset: Int
    let hit: Hit
    var id: UUID { hit.id }

    func resolve<Item: Identifiable>(in items: [Item]) -> Item? where Item.ID == UUID {
      guard items.indices.contains(offset), items[offset].id == id else { return nil }
      return items[offset]
    }
  }

  private let needle: String
  private let revision: Int
  let runs: [ReaderRun<Row<SearchHit>>]
  let media: [Row<MediaHit>]
  var isEmpty: Bool { runs.isEmpty && media.isEmpty }

  init?(book: Daybook, needle: String) {
    guard !needle.isEmpty else { return nil }
    self.needle = needle
    revision = book.revision
    var hits: [Row<SearchHit>] = []
    for (offset, talk) in book.talks.enumerated() {
      if offset.isMultiple(of: 32) && Task.isCancelled { return nil }
      if let hit = talk.firstHit(matching: needle) { hits.append(Row(offset: offset, hit: hit)) }
    }
    runs = ReaderRun.split(hits, canGroup: { _ in true })
    var files: [Row<MediaHit>] = []
    for (offset, file) in book.media.enumerated() {
      if offset.isMultiple(of: 32) && Task.isCancelled { return nil }
      if let hit = file.match(needle) { files.append(Row(offset: offset, hit: hit)) }
    }
    media = files
  }

  func current(query: String, revision: Int) -> Self? {
    query == needle && revision == self.revision ? self : nil
  }
}

struct SearchPage: View {
  @Environment(Phone.self) private var phone
  @State private var query = ""
  @State private var results: PhoneSearchResults?
  @State private var noMessages: String?
  @State private var noComputerResults: String?
  @FocusState private var focused: Bool

  var body: some View {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let visible = results?.current(query: needle, revision: phone.book.revision)
    VStack(spacing: 16) {
      HStack(spacing: 0) {
        Image(systemName: "magnifyingglass")
          .dynamicTypeSize(...DynamicTypeSize.accessibility1)
          .foregroundStyle(focused ? Paper.accent : Paper.muted)
          .padding(.trailing, 8).accessibilityHidden(true)
        PreferenceInput(words("搜索原话", "Search records"), text: $query)
          .autocorrectionDisabled().textInputAutocapitalization(.never).focused($focused)
          .submitLabel(.search).onSubmit { focused = false }
          .foregroundStyle(Paper.ink).padding(.vertical, 12)
        ClearInput(empty: query.isEmpty) { query = ""; focused = true }
      }
      .paperInput(focused: focused)
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 20) {
          if !needle.isEmpty {
            ForEach(visible?.media ?? []) { row in
              if let item = row.resolve(in: phone.book.media) {
                MediaSearchRow(item: item, hit: row.hit, query: needle)
              }
            }
            if !phone.book.weChatDays.isEmpty {
              WeChatSearchSection(query: needle, empty: { empty in noMessages = empty ? needle : nil })
            }
            if phone.connection.canView {
              ComputerSearchSection(query: needle, send: phone.connection.viewerRequest(phone), localDevice: phone.connection.lastDevice,
                                    localRecordIDs: phone.book.localRecordIDs) { empty in noComputerResults = empty ? needle : nil }
            }
          }
          if !needle.isEmpty && visible == nil {
            PaperLoading(words("正在查找…", "Looking up…"))
          } else if !needle.isEmpty && visible?.isEmpty == true &&
              (phone.book.weChatDays.isEmpty || noMessages == needle) &&
              (!phone.connection.canView || noComputerResults == needle) {
            SwiftUI.Text(words("这部手机上没有找到。", "No matches on this iPhone.")).foregroundStyle(Paper.muted)
          }
          ForEach(visible?.runs ?? []) { run in
            ReaderItems(items: run.compactMap { row in
              row.resolve(in: phone.book.talks).map { .recording(ReaderTalk(talk: $0, hit: row.hit)) }
            }, query: needle)
          }
        }
      }.scrollDismissesKeyboard(.immediately)
    }
    .padding(.horizontal, MobileLayout.gutter).padding(.top, 8)
    .page(words("搜索", "Search"))
    .onAppear { if query.isEmpty { focused = true } }
    .task(id: SearchKey(query: needle, revision: phone.book.revision)) {
      results = nil
      guard !needle.isEmpty else { return }
      do { try await Task.sleep(for: .milliseconds(160)) } catch { return }
      let book = phone.book
      let search = Task.detached(priority: .userInitiated) { PhoneSearchResults(book: book, needle: needle) }
      let found = await withTaskCancellationHandler { await search.value } onCancel: { search.cancel() }
      guard !Task.isCancelled else { return }
      results = found
    }
  }

  private struct SearchKey: Equatable {
    let query: String
    let revision: Int
  }
}

struct ConversationPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  let id: UUID
  let target: UUID?
  let query: String
  @State private var removal: ConversationRemoval?
  @State private var manual: Conversation?

  var body: some View {
    Group {
      if let talk = phone.book.talks.first(where: { $0.id == id }) {
        TranscriptReading(talk: talk, target: target, query: query,
                          requestTranscription: { manual = talk }, requestRemoval: {
                            removal = ConversationRemoval(talk, connected: phone.connection.name != nil)
                          })
      } else {
        SwiftUI.Text(words("这场对话已删除或暂时不可用。", "This conversation was removed or is temporarily unavailable.")).padding(20)
          .page(words("对话", "Conversation"))
      }
    }
    .confirmConversationRemoval($removal) { selected in
      Task { if await phone.delete(.conversation(selected)) { dismiss() } }
    }
    .confirmationDialog(words("补转这场还没有文字的录音？", "Transcribe the remaining audio in this conversation?"),
                        isPresented: Binding(get: { manual != nil }, set: { if !$0 { manual = nil } }),
                        titleVisibility: .visible, presenting: manual) { selected in
      Button(words("在本机转写", "Transcribe on this iPhone")) { phone.transcribe(selected) }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { _ in
      let explanation = words("即使没有认出你的声音，也会转写对方的话。", "Includes other speakers even if your voice wasn’t identified.")
      SwiftUI.Text([explanation, phone.downloadNotice].compactMap { $0 }.joined(separator: "\n"))
    }
  }
}
