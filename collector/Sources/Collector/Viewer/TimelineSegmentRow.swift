import SwiftUI
import CollectorCore

enum TimelineDensity: String {
  /// 旧版存档位用的键，现在只在启动时删掉它。
  static let preferenceKey = "viewer.timelineDensity"
  case compact, detailed
}

enum TimelineReadingLayout {
  // 与原始记录行共用时间列和缩进，展开前后文字对齐。
  // 720 时描述一行约 40 个 15pt 汉字：再宽，读到行尾要横扫半个屏幕。
  static let width: CGFloat = 720
  static let headlineWidth: CGFloat = 34 * TextSize.overview
  static let edge: CGFloat = 8
  static let gap: CGFloat = 8
  static func timeWidth(_ scale: CGFloat) -> CGFloat { TextSize.scaled(AppLanguage.current == .zh ? 44 : 72, scale) }
  static func markerWidth(_ scale: CGFloat) -> CGFloat { TextSize.scaled(20, scale) }
  static func gutter(_ scale: CGFloat) -> CGFloat { gap + markerWidth(scale) + gap }
  static func markerCenter(_ scale: CGFloat) -> CGFloat { edge + timeWidth(scale) + gutter(scale) / 2 }
  static func contentInset(_ scale: CGFloat) -> CGFloat { edge + timeWidth(scale) + gutter(scale) }
}

private extension EnvironmentValues {
  @Entry var excerptQuery = ""
}

struct TimelineSegmentRow: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.viewerAccent) private var accent
  @Environment(\.shortReadingWindow) private var shortWindow
  let day: Date
  let item: DayDiary.Item
  var records: [HistoryRecord]? = nil
  var compactPreview = false
  var groupMember = false
  var projectName: String? = nil
  var offersThreadStory = false
  var isDraft = false
  var isOrganizing = false
  /// 零碎内容：照常显示，淡一点（共用样例 schema/fixtures/timeline-quiet-focus.json）。
  var dim = false
  var location = ReadingSession.Location()
  /// 搜索时在标题和描述里标出查询词。
  var highlight = ""
  /// 键盘选中了这一行。
  var selected = false
  var showsEditHint = false
  let expanded: Bool
  let onToggle: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var hovering = false
  @State private var onScreen = false
  @State private var polish: Polish?

  private var rowPadding: CGFloat { shortWindow ? 12 : 16 }
  /// 零碎段和专注块只降低标题和正文的层级，出处保留完整的次要文字色。
  private var subdued: Bool { dim || item.isFocus }

  private struct Copy: Equatable {
    let day: Date
    let isDraft: Bool
    let title: String
    let description: String
  }

  private struct Polish {
    var previous: Copy?
    let moment: InkMoment
  }

  private var copy: Copy {
    let listed = item.listed(isDraft: isDraft)
    let title = item.isMediaGroup ? MediaWords.groupTitle(listed.title, count: item.recordIds?.count ?? 1) : listed.title
    return Copy(day: day, isDraft: isDraft, title: title, description: listed.description)
  }

  private var listedTimes: ReviewTime.Times {
    guard compactPreview || groupMember, let start = item.start, let last = item.lastActivity else { return ReviewTime.times(item, on: day) }
    return expanded || groupMember ? ReviewTime.range(start, last) : ReviewTime.recent(last, on: day)
  }

  private var expandedRecords: TimelineSegmentRecords? {
    guard expanded, !item.isMediaGroup else { return nil }
    let recordLocation = location.child("records/\(location.subpage ?? "")/\(item.key(on: TimelineDay.key(day)))/\(item.timelineRowKey)")
    let state = store.session(in: location.stack).state(recordLocation) { TimelineSegmentRecordsReading() }
    let key = TimelineSegmentRecords.LoadKey(ids: item.recordIds, draft: isDraft, revision: store.revision)
    let recording = state.loadedKey == key ? TimelineSegmentRecords.InlineRecording(item: item, state: state) : nil
    return TimelineSegmentRecords(day: day, item: item, dayRecords: records, offersThreadStory: offersThreadStory,
                                  loadKey: key, recordsState: state, inlineRecording: recording)
  }

  var body: some View {
    if !store.isDeletingSegment(item, on: day) { row }
  }

  @ViewBuilder private var row: some View {
    let copy = self.copy
    let detail = expandedRecords
    let previous = polish?.previous
    let textMoment = previous == nil ? nil : polish?.moment
    VStack(alignment: .leading, spacing: 0) {
      Button(action: onToggle) {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
          TimelineTimeColumn(times: listedTimes)
            .padding(.trailing, TimelineReadingLayout.gutter(readingScale))
          VStack(alignment: .leading, spacing: 0) {
            // 出处只占标题那一行的右端；描述在下面占满整栏，每段都在同一条右边线换行。
            HStack(alignment: .firstTextBaseline, spacing: 0) {
              InkCrossfadeText(current: title(copy), previous: previous.map(title),
                               moment: textMoment, delay: InkMoments.titleDelay)
              sources(recording: detail?.inlineRecording?.label).padding(.leading, 16)
              // 箭头只在指着、选中或展开时出现；不出现时仍占位，右端的图标不跟着挪。
              DisclosureChevron(expanded: expanded)
                .foregroundStyle(expanded ? accent : Palette.muted)
                .opacity(hovering || expanded || selected ? 1 : 0)
                .animation(Motion.quick, value: hovering)
                .padding(.leading, 12).accessibilityHidden(true)
            }
            if !copy.description.isEmpty || previous?.description.isEmpty == false {
              InkCrossfadeText(current: description(copy), previous: previous.map(description),
                               moment: textMoment, delay: InkMoments.descriptionDelay)
            }
          }
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, TimelineReadingLayout.edge)
        .padding(.vertical, rowPadding)
        .background { ReadingRowBackground(selected: selected, hovering: hovering) }
        .contentShape(Rectangle())
      }
      .buttonStyle(TimelineRowStyle())
      // 专注块是规则生成的，没有可改写的描述，也不是用户的记录，右键不放改写和删除。
      .contextMenu { if !item.isFocus && !item.isMediaGroup { SegmentContextMenuItems(item: item, day: day, offersThreadStory: offersThreadStory) } }
      .hoverState($hovering)
      .accessibilityAddTraits(selected ? .isSelected : [])
      .accessibilityValue(TimelineRowStyle.status(draft: isDraft, organizing: isOrganizing, expanded: expanded))
      .accessibilityHint(expanded ? L10n.collapseOriginalRecords : L10n.expandOriginalRecords)
      if showsEditHint && !expanded {
        EditHintLabel(kind: .timeline)
          .padding(.leading, TimelineReadingLayout.contentInset(readingScale))
          .padding(.trailing, TimelineReadingLayout.edge)
          .padding(.bottom, 12)
      }
      if expanded, item.isMediaGroup, let ids = item.recordIds {
        MediaGroupList(ids: ids)
          .padding(.leading, TimelineReadingLayout.contentInset(readingScale))
          .padding(.trailing, TimelineReadingLayout.edge).padding(.bottom, 16)
      } else if let detail {
        detail.environment(\.excerptQuery, highlight).padding(.bottom, 16).transition(.identity)
      }
    }
    .overlay(alignment: .topLeading) {
      if isDraft || polish != nil {
        InkDot(accent: accent, moment: polish?.moment)
          .background {
            if polish != nil { Color.clear.onInkWindowHide { polish = nil } }
          }
          .scaleEffect(readingScale)
          .offset(x: TimelineReadingLayout.markerCenter(readingScale) - InkDot.diameter / 2,
                  y: rowPadding + TextSize.scaled(9.5, readingScale) - InkDot.diameter / 2)
      }
    }
    .onInkVisibilityChange { visible in
      onScreen = visible
      if !visible { polish = nil }
    }
    .onChange(of: copy) { old, new in
      if InkMoments.shouldPolish(wasDraft: old.isDraft, isDraft: new.isDraft, sameDay: old.day == new.day,
                                 visible: onScreen && WindowVisibility.visible) {
        polish = Polish(previous: old, moment: InkMoment(reduced: reduceMotion || Motion.reduced))
      } else {
        polish = nil
      }
    }
    .onChange(of: reduceMotion) { if reduceMotion { polish = nil } }
    .onDisappear { polish = nil }
    .task(id: polish?.moment) {
      guard let moment = polish?.moment else { return }
      do {
        try await Task.sleep(for: .seconds(moment.reduced ? InkMoments.briefFade : InkMoments.polishTextDuration))
        guard polish?.moment == moment else { return }
        if !moment.reduced {
          polish?.previous = nil
          try await Task.sleep(for: .seconds(InkMoments.polishDuration - InkMoments.polishTextDuration))
        }
      } catch { return }
      if polish?.moment == moment { polish = nil }
    }
  }

  private func marked(_ text: String) -> SwiftUI.Text {
    guard !highlight.isEmpty else { return Text(text) }
    return Text(SearchText.attributed(SearchSnippet.highlight(text, query: highlight)))
  }

  private func title(_ copy: Copy) -> some View {
    marked(copy.title).font(.system(size: TextSize.scaled(TextSize.title, readingScale), weight: copy.isDraft || item.isFocus ? .regular : .medium))
      .foregroundStyle(subdued ? Palette.readingBody : Palette.ink).fixedSize(horizontal: false, vertical: true)
      .contentTransition(.interpolate)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private func description(_ copy: Copy) -> some View {
    if copy.description.isEmpty {
      Color.clear.frame(height: 0)
    } else {
      marked(copy.description).readingText(subdued ? Palette.muted : Palette.readingBody)
        .lineLimit(compactPreview && !expanded ? 1 : nil)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, 8)
        .contentTransition(.opacity)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func sources(recording: String?) -> some View {
    HStack(spacing: 8) {
      if isOrganizing {
        ProgressView().controlSize(.mini).accessibilityHidden(true).transition(.opacity)
      }
      if let projectName {
        // 和录音来源并排时先给常用的短项目名留足空间，长名字仍截断，避免挤走标题。
        Text(projectName).lineLimit(1).help(projectName)
          .frame(maxWidth: recording == nil ? nil : TextSize.scaled(8 * TextSize.meta, readingScale), alignment: .trailing)
          .fixedSize(horizontal: recording != nil, vertical: false)
      }
      if let recording {
        Text((projectName == nil ? "" : "· ") + recording).fixedSize()
      }
      TimelineSourceIcons(item: item, size: 16).fixedSize()
    }
    .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
    // 图标的中线对准标题第一行的字心。
    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + TextSize.scaled(6, readingScale) }
  }
}

/// 时间列：第一行开始时刻，下面一行结束时刻，数字左对齐。段和原始记录共用。
/// 段的开始时刻用墨色，沿左边找时间时先看到它；结束时刻和展开后的原始记录用淡色。
struct TimelineTimeColumn: View {
  @Environment(\.readingScale) private var readingScale
  let times: ReviewTime.Times
  var nested = false

  var body: some View {
    VStack(alignment: .leading, spacing: nested ? 4 : TextSize.scaled(12, readingScale)) {
      Text(times.start).fontWeight(nested ? .regular : .semibold).foregroundStyle(nested ? Palette.muted : Palette.ink)
      if let end = times.end { Text(end).foregroundStyle(Palette.muted) }
    }
    .font(.clock(TextSize.scaled(TextSize.body, readingScale)))
    .fixedSize(horizontal: true, vertical: false)
    .frame(width: TimelineReadingLayout.timeWidth(readingScale), alignment: .leading)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(times.end.map { L10n.activityPeriod(from: times.start, to: $0) } ?? times.start)
  }
}

struct TimelineSourceIcons: View {
  @Environment(\.readingScale) private var readingScale
  let item: DayDiary.Item
  var size: CGFloat = 16

  private var icons: [DayDiary.Item.App] {
    let apps = item.apps ?? []
    let appSources = Set(apps.map(\.source))
    let candidates = apps + item.sources.filter { !appSources.contains($0) }
      .map { DayDiary.Item.App(source: $0, app: nil) }
    var seen = Set<String>()
    return candidates.filter {
      seen.insert(TimelineSourceIdentity(source: $0.source, app: $0.app, name: $0.name).groupKey).inserted
    }
  }

  private func label(for app: DayDiary.Item.App) -> String {
    TimelineSourceIdentity(source: app.source, app: app.app, name: app.name).label
  }

  var body: some View {
    HStack(spacing: 8) {
      ForEach(Array(icons.prefix(3)), id: \.self) { app in
        let text = label(for: app)
        SourceGlyph(source: app.source, app: app.app, size: size, readingScale: readingScale)
          .help(text)
          // 自己画的图形不进读屏，名字要挂在外面这一层。
          .accessibilityElement(children: .ignore).accessibilityLabel(text)
      }
    }
    .help(icons.map(label(for:)).joined(separator: L10n.listSeparator))
  }
}

struct TimelineRowStyle: ButtonStyle {
  static func status(draft: Bool, organizing: Bool = false, expanded: Bool) -> String {
    let label = expanded ? L10n.expanded : L10n.collapsed
    if organizing { return L10n.summarizing + L10n.comma + label }
    return draft ? L10n.text(zh: "草稿", en: "Draft") + L10n.comma + label : label
  }

  func makeBody(configuration: Configuration) -> some View {
    configuration.label.background(configuration.isPressed ? Palette.fill : Color.clear,
                                   in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .pressFeedback(configuration.isPressed)
  }
}

struct TimelineSegmentRecords: View {
  @Environment(\.readingScale) private var readingScale
  let day: Date
  let item: DayDiary.Item
  let dayRecords: [HistoryRecord]?
  var offersThreadStory = false
  let loadKey: LoadKey
  @Bindable var recordsState: TimelineSegmentRecordsReading
  let inlineRecording: InlineRecording?

  @Environment(ViewerStore.self) private var store

  struct LoadKey: Equatable {
    let ids: [String]?
    let draft: Bool
    let revision: Int
  }

  /// 只有整段就是这一场录音时才共用时间列和标题。另有标题、警示或不同起止时刻的原文仍单列。
  struct InlineRecording {
    let id: String
    let label: String
    let turns: [SpeechExcerpt.Turn]

    @MainActor init?(item: DayDiary.Item, state: TimelineSegmentRecordsReading) {
      guard let rows = state.records.value, let first = rows.first, rows.count == item.recordIds?.count,
            state.conversations.count == 1, let scene = state.conversations.first,
            SpeechExcerpt.repeatsTitle(scene, in: item),
            rows.allSatisfy({ $0.source == first.source && scene.recordIds.contains($0.id)
              && $0.sensitivity != "private" && $0.sensitivity != "redacted" && ($0.redactions ?? 0) == 0 }),
            let start = item.start, let end = item.end, start == first.start, end == rows.map({ $0.end ?? $0.start }).max(),
            TimelinePresence.hasDuration(activeSeconds: item.activeSeconds, start: start, end: end)
      else { return nil }
      turns = SpeechExcerpt.turns(scene, within: rows)
      guard !turns.isEmpty else { return nil }
      id = first.id
      let duration = end.timeIntervalSince(start)
      label = [TimelineSourceIdentity(record: first).label, duration >= 60 ? Fmt.duration(duration) : nil]
        .compactMap { $0 }.joined(separator: " · ")
    }
  }

  private var records: Loader<[HistoryRecord]> { recordsState.records }
  private var contentInset: CGFloat { TimelineReadingLayout.contentInset(readingScale) }
  /// 这一段在时间线上写的标题；还没有标题的录音写的就是那句原话。
  private var listedTitle: String { item.listed(isDraft: loadKey.draft).title.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let inlineRecording, SpeechExcerpt.only(inlineRecording.turns, saysTitle: listedTitle) {
        Button(L10n.showOriginal) { store.path.append(.reviewRecord(inlineRecording.id)) }
          .buttonStyle(.accentLink)
          .padding(.leading, contentInset).padding(.bottom, 4)
      } else if let inlineRecording {
        SpeechExcerpt(turns: inlineRecording.turns, more: L10n.text(zh: "读完这场对话", en: "Read the whole conversation"),
                      opensFromText: true) {
          store.path.append(.reviewRecord(inlineRecording.id))
        }
        .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge).padding(.bottom, 8)
      } else if recordsState.loadedKey == loadKey, let rows = records.value {
        let groups = ReviewActivity.segmentRecords(rows)
        entryRows(SegmentEntry.list(groups.visible), total: rows.count)
        if !groups.collapsed.isEmpty {
          DisclosureGroup(L10n.backgroundRecordCount(groups.collapsed.count), isExpanded: $recordsState.showsBackgroundRecords) {
            recordRows(groups.collapsed, total: rows.count)
          }
          .disclosureGroupStyle(TimelineRecordDisclosureStyle(contentInset: contentInset))
        }
      } else if let error = records.error {
        Text(error).foregroundStyle(Palette.attention).padding(.leading, contentInset)
        Button(L10n.retry) { Task { await load() } }.buttonStyle(.accentLink).padding(.leading, contentInset)
      } else {
        DelayedProgress(label: L10n.loadingOriginalRecords).padding(.leading, contentInset)
      }
      SegmentActionRow(item: item, day: day, offersThreadStory: offersThreadStory)
        .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge)
        .padding(.top, 4)
    }
    .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
    .task(id: loadKey) { if recordsState.loadedKey != loadKey { await load() } }
  }

  private func entryRows(_ entries: [SegmentEntry], total: Int) -> some View {
    let chats = entries.count { if case .chat = $0 { true } else { false } }
    return ForEach(entries) { entry in
      switch entry {
      case .record(let record): recordEntry(record, total: total, alone: entries.count == 1)
      case .chat(let name, let messages):
        // 一对一聊天里名字就是对方，行首已经写了；段的标题就是群名时也不再写一遍。
        ChatExcerpt(name: chats > 1 || messages.contains(where: ChatMessage.isGroup) && name != listedTitle ? name : nil, messages: messages,
                    timeWidth: TimelineReadingLayout.timeWidth(readingScale), gutter: TimelineReadingLayout.gutter(readingScale)) { record in
          store.path.append(.reviewRecord(record.id))
        }
      }
    }
  }

  private func recordRows(_ rows: [HistoryRecord], total: Int) -> some View {
    ForEach(rows) { recordRow($0, total: total) }
  }

  /// 录音和 AI 会话不只写来源名，下面接着列人说的话（docs/rules/reading-ui.md，2026-12-05）。
  /// 一场对话切成的几条录音合成一行，话列在第一条下面。
  @ViewBuilder private func recordEntry(_ record: HistoryRecord, total: Int, alone: Bool) -> some View {
    if let scene = recordsState.conversations.first(where: { $0.recordIds.contains(record.id) }) {
      let members = (records.value ?? []).filter { scene.recordIds.contains($0.id) }
      if members.first?.id == record.id {
        let turns = SpeechExcerpt.turns(scene, within: members)
        // 这场的标题和段的标题一样时只写来源，免得同一句话上下各写一遍。
        let repeats = SpeechExcerpt.repeatsTitle(scene, in: item)
        let words = SpeechExcerpt.only(turns, saysTitle: listedTitle) ? [] : turns
        VStack(alignment: .leading, spacing: 8) {
          RecordRow(record: record, run: SpeechExcerpt.run(scene, members: members), selected: false, expanded: false,
                    nested: true, titleOverride: repeats ? TimelineSourceIdentity(record: record).label : nil,
                    alignsTimeLeading: true, knownTimes: alone ? times : nil) { store.path.append(.reviewRecord(record.id)) }
          if !words.isEmpty {
            SpeechExcerpt(turns: words, more: L10n.text(zh: "读完这场对话", en: "Read the whole conversation")) {
              store.path.append(.reviewRecord(record.id))
            }
            .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge).padding(.bottom, 8)
          }
        }
      }
    } else if let tool = AgentTools.session(source: record.source), let body = record.body,
              case let turns = SpeechExcerpt.turns(session: body, tool: tool.label, record: record), !turns.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        // 会话的标题就是第一句话，下面已经列出来了；这一行只写工具和项目。
        RecordRow(record: record, run: nil, selected: false, expanded: false, nested: true,
                  titleOverride: RecordText.origin(record), alignsTimeLeading: true, knownTimes: alone ? times : nil) { store.path.append(.reviewRecord(record.id)) }
        SpeechExcerpt(turns: turns, more: L10n.text(zh: "读完这次会话", en: "Read the whole session")) {
          store.path.append(.reviewRecord(record.id))
        }
        .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge).padding(.bottom, 8)
      }
    } else {
      recordRow(record, total: total, knownTimes: alone ? times : nil)
    }
  }

  /// 段自己那一行已经写了的起止时刻。
  private var times: ReviewTime.Times { ReviewTime.times(item, on: day) }

  private func recordRow(_ record: HistoryRecord, total: Int, knownTimes: ReviewTime.Times? = nil) -> some View {
    RecordRow(record: record, run: nil, selected: false, expanded: false, nested: true,
              titleOverride: sourceTitle(for: record, count: total), alignsTimeLeading: true, knownTimes: knownTimes) {
      store.path.append(.reviewRecord(record.id))
    }
  }

  private func sourceTitle(for record: HistoryRecord, count: Int) -> String? {
    guard TimelinePresence.repeatsTitle(recordCount: item.recordIds?.count ?? count,
      recordTitle: record.title, segmentTitle: item.title) else { return nil }
    return TimelineSourceIdentity(record: record).label
  }

  private func load() async {
    let key = loadKey
    await records.run {
      guard let ids = item.recordIds else { return [] }
      let rows: [HistoryRecord]
      if let dayRecords {
        let idSet = Set(ids)
        // 整天的列表不带正文，聊天和 AI 会话要读到说的话，单独取。
        let found = dayRecords.filter { idSet.contains($0.id) && ChatMessage.chat($0) == nil && AgentTools.session(source: $0.source) == nil }
        let missing = try await store.dataSource.missingRecords(ids, from: found)
        rows = found + missing
      } else {
        rows = try await store.dataSource.recordsByIDs(ids)
      }
      try Task.checkCancellation()
      // 一段之内按先后读。
      let sorted = rows.filter { !key.draft || $0.sensitivity != "private" }
        .sorted { ($0.start, $0.id) < ($1.start, $1.id) }
      // 录音按场读整理过的原文，和记录页同一个接口；同一场只读一次，私密的不读，读不到就只列来源行。
      var scenes: [ConversationDetail] = []
      for record in sorted where AudioSource.isAudio(record.source) && record.sensitivity != "private"
        && !scenes.contains(where: { $0.recordIds.contains(record.id) }) {
        if let scene = try? await store.dataSource.conversation(record.id) { scenes.append(scene) }
        try Task.checkCancellation()
      }
      recordsState.conversations = scenes
      return sorted
    }
    if !Task.isCancelled, records.error == nil { recordsState.loadedKey = key }
  }
}

/// 一段聊天：每行是谁说了什么，点开看那条记录。
struct ChatExcerpt: View {
  @Environment(\.readingScale) private var readingScale
  /// 正在单独看的那一句：显示全文，能选中文字，标出命中的几个字。
  struct Focus { let text: String; let hit: NSRange? }
  let name: String?
  let messages: [HistoryRecord]
  var selected: String? = nil
  var focus: Focus? = nil
  let timeWidth: CGFloat
  let gutter: CGFloat
  var timeAlignment: Alignment = .leading
  /// 时间线里是阅读正文；详细档是密集的清单，和那里的标题一样用 13。
  var textSize = TextSize.reading
  /// 详细档只取了要显示的消息，展开时由外层补读这一个聊天。
  struct Expansion { let total: Int; let expanded: Bool; let toggle: () -> Void }
  var expansion: Expansion? = nil
  let open: (HistoryRecord) -> Void
  @State private var showAll = false

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let name {
        Text(name).font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .medium)).foregroundStyle(Palette.muted)
          .padding(.leading, contentInset).padding(.bottom, 4)
          .accessibilityAddTraits(.isHeader)
      }
      let shown = expansion != nil || showAll ? messages[...] : messages.prefix(SegmentEntry.chatLimit)
      let lines = ForEach(Array(zip(shown.indices, shown)), id: \.1.id) { index, message in
        let time = ViewerFormat.clock(message.start)
        let repeated = index > 0 && ViewerFormat.clock(messages[index - 1].start) == time
        ChatLine(message: message, time: repeated ? nil : time, selected: message.id == selected,
                 focus: message.id == selected ? focus : nil, timeWidth: timeWidth, gutter: gutter,
                 timeAlignment: timeAlignment, textSize: textSize) { open(message) }
          .id(message.id)
      }
      // 手动展开几千条消息时，只排版当前正在读的部分。定位预览保留完整布局，以便一次滚到命中句。
      if expansion != nil && shown.count > SegmentEntry.chatLimit {
        LazyVStack(alignment: .leading, spacing: 0) { lines }
      } else { lines }
      let count = expansion?.total ?? messages.count
      if count > SegmentEntry.chatLimit {
        Button((expansion?.expanded ?? showAll) ? L10n.collapse : L10n.text(zh: "展开全部 \(count) 条", en: "Show all \(count) messages")) {
          if let expansion { expansion.toggle() } else { showAll.toggle() }
        }
          .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
          .padding(.leading, contentInset).padding(.vertical, 4)
      }
    }
    // 选中的那句排在后面时，直接展开到能看见它。
    .onChange(of: selected, initial: true) {
      if expansion == nil && messages.dropFirst(SegmentEntry.chatLimit).contains(where: { $0.id == selected }) { showAll = true }
    }
  }

  private var contentInset: CGFloat { TimelineReadingLayout.edge + timeWidth + gutter }
}

private struct ChatLine: View {
  @Environment(\.excerptQuery) private var excerptQuery
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  let message: HistoryRecord
  let time: String?
  let selected: Bool
  let focus: ChatExcerpt.Focus?
  let timeWidth: CGFloat
  let gutter: CGFloat
  let timeAlignment: Alignment
  let textSize: CGFloat
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Group {
      if focus != nil { line.textSelection(.enabled) }
      else { Button(action: action) { line }.buttonStyle(.plain).hoverState($hovering) }
    }
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private var line: some View {
    let size = TextSize.scaled(textSize, readingScale)
    return HStack(alignment: .firstTextBaseline, spacing: gutter) {
      Text(time ?? "").font(.clock(TextSize.scaled(TextSize.body, readingScale))).foregroundStyle(Palette.muted)
        .textSelection(.disabled)
        .fixedSize().frame(width: timeWidth, alignment: timeAlignment)
      (Text(speaker.map { $0 + "　" } ?? "")
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .semibold))
        .foregroundStyle(speaker == L10n.speaker("我") ? accent : Palette.muted) + words)
        .font(.system(size: size))
        .lineSpacing(textSize == TextSize.reading ? TextSize.readingLineSpacing(size) : TextSize.lineSpacing(size))
        .lineLimit(focus == nil ? 8 : nil)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
      if message.sensitivity == "private" {
        PrivateRecordIcon()
      }
    }
    .padding(.horizontal, TimelineReadingLayout.edge).padding(.vertical, 4)
    .background { ReadingRowBackground(selected: selected, hovering: hovering) }
    .contentShape(Rectangle())
  }

  private var speaker: String? { ChatMessage.speaker(message) }

  private var words: SwiftUI.Text {
    if focus == nil, !excerptQuery.isEmpty {
      return Text(SearchText.excerpt(AttributedString(message.body ?? ""), query: excerptQuery))
        .foregroundStyle(Palette.readingBody)
    }
    let text = (focus?.text ?? message.body ?? "") as NSString
    let hit = focus?.hit ?? NSRange(location: 0, length: 0)
    return Text(text.substring(to: hit.location)).foregroundStyle(Palette.readingBody)
      + Text(SearchText.mark(text.substring(with: hit)))
      + Text(text.substring(from: NSMaxRange(hit))).foregroundStyle(Palette.readingBody)
  }
}

struct TimelineRecordDisclosureStyle: DisclosureGroupStyle {
  @Environment(\.readingScale) private var readingScale
  var contentInset: CGFloat = 0
  func makeBody(configuration: Configuration) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        Motion.animate { configuration.isExpanded.toggle() }
      } label: {
        HStack(spacing: 8) {
          DisclosureChevron(expanded: configuration.isExpanded, size: TextSize.scaled(11, readingScale), sideways: true)
          configuration.label
        }
        .foregroundStyle(Palette.muted)
        .padding(.vertical, 4)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityValue(configuration.isExpanded ? L10n.expanded : L10n.collapsed)
      .padding(.leading, contentInset)
      if configuration.isExpanded { configuration.content.transition(.reveal) }
    }
  }
}

/// 说话人和原话按首行对齐，连续发言只标一次名字。合并了录音行时由原话承接打开记录的动作。
struct SpeechExcerpt: View {
  @Environment(\.excerptQuery) private var excerptQuery
  @Environment(\.readingScale) private var readingScale
  @State private var hovering = false
  struct Turn: Hashable {
    let speaker: String?
    let text: String
    var reply = false
    var me = false
  }
  let turns: [Turn]
  let more: String
  var opensFromText = false
  let open: () -> Void
  static let limit = 6

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if opensFromText {
        Button(action: open) {
          dialogue.contentShape(Rectangle()).background { ReadingRowBackground(selected: false, hovering: hovering) }
        }
        .buttonStyle(.plain).hoverState($hovering).help(more).accessibilityHint(more)
      } else {
        // Keep links in formatted AI replies interactive.
        dialogue
      }
      if turns.count > Self.limit {
        Button(more, action: open).buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
      }
    }
  }

  private var dialogue: some View {
    let shown = Array(turns.prefix(Self.limit))
    let hasSpeakers = shown.contains { $0.speaker != nil }
    return Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 12) {
      ForEach(Array(shown.enumerated()), id: \.offset) { index, turn in
        GridRow(alignment: .firstTextBaseline) {
          if hasSpeakers {
            if let speaker = turn.speaker,
               index == 0 || shown[index - 1].speaker != speaker || shown[index - 1].me != turn.me {
              SpeakerName(speaker, me: turn.me).lineLimit(2).fixedSize(horizontal: false, vertical: true).help(speaker)
                .frame(maxWidth: TextSize.scaled(104, readingScale), alignment: .leading)
                .fixedSize(horizontal: true, vertical: false)
            } else {
              Color.clear.frame(width: 0, height: 0).accessibilityHidden(true)
            }
          }
          words(turn)
            .readingText(Palette.ink).lineLimit(6)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
    }
    .multilineTextAlignment(.leading)
    .padding(.vertical, 8)
  }

  private func words(_ turn: Turn) -> SwiftUI.Text {
    if !turn.reply && excerptQuery.isEmpty { return Text(turn.text) }
    let text = turn.reply ? ReplyText.attributed(turn.text) : AttributedString(turn.text)
    return Text(SearchText.excerpt(text, query: excerptQuery))
  }

  /// 整场只有一句，而且标题写的就是这一句。标点是整理时补的，不算不同。
  static func only(_ turns: [Turn], saysTitle title: String) -> Bool {
    func words(_ text: String) -> String { text.filter { $0.isLetter || $0.isNumber } }
    return turns.count == 1 && words(turns[0].text) == words(title)
  }

  static func repeatsTitle(_ scene: ConversationDetail, in item: DayDiary.Item) -> Bool {
    scene.title.map { $0.trimmingCharacters(in: .whitespaces) == item.title.trimmingCharacters(in: .whitespaces) } ?? true
  }

  /// 一场对话里落在这一段的话。整场可能跨好几段，只取这几条录音的时间之内的。
  static func turns(_ scene: ConversationDetail, within members: [HistoryRecord]) -> [Turn] {
    let start = members.map(\.start).min(), end = members.map { $0.end ?? $0.start }.max()
    return Array(scene.turns.lazy.compactMap { turn -> Turn? in
      if let at = ViewerTime.parse(turn.at), let start, let end,
         at < start.addingTimeInterval(-1) || at > end.addingTimeInterval(1) { return nil }
      let text = turn.text.trimmingCharacters(in: .whitespacesAndNewlines)
      let speaker = turn.displaySpeaker()
      return text.isEmpty ? nil : Turn(speaker: speaker.name, text: text, me: speaker.me)
    }.prefix(limit + 1))
  }

  /// AI 会话按标记拆开，标记的认法和记录页一样（SessionDialogue）。长会话只取开头几段的文字，多取一段用来判断还有没有。
  static func turns(session body: String, tool: String, record: HistoryRecord? = nil) -> [Turn] {
    let text = body as NSString
    return Array(SessionDialogue.turns(body, record: record).lazy.compactMap { turn -> Turn? in
      let words = text.substring(with: turn.range).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !words.isEmpty else { return nil }
      return Turn(speaker: turn.speaker.map { $0 == "AI" ? tool : L10n.speaker($0) }, text: words, reply: turn.speaker == "AI",
                  me: turn.speaker == "我")
    }.prefix(limit + 1))
  }

  /// 这一段里同一场对话的几条录音合成一行：标题用这场的总结标题，时间是这几条的起止。
  static func run(_ scene: ConversationDetail, members: [HistoryRecord]) -> RecordRun {
    let start = members.map(\.start).min() ?? .now, end = members.map { $0.end ?? $0.start }.max() ?? start
    return RecordRun(records: members.reversed(), conversation: ConversationRef(
      id: scene.id, recordIds: scene.recordIds, startMs: start.timeIntervalSince1970 * 1000,
      endMs: end.timeIntervalSince1970 * 1000, app: scene.app, title: scene.title))
  }
}
