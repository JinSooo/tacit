import SwiftUI

struct PlayButton: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(Phone.self) private var phone
  let id: UUID
  @ScaledMetric(relativeTo: .body) private var playSize: CGFloat = 30
  private let action: (() -> Void)?

  init(id: UUID) {
    self.id = id
    action = nil
  }

  init(id: UUID, action: @escaping () -> Void) {
    self.id = id
    self.action = action
  }

  var body: some View {
    let playing = phone.playing == id
    let size = min(42, max(28, playSize))
    Button {
      if let action { action() } else { phone.play(id) }
    } label: {
      Image(systemName: playing ? "stop.fill" : "play.fill")
        .font(.system(size: size * 0.4, weight: .medium))
        .contentTransition(.identity)
        .offset(x: playing ? 0 : 1)
        .foregroundStyle(playing ? Paper.onAccent : Paper.text)
        .frame(width: size, height: size)
        .background(playing ? Paper.accent : Paper.ink.opacity(0.06), in: Circle())
        .animation(reduceMotion ? nil : PaperMotion.quick, value: playing)
        .frame(width: 48, height: 48).contentShape(Rectangle())
        .accessibilityLabel(playing ? words("停止回听", "Stop playback") : words("回听", "Play recording"))
    }
  }
}

extension Conversation {
  var timeSpan: String {
    let first = start.clock, last = end.clock
    return first == last ? first : first + " – " + last
  }

  var reason: String {
    if lines.contains(where: { $0.failed }) { return words("转写没有返回文字", "No transcript available") }
    if awaitingText { return words("等待转写", "Waiting for transcription") }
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

  var body: some View {
    NavigationLink {
      ConversationPage(id: talk.id, target: hit?.line.id, query: query)
    } label: {
      VStack(alignment: .leading, spacing: 8) {
        TimelineByline(start: talk.start, end: talk.end, showsDate: hit != nil) {
          HStack(spacing: 10) {
            if talk.pinned == true {
              Image(systemName: "star.fill").foregroundStyle(Paper.accent).accessibilityLabel(words("重点", "Highlight"))
            }
            if talk.isPrivate == true {
              Image(systemName: "lock.fill").accessibilityLabel(words("私密", "Private"))
            }
            Image(systemName: "waveform").accessibilityLabel(words("录音", "Recording"))
          }
        }
        if let hit {
          let speaker = talk.speakerLabel(talk.effectiveSpeaker(for: hit.line))
          if speaker.range(of: query, options: [.literal, .caseInsensitive]) != nil {
            MatchedText(value: speaker, query: query).lineLimit(1)
          }
          SearchExcerpt(value: hit.line.effectiveText ?? "", query: query)
          if hit.count > 1 {
            SwiftUI.Text(words("\(hit.count) 处匹配", "\(hit.count) matches")).font(.footnote).foregroundStyle(Paper.muted)
          }
        } else if let description = talk.activityDescription {
          SwiftUI.Text(description).font(.headline).lineSpacing(4).foregroundStyle(Paper.ink).lineLimit(3)
        } else if let summary = phone.intelligenceSummary(talk) {
          SwiftUI.Text(summary.title).font(.headline).foregroundStyle(Paper.ink).lineLimit(2)
          SwiftUI.Text(summary.summary).font(Paper.body).foregroundStyle(Paper.text).lineLimit(3)
        } else if let excerpt = talk.excerpt {
          SwiftUI.Text(excerpt).font(Paper.quote).lineSpacing(5).foregroundStyle(Paper.ink)
            .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
        } else {
          SwiftUI.Text(talk.preview ?? talk.reason).font(Paper.body).foregroundStyle(Paper.muted).lineLimit(2)
        }
      }.frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
    }.buttonStyle(.plain)
    .modifier(ActivityControls(talk: talk))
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

struct SearchPage: View {
  @Environment(Phone.self) private var phone
  @State private var query = ""
  @State private var hits: [SearchHit] = []
  @State private var searching = false
  @State private var noMessages: String?
  @State private var noComputerResults: String?
  @FocusState private var focused: Bool

  var body: some View {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    VStack(spacing: 20) {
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
            WeChatSearchSection(query: needle) { empty in noMessages = empty ? needle : nil }
            if phone.connection.canView {
              ComputerSearchSection(query: needle, send: phone.connection.viewerRequest(phone), localDevice: phone.connection.lastDevice,
                                    localRecordIDs: phone.book.localRecordIDs) { empty in noComputerResults = empty ? needle : nil }
            }
          }
          if !needle.isEmpty && searching {
            PaperLoading(words("正在查找…", "Looking up…"))
          } else if !needle.isEmpty && hits.isEmpty &&
              (phone.book.weChatDays.isEmpty || noMessages == needle) &&
              (!phone.connection.canView || noComputerResults == needle) {
            SwiftUI.Text(words("这部手机上没有找到。", "No matches on this iPhone.")).foregroundStyle(Paper.muted)
          }
          ForEach(hits) { hit in
            if let talk = phone.book.talks.first(where: { $0.id == hit.id }) {
              TalkLink(talk: talk, hit: hit, query: needle)
            }
          }
        }
      }.scrollDismissesKeyboard(.immediately)
    }
    .padding(.horizontal, 20).padding(.top, 8)
    .page(words("搜索", "Search"))
    .onAppear { if query.isEmpty { focused = true } }
    .task(id: SearchKey(query: needle, revision: phone.book.revision)) {
      hits = []
      guard !needle.isEmpty else { searching = false; return }
      searching = true
      do { try await Task.sleep(for: .milliseconds(160)) } catch { return }
      let book = phone.book
      let found = await Task.detached(priority: .userInitiated) { book.search(needle) }.value
      guard !Task.isCancelled else { return }
      hits = found
      searching = false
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
  @State private var removal = false
  @State private var manual: Conversation?

  var body: some View {
    Group {
      if let talk = phone.book.talks.first(where: { $0.id == id }) {
        TranscriptReading(talk: talk, target: target, query: query,
                          requestTranscription: { manual = talk }, requestRemoval: { removal = true })
      } else {
        SwiftUI.Text(words("这场对话已删除或暂时不可用。", "This conversation was removed or is temporarily unavailable.")).padding(20)
          .page(words("对话", "Conversation"))
      }
    }
    .onDisappear { phone.stopPlayback() }
    .confirmationDialog(words("删除这场对话的原声和文字？", "Delete this conversation’s audio and text?"),
                        isPresented: $removal, titleVisibility: .visible) {
      Button(words("删除", "Delete"), role: .destructive) {
        Task { if await phone.delete(.conversation(id)) { dismiss() } }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(phone.connection.name == nil ? words("删除后无法恢复。", "This can’t be undone.") :
        words("电脑上的对应记录也会随同步删除。删除后无法恢复。", "Synced copies will also be deleted. This can’t be undone."))
    }
    .confirmationDialog(words("转写这场现有的录音？", "Transcribe the saved audio in this conversation?"),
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
