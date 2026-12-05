import SwiftUI
import CollectorCore

enum TimelineDensity: String {
  /// 旧版存档位用的键，现在只在启动时删掉它。
  static let preferenceKey = "viewer.timelineDensity"
  case compact, detailed
}

enum TimelineReadingLayout {
  // 与原始记录行共用时间列和轴心，展开后仍是同一条时间线。
  static let width: CGFloat = 800
  /// 当天概述常有三四行，一行约 36 个字才好读（项目页的一句话概况不限，免得断出只剩几个字的尾行）。
  static let headlineWidth: CGFloat = 660
  static let edge: CGFloat = 8
  static var timeWidth: CGFloat { AppLanguage.current == .zh ? 46 : 68 }
  static let markerWidth: CGFloat = 22
  static let gap: CGFloat = 8
  static let gutter = gap + markerWidth + gap
  static func axis(timeWidth: CGFloat) -> CGFloat { edge + timeWidth + gap + (markerWidth - 1) / 2 }
  static func contentInset(timeWidth: CGFloat) -> CGFloat { edge + timeWidth + gutter }
}

struct TimelineSegmentRow: View {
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

  private static let rowPadding: CGFloat = 14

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
            .padding(.trailing, TimelineReadingLayout.gutter)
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
        .offset(x: TimelineReadingLayout.axis(timeWidth: TimelineReadingLayout.timeWidth))
        .accessibilityHidden(true).allowsHitTesting(false)
    }
    .overlay(alignment: .topLeading) {
      InkDot(isDraft: isDraft, color: expanded ? accent : Palette.muted, accent: accent, moment: polish?.moment)
        .background {
          if polish != nil { Color.clear.onInkWindowHide { polish = nil } }
        }
        .offset(x: TimelineReadingLayout.axis(timeWidth: TimelineReadingLayout.timeWidth) - (InkDot.diameter - 1) / 2,
                y: Self.rowPadding + 9.5 - InkDot.diameter / 2)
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
    marked(copy.title).font(.system(size: TextSize.title, weight: copy.isDraft ? .regular : .medium))
      .foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
      .contentTransition(.interpolate)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private func description(_ copy: Copy) -> some View {
    if copy.description.isEmpty {
      Color.clear.frame(height: 0)
    } else {
      marked(copy.description).font(.system(size: TextSize.body))
        .lineSpacing(TextSize.lineSpacing(TextSize.body) + 2)
        .foregroundStyle(Palette.readingBody)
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
        Text(projectName).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).lineLimit(1)
      }
      TimelineSourceIcons(item: item, size: 16).fixedSize()
    }
    // 图标的中线对准标题第一行的字心。
    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 6 }
  }
}

/// 时间列：第一行开始时刻，下面一行结束时刻，数字左对齐。段和原始记录共用。
/// 段的开始时刻用墨色，沿左边找时间时先看到它；结束时刻和展开后的原始记录用淡色。
struct TimelineTimeColumn: View {
  let times: ReviewTime.Times
  var nested = false

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(times.start).fontWeight(nested ? .regular : .medium).foregroundStyle(nested ? Palette.muted : Palette.ink)
      if let end = times.end { Text(end).foregroundStyle(Palette.muted) }
    }
    .font(.system(size: TextSize.caption)).monospacedDigit()
    .fixedSize(horizontal: true, vertical: false)
    .frame(width: TimelineReadingLayout.timeWidth, alignment: .leading)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(times.end.map { L10n.activityPeriod(from: times.start, to: $0) } ?? times.start)
  }
}

struct TimelineSourceIcons: View {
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
        SourceGlyph(source: app.source, app: app.app, size: size, showsTile: true)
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
  private var contentInset: CGFloat { TimelineReadingLayout.contentInset(timeWidth: TimelineReadingLayout.timeWidth) }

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
      HStack(spacing: 16) {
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
          // 删除和记录详情一样：放在右端、只染胭脂色文字，离常用操作远一点。
          Spacer(minLength: 16)
          Button(L10n.delete) {
            guard let members = item.recordIds, !members.isEmpty else { return }
            deletionMembers = members
            confirmsDeletion = true
          }
          .buttonStyle(.plain).foregroundStyle(Palette.attention)
          .disabled(deleting || item.recordIds?.isEmpty != false)
        }
      }
      .padding(.leading, contentInset).padding(.trailing, TimelineReadingLayout.edge)
      if let deleteError {
        Text(deleteError).padding(.leading, contentInset).foregroundStyle(Palette.attention)
      }
    }
    .font(.system(size: TextSize.caption))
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
      case .record(let record): recordRow(record, total: total)
      case .chat(let name, let messages):
        // 一对一聊天里名字就是对方，行首已经写了。
        ChatExcerpt(name: chats > 1 || messages.contains(where: ChatMessage.isGroup) ? name : nil, messages: messages,
                    timeWidth: TimelineReadingLayout.timeWidth) { record in
          store.path.append(.reviewRecord(record.id))
        }
      }
    }
  }

  private func recordRows(_ rows: [HistoryRecord], total: Int) -> some View {
    ForEach(rows) { recordRow($0, total: total) }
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
        // 整天的列表不带正文，聊天要读到那句话，单独取。
        let found = dayRecords.filter { idSet.contains($0.id) && ChatMessage.chat($0) == nil }
        let missing = try await store.dataSource.missingRecords(ids, from: found)
        rows = found + missing
      } else {
        rows = try await store.dataSource.recordsByIDs(ids)
      }
      try Task.checkCancellation()
      // 一段之内按先后读。
      return rows.filter { !isDraft || $0.sensitivity != "private" }
        .sorted { ($0.start, $0.id) < ($1.start, $1.id) }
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
  /// 正在单独看的那一句：显示全文，能选中文字，标出命中的几个字。
  struct Focus { let text: String; let hit: NSRange? }
  let name: String?
  let messages: [HistoryRecord]
  var selected: String? = nil
  var focus: Focus? = nil
  let timeWidth: CGFloat
  var gutter = TimelineReadingLayout.gutter
  let open: (HistoryRecord) -> Void
  @State private var showAll = false
  private static let limit = 40

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let name {
        Text(name).font(.system(size: TextSize.caption, weight: .medium)).foregroundStyle(Palette.muted)
          .padding(.leading, contentInset).padding(.vertical, 4)
          .accessibilityAddTraits(.isHeader)
      }
      let shown = showAll ? messages[...] : messages.prefix(Self.limit)
      ForEach(Array(zip(shown.indices, shown)), id: \.1.id) { index, message in
        let time = ViewerFormat.clock(message.start)
        let repeated = index > 0 && ViewerFormat.clock(messages[index - 1].start) == time
        ChatLine(message: message, time: repeated ? nil : time, selected: message.id == selected,
                 focus: message.id == selected ? focus : nil, timeWidth: timeWidth, gutter: gutter) { open(message) }
          .id(message.id)
      }
      if messages.count > Self.limit {
        Button(showAll ? L10n.collapse : L10n.text(zh: "展开全部 \(messages.count) 条", en: "Show all \(messages.count) messages")) { showAll.toggle() }
          .buttonStyle(.accentLink)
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
  @Environment(\.viewerAccent) private var accent
  let message: HistoryRecord
  let time: String?
  let selected: Bool
  let focus: ChatExcerpt.Focus?
  let timeWidth: CGFloat
  let gutter: CGFloat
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
    HStack(alignment: .firstTextBaseline, spacing: gutter) {
      Text(time ?? "").font(.system(size: TextSize.caption).monospacedDigit()).foregroundStyle(Palette.muted)
        .textSelection(.disabled)
        .fixedSize().frame(width: timeWidth, alignment: timeWidth == RecordRow.timeWidth ? .trailing : .leading)
      (Text(ChatMessage.speaker(message).map { $0 + "　" } ?? "").foregroundStyle(Palette.muted) + words)
        .font(.system(size: TextSize.body)).lineSpacing(3).lineLimit(focus == nil ? 8 : nil)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
      if message.sensitivity == "private" {
        PhIcon("lock", size: 12).foregroundStyle(Palette.muted).help(L10n.privateRecordHelp)
      }
    }
    .padding(.horizontal, TimelineReadingLayout.edge).padding(.vertical, 4)
    .background(selected ? accent.opacity(0.13) : hovering ? Palette.fill : .clear,
                in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    .contentShape(Rectangle())
  }

  private var words: SwiftUI.Text {
    let text = (focus?.text ?? message.body ?? "") as NSString
    let hit = focus?.hit ?? NSRange(location: 0, length: 0)
    return Text(text.substring(to: hit.location)).foregroundStyle(Palette.readingBody)
      + Text(text.substring(with: hit)).foregroundStyle(accent).bold()
      + Text(text.substring(from: NSMaxRange(hit))).foregroundStyle(Palette.readingBody)
  }
}

struct TimelineRecordDisclosureStyle: DisclosureGroupStyle {
  var contentInset: CGFloat = 0
  func makeBody(configuration: Configuration) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        Motion.animate { configuration.isExpanded.toggle() }
      } label: {
        HStack(spacing: 8) {
          DisclosureChevron(expanded: configuration.isExpanded, sideways: true)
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
