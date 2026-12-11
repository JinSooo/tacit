import SwiftUI
import CollectorCore

enum TimelineDensity: String {
  /// 旧版存档位用的键，现在只在启动时删掉它。
  static let preferenceKey = "viewer.timelineDensity"
  case compact, detailed
}

enum TimelineReadingLayout {
  // 与原始记录行共用时间列和轴心，展开后仍是同一条时间线。
  // 720 时描述一行约 40 个 15pt 汉字：再宽，读到行尾要横扫半个屏幕。
  static let width: CGFloat = 720
  /// 当天概述常有三四行，一行约 36 个字才好读（项目页的一句话概况不限，免得断出只剩几个字的尾行）。
  static let headlineWidth: CGFloat = 660
  static let edge: CGFloat = 8
  static let gap: CGFloat = 8
  static func timeWidth(_ scale: CGFloat) -> CGFloat { TextSize.scaled(AppLanguage.current == .zh ? 46 : 68, scale) }
  static func markerWidth(_ scale: CGFloat) -> CGFloat { TextSize.scaled(22, scale) }
  static func gutter(_ scale: CGFloat) -> CGFloat { gap + markerWidth(scale) + gap }
  static func axis(_ scale: CGFloat) -> CGFloat { edge + timeWidth(scale) + gap + (markerWidth(scale) - 1) / 2 }
  static func contentInset(_ scale: CGFloat) -> CGFloat { edge + timeWidth(scale) + gutter(scale) }
}

struct TimelineSegmentRow: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  let day: Date
  let item: DayDiary.Item
  var records: [HistoryRecord]? = nil
  var projectName: String? = nil
  var offersThreadStory = false
  var isDraft = false
  var isOrganizing = false
  var location = ReadingSession.Location()
  /// 搜索时在标题和描述里标出查询词。
  var highlight = ""
  /// 键盘选中了这一行。
  var selected = false
  let expanded: Bool
  let onToggle: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var hovering = false
  @State private var onScreen = false
  @State private var polish: Polish?

  private static let rowPadding: CGFloat = 16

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
    Copy(day: day, isDraft: isDraft, title: isDraft ? L10n.draftTitle(item.title) : item.title,
         description: item.description)
  }

  var body: some View {
    let copy = self.copy
    let previous = polish?.previous
    let textMoment = previous == nil ? nil : polish?.moment
    VStack(alignment: .leading, spacing: 0) {
      Button { Motion.animate { onToggle() } } label: {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
          TimelineTimeColumn(times: ReviewTime.times(item, on: day))
            .padding(.trailing, TimelineReadingLayout.gutter(readingScale))
          VStack(alignment: .leading, spacing: 0) {
            // 出处只占标题那一行的右端；描述在下面占满整栏，每段都在同一条右边线换行。
            HStack(alignment: .firstTextBaseline, spacing: 0) {
              InkCrossfadeText(current: title(copy), previous: previous.map(title),
                               moment: textMoment, delay: InkMoments.titleDelay)
              sources.padding(.leading, 20)
            }
            if !copy.description.isEmpty || previous?.description.isEmpty == false {
              InkCrossfadeText(current: description(copy), previous: previous.map(description),
                               moment: textMoment, delay: InkMoments.descriptionDelay)
            }
          }
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          // 箭头只在指着、选中或展开时出现；不出现时仍占位，右端的图标不跟着挪。
          DisclosureChevron(expanded: expanded)
            .foregroundStyle(expanded ? accent : Palette.muted)
            .opacity(hovering || expanded || selected ? 1 : 0)
            .animation(Motion.quick, value: hovering)
            .padding(.leading, 12).accessibilityHidden(true)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, TimelineReadingLayout.edge)
        .padding(.vertical, Self.rowPadding)
        .background(selected ? accent.opacity(0.13) : hovering ? Palette.fill.opacity(0.7) : .clear,
                    in: RoundedRectangle(cornerRadius: Radius.group, style: .continuous))
        .contentShape(Rectangle())
      }
      .buttonStyle(TimelineRowStyle())
      .hoverState($hovering)
      .accessibilityAddTraits(selected ? .isSelected : [])
      .accessibilityValue((isOrganizing ? L10n.summarizing + L10n.comma : "") + (expanded ? L10n.expanded : L10n.collapsed))
      .accessibilityHint(expanded ? L10n.collapseOriginalRecords : L10n.expandOriginalRecords)
      if expanded {
        let recordLocation = location.child("records/\(location.subpage ?? "")/\(item.key(on: TimelineDay.key(day)))/\(item.timelineRowKey)")
        let state = store.session(in: location.stack).state(recordLocation) { TimelineSegmentRecordsReading() }
        TimelineSegmentRecords(day: day, item: item, dayRecords: records,
                               offersThreadStory: offersThreadStory, isDraft: isDraft, recordsState: state)
          .padding(.bottom, 16)
          .transition(.reveal)
      }
    }
    .background(alignment: .leading) {
      Rectangle().fill(Palette.hairline).frame(width: 1)
        .offset(x: TimelineReadingLayout.axis(readingScale))
        .accessibilityHidden(true).allowsHitTesting(false)
    }
    .overlay(alignment: .topLeading) {
      InkDot(isDraft: isDraft, color: expanded ? accent : Palette.muted, accent: accent, moment: polish?.moment)
        .background {
          if polish != nil { Color.clear.onInkWindowHide { polish = nil } }
        }
        // Enlarge the resting marker while leaving the ink animation at its original size.
        .scaleEffect(polish == nil ? readingScale : 1)
        .offset(x: TimelineReadingLayout.axis(readingScale) - (InkDot.diameter - 1) / 2,
                y: Self.rowPadding + TextSize.scaled(9.5, readingScale) - InkDot.diameter / 2)
        .animation(Motion.quick, value: expanded)
    }
    .onInkVisibilityChange { visible in
      onScreen = visible
      if !visible { polish = nil }
    }
    .onChange(of: copy) { old, new in
      if InkMoments.shouldPolish(wasDraft: old.isDraft, isDraft: new.isDraft, sameDay: old.day == new.day,
                                 visible: onScreen && WindowVisibility.visible) {
        polish = Polish(previous: old, moment: InkMoment(reduced: Motion.reduced))
      } else {
        polish = nil
      }
    }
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
    return Text(SearchText.attributed(SearchSnippet.highlight(text, query: highlight), accent: accent))
  }

  private func title(_ copy: Copy) -> some View {
    marked(copy.title).font(.system(size: TextSize.scaled(TextSize.title, readingScale), weight: copy.isDraft ? .regular : .medium))
      .foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
      .contentTransition(.interpolate)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private func description(_ copy: Copy) -> some View {
    if copy.description.isEmpty {
      Color.clear.frame(height: 0)
    } else {
      marked(copy.description).readingText()
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, 6)
        .contentTransition(.opacity)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private var sources: some View {
    HStack(spacing: 8) {
      if isOrganizing {
        ProgressView().controlSize(.mini).accessibilityHidden(true).transition(.opacity)
      }
      if let projectName {
        Text(projectName).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted).lineLimit(1)
          .help(projectName)
      }
      TimelineSourceIcons(item: item, size: 16).fixedSize()
    }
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
    VStack(alignment: .leading, spacing: 2) {
      Text(times.start).fontWeight(nested ? .regular : .medium).foregroundStyle(nested ? Palette.muted : Palette.ink)
      if let end = times.end { Text(end).foregroundStyle(Palette.muted) }
    }
    .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).monospacedDigit()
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
    HStack(spacing: size == 20 ? 8 : 6) {
      ForEach(Array(icons.prefix(3)), id: \.self) { app in
        let text = label(for: app)
        SourceGlyph(source: app.source, app: app.app, size: size, showsTile: true, readingScale: readingScale)
          .help(text).accessibilityLabel(text)
      }
    }
    .help(icons.map(label(for:)).joined(separator: L10n.listSeparator))
  }
}

struct TimelineRowStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.background(configuration.isPressed ? Palette.fill : Color.clear,
                                   in: RoundedRectangle(cornerRadius: Radius.group, style: .continuous))
      .pressFeedback(configuration.isPressed)
  }
}

struct TimelineSegmentRecords: View {
  @Environment(\.readingScale) private var readingScale
  let day: Date
  let item: DayDiary.Item
  let dayRecords: [HistoryRecord]?
  var offersThreadStory = false
  var isDraft = false
  @Bindable var recordsState: TimelineSegmentRecordsReading

  @Environment(ViewerStore.self) private var store
  @State private var correcting = false
  @State private var confirmsDeletion = false
  @State private var deletionMembers: [String]?
  @State private var deleting = false
  @State private var deleteError: String?
  @State private var confirmsExclusion = false
  @State private var exclusion: Exclusion?
  @State private var excluding = false

  private struct Exclusion {
    let day: Date
    let item: DayDiary.Item
    let recordIds: [String]
    let binding: HubBinding.Route
  }

  struct LoadKey: Equatable {
    let ids: [String]?
    let draft: Bool
    let revision: Int
  }

  private var records: Loader<[HistoryRecord]> { recordsState.records }
  private var loadKey: LoadKey { LoadKey(ids: item.recordIds, draft: isDraft, revision: store.revision) }
  private var contentInset: CGFloat { TimelineReadingLayout.contentInset(readingScale) }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if recordsState.loadedKey == loadKey, let rows = records.value {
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
      HStack(alignment: .top, spacing: 16) {
        FlowLayout(spacing: 16, lineSpacing: 8) {
          if offersThreadStory, let threadId = item.threadId {
            Button(L10n.taskHistory) { store.path.append(.threadStory(threadId)) }.buttonStyle(.accentLink)
          }
          if store.canManageBackend, let members = item.recordIds, !members.isEmpty, item.start != nil {
            Button(L10n.excludeFromSummaries) {
              guard let binding = store.api.currentBinding else { return }
              exclusion = Exclusion(day: day, item: item, recordIds: members, binding: binding)
              deleteError = nil
              confirmsExclusion = true
            }.buttonStyle(.accentLink).disabled(excluding || deleting)
          }
          if !isDraft {
            Button(L10n.thisActivityIsWrong) { correcting = true }.buttonStyle(.accentLink)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if !isDraft {
          // 删除和记录详情一样：放在右端、只染胭脂色文字，离常用操作远一点。
          Button(L10n.delete) {
            guard let members = item.recordIds, !members.isEmpty else { return }
            deletionMembers = members
            confirmsDeletion = true
          }
          .buttonStyle(.plain).foregroundStyle(Palette.attention).fixedSize()
          .disabled(deleting || item.recordIds?.isEmpty != false)
        }
      }
      .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge)
      .padding(.top, 4)
      if let deleteError {
        Text(deleteError).padding(.leading, contentInset).foregroundStyle(Palette.attention)
      }
    }
    .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
    .task(id: loadKey) { if recordsState.loadedKey != loadKey { await load() } }
    .editSheet(isPresented: $correcting) { SegmentCorrectionSheet(day: day, item: item, onSaved: $0) }
    .confirmationDialog(L10n.deleteThisActivitysRecords, isPresented: $confirmsDeletion, titleVisibility: .visible, presenting: deletionMembers) { members in
      Button(L10n.delete, role: .destructive) { Task { await delete(recordIds: members) } }
      Button(L10n.cancel, role: .cancel) {}
    } message: { members in
      Text(L10n.deletingActivityRecords(members.count))
    }
    .confirmationDialog(L10n.excludeActivityFromSummaries, isPresented: $confirmsExclusion, titleVisibility: .visible, presenting: exclusion) { selection in
      Button(L10n.excludeFromSummaries) { Task { await exclude(selection) } }
      Button(L10n.cancel, role: .cancel) {}
    } message: { _ in
      Text(L10n.excludingActivityFromSummaries)
    }
  }

  private func entryRows(_ entries: [SegmentEntry], total: Int) -> some View {
    let chats = entries.count { if case .chat = $0 { true } else { false } }
    return ForEach(entries) { entry in
      switch entry {
      case .record(let record): recordEntry(record, total: total)
      case .chat(let name, let messages):
        // 一对一聊天里名字就是对方，行首已经写了。
        ChatExcerpt(name: chats > 1 || messages.contains(where: ChatMessage.isGroup) ? name : nil, messages: messages,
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
  @ViewBuilder private func recordEntry(_ record: HistoryRecord, total: Int) -> some View {
    if let scene = recordsState.conversations.first(where: { $0.recordIds.contains(record.id) }) {
      let members = (records.value ?? []).filter { scene.recordIds.contains($0.id) }
      if members.first?.id == record.id {
        let turns = SpeechExcerpt.turns(scene, within: members)
        // 这场的标题和段的标题一样时只写来源，免得同一句话上下各写一遍。
        let repeats = scene.title.map { $0.trimmingCharacters(in: .whitespaces) == item.title.trimmingCharacters(in: .whitespaces) } ?? true
        VStack(alignment: .leading, spacing: 6) {
          RecordRow(record: record, run: SpeechExcerpt.run(scene, members: members), selected: false, expanded: false,
                    nested: true, titleOverride: repeats ? TimelineSourceIdentity(record: record).label : nil,
                    alignsTimeLeading: true) { store.path.append(.reviewRecord(record.id)) }
          if !turns.isEmpty {
            SpeechExcerpt(turns: turns, more: L10n.text(zh: "读完这场对话", en: "Read the whole conversation")) {
              store.path.append(.reviewRecord(record.id))
            }
            .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge).padding(.bottom, 8)
          }
        }
      }
    } else if let tool = AgentTools.session(source: record.source), let body = record.body,
              case let turns = SpeechExcerpt.turns(session: body, tool: tool.label), !turns.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        // 会话的标题就是第一句话，下面已经列出来了；这一行只写工具和项目。
        RecordRow(record: record, run: nil, selected: false, expanded: false, nested: true,
                  titleOverride: RecordText.origin(record), alignsTimeLeading: true) { store.path.append(.reviewRecord(record.id)) }
        SpeechExcerpt(turns: turns, more: L10n.text(zh: "读完这次会话", en: "Read the whole session")) {
          store.path.append(.reviewRecord(record.id))
        }
        .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge).padding(.bottom, 8)
      }
    } else {
      recordRow(record, total: total)
    }
  }

  private func recordRow(_ record: HistoryRecord, total: Int) -> some View {
    RecordRow(record: record, run: nil, selected: false, expanded: false, nested: true,
              titleOverride: sourceTitle(for: record, count: total), alignsTimeLeading: true) {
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
      let sorted = rows.filter { !isDraft || $0.sensitivity != "private" }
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

  private func delete(recordIds: [String]) async {
    deleteError = nil
    deleting = true
    defer { deleting = false }
    do {
      try await store.api.deleteSegment(item, on: day, recordIds: recordIds)
      store.revision += 1
    } catch {
      let message = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      Motion.animate { deleteError = message }
    }
  }

  private func exclude(_ selection: Exclusion) async {
    excluding = true
    defer { excluding = false }
    do {
      try await store.api.excludeSegment(selection.item, on: selection.day, recordIds: selection.recordIds, binding: selection.binding)
      store.revision += 1
    } catch {
      let message = (error as? HubError)?.status == 409 ? L10n.exclusionSegmentChanged :
        UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      Motion.animate { deleteError = message }
    }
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
  let open: (HistoryRecord) -> Void
  @State private var showAll = false
  private static let limit = 40

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let name {
        Text(name).font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .medium)).foregroundStyle(Palette.muted)
          .padding(.leading, contentInset).padding(.bottom, 4)
          .accessibilityAddTraits(.isHeader)
      }
      let shown = showAll ? messages[...] : messages.prefix(Self.limit)
      ForEach(Array(zip(shown.indices, shown)), id: \.1.id) { index, message in
        let time = ViewerFormat.clock(message.start)
        let repeated = index > 0 && ViewerFormat.clock(messages[index - 1].start) == time
        ChatLine(message: message, time: repeated ? nil : time, selected: message.id == selected,
                 focus: message.id == selected ? focus : nil, timeWidth: timeWidth, gutter: gutter,
                 timeAlignment: timeAlignment, textSize: textSize) { open(message) }
          .id(message.id)
      }
      if messages.count > Self.limit {
        Button(showAll ? L10n.collapse : L10n.text(zh: "展开全部 \(messages.count) 条", en: "Show all \(messages.count) messages")) { showAll.toggle() }
          .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
          .padding(.leading, contentInset).padding(.vertical, 4)
      }
    }
    // 选中的那句排在后面时，直接展开到能看见它。
    .onChange(of: selected, initial: true) {
      if messages.dropFirst(Self.limit).contains(where: { $0.id == selected }) { showAll = true }
    }
  }

  private var contentInset: CGFloat { TimelineReadingLayout.edge + timeWidth + gutter }
}

private struct ChatLine: View {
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
      Text(time ?? "").font(.system(size: TextSize.scaled(TextSize.meta, readingScale)).monospacedDigit()).foregroundStyle(Palette.muted)
        .textSelection(.disabled)
        .fixedSize().frame(width: timeWidth, alignment: timeAlignment)
      (Text(speaker.map { $0 + "　" } ?? "").foregroundStyle(speaker == L10n.speaker("我") ? accent : Palette.muted) + words)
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
    .background(selected ? accent.opacity(0.13) : hovering ? Palette.fill : .clear,
                in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    .contentShape(Rectangle())
  }

  private var speaker: String? { ChatMessage.speaker(message) }

  private var words: SwiftUI.Text {
    let text = (focus?.text ?? message.body ?? "") as NSString
    let hit = focus?.hit ?? NSRange(location: 0, length: 0)
    return Text(text.substring(to: hit.location)).foregroundStyle(Palette.readingBody)
      + Text(text.substring(with: hit)).foregroundStyle(accent).bold()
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

private struct SegmentCorrectionSheet: View {
  let day: Date
  let item: DayDiary.Item
  let onSaved: () -> Void

  @Environment(\.dismiss) private var dismiss
  @Environment(ViewerStore.self) private var store
  @State private var text = ""
  @State private var busy = false
  @State private var error: String?
  private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(L10n.thisActivityIsWrong).font(.system(size: TextSize.title, weight: .semibold))
      TextEditor(text: $text)
        .font(.system(size: TextSize.body))
        .scrollContentBackground(.hidden).padding(8).card(Radius.control).frame(minHeight: 105)
        .accessibilityLabel(L10n.activityDescription)
      if let error {
        Text(error).font(.system(size: TextSize.body)).foregroundStyle(Palette.attention)
      }
      HStack {
        Spacer()
        Button(L10n.cancel) { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(busy ? L10n.saving : L10n.save) { Task { await save() } }
          .buttonStyle(.accent).keyboardShortcut(.defaultAction)
          .disabled(busy || trimmed.isEmpty || trimmed == item.description)
      }
    }
    .padding(24).frame(width: 480)
    .onAppear { text = item.description }
    .interactiveDismissDisabled(busy)
  }

  private func save() async {
    busy = true
    defer { busy = false }
    do {
      try await store.api.correctSegment(item, on: day, description: trimmed)
      onSaved()
      dismiss()
    } catch {
      self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }
}

/// 展开一段时列出的人说的话：谁说的单独一行小字，同一方接着说的不重复写名字；只列开头几段，读完整段去记录页。
struct SpeechExcerpt: View {
  @Environment(\.readingScale) private var readingScale
  struct Turn: Hashable {
    let speaker: String?
    let text: String
    var reply = false
    var me = false
  }
  let turns: [Turn]
  let more: String
  let open: () -> Void
  static let limit = 6

  var body: some View {
    let shown = Array(turns.prefix(Self.limit))
    VStack(alignment: .leading, spacing: 12) {
      ForEach(Array(shown.enumerated()), id: \.offset) { index, turn in
        VStack(alignment: .leading, spacing: 2) {
          if let speaker = turn.speaker, index == 0 || shown[index - 1].speaker != speaker {
            SpeakerName(speaker, me: turn.me)
          }
          (turn.reply ? Text(ReplyText.attributed(turn.text)) : Text(turn.text))
            .readingText().lineLimit(6)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      if turns.count > Self.limit {
        Button(more, action: open).buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
      }
    }
  }

  /// 一场对话里落在这一段的话。整场可能跨好几段，只取这几条录音的时间之内的。
  static func turns(_ scene: ConversationDetail, within members: [HistoryRecord]) -> [Turn] {
    let start = members.map(\.start).min(), end = members.map { $0.end ?? $0.start }.max()
    return scene.turns.compactMap { turn in
      if let at = ViewerTime.parse(turn.at), let start, let end,
         at < start.addingTimeInterval(-1) || at > end.addingTimeInterval(1) { return nil }
      let text = turn.text.trimmingCharacters(in: .whitespacesAndNewlines)
      return text.isEmpty ? nil : Turn(speaker: L10n.speaker(turn.speaker), text: text, me: turn.speaker == "我")
    }
  }

  /// AI 会话按标记拆开，标记的认法和记录页一样（SessionDialogue）。长会话只取开头几段的文字，多取一段用来判断还有没有。
  static func turns(session body: String, tool: String) -> [Turn] {
    let text = body as NSString
    return Array(SessionDialogue.turns(body).lazy.compactMap { turn -> Turn? in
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
