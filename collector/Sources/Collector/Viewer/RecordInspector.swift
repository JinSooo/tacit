import AppKit
import SwiftUI
import CollectorCore

private enum RecordTextAnchor { case searchHit, mediaPlayer }

/// 一条记录的全部内容、上下文、修正和删除。单独成页，也用在详细档的右侧栏。
struct RecordInspector: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  /// 记录所在的活动段，点了回到那一段。
  struct Back { let title: String; let action: () -> Void }
  let id: String
  let reading: RecordReading
  /// 在右侧栏里，不按整页的阅读栏排。
  var docked = false
  var back: Back? = nil
  var search: RecordSearchFocus? = nil
  var pendingProject: String? = nil
  var marked: QuoteMarkLink? = nil
  let onDelete: ([String]) -> Void
  @Environment(ViewerStore.self) private var store
  @State private var reload = 0
  @State private var verifiedMark: QuoteMark?
  @State private var active = NSApplication.shared.isActive

  private var markAvailable: Bool {
    guard let marked else { return true }
    return active && store.canReadLiveProjectEvidence && marked.binding == store.api.currentBinding
  }

  private var detail: RecordDetail? {
    guard reading.loadedRevision == store.revision, marked == nil || verifiedMark != nil && markAvailable else { return nil }
    return reading.detail
  }
  private var conversation: ConversationDetail? { reading.conversation }
  /// 打开的那条；在聊天里点了别的一句时是那一句。
  private var shown: String { reading.message ?? id }
  private struct PendingRecordChange {
    let detail: RecordDetail
    let binding: HubBinding.Route
    var mediaClient: LocalMediaClient?
  }
  @State private var selectedMedia: MediaSelection?
  @State private var pendingCorrection: PendingRecordChange?
  @State private var pendingDeletion: PendingRecordChange?
  @State private var correcting = false
  @State private var confirmDelete = false
  @State private var confirmUnlink = false
  @State private var chatLink: ChatLinkSelection?
  @State private var pendingUnlink: ChatLinkSelection?
  @State private var busy = false
  @State private var copied = false
  @State private var copyReset: Task<Void, Never>?
  @State private var userScrolling = false
  @State private var actionError: String?
  /// 展开了“记录时的情况”的那条记录；换一条记录时自然又是收起的。
  @State private var contextOpen: String?
  @State private var conversationShowsOriginal = false
  @State private var compactReading = false
  @State private var sharingConversation = false
  @State private var conversationLineEdit: ConversationLineEdit?
  @State private var lineGoneNotice: UUID?

  var body: some View {
    Group {
      if !markAvailable || pendingProject != nil && !store.canReadLiveProjectEvidence {
        pageNote(ReadingNote(readingScale: readingScale, text: L10n.recordNotFound))
      }
      else if let detail { ScrollViewReader { scroll in content(detail, scroll: scroll) } }
      else if let error = reading.error { pageNote(ReadingNote(readingScale: readingScale, text: error, tone: .problem) { reload += 1 }) }
      else { pageNote(DelayedProgress()) }
    }
    .safeAreaInset(edge: .bottom) {
      if lineGoneNotice != nil {
        ReadingNote(text: L10n.conversationLineGoneCopied)
          .padding(12)
          .frame(maxWidth: .infinity)
          .background(.regularMaterial)
      }
    }
    .task(id: lineGoneNotice) {
      guard lineGoneNotice != nil else { return }
      do { try await Task.sleep(for: .seconds(4)) } catch { return }
      lineGoneNotice = nil
    }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in active = true }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in active = false; verifiedMark = nil }
    .onDisappear { verifiedMark = nil; userScrolling = false }
    .task(id: [reload, store.revision, pendingProject == nil || store.canReadLiveProjectEvidence ? 1 : 0, markAvailable ? 1 : 0, reading.message.hashValue]) {
      guard pendingProject != nil || marked != nil else {
        let moved = reading.message != nil && reading.message != reading.detail?.record.id
        if reading.loadedRevision != store.revision || reload > 0 || moved { await load() }
        return
      }
      verifiedMark = nil
      reading.detail = nil
      reading.conversation = nil
      reading.error = nil
      guard store.canReadLiveProjectEvidence, markAvailable else { return }
      while !Task.isCancelled {
        await load()
        await WindowVisibility.pause(.seconds(30))
      }
    }
    .editSheet(isPresented: $correcting) { saved in
      if let edit = pendingCorrection {
        CorrectionSheet(original: edit.detail.current, originalID: edit.detail.record.id, binding: edit.binding, onSaved: saved)
      }
    }
  }

  func load() async {
    let revision = store.revision
    let binding = store.api.currentBinding
    do {
      let d: RecordDetail
      let transcript: ConversationDetail?
      var chat: [HistoryRecord] = []
      if let pendingProject {
        d = try await store.dataSource.projectEvidenceRecord(id, project: pendingProject)
        transcript = nil
      } else {
        d = try await store.dataSource.record(shown)
        // 右侧栏旁边的列表里已经有整段聊天。
        if !docked, !d.record.syncPreview { chat = (try? await surroundings(of: d.record)) ?? [] }
        // 读不到整场对话时退回显示这条记录的原文，不报错。
        transcript = !d.record.syncPreview && AudioSource.isAudio(d.record.source) ? try? await store.dataSource.conversation(id) : nil
      }
      // A normal record read can use the viewer cache. Recheck the mark after it returns.
      var mark: QuoteMark?
      if let marked {
        let live = try await store.api.quoteMark(marked)
        guard live.id == marked.id, live.isIn(d) else { throw HubError(status: 404, kind: .badResponse) }
        mark = live
      }
      try Task.checkCancellation()
      guard revision == store.revision, binding == store.api.currentBinding, markAvailable else { return }
      if let edit = conversationLineEdit, edit.binding == binding, let transcript,
         transcript.records?.contains(where: { edit.line(in: $0) != nil }) == false {
        finishMissingLine(edit)
      }
      verifiedMark = mark
      // 从搜索来核对一句话时，原文读到就能看，不跟着整天的列表淡入。
      withAnimation(detail == nil && !(docked && search != nil) ? Motion.standard : nil) {
        reading.conversation = transcript
        reading.chat = chat
        reading.detail = d
        reading.error = nil
        reading.loadedRevision = revision
        reading.loadedBinding = binding
      }
    }
    catch is CancellationError {}
    catch {
      guard !Task.isCancelled, revision == store.revision, binding == store.api.currentBinding else { return }
      if let edit = conversationLineEdit, edit.binding == binding, (error as? HubError)?.status == 404 {
        finishMissingLine(edit)
      }
      verifiedMark = nil
      let message = marked == nil
        ? UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
        : L10n.text(zh: "重点原话已撤下，或暂时无法核对。", en: "The marked quote was withdrawn or could not be verified.")
      Motion.animate {
        reading.detail = nil
        reading.conversation = nil
        reading.error = message
      }
    }
  }

  private func finishMissingLine(_ edit: ConversationLineEdit) {
    guard conversationLineEdit === edit else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(edit.input, forType: .string)
    conversationLineEdit = nil
    lineGoneNotice = UUID()
  }

  /// 聊天里的一句话单独看不出在说什么，带上同一个聊天里前后各几句。只有这一句时不算聊天。
  private func surroundings(of record: HistoryRecord) async throws -> [HistoryRecord] {
    guard let chat = ChatMessage.chat(record) else { return [] }
    // 改看中间的一句时列表不动，点到头或尾那句再往那边多带几句。
    let listed = reading.message == nil ? [] : reading.chat
    if listed.dropFirst().dropLast().contains(where: { $0.id == record.id }) { return listed }
    var query = HubAPI.RecordQuery()
    query.source = record.source
    query.from = LocalTime.iso(record.start.addingTimeInterval(-3600))
    query.to = LocalTime.iso(record.start.addingTimeInterval(3600))
    query.limit = 500
    let ids = try await store.dataSource.records(query, cursor: nil).records
      .filter { ChatMessage.chat($0) == chat }.sorted { ($0.start, $0.id) < ($1.start, $1.id) }.map(\.id)
    guard let at = ids.firstIndex(of: record.id) else { return [] }
    let near = Set(ids[max(0, at - 8)..<min(ids.count, at + 9)]).subtracting(listed.map(\.id))
    let messages = try await store.dataSource.recordsByIDs(Array(near)).filter { $0.body?.isEmpty == false } + listed
    return messages.count > 1 ? messages.sorted { ($0.start, $0.id) < ($1.start, $1.id) } : []
  }

  private func show(_ message: HistoryRecord) {
    // 重点原话那一页只核对它自己那句，别的另开一页。
    guard marked == nil else { return store.path.append(.reviewRecord(message.id)) }
    reading.showOriginal = nil
    reading.message = message.id
  }

  func content(_ d: RecordDetail, scroll: ScrollViewProxy) -> some View {
    let r = d.record, cur = d.current
    let conversation = reading.conversation
    let version = (verifiedMark?.versionId ?? search?.version).flatMap { id in id == r.id ? r : d.corrections.first { $0.id == id } }
    let text = version?.body ?? ""
    let range = verifiedMark?.range ?? search?.matchRange(in: text)
    // A pinned revision is still meaningful when a repeated quote is ambiguous or title-only.
    let matched = range == nil && search?.citation == nil ? nil : version?.id
    let inTranscript = conversation?.records?.contains {
      $0.id == r.id && ($0.revisionId ?? $0.id) == matched && $0.body.utf8.elementsEqual(text.utf8)
    } == true && range != nil && verifiedMark == nil
    let showOriginal = reading.showOriginal ?? (matched == r.id)
    let visibleMatch = matched == r.id && cur.id != r.id && !showOriginal ? nil : matched
    let sentenceEdit = conversation?.records?.first { $0.id == r.id && $0.revisionId == cur.id }.map { $0.lineCorrections?.isEmpty == false || $0.speakerCorrections?.isEmpty == false } == true
    return ScrollView {
      VStack(alignment: .leading, spacing: 28) {
        // 分组比原话后到。给返回入口留出固定的一行，避免读到一半时正文被顶下去。
        if docked {
          HStack {
            if let back {
              Button(action: back.action) {
                HStack(spacing: 4) {
                  PhIcon("caret-left", size: 12)
                  Text(back.title).lineLimit(1)
                }
              }
              .buttonStyle(.accentLink).font(.system(size: TextSize.body))
            }
          }
          .frame(height: 16)
          .padding(.vertical, -14)
        }
        VStack(alignment: .leading, spacing: 12) {
          if !usesInlineHeader(d) { header(d) }
          VStack(alignment: .leading, spacing: 0) {
            actions(d, quoting: version?.id ?? (shown == r.id ? cur.id : shown))
            if !r.syncPreview, marked == nil, pendingProject == nil, ImportedMedia.validID(r.id),
               let binding = reading.loadedBinding, binding == store.mediaBinding,
               let client = store.api.localMedia(on: binding) {
              MediaRecordSection(record: r, conversation: conversation?.recordIds ?? [], client: client,
                                 selection: $selectedMedia, focus: search) {
                store.didAddNote()
                reload += 1
              }
              .id(r.id)
              .id(RecordTextAnchor.mediaPlayer)
            }
          }
          if !r.syncPreview, marked == nil, r.sensitivity != "private", cur.sensitivity != "private" {
            RecordTaskLinks(record: r.id, project: pendingProject ?? search?.project).id(r.id)
          }
        }
        if cur.id != r.id && !sentenceEdit {
          // cur.start 是修正记录写入的时间。
          HStack(spacing: 8) {
            PhIcon("note-pencil", size: TextSize.scaled(14, readingScale))
            Text(L10n.correctedAt(cur.start))
            Spacer()
            Button(showOriginal ? L10n.hideOriginal : L10n.showOriginal) {
              Motion.animate { reading.showOriginal = !showOriginal }
            }.buttonStyle(.accentLink)
          }
          .font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
          .foregroundStyle(Palette.muted)
        }
        if let conversation {
          ConversationBody(detail: conversation, record: r, compact: compactReading, scroll: scroll, userScrolling: $userScrolling,
                           showRaw: $conversationShowsOriginal, lineEdit: $conversationLineEdit,
                           onLineRefreshed: { reading.conversation = $0 },
                           onLineGone: { finishMissingLine($0); reload += 1 },
                           onLineSaved: { reload += 1; store.refreshContentSoon() },
                           search: inTranscript || search?.participantLine != nil ? search : nil)
            .id(conversation.id)
        }
        if conversation == nil || matched == cur.id && !inTranscript {
          let hit = matched == cur.id ? range : nil
          if reading.chat.isEmpty {
            if r.isImportedMedia && !r.syncPreview {
              mediaText(cur, original: r, hit: hit, scroll: scroll)
            } else {
              RecordBodyText(compact: compactReading, text: cur.body ?? "", source: r.source, bodyExpired: cur.bodyExpired, searchRange: hit, record: cur)
            }
          } else {
            ChatExcerpt(name: nil, messages: reading.chat, selected: r.id, focus: .init(text: cur.body ?? "", hit: hit),
                        timeWidth: TimelineReadingLayout.timeWidth(readingScale), gutter: 12, open: show)
              .padding(.horizontal, -TimelineReadingLayout.edge)
          }
        }
        if showOriginal, cur.id != r.id && (!sentenceEdit || matched == r.id) {
          VStack(alignment: .leading, spacing: 8) {
            Text(L10n.original).sectionTitle(readingScale: readingScale)
            RecordBodyText(compact: compactReading, text: r.body ?? "", source: r.source, bodyExpired: r.bodyExpired, searchRange: matched == r.id ? range : nil, record: r)
          }
          .transition(.reveal)
        }
        if let version, matched == version.id, version.id != cur.id, version.id != r.id {
          VStack(alignment: .leading, spacing: 8) {
            Text(L10n.correctedAt(version.start)).sectionTitle(readingScale: readingScale)
            RecordBodyText(compact: compactReading, text: version.body ?? "", source: r.source, bodyExpired: version.bodyExpired, searchRange: range, record: version)
          }
        }
        contextGrid(r)
      }
      // 原文一行约 40 个汉字；右侧栏本来就窄，占满它。
      .frame(maxWidth: docked ? 680 : Self.measure, alignment: .leading)
      .onGeometryChange(for: Bool.self) { $0.size.width < 440 * readingScale } action: { compactReading = $0 }
      .padding(.horizontal, docked ? 0 : TimelineReadingLayout.edge)
      .modifier(ReviewWidth(maxWidth: docked ? 680 : TimelineReadingLayout.width))
      .rememberReadingPosition(reading.position, onUserScrollChanged: conversation == nil ? nil : { userScrolling = $0 })
    }
    .task(id: r.device) { if fromAnotherDevice(r) { await store.nameDevices([r.device]) } }
    .task(id: visibleMatch) {
      guard visibleMatch != nil, range != nil, !inTranscript else { return }
      await Task.yield()
      guard !Task.isCancelled else { return }
      scroll.scrollTo(RecordTextAnchor.searchHit, anchor: .top)
    }
    .background(Palette.paper)
  }

  @ViewBuilder private func mediaText(_ current: HistoryRecord, original: HistoryRecord, hit: NSRange?, scroll: ScrollViewProxy) -> some View {
    let text = current.body ?? ""
    let local = store.mediaBinding
    let selected = selectedMedia?.item.id == original.id && local != nil && reading.loadedBinding == local ? selectedMedia : nil
    let jump: (ImportedMedia.Cue) -> Void = { cue in
      selected?.playback?.jump(to: cue)
      if selected?.item.kind == .video { scroll.scrollTo(RecordTextAnchor.mediaPlayer, anchor: .top) }
    }
    if selected?.playback != nil, let transcript = selected?.transcript, current.id == original.id, hit == nil {
      if !transcript.note.isEmpty {
        RecordBodyText(compact: compactReading, text: transcript.note, source: original.source, bodyExpired: false)
      }
      MediaCueList(cues: transcript.cues, jump: jump)
    } else {
      if selected?.playback != nil, let cues = selected?.item.cues, !cues.isEmpty {
        if let hit, current.id == original.id, let cue = selected?.transcript?.cue(atUTF16: hit.location) {
          Button(MediaWords.playFrom(cue.clock)) { jump(cue) }
            .buttonStyle(.accentLink)
        } else {
          DisclosureGroup(L10n.text(zh: "按时间回看", en: "Jump to a moment")) {
            MediaCueList(cues: cues, jump: jump)
          }
        }
      }
      if !text.isEmpty || current.bodyExpired {
        RecordBodyText(compact: compactReading, text: text, source: original.source, bodyExpired: current.bodyExpired, searchRange: hit, record: current)
      }
    }
  }

  /// 原文的行宽：15pt 的汉字一行约 40 个。
  static let measure: CGFloat = 620

  /// 读不到、正在读：一句话排在标题本该出现的地方，不在页面正中摆一个图标。
  private func pageNote<Note: View>(_ note: Note) -> some View {
    ScrollView {
      note.frame(maxWidth: docked ? 680 : Self.measure, alignment: .leading)
        .padding(.horizontal, docked ? 0 : TimelineReadingLayout.edge)
        .modifier(ReviewWidth(maxWidth: docked ? 680 : TimelineReadingLayout.width))
    }
    .background(Palette.paper)
  }

  private func usesInlineHeader(_ d: RecordDetail) -> Bool {
    !docked && !compactReading && !d.record.syncPreview && d.record.source != "mac.screen"
  }

  func header(_ d: RecordDetail) -> some View {
    let r = d.record
    let time = conversation.flatMap(conversationTime) ?? metadataTime(r.start, r.isSpan ? r.end : nil, audio: AudioSource.isAudio(r.source))
    let source = SourceInfo.name(r.source, catalog: store.capture.sources)
    let originalTitle = conversation.map { $0.title ?? source } ?? (reading.chat.isEmpty ? nil : ChatMessage.chat(r))
      ?? RecordText.title(r, appShown: !TimelineSourceIdentity(record: r).isDesktopWindow)
    let session = RecordText.sessionHeading(r, title: originalTitle, body: d.current.bodyExpired ? nil : d.current.body)
    let title = session ?? originalTitle
    // 右侧栏窄，标题仍用 17；单独成页时是这一页的题目，用 22。
    return VStack(alignment: .leading, spacing: 8) {
      Text(title).font(.system(size: TextSize.scaled(docked ? TextSize.title : TextSize.heading, readingScale), weight: .semibold)).foregroundStyle(Palette.ink)
        .lineSpacing(TextSize.scaled(docked ? 2 : 4, readingScale))
        .fixedSize(horizontal: false, vertical: true).textSelection(.enabled).accessibilityAddTraits(.isHeader)
      if r.source == "mac.screen", r.kind == "event",
         case .object(let extra) = r.context?["extra"], extra["visual_frame"] == .number(1),
         let app = store.controls as? AppDelegate, let route = store.api.currentBinding, route.remote == nil {
        FramePreview(root: app.config.dataDir, recordID: r.id).id(r.id)
      }
      HStack(spacing: 8) {
        SourceGlyph(record: r, size: 20, readingScale: readingScale).accessibilityHidden(true)
        // 没有标题的录音，题目写的就是来源。
        Text(title == source ? time : "\(source) · \(time)")
          .fixedSize(horizontal: false, vertical: true)
          .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).monospacedDigit().foregroundStyle(Palette.muted)
      }
    }
  }

  func metadataTime(_ start: Date, _ end: Date?, audio: Bool) -> String {
    let sameDay = end.map { Calendar.current.isDate(start, inSameDayAs: $0) } ?? true
    var time = "\(Fmt.date(start)) \(Fmt.range(start, sameDay ? end : nil))"
    if let end {
      if !sameDay { time += "–\(Fmt.date(end)) \(ViewerFormat.clock(end))" }
      let seconds = end.timeIntervalSince(start)
      if seconds >= 1 {
        let duration = audio && seconds < 60 ? Fmt.speech(seconds) : Fmt.duration(seconds)
        time += " · \(duration)"
      }
    }
    return time
  }

  func conversationTime(_ c: ConversationDetail) -> String? {
    guard let start = ViewerTime.parse(c.start), let end = ViewerTime.parse(c.end) else { return nil }
    return metadataTime(start, end, audio: true)
  }

  @ViewBuilder func contextGrid(_ r: HistoryRecord) -> some View {
    let rows = contextRows(r)
    if !rows.isEmpty {
      let open = contextOpen == r.id
      VStack(alignment: .leading, spacing: 8) {
        // 平时收起：要看窗口、网址、采集方式的人少，展开就在原地。
        Button { Motion.animate { contextOpen = open ? nil : r.id } } label: {
          HStack(spacing: 8) {
            Text(L10n.recordingContext)
            DisclosureChevron(expanded: open, size: TextSize.scaled(10, readingScale))
          }
          .sectionTitle(readingScale: readingScale)
          .frame(minHeight: 24)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? L10n.expanded : L10n.collapsed)
        if open {
          Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 8) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
              let (key, label, value) = row
              GridRow {
                Text(label).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
                  .fixedSize().gridColumnAlignment(.leading)
                if key == "url", let url = URL(string: value), ["http", "https"].contains(url.scheme ?? "") {
                  Link(destination: url) {
                    Text(value).multilineTextAlignment(.leading).foregroundStyle(accent)
                  }.lineLimit(3)
                } else if ["repo", "cwd", "dir", "path"].contains(key) {
                  Button { NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: (value as NSString).expandingTildeInPath) } label: {
                    Text(value).font(.mono(TextSize.scaled(TextSize.body, readingScale))).foregroundStyle(Palette.readingBody).multilineTextAlignment(.leading)
                  }
                  .buttonStyle(.plain).help(L10n.showInFinder)
                } else {
                  Text(value).foregroundStyle(Palette.readingBody).textSelection(.enabled).lineLimit(4)
                }
              }
            }
          }
          .font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
          .transition(.unfold)
        }
      }
    }
  }

  private func fromAnotherDevice(_ r: HistoryRecord) -> Bool {
    !store.isOwnDevice(r.device)
  }

  func contextRows(_ r: HistoryRecord) -> [(key: String, label: String, value: String)] {
    var rows: [(key: String, label: String, value: String)] = []
    let inChat = ChatMessage.chat(r) != nil
    // 标题下面已经写着来源；AI 会话的应用只是借用的图标（Codex 会读成 ChatGPT）。
    if AgentTools.session(source: r.source) == nil, !inChat, let name = TimelineSourceIdentity(record: r).appLabel, name != SourceInfo.name(r.source, catalog: store.capture.sources) {
      rows.append(("app", L10n.app, name))
    }
    for (key, label) in [("window", L10n.window), ("url", L10n.url), ("repo", L10n.repository), ("cwd", L10n.folder), ("chat", L10n.conversation), ("place", L10n.location)] {
      // 聊天的标题就是会话名。
      if !(inChat && key == "chat"), let v = r.contextText(key) {
        let shown = key == "repo" || key == "cwd" ? (v as NSString).abbreviatingWithTildeInPath : v
        if key == "cwd", rows.contains(where: { $0.value == shown }) { continue }
        rows.append((key, label, shown))
      }
    }
    if case .object(let extra)? = r.context?["extra"] {
      let names = ["hash": L10n.commit, "files": L10n.fileCount, "added": L10n.linesAdded, "deleted": L10n.linesDeleted, "author": L10n.author, "from_url": L10n.downloadSource,
                   "size": L10n.size, "dir": L10n.folder, "profile": L10n.browserProfile, "exit": L10n.exitCode, "duration_ms": L10n.duration, "location": L10n.location,
                   "attendees": L10n.attendees, "calendar": L10n.calendar]
      for (k, v) in extra.sorted(by: { $0.key < $1.key }) {
        guard let label = names[k], var text = v.text else { continue }
        if k == "hash" { text = String(text.prefix(10)) }
        if k == "size", let n = Int(text) { if n == 0 { continue }; text = ViewerFormat.bytes(n) }
        if k == "duration_ms", let n = Double(text) { text = Fmt.duration(n / 1000) }
        rows.append((k, label, text))
      }
    }
    var capture = r.capture?.method ?? ""
    capture = ["ax": L10n.windowText, "ocr": L10n.screenText, "db": L10n.databaseRead, "api": L10n.systemAPI, "file": L10n.fileRead, "hook": L10n.terminalHook, "asr": L10n.speechToText, "manual": L10n.note][capture] ?? capture
    if r.isImportedMedia {
      capture = MediaWords.action
      if let name = r.mediaName { rows.append(("media_name", L10n.text(zh: "文件名", en: "File name"), name)) }
      if let channel = r.mediaChannel, channel == "mcp" || channel == "cli" {
        capture += " · " + channel.uppercased()
        if let tool = r.mediaOperator, tool != "user" {
          rows.append(("media_operator", L10n.text(zh: "导入工具", en: "Imported by"), tool))
        }
      }
    }
    // confidence 是采集端给的识别置信度（OCR、转写），0–1。
    if let c = r.capture?.confidence { capture += L10n.comma + L10n.captureConfidence(Int((c * 100).rounded())) }
    if !capture.isEmpty { rows.append(("capture", L10n.captureMethod, capture)) }
    if fromAnotherDevice(r) { rows.append(("device", L10n.device, store.deviceName(r.device))) }
    if let n = r.redactions, n > 0 { rows.append(("redactions", L10n.redactedSecrets, L10n.redactionCount(n))) }
    return rows
  }

  @ViewBuilder
  func actions(_ d: RecordDetail, quoting version: String) -> some View {
    if d.record.syncPreview {
      copyButton(d)
    } else {
      liveActions(d, quoting: version)
    }
  }

  private func liveActions(_ d: RecordDetail, quoting version: String) -> some View {
    let lookup = chatLinkLookup(d.record)
    return VStack(alignment: .leading, spacing: 8) {
      if let binding = reading.loadedBinding, store.canReadLiveProjectEvidence {
        RecordLiveActions(detail: d, preferredVersion: version, project: pendingProject, binding: binding, initialRange: verifiedMark?.range,
                          hasOwnItems: pendingProject == nil) {
          headerActions(d)
        } leading: { correctItem } trailing: { unlinkItem(lookup); deleteItem }
          .id([d.record.id, version, String(binding.generation), String(reload), String(store.revision)])
      } else {
        RecordActionRow(showsMenu: pendingProject == nil) { headerActions(d) } menu: { correctItem; unlinkItem(lookup); deleteItem }
      }
      if let actionError {
        Text(actionError).font(.system(size: TextSize.meta)).foregroundStyle(Palette.attention).textSelection(.enabled)
          .transition(.notice)
      }
    }
    .animation(Motion.standard, value: actionError)
    .task(id: lookup) { await loadChatLink(lookup) }
    .segmentCutHold(.share, roots: sharingConversation ? Set(conversation?.recordIds ?? []) : []) { sharingConversation = false }
    .confirmationDialog(d.record.isImportedMedia ? MediaWords.deleteTitle : L10n.deleteThisRecord,
                        isPresented: $confirmDelete, titleVisibility: d.record.isImportedMedia ? .visible : .automatic,
                        presenting: pendingDeletion) { pending in
      Button(L10n.delete, role: .destructive) {
        Task { await delete(pending.detail, on: pending.binding, mediaClient: pending.mediaClient) }
      }
      Button(L10n.cancel, role: .cancel) {}
    } message: { pending in
      Text(pending.detail.record.isImportedMedia ? MediaWords.deletion(pending.detail.record.title) : L10n.recordDeletionExplanation)
    }
    .alert(L10n.text(zh: "不是这个聊天？", en: "Wrong chat?"), isPresented: $confirmUnlink, presenting: pendingUnlink) { selection in
      Button(L10n.text(zh: "分开", en: "Separate")) { Task { await unlink(selection) } }
      Button(L10n.cancel, role: .cancel) {}
    } message: { selection in
      let link = selection.link
      Text(L10n.text(zh: "转发存下的“\(link.chat)”不再算作“\(link.target)”，记录不删。",
                    en: "Forwards saved as “\(link.chat)” will be separated from “\(link.target)”. All records are kept."))
    }
  }

  @ViewBuilder private func headerActions(_ d: RecordDetail) -> some View {
    if usesInlineHeader(d) { header(d).frame(maxWidth: .infinity, alignment: .leading) }
    if let conversation {
      copyButton(d).fixedSize().help(L10n.text(zh: "复制转写原文", en: "Copy original transcript"))
      if store.canReadLiveProjectEvidence, d.record.sensitivity != "private",
         conversation.state != "private", conversation.state != "excluded",
         !conversation.turns.isEmpty || conversation.summary?.isEmpty == false {
        Button(L10n.text(zh: "分享…", en: "Share…")) { sharingConversation = true }
          .fixedSize()
          .sheet(isPresented: $sharingConversation) {
            ConversationSharePreview(recordID: d.record.id, detail: conversation)
          }
      }
    } else {
      copyButton(d)
    }
  }

  private struct ChatLinkLookup: Hashable {
    let id: String
    let binding: HubBinding.Route
    let content: ViewerStore.ContentKey
  }

  private struct ChatLinkSelection {
    let lookup: ChatLinkLookup
    let link: HubAPI.ForwardedChatLink
  }

  private func chatLinkLookup(_ record: HistoryRecord) -> ChatLinkLookup? {
    guard pendingProject == nil, store.canManageBackend, let binding = reading.loadedBinding,
          binding == store.api.currentBinding, WeChatSource.contains(record.source),
          case .object(let extra)? = record.context?["extra"], extra["import"]?.text == "forward" else { return nil }
    return ChatLinkLookup(id: record.id, binding: binding, content: store.contentKey)
  }

  private func loadChatLink(_ lookup: ChatLinkLookup?) async {
    chatLink = nil
    guard let lookup, let link = try? await store.api.forwardedChatLink(lookup.id, on: lookup.binding), !Task.isCancelled else { return }
    chatLink = ChatLinkSelection(lookup: lookup, link: link)
  }

  @ViewBuilder private func unlinkItem(_ lookup: ChatLinkLookup?) -> some View {
    if let chatLink, chatLink.lookup == lookup {
      Button(L10n.text(zh: "不是这个聊天…", en: "Wrong Chat…")) {
        pendingUnlink = chatLink
        confirmUnlink = true
      }.disabled(busy)
    }
  }

  private func unlink(_ selection: ChatLinkSelection) async {
    let lookup = selection.lookup
    guard !busy, let detail, let current = chatLinkLookup(detail.record),
          current.id == lookup.id, current.binding == lookup.binding else { return }
    pendingUnlink = nil
    busy = true; actionError = nil; defer { busy = false }
    do {
      try await store.api.undoForwardedChatLink(lookup.id, link: selection.link, on: lookup.binding)
      chatLink = nil
      reload += 1
      store.refreshContentSoon()
    } catch is CancellationError {} catch {
      actionError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      if (error as? HubError)?.status == 409 { await loadChatLink(current) }
    }
  }

  @ViewBuilder private var correctItem: some View {
    if pendingProject == nil, let detail, let binding = reading.loadedBinding {
      Button(L10n.correctMenu) {
        pendingCorrection = PendingRecordChange(detail: detail, binding: binding)
        correcting = true
      }
      if marked == nil, binding == store.mediaBinding, store.canBeginMediaImport, ImportedMedia.validID(detail.record.id) {
        Button(conversation == nil ? MediaWords.attachHere : L10n.text(zh: "导入到这场谈话…", en: "Import to this conversation…")) {
          guard binding == store.mediaBinding else { return }
          store.beginMediaImport(attachingTo: detail.record)
        }
      }
    }
  }

  /// 删除放在“…”最后、隔一条线，照旧要确认。
  @ViewBuilder private var deleteItem: some View {
    if pendingProject == nil, let detail, let binding = reading.loadedBinding,
       !detail.record.isImportedMedia || binding == store.mediaBinding {
      Divider()
      Button(detail.record.isImportedMedia ? MediaWords.remove : L10n.deleteMenu, role: .destructive) {
        let media = detail.record.isImportedMedia ? store.api.localMedia(on: binding) : nil
        guard !detail.record.isImportedMedia || media != nil else { return }
        pendingDeletion = PendingRecordChange(detail: detail, binding: binding, mediaClient: media)
        confirmDelete = true
      }.disabled(busy)
    }
  }

  private func copyButton(_ d: RecordDetail) -> some View {
    Button {
      NSPasteboard.general.clearContents()
      let original = conversation.flatMap { ConversationBody.originalTranscript($0) } ?? d.current.body ?? d.record.title
      NSPasteboard.general.setString(original, forType: .string)
      withAnimation(Motion.quick) { copied = true }
      copyReset?.cancel()
      copyReset = Task {
        try? await Task.sleep(for: .seconds(1.5))
        if !Task.isCancelled { withAnimation(Motion.quick) { copied = false } }
      }
    } label: {
      // 让“…”和分享一直留在原处，确认文字出现、消失时都不挪动。
      Label {
        ZStack(alignment: .leading) {
          Text(L10n.copied).hidden().accessibilityHidden(true)
          Text(copied ? L10n.copied : L10n.copy).contentTransition(.identity)
        }
      } icon: {
        CopyCheckIcon(copied: copied, size: TextSize.body)
      }
      .frame(minHeight: 24)
      .contentShape(Rectangle())
    }
  }

  func delete(_ d: RecordDetail, on binding: HubBinding.Route, mediaClient: LocalMediaClient? = nil) async {
    busy = true; actionError = nil; defer { busy = false }
    do {
      if d.record.isImportedMedia {
        guard let mediaClient, binding == store.mediaBinding, mediaClient.isCurrent else { return }
        selectedMedia?.playback?.player.pause()
        try await mediaClient.delete(d.record.id)
        guard binding == store.mediaBinding, mediaClient.isCurrent else { return }
        selectedMedia?.playback?.stop()
        selectedMedia = nil
      } else {
        try await store.api.deleteRecord(d.record.id, version: d.current.displayedVersion, on: binding)
      }
      onDelete([d.record.id] + d.corrections.map(\.id))
      store.revision += 1
    } catch let failure as HubError where failure.status == 409 {
      actionError = L10n.recordChanged
      reload += 1
    } catch { actionError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

/// 一条记录平时只露“复制”和“…”；修正、选一句原话、AI 读过没有和删除收在“…”里（docs/rules/reading-ui.md，2026-12-05）。
struct RecordActionRow<Actions: View, MenuItems: View>: View {
  var showsMenu = true
  @ViewBuilder let actions: Actions
  @ViewBuilder let menu: MenuItems

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 16) {
      actions
      if showsMenu {
        Menu { menu } label: { PhIcon("dots-three", size: 18, label: L10n.more).frame(width: 24) }
          .menuStyle(.button).menuIndicator(.hidden).fixedSize()
          .help(L10n.more)
      }
    }
    .buttonStyle(RecordActionStyle())
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// 记录详情头部那一排操作：和时间线展开区的编辑操作同一种暖灰文字操作，只是字号固定、行高一致。
struct RecordActionStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    QuietActionStyle().makeBody(configuration: configuration)
      .font(.system(size: TextSize.body))
      .frame(minHeight: 24)
  }
}

private struct RecordBodyText: View {
  @Environment(\.readingScale) private var readingScale
  let compact: Bool
  let text: String
  let source: String
  let bodyExpired: Bool
  var searchRange: NSRange? = nil
  var record: HistoryRecord? = nil
  @State private var showAll = false
  private let previewLimit = 40

  var body: some View {
    if bodyExpired {
      ReadingNote(readingScale: readingScale, text: L10n.screenTextExpired)
    } else if let tool = AgentTools.session(source: source), let turns = turns(around: searchRange) {
      session(turns, tool: tool.label)
    } else if let searchRange {
      searchText(text, searchRange)
    } else if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      ReadingNote(readingScale: readingScale, text: L10n.thisRecordHasNoText)
    } else {
      let lines = RecordReadingLines.display(AudioSource.isAudio(source) ? L10n.transcript(text) : text, source: source)
      VStack(alignment: .leading, spacing: 8) {
        Text(showAll ? lines.joined(separator: "\n") : lines.prefix(previewLimit).joined(separator: "\n"))
          .recordReadingStyle()
        if lines.count > previewLimit { showAllButton }
      }
    }
  }

  private var showAllButton: some View {
    Button(showAll ? L10n.collapse : L10n.showAll) { showAll.toggle() }
      .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
  }

  /// 命中的文字跨了两个人的发言（或就是标记本身）时不拆，照原文显示。
  private func turns(around hit: NSRange?) -> [SessionDialogue.Turn]? {
    let turns = SessionDialogue.turns(text, record: record)
    guard !turns.isEmpty, hit.map({ hit in turns.contains { NSIntersectionRange($0.range, hit) == hit } }) ?? true else { return nil }
    return turns
  }

  /// 和对话共用说话人列。窄栏改为上下排版，同一方接着说的不重复写名字。
  private func session(_ turns: [SessionDialogue.Turn], tool: String) -> some View {
    let body = text as NSString
    let lines = turns.map { body.substring(with: $0.range).split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) }
    var left = showAll || searchRange != nil ? Int.max : previewLimit
    var shown: [(turn: SessionDialogue.Turn, text: String)] = []
    for (turn, lines) in zip(turns, lines) where left > 0 {
      shown.append((turn, lines.prefix(left).joined(separator: "\n")))
      left -= lines.count
    }
    let layout = compact
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
      : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 16))
    return VStack(alignment: .leading, spacing: 20) {
      ForEach(Array(shown.enumerated()), id: \.offset) { index, part in
        layout {
          if let speaker = part.turn.speaker {
            let name = speaker == "AI" ? tool : L10n.speaker(speaker)
            let showName = index == 0 || shown[index - 1].turn.speaker != speaker
            let byline = compact ? AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                                 : AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            byline {
              if showName { SpeakerName(name, me: speaker == "我", byline: true) }
              if let time = part.turn.time {
                Text(L10n.clock(time)).font(.system(size: TextSize.scaled(TextSize.caption, readingScale)))
                  .monospacedDigit().foregroundStyle(Palette.muted)
                  .accessibilityLabel([showName ? "" : name, L10n.clock(time, seconds: true)].filter { !$0.isEmpty }.joined(separator: " "))
                  .help(L10n.clock(time, seconds: true))
              }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(width: compact ? nil : ConversationReading.bylineWidth(readingScale), alignment: .leading)
          }
          if let hit = searchRange, NSIntersectionRange(part.turn.range, hit) == hit {
            searchText(body.substring(with: part.turn.range), NSRange(location: hit.location - part.turn.range.location, length: hit.length))
          } else {
            (part.turn.speaker == "AI" ? Text(ReplyText.attributed(part.text)) : Text(part.text)).recordReadingStyle()
          }
        }
      }
      if searchRange == nil, lines.reduce(0, { $0 + $1.count }) > previewLimit { showAllButton }
    }
  }

  private func searchText(_ text: String, _ range: NSRange) -> some View {
    // Keep the anchor close to the hit and preserve the original UTF-16 selection.
    let body = text as NSString
    let near = body.rangeOfComposedCharacterSequence(at: max(0, range.location - 80)).location
    let newline = body.rangeOfCharacter(from: .newlines, options: .backwards,
                                        range: NSRange(location: near, length: range.location - near))
    let start = newline.location == NSNotFound ? near : NSMaxRange(newline)
    let before = newline.location == NSNotFound ? near : newline.location
    return VStack(alignment: .leading, spacing: 0) {
      if before > 0 { Text(body.substring(to: before)).recordReadingStyle() }
      (Text(body.substring(with: NSRange(location: start, length: range.location - start)))
        + Text(SearchText.mark(body.substring(with: range)))
        + Text(body.substring(from: NSMaxRange(range)))).recordReadingStyle()
        .id(RecordTextAnchor.searchHit)
    }
  }
}

/// 正文里的说话人：小字淡色，像剧本里的人名，让话本身当主角。
/// “我”用主题色，和手机一样：用户自己说的话最该先看到。
struct SpeakerName: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  let name: String
  let me: Bool
  let byline: Bool
  init(_ name: String, me: Bool, byline: Bool = false) {
    self.name = name; self.me = me; self.byline = byline
  }
  var body: some View {
    Text(name).font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .semibold)).foregroundStyle(me ? accent : byline ? Palette.ink : Palette.muted)
  }
}

private extension SwiftUI.Text {
  func recordReadingStyle() -> some View {
    readingText()
      .textSelection(.enabled)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

// MARK: 修正与补写

extension View {
  /// 修正原文的弹窗。保存后等它收起再让页面重读，后面的内容不会在弹窗还没关上时先变空。
  func editSheet<Sheet: View>(isPresented: Binding<Bool>, @ViewBuilder sheet: @escaping (_ saved: @escaping () -> Void) -> Sheet) -> some View {
    modifier(EditSheet(isPresented: isPresented, sheet: sheet))
  }
}

private struct EditSheet<Sheet: View>: ViewModifier {
  @Binding var isPresented: Bool
  let sheet: (_ saved: @escaping () -> Void) -> Sheet
  @Environment(ViewerStore.self) private var store
  @State private var saved = false

  func body(content: Content) -> some View {
    content.sheet(isPresented: $isPresented, onDismiss: {
      guard saved else { return }
      saved = false
      store.revision += 1
    }, content: { sheet { saved = true } })
  }
}

struct CorrectionSheet: View {
  let original: HistoryRecord
  let originalID: String
  let binding: HubBinding.Route
  let onSaved: () -> Void
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var text = ""
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(L10n.correctThisRecord).font(.system(size: TextSize.title, weight: .semibold))
      Text(L10n.recordCorrectionExplanation).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
      TextEditor(text: $text)
        .font(.system(size: TextSize.body))
        .scrollContentBackground(.hidden)
        .padding(8)
        .card(Radius.control)
        .frame(minHeight: 260)
      if let error { Text(error).font(.system(size: TextSize.body)).foregroundStyle(Palette.attention) }
      HStack {
        Spacer()
        Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(busy ? L10n.correcting : L10n.correct) { Task { await save() } }
          .buttonStyle(.accent)
          .keyboardShortcut(.defaultAction).disabled(text.count > 200_000 || text == (original.body ?? ""))
          .disabledWhileComposing()
      }
    }
    .awaitingSave(busy)
    .padding(24)
    .frame(width: 560)
    .onAppear { text = original.body ?? "" }
  }

  func save() async {
    guard !busy else { return }
    busy = true; error = nil; defer { busy = false }
    // 不继承原记录的来源键、媒体或采集信息；保留隐私等级。
    let record: [String: Any] = [
      "id": ULID.make(), "schema": 1, "device": store.device, "source": "manual.correction", "kind": "event",
      "t_start": LocalTime.iso(Date()), "title": original.title, "body": text, "corrects": originalID,
      "capture": ["method": "manual"], "sensitivity": original.sensitivity ?? "normal",
    ]
    do { try await store.api.saveManual(record, version: original.displayedVersion, on: binding); onSaved(); dismiss() }
    catch let failure as HubError where failure.status == 409 {
      error = L10n.recordChanged
      store.refreshContentSoon()
    }
    catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

struct NoteSheet: View {
  let onSaved: () -> Void
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var times = NoteTimes()
  @State private var title = ""
  @State private var text = ""
  @State private var busy = false
  @State private var error: String?
  @FocusState private var titleFocused: Bool

  var trimmed: String { title.split(whereSeparator: \.isWhitespace).joined(separator: " ") }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.addANote).font(.system(size: TextSize.title, weight: .semibold))
      VStack(alignment: .leading, spacing: 0) {
        TextField(L10n.title, text: $title, prompt: Text(L10n.whatDidYouDo))
          .textFieldStyle(.plain).font(.system(size: TextSize.body, weight: .semibold)).focused($titleFocused)
          .padding(12)
        Rectangle().fill(Palette.hairline).frame(height: 1).padding(.horizontal, 12)
        TextEditor(text: $text)
          .font(.system(size: TextSize.body))
          .scrollContentBackground(.hidden)
          .accessibilityLabel(L10n.addMoreDetailHere)
          // TextEditor 的文字自带 5pt 内缩。
          .padding(.horizontal, 7).padding(.vertical, 12)
          .frame(height: 120)
          .overlay(alignment: .topLeading) {
            if text.isEmpty {
              Text(L10n.addMoreDetailHere).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
                .padding(12).allowsHitTesting(false).accessibilityHidden(true)
            }
          }
      }
      .card(Radius.control)
      NoteTimeFields(times: $times)
      if let error { Text(error).font(.system(size: TextSize.body)).foregroundStyle(Palette.attention) }
      HStack {
        if let problem = times.problem, !times.incomplete {
          Text(problem).font(.system(size: TextSize.body)).foregroundStyle(Palette.attention)
        }
        Spacer()
        Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(busy ? L10n.saving : L10n.save) { Task { await save() } }
          .buttonStyle(.accent)
          .keyboardShortcut(.defaultAction)
          .disabled(trimmed.isEmpty || trimmed.count > 200 || times.problem != nil)
          .disabledWhileComposing()
      }
    }
    .awaitingSave(busy)
    .padding(24)
    .frame(width: 520)
    .onAppear {
      titleFocused = true
      // 在看以前的某天时补写的就是那天的事，时刻先取现在这个钟点。
      let calendar = Calendar.current, clock = calendar.dateComponents([.hour, .minute], from: times.start.date)
      if store.section == .review, let day = store.reviewDay,
         let then = calendar.date(bySettingHour: clock.hour ?? 12, minute: clock.minute ?? 0, second: 0, of: day) {
        times = NoteTimes(start: then)
      }
    }
  }

  func save() async {
    guard !busy, !trimmed.isEmpty, trimmed.count <= 200, times.problem == nil, let start = times.start.value else { return }
    busy = true; error = nil; defer { busy = false }
    let id = ULID.make()
    var record: [String: Any] = [
      "id": id, "schema": 1, "device": store.device, "source": "manual.note", "kind": times.hasEnd ? "span" : "event",
      "t_start": LocalTime.iso(start), "title": trimmed, "body": text, "capture": ["method": "manual"], "sensitivity": "normal",
    ]
    if times.hasEnd, let end = times.end.value { record["t_end"] = LocalTime.iso(end) }
    do {
      try await store.api.saveManual(record)
      onSaved()
      dismiss()
    } catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

struct NoteTimeFields: View {
  @Binding var times: NoteTimes

  var body: some View {
    Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 8) {
      GridRow {
        Text(L10n.start)
        NoteDayButton(label: L10n.start, date: $times.start.selection, range: .distantPast...Date())
        NoteClockField(label: L10n.start, time: $times.start)
        Spacer(minLength: 0)
        if !times.hasEnd {
          Button { Motion.animate { times.hasEnd = true } } label: {
            HStack(spacing: 4) {
              PhIcon("plus", size: 14)
              Text(L10n.setAnEndTime)
            }.frame(minHeight: 24)
          }.buttonStyle(.quiet)
        }
      }
      if times.hasEnd {
        GridRow {
          Text(L10n.end)
          NoteDayButton(label: L10n.end, date: $times.end.selection, range: times.start.selection...Date.distantFuture)
          NoteClockField(label: L10n.end, time: $times.end)
          Spacer(minLength: 0)
          Button { Motion.animate { times.hasEnd = false } } label: {
            PhIcon("x", size: 12).frame(width: 24, height: 24)
          }
          .buttonStyle(.quiet).help(L10n.removeEndTime).accessibilityLabel(L10n.removeEndTime)
        }
      }
    }
    .font(.system(size: TextSize.body))
    .monospacedDigit()
    .environment(\.locale, AppLanguage.current.locale())
    .environment(\.calendar, TimelineCalendar.protocolCalendar(from: ViewerCalendar.formatting))
  }

  /// 换日期时沿用原来的时刻。换回今天或开始当天时，时刻也必须在允许范围内。
  static func moving(_ time: Date, to day: Date, in range: ClosedRange<Date>, calendar: Calendar) -> Date {
    if calendar.isDate(time, inSameDayAs: day) { return time }
    let clock = calendar.dateComponents([.hour, .minute, .second], from: time)
    let moved = calendar.date(bySettingHour: clock.hour ?? 0, minute: clock.minute ?? 0,
                              second: clock.second ?? 0, of: day) ?? day
    return min(max(range.lowerBound, moved), range.upperBound)
  }
}

/// 系统日期输入框的月历跟随系统语言。复用时间线的月历，让月份和星期跟随应用语言。
struct NoteDayButton: View {
  @Environment(\.calendar) private var calendar
  let label: String
  @Binding var date: Date
  let range: ClosedRange<Date>
  @State private var picking = false
  @State private var month = TimelineCalendar.Month(containing: .now)

  var body: some View {
    Button {
      month = TimelineCalendar.Month(containing: date, calendar: calendar)
      picking = true
    } label: {
      HStack(spacing: 8) {
        PhIcon("calendar-blank", size: 14).foregroundStyle(Palette.muted)
        Text(Fmt.date(date))
      }
      .frame(minWidth: 92, minHeight: 32, alignment: .leading)
    }
    .buttonStyle(.neutral)
    .accessibilityLabel(label + " " + Fmt.date(date))
    .popover(isPresented: $picking, arrowEdge: .bottom) {
      CalendarMonthGrid(displayedMonth: $month, selectedDay: date, today: .now,
                        allowedDays: calendar.startOfDay(for: range.lowerBound)...range.upperBound,
                        calendar: calendar, lang: AppLanguage.current) { day in
        date = NoteTimeFields.moving(date, to: day, in: range, calendar: calendar)
        picking = false
      }
      .padding(16).frame(width: 294).background(Palette.paper)
    }
  }
}

// MARK: 对话

/// The summary, readable paragraphs and original lines share the record's scroll view.
struct ConversationBody: View {
  @Environment(\.readingScale) private var readingScale
  let detail: ConversationDetail
  let record: HistoryRecord
  let compact: Bool
  let scroll: ScrollViewProxy
  @Binding var userScrolling: Bool
  @Binding var showRaw: Bool
  @Binding var lineEdit: ConversationLineEdit?
  let onLineRefreshed: (ConversationDetail) -> Void
  let onLineGone: (ConversationLineEdit) -> Void
  let onLineSaved: () -> Void
  var search: RecordSearchFocus? = nil
  @Environment(\.viewerAccent) private var accent
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var showAll = false
  @State private var pending: Jump?
  @State private var highlighted: Jump?
  @State private var rawHighlightRows: Set<Int> = []
  @State private var originalView = ConversationOriginalTextView.Reference()
  @State private var transcript: ConversationTranscript?
  @State private var visibleTurnJump: UUID?
  @State private var playback = ConversationPartPlayback()
  @State private var nameEdit: ConversationAliasEdit?
  @State private var speakerError: String?
  @State private var locatedFocus: RecordSearchFocus?
  @State private var summaryExpanded = false
  @State private var wordOpacity = 1.0
  @Environment(ViewerStore.self) private var store

  private static let previewTurnCount = 80
  private static let originalAnchor = "conversation-original"

  private struct Jump {
    let id = UUID()
    let locations: [ConversationTranscript.Location]

    var rawRows: Set<Int> {
      Set(locations.compactMap {
        guard case .raw(let row) = $0 else { return nil }
        return row
      })
    }

    var needsOriginal: Bool {
      !rawRows.isEmpty
    }
    var needsAllTurns: Bool {
      locations.contains {
        if case .turn(let index, _) = $0 { return index >= ConversationBody.previewTurnCount }
        return false
      }
    }
  }

  private var readyToJump: Jump? {
    guard !userScrolling, let pending, showRaw == pending.needsOriginal,
          showAll || !pending.needsAllTurns else { return nil }
    return pending
  }

  var body: some View {
    let c = detail
    let hasSummary = c.state == "waiting" || c.state == "private" ||
      (c.state == "ready" && (c.summary?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false || !c.points.isEmpty))
    LazyVStack(alignment: .leading, spacing: 0) {
      // Clip to the space already made by the moving toolbar. Keep the focus ring inside the clip.
      summary(c)
        .padding(4).clipped().padding(-4)
      FlowLayout(spacing: 16, lineSpacing: 8) {
        if detail.records?.isEmpty == false {
          Picker(L10n.conversationContent, selection: Binding(get: { showRaw }, set: changeTranscript)) {
            Text(L10n.text(zh: "对话", en: "Conversation")).tag(false)
            Text(L10n.text(zh: "转写原文", en: "Transcript")).tag(true)
          }
          .viewerSegments().labelsHidden().fixedSize()
          .disabled(lineEdit?.busy == true || nameEdit?.busy == true)
        } else {
          Text(L10n.conversationContent).sectionTitle(readingScale: readingScale)
        }
        if !showRaw, !playback.refinable.isEmpty, let route = store.api.currentBinding,
           let audio = store.recordingRecovery as? AudioCoordinator {
          RefineRecordingMenu(roots: playback.refinable, route: route, coordinator: audio,
                              stop: playback.stop, refresh: onLineRefreshed)
            .disabled(lineEdit != nil || nameEdit != nil)
            .id(c.id)
        }
        if !showRaw, let transcript, transcript.detail == c, !transcript.chapters.isEmpty {
          Menu(L10n.text(zh: "跳到…", en: "Jump to…")) {
            ForEach(transcript.chapters, id: \.self) { index in
              let turn = c.turns[index]
              if let time = ViewerTime.parse(turn.at) {
                let preview = String(turn.text.prefix(22))
                Button(ViewerFormat.clock(time) + "  " + preview) {
                  pending = Jump(locations: [.turn(index, NSRange(location: 0, length: preview.utf16.count))])
                }
              }
            }
          }
          .menuStyle(.borderlessButton).fixedSize().font(.system(size: TextSize.meta))
        }
        if !showRaw, store.editHints.shouldShow(.conversation, hasContent: !c.turns.isEmpty && hasEditableLine) {
          let visibleTurns = showAll ? c.turns.count : min(c.turns.count, Self.previewTurnCount)
          EditHintLabel(kind: .conversation, canName: (0..<visibleTurns).contains { editableParticipant(in: $0) != nil })
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .padding(.top, hasSummary ? 24 : 0)
      if showRaw, let speakerError {
        ReadingNote(readingScale: readingScale, text: speakerError, tone: .problem, scale: .section).padding(.top, 20)
          .task(id: speakerError) {
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            self.speakerError = nil
          }
      }
      if showRaw, let original = localizedOriginal {
        originalReading(original)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.top, 20)
          .opacity(wordOpacity)
          .id(Self.originalAnchor)
      } else if c.turns.isEmpty {
        ReadingNote(readingScale: readingScale, text: L10n.noReadableTranscript).padding(.top, 20)
      } else {
        let count = showAll ? c.turns.count : min(c.turns.count, Self.previewTurnCount)
        ForEach(0..<count, id: \.self) { index in
          anchoredTurn(c.turns[index], index: index).opacity(wordOpacity)
        }
        if c.turns.count > Self.previewTurnCount {
          Button(showAll ? L10n.collapse : L10n.showTurns(c.turns.count)) {
            if showAll, let index = playback.selection, index >= Self.previewTurnCount { playback.stop() }
            showAll.toggle()
          }
            .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.body, readingScale))).padding(.top, 20)
        }
      }
    }
    .onChange(of: showRaw) {
      if wordOpacity < 1 { withAnimation(Motion.quick) { wordOpacity = 1 } }
    }
    .task(id: c) {
      guard transcript?.detail != c else { return }
      let prepared = await ConversationTranscript.prepare(c)
      guard !Task.isCancelled else { return }
      transcript = prepared
    }
    .task(id: transcript?.detail == c ? search : nil) {
      guard let search, search != locatedFocus, let transcript, transcript.detail == c else { return }
      let locations = transcript.searchLocations(recordID: record.id, focus: search)
      guard !locations.isEmpty else { return }
      locatedFocus = search
      pending = Jump(locations: locations)
    }
    .task(id: transcript?.detail == c && !store.settingsPresented ? transcript?.detail : nil) {
      playback.reset()
      guard let transcript, transcript.detail == c, !store.settingsPresented,
            record.source == "mac.audio", !transcript.playbackParts.isEmpty,
            let route = store.api.currentBinding, let source = store.conversationAudio(on: route) else { return }
      await playback.load(transcript, opening: record, source: source, on: route, store: store)
    }
    .onChange(of: store.momentWindowVisible) { _, visible in
      if !visible { playback.stop() }
    }
    .onDisappear { playback.reset() }
    .onChange(of: userScrolling ? nil : pending?.id) {
      guard !userScrolling, let pending else { return }
      // Lay out any newly revealed rows before asking the proxy to find them.
      showRaw = pending.needsOriginal
      if showRaw { playback.stop() }
      if pending.needsAllTurns { showAll = true }
    }
    .task(id: readyToJump?.id) {
      guard let jump = readyToJump, let target = jump.locations.first?.anchor else { return }
      let reached = await reachSource(target, jump: jump)
      guard readyToJump?.id == jump.id else {
        // The reader scrolled or closed the section mid-jump. Drop it so it cannot pull the page back later.
        if pending?.id == jump.id { pending = nil }
        return
      }
      guard !Task.isCancelled else { return }
      pending = nil
      guard reached else { return }
      rawHighlightRows = jump.rawRows
      highlighted = jump
    }
    .task(id: highlighted?.id) {
      guard let jump = highlighted else { return }
      do { try await Task.sleep(for: .milliseconds(1_500)) } catch { return }
      guard !Task.isCancelled, highlighted?.id == jump.id else { return }
      withAnimation(reduceMotion ? nil : Motion.fade) { highlighted = nil }
    }
    .onChange(of: c) {
      pending = nil
      highlighted = nil
      rawHighlightRows = []
    }
    .segmentCutHold(.draft, roots: Set([lineEdit?.target.root, nameEdit?.root].compactMap { $0 })) {
      lineEdit = nil
      nameEdit = nil
    }
  }

  private func changeTranscript(_ original: Bool) {
    guard original != showRaw, lineEdit?.busy != true, nameEdit?.busy != true else { return }
    pending = nil
    highlighted = nil
    rawHighlightRows = []
    nameEdit = nil
    // Only the new words fade in. Animating the layout would move the footer through the text.
    wordOpacity = reduceMotion || Motion.keyboardInput ? 1 : 0.65
    showRaw = original
    if !original { lineEdit = nil }
    if original { playback.stop() }
  }

  private var hasEditableLine: Bool {
    guard store.canManageBackend, let transcript, transcript.detail == detail else { return false }
    return transcript.rawRows.contains { !ConversationLine.trimmed(ConversationLine($0.text).text).isEmpty }
  }

  private func originalReading(_ original: String) -> ConversationOriginalText {
    let rows = transcript?.detail == detail ? transcript?.rawRows ?? [] : []
    let ranges = ConversationOriginalText.ranges(in: original, for: Set(rows.indices).union(rawHighlightRows))
    // Each version's speakers are scanned once; a long transcript otherwise rescans itself for every line.
    var labels: [String: Set<String>] = [:]
    var names: [String: [String: String]] = [:]
    let lines = rows.enumerated().compactMap { index, row -> ConversationOriginalText.Line? in
      guard let range = ranges[index], range.length > 0 else { return nil }
      let editable = store.canManageBackend && !ConversationLine.trimmed(ConversationLine(row.text).text).isEmpty
      let version = row.record.revisionId ?? row.record.id
      let named = names[version] ?? Self.participantNames(row.record)
      names[version] = named
      var choices: (candidates: [ConversationSpeaker.Choice], restore: ConversationSpeaker.Choice?) = ([], nil)
      if editable, ConversationSpeaker(row.text) != nil {
        let seen = labels[version] ?? ConversationSpeaker.labels(in: row.record.body)
        labels[version] = seen
        choices = ConversationSpeaker.choices(labels: seen, line: row.text, names: named, original: row.speakerBefore)
      }
      let all = choices.candidates + (choices.restore.map { [$0] } ?? [])
      let titles = ConversationSpeaker.titles(all, display: { L10n.speaker($0) })
      let speakers = zip(all, titles).map { ConversationOriginalText.Line.Speaker(label: $0.speaker, title: $1) }
      let before = row.speakerBefore.map(ConversationSpeaker.canonical)
      return .init(row: index, range: range, before: row.before, editable: editable,
                   nameable: store.canManageBackend && ConversationParticipantAlias.number(in: row.text) != nil,
                   speakerBefore: before.map { named[String($0.dropFirst(3))] ?? L10n.speaker($0) },
                   speakers: Array(speakers.prefix(choices.candidates.count)),
                   restore: choices.restore == nil ? nil : speakers.last)
    }
    let editor: ConversationOriginalText.Editor? = if let lineEdit, lineEdit.binding == store.api.currentBinding,
      let row = rows.firstIndex(where: { $0.record.id == lineEdit.target.root && $0.index == lineEdit.target.index }) {
      .init(row: row, height: (lineEdit.conflict == nil ? 68 : 124) + (lineEdit.error == nil ? 0 : 36),
            view: AnyView(ConversationInlineLineEditor(edit: lineEdit, save: { Task { await saveLine(lineEdit) } },
                                                      cancel: { self.lineEdit = nil })))
    } else if let nameEdit, nameEdit.binding == store.api.currentBinding,
              let row = rows.firstIndex(where: { $0.record.id == nameEdit.root && $0.index == nameEdit.index }) {
      .init(row: row, height: nameEdit.editorHeight, view: AnyView(aliasEditor(nameEdit)))
    } else { nil }
    var view = ConversationOriginalText(text: original, highlights: rawHighlightRows.sorted().compactMap { ranges[$0] },
                                    reference: originalView,
                                    intensity: highlighted?.needsOriginal == true ? 1 : 0,
                                    lines: lines, editor: editor, edit: { index in
      guard lineEdit == nil, nameEdit == nil, rows.indices.contains(index) else { return }
      lineEdit = ConversationLineEdit(row: rows[index], binding: store.api.currentBinding)
    }, name: { index in
      guard lineEdit == nil, nameEdit == nil, rows.indices.contains(index) else { return }
      nameEdit = ConversationAliasEdit(row: rows[index], binding: store.api.currentBinding)
    }, speak: { index, speaker in
      guard lineEdit == nil, nameEdit == nil, rows.indices.contains(index) else { return }
      Task { await saveSpeaker(rows[index], speaker: speaker) }
    })
    if let binding = store.segmentActionBinding, record.sensitivity != "private",
       rows.contains(where: { $0.record.segmentCut == true }) {
      view.cut = { selection in
        guard store.segmentCutFlow == nil, lineEdit == nil, nameEdit == nil,
              let points = SegmentCutFlow.points(selection, rows: rows, ranges: ranges) else { return nil }
        return {
          playback.stop()
          store.segmentCutFlow = SegmentCutFlow(api: store.api, binding: binding, rows: rows, first: points.first, last: points.last)
        }
      }
    }
    return view
  }

  private static func participantNames(_ record: ConversationDetail.Raw) -> [String: String] {
    (record.participantAliases ?? []).reduce(into: [:]) { names, alias in
      if let name = alias.name { names[alias.participant] = name }
    }
  }

  /// Changes only who said this line. A newer version of the line asks for the choice again.
  @MainActor private func saveSpeaker(_ row: ConversationTranscript.RawLine, speaker: String) async {
    let binding = store.api.currentBinding
    guard let parts = ConversationSpeaker(row.text) else { return }
    let revision = row.record.revisionId ?? row.record.id
    let text = ConversationLine(row.text).text
    speakerError = nil
    do {
      let body = try ConversationSpeaker.replace(in: row.record.body, revision: revision, expected: revision, index: row.index,
                                                 originalText: text, originalSpeaker: parts.label, speaker: speaker).get()
      let current = try await store.dataSource.record(row.record.id)
      guard binding == store.api.currentBinding else { return }
      let record: [String: Any] = [
        "id": ULID.make(), "schema": 1, "device": store.device, "source": "manual.correction", "kind": "event",
        "t_start": LocalTime.iso(Date()), "title": current.current.title, "body": body, "corrects": row.record.id,
        "capture": ["method": "manual"], "sensitivity": current.current.sensitivity ?? "normal",
        "context": ["extra": [ConversationSpeaker.metadataKey: [
          "expected_revision_id": revision, "line_index": row.index, "original_text": text, "original_speaker": parts.label,
        ]]],
      ]
      try await store.api.saveManual(record, lineCorrection: true, on: binding)
      store.editHints.recordCompletion(.conversation)
      onLineSaved()
    } catch is CancellationError {
      return
    } catch let error as HubError where error.status == 404 {
      if binding == store.api.currentBinding { onLineSaved() }
    } catch is ConversationLineConflict {
      speakerError = L10n.conversationSpeakerChanged
      onLineSaved()
    } catch LineCorrectionFailure.conflict {
      speakerError = L10n.conversationSpeakerChanged
      onLineSaved()
    } catch {
      speakerError = UserFacingError.message(for: error, fallback: L10n.recordSaveFailed)
    }
  }

  private func aliasEditor(_ edit: ConversationAliasEdit) -> some View {
    ConversationAliasEditor(edit: edit, store: store,
      eligible: record.source == "mac.audio" && record.sensitivity != "private" && !record.syncPreview,
      save: { Task { await saveAlias(edit) } },
      cancel: {
        nameEdit = nil
        if edit.wroteName { onLineSaved() }
      })
      .onAppear { playback.stop() }
  }

  @MainActor private func saveAlias(_ edit: ConversationAliasEdit) async {
    guard edit.canSave, nameEdit === edit, edit.binding == store.api.currentBinding, store.canManageBackend,
          let name = edit.name else { return }
    let teaching = edit.wantsVoice
    edit.busy = true
    edit.error = nil
    defer { edit.busy = false }
    do {
      if edit.needsName, let payload = edit.payload() {
        try await store.api.saveParticipantAlias(payload, root: edit.root, on: edit.binding)
        edit.nameSaved()
        store.editHints.recordCompletion(.conversation)
      }
      guard nameEdit === edit, edit.binding == store.api.currentBinding else { return }
      if teaching {
        do {
          guard let target = edit.target, let library = FamiliarVoiceLibrary(store: store, route: edit.binding,
            active: { nameEdit === edit }) else { throw CancellationError() }
          try await library.remember(target, name: name)
        } catch {
          edit.error = L10n.text(zh: "名字已保存，但没有记住声音。可再次保存或取消。",
                                 en: "Name saved. The voice couldn’t be saved. Try saving again or cancel.")
          return
        }
      }
      guard nameEdit === edit else { return }
      nameEdit = nil
      onLineSaved()
    } catch let error as HubError where error.status == 409 {
      edit.error = L10n.text(zh: "转写或名字已更新，请核对后再保存。", en: "The transcript or name changed. Review it and save again.")
      if let latest = try? await store.dataSource.conversation(edit.root),
         edit.binding == store.api.currentBinding,
         let record = latest.records?.first(where: { $0.id == edit.root }) { edit.adopt(record) }
    } catch is CancellationError {
      return
    } catch {
      edit.error = UserFacingError.message(for: error, fallback: L10n.recordSaveFailed)
    }
  }

  @MainActor private func saveLine(_ edit: ConversationLineEdit) async {
    guard edit.canSave, edit.binding == store.api.currentBinding else { return }
    edit.busy = true
    edit.error = nil
    defer { edit.busy = false }
    do {
      if edit.needsRefresh {
        try await refreshLine(edit)
        return
      }
      let current = try await store.dataSource.record(edit.target.root)
      guard edit.binding == store.api.currentBinding else { return }
      try await store.api.saveManual(edit.record(device: store.device, current: current.current),
                                     lineCorrection: true, on: edit.binding)
      store.editHints.recordCompletion(.conversation)
      lineEdit = nil
      onLineSaved()
    } catch let conflict as ConversationLineConflict {
      edit.conflict = conflict
      edit.needsRefresh = true
      guard conflict.currentRevisionId != nil else { onLineGone(edit); return }
      do { try await refreshLine(edit) }
      catch is CancellationError {}
      catch { edit.error = UserFacingError.message(for: error, fallback: L10n.recordSaveFailed) }
    } catch is CancellationError {
      // A binding change invalidates the editor and its write.
    } catch let error as HubError where error.status == 404 {
      if edit.binding == store.api.currentBinding { onLineGone(edit) }
    } catch {
      edit.error = UserFacingError.message(for: error, fallback: L10n.recordSaveFailed)
    }
  }

  @MainActor private func refreshLine(_ edit: ConversationLineEdit) async throws {
    do {
      let fresh = try await store.dataSource.conversation(edit.target.root)
      guard edit.binding == store.api.currentBinding, lineEdit === edit else { throw CancellationError() }
      onLineRefreshed(fresh)
      guard let version = fresh.records?.first(where: { $0.id == edit.target.root }), edit.adopt(version) else {
        onLineGone(edit)
        return
      }
    } catch let error as HubError where error.status == 404 {
      if edit.binding == store.api.currentBinding { onLineGone(edit) }
    }
  }

  private func reachSource(_ target: ConversationTranscript.Anchor, jump: Jump) async -> Bool {
    switch target {
    case .turn:
      return await ConversationSourceJump.reach(isCurrent: { readyToJump?.id == jump.id }, scroll: {
        await withCheckedContinuation { continuation in
          withAnimation(reduceMotion ? nil : Motion.standard) {
            scroll.scrollTo(target, anchor: .center)
          } completion: {
            continuation.resume()
          }
        }
      }, isVisible: { visibleTurnJump == jump.id })
    case .raw(let row):
      guard let original = localizedOriginal, let range = ConversationOriginalText.ranges(in: original, for: [row])[row] else {
        return false
      }
      return await ConversationSourceJump.reach(isCurrent: { readyToJump?.id == jump.id }, scroll: {
        if let originalText = originalView.view, originalText.window != nil {
          await originalText.scrollToSource(range, animated: !reduceMotion)
        } else {
          scroll.scrollTo(Self.originalAnchor, anchor: .top)
        }
      }, isVisible: { originalView.view?.isSourceVisible(range) == true })
    }
  }

  @ViewBuilder private func summary(_ c: ConversationDetail) -> some View {
    switch c.state {
    case "ready":
      let full = c.summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let preview = ConversationReading.preview(full, compact: compact)
      let more = full != preview
      VStack(alignment: .leading, spacing: 12) {
        if !full.isEmpty {
          if !compact && !(summaryExpanded && more) {
            ReviewHeadline(text: preview, size: TextSize.overview)
              .foregroundStyle(Palette.readingBody)
              .fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
              .frame(maxWidth: TimelineReadingLayout.headlineWidth * readingScale, alignment: .leading)
          } else {
            Text(summaryExpanded ? full : preview).recordReadingStyle()
          }
        }
        if more || !c.points.isEmpty {
          Button {
            Motion.animate { summaryExpanded.toggle() }
          } label: {
            HStack(spacing: 6) {
              PhIcon("caret-right", size: TextSize.scaled(12, readingScale))
                .rotationEffect(.degrees(summaryExpanded ? 90 : 0))
              Text(summaryToggleTitle(more: more, count: c.points.count))
                .contentTransition(.identity)
                .font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .medium))
                .monospacedDigit()
            }
            .frame(minHeight: 24).contentShape(Rectangle())
          }
          .buttonStyle(.accentLink)
          .accessibilityValue(summaryExpanded ? L10n.text(zh: "已展开", en: "Expanded") : L10n.text(zh: "已收起", en: "Collapsed"))
        }
        if summaryExpanded {
          ForEach(c.points.indices, id: \.self) { index in
            let point = c.points[index]
            let locations = transcript?.detail == c ? transcript?.supportingLocations(index, original: showRaw) ?? [] : []
            HStack(alignment: .firstTextBaseline, spacing: 12) {
              Text(Fmt.count(index + 1))
                .font(.clock(TextSize.scaled(TextSize.meta, readingScale)))
                .foregroundStyle(Palette.muted).frame(minWidth: 16 * readingScale, alignment: .leading)
              if locations.isEmpty {
                Text(point).recordReadingStyle()
              } else {
                ConversationPointButton(point: point) { pending = Jump(locations: locations) }
              }
            }
          }
        }
      }
    case "waiting": ReadingNote(readingScale: readingScale, text: L10n.theSummaryWillAppearLater)
    case "private": ReadingNote(readingScale: readingScale, text: L10n.privateConversation)
    default: EmptyView()
    }
  }

  private func summaryToggleTitle(more: Bool, count: Int) -> String {
    if summaryExpanded { return L10n.collapse }
    if count == 0 { return L10n.text(zh: "展开摘要", en: "Full summary") }
    let points = L10n.text(zh: "\(Fmt.count(count)) 条要点", en: count == 1 ? "1 key point" : "\(Fmt.count(count)) key points")
    return more ? L10n.text(zh: "完整摘要与 \(points)", en: "Full summary and \(points)") : points
  }

  static func originalTranscript(_ conversation: ConversationDetail, localized: Bool = false) -> String? {
    guard let records = conversation.records, !records.isEmpty else { return nil }
    return records.map { record in
      let aliases = record.participantAliases ?? []
      return (record.body as NSString).components(separatedBy: "\n").map { raw in
        if let number = ConversationParticipantAlias.number(in: raw),
           let name = aliases.first(where: { $0.participant == number })?.name {
          return ConversationParticipantAlias.display(raw, name: name)
        }
        return localized ? L10n.transcript(raw) : raw
      }.joined(separator: "\n")
    }.joined(separator: "\n")
  }

  private var localizedOriginal: String? { Self.originalTranscript(detail, localized: true) }

  private func anchoredTurn(_ t: ConversationDetail.Turn, index: Int) -> some View {
    let anchor = ConversationTranscript.Anchor.turn(index)
    let observer = pending?.locations.first?.anchor == anchor ? pending?.id : nil
    return turn(t, index: index)
      .onGeometryChange(for: UUID?.self) { proxy in
        guard let observer, let viewport = proxy.bounds(of: .scrollView) else { return nil }
        let visible = CGRect(origin: .zero, size: viewport.size).intersects(proxy.frame(in: .scrollView))
        return visible ? observer : nil
      } action: { value in
        guard let observer, pending?.id == observer else { return }
        visibleTurnJump = value
      }
      .padding(.top, compact ? 16 : 24)
      .id(anchor)
  }

  private func turn(_ t: ConversationDetail.Turn, index: Int) -> some View {
    let ranges: [NSRange] = (highlighted?.locations ?? []).compactMap {
      guard case .turn(let target, let range) = $0, target == index else { return nil }
      return range
    }
    let nameRow = editableParticipant(in: index)
    let playing = playback.selection == index
    let speaker = t.displaySpeaker()
    let layout = compact
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
      : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 16))
    let label = compact
      ? AnyLayout(HStackLayout(spacing: 12))
      : AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
    return layout {
      label {
        SpeakerName(speaker.name, me: speaker.me, byline: true).lineLimit(2).help(speaker.name)
        if let date = ViewerTime.parse(t.at) {
          ConversationTime(date: date, playable: playback.available.contains(index), playing: playing) {
            playback.toggle(index)
          }
        }
        if compact {
          Spacer(minLength: 0)
          originalSourceAction(index)
        }
      }
      .frame(width: compact ? nil : ConversationReading.bylineWidth(readingScale), alignment: .leading)
      VStack(alignment: .leading, spacing: 4) {
        if playing {
          TimelineView(.periodic(from: .now, by: 0.2)) { _ in
            let cue = transcript?.playingRange(turn: index, elapsed: playback.elapsed)
            ConversationSpellingText(turn: t, ranges: ranges, accent: accent, playing: cue)
          }
        } else {
          ConversationSpellingText(turn: t, ranges: ranges, accent: accent)
        }
        if let nameEdit, let nameRow, nameEdit.root == nameRow.record.id, nameEdit.index == nameRow.index {
          aliasEditor(nameEdit)
        }
      }
      if !compact {
        originalSourceAction(index)
          .frame(width: 24)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .background {
      RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
        .fill(accent.opacity(playing ? 0.09 : 0)).padding(-8)
        .animation(reduceMotion ? nil : Motion.quick, value: playing)
    }
    .contentShape(Rectangle())
    .overlay {
      if let nameRow, nameEdit == nil, lineEdit == nil {
        ConversationNameMenu {
          nameEdit = ConversationAliasEdit(row: nameRow, binding: store.api.currentBinding)
        }
        .accessibilityHidden(true)
      }
    }
    .modifier(TurnHover())
  }

  private func editableParticipant(in index: Int) -> ConversationTranscript.RawLine? {
    guard store.canManageBackend, let transcript, transcript.detail == detail,
          transcript.turnRawRows.indices.contains(index) else { return nil }
    return transcript.turnRawRows[index].lazy.map { transcript.rawRows[$0] }
      .first { ConversationParticipantAlias.number(in: $0.text) != nil }
  }

  private func showOriginal(rows: [Int]) {
    pending = Jump(locations: rows.map { .raw($0) })
  }

  @ViewBuilder private func originalSourceAction(_ index: Int) -> some View {
    if let transcript, transcript.detail == detail {
      let rows = transcript.turnRawRows[index]
      if !rows.isEmpty {
        OriginalSourceAction(rows: rows, lines: rows.map { L10n.transcript(transcript.rawLines[$0]) }) { showOriginal(rows: [$0]) }
      }
    }
  }
}

struct ConversationSpellingText: View {
  let turn: ConversationDetail.Turn
  let ranges: [NSRange]
  let accent: Color
  var playing: NSRange? = nil
  @State private var original: String?

  static func annotated(_ turn: ConversationDetail.Turn, ranges: [NSRange] = [], accent: Color = .clear, playing: NSRange? = nil) -> AttributedString {
    var text = AttributedString(turn.text)
    for spelling in turn.validSpellings {
      let range = NSRange(location: spelling.start, length: spelling.end - spelling.start)
      guard let characters = Range(range, in: turn.text), let target = Range(characters, in: text) else { continue }
      text[target].link = URL(string: "tacit-spelling:/\(spelling.start)")
      text[target].foregroundColor = Palette.readingBody
      text[target].underlineStyle = Text.LineStyle(pattern: .dot, color: Palette.muted)
    }
    if let playing, let characters = Range(playing, in: turn.text), let target = Range(characters, in: text) {
      text[target].backgroundColor = accent.opacity(0.16)
    }
    for range in ranges {
      if let characters = Range(range, in: turn.text), let target = Range(characters, in: text) {
        text[target].backgroundColor = Palette.searchMark
        text[target].foregroundColor = Palette.ink
      }
    }
    return ConversationReading.readable(text, turn: turn)
  }

  var body: some View {
    Text(Self.annotated(turn, ranges: ranges, accent: accent, playing: playing))
      .recordReadingStyle()
      .environment(\.openURL, OpenURLAction { url in
        guard url.scheme == "tacit-spelling", let start = Int(url.lastPathComponent),
              let spelling = turn.validSpellings.first(where: { $0.start == start }) else { return .discarded }
        original = spelling.original
        return .handled
      })
      .popover(isPresented: Binding(get: { original != nil }, set: { if !$0 { original = nil } }), arrowEdge: .bottom) {
        if let original {
          Text(L10n.originalSpelling(original)).readingText().padding(12)
        }
      }
      .onChange(of: turn) { _, _ in original = nil }
  }
}

@MainActor enum ConversationSourceJump {
  /// A lazy row can be missing on the first scroll request, even after its section expands.
  static func reach(timeout: Duration = .seconds(1), isCurrent: () -> Bool,
                    scroll: () async -> Void, isVisible: () -> Bool) async -> Bool {
    let clock = ContinuousClock()
    let deadline = clock.now + timeout
    while clock.now < deadline, !Task.isCancelled, isCurrent() {
      await scroll()
      // Let the viewport publish its new geometry, including after an instant scroll.
      try? await Task.sleep(for: .milliseconds(40))
      // A slow layout can finish the scroll after the deadline; a target that is on screen still counts.
      guard !Task.isCancelled, isCurrent() else { return false }
      if isVisible() { return true }
    }
    return false
  }
}

/// 光标在不在这一句上，每句自己记。原来整场共用一个值，光标换一句，铺开的几十句全部重算；
/// 长谈话滚过光标时约四成的帧超时（2026-12-14 实测，用例 transcriptHoverIsNotSharedAcrossTurns）。
private struct TurnHover: ViewModifier {
  @State private var hovered = false

  func body(content: Content) -> some View {
    content
      .environment(\.turnHovered, hovered)
      .onHover { hovered = $0 }
  }
}

extension EnvironmentValues {
  @Entry var turnHovered = false
}

/// Reserve the space so hovering a turn doesn't reflow it.
private struct OriginalSourceAction: View {
  let rows: [Int]
  let lines: [String]
  let show: (Int) -> Void
  @Environment(\.turnHovered) private var hovered
  @FocusState private var focused: Bool

  var body: some View {
    Group {
      if rows.count == 1 {
        Button { show(rows[0]) } label: { icon }
          .buttonStyle(.quiet)
      } else {
        Menu {
          ForEach(Array(zip(rows, lines)), id: \.0) { row, line in
            Button(line) { show(row) }
          }
        } label: { icon }
        .menuStyle(.button).menuIndicator(.hidden).buttonStyle(.quiet).fixedSize()
      }
    }
    .focused($focused)
    .help(L10n.showTranscriptSource)
    .accessibilityLabel(L10n.showTranscriptSource)
    .opacity(hovered || focused ? 1 : 0)
  }

  private var icon: some View {
    PhIcon("quotes", size: 16, label: L10n.showTranscriptSource)
      .frame(width: 24, height: 24).contentShape(Rectangle())
  }
}

private struct ConversationPointButton: View {
  let point: String
  let activate: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: activate) {
      Text(point).readingText()
        .fixedSize(horizontal: false, vertical: true)
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(hovering ? Palette.fill : .clear, in: RoundedRectangle(cornerRadius: Radius.control))
        .contentShape(Rectangle())
    }
    .buttonStyle(TimelineRowStyle())
    .hoverState($hovering)
    .accessibilityLabel(L10n.goToSupportingTranscript(point))
  }
}

/// 复制按钮的图标：点了以后两张纸淡出，对勾用主题色一笔描出来（docs/ui.md 第 4 节「复制」），1.5 秒后由调用方换回。
/// 减少动态效果时直接换。
private struct CopyCheckIcon: View {
  let copied: Bool
  let size: CGFloat
  @Environment(\.viewerAccent) private var accent
  @Environment(\.accessibilityReduceMotion) private var reduced

  var body: some View {
    let quiet = reduced || Motion.keyboardInput
    ZStack {
      PhIcon("copy", size: size).opacity(copied ? 0 : 1).scaleEffect(copied && !quiet ? 0.8 : 1)
        .animation(quiet ? nil : Motion.quick, value: copied)
      CheckStroke().trim(from: 0, to: copied ? 1 : 0)
        .stroke(accent, style: StrokeStyle(lineWidth: size * 2 / 24, lineCap: .round, lineJoin: .round))
        .frame(width: size, height: size)
        .animation(quiet ? nil : copied ? .timingCurve(0.2, 0.7, 0.2, 1, duration: 0.2).delay(0.05) : Motion.quick, value: copied)
    }
    .frame(width: size, height: size)
  }

  private struct CheckStroke: Shape {
    func path(in rect: CGRect) -> Path {
      let u = rect.width / 24
      return Path { p in
        p.move(to: CGPoint(x: 5 * u, y: 12.5 * u)); p.addLine(to: CGPoint(x: 9.5 * u, y: 17 * u)); p.addLine(to: CGPoint(x: 19 * u, y: 7.5 * u))
      }
    }
  }
}
