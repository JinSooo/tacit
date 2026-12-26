import AppKit
import SwiftUI
import CollectorCore

/// 事项状态只写文字，状态正常不上色。
func threadStatus(_ status: String) -> String? {
  switch status {
  case "active": L10n.taskInProgress
  case "paused": L10n.paused
  case "done": L10n.done
  case "abandoned": L10n.dropped
  case "archived": L10n.archived
  default: nil
  }
}

// MARK: AI 记住的要点

struct ThreadPage: View {
  @Environment(\.readingScale) private var readingScale
  let id: String
  let store: ViewerStore
  let location: ReadingSession.Location
  var anchor: DecisionAnchor? = nil
  private var reading: TaskReading { store.session(in: location.stack).state(location) { TaskReading() } }
  private var detail: Loader<EntityDetail> { reading.detail }
  private var evidence: Loader<[Evidence]> { reading.evidence }

  var body: some View {
    ScrollViewReader { scroll in
      ScrollView {
        Group {
          if anchor != nil && !store.canReadLiveProjectEvidence {
            ReadingNote(readingScale: readingScale, text: L10n.recordNotFound)
          } else if let d = detail.value { content(d, scroll: scroll) }
          else if let e = detail.error { ReadingNote(readingScale: readingScale, text: e, tone: .problem) { Task { await load() } }.padding(.top, 24) }
          else { DelayedProgress().frame(maxWidth: .infinity).padding(.top, 80) }
        }
        .padding(.horizontal, TimelineReadingLayout.edge)
        .modifier(TimelineReadingWidth())
        .rememberReadingPosition(reading.position, ready: reading.loadedRevision == store.revision, onUserScrollChanged: {
          if $0 { reading.locatedDecision = true }
        })
      }
    }
    .background(Palette.paper)
    .modifier(QuietPageTitle())
    .toolbar { BackButton() }
    .task(id: anchor == nil || store.canReadLiveProjectEvidence ? store.contentKey : nil) {
      guard anchor == nil || store.canReadLiveProjectEvidence else { return }
      if reading.loadedRevision != store.revision || reading.loadedRefresh != store.contentRefresh { await load() }
    }
    // 要点重读时依据也可能变了（有记录被移出这件事），展开着或下次展开时跟着重读。
    .task(id: reading.showsEvidence && detail.value != nil && store.canReadLiveProjectEvidence ? store.contentKey : nil) {
      if reading.showsEvidence, detail.value != nil, store.canReadLiveProjectEvidence,
         evidence.value == nil || reading.evidenceRefresh != store.contentRefresh { await loadEvidence() }
    }
  }

  func load() async {
    let revision = store.revision, refresh = store.contentRefresh
    let reading = self.reading
    await reading.detail.run {
      do {
        // 晚到的旧请求（比如手动重试）不覆盖已经读到的新内容，它的错误也不遮住新内容。
        let value = try await store.whileCurrent { try await store.dataSource.thread(id, level: "detail") }
        guard value.id == id, anchor?.project == nil || value.projectId == anchor?.project else { throw HubError(status: 404) }
        reading.loadedRevision = revision
        reading.loadedRefresh = refresh
        return value
      } catch let error as HubError where [401, 403, 404].contains(error.status) {
        // 这件事已经撤下（并进别的事、被删）：旧要点不能还留在页面上。
        reading.detail.value = nil
        reading.evidence.value = nil
        throw error
      }
    }
  }
  func loadEvidence() async {
    let refresh = store.contentRefresh
    let reading = self.reading
    await evidence.run {
      do {
        let result = try await store.whileCurrent { try await readEvidence() }
        reading.evidenceRefresh = refresh
        return (result.records ?? []).filter(\.readableInTask)
      } catch is CancellationError { throw CancellationError() }
      catch {
        reading.evidence.value = nil
        throw error
      }
    }
  }

  private func readEvidence() async throws -> EntityDetail {
    if let anchor {
      guard store.canReadLiveProjectEvidence,
            try await store.dataSource.timelineLocation(record: anchor.record).threadId == id else { throw HubError(status: 404) }
    }
    let index = try await store.dataSource.thread(id, level: "evidence")
    guard index.id == id, index.projectId == detail.value?.projectId else { throw HubError(status: 404) }
    return index
  }

  func content(_ d: EntityDetail, scroll: ScrollViewProxy) -> some View {
    let facts = d.facts ?? []
    return VStack(alignment: .leading, spacing: 36) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 12) {
          if let p = store.project(d.projectId), store.section != .project(p.id) {
            Button { store.section = .project(p.id) } label: { ProjectTag(name: p.name, unconfirmed: !p.confirmed.value) }.buttonStyle(.plain)
          }
          if d.status != "active", let s = threadStatus(d.status ?? "") {
            Text(s).font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .medium)).foregroundStyle(Palette.muted)
          }
        }
        Text(d.title ?? L10n.task).font(.system(size: TextSize.scaled(TextSize.heading, readingScale), weight: .semibold)).foregroundStyle(Palette.ink)
          .lineSpacing(TextSize.scaled(4, readingScale)).textSelection(.enabled).accessibilityAddTraits(.isHeader)
        if let brief = d.brief, !brief.isEmpty {
          ReviewHeadline(text: brief, size: TextSize.title)
            .foregroundStyle(Palette.ink).textSelection(.enabled)
        }
      }
      .fixedSize(horizontal: false, vertical: true)
      // 没有内容的块整块不出现：空着的块也会占一份间距，页面中间留出一大段空白。
      if facts.contains(where: \.isLive) {
        FactsView(thread: id, project: d.projectId, facts: facts, anchor: anchor, reading: reading, loadEvidence: readEvidence,
                  locate: { scroll.scrollTo($0, anchor: .top) }) { Task { await load() } }
      } else {
        ReadingNote(readingScale: readingScale, text: L10n.text(zh: "还没有记住要点", en: "Nothing remembered yet"), scale: .section)
      }
      let body = DetailBody(detail: d, progressLabel: L10n.progress, progress: d.detail?.progress)
      if !body.isEmpty { body }
      DisclosureGroup(L10n.text(zh: "依据的原始记录", en: "Supporting records"),
                      isExpanded: Binding(get: { reading.showsEvidence }, set: { reading.showsEvidence = $0 })) {
        EvidenceList(loader: evidence) { Task { await loadEvidence() } }
      }
      .disclosureGroupStyle(TimelineRecordDisclosureStyle())
      .font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .semibold))
    }
    .frame(maxWidth: 680, alignment: .leading)
  }
}

struct DetailBody: View {
  @Environment(\.readingScale) private var readingScale
  let detail: EntityDetail
  let progressLabel: String
  let progress: String?

  /// 目标、进展、相关的人和链接一样都没有。
  var isEmpty: Bool {
    let artifacts = detail.detail?.artifacts
    return (detail.detail?.goal ?? "").isEmpty && (progress ?? "").isEmpty && (detail.detail?.people ?? []).isEmpty
      && ["urls", "files", "commands"].allSatisfy { (artifacts?[$0]?.strings ?? []).isEmpty }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 32) {
      paragraph(L10n.goal, detail.detail?.goal)
      paragraph(progressLabel, progress)
      if let people = detail.detail?.people, !people.isEmpty { paragraph(L10n.people, people.joined(separator: L10n.listSeparator)) }
      if let artifacts = detail.detail?.artifacts {
        let groups: [(String, String, [String])] = [(L10n.links, "link", artifacts["urls"]?.strings ?? []), (L10n.files, "file", artifacts["files"]?.strings ?? []),
                                                    (L10n.commands, "terminal-window", artifacts["commands"]?.strings ?? [])].filter { !$0.2.isEmpty }
        if !groups.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            Text(L10n.related).sectionTitle(readingScale: readingScale)
            FlowLayout(spacing: 8) {
              ForEach(groups, id: \.0) { _, symbol, items in
                ForEach(items, id: \.self) { item in ArtifactChip(symbol: symbol, text: item) }
              }
            }
          }
        }
      }
    }
  }

  @ViewBuilder func paragraph(_ title: String, _ text: String?) -> some View {
    if let text, !text.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        Text(title).sectionTitle(readingScale: readingScale)
        Text(text).readingText().textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

struct ArtifactChip: View {
  @Environment(\.readingScale) private var readingScale
  let symbol: String
  let text: String
  var body: some View {
    Button {
      if let url = URL(string: text), ["http", "https"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
      else if text.hasPrefix("/") || text.hasPrefix("~") {
        NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: (text as NSString).expandingTildeInPath)
      } else {
        NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string)
      }
    } label: {
      HStack(spacing: 4) {
        PhIcon(symbol, size: TextSize.scaled(12, readingScale)).foregroundStyle(Palette.muted)
        // 等宽只给路径和命令，链接用正文字体。
        Text(text.hasPrefix("/") ? (text as NSString).abbreviatingWithTildeInPath : text)
          .font(symbol == "link" ? .system(size: TextSize.scaled(TextSize.meta, readingScale)) : .mono(TextSize.scaled(TextSize.meta, readingScale)))
          .foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.middle)
      }
      .padding(.horizontal, 8).padding(.vertical, 4)
      .background(Palette.fill, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .frame(maxWidth: TextSize.scaled(360, readingScale), alignment: .leading)
    }
    .buttonStyle(.plain)
    .help(symbol == "terminal-window" ? L10n.copyCommand : L10n.openAction)
  }
}

/// 下一步 / 未决 / 已定 / 推测 / 否决，各自一组；失效的不显示。
struct FactsView: View {
  let thread: String
  let project: String?
  let facts: [Fact]
  let anchor: DecisionAnchor?
  let reading: TaskReading
  let loadEvidence: () async throws -> EntityDetail
  let locate: (String) -> Void
  let onChanged: () -> Void
  @State private var correcting: Fact?
  @State private var evidence = Loader<[Evidence]>()
  @Environment(ViewerStore.self) private var store
  @State private var historyLinks: (key: ViewerStore.ContentKey, checkedAt: Date, ids: Set<String>)?
  @State private var decisionIndex: (key: ViewerStore.ContentKey, index: EntityDetail)?
  @State private var decisionError: String?

  var body: some View {
    let live = facts.filter(\.isLive)
    // 先等同一版事项加载完。否则旧事项发起的依据核对刚撤下内容，较晚返回的事项又会把它放回来。
    let current = reading.loadedRevision == store.revision && reading.loadedRefresh == store.contentRefresh
    let canCheck = current && store.canReadLiveProjectEvidence && live.contains { $0.kind == "decision" }
    let readingDecision = canCheck && (anchor != nil || reading.openedDecision != nil)
    let index = readingDecision && decisionIndex?.key == store.contentKey ? decisionIndex?.index : nil
    let target = index.flatMap { anchor?.target(thread: thread, projectId: project, live: live, index: $0, history: availableHistory?.ids ?? []) }
    let decision = DecisionPresentation(reading: reading, target: target, rows: index.map { $0.records ?? [] },
                                        error: store.canReadLiveProjectEvidence ? decisionError : L10n.recordNotFound)
    VStack(alignment: .leading, spacing: 32) {
      ForEach(SourceInfo.factLabels, id: \.kind) { g in
        let rows = live.filter { $0.kind == g.kind }
        if !rows.isEmpty {
          FactGroup(thread: thread, label: g.label, rows: rows, evidence: evidence,
                    loadEvidence: { try await (loadEvidence().records ?? []).filter(\.readableInTask) },
                    decision: decision, history: availableHistory, onChanged: onChanged) { correcting = $0 }
        }
      }
    }
    .sheet(item: $correcting) { f in FactCorrectionSheet(fact: f) { onChanged() } }
    .task(id: target?.id) {
      guard let target, !reading.locatedDecision, reading.followsAnchor else { return }
      await Task.yield()
      guard !Task.isCancelled, !reading.locatedDecision else { return }
      reading.locatedDecision = true
      locate(target.id)
    }
    .task(id: readingDecision ? store.contentKey : nil) {
      decisionIndex = nil
      decisionError = nil
      guard readingDecision else { return }
      let key = store.contentKey
      while !Task.isCancelled, store.canReadLiveProjectEvidence {
        do {
          let index = try await store.whileCurrent(loadEvidence)
          guard key == store.contentKey else { return }
          decisionIndex = (key, index)
          decisionError = nil
        } catch is CancellationError { return }
        catch {
          guard !Task.isCancelled, key == store.contentKey else { return }
          decisionIndex = nil
          decisionError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
          if anchor != nil, let error = error as? HubError, [401, 403, 404].contains(error.status) {
            reading.detail.value = nil
            reading.evidence.value = nil
            reading.detail.error = decisionError
            return
          }
        }
        await WindowVisibility.pause(.seconds(30))
      }
    }
    .task(id: canCheck ? store.contentKey : nil) {
      historyLinks = nil
      guard canCheck else { return }
      let key = store.contentKey
      while !Task.isCancelled {
        let result = try? await store.dataSource.decisionHistory(.init(thread: thread))
        guard !Task.isCancelled, key == store.contentKey, store.canReadLiveProjectEvidence else { return }
        historyLinks = result?.factIds.map { (key, Date(), Set($0)) }
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }

  private var availableHistory: (checkedAt: Date, ids: Set<String>)? {
    guard store.canReadLiveProjectEvidence, let historyLinks, historyLinks.key == store.contentKey else { return nil }
    return (historyLinks.checkedAt, historyLinks.ids)
  }
}

@MainActor struct DecisionPresentation {
  let reading: TaskReading
  let target: DecisionAnchor.Target?
  let rows: [Evidence]?
  let error: String?

  var selected: String? { reading.followsAnchor ? target?.id : reading.openedDecision }

  func toggle(_ id: String) {
    let next = selected == id ? nil : id
    reading.followsAnchor = false
    reading.openedDecision = next
    reading.expandedFollowUp = nil
  }
}

/// 一组事实最新的在前（中枢按 created_at 升序返回），默认只列 5 条，其余点"展开全部"再看。
struct FactGroup: View {
  @Environment(\.readingScale) private var readingScale
  let thread: String
  let label: String
  let rows: [Fact]
  let evidence: Loader<[Evidence]>
  let loadEvidence: () async throws -> [Evidence]
  let decision: DecisionPresentation
  let history: (checkedAt: Date, ids: Set<String>)?
  let onChanged: () -> Void
  let onCorrect: (Fact) -> Void
  @State private var choice: Bool?
  private let limit = 5

  var body: some View {
    let newest = Array(rows.reversed())
    let expanded = choice ?? newest.dropFirst(limit).contains { $0.id == decision.target?.id || $0.id == decision.selected }
    let shown = expanded ? newest : Array(newest.prefix(limit))
    // 一条一段，靠留白分开，不画线。
    VStack(alignment: .leading, spacing: 8) {
      Text(label).sectionTitle(readingScale: readingScale).accessibilityAddTraits(.isHeader)
      ForEach(shown) { f in
        FactRow(thread: thread, fact: f, evidence: evidence, loadEvidence: loadEvidence, decision: decision,
                historyCheckedAt: history.flatMap { $0.ids.contains(f.id) ? $0.checkedAt : nil },
                onCorrect: { onCorrect(f) }, onChanged: onChanged)
          .id(f.id)
      }
      if rows.count > limit {
        Button(expanded ? L10n.collapse : L10n.showFacts(rows.count)) { Motion.animate { choice = !expanded } }
          .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
      }
    }
  }
}

struct FactRow: View {
  @Environment(\.readingScale) private var readingScale
  private enum Focus: Hashable { case evidence, correct, detach, history }

  let thread: String
  let fact: Fact
  let evidence: Loader<[Evidence]>
  let loadEvidence: () async throws -> [Evidence]
  let decision: DecisionPresentation
  let historyCheckedAt: Date?
  let onCorrect: () -> Void
  let onChanged: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var hovering = false
  @State private var showEvidence = false
  @State private var confirmDetach = false
  @State private var detaching = false
  @State private var detachError: String?
  @FocusState private var focus: Focus?

  /// 文案写错用"这条不对"改文案；内容根本不是这件事的，用"不属于这里"让证据重新归属。
  var canCorrect: Bool { fact.kind == "decision" || fact.kind == "inference" }
  var canDetach: Bool { fact.threadId != nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(fact.text).readingText(Palette.ink)
        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      if let r = fact.reason, !r.isEmpty {
        Text(r).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).lineSpacing(TextSize.scaled(4, readingScale)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      }
      FlowLayout(spacing: 16, lineSpacing: 8) {
        if fact.kind == "inference" { ConfidenceDots(value: fact.confidence) }
        if fact.origin == "user" {
          HStack(spacing: 4) { PhIcon("user", size: TextSize.scaled(12, readingScale)); Text(L10n.writtenByYou) }.foregroundStyle(Palette.muted)
        }
        if fact.kind == "decision" {
          Button(L10n.basedOnRecordCount(fact.evidence.count)) { decision.toggle(fact.id) }
            .buttonStyle(.accentLink).focused($focus, equals: .evidence)
            .accessibilityValue(decision.selected == fact.id ? L10n.expanded : L10n.collapsed)
        } else {
          Button(L10n.basedOnRecordCount(fact.evidence.count)) { showEvidence = true }
            .buttonStyle(.accentLink)
            .focused($focus, equals: .evidence)
            .popover(isPresented: $showEvidence, arrowEdge: .bottom) { evidencePopover }
        }
        // 聚焦到行内的控件也会显示纠错。隐藏时移出视图树，Tab 不会停在空位置。
        if hovering || focus != nil || showEvidence || confirmDetach || detaching {
          if canCorrect {
            Button(L10n.thisIsWrong, action: onCorrect)
              .buttonStyle(.quiet).focused($focus, equals: .correct)
          }
          if canDetach {
            Button(detaching ? L10n.removing : L10n.doesntBelongHere) { confirmDetach = true }
              .buttonStyle(.quiet).focused($focus, equals: .detach).disabled(detaching)
          }
        }
        if let detachError { Text(detachError).foregroundStyle(Palette.attention).lineLimit(2) }
      }
      .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
      if let historyCheckedAt {
        DecisionHistoryDisclosure(thread: thread, fact: fact.id, checkedAt: historyCheckedAt,
                                  revealPrevious: decision.target?.id == fact.id && decision.target?.previous == true)
          .focused($focus, equals: .history)
      }
      if fact.kind == "decision", decision.selected == fact.id {
        DecisionRecords(fact: fact, decision: decision)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.vertical, 8)
    .contentShape(Rectangle())
    .hoverState($hovering)
    .contextMenu {
      if canCorrect { Button(L10n.thisIsWrongAction, action: onCorrect) }
      if canDetach { Button(L10n.doesntBelongHereAction) { confirmDetach = true } }
    }
    .confirmationDialog(L10n.removeThisFromTheTask, isPresented: $confirmDetach) {
      Button(L10n.removeAction) { detach() }
      Button(L10n.cancel, role: .cancel) {}
    } message: {
      Text(L10n.detachFactPrompt(fact.evidence.count))
    }
  }

  func detach() {
    detaching = true; detachError = nil
    Task {
      defer { detaching = false }
      do { try await store.api.detachFact(fact.id); store.revision += 1; onChanged() }
      catch { detachError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
    }
  }

  var evidencePopover: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let rows = evidence.value {
        let hits = rows.filter { fact.evidence.contains($0.id) }
        if hits.isEmpty { Text(L10n.missingSupportingRecords).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).padding(8).fixedSize(horizontal: false, vertical: true) }
        ForEach(hits) { e in
          EvidenceRow(evidence: e) { showEvidence = false; store.path.append(.reviewRecord(e.id)) }
        }
      } else if let e = evidence.error {
        Text(e).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).padding(8)
      } else {
        ProgressView().controlSize(.small).padding(16)
      }
    }
    .padding(8)
    .frame(width: 400)
    .task(id: store.contentKey) {
      evidence.value = nil
      await evidence.run { try await store.whileCurrent { try await loadEvidence() } }
    }
  }
}

private struct DecisionRecords: View {
  let fact: Fact
  let decision: DecisionPresentation
  @Environment(ViewerStore.self) private var store
  @Environment(\.readingScale) private var scale

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let rows = decision.rows {
        let hits = rows.filter { $0.readableInTask && fact.evidence.contains($0.id) }
        if hits.isEmpty { Text(L10n.missingSupportingRecords).foregroundStyle(Palette.muted) }
        ForEach(hits) { row in evidence(row) }
        if let later = RecordFollowUp.after(supporting: fact.evidence, among: rows) {
          let expanded = decision.reading.expandedFollowUp == fact.id
          Text(later.isEmpty
            ? L10n.text(zh: "未找到后续依据，无法确认是否完成", en: "No later evidence to confirm completion")
            : L10n.text(zh: "之后的原文", en: "Later records"))
            .foregroundStyle(Palette.muted).padding(.top, 8)
          ForEach(expanded ? later : Array(later.prefix(3))) { row in evidence(row) }
          if later.count > 3 {
            let n = later.count - 3
            let more = L10n.text(zh: "展开其余 \(L10n.number(n)) 条原文",
                                 en: n == 1 ? "Show 1 more record" : "Show \(L10n.number(n)) more records")
            Button(expanded ? L10n.collapse : more) {
              Motion.animate { decision.reading.expandedFollowUp = expanded ? nil : fact.id }
            }
            .buttonStyle(.accentLink)
            .accessibilityValue(expanded ? L10n.expanded : L10n.collapsed)
          }
        }
      } else if let error = decision.error {
        Text(error).foregroundStyle(Palette.muted)
      } else {
        DelayedProgress()
      }
    }
    .font(.system(size: TextSize.scaled(TextSize.meta, scale)))
  }

  private func evidence(_ row: Evidence) -> some View {
    EvidenceRow(evidence: row, readingScale: scale) { store.path.append(.reviewRecord(row.id)) }
  }
}

struct ConfidenceDots: View {
  @Environment(\.readingScale) private var readingScale
  let value: Double?
  var body: some View {
    let dotSize = TextSize.scaled(5, readingScale)
    HStack(spacing: 4) {
      ForEach(0..<5) { i in
        Circle().fill(Double(i) < (value ?? 0) * 5 - 0.001 ? Palette.muted : Palette.hairline).frame(width: dotSize, height: dotSize)
      }
      Text(value.map { L10n.modelConfidence(Int($0 * 100)) } ?? L10n.confidenceUnknown).monospacedDigit().foregroundStyle(Palette.muted)
    }
    .help(L10n.modelConfidenceHelp)
  }
}

struct EvidenceRow: View {
  let evidence: Evidence
  var readingScale: CGFloat = 1
  let action: () -> Void
  @State private var hovering = false
  private var title: String {
    let source = evidence.source ?? ""
    return RecordText.title(evidence.title, source: source, appShown: AgentTools.session(source: source) != nil)
  }
  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        SourceGlyph(source: evidence.source ?? "", size: 20, readingScale: readingScale)
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.system(size: TextSize.scaled(TextSize.body, readingScale))).foregroundStyle(Palette.ink).lineLimit(1)
          if let s = evidence.start {
            Text("\(ViewerFormat.dayTitle(s)) \(ViewerFormat.clock(s))").font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).monospacedDigit().foregroundStyle(Palette.muted)
          }
        }
        Spacer()
        PhIcon("arrow-up-right", size: TextSize.scaled(13, readingScale)).foregroundStyle(Palette.muted).opacity(hovering ? 1 : 0)
      }
      .padding(.horizontal, 8).padding(.vertical, 8)
      .background(hovering ? Palette.fill : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
  }
}

struct EvidenceList: View {
  @Environment(\.readingScale) private var readingScale
  let loader: Loader<[Evidence]>
  let retry: () -> Void
  @Environment(ViewerStore.self) private var store
  var body: some View {
    if !store.canReadLiveProjectEvidence {
      ReadingNote(readingScale: readingScale, text: L10n.recordNotFound)
    } else if let rows = loader.value {
      if rows.isEmpty {
        ReadingNote(readingScale: readingScale, text: L10n.noSupportingRecordsYet, scale: .section)
      } else {
        LazyVStack(spacing: 0) {
          ForEach(rows.sorted { ($0.start ?? .distantPast) > ($1.start ?? .distantPast) }) { e in
            EvidenceRow(evidence: e, readingScale: readingScale) { store.path.append(.reviewRecord(e.id)) }
          }
        }
      }
    } else if let e = loader.error {
      ReadingNote(readingScale: readingScale, text: e, tone: .problem, scale: .section, retry: retry)
    } else {
      DelayedProgress()
    }
  }
}

struct FactCorrectionSheet: View {
  let fact: Fact
  let onSaved: () -> Void
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var text = ""
  @State private var busy = false
  @State private var error: String?
  var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(L10n.thisIsWrong).font(.system(size: TextSize.title, weight: .semibold))
      Text(fact.text).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).lineSpacing(TextSize.lineSpacing(TextSize.body))
        .fixedSize(horizontal: false, vertical: true)
      Text(L10n.replacement).font(.system(size: TextSize.body, weight: .semibold)).padding(.top, 4)
      TextEditor(text: $text).font(.system(size: TextSize.body)).scrollContentBackground(.hidden).padding(8).card(Radius.control).frame(minHeight: 120)
      Text(L10n.factCorrectionExplanation).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
      if let error { Text(error).font(.system(size: TextSize.body)).foregroundStyle(Palette.attention) }
      HStack {
        Spacer()
        Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(busy ? L10n.correcting : L10n.correct) {
          Task {
            guard !busy else { return }
            busy = true; error = nil; defer { busy = false }
            do { try await store.api.correct(fact, text: trimmed); onSaved(); dismiss() }
            catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
          }
        }
        .buttonStyle(.accent)
        .keyboardShortcut(.defaultAction)
        .disabled(trimmed.isEmpty || trimmed == fact.text)
        .disabledWhileComposing()
      }
    }
    .awaitingSave(busy)
    .padding(24).frame(width: 500)
    .onAppear { text = fact.text }
  }
}

/// 简单的流式布局：放不下就换行。
struct FlowLayout: Layout {
  var spacing: CGFloat = 8
  /// 不写时和横向间距一样。
  var lineSpacing: CGFloat? = nil
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.width ?? .infinity
    return FlowRows.arrange(sizes(subviews, width: width), width: width, gap: spacing, lineGap: lineSpacing).size
  }
  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let sizes = sizes(subviews, width: bounds.width)
    let rows = FlowRows.arrange(sizes, width: bounds.width, gap: spacing, lineGap: lineSpacing)
    for (index, point) in rows.points.enumerated() {
      subviews[index].place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: ProposedViewSize(sizes[index]))
    }
  }
  private func sizes(_ subviews: Subviews, width: CGFloat) -> [CGSize] {
    subviews.map { subview in
      let ideal = subview.sizeThatFits(.unspecified)
      guard ideal.width > width else { return ideal }
      let fitted = subview.sizeThatFits(.init(width: width, height: nil))
      return CGSize(width: min(fitted.width, width), height: fitted.height)
    }
  }
}

/// 推入的线程/项目页不一定带系统返回按钮（分栏 + 导航栈桥接到 NSToolbar 时会丢），自己放一个。
struct BackButton: ToolbarContent {
  var shortcut: KeyboardShortcut? = KeyboardShortcut("[", modifiers: .command)
  @Environment(ViewerStore.self) private var store
  var body: some ToolbarContent {
    ToolbarItem(placement: .navigation) {
      if !store.path.isEmpty {
        Button { store.path.removeLast() } label: { PhIcon("caret-left", size: PhIcon.toolbar) }
          .help(L10n.back).accessibilityLabel(L10n.back).keyboardShortcut(shortcut)
      }
    }
  }
}
