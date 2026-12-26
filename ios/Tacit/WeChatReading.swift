import SwiftUI

struct WeChatDaySection: View {
  let date: Date

  var body: some View { WeChatReadingSection(day: date, query: "") }
}

struct WeChatSearchSection: View {
  let query: String

  var empty: (Bool) -> Void = { _ in }
  var body: some View { WeChatReadingSection(day: nil, query: query, empty: empty) }
}

private struct WeChatReadingSection: View {
  @Environment(Phone.self) private var phone
  @State private var entries: [WeChatEntry] = []
  @State private var failed = false
  @State private var generation = 0
  let day: Date?
  let query: String
  var empty: (Bool) -> Void = { _ in }

  var body: some View {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    VStack(alignment: .leading, spacing: 16) {
      WeChatRows(entries: entries, query: needle, showsDay: day == nil)
      if failed {
        SwiftUI.Text(words("无法读取微信记录。", "Couldn’t read WeChat history."))
          .font(.footnote).foregroundStyle(Paper.muted)
      }
    }
    .task(id: LoadKey(day: day, query: needle, ready: phone.ready, generation: generation, revision: phone.book.revision)) {
      entries = []
      failed = false
      guard let library = phone.library, day != nil || !needle.isEmpty else { return }
      do {
        if day == nil { try await Task.sleep(for: .milliseconds(160)) }
        let results: [WeChatEntry]
        if let day { results = try await library.weChatEntries(on: day) }
        else { results = try await library.searchWeChat(needle) }
        if !Task.isCancelled { entries = results; empty(results.isEmpty) }
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: .weChatLibraryChanged)) { _ in generation &+= 1 }
  }

  private struct LoadKey: Equatable {
    let day: Date?
    let query: String
    let ready: Bool
    let generation: Int
    let revision: Int
  }
}

// Callers already holding rows can share empty-state and chronology decisions with other sources.
struct WeChatRows: View {
  let entries: [WeChatEntry]
  let query: String
  let showsDay: Bool

  var body: some View {
    ForEach(entries) { entry in
      NavigationLink {
        ScrollView {
          VStack(alignment: .leading, spacing: 10) {
            SwiftUI.Text(entry.start.formatted(date: .abbreviated, time: .shortened))
              .font(.footnote).foregroundStyle(Paper.muted)
            MatchedText(value: sender(entry), query: query)
            MatchedText(value: entry.body, query: query).textSelection(.enabled)
          }
          .frame(maxWidth: .infinity, alignment: .leading).padding(20)
        }.page(entry.chat)
      } label: {
        VStack(alignment: .leading, spacing: 5) {
          SwiftUI.Text(showsDay ? entry.start.formatted(date: .abbreviated, time: .shortened) : entry.start.clock)
            .font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
          MatchedText(value: entry.chat + " · " + sender(entry), query: query).lineLimit(2)
          if query.isEmpty { MatchedText(value: entry.body, query: query).lineLimit(4) }
          else { SearchExcerpt(value: entry.body, query: query) }
        }
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
      }.buttonStyle(.plain)
    }
  }

  private func sender(_ entry: WeChatEntry) -> String {
    entry.fromMe ? words("我", "Me") : entry.sender
  }
}
