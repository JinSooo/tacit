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
  private let filter: TimelineDevice?
  private let localTalks: [Conversation]
  private let media: [MediaItem]
  private let includeShared: Bool
  private let includeMessages: Bool
  private struct Messages: Equatable {
    let day: Date
    let revision: Int
  }
  @State private var chat: (key: Messages, entries: [WeChatEntry], failed: Bool)?
  // Keep the selected row in its own run after the highlight fades.
  // Regrouping it could move the time the reader just selected.
  @State private var rulerSelection: TimelineEntry.ID?
  private let landing: TimelineLanding?
  private var target: TimelineEntry.ID? { landing?.target }
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private let onDevices: (Set<TimelineDevice>) -> Void
  private let transport: ComputerReadTransport
  var localDevice: String? = nil
  var localRecordIDs: Set<String> = []
  @Environment(Phone.self) private var phone
  @State private var day: ComputerReadingDay?
  @State private var attemptedDay: Date?
  @State private var change = 0
  @State private var access: UUID?
  @State private var review: SharedRecordReview?
  private let inWeek: Bool

  init(date: Date, send: ComputerTimeline.Send? = nil, localDevice: String? = nil, localRecordIDs: Set<String> = [],
       filter: TimelineDevice? = nil, localTalks: [Conversation] = [], media: [MediaItem] = [], inWeek: Bool = false,
       includeShared: Bool = true, includeMessages: Bool = false,
       landing: TimelineLanding? = nil, onDevices: @escaping (Set<TimelineDevice>) -> Void = { _ in }) {
    self.date = date
    self.transport = ComputerReadTransport(send: send)
    self.localDevice = localDevice
    self.localRecordIDs = localRecordIDs
    self.inWeek = inWeek
    self.filter = filter
    self.localTalks = localTalks
    self.media = media
    self.includeShared = includeShared
    self.includeMessages = includeMessages
    self.landing = landing
    self.onDevices = onDevices
  }

  var body: some View {
    let vault = includeShared ? phone.library?.vault : nil
    let request = includeMessages && phone.ready ? Messages(day: date, revision: phone.book.weChatRevision) : nil
    let messages = chat?.key == request ? chat : nil
    let visible = day?.date == date.day && access != nil && access == (try? vault.flatMap { try ComputerTimeline.access($0) }) ? day : nil
    // The local index already knows which sources this day contains. Present
    // them together so a late chat row cannot move a target under a finger.
    // Never wait for the network or for a subsequent background refresh.
    let waitingForChat = request != nil && chat?.key.day != date && phone.library != nil
    let waitingForComputer = vault != nil && attemptedDay != date && phone.book.computerDays.contains(date.day)
    VStack(alignment: .leading, spacing: 0) {
      if !inWeek && (waitingForChat || waitingForComputer) {
        PaperLoading(words("正在读取当天记录…", "Loading the day…"))
          .containerRelativeFrame(.vertical, alignment: .topLeading)
      } else {
        records(vault: vault, visible: visible, messages: messages?.entries ?? [], chatFailed: messages?.failed == true)
      }
    }
    .onChange(of: target) { _, destination in
      guard let destination else { return }
      // Skip animating through unmeasured rows. Keep the highlight fade.
      landing?.align(destination)
    }
    .task(id: target) {
      guard let selected = target else { return }
      do { try await Task.sleep(for: .milliseconds(1000)) } catch { return }
      guard selected == target else { return }
      withAnimation(reduceMotion ? nil : PaperMotion.quick) { landing?.target = nil }
    }
    .task(id: request) {
      guard let request, let library = phone.library else { chat = nil; return }
      do {
        let entries = try await library.weChatEntries(on: request.day)
        if !Task.isCancelled { chat = (request, entries, false) }
      } catch {
        if !Task.isCancelled { chat = (request, [], true) }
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
      guard let vault else { day = nil; access = nil; attemptedDay = nil; return }
      defer { if !Task.isCancelled { attemptedDay = date } }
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

  private func records(vault: Vault?, visible: ComputerReadingDay?, messages: [WeChatEntry], chatFailed: Bool) -> some View {
    let groups = visibleGroups(in: visible)
    let entries = TimelineEntry.ordered(talks: localTalks, messages: messages, groups: groups, media: media)
    let mixed = visible != nil && filter == nil && !localTalks.isEmpty && !groups.isEmpty &&
      phone.ready && phone.connection.canView && phone.status == .off && !phone.canStopRecording
    let firstID = entries.first?.id
    let repeated = mixed ? TimelineEntry.repeatedWatchLabels(in: entries) { phone.intelligenceSummary($0) != nil } : []
    let grant = vault.flatMap { try? SharedRecordGrant.current($0) }
    return LazyVStack(alignment: .leading, spacing: 0) {
      if !inWeek, includeShared {
        SharedRecordStatus(vault: vault, grant: grant) { draft in
          if let vault, let token = try? ComputerTimeline.access(vault) {
            review = SharedRecordReview(grant: draft.grant, access: token, action: .edit, target: nil, conflict: draft)
          }
        }.padding(.bottom, 16)
      }
      if let day = visible {
        let draftCount = day.entries.filter(\.draft).count
        if !inWeek, Calendar.current.isDateInToday(date), draftCount > 0, let send = transport.send {
          OrganizeToday(count: draftCount, filtered: filter != nil, send: send).id(phone.connection.lastDevice).padding(.bottom, 16)
        }
        if !inWeek, filter == nil, let overview = day.overview {
          SwiftUI.Text(overview).font(.system(.body, design: .serif)).lineSpacing(7).foregroundStyle(Paper.ink).padding(.bottom, 12)
        }
      }
      if chatFailed {
        SwiftUI.Text(words("无法读取微信记录。", "Couldn’t read WeChat history."))
          .font(Paper.body).foregroundStyle(Paper.warning).padding(.bottom, 12)
      }
      if !inWeek {
        TimelineImprint(date: date, talks: localTalks, segments: groups.flatMap(\.members).map(\.segment),
                        entries: entries, selection: rulerSelection) { id in
          rulerSelection = id
          landing?.target = id
        }
      }
      ForEach(ReaderRun.timeline(entries, isolating: rulerSelection, typeSize: typeSize)) { run in
        Group {
          if run.inline {
            ReaderItems(items: run.compactMap { entry in
              switch entry {
              case .recording(.original(let talk)): .recording(ReaderTalk(talk: talk, repeated: repeated.contains(entry.id)))
              case .message(let message): .message(message)
              default: nil
              }
            }, target: target, leadingRun: run.id == firstID)
          } else {
            let entry = run[0]
            VStack(alignment: .leading, spacing: 0) {
              switch entry {
              case .recording(let talk): TalkLink(talk: talk, repeatedExcerpt: repeated.contains(entry.id))
              case .message(let message): WeChatRows(entries: [message], query: "", showsDay: false)
              case .media(let group): MediaTimelineRow(group: group)
              case .shared(let line): sharedLine(line, grant: grant, titleOnly: repeated.contains(entry.id))
              }
            }
            .background {
              RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Paper.playback)
                .padding(.horizontal, -8).opacity(target == entry.id ? 1 : 0)
            }
            .id(entry.id)
          }
        }
        .overlay {
          if target == run.id, let landing {
            // Real line heights can replace estimates after the jump.
            // Only follow the highlighted row until the user starts scrolling.
            Color.clear.allowsHitTesting(false).accessibilityHidden(true)
              .onGeometryChange(for: UnitPoint?.self) { proxy in
                TimelineLanding.correction(height: proxy.size.height, viewport: proxy.bounds(of: .scrollView))
              } action: { anchor in
                if let anchor { landing.align(run.id, at: anchor) }
              }
          }
        }
      }
    }
    .scrollTargetLayout(isEnabled: landing != nil)
  }

  private func visibleGroups(in day: ComputerReadingDay?) -> [ComputerReadingGroup] {
    guard let day else { return [] }
    return day.groups.compactMap { group -> ComputerReadingGroup? in
      let members = group.members.filter { entry in
        if filter?.matches(entry.segment.devices) == false { return false }
        return !entry.isLocalCopy(in: localRecordIDs)
      }
      guard let latest = members.first(where: { $0.id == group.latest.id })
        ?? members.max(by: { $0.segment.lastActivity < $1.segment.lastActivity }) else { return nil }
      return ComputerReadingGroup(members: members, latest: latest, lastActivity: latest.segment.lastActivity,
                                  lastPresence: group.lastPresence)
    }
  }

  @ViewBuilder private func sharedLine(_ line: ComputerReadingLine, grant: SharedRecordGrant?, titleOnly: Bool) -> some View {
    if line.folded {
      DisclosureGroup {
        LazyVStack(alignment: .leading, spacing: 0) {
          ForEach(line.groups) { entryLink($0.latest, grant: grant, subdued: true) }
        }
      } label: {
        TimelineReadingRow(start: TimelineEntry.shared(line).time) {
          EmptyView()
        } headline: {
          SwiftUI.Text(words("\(line.groups.count) 段零碎内容", "\(line.groups.count) minor items"))
            .font(Paper.body).foregroundStyle(Paper.muted)
        } detail: { EmptyView() }
      }
      .disclosureGroupStyle(PaperDisclosureStyle(itemCount: line.groups.count, inlineTab: true))
    } else if let group = line.groups.first {
      let continues = group.start < date.day
      if group.members.count > 1 || continues {
        DisclosureGroup {
          LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(group.members) { entryLink($0, grant: grant, groupTitle: group.latest.title) }
          }
        } label: {
          ComputerRow(entry: group.latest, progress: group.lastActivity, continues: continues)
            .modifier(segmentMenu(group.latest, grant: grant))
        }
        .disclosureGroupStyle(PaperDisclosureStyle(itemCount: group.members.count, inlineTab: true))
      } else {
        entryLink(group.latest, grant: grant, progress: group.lastActivity, subdued: line.dim || line.focus,
                  titleOnly: titleOnly)
      }
    }
  }

  private func entryLink(_ entry: ComputerEntry, grant: SharedRecordGrant?, progress: Date? = nil,
                         subdued: Bool = false, groupTitle: String? = nil, titleOnly: Bool = false) -> some View {
    NavigationLink {
      ComputerOriginalPage(ids: Set(entry.segment.recordIds ?? []).subtracting(localRecordIDs),
                           entry: entry, transport: transport, localDevice: localDevice, openedWith: access)
    } label: { ComputerRow(entry: entry, progress: progress, subdued: subdued, groupTitle: groupTitle, titleOnly: titleOnly) }
      .buttonStyle(.plain)
      .modifier(segmentMenu(entry, grant: grant))
  }

  private func segmentMenu(_ entry: ComputerEntry, grant: SharedRecordGrant?) -> ComputerManagementMenu {
    let target = SharedRecordTarget.segment(entry)
    return ComputerManagementMenu(target: target, grant: grant, access: access) { review = $0 }
  }
}

private struct ComputerRow: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let entry: ComputerEntry
  var progress: Date? = nil
  var subdued = false
  var continues = false
  var groupTitle: String? = nil
  var titleOnly = false
  @Environment(\.timelineFoldTab) private var tab

  var body: some View {
    let segment = entry.segment
    let present = Set((segment.devices ?? []).map(TimelineDevice.init(device:)))
    let devices = TimelineDevice.allCases.filter(present.contains)
    let count = tab?.itemCount ?? 0
    let showText = !entry.hasQuotedTitle && !segment.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let titledByGroup = showText && groupTitle == entry.title
    let title = entry.title == "一场对话" ? words("一场对话", "Conversation") : entry.title
    TimelineReadingRow(start: progress ?? segment.tStart.date,
                       end: progress != nil || segment.activeSeconds == 0 ? nil : segment.tEnd?.date,
                       draft: entry.draft, member: progress == nil) {
      HStack(spacing: 6) {
        if count <= 1 || devices.count <= 1 {
          ForEach(devices) { device in
            switch device {
            case .mac: Label(device.label, systemImage: "desktopcomputer")
            case .windows: Label(device.label, systemImage: "pc")
            case .phone: Label(device.label, systemImage: "smartphone")
            case .watch:
              Label(titleOnly ? words("Apple Watch，电脑同步的文字", "Apple Watch, text synced from your computer") : device.label,
                    systemImage: "applewatch")
            case .other: Label(device.label, systemImage: "externaldrive")
            }
          }
        }
        if count > 1 {
          let parts = words("\(count) 段", "\(count) parts")
          // Keep a multi-device heading compact. Each part still has its own icons.
          SwiftUI.Text(parts).foregroundStyle(Paper.accent)
            .accessibilityLabel(([parts] + (devices.count > 1 ? devices.map(\.label) : [])).joined(separator: words("、", ", ")))
        }
      }
    } headline: {
      VStack(alignment: .leading, spacing: 4) {
        if continues {
          SwiftUI.Text(words("延续自前一天", "Continued from the previous day")).font(.footnote).foregroundStyle(Paper.muted)
        }
        if titledByGroup {
          SwiftUI.Text(segment.text).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(4)
            .accessibilityLabel([title, segment.text].joined(separator: words("，", ", ")))
        } else {
          SwiftUI.Text(title)
            .font(entry.hasQuotedTitle ? .body : .headline)
            .foregroundStyle(subdued ? Paper.text : Paper.ink).lineSpacing(4)
        }
      }
    } detail: {
      if showText && !titleOnly && !titledByGroup && tab?.expanded != true {
        SwiftUI.Text(segment.text).font(Paper.body)
          .foregroundStyle(subdued ? Paper.muted : Paper.text).lineSpacing(4)
          .lineLimit(progress == nil || typeSize.isAccessibilitySize ? nil : 3)
      }
    }.accessibilityElement(children: .combine)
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
    // 和按天阅读一样，首次搜索也需要一个能独立启动任务的容器。
    LazyVStack(alignment: .leading, spacing: 20) {
      if let result, result.query == needle, result.access == (try? vault.flatMap { try ComputerTimeline.access($0) }) {
        let hits = result.page.hits
        if !hits.isEmpty {
          SwiftUI.Text(words("共享记录", "Shared records")).font(.headline).accessibilityAddTraits(.isHeader)
        }
        if let note = scopeNote(result.page.coverage) {
          SwiftUI.Text(note).font(.footnote).foregroundStyle(Paper.muted)
        }
        ForEach(ReaderRun.split(Array(hits.prefix(limit)), canGroup: { _ in true })) { run in
          let rows = run.map { $0.readerRow(query: needle) }
          MobileReader(rows: rows) { index, height in
            link(run[index], access: result.access, query: needle) {
              ReaderLinkLabel(text: rows[index].label, height: height)
            }.buttonStyle(ReaderLinkStyle())
          } fallback: {
            VStack(alignment: .leading, spacing: 20) {
              ForEach(run) { hit in
                link(hit, access: result.access, query: needle) {
                  VStack(alignment: .leading, spacing: 6) {
                    SwiftUI.Text(hit.date.calendarLabel + "  " + hit.date.clock).font(.footnote).foregroundStyle(Paper.muted)
                    MatchedText(value: hit.title.isEmpty ? words("原始记录", "Original record") : hit.title, query: needle)
                    if !hit.excerpt.isEmpty { SearchExcerpt(value: hit.excerpt, query: needle) }
                  }.frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.plain)
              }
            }
          }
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

  private func link<Label: View>(_ hit: ComputerSearchHit, access: UUID, query: String,
                                 @ViewBuilder label: () -> Label) -> some View {
    NavigationLink {
      let ids = Set(hit.entry?.segment.recordIds ?? []).subtracting(localRecordIDs).union(hit.original.map { [$0] } ?? [])
      ComputerOriginalPage(ids: ids, entry: hit.entry, transport: transport, localDevice: localDevice,
                           openedWith: access, query: query, target: hit.original)
    } label: { label() }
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

private extension ComputerEntry {
  func isLocalCopy(in ids: Set<String>) -> Bool {
    guard let roots = segment.recordIds, !roots.isEmpty else { return false }
    return roots.allSatisfy(ids.contains)
  }
}

/// The week uses the same local reading rows as the expanded day. Keep
/// the original recordings for navigation and the server's own overview.
struct TimelineRecordingWeekDay: Identifiable {
  var id: Date { date }
  let date: Date
  let text: String
  let local: [Conversation]
  let media: [MediaItem]
  let localRecordIDs: Set<String>
  let count: Int

  init?(date: Date, day: ComputerReadingDay?, book: Daybook) {
    self.date = date
    local = book.talks.filter { $0.isPrivate != true && $0.start.day == date && ($0.excerpt ?? $0.preview) != nil }
    media = book.media.filter { !$0.batch.isPrivate && $0.start.day == date }
    // This page doesn't add local chat rows. Excluding all local IDs
    // would hide synced messages that have no other link in the week.
    let ids = book.localRecordIDs.isEmpty ? [] : local.publishedRecordIDs().intersection(book.localRecordIDs)
    localRecordIDs = ids
    let recordings = TimelineRecordingPair.rows(local)
    var titles = day?.entries.filter {
      !$0.draft && $0.segment.quiet != true && !$0.segment.focus && !$0.isLocalCopy(in: ids)
    }.map(\.title) ?? []
    for case .recording(let item) in recordings {
      switch item {
      case .original(let talk):
        if let phrase = talk.excerpt ?? talk.preview { titles.append(phrase) }
      case .pair(let pair):
        titles.append(pair.sharedTitle ?? pair.excerpt)
      }
    }
    let imports = MediaGroup.grouped(media)
    text = Self.heading(overview: day?.overview, titles: titles + imports.map(\.title))
    guard !text.isEmpty else { return nil }
    let groups = day?.groups.filter { $0.members.contains { !$0.isLocalCopy(in: ids) } }
    count = (groups?.count ?? 0) + recordings.count + imports.count
  }

  /// Keep the server overview intact. Only insert separators between
  /// fallback titles, never replace punctuation inside a quotation.
  private static func heading(overview: String?, titles: [String]) -> String {
    let summary = ComputerCalendar.weekLine(overview, titles: [])
    guard summary.isEmpty else { return summary }
    var text = "", seen = Set<String>()
    for title in titles {
      let phrase = title.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !phrase.isEmpty, seen.insert(phrase).inserted else { continue }
      if let last = text.last(where: { !"”’」』）)]\"'".contains($0) }) {
        if ".!?…".contains(last) { text += " " }
        else if !"。！？".contains(last) { text += " · " }
      }
      text += phrase
      if seen.count == 3 { break }
    }
    return text
  }
}

struct ComputerWeekPage: View {
  let date: Date
  private let send: ComputerTimeline.Send?
  var localDevice: String? = nil
  @Environment(Phone.self) private var phone
  @State private var days: [ComputerReadingDay]?
  @State private var change = 0
  @State private var access: UUID?

  init(date: Date = Date(), send: ComputerTimeline.Send? = nil, localDevice: String? = nil) {
    self.date = date
    self.send = send
    self.localDevice = localDevice
  }

  var body: some View {
    let vault = phone.library?.vault
    let dates = ComputerCalendar.week(date, through: Date())
    let visible = access != nil && access == (try? vault.flatMap { try ComputerTimeline.access($0) }) ? days ?? [] : []
    let lines = dates.compactMap { date in
      TimelineRecordingWeekDay(date: date, day: visible.first { $0.date == date }, book: phone.book)
    }
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 24) {
        if lines.isEmpty, days == nil, vault != nil {
          PaperLoading(words("正在读取记录…", "Loading records…"))
        } else if lines.isEmpty {
          SwiftUI.Text(words("这一周没有记录。", "No records this week.")).foregroundStyle(Paper.muted)
            .font(Paper.pageType(.title3, size: 20)).frame(maxWidth: .infinity).padding(.top, 60)
        }
        ForEach(lines) { line in
          let heading = VStack(alignment: .leading, spacing: 8) {
            SwiftUI.Text(line.date.calendarLabel).font(Paper.pageType(.headline, size: 17)).monospacedDigit()
              .foregroundStyle(Paper.ink)
            SwiftUI.Text(line.text).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
          }.frame(minHeight: 48)
          if line.count == 0 {
            heading
          } else {
            DisclosureGroup {
              // 嵌套的懒列表会跳过尚无本机录音的日期，导致加载任务无法启动。
              ComputerDaySection(date: line.date, send: send, localDevice: localDevice,
                                 localRecordIDs: line.localRecordIDs, localTalks: line.local, media: line.media, inWeek: true)
                .padding(.top, 12)
            } label: { heading }
            .disclosureGroupStyle(TimelineRecordingFold())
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
    let single = originals.count == 1 ? originals.first : nil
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
            ComputerOriginalHeading(entry: entry, query: query, single: single)
            managementButton(target, grant: grant)
          }
        }
        if visible, !originals.isEmpty {
          ForEach(originals) { record in
            HStack(alignment: .top) {
              ComputerOriginalText(record: record, query: query, current: record.id == target,
                                   standalone: entry == nil, parentTitle: single == nil ? nil : entry?.segment.title)
              managementButton(.original(record), grant: grant)
            }.id(record.id)
          }
        } else if loading {
          PaperLoading(words("正在读取原文…", "Loading originals…"))
        } else if !ids.isEmpty {
          SwiftUI.Text(words("暂时无法读取原文。", "Originals are unavailable.")).foregroundStyle(Paper.warning)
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
    .page(words("原文", "Original text"))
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

private extension ComputerOriginal {
  var conversationSource: String? {
    guard source.hasSuffix(".session") || source.hasSuffix(".audio") || source.contains("wechat") else { return nil }
    return DesktopAskLabels.source(source)
  }
}

private struct ComputerOriginalHeading: View {
  let entry: ComputerEntry
  let query: String
  let single: ComputerOriginal?

  var body: some View {
    let item = entry.segment
    let title = item.title == "一场对话" ? words("一场对话", "Conversation") : item.title
    let devices = Set((item.devices ?? []).map(TimelineDevice.init(device:)))
    let end = item.activeSeconds == 0 ? nil : item.tEnd?.date
    VStack(alignment: .leading, spacing: 8) {
      MatchedText.label(title, query: query).font(Paper.title).foregroundStyle(Paper.ink)
        .lineSpacing(4).accessibilityAddTraits(.isHeader)
      TimelineByline(start: item.tStart.date, end: end, draft: entry.draft, showsDate: true) {
        if let single, let source = single.conversationSource {
          let label = item.title == "一场对话" ? "" : source
          if single.source.hasSuffix(".audio"), let stop = single.end, stop > single.start {
            let seconds = stop.timeIntervalSince(single.start).rounded()
            let length = Duration.seconds(seconds).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
            SwiftUI.Text([label, length].filter { !$0.isEmpty }.joined(separator: " · "))
          } else if !label.isEmpty {
            SwiftUI.Text(label)
          }
        } else if !devices.isEmpty {
          SwiftUI.Text(TimelineDevice.allCases.filter(devices.contains).map(\.label).joined(separator: " · "))
        }
      }
      if !item.text.isEmpty, item.text != item.title,
         !entry.draft || single?.readable.contains(item.text) != true || single?.expired == true {
        MatchedText(value: item.text, query: query).padding(.top, 4)
      }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}

private struct ComputerOriginalText: View {
  let record: ComputerOriginal
  let query: String
  let current: Bool
  let standalone: Bool
  let parentTitle: String?
  @State private var raw = false

  var body: some View {
    let title = record.title.isEmpty ? record.app ?? words("原始记录", "Original record") : record.title
    let titleMatch = !query.isEmpty && title.range(of: query, options: [.literal, .caseInsensitive]) != nil
    VStack(alignment: .leading, spacing: 10) {
      if parentTitle == nil || (title != parentTitle && (record.conversationSource == nil || record.expired || titleMatch)) {
        MatchedText.label(title, query: query, current: current)
          .font(standalone ? Paper.title : .headline).foregroundStyle(Paper.ink).accessibilityAddTraits(.isHeader)
      }
      if standalone {
        TimelineByline(start: record.start, end: record.end, showsDate: true) {
          if let source = record.conversationSource { SwiftUI.Text(source) }
        }
      }
      if record.expired {
        SwiftUI.Text(words("仅保留活动信息", "Activity information only")).font(.footnote).foregroundStyle(Paper.muted)
      } else {
        if !record.edits.isEmpty {
          TranscriptChoice(original: $raw).padding(.vertical, 6)
        }
        let text = (raw ? record.body : record.readable) + (record.truncated ? "…" : "")
        if !raw, let turns = DesktopAskQuote.readingTurns(text, source: record.source, matching: query) {
          LazyVStack(alignment: .leading, spacing: 18) {
            ForEach(turns) { turn in
              VStack(alignment: .leading, spacing: 4) {
                if let name = turn.speaker {
                  TranscriptByline(label: DesktopAskLabels.speaker(name, source: record.source),
                                   clock: turn.time, isMe: name == "我" || name == "Me", query: query, current: current)
                }
                MatchedText(value: turn.text, query: query, current: current).textSelection(.enabled)
              }
            }
          }
        } else {
          MatchedText(value: text, query: query, current: current).textSelection(.enabled)
        }
      }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}
