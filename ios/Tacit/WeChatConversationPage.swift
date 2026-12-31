import SwiftUI

struct WeChatDateLabel: View {
  let date: Date
  var body: some View {
    SwiftUI.Text(date.calendarLabel)
      .font(.footnote.weight(.medium)).foregroundStyle(Paper.muted)
      .accessibilityAddTraits(.isHeader)
      .frame(maxWidth: .infinity).padding(.vertical, 4)
  }
}

struct WeChatByline: View {
  let start: Date
  let name: String
  let mine: Bool
  var query = ""
  var showDay = false
  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      MatchedText.label(name, query: query)
        .font(.footnote.weight(.semibold)).foregroundStyle(mine ? Paper.accent : Paper.ink)
      if showDay {
        SwiftUI.Text(start.calendarLabel(month: .abbreviated))
          .font(.footnote).foregroundStyle(Paper.muted)
      }
      SwiftUI.Text(start.clock).monospacedDigit().font(.footnote)
        .foregroundStyle(Paper.muted).fixedSize()
    }
  }
}

struct SavedWeChatChats: View {
  @Environment(Phone.self) private var phone
  @Binding var query: String
  var receipt: WeChatImportCounts?
  @State private var chats: [SavedWeChatChat] = []
  @State private var limit = 8
  @State private var failed = false
  @State private var noResults: String?

  private struct Request: Equatable {
    let revision: Int
    let limit: Int
  }

  var body: some View {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    LazyVStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass").foregroundStyle(Paper.muted).accessibilityHidden(true)
        PreferenceInput(words("搜索聊天、发言人或原话", "Find chats, people or messages"), text: $query)
          .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.search)
          .frame(minHeight: 44)
        if !query.isEmpty {
          Button { query = "" } label: {
            Image(systemName: "xmark.circle.fill").foregroundStyle(Paper.muted)
              .frame(width: 44, height: 44).contentShape(Rectangle())
          }.accessibilityLabel(words("清除搜索", "Clear search"))
        }
      }
      .padding(.leading, 12)
      .background(Paper.ink.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
      .padding(.bottom, 12)
      if let receipt, needle.isEmpty {
        WeChatReceipt(counts: receipt).padding(.bottom, 16)
        Divider().padding(.bottom, 8)
      }
      if !needle.isEmpty {
        WeChatSearchSection(query: needle, empty: { noResults = $0 ? needle : nil })
          .onChange(of: needle) { noResults = nil }
          .padding(.top, 8)
        if noResults == needle {
          PreferenceNote(words("没找到匹配的微信记录。", "No matching WeChat messages."))
        }
      } else if failed {
        SwiftUI.Text(words("无法读取微信记录。", "Couldn’t read WeChat history."))
          .foregroundStyle(Paper.warning)
      } else if !chats.isEmpty {
        SwiftUI.Text(words("最近存入", "Recently saved")).font(.headline)
          .foregroundStyle(Paper.ink).accessibilityAddTraits(.isHeader)
          .padding(.top, 12).padding(.bottom, 6)
        ForEach(chats.prefix(limit)) { chat in
          NavigationLink {
            WeChatConversationPage(id: chat.latest, query: "", fromList: true)
          } label: {
            HStack(spacing: 12) {
              Image(systemName: chat.group ? "person.2" : "bubble.left")
                .font(.body).foregroundStyle(Paper.muted).frame(width: 28).accessibilityHidden(true)
              VStack(alignment: .leading, spacing: 5) {
                SwiftUI.Text(chat.name).foregroundStyle(Paper.ink).font(Paper.body.weight(.medium))
                SwiftUI.Text(metadata(chat)).monospacedDigit().font(.footnote).foregroundStyle(Paper.muted)
              }.fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 0)
              Image(systemName: "chevron.right").font(.footnote).foregroundStyle(Paper.muted).accessibilityHidden(true)
            }
            .padding(.vertical, 14).frame(minHeight: 48)
            .contentShape(Rectangle())
          }.buttonStyle(.plain)
        }
        if chats.count > limit {
          Button(words("查看更多聊天", "More chats")) { limit += 8 }
            .frame(minHeight: 44)
        }
      }
    }
    .task(id: Request(revision: phone.book.weChatRevision, limit: limit)) {
      guard let library = phone.library else { return }
      do {
        let next = try await library.savedWeChatChats(limit: limit + 1)
        try Task.checkCancellation()
        chats = next
        failed = false
      } catch {
        if !Task.isCancelled { chats = []; failed = true }
      }
    }
  }

  private func metadata(_ chat: SavedWeChatChat) -> String {
    let date = chat.lastMessage
    let count = words("\(chat.count) 条", chat.count == 1 ? "1 message" : "\(chat.count) messages")
    let sender = chat.group ? chat.lastSpeaker + " · " : ""
    return sender + date.calendarLabel(month: .abbreviated) + " " + date.clock + " · " + count
  }
}

/// Resolve by local ID on every change. Never display a stale copy from a search result.
struct WeChatConversationPage: View {
  @Environment(Phone.self) private var phone
  let id: UUID
  let query: String
  var fromList = false
  @State private var window: WeChatContext?
  @State private var failed = false
  @State private var missing = false
  @State private var before = 12
  @State private var after = 12
  @State private var retry = 0

  private struct Request: Equatable {
    let revision: Int
    let before, after, retry: Int
  }

  var body: some View {
    Group {
      if failed {
        VStack(alignment: .leading, spacing: 12) {
          SwiftUI.Text(words("无法读取微信记录。", "Couldn’t read WeChat history."))
          Button(words("重试", "Retry")) { retry += 1 }.buttonStyle(PaperActionStyle())
        }.padding(20)
      } else if missing {
        SwiftUI.Text(words("这条消息已删除或暂时不可用。", "This message was removed or is temporarily unavailable."))
          .foregroundStyle(Paper.muted).padding(20)
      } else if let window {
        WeChatTranscript(window: window, target: id, query: query, fromList: fromList,
                         earlier: { before += 24 }, later: { after += 24 })
      } else {
        PaperLoading(words("正在读取聊天记录…", "Loading messages…")).padding(20)
      }
    }
    .font(Paper.body)
    .page(window?.entries.first?.chat ?? words("微信记录", "WeChat history"))
    .task(id: Request(revision: phone.book.weChatRevision, before: before, after: after, retry: retry)) {
      guard let library = phone.library else { return }
      do {
        let updated = try await library.weChatContext(around: id, before: before, after: after)
        try Task.checkCancellation()
        window = updated
        missing = updated == nil
        failed = false
      } catch {
        if !Task.isCancelled { window = nil; failed = true }
      }
    }
  }
}

struct WeChatTranscript: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let window: WeChatContext
  let target: UUID
  let query: String
  let fromList: Bool
  let earlier: () -> Void
  let later: () -> Void
  @State private var position: UUID?

  init(window: WeChatContext, target: UUID, query: String, fromList: Bool,
       earlier: @escaping () -> Void, later: @escaping () -> Void) {
    self.window = window
    self.target = target
    self.query = query
    self.fromList = fromList
    self.earlier = earlier
    self.later = later
    _position = State(initialValue: target)
  }

  var body: some View {
    let oneDay = window.entries.first?.start.day == window.entries.last?.start.day
    VStack(spacing: 0) {
      if oneDay, let first = window.entries.first {
        WeChatDateLabel(date: first.start).padding(.vertical, 4)
      }
      messages(oneDay: oneDay)
    }
  }

  private func messages(oneDay: Bool) -> some View {
    ScrollView {
      if window.earlier > 0 {
        Button(words("查看更早的消息", "Earlier messages"), action: earlier)
          .font(Paper.body).frame(minHeight: 48)
      }
      LazyVStack(alignment: .leading, spacing: 6) {
        ForEach(Array(window.entries.enumerated()), id: \.element.id) { index, entry in
          let selected = entry.id == target && !fromList && window.entries.count > 1
          VStack(alignment: .leading, spacing: 0) {
            if !oneDay && (index == 0 || window.entries[index - 1].start.day != entry.start.day) {
              WeChatDateLabel(date: entry.start)
            }
            VStack(alignment: .leading, spacing: 6) {
              WeChatByline(start: entry.start, name: entry.displaySender, mine: entry.fromMe, query: query,
                           showDay: !oneDay && !typeSize.isAccessibilitySize && entry.id == target && index > 3)
              MatchedText(value: entry.body, query: query, current: selected).textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background { if selected { RoundedRectangle(cornerRadius: 12).fill(Paper.playback) } }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
      }
      .scrollTargetLayout()
      .padding(.horizontal, 8).padding(.vertical, 12)
      if window.later > 0 {
        Button(words("查看后续消息", "Later messages"), action: later)
          .font(Paper.body).frame(minHeight: 48)
      }
    }
    .scrollPosition(id: $position, anchor: .center)
  }
}
