import SwiftUI

struct WeChatSearchSection: View {
  @Environment(Phone.self) private var phone
  @State private var entries: [WeChatEntry] = []
  @State private var failed = false
  let query: String
  var empty: (Bool) -> Void = { _ in }

  var body: some View {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    LazyVStack(alignment: .leading, spacing: 20) {
      ForEach(ReaderRun.split(entries, canGroup: { _ in true })) { run in
        ReaderItems(items: run.map(ReaderItem.message), query: needle)
      }
      if failed {
        SwiftUI.Text(words("无法读取微信记录。", "Couldn’t read WeChat history."))
          .font(Paper.body).foregroundStyle(Paper.warning)
      }
    }
    .task(id: LoadKey(query: needle, ready: phone.ready, revision: phone.book.weChatRevision)) {
      entries = []
      failed = false
      guard let library = phone.library, !needle.isEmpty else { return }
      do {
        try await Task.sleep(for: .milliseconds(160))
        let results = try await library.searchWeChat(needle)
        if !Task.isCancelled { entries = results; empty(results.isEmpty) }
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
  }

  private struct LoadKey: Equatable {
    let query: String
    let ready: Bool
    let revision: Int
  }
}

// Callers already holding rows can share empty-state and chronology decisions with other sources.
struct WeChatRows: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let entries: [WeChatEntry]
  let query: String
  let showsDay: Bool

  var body: some View {
    ForEach(entries) { entry in
      NavigationLink {
        WeChatConversationPage(id: entry.id, query: query)
      } label: {
        let title = MatchedText.label(entry.chat, query: query).font(.headline).foregroundStyle(Paper.ink)
          .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
        if showsDay {
          VStack(alignment: .leading, spacing: 8) {
            TimelineByline(start: entry.start, end: nil, showsDate: true) { source(entry) }
            title
            if query.isEmpty { MatchedText(value: entry.body, query: query).lineLimit(4) }
            else { SearchExcerpt(value: entry.body, query: query) }
          }
          .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
          .contentShape(Rectangle())
        } else {
          TimelineReadingRow(start: entry.start) {
            source(entry)
          } headline: {
            title
          } detail: {
            SwiftUI.Text(entry.displaySender + words("：", ": ") + entry.body)
              .font(Paper.body).foregroundStyle(Paper.text).lineSpacing(4).lineLimit(4)
          }
        }
      }.buttonStyle(.plain)
    }
  }

  private func source(_ entry: WeChatEntry) -> some View {
    HStack(spacing: 6) {
      if entry.isPrivate == true {
        Image(systemName: "lock.fill").accessibilityLabel(words("私密", "Private"))
      }
      Image("WeChatSource").resizable().scaledToFit().frame(width: 17, height: 17)
        .accessibilityLabel(words("微信", "WeChat"))
      if showsDay { MatchedText.label(entry.displaySender, query: query) }
    }
  }
}

extension WeChatEntry {
  var displaySender: String { fromMe ? words("我", "Me") : sender }
}
