import AppKit
import SwiftUI
import CollectorCore

/// 活动段的显示文字：事项名，还没整理的用应用名。
@MainActor enum SegmentText {
  static func appName(_ a: HistorySegment.App) -> String {
    TimelineSourceIdentity(source: a.source, app: a.app, name: a.name).label
  }

  static func appName(_ app: HistorySegment.App, in block: SegmentBlock) -> String {
    guard RecordedApplication.usable(app.name) == nil,
          let name = block.records.lazy.filter({ $0.source == app.source && $0.contextText("app") == app.app })
            .compactMap(RecordedApplication.name).first else { return appName(app) }
    return TimelineSourceIdentity(source: app.source, app: app.app, name: name).label
  }

  /// 聊天写会话名，补写写内容：来源已经有图标，再写一遍“微信”说明不了什么。
  private static func topic(_ record: HistoryRecord) -> String? {
    if let chat = ChatMessage.chat(record) { return chat }
    return record.source == "manual.note" || record.source == "manual.agent" || record.isImportedMedia ? RecordText.title(record) : nil
  }

  static func title(_ block: SegmentBlock) -> String {
    if let first = block.records.last, first.isImportedMedia {
      return MediaWords.groupTitle(RecordText.title(first), count: block.records.count)
    }
    if let t = block.segment.thread, !t.title.isEmpty { return t.title }
    var seen = Set<String>()
    let topics = block.records.compactMap(topic).filter { seen.insert($0).inserted }
    if !topics.isEmpty { return topics.prefix(3).joined(separator: L10n.listSeparator) + (topics.count > 3 ? L10n.andOthers : "") }
    if let lead = block.segment.apps.first { return appName(lead, in: block) }
    return block.records.first.map { TimelineSourceIdentity(record: $0).label } ?? ""
  }

  /// 没提炼的段没有摘要，用记录标题里窗口那一截（去掉"应用名 · "前缀）说明在看什么。
  static func windows(_ block: SegmentBlock, limit: Int = 3) -> String? {
    // "无标题"和与应用名相同的窗口名（如"Claude · Claude"）不提供信息，不显示。
    var seen: Set<String> = ["无标题", "（无标题）", title(block)], out: [String] = []
    for r in block.records where !AudioSource.isAudio(r.source) && topic(r) == nil {
      guard RecordedApplication.usable(r.title) != nil else { continue }
      let title = RecordText.title(r, appShown: true)
      guard seen.insert(title).inserted else { continue }
      out.append(title)
      if out.count == limit { break }
    }
    return out.isEmpty ? nil : out.joined(separator: L10n.listSeparator)
  }

  static func time(_ s: HistorySegment) -> String {
    let a = ViewerFormat.clock(s.start), b = ViewerFormat.clock(s.end)
    return a == b ? a : "\(a)–\(b)"
  }
}

/// 列表里的一段活动：事项名作标题，下面是在做什么和涉及的应用。
struct SegmentRow: View {
  @Environment(\.readingScale) private var readingScale
  let block: SegmentBlock
  /// 段里对话的总结标题，没提炼的段用它说明在聊什么。
  var conversation: String? = nil
  let selected: Bool
  let expanded: Bool
  var includesOmissions = false
  var largestRecordCount = 0
  let action: () -> Void
  @State private var hovering = false

  var segment: HistorySegment { block.segment }

  var body: some View {
    Button(action: action) {
      ViewThatFits(in: .horizontal) {
        activity(stacked: false)
        activity(stacked: true)
      }
      .padding(8)
      .background { ReadingRowBackground(selected: selected, hovering: hovering) }
      .animation(Motion.quick, value: selected)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
  }

  private func activity(stacked: Bool) -> some View {
    HStack(alignment: .top, spacing: HistoryLayout.rowGap) {
      VStack(alignment: .trailing, spacing: 4) {
        Text(SegmentText.time(segment))
          .font(.clock(TextSize.scaled(TextSize.meta, readingScale)))
          .foregroundStyle(Palette.muted)
          .frame(width: RecordRow.timeWidth(readingScale), alignment: .trailing)
          .lineLimit(1)
          .padding(.top, 4)
        if stacked {
          statistics(reserveColumn: false)
        }
      }
      .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
      .foregroundStyle(Palette.muted)
      Group {
        if let lead = segment.apps.first { SourceGlyph(source: lead.source, app: lead.app, size: 22, readingScale: readingScale) }
        else if let record = block.records.first { SourceGlyph(record: record, readingScale: readingScale) }
      }
      .frame(width: HistoryLayout.markerWidth(readingScale))
      VStack(alignment: .leading, spacing: 4) {
        ViewThatFits(in: .horizontal) {
          titleLine(inlineLabels: true).fixedSize()
          VStack(alignment: .leading, spacing: 4) {
            titleLine(inlineLabels: false)
            if includesOmissions { TimelineOmissionLabel() }
          }
        }
        if segment.thread == nil, let w = conversation ?? SegmentText.windows(block) {
          Text(w).font(.system(size: TextSize.scaled(TextSize.body, readingScale))).foregroundStyle(Palette.muted).lineLimit(1)
        }
        if segment.apps.count > 1 { apps }
        else if segment.thread != nil, let app = segment.apps.first {
          Text(SegmentText.appName(app, in: block)).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
        }
      }
      // Below roughly nine full-width characters move statistics under the
      // time so that an empty count column never displaces the title.
      .frame(idealWidth: stacked ? nil : TextSize.scaled(132, readingScale), maxWidth: .infinity, alignment: .leading)
      if !stacked && (segment.activeSeconds >= 60 || block.records.count > 1) {
        HStack(spacing: 12) {
          statistics(reserveColumn: true)
        }
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        .foregroundStyle(Palette.muted)
        .fixedSize()
        .padding(.top, 4)
      }
    }
  }

  @ViewBuilder private func statistics(reserveColumn: Bool) -> some View {
    if segment.activeSeconds >= 60 {
      Text(Fmt.duration(segment.activeSeconds)).monospacedDigit().fixedSize()
    }
    let columnCount = reserveColumn ? max(largestRecordCount, block.records.count) : block.records.count
    if columnCount > 1 {
      recordCount(columnCount).hidden().accessibilityHidden(true)
        .overlay(alignment: .trailing) {
          if block.records.count > 1 {
            recordCount(block.records.count)
              .help(expanded ? L10n.collapseOriginalRecords : L10n.expandRecords(block.records.count))
          }
        }
    }
  }

  private func recordCount(_ count: Int) -> some View {
    HStack(spacing: 4) {
      Text(L10n.shortRecordCount(count, grouped: true)).monospacedDigit()
      DisclosureChevron(expanded: expanded, size: TextSize.scaled(10, readingScale), sideways: true)
    }
    .fixedSize()
  }

  private func titleLine(inlineLabels: Bool) -> some View {
    let title = SegmentText.title(block)
    return HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(title)
        .font(.system(size: TextSize.scaled(TextSize.body, readingScale), weight: .semibold))
        .foregroundStyle(Palette.ink)
        .lineLimit(!inlineLabels && segment.thread != nil ? 2 : 1)
        .fixedSize(horizontal: false, vertical: true)
        .layoutPriority(1)
        .help([title, segment.thread?.projectName].compactMap { $0 }.joined(separator: " · "))
      if inlineLabels, let name = segment.thread?.projectName { ProjectTag(name: name) }
      if inlineLabels && includesOmissions { TimelineOmissionLabel() }
      if segment.privateCount > 0 {
        PhIcon("lock", size: TextSize.scaled(12, readingScale), label: L10n.includesPrivateRecords)
          .foregroundStyle(Palette.muted).help(L10n.includesPrivateRecords)
      }
    }
  }

  /// 涉及的应用和各自的时长，最多列 4 个。
  /// 列表窄的时候少列几个，不截断应用名、不把时长折到第二行（侧栏打开时出现过"Tence…""14 / 分钟"）。
  var apps: some View {
    ViewThatFits(in: .horizontal) {
      ForEach(Array(stride(from: min(4, segment.apps.count), through: 1, by: -1)), id: \.self) { n in chips(n) }
      if let first = segment.apps.first {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
          SourceGlyph(source: first.source, app: first.app, size: 12, readingScale: readingScale)
          Text(SegmentText.appName(first, in: block)).fixedSize(horizontal: false, vertical: true)
          if first.seconds >= 60 { Text(Fmt.duration(first.seconds)).monospacedDigit().fixedSize() }
        }
      }
    }
    .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
    .foregroundStyle(Palette.muted)
  }

  func chips(_ n: Int) -> some View {
    HStack(spacing: 12) {
      ForEach(segment.apps.prefix(n), id: \.self) { a in
        HStack(spacing: 4) {
          SourceGlyph(source: a.source, app: a.app, size: 12, readingScale: readingScale)
          Text(SegmentText.appName(a, in: block))
          if a.seconds >= 60 { Text(Fmt.duration(a.seconds)).monospacedDigit() }
        }
        .fixedSize()
      }
      if segment.apps.count > n { Text(L10n.appTotal(segment.apps.count)).fixedSize() }
    }
  }
}

/// 右侧检查器：这段在时间线里写成了什么、用了哪些应用。原始记录只在左侧列表里展开看，这里不再列一遍。
struct SegmentInspector: View {
  @Environment(\.readingScale) private var readingScale
  let block: SegmentBlock
  /// 时间线里用到这段记录的条目。
  var items: [DayDiary.Item] = []
  @Environment(ViewerStore.self) private var store

  var segment: HistorySegment { block.segment }
  /// 时间线里已经写成了段时，段的标题才是这里的标题；事项名降成页首的一行小字，不和段标题上下叠两个标题（2026-12-11）。
  private var threadAsLabel: Bool { !items.isEmpty && segment.thread.map { !$0.title.isEmpty } == true }
  private var day: Date { Calendar.current.startOfDay(for: segment.start) }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 28) {
        header
        if block.records.first?.isImportedMedia == true {
          MediaGroupList(ids: block.records.reversed().map(\.id))
        } else if !items.isEmpty {
          VStack(alignment: .leading, spacing: 24) { ForEach(items.filter { !store.isDeletingSegment($0, on: day) }, id: \.timelineRowKey) { summary($0) } }
        } else if segment.thread == nil, let windows = SegmentText.windows(block, limit: 6) {
          text(windows)
        }
        if segment.apps.count > 1 { appList }
      }
      .padding(.horizontal, 24).padding(.vertical, 20)
    }
    .background(Palette.paper)
  }

  private func summary(_ item: DayDiary.Item) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if threadAsLabel || item.title != SegmentText.title(block) {
        Text(item.title).font(.system(size: TextSize.scaled(TextSize.title, readingScale), weight: .semibold)).foregroundStyle(Palette.ink)
          .lineSpacing(TextSize.scaled(4, readingScale))
          .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      }
      if !item.description.isEmpty { text(item.description) }
      // 和时间线展开一段、右键菜单同一组操作。
      SegmentActionRow(item: item, day: day, offersThreadStory: true, deleteBelow: true)
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        .padding(.top, 4)
    }
  }

  /// 右侧详情和记录页一样是读的地方，用阅读正文的字号和行距。
  private func text(_ value: String) -> some View {
    Text(value).readingText()
      .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
  }

  var header: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        HStack(spacing: -TextSize.scaled(8, readingScale)) {
          ForEach(Array(segment.apps.prefix(3).enumerated()), id: \.offset) { i, a in
            SourceGlyph(source: a.source, app: a.app, size: 30, readingScale: readingScale).zIndex(Double(3 - i))
          }
        }
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            if let p = segment.thread?.projectName {
              if let id = segment.thread?.projectId {
                Button { store.section = .project(id) } label: { ProjectTag(name: p) }.buttonStyle(.plain)
              } else { ProjectTag(name: p) }
            }
            if threadAsLabel, let thread = segment.thread {
              // 项目名和事项名常有同一个词，中间用中点隔开，不读成一串。
              if segment.thread?.projectName != nil {
                Text("·").font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
                  .accessibilityHidden(true)
              }
              Text(thread.title).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
                .lineLimit(1).truncationMode(.tail).help(thread.title)
            }
            if let s = threadStatus(segment.thread?.status ?? ""), segment.thread?.status != "active" {
              Text(s).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
            }
          }
          Text(timeLine).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).monospacedDigit().foregroundStyle(Palette.muted)
        }
      }
      if !threadAsLabel {
        Text(SegmentText.title(block)).font(.system(size: TextSize.scaled(TextSize.title, readingScale), weight: .semibold)).foregroundStyle(Palette.ink)
          .lineSpacing(TextSize.scaled(4, readingScale)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }
    }
  }

  var timeLine: String {
    let date = ViewerFormat.date(segment.start, now: segment.start)
    var s = "\(date) \(SegmentText.time(segment))"
    if segment.activeSeconds >= 60 { s += L10n.comma + L10n.activeTime(Fmt.duration(segment.activeSeconds)) }
    return s
  }

  var appList: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(L10n.app).sectionTitle(readingScale: readingScale)
      VStack(alignment: .leading, spacing: 8) {
        ForEach(segment.apps, id: \.self) { a in
          HStack(spacing: 8) {
            SourceGlyph(source: a.source, app: a.app, size: 16, readingScale: readingScale)
            Text(SegmentText.appName(a, in: block)).font(.system(size: TextSize.scaled(TextSize.reading, readingScale))).foregroundStyle(Palette.readingBody)
            Spacer()
            Text(a.seconds >= 60 ? Fmt.duration(a.seconds) : L10n.recordCount(a.records, grouped: false))
              .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).monospacedDigit().foregroundStyle(Palette.muted)
          }
        }
      }
    }
  }
}

/// 详细档展开的一段聊天。整天的列表不带正文，展开时再读。
struct SegmentChat: View {
  @Environment(\.readingScale) private var readingScale
  let records: [HistoryRecord]
  let selected: String?
  /// 等着滚到的那一句，读好了才有这一行。
  @Binding var awaited: String?
  let arrived: () -> Void
  let open: (HistoryRecord) -> Void
  @Environment(ViewerStore.self) private var store
  private struct Request: Equatable {
    let ids: [String]
    let revision: Int
    let target: String?
    let expanded: Set<String>
  }
  private struct Page {
    let request: Request
    let messages: [String: HistoryRecord]
    let entries: [SegmentEntry]
    let totals: [String: Int]
  }
  @State private var page: Page?
  @State private var expanded: Set<String> = []

  var body: some View {
    let ids = records.map(\.id)
    let target = awaited.flatMap { ids.contains($0) ? $0 : nil }
    let request = Request(ids: ids, revision: store.revision, target: target, expanded: expanded)
    let current = page.flatMap { $0.request.revision == request.revision && $0.request.ids == ids ? $0 : nil }
    let entries = current?.entries ?? []
    VStack(alignment: .leading, spacing: 0) {
      if current == nil || current?.request.expanded != expanded {
        DelayedProgress(label: L10n.loadingOriginalRecords)
          .padding(.leading, TimelineReadingLayout.edge + RecordRow.timeWidth(readingScale) + HistoryLayout.rowGutter(readingScale))
      }
      ForEach(entries) { entry in
        switch entry {
        case .record(let record):
          RecordRow(record: record, run: nil, selected: record.id == selected, expanded: false, nested: true) { open(record) }
        case .chat(let name, let messages):
          let expansion = current?.totals[name].map { total in
            ChatExcerpt.Expansion(total: total, expanded: expanded.contains(name)) {
              // 预览以命中句为中心。前面补入几千条消息后，仍让它留在视口里。用户主动滚动会取消定位。
              if let selected, messages.contains(where: { $0.id == selected }) { awaited = selected }
              if !expanded.insert(name).inserted { expanded.remove(name) }
            }
          }
          ChatExcerpt(name: entries.count > 1 ? name : nil, messages: messages, selected: selected,
                      timeWidth: RecordRow.timeWidth(readingScale), gutter: HistoryLayout.rowGutter(readingScale),
                      timeAlignment: .trailing, textSize: TextSize.body, expansion: expansion, open: open)
        }
      }
    }
    .task(id: request) {
      // 消费定位请求后保留当前窗口。切换中枢、撤权和删改会改变 revision，旧正文不能复用。
      if let current, current.request.expanded == request.expanded,
         target == nil || target.flatMap({ current.messages[$0] }) != nil { return }
      var preview = SegmentEntry.preview(records, target: target ?? selected, expanded: request.expanded)
      var loaded = current?.messages ?? [:]
      let missing = preview.ids.filter { loaded[$0] == nil }
      do {
        if !missing.isEmpty {
          for message in try await store.dataSource.recordsByIDs(missing) { loaded[message.id] = message }
        }
        // 一整窗都只有标题时没有聊天行承载“展开全部”。补读这一组，后面的正文仍能打开。
        let readable = Set(loaded.values.compactMap { $0.body?.isEmpty == false ? ChatMessage.chat($0) : nil })
        let incomplete = preview.totals.compactMap { name, total in
          total > SegmentEntry.chatLimit && !request.expanded.contains(name) && !readable.contains(name) ? name : nil
        }
        if !incomplete.isEmpty {
          try Task.checkCancellation()
          let attempted = Set(preview.ids)
          preview = SegmentEntry.preview(records, target: target ?? selected, expanded: request.expanded.union(incomplete))
          let rest = preview.ids.filter { !attempted.contains($0) && loaded[$0] == nil }
          for message in try await store.dataSource.recordsByIDs(rest) { loaded[message.id] = message }
          for name in incomplete { preview.totals[name] = nil }
        }
        guard !Task.isCancelled, store.revision == request.revision else { return }
        let shown = preview.ids.compactMap { loaded[$0] }
        let visible = Set(preview.ids)
        page = Page(request: request, messages: loaded.filter { visible.contains($0.key) },
                    entries: SegmentEntry.list(shown), totals: preview.totals)
      } catch {
        guard !Task.isCancelled, store.revision == request.revision else { return }
        // 读不到正文时仍列出每条记录的标题。
        page = Page(request: request, messages: [:], entries: SegmentEntry.list(records.reversed()), totals: [:])
      }
    }
    .onChange(of: target.flatMap { id in
      current?.request.expanded == expanded && (current?.request.target == id || current?.messages[id] != nil) ? id : nil
    }, initial: true) { _, id in
      // 同一次点击里，父视图可先传来定位目标，下一次布局才收到展开状态。
      // 旧视图不能提前消费这次定位，否则会取消正在补读的正文。
      if let id, awaited == id, expanded == request.expanded { arrived() }
    }
  }
}

/// 连续几段零碎活动折成的一行：列出涉及的应用，点开再逐段显示。
struct MinorSegmentsRow: View {
  @Environment(\.readingScale) private var readingScale
  let blocks: [SegmentBlock]
  let expanded: Bool
  var selected = false
  var includesOmissions = false
  let action: () -> Void
  @State private var hovering = false

  /// 按出现次数排的应用，同一应用只算一次。
  var apps: [HistorySegment.App] {
    var seen = Set<String>(), out: [HistorySegment.App] = []
    for block in blocks {
      for app in block.segment.apps {
        let identity = TimelineSourceIdentity(source: app.source, app: app.app, name: app.name)
        if seen.insert(identity.groupKey).inserted { out.append(app) }
      }
    }
    return out
  }

  var span: String {
    guard let first = blocks.last?.segment, let last = blocks.first?.segment else { return "" }
    let a = ViewerFormat.clock(first.start), b = ViewerFormat.clock(last.end)
    return a == b ? a : "\(a)–\(b)"
  }

  var body: some View {
    Button(action: action) {
      HStack(alignment: .center, spacing: HistoryLayout.rowGap) {
        Text(span)
          .font(.clock(TextSize.scaled(TextSize.meta, readingScale)))
          .foregroundStyle(Palette.muted)
          .frame(width: RecordRow.timeWidth(readingScale), alignment: .trailing)
          .lineLimit(1)
        // 最多叠 3 个图标，放大后仍和其他行的图标列对齐。
        let iconSize = TextSize.scaled(14, readingScale)
        let overlap = (3 * iconSize - HistoryLayout.markerWidth(readingScale)) / 2
        HStack(spacing: -overlap) {
          ForEach(Array(apps.prefix(3).enumerated()), id: \.offset) { _, a in
            SourceGlyph(source: a.source, app: a.app, size: 14, readingScale: readingScale)
          }
        }
        .frame(width: HistoryLayout.markerWidth(readingScale), alignment: .leading)
        Text(apps.prefix(4).map(SegmentText.appName).joined(separator: L10n.listSeparator) + (apps.count > 4 ? L10n.andOthers : ""))
          .font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
          .foregroundStyle(Palette.muted)
          .lineLimit(1)
        Spacer(minLength: 8)
        if includesOmissions { TimelineOmissionLabel() }
        HStack(spacing: 4) {
          Text(L10n.shortActivityCount(blocks.count)).monospacedDigit()
          DisclosureChevron(expanded: expanded, size: TextSize.scaled(10, readingScale), sideways: true)
        }
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        .foregroundStyle(Palette.muted)
        .fixedSize()
      }
      .padding(.vertical, 8)
      .padding(.horizontal, 8)
      .background { ReadingRowBackground(selected: selected, hovering: hovering) }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
    .help(L10n.shortActivitiesHelp)
  }
}

struct TimelineOmissionLabel: View {
  @Environment(\.readingScale) private var readingScale
  var body: some View {
    Text(L10n.notOnTimeline)
      .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted).fixedSize()
      .help(L10n.notOnTimelineHelp)
  }
}
