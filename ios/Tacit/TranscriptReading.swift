import SwiftUI

private struct TranscriptAudioDeadline: View {
  @Environment(Phone.self) private var phone
  let talk: Conversation
  @State private var now = Date()
  @State private var saving = false

  var body: some View {
    let days = phone.book.days
    let item = talk.recordingExpiry(at: now, days: days, forTimeline: false)
    let hold = talk.recordingHold(at: now, days: days)
    let next = [item?.nextChange(at: now), hold?.originalEnd.addingTimeInterval(0.001),
                hold?.until.addingTimeInterval(0.001)].compactMap { $0 }.filter { $0 > now }.min()
    Group {
      if let hold, hold.applied {
        let date = hold.until.calendarLabel(month: .abbreviated) + " " + hold.until.clock
        let earlier = item.map { $0.deadline < hold.until } ?? false
        VStack(alignment: .leading, spacing: 0) {
          if let item, earlier {
            SwiftUI.Text(item.warning)
              .font(.footnote).foregroundStyle(item.isDue(at: now) ? Paper.warning : Paper.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
          SwiftUI.Text(earlier ? words("已延期的片段保留至 \(date)", "Extended clips kept until \(date)") :
                         words("原声已延至 \(date)", "Audio kept until \(date)"))
            .font(.footnote).foregroundStyle(!earlier && item?.isDue(at: now) == true ? Paper.warning : Paper.muted)
            .fixedSize(horizontal: false, vertical: true)
          if hold.canChange(at: now) { button(hold) }
        }
      } else if let item {
        VStack(alignment: .leading, spacing: 0) {
          SwiftUI.Text(talk.transcript.isEmpty ? item.earliest : item.warning)
            .font(.footnote).foregroundStyle(item.isDue(at: now) ? Paper.warning : Paper.muted)
            .fixedSize(horizontal: false, vertical: true)
          if let hold { button(hold) }
        }
      }
    }
    .task(id: [now, next]) {
      guard let next else { return }
      do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow))) }
      catch { return }
      now = Date()
    }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in now = Date() }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in now = Date() }
  }

  private func button(_ hold: RecordingHold) -> some View {
    Button {
      guard !saving else { return }
      saving = true
      Task {
        await phone.changeRecordingHold(hold)
        now = Date()
        saving = false
      }
    } label: {
      SwiftUI.Text(hold.applied ? words("撤销延期", "Undo extension") : words("再留 7 天", "Keep 7 more days"))
        .font(Paper.body).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        .frame(minHeight: 48).contentShape(Rectangle())
    }
    .accessibilityLabel(hold.applied ? words("撤销本场原声延期", "Undo this recording’s extension") :
                          words("这场未转写的原声再留 7 天", "Keep untranscribed audio in this recording for 7 more days"))
    .disabled(saving)
  }
}

struct TranscriptReading: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let talk: Conversation
  let target: UUID?
  let query: String
  let requestTranscription: () -> Void
  let requestRemoval: () -> Void
  private let transcript: [SpokenLine]
  private let paragraphs: [TranscriptParagraph]
  private let canSwitchView: Bool

  @State private var originals = false
  @State private var initialHighlight = true
  @State private var visibleSentences = Set<UUID>()
  @State private var headingHeight: CGFloat = 0
  @State private var headingVisible = true
  @State private var find = false
  @State private var localQuery = ""
  @State private var matchIndex = 0
  @State private var browsedDuringFind = false
  @State private var destination: Destination?
  @State private var expanded = Set<UUID>()
  @State private var editor: TranscriptEditorRequest?
  @State private var preview = false
  private var queue: TranscriptPlaybackQueue? { phone.playbackQueue }
  @State private var segmentOptions: SegmentOptions?
  @State private var segmentStart: SegmentStart?
  @FocusState private var finding: Bool

  private struct Destination: Identifiable {
    let id = UUID()
    let anchor: UUID
    var sources: Set<UUID> = []
    var alignment = UnitPoint(x: 0.5, y: 0.28)
  }

  init(talk: Conversation, target: UUID?, query: String, requestTranscription: @escaping () -> Void,
       requestRemoval: @escaping () -> Void) {
    self.talk = talk
    self.target = target
    self.query = query
    self.requestTranscription = requestTranscription
    self.requestRemoval = requestRemoval
    transcript = talk.transcript
    let rendered = talk.transcriptParagraphs(published: transcript)
    paragraphs = rendered
    // A one-to-one reading already contains the normalized text. Reusing
    // it avoids running the speech cleanup rules again on every sentence.
    let published = transcript
    canSwitchView = rendered.count != published.count || zip(published, rendered).contains { line, paragraph in
      line.textCorrection != nil || line.speakerCorrection != nil || paragraph.text != line.effectiveText
    }
  }

  private var needle: String {
    (find ? localQuery : (initialHighlight ? query : "")).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var searchSource: PageSource? {
    guard target != nil, !query.isEmpty, !headingVisible else { return nil }
    let watch = talk.watchRecording != nil
    return PageSource(name: watch ? "Apple Watch" : "iPhone", symbol: watch ? "applewatch" : "iphone",
                      date: talk.start.calendarLabel(month: .abbreviated, through: talk.end))
  }

  private var playable: [UUID] {
    if let queue { return queue.availableIDs(in: talk) }
    return transcript.isEmpty ? talk.watchMemoPlaybackIDs : transcript.compactMap { $0.canPlay ? $0.id : nil }
  }

  private func matchIDs(_ query: String) -> [UUID] {
    var matches: [UUID] = []
    talk.forEachMatch(in: transcript, query: query) { matches.append($0.id) }
    return matches
  }
  private var watchMemo: Bool { talk.watchRecording != nil && transcript.isEmpty }
  private var singleMemo: SpokenLine? {
    guard watchMemo, talk.lines.count == 1, let line = talk.lines.first, line.canPlay else { return nil }
    return line
  }
  private var needsConsent: Bool {
    watchMemo && !talk.admitted && !talk.awaitingText && !talk.lines.contains(where: \.failed) &&
      phone.book.canRequestTranscription(talk)
  }

  private func displayRows(originals: Bool) -> [TranscriptReadingRow] {
    let text = originals ? transcript.map(TranscriptReadingRow.original)
      : TranscriptReadingRow.rows(paragraphs, expanded: expanded)
    // Search and the switchable original transcript show published text
    // only. A single search result may have no switch back to reading.
    guard transcript.count < talk.lines.count, !find, singleMemo == nil, !originals || !canSwitchView else { return text }
    return TranscriptReadingRow.interleaving(text, audioIn: talk, originals: originals)
  }

  var body: some View {
    let summary = transcript.isEmpty ? nil : phone.intelligenceSummary(talk)
    let topInset: CGFloat = typeSize.isAccessibilitySize ? 8 : 20
    let gap: CGFloat = watchMemo ? 8 : (typeSize.isAccessibilitySize ? 12 : 20)
    let fromSearch = target != nil && !query.isEmpty
    let search = needle
    let showingOriginals = originals || !search.isEmpty
    let matches = matchIDs(search)
    let available = playable
    let current = find ? (matches.indices.contains(matchIndex) ? matches[matchIndex] : nil) : target
    ScrollViewReader { proxy in
      VStack(spacing: 0) {
        if find { findBar(matches, proxy: proxy) }
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: typeSize.isAccessibilitySize ? 4 : 12) {
              heading(summary: summary)
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height in
                  if fromSearch { headingHeight = height }
                }
              if talk.hasUnpublishedAudio || talk.awaitingText { transcriptionStatus }
              if talk.lines.contains(where: { $0.audioHold != nil || ($0.hasAudio && !$0.hasPublishedText(admitted: talk.admitted)) }) {
                TranscriptAudioDeadline(talk: talk)
              }
              if !find { LinkedMedia(target: MediaTarget(talk)) }
              if !transcript.isEmpty {
                ConversationIntelligence(talk: talk, summary: summary, finding: find) { ids in
                  guard let first = ids.first else { return }
                  originals = true
                  initialHighlight = false
                  destination = Destination(anchor: first, sources: Set(ids))
                }
                if !find { viewMode }
              }
            }
            let rows = displayRows(originals: showingOriginals)
            if showingOriginals {
              // Keep a native lazy item for every editable sentence. Search,
              // playback and range selection all navigate by these IDs.
              ForEach(rows) { row in
                readingRow(row, gap: gap, current: current).id(row.id)
              }
            } else {
              ForEach(readingRuns(rows, current: current)) { run in
                if run.inline, run.count > 1 {
                  passages(run, gap: gap, current: current)
                } else {
                  let row = run[0]
                  readingRow(row, gap: gap, current: current).id(row.id)
                }
              }
            }
            if let singleMemo {
              // The header already shows the time, duration and playback
              // control. Keep a private preview without duplicating its row.
              if singleMemo.matched, let text = singleMemo.effectiveText, !text.isEmpty {
                SwiftUI.Text(text).font(Paper.body).foregroundStyle(Paper.muted).lineSpacing(7)
                  .padding(.top, gap)
              }
            }
            if !find {
              Button {
                stop()
                requestRemoval()
              } label: {
                SwiftUI.Text(words("删除这场对话…", "Delete conversation…"))
                  .font(.footnote).foregroundStyle(Paper.warning).frame(minHeight: 48).contentShape(Rectangle())
              }.padding(.top, gap + (singleMemo == nil ? 16 : 36))
            }
          }
          // A sentence and a group of paragraphs have very different heights.
          // Give each mode its own lazy layout estimates. Reusing the sentence
          // cache eagerly builds hundreds of offscreen controls on a switch.
          .id(showingOriginals)
          .scrollTargetLayout(isEnabled: target != nil || find)
            .padding(.horizontal, 20).padding(.bottom, 20).padding(.top, topInset)
        }.scrollDismissesKeyboard(.interactively)
          .onScrollTargetVisibilityChange(idType: UUID.self, threshold: 0.98) { visible in
            if target != nil || find { visibleSentences = Set(visible) }
          }
          // A lazy heading may already be out of the hierarchy after a jump.
          // At large text sizes even a single row can exceed the viewport.
          .onScrollGeometryChange(for: Bool.self) { scroll in
            !fromSearch || scroll.contentOffset.y + scroll.contentInsets.top < topInset + headingHeight
          } action: { _, visible in headingVisible = visible }
          // Opening Find with the existing search term leaves the match list
          // unchanged. Its selected line can end up behind the keyboard.
          .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height } action: { old, height in
            guard find, finding, !browsedDuringFind, height < old, let current else { return }
            revealFindMatch(current, proxy: proxy)
          }
          .onScrollPhaseChange { _, phase in
            guard phase == .interacting else { return }
            destination = nil
            if find { browsedDuringFind = true }
          }
      }
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if let id = phone.selectedClip, let line = talk.lines.first(where: { $0.id == id }),
           !(line.isQuietReply && talk.lines.count == 1 && transcript.isEmpty) {
          playbackBar(line, matches: matches)
            .task {
              // Uncover a manually tapped row just once as the bar takes
              // space. No anchor means minimum movement, not recentering.
              guard queue == nil, singleMemo == nil else { return }
              await Task.yield()
              guard !Task.isCancelled, phone.selectedClip == id else { return }
              proxy.scrollTo(id)
            }
        }
      }
      .task(id: destination?.id) {
        guard let jump = destination else { return }
        await Task.yield()
        guard !Task.isCancelled, destination?.id == jump.id else { return }
        withAnimation(reduceMotion || jump.sources.isEmpty ? nil : PaperMotion.unfold) {
          proxy.scrollTo(jump.anchor, anchor: jump.alignment)
        }
        if !jump.sources.isEmpty { try? await Task.sleep(for: .milliseconds(1500)) }
        guard !Task.isCancelled, destination?.id == jump.id else { return }
        withAnimation(reduceMotion || jump.sources.isEmpty ? nil : .easeOut(duration: 0.18)) { destination = nil }
      }
      .task(id: target) {
        if let target, transcript.contains(where: { $0.id == target }) {
          if needle.isEmpty { originals = true }
          await Task.yield()
          guard !Task.isCancelled else { return }
          // Preserve the heading for a visible hit. Leave reading context
          // around an offscreen hit instead of placing it against the edge.
          if !visibleSentences.contains(target) { proxy.scrollTo(target, anchor: .center) }
        }
      }
      .onChange(of: matches) { _, ids in
        if find {
          matchIndex = 0
          browsedDuringFind = false
          if let first = ids.first { revealFindMatch(first, proxy: proxy) }
        }
      }
    }
    .page(words("对话", "Conversation"), source: searchSource) {
      if !transcript.isEmpty { actions(current: current, canPlayContinuously: available.count > 1) }
    }
    .sheet(item: $segmentStart) { selection in SegmentDeleteSheet(talk: talk.id, selection: selection) }
    .task(id: phone.book.revision) {
      segmentOptions = nil
      guard let library = phone.library else { return }
      let options = try? await library.segmentOptions(talk: talk.id)
      if !Task.isCancelled { segmentOptions = options }
    }
    .sheet(item: $editor) { request in TranscriptEditor(talkID: talk.id, request: request) }
    .sheet(isPresented: $preview) { TranscriptShareSheet(talkID: talk.id, summary: summary?.summary) }
    .onChange(of: phone.book.revision) { _, _ in destination = nil }
    .onChange(of: available) { _, ids in
      if let current = queue?.current, !ids.contains(current) { stop() }
    }
    .onChange(of: talk.lines.compactMap { $0.canPlay ? $0.id : nil }) { _, allowed in
      if let current = phone.selectedClip, !allowed.contains(current) { stop() }
    }
    .onChange(of: phone.error) { _, error in if error != nil && queue != nil { stop() } }
    .onDisappear {
      if let selected = phone.selectedClip, talk.lines.contains(where: { $0.id == selected }) { stop() }
    }
  }

  private func audioLength(_ seconds: TimeInterval) -> String {
    guard seconds >= 1 else { return words("不到 1 秒", "less than 1 sec") }
    // A 19.8-second memo should never read “20 seconds” next to “Under 20 seconds”.
    return Duration.seconds(seconds.rounded(.down)).formatted(
      .units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
  }

  private func heading(summary: IntelligenceSummary?) -> some View {
    let title = (talk.activityDescription.flatMap { $0.isEmpty ? nil : $0 }) ?? summary?.title
    return VStack(alignment: .leading, spacing: 8) {
      if let title, !title.isEmpty {
        SwiftUI.Text(title).font(Paper.title).foregroundStyle(Paper.ink).lineSpacing(4)
          .accessibilityAddTraits(.isHeader)
      } else if transcript.isEmpty {
        SwiftUI.Text(words("未转写录音", "Untranscribed recording"))
          .font(Paper.title).foregroundStyle(Paper.ink).accessibilityAddTraits(.isHeader)
      }
      let duration = talk.lines.reduce(0) { $0 + $1.duration }
      let length = audioLength(duration)
      let headlineClock = !transcript.isEmpty && (title ?? "").isEmpty
      TimelineByline(start: talk.start, end: talk.end, showsDate: !headlineClock, prominent: headlineClock) {
        source(length: length)
      }
      if talk.excludedFromSummary == true {
        SwiftUI.Text(words("已撤下，不再参与整理", "Removed from summaries"))
          .font(.footnote).foregroundStyle(Paper.muted)
      }
      if let watch = talk.watchRecording, watchMemo || watch.interrupted {
        WatchTranscriptionNote(interrupted: watch.interrupted, needsConsent: needsConsent,
                               short: duration < 20, awaitingTranscript: watchMemo)
      }
    }
  }

  private func source(length: String) -> some View {
    let watch = talk.watchRecording != nil
    let device = HStack(spacing: 6) {
      if talk.isPrivate == true {
        Image(systemName: "lock.fill").accessibilityLabel(words("私密", "Private"))
      }
      Image(systemName: watch ? "applewatch" : "iphone").accessibilityHidden(true)
      SwiftUI.Text(watch ? "Apple Watch" : "iPhone")
    }
    let duration = SwiftUI.Text(talk.lines.count == 1 && talk.lines[0].isQuietReply ? length :
      watch ? words("录音共 \(length)", "\(length) of audio") :
      words("语音共 \(length)", "\(length) of speech"))
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 4) {
        device
        SwiftUI.Text("·").accessibilityHidden(true)
        duration
      }.fixedSize()
      VStack(alignment: .leading, spacing: 4) { device; duration }
    }
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder private var transcriptionStatus: some View {
    if watchMemo {
      if talk.awaitingText && (phone.speechSetup == .waiting || phone.speechSetup == .preparing) {
        SpeechSetupNote(awaitingText: true)
      } else if !needsConsent || talk.pendingWatchAudio {
        SwiftUI.Text(talk.transcriptionReason(confirmed: phone.book.confirmed))
          .font(Paper.body).foregroundStyle(Paper.muted).fixedSize(horizontal: false, vertical: true)
      }
      let actions = typeSize >= .xxLarge
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        : AnyLayout(HStackLayout(spacing: 24))
      actions {
        if singleMemo != nil || playable.count > 1 {
          memoPlayback
        }
        if phone.book.canRequestTranscription(talk) { transcribeButton }
      }.font(Paper.body)
    } else {
      phoneTranscriptionStatus
    }
  }

  private var memoPlayback: some View {
    let active = queue != nil
    let loading = phone.loadingClip != nil
    let label = singleMemo == nil ? words("连续回听", "Play all") : words("回听", "Play")
    // Hold the width as playback starts. The persistent player owns Stop.
    return ZStack(alignment: .leading) {
      Button {
        // Even one unanalysed clip may become several before the tap arrives.
        phone.playContinuously(talk)
      } label: {
        Label(label, systemImage: "play.circle.fill").frame(minHeight: 48).contentShape(Rectangle())
      }
      .opacity(active ? 0 : 1).disabled(active).accessibilityHidden(active)
      .accessibilityHint(phone.status == .recording ?
        words("回听时会暂停录音", "Recording pauses during playback") : "")
      Label(loading ? words("读取中", "Loading") : words("回听中", "Playing"),
            systemImage: loading ? "ellipsis.circle" : "waveform")
        .foregroundStyle(Paper.muted).opacity(active ? 1 : 0)
        .allowsHitTesting(false).accessibilityHidden(true)
    }
  }

  private var transcribeButton: some View {
    Button {
      stop()
      requestTranscription()
    } label: {
      SwiftUI.Text(transcript.isEmpty ? words("补转写", "Transcribe") : words("补转剩余录音", "Transcribe remaining audio"))
        .fixedSize(horizontal: false, vertical: true).frame(minHeight: 48).contentShape(Rectangle())
    }
  }

  @ViewBuilder private var phoneTranscriptionStatus: some View {
    if talk.awaitingText && (phone.speechSetup == .waiting || phone.speechSetup == .preparing) {
      SpeechSetupNote(awaitingText: true)
    } else {
      let layout = typeSize >= .xxLarge
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        : AnyLayout(HStackLayout(spacing: 12))
      layout {
        SwiftUI.Text(talk.transcriptionReason(confirmed: phone.book.confirmed)).foregroundStyle(Paper.muted)
          .fixedSize(horizontal: false, vertical: true)
        if phone.book.canRequestTranscription(talk) {
          if typeSize < .xxLarge { Spacer(minLength: 0) }
          transcribeButton
        }
      }.font(Paper.body)
    }
  }

  private func playbackBar(_ line: SpokenLine, matches: [UUID]) -> some View {
    let clock = talk.sentenceTime(line)
    let loading = phone.loadingClip == line.id
    let paused = phone.enabled && phone.status == .listening
    let state = loading ? words("正在读取原声", "Loading audio") :
      paused ? words("正在回听，录音暂停", "Playing · Recording paused") : words("正在回听", "Playing")
    let position = queue.map { $0.ids.count > 1 ? "  ·  \($0.position)/\($0.ids.count)" : "" } ?? ""
    func label(_ time: String, _ status: String) -> some View {
      VStack(alignment: .leading, spacing: 2) {
        SwiftUI.Text(time + position)
          .font(.system(.body, design: .rounded, weight: .semibold).monospacedDigit()).foregroundStyle(Paper.ink)
        SwiftUI.Text(status).font(.footnote).foregroundStyle(Paper.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    let readout = HStack(spacing: 10) {
      Image(systemName: singleMemo == nil ? "scope" : "waveform")
        .font(.title3).foregroundStyle(Paper.ink).accessibilityHidden(true)
      if let date = talk.sentenceDate(line) {
        let shortState = loading ? words("读取中", "Loading") : paused ? state : words("回听中", "Playing")
        ViewThatFits(in: .horizontal) {
          label(clock, state).fixedSize(horizontal: true, vertical: false)
          label(line.start.sentenceClock, date + words(" ", " · ") + shortState)
        }
      } else { label(clock, state) }
    }
    .multilineTextAlignment(.leading)
    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityLabel(state + " " + clock + position)
    return HStack(spacing: 8) {
      if singleMemo != nil {
        readout
      } else {
        Button {
          // Never follow the playhead automatically. A reader may be editing,
          // searching, or looking ahead in a different paragraph.
          if find, !needle.isEmpty {
            // A deliberate jump to another match changes the active result.
            // A jump outside the results is browsing: closing Find should
            // leave the reader there instead of returning to the old hit.
            if let index = matches.firstIndex(of: line.id) {
              matchIndex = index
              browsedDuringFind = false
            } else { browsedDuringFind = true }
          }
          switch TranscriptPlaybackLocation(line, admitted: talk.admitted, paragraphs: paragraphs,
                                            originals: originals || !needle.isEmpty, expanded: expanded) {
          case .reading(let anchor):
            destination = Destination(anchor: anchor)
          case .first:
            destination = Destination(anchor: line.id, alignment: .top)
          case .original:
            if needle.isEmpty { originals = true }
            destination = Destination(anchor: line.id)
          case .audio:
            if find { closeFind(at: nil) }
            if canSwitchView || line.effectiveText?.isEmpty == false {
              originals = false
              initialHighlight = false
            }
            destination = Destination(anchor: line.id)
          }
        } label: { readout }
        .accessibilityHint(watchMemo ?
          words("定位到这段录音", "Go to this clip") : words("定位到这一句", "Go to this sentence"))
      }
      Button { stop() } label: {
        Image(systemName: "stop.circle.fill").font(.system(size: 34))
          .foregroundStyle(Paper.accent).frame(width: 48, height: 48).contentShape(Rectangle())
          .accessibilityLabel(loading ? words("取消回听", "Cancel playback") : words("停止回听", "Stop playback"))
      }
    }
    .padding(.leading, 20).padding(.trailing, 8).padding(.vertical, 6)
    .background(Paper.canvas)
    // Reserve the fade in the inset, so a revealed sentence sits above it.
    .padding(.top, 16)
    .overlay(alignment: .top) {
      LinearGradient(colors: [Paper.canvas.opacity(0), Paper.canvas], startPoint: .top, endPoint: .bottom)
        .frame(height: 16).allowsHitTesting(false).accessibilityHidden(true)
    }
  }

  @ViewBuilder
  private var viewMode: some View {
    if canSwitchView {
      TranscriptChoice(original: Binding(
        get: { originals || !needle.isEmpty },
        set: { value in
          // A manual mode change supersedes an earlier jump. Switching modes
          // to reveal the playhead must keep the jump that requested it.
          destination = nil
          initialHighlight = false
          originals = value
        }
      ))
    }
  }

  private func actions(current: UUID?, canPlayContinuously: Bool) -> some View {
    HStack(spacing: 0) {
      if canPlayContinuously || queue != nil {
        Button {
          phone.playContinuously(talk)
        } label: {
          ActionIcon(name: "play.circle.fill", label: words("连续回听", "Play continuously"))
            .foregroundStyle(Paper.ink)
        }
        .opacity(queue == nil ? 1 : 0)
        .disabled(queue != nil).accessibilityHidden(queue != nil)
      }
      Button {
        if find { closeFind(at: current) }
        else {
          destination = nil
          browsedDuringFind = false
          matchIndex = 0
          localQuery = needle
          find = true
          finding = true
        }
      } label: {
        ActionIcon(name: "magnifyingglass", label: words("在这场对话中查找", "Find in conversation"))
      }
      Button {
        stop()
        preview = true
      } label: {
        ActionIcon(name: "square.and.arrow.up", label: words("复制或分享", "Copy or share"))
      }
    }
  }

  private func findBar(_ matches: [UUID], proxy: ScrollViewProxy) -> some View {
    let stacked = typeSize >= .xxLarge || matches.count >= 1_000
    let layout = stacked
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
      : AnyLayout(HStackLayout(spacing: 0))
    return layout {
      PreferenceInput(words("查找", "Find"), text: $localQuery)
        .accessibilityLabel(words("在这场对话中查找", "Find in conversation"))
        .frame(minHeight: 48).padding(.top, stacked ? 8 : 0)
        .focused($finding).autocorrectionDisabled().textInputAutocapitalization(.never).submitLabel(.search)
        .onSubmit {
          finding = false
          browsedDuringFind = false
          if matches.indices.contains(matchIndex) { revealFindMatch(matches[matchIndex], proxy: proxy) }
        }.padding(.leading, 12)
      HStack(spacing: 0) {
        if !needle.isEmpty {
          let index = matches.indices.contains(matchIndex) ? matchIndex + 1 : 0
          SwiftUI.Text("\(index)/\(matches.count)").font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
            .lineLimit(1).minimumScaleFactor(0.7).dynamicTypeSize(...DynamicTypeSize.accessibility2)
            .accessibilityLabel(words("第 \(index) 处，共 \(matches.count) 处", "Match \(index) of \(matches.count)"))
          if stacked { Spacer(minLength: 0) }
          findButton(-1, matches: matches, proxy: proxy)
          findButton(1, matches: matches, proxy: proxy)
        } else if stacked { Spacer() }
        Button { closeFind(at: matches.indices.contains(matchIndex) ? matches[matchIndex] : nil) } label: {
          ActionIcon(name: "xmark", label: words("关闭查找", "Close find"))
        }
      }
      .padding(.leading, stacked ? 12 : 4).layoutPriority(1)
    }.background(Paper.ink.opacity(0.06), in: RoundedRectangle(cornerRadius: 14))
      .padding(.top, 8).padding(.horizontal, 20)
  }

  private func revealFindMatch(_ hit: UUID, proxy: ScrollViewProxy) {
    // Centering the first line can cut the title in half at large text sizes
    // when the keyboard opens. Only scroll as far as is needed to reveal it.
    proxy.scrollTo(hit, anchor: hit == transcript.first?.id ? nil : .center)
  }

  private func closeFind(at hit: UUID?) {
    if !originals && !needle.isEmpty {
      if !browsedDuringFind, let hit,
         let anchor = TranscriptReadingRow.anchor(for: hit, in: paragraphs, expanded: expanded) {
        destination = Destination(anchor: anchor)
      } else if browsedDuringFind || hit != nil {
        // Browsing, or a filler omitted by the reading view. Keep this layout
        // instead of pulling the reader back or hiding the sentence.
        originals = true
      }
    }
    find = false
    finding = false
    initialHighlight = false
  }

  private func findButton(_ direction: Int, matches: [UUID], proxy: ScrollViewProxy) -> some View {
    Button {
      guard !matches.isEmpty else { return }
      browsedDuringFind = false
      let index = (matchIndex + direction + matches.count) % matches.count
      let hit = matches[index]
      matchIndex = index
      // Keep the text still between visible matches. Animating across a long
      // lazy stack can leave the counter at the first item and the view at the last.
      if !visibleSentences.contains(hit) { revealFindMatch(hit, proxy: proxy) }
    } label: {
      ActionIcon(name: direction < 0 ? "chevron.up" : "chevron.down",
                 label: direction < 0 ? words("上一处", "Previous match") : words("下一处", "Next match"))
    }.disabled(matches.count < 2)
  }

  // Playback, edits, disclosures and jumps need independent scroll targets.
  private func readingRuns(_ rows: [TranscriptReadingRow], current: UUID?) -> [ReaderRun<TranscriptReadingRow>] {
    // Read the same SwiftUI properties once per pass, not for every sentence.
    let compact = typeSize <= .large
    let selected = phone.selectedClip
    let destination = self.destination
    let expanded = self.expanded
    return ReaderRun.split(rows) { row in
      guard compact, case .paragraph(let paragraph) = row, current != paragraph.id,
            destination?.anchor != paragraph.id, destination?.sources.contains(paragraph.id) != true,
            !expanded.contains(paragraph.id) else { return false }
      return !paragraph.lines.contains {
        $0.textCorrection != nil || $0.speakerCorrection != nil || $0.id == selected
      }
    }
  }

  private func passages(_ rows: ReaderRun<TranscriptReadingRow>, gap: CGFloat, current: UUID?) -> some View {
    let models = rows.compactMap { $0.readerRow(gap: gap) }
    return MobileReader(rows: models, leadingRun: rows.first?.id == paragraphs.first?.id) { index, height in
      let row = rows[index]
      let words = max(0, height - (models[index].top ?? 0) - 4)
      readingRow(row, gap: gap, current: current, wordsHeight: words).id(row.id)
    } fallback: {
      LazyVStack(spacing: 0) {
        ForEach(rows) { row in readingRow(row, gap: gap, current: current).id(row.id) }
      }
    }
  }

  @ViewBuilder
  private func readingRow(_ row: TranscriptReadingRow, gap: CGFloat, current: UUID?, wordsHeight: CGFloat? = nil) -> some View {
    switch row {
    case .original(let line):
      sentence(line, selected: current == line.id).padding(.top, gap)
    case .audio(let line):
      pendingLine(line).padding(.top, gap)
    case .paragraph(let paragraph):
      paragraphRow(paragraph, wordsHeight: wordsHeight).padding(.top, gap)
    case .continuation(let line):
      sentence(line, selected: false, byline: .clock)
        .padding(.top, 4).transition(.identity)
    }
  }

  @ViewBuilder
  private func paragraphRow(_ paragraph: TranscriptParagraph, wordsHeight: CGFloat?) -> some View {
    let first = paragraph.lines[0]
    if paragraph.lines.count == 1 {
      sentence(first, selected: false, readingText: paragraph.text, wordsHeight: wordsHeight)
    } else {
      let open = expanded.contains(paragraph.id)
      let layout = typeSize.isAccessibilitySize
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        : AnyLayout(HStackLayout(spacing: 8))
      VStack(alignment: .leading, spacing: 0) {
        layout {
          TranscriptByline(label: talk.speakerLabel(paragraph.speaker), clock: first.start.sentenceClock,
                           isMe: paragraph.speaker == .me, query: needle, date: talk.sentenceDate(first))
          if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
          Button {
            if open, queue == nil, paragraph.lines.contains(where: { $0.id == phone.selectedClip }) { stop() }
            withAnimation(reduceMotion ? nil : PaperMotion.unfold) {
              if open { expanded.remove(paragraph.id) } else { expanded.insert(paragraph.id) }
            }
          } label: {
            let listen = paragraph.lines.contains(where: \.canPlay)
            HStack(spacing: 7) {
              Image(systemName: "chevron.down").font(.caption.weight(.semibold))
                .rotationEffect(.degrees(open ? -180 : 0))
              SwiftUI.Text(open ? words("收起", "Collapse") : (listen ? words("逐句听", "Play by sentence") : words("查看原句", "View sentences")))
                .contentTransition(.identity)
            }.font(.footnote.weight(.medium)).frame(minHeight: TranscriptReadingRow.controlHeight).contentShape(Rectangle())
          }
          if open, first.canPlay {
            PlayButton(id: first.id, at: talk.sentenceTime(first))
              .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
          }
        }
        if open {
          // The first sentence keeps its speaker and clock above it as the turn unfolds.
          sentence(first, selected: false, byline: .alreadyShown).transition(.identity)
        } else {
          if let wordsHeight {
            ReaderTextTarget(text: paragraph.text, height: wordsHeight).padding(.vertical, 4)
          } else {
            // Each sentence retains its own playback mark, even in a merged turn.
            SwiftUI.Text(readingText(paragraph)).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
              .padding(.vertical, 4).transition(.identity)
          }
        }
      }
      .padding(.horizontal, 9).clipped().padding(.horizontal, -9)
      .contextMenu {
        if talk.canEditTranscript(first), paragraph.speaker.participant != nil {
          Button(words("这是谁…", "Name this speaker…")) { openEditor(.name(first, paragraph.speaker)) }
        }
      } preview: {
        ReaderMenuPreview(text: paragraph.text)
      }
    }
  }

  private func readingText(_ paragraph: TranscriptParagraph) -> AttributedString {
    var result = AttributedString(paragraph.text)
    guard let id = phone.playing, paragraph.lines.contains(where: { $0.id == id }) else { return result }
    var start = paragraph.text.startIndex
    for line in paragraph.lines {
      guard let range = paragraph.text.range(of: talk.readingText(for: line), options: .literal,
                       range: start..<paragraph.text.endIndex) else { continue }
      if line.id == id, let mark = Range(range, in: result) {
        result[mark].backgroundColor = Paper.playback
        break
      }
      start = range.upperBound
    }
    return result
  }

  private func sentence(_ line: SpokenLine, selected: Bool, readingText: String? = nil, byline: TranscriptSentence.Byline = .speaker,
                        wordsHeight: CGFloat? = nil) -> some View {
    TranscriptSentence(talk: talk, line: line, query: needle, selected: selected,
                       cited: destination?.sources.contains(line.id) == true, readingText: readingText, byline: byline,
                       edit: openEditor,
                       selectSegment: segmentAction(line), wordsHeight: wordsHeight)
  }

  private func segmentAction(_ line: SpokenLine) -> (() -> Void)? {
    guard let options = segmentOptions, options.rows.contains(where: { $0.id == line.id }) else { return nil }
    return {
      stop()
      finding = false
      segmentStart = SegmentStart(id: line.id, options: options)
    }
  }

  private func pendingLine(_ line: SpokenLine) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 12) {
        if line.isQuietReply || (talk.watchRecording != nil && talk.originalSpeaker(for: line) == .other) {
          // Unanalysed audio and retained pauses have no identified speaker.
          audioByline(line)
        } else {
          byline(line, speaker: talk.originalSpeaker(for: line))
        }
        Spacer()
        if line.canPlay { PlayButton(id: line.id, at: talk.sentenceTime(line), inPlayer: watchMemo) }
      }
      if line.matched, let text = line.effectiveText, !text.isEmpty {
        SwiftUI.Text(text).font(Paper.body).foregroundStyle(Paper.muted).lineSpacing(7)
      }
    }
    .background {
      if phone.playing == line.id {
        RoundedRectangle(cornerRadius: 9).fill(Paper.playback).padding(.horizontal, -8)
      }
    }
  }

  @ViewBuilder private func audioByline(_ line: SpokenLine) -> some View {
    let clock = SwiftUI.Text(talk.sentenceTime(line)).monospacedDigit().foregroundStyle(Paper.ink)
    if line.isQuietReply && talk.lines.count == 1 {
      // The heading already includes the length of this one recording.
      clock.font(Paper.body)
    } else {
      let duration = SwiftUI.Text(audioLength(line.duration)).foregroundStyle(Paper.muted)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 12) { clock; duration }.fixedSize()
        VStack(alignment: .leading, spacing: 4) { clock; duration }
      }.font(Paper.body)
    }
  }

  private func byline(_ line: SpokenLine, speaker: TranscriptSpeaker) -> some View {
    let onlyAudio = talk.watchRecording != nil && line.canPlay && !transcript.isEmpty &&
      !(line.matched && line.effectiveText?.isEmpty == false)
    let length = audioLength(line.duration)
    let clock = line.start.sentenceClock
    return TranscriptByline(label: talk.speakerLabel(speaker),
                            clock: onlyAudio ? clock + words(" · 原声 \(length)", " · \(length) of audio") : clock,
                            isMe: speaker == .me, query: needle, date: talk.sentenceDate(line))
  }

  private func openEditor(_ request: TranscriptEditorRequest) {
    stop()
    finding = false
    editor = request
  }

  private func stop() {
    phone.stopPlayback()
  }
}

/// A lazy stack can locate a distant row by ID before it builds the row.
/// IDs nested inside an offscreen paragraph are invisible to scrollTo.
enum TranscriptReadingRow: Identifiable {
  case paragraph(TranscriptParagraph)
  case continuation(SpokenLine)
  case original(SpokenLine)
  case audio(SpokenLine)

  var id: UUID {
    switch self {
    case .paragraph(let turn): turn.id
    case .continuation(let line), .original(let line), .audio(let line): line.id
    }
  }

  // The byline fills the play/disclosure button's full hit area (including
  // the space around its visible glyph). A plain clock needs less room.
  static let controlHeight: CGFloat = 48
  static let clockHeight: CGFloat = 32

  func readerRow(gap: CGFloat) -> ReaderRow? {
    guard case .paragraph(let turn) = self else { return nil }
    let control = turn.lines.count > 1 || turn.lines.first?.canPlay == true
    let byline = control ? Self.controlHeight : Self.clockHeight
    return ReaderRow(kind: "passage", text: turn.text, top: gap + byline + 4, bottom: 4)
  }

  static func rows(_ paragraphs: [TranscriptParagraph], expanded: Set<UUID>) -> [Self] {
    if expanded.isEmpty { return paragraphs.map(Self.paragraph) }
    var rows = [Self]()
    rows.reserveCapacity(paragraphs.count)
    for turn in paragraphs {
      rows.append(.paragraph(turn))
      if expanded.contains(turn.id) {
        rows.append(contentsOf: turn.lines.dropFirst().map(Self.continuation))
      }
    }
    return rows
  }

  // Use capture order, not the displayed wall clock. Collapsed sentences
  // and fillers have no row, and must not turn into untranscribed clips.
  static func interleaving(_ text: [Self], audioIn talk: Conversation, originals: Bool) -> [Self] {
    var rows: [Self] = []
    var next = text.startIndex
    for line in talk.lines {
      if next < text.endIndex && text[next].id == line.id {
        rows.append(text[next])
        next += 1
      } else if !line.hasPublishedText(admitted: talk.admitted),
                !originals || (line.canPlay && line.effectiveText?.isEmpty != false) {
        rows.append(.audio(line))
      }
    }
    return rows
  }

  static func anchor(for id: UUID, in paragraphs: [TranscriptParagraph], expanded: Set<UUID>) -> UUID? {
    guard let turn = paragraphs.first(where: { $0.lines.contains { $0.id == id } }) else { return nil }
    return expanded.contains(turn.id) ? id : turn.id
  }
}

/// A filler omitted from the readable text still has a transcript row.
/// A clip without published text has its play button in the reading view.
enum TranscriptPlaybackLocation: Equatable {
  case original, audio, first, reading(UUID)

  init(_ line: SpokenLine, admitted: Bool, paragraphs: [TranscriptParagraph],
       originals: Bool, expanded: Set<UUID>) {
    guard line.hasPublishedText(admitted: admitted) else { self = .audio; return }
    guard !originals, let anchor = TranscriptReadingRow.anchor(for: line.id, in: paragraphs, expanded: expanded)
    else { self = .original; return }
    self = expanded.contains(anchor) ? .first : .reading(anchor)
  }
}

struct TranscriptPlaybackQueue {
  let ids: [UUID]
  let originalMemo: Bool
  private var index = 0
  var current: UUID? { ids.indices.contains(index) ? ids[index] : nil }
  var isFinished: Bool { current == nil }
  var position: Int { min(index + 1, ids.count) }

  init(ids: [UUID], originalMemo: Bool = false) {
    self.ids = ids
    self.originalMemo = originalMemo
  }

  // Text may arrive during playback. Keep the original listening scope
  // while the same audio is intact. A cut or a redaction ends the queue.
  func availableIDs(in talk: Conversation) -> [UUID] {
    guard originalMemo else { return talk.continuousPlaybackIDs }
    return talk.watchMemoPlaybackIDs == ids ? ids : []
  }

  mutating func advance(after id: UUID, available: [UUID]) -> UUID? {
    guard current == id else { return nil }
    repeat { index += 1 } while current.map({ !available.contains($0) }) == true
    return current
  }
}

struct TranscriptChoice: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  @Binding var original: Bool
  var scope: String? = nil

  var body: some View {
    let title = scope == nil ? words("对话视图", "Conversation view") : words("分享范围", "Share scope")
    let second = scope == nil ? words("转写原文", "Transcript") : words("整场对话", "Whole conversation")
    let picker = Picker(title, selection: $original) {
      SwiftUI.Text(scope ?? words("对话", "Conversation")).tag(false)
      SwiftUI.Text(second).tag(true)
    }
    if typeSize >= .xxLarge {
      picker.pickerStyle(.menu).labelsHidden().frame(minHeight: 48)
    } else {
      picker.pickerStyle(.segmented)
    }
  }
}

struct TranscriptByline: View {
  let label: String
  let clock: String?
  let isMe: Bool
  let query: String
  var current = false
  var date: String?

  var body: some View {
    Group {
      if let clock {
        let time = timestamp((date.map { $0 + " " } ?? "") + clock)
        ViewThatFits(in: .horizontal) {
          HStack(alignment: .firstTextBaseline, spacing: 8) { name; time }.fixedSize(horizontal: true, vertical: false)
          if let date {
            VStack(alignment: .leading, spacing: 4) {
              HStack(alignment: .firstTextBaseline, spacing: 8) { name; timestamp(date) }
              timestamp(clock)
            }.fixedSize(horizontal: true, vertical: false)
          }
          VStack(alignment: .leading, spacing: 4) {
            name
            if let date { timestamp(date) }
            ViewThatFits(in: .horizontal) {
              timestamp(clock).fixedSize()
              timestamp(clock).fontWidth(.condensed).allowsTightening(true)
            }
          }
        }
      } else { name }
    }.font(.subheadline.weight(.semibold))
  }

  private func timestamp(_ value: String) -> some View {
    SwiftUI.Text(value).font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
  }

  @ViewBuilder private var name: some View {
    if query.isEmpty || label.range(of: query, options: [.literal, .caseInsensitive]) == nil {
      SwiftUI.Text(label).foregroundStyle(isMe ? Paper.accent : Paper.ink)
    } else {
      SwiftUI.Text(MatchedText.highlighted(label, query: query, current: current)).foregroundStyle(Paper.ink)
    }
  }
}

private struct TranscriptSentence: View {
  @Environment(Phone.self) private var phone
  let talk: Conversation
  let line: SpokenLine
  let query: String
  let selected: Bool
  let cited: Bool
  let readingText: String?
  enum Byline { case speaker, alreadyShown, clock }
  let byline: Byline
  let edit: (TranscriptEditorRequest) -> Void
  let selectSegment: (() -> Void)?
  var wordsHeight: CGFloat?
  @State private var before = false

  var body: some View {
    let speaker = talk.effectiveSpeaker(for: line)
    let corrected = line.textCorrection != nil || line.speakerCorrection != nil
    VStack(alignment: .leading, spacing: 0) {
      if byline != .alreadyShown {
        let clock = talk.sentenceTime(line)
        HStack(spacing: 12) {
          if byline == .clock || (line.isQuietReply && speaker == .other && line.speakerCorrection == nil) {
            SwiftUI.Text(clock).font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
              .accessibilityLabel("\(talk.speakerLabel(speaker, for: line)) \(clock)")
          } else {
            TranscriptByline(label: talk.speakerLabel(speaker), clock: line.start.sentenceClock, isMe: speaker == .me,
                             query: query, current: selected, date: talk.sentenceDate(line))
          }
          Spacer(minLength: 0)
          if line.canPlay { PlayButton(id: line.id, at: clock) }
        }.frame(minHeight: line.canPlay ? TranscriptReadingRow.controlHeight : TranscriptReadingRow.clockHeight)
      }
      Group {
        if let wordsHeight {
          ReaderTextTarget(text: readingText ?? line.effectiveText ?? "", height: wordsHeight)
        } else {
          MatchedText(value: readingText ?? line.effectiveText ?? "", query: query, current: selected)
        }
      }
        .padding(.vertical, 4).frame(maxWidth: .infinity, alignment: .leading)
        .background {
          RoundedRectangle(cornerRadius: 9, style: .continuous)
            .fill(cited ? Paper.searchMark : (phone.playing == line.id ? Paper.playback : Color.clear))
            .padding(.horizontal, -8).padding(.vertical, -2)
        }
        .accessibilityAddTraits((selected && !query.isEmpty) || cited ? .isSelected : [])
        .accessibilityValue(SwiftUI.Text(words("正在回听", "Playing")), isEnabled: phone.playing == line.id)
        .contextMenu { lineActions(speaker) } preview: {
          ReaderMenuPreview(text: readingText ?? line.effectiveText ?? "")
        }
      if corrected {
        DisclosureGroup(words("已修正 · 查看原句", "Corrected · View original"), isExpanded: $before) {
          VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text(talk.speakerLabel(talk.originalSpeaker(for: line), for: line))
              .font(.footnote).foregroundStyle(Paper.muted)
            SwiftUI.Text(line.originalText ?? "").font(Paper.body).textSelection(.enabled)
          }.frame(maxWidth: .infinity, alignment: .leading)
        }.foregroundStyle(Paper.accent).font(.footnote)
      }
    }
  }

  @ViewBuilder
  private func lineActions(_ speaker: TranscriptSpeaker) -> some View {
    Button(words("复制这句", "Copy sentence")) {
      Task { await copyLine() }
    }
    if talk.canEditTranscript(line) {
      Button(words("改这句…", "Edit sentence…")) { edit(.text(line)) }
      if !talk.speakerChoices(for: line).isEmpty || line.speakerCorrection != nil {
        Button(words("改说话人…", "Change speaker…")) { edit(.speaker(line)) }
      }
      if speaker.participant != nil {
        Button(words("这是谁…", "Name this speaker…")) { edit(.name(line, speaker)) }
      }
      if line.textCorrection != nil {
        Button(words("恢复原文…", "Restore original wording…")) { edit(.restoreText(line)) }
      }
    }
    if let selectSegment {
      Button(role: .destructive, action: selectSegment) {
        SwiftUI.Text(words("从这句开始删除…", "Delete starting here…"))
      }
    }
  }

  private func copyLine() async {
    guard let library = phone.library,
          let text = await library.currentTranscriptText(talk: talk.id, line: line.id),
          TranscriptLineVersion.exact(text, line.effectiveText) else {
      phone.report(LocalError.changed)
      await phone.refresh()
      return
    }
    copyTranscript(text)
  }
}

private struct ReaderTextTarget: View {
  let text: String
  let height: CGFloat
  var body: some View {
    Color.clear.frame(maxWidth: .infinity).frame(height: height).contentShape(Rectangle())
      .accessibilityElement(children: .ignore).accessibilityLabel(text).accessibilityAddTraits(.isStaticText)
  }
}
