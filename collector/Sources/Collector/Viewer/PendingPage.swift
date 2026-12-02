import AppKit
import SwiftUI
import CollectorCore

struct PendingPage: View {
  @Environment(ViewerStore.self) private var store
  @State private var resolved: Set<String> = []

  var items: [PendingItem] { store.pending.filter { !resolved.contains($0.id) } }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 32) {
        if !items.isEmpty {
          Text(L10n.pendingExplanation)
            .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
        }
        if items.isEmpty, let error = store.sharedError {
          Placeholder(kind: .error(error) { Task { await store.refreshShared() } })
            .transition(.opacity)
        } else if let error = store.sharedError {
          // 刷新失败时下面是上一次读到的列表，可能已经过时。
          HStack(spacing: 8) {
            PhIcon("warning", size: 14).foregroundStyle(Palette.attention)
            Text(L10n.showingCachedPending).help(error)
            Button(L10n.retry) { Task { await store.refreshShared() } }.buttonStyle(.accentLink)
          }
          .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
        } else if items.isEmpty {
          VStack(spacing: 12) {
            PhIcon("check-circle", size: 32).foregroundStyle(Palette.faint)
            VStack(spacing: 4) {
              Text(L10n.nothingToConfirm).font(.system(size: TextSize.body, weight: .medium)).foregroundStyle(Palette.ink)
              Text(L10n.pendingEmptyExplanation).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
            }
          }
          .frame(maxWidth: .infinity).padding(.vertical, 80)
          .transition(.opacity)
        }
        ForEach(groups, id: \.kind) { g in
          VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
              PhIcon(g.symbol, size: 14).foregroundStyle(Palette.muted)
              Text(g.title).sectionTitle()
              Text("\(g.items.count)").font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
                .rollingNumber(g.items.count)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 340, maximum: 560), spacing: 16, alignment: .top)], alignment: .leading, spacing: 16) {
              ForEach(g.items) { item in
                PendingCard(item: item) { Motion.animate { _ = resolved.insert(item.id) }; Task { await store.refreshShared() } }
                  .transition(.opacity)
              }
            }
          }
        }
      }
      .frame(maxWidth: 1080, alignment: .leading)
      .padding(.horizontal, 40).padding(.vertical, 32)
      .frame(maxWidth: .infinity)
    }
    .background(Palette.paper)
    .navigationTitle(L10n.toConfirm)
    .task { await store.refreshShared() }
  }

  var groups: [(kind: String, title: String, symbol: String, items: [PendingItem])] {
    [("voice", L10n.whoseVoiceIsThis, "waveform"), ("project", L10n.newProject, "folder-dashed"),
     ("merge", L10n.areTheseTheSameProject, "git-merge")]
      .map { g in (g.0, g.1, g.2, items.filter { $0.kind == g.0 }) }
      .filter { !$0.3.isEmpty }
  }
}

struct TimelinePendingLine: View {
  @Environment(ViewerStore.self) private var store

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button { Motion.animate { store.timelinePendingExpanded.toggle() } } label: {
        HStack(spacing: 8) {
          PhIcon("tray", size: 14)
          Text(L10n.pendingCount(store.pending.count)).rollingNumber(store.pending.count)
          Spacer()
          DisclosureChevron(expanded: store.timelinePendingExpanded, sideways: true)
        }
        .padding(.vertical, 4)
      }
      .buttonStyle(.accentLink)
      .font(.system(size: TextSize.body))
      .accessibilityValue(store.timelinePendingExpanded ? L10n.expanded : L10n.collapsed)
      if store.timelinePendingExpanded {
        ForEach(store.pending) { item in
          PendingCard(item: item) { Motion.animate { store.didResolvePending(item.id) } }
            .transition(.reveal)
        }
      }
    }
  }
}

struct PendingCard: View {
  let item: PendingItem
  let onResolved: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var busy = false
  @State private var error: String?
  @State private var renaming = false
  @State private var name = ""

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      content
      if let error { Text(error).font(.system(size: TextSize.caption)).foregroundStyle(Palette.attention) }
      Spacer(minLength: 0)
      actions
        .disabled(busy)
        .padding(.top, 4)
    }
    .padding(16)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .card()
    .popover(isPresented: $renaming, arrowEdge: .bottom) {
      VStack(alignment: .leading, spacing: 12) {
        Text(item.kind == "voice" ? L10n.whoIsThis : L10n.whatsTheProjectCalled).font(.system(size: TextSize.body, weight: .semibold))
        TextField(item.kind == "voice" ? L10n.name : L10n.projectName, text: $name).textFieldStyle(.roundedBorder).frame(width: 220)
          .onSubmit(submitName)
        HStack { Spacer(); Button(L10n.confirm, action: submitName).buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(name.trimmingCharacters(in: .whitespaces).isEmpty) }
      }
      .padding(16)
    }
  }

  func submitName() {
    let n = name.trimmingCharacters(in: .whitespaces)
    guard !n.isEmpty else { return }
    renaming = false
    // 这个名字已经有人用了就并过去，免得再出现一条同名的（用户报告的“其实是…”里一列重复）。
    if item.kind == "voice", let same = SpeakerMenu.match(n, in: store.speakers), same.id != item.payload.speakerId {
      resolve("merge_into", target: same.id)
    } else {
      resolve("rename", name: n)
    }
  }

  @ViewBuilder var content: some View {
    let p = item.payload
    switch item.kind {
    case "voice":
      // conversations：这个声音出现过的对话数；seconds：它在这些对话里一共说了多久。
      HStack(alignment: .firstTextBaseline) {
        Text(p.label.map { L10n.speaker($0) } ?? L10n.newVoice).font(.serif(TextSize.title, .semibold)).foregroundStyle(Palette.ink)
        Spacer()
        Text(L10n.spokeInConversations(p.conversations ?? 0, duration: Fmt.speech(p.seconds ?? 0)))
          .font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted)
      }
      VStack(spacing: 4) {
        ForEach(p.samples ?? [], id: \.id) { s in
          VStack(alignment: .leading, spacing: 2) {
            SamplePlayer(sample: s)
            // 一段模糊的录音很难凭音色认人，配上时间和他当时说的话（用户报告）。
            Text(SampleNote.line(at: s.at, said: s.said)).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
              .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
          }
        }
        if p.samplesPending == true {
          Text(L10n.samplePending).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
        } else if (p.samples ?? []).isEmpty {
          // 录音过了保留期已经清掉，不会再有试听片段（以前一直写"还在路上"）。
          Text(L10n.sampleExpired).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
    case "project":
      HStack(spacing: 8) {
        PhIcon("folder-dashed", size: 16).foregroundStyle(Palette.muted)
        Text(p.name ?? L10n.unnamedProject).font(.serif(TextSize.title, .semibold)).foregroundStyle(Palette.ink)
      }
      VStack(alignment: .leading, spacing: 4) {
        ForEach(basis, id: \.1) { symbol, text in
          Label { Text(text).lineLimit(1).truncationMode(.middle) } icon: { PhIcon(symbol, size: 14).foregroundStyle(Palette.muted) }
            .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
        }
      }
    case "thread_done":
      if let t = p.threadId {
        Button { store.path.append(.thread(t)) } label: {
          Text(p.title ?? "").font(.serif(TextSize.title, .semibold)).foregroundStyle(Palette.ink)
            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(.plain).help(L10n.openTask)
      } else {
        Text(p.title ?? "").font(.serif(TextSize.title, .semibold)).foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
      }
      if let b = p.brief {
        Text(b).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).lineSpacing(TextSize.lineSpacing(TextSize.body))
          .fixedSize(horizontal: false, vertical: true)
      }
    default:
      HStack(spacing: 10) {
        projectName(p.aName)
        PhIcon("arrows-left-right", size: 17).foregroundStyle(.tertiary)
        projectName(p.bName)
      }
      if let r = p.reason { Text(r).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true) }
    }
  }

  func projectName(_ n: String?) -> some View {
    HStack(spacing: 8) {
      PhIcon("folder", size: 16).foregroundStyle(Palette.muted)
      Text(n ?? "?").font(.serif(TextSize.title, .semibold)).foregroundStyle(Palette.ink)
    }
  }

  var basis: [(String, String)] {
    let p = item.payload
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    return (p.keys?.repos ?? []).prefix(4).map { ("folder", $0.replacingOccurrences(of: home, with: "~")) }
      + (p.keys?.hosts ?? []).prefix(4).map { ("globe", $0) }
      + (p.keys?.chats ?? []).prefix(3).map { ("chat-circle", $0) }
      + (p.threads ?? []).prefix(4).map { ("list-bullets", $0.title) }
  }

  @ViewBuilder var actions: some View {
    let p = item.payload
    VStack(alignment: .leading, spacing: 8) {
      PendingActionFlow {
        switch item.kind {
        case "voice":
          Button(L10n.itsMe) { resolve("me") }.buttonStyle(.accent)
          Button(L10n.enterAName) { name = ""; renaming = true }.help(L10n.enterThisPersonsName)
          // 同名的人只列一次；还没确认的只列像样的几个（见 SpeakerMenu）。
          let known = SpeakerMenu.known(store.speakers, excluding: p.speakerId)
          let unknown = SpeakerMenu.unknown(store.speakers, excluding: p.speakerId)
          if !known.isEmpty || !unknown.isEmpty {
            Menu(L10n.matchAnExistingPerson) {
              ForEach(known) { s in Button(L10n.speaker(s.name)) { resolve("merge_into", target: s.id) } }
              if !unknown.isEmpty {
                Section(L10n.unconfirmedVoices) {
                  ForEach(unknown) { s in
                    Button(s.name + L10n.comma + L10n.conversationCount(s.conversations)) { resolve("merge_into", target: s.id) }
                  }
                }
              }
            }
            .fixedSize()
            .help(L10n.matchVoiceHelp)
          }
          Button(L10n.ignore) { resolve("ignore") }.buttonStyle(.borderless).foregroundStyle(Palette.muted).help(L10n.ignoreVoiceHelp)
        case "project":
          Button(L10n.confirmProject) { resolve("confirm") }.buttonStyle(.accent)
          Button(L10n.rename) { name = p.name ?? ""; renaming = true }
          let others = store.projects.filter { $0.id != p.projectId }
          if !others.isEmpty {
            Menu(L10n.mergeIntoExistingProject) { ForEach(others) { o in Button(o.name) { resolve("merge_into", target: o.id) } } }.fixedSize()
          }
          Button(L10n.dismissProject) { resolve("ignore") }.buttonStyle(.borderless).foregroundStyle(Palette.muted)
        case "thread_done":
          Button(L10n.markDone) { resolve("done") }.buttonStyle(.accent)
          Button(L10n.keepInProgress) { resolve("continue") }
          Button(L10n.dropped) { resolve("abandon") }.buttonStyle(.borderless).foregroundStyle(Palette.muted)
        default:
          Button(L10n.merge) { resolve("merge") }.buttonStyle(.accent)
          Button(L10n.keepSeparate) { resolve("keep") }.buttonStyle(.borderless).foregroundStyle(Palette.muted)
        }
      }
      if item.kind == "thread_done", let n = PendingArchive.notice(createdAt: item.createdAt) {
        Text(n).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      if busy { DelayedProgress(label: L10n.loadingAccessibility) }
    }
    .controlSize(.regular)
  }

  func resolve(_ action: String, name: String? = nil, target: String? = nil) {
    Task {
      busy = true; error = nil
      defer { busy = false }
      do { try await store.api.resolve(item.id, action: action, name: name, target: target); onResolved() }
      catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
    }
  }
}

/// 试听样本：取回 WAV，画出真实波形，播放时进度扫过波形。卡片里不再套底色框。
struct SamplePlayer: View {
  @Environment(\.viewerAccent) private var accent
  let sample: PendingItem.Sample
  @Environment(ViewerStore.self) private var store
  @State private var peaks: [Float] = []
  @State private var sound: NSSound?
  @State private var data: Data?
  @State private var playing = false
  @State private var error: String?

  var body: some View {
    HStack(spacing: 12) {
      Button { Task { await toggle() } } label: {
        PhIcon(playing ? "pause" : "play", fill: true, size: 12)
          .id(playing).transition(.opacity)
          .frame(width: 28, height: 28)
          .foregroundStyle(Palette.onAccent)
          .background(accent, in: Circle())
      }
      .buttonStyle(.plain)
      .help(playing ? L10n.Menu.pause : L10n.playSample)
      .accessibilityLabel(playing ? L10n.Menu.pause : L10n.playSample)
      TimelineView(.animation(paused: !playing)) { _ in
        let progress = sound.map { $0.duration > 0 ? $0.currentTime / $0.duration : 0 } ?? 0
        WaveformShape(peaks: peaks.isEmpty ? Array(repeating: 0.15, count: 64) : peaks)
          .fill(Palette.faint)
          .overlay {
            GeometryReader { g in
              WaveformShape(peaks: peaks.isEmpty ? Array(repeating: 0.15, count: 64) : peaks)
                .fill(accent)
                .mask(alignment: .leading) { Rectangle().frame(width: g.size.width * progress) }
            }
          }
      }
      .frame(height: 24)
      // 读到真实波形时从平线淡换过去。
      .id(peaks.isEmpty).transition(.opacity)
      if let error { Text(error).font(.system(size: TextSize.caption)).foregroundStyle(Palette.attention).fixedSize() }
    }
    .animation(Motion.quick, value: playing)
    .animation(Motion.standard, value: peaks.isEmpty)
    .padding(.vertical, 4)
    .task { await fetch() }
    .onDisappear { sound?.stop(); sound = nil }
  }

  func fetch() async {
    guard data == nil else { return }
    do {
      let d = try await store.api.sample(sample.id)
      data = d
      peaks = Waveform.peaks(wav: d, buckets: 64)
    } catch is CancellationError {
    } catch { self.error = UserFacingError.message(for: error, fallback: L10n.couldntLoadTheSample) }
  }

  func toggle() async {
    if playing { sound?.pause(); playing = false; return }
    if data == nil { await fetch() }
    guard let data else { return }
    if sound == nil || sound!.currentTime >= sound!.duration - 0.05 { sound = NSSound(data: data) }
    guard let s = sound, s.resume() || s.play() else { error = L10n.couldntPlayTheSample; return }
    playing = true
    while playing, s.isPlaying { try? await Task.sleep(for: .milliseconds(150)) }
    playing = false
  }
}

struct WaveformShape: Shape {
  let peaks: [Float]
  func path(in rect: CGRect) -> Path {
    var p = Path()
    guard !peaks.isEmpty else { return p }
    let step = rect.width / CGFloat(peaks.count)
    let bar = max(1.5, step * 0.55)
    for (i, v) in peaks.enumerated() {
      let h = max(2, rect.height * CGFloat(v))
      p.addRoundedRect(in: CGRect(x: CGFloat(i) * step + (step - bar) / 2, y: rect.midY - h / 2, width: bar, height: h),
                       cornerSize: CGSize(width: bar / 2, height: bar / 2))
    }
    return p
  }
}

/// 操作按钮保持完整文字；空间不足时换整颗按钮，不把中文拆成竖排。
struct PendingActionFlow: Layout {
  private let gap: CGFloat = 8
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let result = positions(width: proposal.width ?? .infinity, subviews: subviews)
    return result.size
  }
  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let result = positions(width: bounds.width, subviews: subviews)
    for (index, subview) in subviews.enumerated() {
      subview.place(at: CGPoint(x: bounds.minX + result.points[index].x, y: bounds.minY + result.points[index].y), anchor: .topLeading, proposal: .unspecified)
    }
  }
  private func positions(width: CGFloat, subviews: Subviews) -> (size: CGSize, points: [CGPoint]) {
    PendingActionRows.arrange(subviews.map { $0.sizeThatFits(.unspecified) }, width: width, gap: gap)
  }
}
