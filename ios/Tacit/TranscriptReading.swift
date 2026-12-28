import AVFoundation
import SwiftUI

struct TranscriptReading: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.scenePhase) private var phase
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
  @State private var find = false
  @State private var localQuery = ""
  @State private var matchIndex = 0
  @State private var browsedDuringFind = false
  @State private var destination: Destination?
  @State private var expanded = Set<UUID>()
  @State private var editor: TranscriptEditorRequest?
  @State private var preview = false
  @State private var queue: TranscriptPlaybackQueue?
  @State private var segmentOptions: SegmentOptions?
  @State private var segmentStart: SegmentStart?
  @FocusState private var finding: Bool

  private struct Destination: Identifiable {
    let id = UUID()
    let anchor: UUID
    var sources: Set<UUID> = []
  }

  init(talk: Conversation, target: UUID?, query: String, requestTranscription: @escaping () -> Void,
       requestRemoval: @escaping () -> Void) {
    self.talk = talk
    self.target = target
    self.query = query
    self.requestTranscription = requestTranscription
    self.requestRemoval = requestRemoval
    transcript = talk.transcript
    paragraphs = talk.transcriptParagraphs
    canSwitchView = paragraphs.count != transcript.count || transcript.contains {
      $0.textCorrection != nil || $0.speakerCorrection != nil || talk.readingText(for: $0) != $0.effectiveText
    }
  }

  private var needle: String {
    (find ? localQuery : (initialHighlight ? query : "")).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var playable: [UUID] { transcript.filter(\.canPlay).map(\.id) }

  var body: some View {
    let summary = transcript.isEmpty ? nil : phone.intelligenceSummary(talk)
    let search = needle
    let matches = talk.matchingLines(in: transcript, query: search).map(\.id)
    let current = find ? (matches.indices.contains(matchIndex) ? matches[matchIndex] : nil) : target
    ScrollViewReader { proxy in
      VStack(spacing: 0) {
        if find { findBar(matches, proxy: proxy) }
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 12) {
              heading(summary: summary)
              if talk.hasUnpublishedAudio || talk.awaitingText { transcriptionStatus }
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
            if originals || !needle.isEmpty {
              ForEach(transcript) { line in
                sentence(line, selected: current == line.id)
                  .id(line.id)
              }
            } else {
              ForEach(paragraphs) { paragraph in paragraphRow(paragraph).id(paragraph.id) }
            }
            ForEach(talk.lines.filter { !(talk.admitted || $0.manual) || $0.effectiveText?.isEmpty != false }) { line in
              if !originals && needle.isEmpty { pendingLine(line) }
            }
            if !transcript.isEmpty {
              TranscriptRetention(talk: talk).padding(.top, 16)
            }
            Button {
              stop()
              requestRemoval()
            } label: {
              SwiftUI.Text(words("删除这场对话…", "Delete conversation…"))
                .font(.footnote).foregroundStyle(Paper.warning).frame(minHeight: 48).contentShape(Rectangle())
            }.padding(.top, 16)
          }.padding(20)
        }.scrollDismissesKeyboard(.interactively)
          .onScrollPhaseChange { _, phase in
            guard phase == .interacting else { return }
            destination = nil
            if find { browsedDuringFind = true }
          }
      }
      .task(id: destination?.id) {
        guard let jump = destination else { return }
        await Task.yield()
        guard !Task.isCancelled, destination?.id == jump.id else { return }
        withAnimation(reduceMotion || jump.sources.isEmpty ? nil : PaperMotion.unfold) {
          proxy.scrollTo(jump.anchor, anchor: UnitPoint(x: 0.5, y: 0.28))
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
          proxy.scrollTo(target, anchor: .center)
        }
      }
      .onChange(of: matches) { _, ids in
        if find {
          matchIndex = 0
          browsedDuringFind = false
          if let first = ids.first { proxy.scrollTo(first, anchor: .center) }
        }
      }
      .onChange(of: phone.playing) { previous, current in
        if queue != nil, current == nil, let previous, let next = queue?.advance(after: previous, available: playable) {
          phone.play(next)
        } else if queue?.isFinished == true || (current != nil && current != queue?.current) {
          queue = nil
        }
      }
    }
    .page(words("对话", "Conversation")) {
      if !transcript.isEmpty { actions(current: current) }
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
    .onChange(of: originals) { _, value in
      initialHighlight = false
      if !value { destination = nil }
    }
    .onChange(of: phone.book.revision) { _, _ in destination = nil }
    .onChange(of: phase) { _, value in if value != .active { stop() } }
    .onChange(of: playable) { _, ids in
      if let current = queue?.current, !ids.contains(current) { stop() }
    }
    .onChange(of: talk.lines.filter(\.canPlay).map(\.id)) { _, allowed in
      if let current = phone.playing, !allowed.contains(current) { stop() }
    }
    .onChange(of: phone.error) { _, error in if error != nil && queue != nil { stop() } }
    .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { note in
      if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
        stop()
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) { note in
      guard let value = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
            let reason = AVAudioSession.RouteChangeReason(rawValue: value) else { return }
      if [.oldDeviceUnavailable, .newDeviceAvailable, .noSuitableRouteForCategory].contains(reason) { stop() }
    }
    .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification)) { _ in stop() }
    .onDisappear { stop() }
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
      let duration = Duration.seconds(talk.lines.reduce(0) { $0 + $1.duration })
      let length = duration.formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
      TimelineByline(start: talk.start, end: talk.end, showsDate: true) {
        HStack(spacing: 6) {
          if talk.isPrivate == true {
            Image(systemName: "lock.fill").accessibilityLabel(words("私密", "Private"))
          }
          Image(systemName: "waveform").accessibilityLabel(words("手机录音", "Phone recording"))
          SwiftUI.Text(length)
        }
      }
    }
  }

  private var transcriptionStatus: some View {
    HStack {
      SwiftUI.Text(talk.reason).foregroundStyle(Paper.muted)
      Spacer()
      if phone.book.canRequestTranscription(talk) {
        Button {
          stop()
          requestTranscription()
        } label: {
          SwiftUI.Text(words("补转写", "Transcribe")).frame(minHeight: 48).contentShape(Rectangle())
        }
      }
    }.font(Paper.body)
  }

  @ViewBuilder
  private var viewMode: some View {
    if canSwitchView {
      TranscriptChoice(original: Binding(
        get: { originals || !needle.isEmpty },
        set: { initialHighlight = false; originals = $0 }
      ))
    }
  }

  private func actions(current: UUID?) -> some View {
    HStack(spacing: 0) {
      if playable.count > 1 || queue != nil {
        Button {
          if queue != nil { stop() }
          else if let first = playable.first {
            if phone.playing == first { queue = TranscriptPlaybackQueue(ids: playable) }
            else {
              stop()
              queue = TranscriptPlaybackQueue(ids: playable)
              phone.play(first)
            }
          }
        } label: {
          ActionIcon(name: queue == nil ? "play.circle" : "stop.circle.fill",
                     label: queue == nil ? words("连续回听", "Play continuously") : words("停止连续回听", "Stop continuous playback"))
            .foregroundStyle(queue == nil ? Paper.ink : Paper.accent)
        }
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
          if matches.indices.contains(matchIndex) { proxy.scrollTo(matches[matchIndex], anchor: .center) }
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

  private func closeFind(at hit: UUID?) {
    if !originals && !needle.isEmpty {
      if !browsedDuringFind, let hit,
         let paragraph = paragraphs.first(where: { $0.lines.contains(where: { $0.id == hit }) }) {
        destination = Destination(anchor: paragraph.id)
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
      matchIndex = (matchIndex + direction + matches.count) % matches.count
      withAnimation(reduceMotion ? nil : PaperMotion.quick) { proxy.scrollTo(matches[matchIndex], anchor: .center) }
    } label: {
      ActionIcon(name: direction < 0 ? "chevron.up" : "chevron.down",
                 label: direction < 0 ? words("上一处", "Previous match") : words("下一处", "Next match"))
    }.disabled(matches.count < 2)
  }

  @ViewBuilder
  private func paragraphRow(_ paragraph: TranscriptParagraph) -> some View {
    let first = paragraph.lines[0]
    if paragraph.lines.count == 1 {
      sentence(first, selected: false, readingText: paragraph.text)
    } else {
      let open = expanded.contains(paragraph.id)
      let layout = typeSize.isAccessibilitySize
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        : AnyLayout(HStackLayout(spacing: 8))
      VStack(alignment: .leading, spacing: 0) {
        layout {
          TranscriptByline(label: talk.speakerLabel(paragraph.speaker), clock: first.start.sentenceClock,
                           isMe: paragraph.speaker == .me, query: needle)
          if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
          Button {
            if open, queue == nil, paragraph.lines.contains(where: { $0.id == phone.playing }) { stop() }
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
            }.font(.footnote.weight(.medium)).frame(minHeight: 48).contentShape(Rectangle())
          }
          if open, first.canPlay {
            PlayButton(id: first.id) { queue = nil; phone.play(first.id) }
              .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
          }
        }
        if open {
          VStack(alignment: .leading, spacing: 4) {
            // The first sentence keeps its speaker and clock above it as the turn unfolds.
            sentence(first, selected: false, byline: .alreadyShown)
            ForEach(paragraph.lines.dropFirst()) { line in sentence(line, selected: false, byline: .clock) }
          }.transition(.identity)
        } else {
          // Each sentence retains its own playback mark, even in a merged turn.
          SwiftUI.Text(readingText(paragraph)).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
            .padding(.vertical, 4).transition(.identity)
        }
      }
      .padding(.horizontal, 9).clipped().padding(.horizontal, -9)
      .contextMenu {
        if talk.canEditTranscript(first), paragraph.speaker.participant != nil {
          Button(words("这是谁…", "Name this speaker…")) { openEditor(.name(first, paragraph.speaker)) }
        }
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

  private func sentence(_ line: SpokenLine, selected: Bool, readingText: String? = nil, byline: TranscriptSentence.Byline = .speaker) -> some View {
    TranscriptSentence(talk: talk, line: line, query: needle, selected: selected,
                       cited: destination?.sources.contains(line.id) == true, readingText: readingText, byline: byline,
                       play: { queue = nil; phone.play(line.id) }, edit: openEditor,
                       selectSegment: segmentAction(line))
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
        byline(line, speaker: talk.originalSpeaker(for: line))
        Spacer()
        if line.canPlay { PlayButton(id: line.id) { queue = nil; phone.play(line.id) } }
      }
      if line.matched, let text = line.effectiveText, !text.isEmpty {
        SwiftUI.Text(text).font(Paper.body).foregroundStyle(Paper.muted).lineSpacing(7)
      }
    }
  }

  private func byline(_ line: SpokenLine, speaker: TranscriptSpeaker) -> some View {
    TranscriptByline(label: talk.speakerLabel(speaker), clock: line.start.sentenceClock, isMe: speaker == .me, query: needle)
  }

  private func openEditor(_ request: TranscriptEditorRequest) {
    stop()
    finding = false
    editor = request
  }

  private func stop() {
    queue = nil
    phone.stopPlayback()
  }
}

struct TranscriptPlaybackQueue {
  let ids: [UUID]
  private var index = 0
  var current: UUID? { ids.indices.contains(index) ? ids[index] : nil }
  var isFinished: Bool { current == nil }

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

  var body: some View {
    Group {
      if let clock {
        let time = SwiftUI.Text(clock).font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
        ViewThatFits(in: .horizontal) {
          HStack(alignment: .firstTextBaseline, spacing: 8) { name; time }.fixedSize(horizontal: true, vertical: false)
          VStack(alignment: .leading, spacing: 4) { name; time }
        }
      } else { name }
    }.font(.subheadline.weight(.semibold))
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
  let play: () -> Void
  let edit: (TranscriptEditorRequest) -> Void
  let selectSegment: (() -> Void)?
  @State private var before = false

  var body: some View {
    let speaker = talk.effectiveSpeaker(for: line)
    let corrected = line.textCorrection != nil || line.speakerCorrection != nil
    VStack(alignment: .leading, spacing: 0) {
      if byline != .alreadyShown {
        HStack(spacing: 12) {
          if byline == .clock {
            SwiftUI.Text(line.start.sentenceClock).font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
              .accessibilityLabel("\(talk.speakerLabel(speaker)) \(line.start.sentenceClock)")
          } else {
            TranscriptByline(label: talk.speakerLabel(speaker), clock: line.start.sentenceClock, isMe: speaker == .me,
                             query: query, current: selected)
          }
          Spacer(minLength: 0)
          if line.canPlay { PlayButton(id: line.id, action: play) }
        }.frame(minHeight: 32)
      }
      MatchedText(value: readingText ?? line.effectiveText ?? "", query: query, current: selected)
        .padding(.vertical, 4).frame(maxWidth: .infinity, alignment: .leading)
        .background {
          RoundedRectangle(cornerRadius: 9, style: .continuous)
            .fill(cited ? Paper.searchMark : (phone.playing == line.id ? Paper.playback : Color.clear))
            .padding(.horizontal, -8).padding(.vertical, -2)
        }
        .accessibilityAddTraits(selected && !query.isEmpty || cited ? .isSelected : [])
        .contextMenu { lineActions(speaker) }
      if corrected {
        DisclosureGroup(words("已修正 · 查看原句", "Corrected · View original"), isExpanded: $before) {
          VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text(talk.originalSpeaker(for: line).label).font(.footnote).foregroundStyle(Paper.muted)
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
