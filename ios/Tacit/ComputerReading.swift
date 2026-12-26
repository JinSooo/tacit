import Combine
import SwiftUI

private struct ComputerReadTransport: Sendable {
  let send: ComputerTimeline.Send?
}

private struct ComputerRefresh: Equatable {
  let vault: ObjectIdentifier?
  let book: Int
  let cache: Int
  let input: String
}

private func computerRead<Value: Sendable>(_ read: @escaping @Sendable () throws -> Value) async throws -> Value {
  let work = Task.detached(priority: .userInitiated, operation: read)
  return try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
}

struct ComputerDaySection: View {
  let date: Date
  private var filter: TimelineDevice?
  private var localTalks: [Conversation]?
  private var onDevices: (Set<TimelineDevice>) -> Void = { _ in }
  private let transport: ComputerReadTransport
  var localDevice: String? = nil
  var localRecordIDs: Set<String> = []
  @Environment(Phone.self) private var phone
  @State private var day: ComputerReadingDay?
  @State private var change = 0
  @State private var access: UUID?
  @State private var review: SharedRecordReview?
  var showsManagementStatus = true

  init(date: Date, send: ComputerTimeline.Send? = nil, localDevice: String? = nil, localRecordIDs: Set<String> = [],
       filter: TimelineDevice? = nil, localTalks: [Conversation]? = nil,
       onDevices: @escaping (Set<TimelineDevice>) -> Void = { _ in }) {
    self.init(date: date, transport: ComputerReadTransport(send: send), localDevice: localDevice, localRecordIDs: localRecordIDs)
    self.filter = filter
    self.localTalks = localTalks
    self.onDevices = onDevices
  }

  fileprivate init(date: Date, transport: ComputerReadTransport, localDevice: String?, localRecordIDs: Set<String> = [],
                   showsManagementStatus: Bool = true) {
    self.date = date
    self.transport = transport
    self.localDevice = localDevice
    self.localRecordIDs = localRecordIDs
    self.showsManagementStatus = showsManagementStatus
  }

  var body: some View {
    let vault = phone.library?.vault
    let grant = vault.flatMap { try? SharedRecordGrant.current($0) }
    Group {
      if showsManagementStatus {
        SharedRecordStatus(vault: vault, grant: grant) { draft in
          if let vault, let token = try? ComputerTimeline.access(vault) {
            review = SharedRecordReview(grant: draft.grant, access: token, action: .edit, target: nil, conflict: draft)
          }
        }
      }
      if let day, access != nil, access == (try? vault.flatMap { try ComputerTimeline.access($0) }) {
        let draftCount = day.entries.filter(\.draft).count
        if showsManagementStatus, Calendar.current.isDateInToday(date), draftCount > 0, let send = transport.send {
          OrganizeToday(count: draftCount, filtered: filter != nil, send: send).id(phone.connection.lastDevice)
        }
        if filter == nil, let overview = day.overview {
          SwiftUI.Text(overview).font(.system(.body, design: .serif)).lineSpacing(7).foregroundStyle(Paper.ink)
        }
        let visible = day.groups.compactMap { group -> ComputerReadingGroup? in
          let members = group.members.filter { entry in
            if filter?.matches(entry.segment.devices) == false { return false }
            let roots = Set(entry.segment.recordIds ?? [])
            return roots.isEmpty || !roots.isSubset(of: localRecordIDs)
          }
          guard let latest = members.first(where: { $0.id == group.latest.id })
            ?? members.max(by: { $0.segment.lastActivity < $1.segment.lastActivity }) else { return nil }
          return ComputerReadingGroup(members: members, latest: latest, lastActivity: latest.segment.lastActivity,
                                      lastPresence: group.lastPresence)
        }
        if let localTalks {
          TimelineImprint(date: date, talks: localTalks, segments: visible.flatMap(\.members).map(\.segment))
        }
        ForEach(ComputerReadingLine.arrange(visible)) { line in
          if line.folded {
            DisclosureGroup {
              VStack(alignment: .leading, spacing: 12) {
                ForEach(line.groups) { entryLink($0.latest, grant: grant, subdued: true) }
              }.padding(.top, 10)
            } label: {
              SwiftUI.Text(words("\(line.groups.count) 段零碎内容", "\(line.groups.count) minor items"))
                .font(Paper.body).foregroundStyle(Paper.muted).frame(minHeight: 48)
            }
          } else if let group = line.groups.first {
            let continues = group.start < day.date
            if group.members.count > 1 || continues {
              DisclosureGroup {
                VStack(alignment: .leading, spacing: 12) { ForEach(group.members) { entryLink($0, grant: grant) } }.padding(.top, 10)
              } label: {
                if continues {
                  VStack(alignment: .leading, spacing: 0) {
                    SwiftUI.Text(words("延续自前一天", "Continued from the previous day")).font(.footnote).foregroundStyle(Paper.muted)
                    ComputerRow(entry: group.latest, progress: group.lastActivity).modifier(segmentMenu(group.latest, grant: grant))
                  }
                } else { ComputerRow(entry: group.latest, progress: group.lastActivity).modifier(segmentMenu(group.latest, grant: grant)) }
              }
            } else {
              entryLink(group.latest, grant: grant, progress: group.lastActivity, subdued: line.dim || line.focus)
            }
          }
        }
      } else if let localTalks {
        TimelineImprint(date: date, talks: localTalks)
      }
    }
    .sheet(item: $review) { SharedRecordEditor(review: $0) }
    .onReceive(NotificationCenter.default.publisher(for: SharedRecords.didChange).receive(on: RunLoop.main)) { notice in
      if let source = notice.object as? Vault, source === vault { change &+= 1 }
    }
    .onReceive(NotificationCenter.default.publisher(for: ComputerTimeline.didChange).receive(on: RunLoop.main)) { notice in
      if let source = notice.object as? Vault, source === vault { change &+= 1 }
    }
    .task(id: ComputerRefresh(vault: vault.map(ObjectIdentifier.init), book: phone.book.revision, cache: change, input: String(date.timeIntervalSinceReferenceDate))) {
      guard let vault else { day = nil; access = nil; return }
      do {
        let token = try ComputerTimeline.access(vault)
        let value = try await computerRead { try ComputerTimeline.days(vault: vault, dates: [date]).first }
        guard !Task.isCancelled, token == (try ComputerTimeline.access(vault)) else { return }
        day = value
        access = token
        onDevices(Set(value?.entries.flatMap { ($0.segment.devices ?? []).map(TimelineDevice.init(device:)) } ?? []))
      } catch { if !Task.isCancelled { day = nil; access = nil } }
    }
  }

  private func entryLink(_ entry: ComputerEntry, grant: SharedRecordGrant?, progress: Date? = nil,
                         subdued: Bool = false) -> some View {
    NavigationLink {
      let title = entry.hasQuotedTitle ? words("一场对话", "Conversation") : entry.title
      ComputerOriginalPage(title: title, ids: Set(entry.segment.recordIds ?? []).subtracting(localRecordIDs),
                           entry: entry, transport: transport, localDevice: localDevice, openedWith: access)
    } label: { ComputerRow(entry: entry, progress: progress, subdued: subdued) }
      .buttonStyle(.plain)
      .modifier(segmentMenu(entry, grant: grant))
  }

  private func segmentMenu(_ entry: ComputerEntry, grant: SharedRecordGrant?) -> ComputerManagementMenu {
    let target = SharedRecordTarget.segment(entry)
    return ComputerManagementMenu(target: target, grant: grant, access: access) { review = $0 }
  }
}

private struct ComputerRow: View {
  let entry: ComputerEntry
  var progress: Date? = nil
  var subdued = false
  var query = ""

  var body: some View {
    let segment = entry.segment
    let devices = Set((segment.devices ?? []).map(TimelineDevice.init(device:)))
    VStack(alignment: .leading, spacing: 8) {
      TimelineByline(start: progress ?? segment.tStart.date, end: progress != nil || segment.activeSeconds == 0 ? nil : segment.tEnd?.date,
                     draft: entry.draft) {
        if !devices.isEmpty {
          SwiftUI.Text(TimelineDevice.allCases.filter(devices.contains).map(\.label).joined(separator: " · "))
        }
      }
      let title = entry.title == "一场对话" ? words("一场对话", "Conversation") : entry.title
      MatchedText.label(title, query: query)
        .font(entry.hasQuotedTitle ? Paper.quote : .headline)
        .foregroundStyle(subdued ? Paper.text : Paper.ink).lineSpacing(4)
      if !entry.hasQuotedTitle && !entry.segment.text.isEmpty {
        MatchedText.label(entry.segment.text, query: query).font(Paper.body)
          .foregroundStyle(subdued ? Paper.muted : Paper.text).lineSpacing(6)
          .lineLimit(progress == nil ? nil : 2)
      }
    }.frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
      .accessibilityElement(children: .combine)
  }
}

struct ComputerSearchSection: View {
  let query: String
  private let transport: ComputerReadTransport
  var localDevice: String? = nil
  var localRecordIDs: Set<String> = []
  @Environment(Phone.self) private var phone
  @State private var result: (query: String, access: UUID, page: ComputerSearchResults)?
  @State private var change = 0
  @State private var limit = 50
  private var empty: (Bool) -> Void

  init(query: String, send: ComputerTimeline.Send? = nil, localDevice: String? = nil, localRecordIDs: Set<String> = [],
       empty: @escaping (Bool) -> Void = { _ in }) {
    self.empty = empty
    self.query = query
    self.transport = ComputerReadTransport(send: send)
    self.localDevice = localDevice
    self.localRecordIDs = localRecordIDs
  }

  var body: some View {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let vault = phone.library?.vault
    Group {
      if let result, result.query == needle, result.access == (try? vault.flatMap { try ComputerTimeline.access($0) }) {
        let hits = result.page.hits
        if !hits.isEmpty {
          SwiftUI.Text(words("共享记录", "Shared records")).font(.headline).accessibilityAddTraits(.isHeader)
        }
        if let note = scopeNote(result.page.coverage) {
          SwiftUI.Text(note).font(.footnote).foregroundStyle(Paper.muted)
        }
        ForEach(Array(hits.prefix(limit))) { hit in
          NavigationLink {
            let ids = (Set(hit.entry?.segment.recordIds ?? []).subtracting(localRecordIDs)).union(hit.original.map { [$0] } ?? [])
            ComputerOriginalPage(title: hit.title, ids: ids, entry: hit.entry, transport: transport, localDevice: localDevice,
                                 openedWith: result.access, query: needle, target: hit.original)
          } label: {
            VStack(alignment: .leading, spacing: 6) {
              SwiftUI.Text(hit.date.calendarLabel + "  " + hit.date.clock).font(.footnote).foregroundStyle(Paper.muted)
              MatchedText(value: hit.title.isEmpty ? words("原始记录", "Original record") : hit.title, query: needle)
              if !hit.excerpt.isEmpty { SearchExcerpt(value: hit.excerpt, query: needle) }
            }.frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
          }.buttonStyle(.plain)
        }
        if hits.count > limit {
          Button(words("查看更多", "Show more")) { limit += 50 }.frame(minHeight: 48)
        }
      }
    }
    .onChange(of: needle) { limit = 50 }
    .onReceive(NotificationCenter.default.publisher(for: ComputerTimeline.didChange).receive(on: RunLoop.main)) { notice in
      if let source = notice.object as? Vault, source === vault { change &+= 1 }
    }
    .task(id: ComputerRefresh(vault: vault.map(ObjectIdentifier.init), book: phone.book.revision, cache: change, input: "\(limit)/\(needle)")) {
      guard !needle.isEmpty, let vault, let token = try? ComputerTimeline.access(vault) else { result = nil; empty(true); return }
      do {
        try await Task.sleep(for: .milliseconds(160))
        let requested = limit
        let found = try await computerRead {
          try ComputerTimeline.search(vault: vault, query: needle, excluding: localRecordIDs, limit: requested + 1)
        }
        guard !Task.isCancelled, token == (try ComputerTimeline.access(vault)) else { return }
        result = (needle, token, found)
        empty(found.hits.isEmpty)
      } catch {
        guard !Task.isCancelled, token == (try? ComputerTimeline.access(vault)) else { return }
        result = (needle, token, .init(hits: [], coverage: .failed))
        empty(false)
      }
    }
  }

  private func scopeNote(_ scope: ComputerSearchResults.Coverage) -> String? {
    switch scope {
    case .pending:
      words("共享历史还没同步完，只查了这部 iPhone 上已有的记录。", "Shared history is still syncing. Only records on this iPhone were searched.")
    case .cached:
      words("共享记录只查了这部 iPhone 上已有的部分。", "Only shared records saved on this iPhone were searched.")
    case .failed:
      words("没能搜索共享记录，请重试。", "Couldn’t search shared records. Try again.")
    case .caughtUp: nil
    }
  }
}

struct ComputerWeekPage: View {
  let date: Date
  private let transport: ComputerReadTransport
  var localDevice: String? = nil
  @Environment(Phone.self) private var phone
  @State private var days: [ComputerReadingDay] = []
  @State private var change = 0
  @State private var access: UUID?

  init(date: Date = Date(), send: ComputerTimeline.Send? = nil, localDevice: String? = nil) {
    self.date = date
    self.transport = ComputerReadTransport(send: send)
    self.localDevice = localDevice
  }

  var body: some View {
    let vault = phone.library?.vault
    let dates = ComputerCalendar.week(date, through: Date())
    let visible = access != nil && access == (try? vault.flatMap { try ComputerTimeline.access($0) }) ? days : []
    let lines = dates.compactMap { date -> (Date, String)? in
      let day = visible.first { $0.date == date }
      let local = phone.book.talks.filter { $0.isPrivate != true && $0.start.day == date }.compactMap { $0.excerpt ?? $0.preview }
      let titles = (day?.entries.filter { !$0.draft && $0.segment.quiet != true && !$0.segment.focus }.map(\.title) ?? []) + local
      let line = ComputerCalendar.weekLine(day?.overview, titles: titles)
      return line.isEmpty ? nil : (date, line)
    }
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 18) {
        if lines.isEmpty {
          SwiftUI.Text(words("这一周没有记录。", "No records this week.")).foregroundStyle(Paper.muted)
        }
        ForEach(lines, id: \.0) { date, text in
          DisclosureGroup {
            VStack(alignment: .leading, spacing: 14) {
              ComputerDaySection(date: date, transport: transport, localDevice: localDevice, showsManagementStatus: false)
              ForEach(phone.book.talks.filter { $0.isPrivate != true && $0.start.day == date && ($0.excerpt ?? $0.preview) != nil }) {
                TalkLink(talk: $0)
              }
            }.padding(.top, 12)
          } label: {
            VStack(alignment: .leading, spacing: 8) {
              SwiftUI.Text(date.calendarLabel).font(.headline).foregroundStyle(Paper.ink)
              SwiftUI.Text(text).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
            }.frame(minHeight: 48)
          }
        }
      }.padding(20)
    }
    .page(words("这一周", "This week"))
    .onReceive(NotificationCenter.default.publisher(for: ComputerTimeline.didChange).receive(on: RunLoop.main)) { notice in
      if let source = notice.object as? Vault, source === vault { change &+= 1 }
    }
    .task(id: ComputerRefresh(vault: vault.map(ObjectIdentifier.init), book: phone.book.revision, cache: change, input: String(date.timeIntervalSinceReferenceDate))) {
      guard let vault else { return }
      do {
        let token = try ComputerTimeline.access(vault)
        let loaded = try await computerRead { try ComputerTimeline.days(vault: vault, dates: dates) }
        guard !Task.isCancelled, token == (try ComputerTimeline.access(vault)) else { return }
        days = loaded
        access = token
      } catch { if !Task.isCancelled { days = []; access = nil } }
    }
  }
}

private struct ComputerOriginalPage: View {
  let title: String
  let ids: Set<String>
  let entry: ComputerEntry?
  let transport: ComputerReadTransport
  let localDevice: String?
  let openedWith: UUID?
  var query = ""
  var target: String?
  @Environment(Phone.self) private var phone
  @State private var position = ScrollPosition(idType: String.self)
  @State private var positioned = false
  @State private var originals: [ComputerOriginal] = []
  @State private var access: UUID?
  @State private var change = 0
  @State private var retry = 0
  @State private var loading = true
  @State private var review: SharedRecordReview?
  @State private var managementChange = 0

  var body: some View {
    let vault = phone.library?.vault
    let visible = access != nil && access == (try? vault.flatMap { try ComputerTimeline.access($0) })
    let _ = managementChange
    let heading = visible && !title.isEmpty ? title : words("原文", "Originals")
    let grant = vault.flatMap { try? SharedRecordGrant.current($0) }
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 20) {
        SharedRecordStatus(vault: vault, grant: grant) { draft in
          if let vault, let token = try? ComputerTimeline.access(vault) {
            review = SharedRecordReview(grant: draft.grant, access: token, action: .edit, target: nil, conflict: draft)
          }
        }
        if visible, let entry {
          let target = SharedRecordTarget.segment(entry)
          HStack(alignment: .top) {
            ComputerRow(entry: entry, query: query)
            managementButton(target, grant: grant)
          }
        }
        if visible, !originals.isEmpty {
          ForEach(originals) { record in
            HStack(alignment: .top) {
              ComputerOriginalText(record: record, query: query, current: record.id == target)
              managementButton(.original(record), grant: grant)
            }.id(record.id)
          }
        } else if loading {
          ProgressView().accessibilityLabel(words("正在读取原文", "Loading originals"))
        } else if !ids.isEmpty {
          SwiftUI.Text(words("暂时无法读取原文。", "Originals are unavailable.")).foregroundStyle(Paper.muted)
          if transport.send != nil { Button(words("重试", "Retry")) { retry &+= 1 }.frame(minHeight: 48) }
        }
      }.scrollTargetLayout().padding(20)
    }
    .scrollPosition($position)
    .onScrollPhaseChange { _, phase in
      if phase == .interacting { positioned = true }
    }
    .onChange(of: visible && originals.contains { $0.id == target }) { _, found in
      // A later refresh should never take the reader back to the search result.
      guard found, !positioned, let target else { return }
      positioned = true
      position.scrollTo(id: target, anchor: .top)
    }
    .page(heading)
    .sheet(item: $review) { SharedRecordEditor(review: $0) }
    .onReceive(NotificationCenter.default.publisher(for: SharedRecords.didChange).receive(on: RunLoop.main)) { notice in
      if let source = notice.object as? Vault, source === vault { managementChange &+= 1 }
    }
    .onReceive(NotificationCenter.default.publisher(for: ComputerTimeline.didChange).receive(on: RunLoop.main)) { notice in
      guard let source = notice.object as? Vault, source === vault,
            let current = try? ComputerTimeline.access(source), current == access else {
        if let source = notice.object as? Vault, source === vault {
          originals = []
          loading = false
          change &+= 1
        }
        return
      }
    }
    .task(id: ComputerRefresh(vault: vault.map(ObjectIdentifier.init), book: phone.book.revision, cache: change, input: String(retry))) {
      guard let vault, let token = try? ComputerTimeline.access(vault) else { loading = false; return }
      // A withdrawal ends the life of this page's captured segment and title.
      guard openedWith == token else { loading = false; return }
      access = token
      loading = true
      defer { if !Task.isCancelled { loading = false } }
      do {
        let cached = try await computerRead { try ComputerTimeline.cachedOriginals(vault: vault, ids: ids) }
        guard !Task.isCancelled, token == (try ComputerTimeline.access(vault)) else { return }
        originals = cached
        if let send = transport.send, !ids.isEmpty {
          let refreshed = try await ComputerTimeline.refreshOriginals(vault: vault, ids: ids, localDevice: localDevice, send: send)
          guard !Task.isCancelled, token == (try ComputerTimeline.access(vault)) else { return }
          originals = refreshed
        }
      } catch {
        if !Task.isCancelled, token != (try? ComputerTimeline.access(vault)) { originals = [] }
      }
    }
  }

  @ViewBuilder private func managementButton(_ target: SharedRecordTarget, grant: SharedRecordGrant?) -> some View {
    if let grant, let access, target.manageable {
      Menu {
        ComputerManagementActions(target: target, grant: grant, access: access) { review = $0 }
      } label: {
        ActionIcon(name: "ellipsis", label: words("共享记录操作", "Shared record actions"))
          .foregroundStyle(Paper.muted)
      }
    }
  }
}

private struct ComputerManagementMenu: ViewModifier {
  let target: SharedRecordTarget
  let grant: SharedRecordGrant?
  let access: UUID?
  let show: (SharedRecordReview) -> Void

  func body(content: Content) -> some View {
    if let grant, let access, target.manageable {
      content.contextMenu {
        ComputerManagementActions(target: target, grant: grant, access: access, show: show)
      }
    } else { content }
  }
}

private struct ComputerManagementActions: View {
  let target: SharedRecordTarget
  let grant: SharedRecordGrant
  let access: UUID
  let show: (SharedRecordReview) -> Void

  var body: some View {
    Button(target.isSegment ? words("改写这段…", "Rewrite this activity…") : SharedRecordAction.edit.title) { start(.edit) }
    if !target.isSegment && !target.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      Button(SharedRecordAction.mark.title) { start(.mark) }
    }
    Button(target.isSegment ? words("删除这段…", "Delete this activity…") : SharedRecordAction.delete.title,
           role: .destructive) { start(.delete) }
  }

  private func start(_ action: SharedRecordAction) {
    show(SharedRecordReview(grant: grant, access: access, action: action, target: target))
  }
}

private struct ComputerOriginalText: View {
  let record: ComputerOriginal
  let query: String
  let current: Bool
  @State private var raw = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      MatchedText.label(record.title.isEmpty ? record.app ?? record.start.clock : record.title, query: query, current: current)
        .font(.headline).foregroundStyle(Paper.ink)
      if record.expired {
        SwiftUI.Text(words("仅保留活动信息", "Activity information only")).font(.footnote).foregroundStyle(Paper.muted)
      } else {
        if !record.edits.isEmpty {
          Toggle(words("查看转写原文", "Show raw transcript"), isOn: $raw).frame(minHeight: 48)
        }
        MatchedText.label((raw ? record.body : record.readable) + (record.truncated ? "…" : ""), query: query, current: current)
          .font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7).textSelection(.enabled)
      }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}
