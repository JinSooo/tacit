import CollectorCore
import SwiftUI

struct MediaAttachmentPicker: View {
  let client: LocalMediaClient
  let select: (HistoryRecord) -> Void
  @State private var query = ""
  @State private var rows: [HistoryRecord] = []
  @State private var cursor: String?
  @State private var pending: String?
  @State private var problem: String?
  @State private var loading = true
  @State private var reload = 0
  @FocusState private var focused: Bool

  private struct Search: Hashable {
    let query: String
    let page: String?
    let reload: Int
  }

  var body: some View {
    let key = Search(query: query.trimmingCharacters(in: .whitespacesAndNewlines), page: pending, reload: reload)
    VStack(alignment: .leading, spacing: 12) {
      TextField(L10n.text(zh: "搜索记录或谈话", en: "Search records or conversations"), text: $query)
        .textFieldStyle(.roundedBorder).focused($focused)
        .onChange(of: key.query) { pending = nil; cursor = nil; rows = [] }
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 4) {
          ForEach(rows) { record in
            Button { select(record) } label: {
              HStack(spacing: 12) {
                SourceGlyph(record: record, size: 20)
                VStack(alignment: .leading, spacing: 4) {
                  Text(label(record)).lineLimit(2).foregroundStyle(Palette.ink)
                  HStack(spacing: 8) {
                    Text(SourceInfo.name(record.source))
                    Text(Fmt.dateTime(record.start)).monospacedDigit()
                    if record.sensitivity == "private" { PrivateRecordIcon() }
                  }
                  .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
              }
              .padding(8).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
          }
          if let problem {
            HStack {
              Text(problem).foregroundStyle(Palette.attention)
              Button(L10n.retry) { reload += 1 }.buttonStyle(.quiet)
            }
          } else if loading {
            DelayedProgress(label: L10n.searching)
          } else if let cursor {
            Button(L10n.loadMore) { pending = cursor }.buttonStyle(.quiet)
          } else if rows.isEmpty {
            Text(L10n.text(zh: "没找到记录。", en: "No records found.")).foregroundStyle(Palette.muted)
          }
        }
      }
    }
    .padding(16).frame(width: 360, height: 312)
    .font(.system(size: TextSize.body))
    .onAppear { focused = true }
    .task(id: key) {
      problem = nil
      loading = true
      do {
        if key.page == nil, !key.query.isEmpty { try await Task.sleep(for: .milliseconds(220)) }
        let result = try await client.attachmentCandidates(query: key.query, cursor: key.page)
        try Task.checkCancellation()
        var seen = Set(rows.map(\.id))
        rows += result.records.filter { !$0.syncPreview && ImportedMedia.validID($0.id) && seen.insert($0.id).inserted }
        cursor = result.nextCursor != key.page ? result.nextCursor : nil
      } catch {
        guard !Task.isCancelled else { return }
        problem = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      }
      loading = false
    }
  }

  private func label(_ record: HistoryRecord) -> String {
    if AudioSource.isAudio(record.source),
       let snippet = SearchResultRow.snippet(record, query: query)?.map(\.text).joined(), !snippet.isEmpty {
      return snippet
    }
    return RecordText.title(record)
  }
}
