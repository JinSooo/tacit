import AppKit
import SwiftUI
import CollectorCore

/// 菜单栏面板跨次打开复用最近一次的数据：再次点开时直接按真实内容排版，不先用估算占位撑开再抖动回弹。
@MainActor final class MenuBarPanelModel: ObservableObject {
  struct Snapshot {
    /// nil 表示从未读过；.some(nil) 表示已读过但今天还没有能显示的段。
    var latest: LatestTimelineSegment?? = nil
    /// 今天最近一次整理失败，和主窗口时间线页尾同一句。
    var latestFailed = false
    var latestError: String? = nil
    var hour: [HistoryRecord]? = nil
    var recent: [HistoryRecord]? = nil
    var recentError: String? = nil
    var recentReadAt: Date? = nil

    var latestSegment: LatestTimelineSegment? { latest.flatMap { $0 } }
    var showsLatestPlaceholder: Bool { latest != nil && latestSegment == nil && !latestFailed && latestError == nil }
    var staleRecentReadAt: Date? { recentError != nil ? recentReadAt : nil }

    func hourSpans(within range: ClosedRange<Date>) -> [DateInterval] {
      (hour ?? []).compactMap { record in
        guard let end = record.end else { return nil }
        let start = max(record.start, range.lowerBound)
        let stop = min(end, range.upperBound)
        return start < stop ? DateInterval(start: start, end: stop) : nil
      }
    }

    mutating func apply(today t: Result<DayDiary?, Error>, hour h: Result<[HistoryRecord], Error>,
                        recent r: Result<[HistoryRecord], Error>, readAt: Date, calendar: Calendar = .current) {
      switch t {
      case .success(let diary):
        latest = .some(LatestTimelineSegment(diary: diary, now: readAt, calendar: calendar))
        latestFailed = diary?.failed?.value == true
        latestError = nil
      case .failure(let error) where !(error is CancellationError):
        latestError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      case .failure:
        break
      }
      switch h {
      case .success(let value): hour = value
      case .failure(let error) where error is CancellationError: break
      case .failure: hour = nil
      }
      switch r {
      case .success(let value):
        recent = value
        recentReadAt = readAt
        recentError = nil
      case .failure(let error) where !(error is CancellationError):
        recentError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      case .failure:
        break
      }
    }
  }

  @Published private(set) var snapshot = Snapshot()
  @Published var presented = false
  let readCounter = AgentReadCounter()
  private var route: String? = nil
  private var cacheGeneration = 0

  private func resetIfRouteChanged(_ nextRoute: String?) {
    guard route != nextRoute else { return }
    route = nextRoute
    clearCachedReads()
  }

  func clearCachedReads() {
    cacheGeneration += 1
    snapshot = Snapshot()
  }

  func prepareToPresent(using store: ViewerStore, at now: Date = .now) {
    resetIfRouteChanged(store.remoteBackend.map { String(describing: $0.context.binding.route) })
    readCounter.update(store.agentReadCountInput(at: now, visible: true, reduced: Motion.reduced), now: now)
    presented = true
  }

  func load(using store: ViewerStore) async {
    let generation = cacheGeneration
    let data = store.dataSource
    let date = Date()
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let from = iso.string(from: date.addingTimeInterval(-MenuBarPanel.lookback))
    let since = date.addingTimeInterval(-MenuBarPanel.window)

    // 和主窗口、小组件读同一份今天的时间线，取最新的一段（docs/rules/settings-ui.md，2026-12-11）。
    async let todayResult: Result<DayDiary?, Error> = {
      do { return .success(try await data.diary(date)) } catch { return .failure(error) }
    }()
    async let hourResult: Result<[HistoryRecord], Error> = {
      do {
        var q = HubAPI.RecordQuery(); q.from = from; q.limit = 500
        return .success(try await data.records(q, cursor: nil).records.filter { ($0.end ?? $0.start) >= since })
      } catch { return .failure(error) }
    }()
    async let recentResult: Result<[HistoryRecord], Error> = {
      do {
        // 同一件事的几条合成一行，多取一些才凑得满 5 行。
        var q = HubAPI.RecordQuery(); q.limit = 40; q.body = true
        return .success(try await data.records(q, cursor: nil).records)
      } catch { return .failure(error) }
    }()
    async let shared: Void = store.refreshShared()
    // 状态行的“AI 今天查了 N 次”和暂停菜单里的“删除最近的记录…”要的状态；主窗口关着时没人替面板刷新。
    async let counts: Void = store.refreshStatusCounts()
    async let admin: Void = store.adminCheck.refresh(using: store.api)
    let (t, h, r, _, _, _) = await (todayResult, hourResult, recentResult, shared, counts, admin)
    guard !Task.isCancelled, generation == cacheGeneration else { return }

    // 三项结果合成一次状态更新提交，避免先后回来把窗口高度连环撑高/缩矮多次。
    var next = snapshot
    next.apply(today: t, hour: h, recent: r, readAt: date)
    snapshot = next
  }
}

/// 菜单栏左键弹出的面板：采集状态和暂停、此刻（今天时间线最新的一段）、近 1 小时的活动条、最近 5 条记录、待确认和打开主窗口。
/// 右键仍是原来的完整菜单。只读同机中枢的接口，不额外调用模型。
struct MenuBarPanel: View {
  static let width: CGFloat = 360
  /// 活动条覆盖的时长。
  static let window: TimeInterval = 3600
  /// 往前多取几小时：接口按开始时间过滤，开始得早、仍在进行的长片段也要画进活动条。
  static let lookback: TimeInterval = 6 * 3600

  @Environment(ViewerStore.self) private var store
  @ObservedObject var model: MenuBarPanelModel
  let open: (ViewerEntry) -> Void
  /// 内容高度变化时通知面板窗口跟着调整。
  let onSize: (CGSize) -> Void

  var body: some View {
    panel
  }

  var panel: some View {
    // 几块之间不画线，靠留白分开：状态、此刻和近 1 小时、最近几段、底部按钮。
    VStack(alignment: .leading, spacing: 0) {
      // 圆点、暂停按钮和下面的文字同在 16 的边线上，顶边也留 16。找东西开主窗口（⌘F），面板不放搜索框。
      status.padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 4)
      VStack(alignment: .leading, spacing: 16) {
        nowText
        hourStrip
      }
      .padding(16)
      recentList.padding(.bottom, 4)
      // 左右和顶部状态行一样留 16：右边的按钮和暂停按钮对齐，左边的文字和上面的文字对齐。
      // 图标按钮自带 8 的内边距：左右各留 8，图标和文字正好落在 16 的位置，和上面对齐。
      footer.padding(.horizontal, 8).padding(.top, 4).padding(.bottom, 8)
    }
    .frame(width: Self.width)
    .fixedSize(horizontal: false, vertical: true)
    .onGeometryChange(for: CGSize.self) { $0.size } action: { onSize($0) }
    // 面板变高变矮时窗口边缘在动，内容贴着顶边，不跟着居中跳。
    .frame(maxHeight: .infinity, alignment: .top)
    .background { AgentReadCountObserver(counter: model.readCounter, visible: model.presented) }
    .task {
      while !Task.isCancelled {
        await model.load(using: store)
        try? await Task.sleep(for: .seconds(30))
      }
    }
    .task {
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(2))
        guard !Task.isCancelled else { break }
        store.refreshCapture()
      }
    }
  }

  // MARK: 状态

  var status: some View {
    let c = store.capture
    return HStack(spacing: 12) {
      // 圆点跟着标题那一行（和侧栏底部一样），小字折成两行时不往下沉；右边的按钮仍居中。
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        if listening {
          ListeningMark(size: 16).alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4.5 }
        } else {
          Circle().fill(dot).frame(width: 8, height: 8)
            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4.5 }
        }
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.system(size: TextSize.body, weight: .semibold)).foregroundStyle(.primary)
          Group {
            if c.canShowAgentReads, let display = model.readCounter.display {
              // 和侧栏同一条路：点开是隐私页的“AI 读过什么”。
              Button { open(.agentReads) } label: { AgentReadCountText(display: display).contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .help(L10n.Settings.seeWhatAIHasRead)
            } else if let subtitle {
              Text(subtitle)
            }
          }
          .font(.system(size: TextSize.caption)).foregroundStyle(c.needsCaptureAttention ? Palette.attention : Palette.muted)
          .lineLimit(c.saveIssue == nil && !c.audioInterrupted ? 2 : nil).fixedSize(horizontal: false, vertical: true)
        }
      }
      Spacer(minLength: 8)
      switch c.state {
      case .recording:
        if c.hasEnabledSource {
          Menu {
            Button(L10n.Menu.pauseHour) { store.perform(.pauseHour) }
            Button(L10n.Menu.pauseTomorrow) { store.perform(.pauseTomorrow) }
            if store.recentDeletionBinding != nil {
              Divider()
              Button(L10n.Settings.deleteRecentRecords, role: .destructive) { open(.recentDeletion) }
            }
          } label: {
            if SystemLook.hasGlass {
              Text(L10n.Menu.pause)
            } else {
              HStack(spacing: 4) { Text(L10n.Menu.pause); PhIcon("caret-down", size: 10) }
            }
          }
          .modifier(PauseMenuLook())
        }
      case .paused:
        Button(L10n.Menu.resume) { store.perform(.resume) }.controlSize(.small).preGlassButtonStyle(.neutral)
      case .noPermission:
        Button(L10n.text(zh: "授权…", en: "Grant permission…")) { store.perform(.requestAX) }.controlSize(.small).preGlassButtonStyle(.neutral)
      }
    }
    .animation(Motion.quick, value: c.state)
  }

  var listening: Bool { store.capture.showsListeningMark }

  var dot: Color {
    if !store.capture.hasEnabledSource { return Palette.faint }
    switch store.capture.state {
    case .recording: return Palette.attention
    case .paused: return Color(nsColor: .tertiaryLabelColor)
    case .noPermission: return Palette.attention
    }
  }
  /// 暂停和侧栏底部写法一样：标题“已暂停”，到几点在下面一行。
  var title: String {
    if case .paused = store.capture.state { return L10n.recordingPaused }
    return store.capture.statusTitle
  }
  /// 发送异常优先；正常记录时和侧栏一样写“AI 今天查了 N 次”，0 次不写（docs/rules/settings-ui.md，2026-12-05）。
  var subtitle: String? {
    let c = store.capture
    if let issue = c.saveIssue { return issue.message }
    if case .paused(let until) = c.state { return L10n.pausedUntil(ViewerFormat.clock(until)) }
    if let guidance = c.audioGuidance { return guidance }
    if c.queue > 0 { return L10n.Menu.queued(c.queue) }
    return nil
  }

  // MARK: 此刻

  @ViewBuilder var nowText: some View {
    let snapshot = model.snapshot
    let latest = snapshot.latestSegment
    Button { open(.timeline) } label: {
      VStack(alignment: .leading, spacing: 4) {
        if let error = snapshot.latestError {
          if latest != nil {
            panelNote(L10n.text(zh: "未能更新此刻", en: "Couldn't refresh current activity")).help(error)
          } else {
            panelNote(L10n.text(zh: "读不到此刻在做什么。", en: "Couldn't load current activity."), prominent: true).help(error)
          }
        }
        if snapshot.latestFailed {
          panelNote(L10n.lastSummaryFailed, prominent: latest == nil)
        }
        if let latest {
          Text(latest.title)
            .font(.serif(TextSize.title)).lineSpacing(TextSize.serifLineSpacing(TextSize.title)).foregroundStyle(.primary)
            .lineLimit(2).multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
          if !latest.description.isEmpty {
            Text(latest.description)
              .font(.system(size: TextSize.body)).foregroundStyle(.secondary)
              .lineLimit(3).multilineTextAlignment(.leading)
              .fixedSize(horizontal: false, vertical: true)
          }
          panelNote(latest.end.map { L10n.activityPeriod(from: ViewerFormat.clock(latest.start), to: ViewerFormat.clock($0)) }
            ?? ViewerFormat.clock(latest.start))
        } else if snapshot.showsLatestPlaceholder {
          panelNote(L10n.text(zh: "记录一会儿之后，这里会写出你此刻在做什么。", en: "Your current activity will appear here after Tacit has recorded for a while."), prominent: true)
        } else if snapshot.latest == nil && snapshot.latestError == nil {
          RoundedRectangle(cornerRadius: Radius.control).fill(.quaternary).frame(height: 40)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func panelNote(_ text: String, prominent: Bool = false) -> some View {
    Text(text).font(.system(size: prominent ? TextSize.body : TextSize.caption))
      .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
  }

  // MARK: 近 1 小时

  var hourStrip: some View {
    TimelineView(.everyMinute) { ctx in
      let range = ctx.date.addingTimeInterval(-Self.window)...ctx.date
      let spans = model.snapshot.hourSpans(within: range)
      if !spans.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          HStack(alignment: .firstTextBaseline) {
            Text(L10n.text(zh: "近 1 小时", en: "Past hour")).font(.system(size: TextSize.caption, weight: .semibold)).foregroundStyle(Palette.muted)
            Spacer()
            // 记录时段的并集落在这一小时内的长度，重叠只算一次。
            let activity = Fmt.duration(TimelineActivity.union(spans).reduce(0) { $0 + $1.duration })
            let summary = L10n.text(zh: "活跃 \(activity)", en: "\(activity) active")
            Text(summary)
              .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
              .rollingNumber(summary)
          }
          HourBar(spans: spans, range: range)
        }
      }
    }
  }

  // MARK: 最近记录

  /// “此刻”上面已经写着的那件事，下面的列表不再写一遍；仍列满 5 行（2026-12-11）。
  /// 同一件事：标题相同，开始时刻落在此刻这一段之内（前后各留 1 分钟）。录音那一行的标题只写“对话”，按记录认。
  static func recentRuns(_ rows: [HistoryRecord], latest: LatestTimelineSegment?) -> [[HistoryRecord]] {
    let runs = RecentRuns.group(rows, limit: 6)
    guard let latest else { return Array(runs.prefix(5)) }
    let title = latest.title.trimmingCharacters(in: .whitespaces)
    let span = latest.start.addingTimeInterval(-60)...(latest.end ?? latest.start).addingTimeInterval(60)
    let shown = runs.filter { run in
      if run.allSatisfy({ AudioSource.isAudio($0.source) && latest.recordIds.contains($0.id) }) { return false }
      return RecentRow(run: run, index: 0, last: false) { _ in }.title.trimmingCharacters(in: .whitespaces) != title
        || !run.contains { span.contains($0.start) }
    }
    return Array(shown.prefix(5))
  }

  @ViewBuilder var recentList: some View {
    let snapshot = model.snapshot
    if let rows = snapshot.recent, snapshot.recentError == nil || !rows.isEmpty {
      if let at = snapshot.staleRecentReadAt, let error = snapshot.recentError {
        let time = Fmt.updated(at)
        panelNote(L10n.text(zh: "未能更新最近记录，\(time)", en: "Couldn't refresh recent records, \(time)"))
          .help(error).padding(.horizontal, 16)
      }
      if rows.isEmpty && !snapshot.showsLatestPlaceholder {
        Text(L10n.text(zh: "还没有记录", en: "No records yet")).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
          .frame(maxWidth: .infinity, minHeight: 60)
      } else if !rows.isEmpty {
        let runs = Self.recentRuns(rows, latest: snapshot.latestSegment)
        VStack(spacing: 0) {
          ForEach(Array(runs.enumerated()), id: \.element[0].id) { index, run in
            RecentRow(run: run, index: index, last: index == runs.count - 1) { record in
              open(.record(record.id, record.start))
            }
          }
        }
        .padding(.horizontal, 8)
      }
    } else if let e = snapshot.recentError {
      Text(L10n.text(zh: "读不到最近的记录", en: "Couldn't load recent records")).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).help(e).padding(.horizontal, 16).padding(.vertical, 12)
    } else {
      // 占住大致高度，读完后面板不会突然变高一大截。
      Color.clear.frame(height: 5 * RecentRow.height)
    }
  }

  // MARK: 底部

  /// 设置和打开主窗口只放图标（点"此刻"和最近记录也会打开主窗口）；待确认的数量用角标，和"邮件"的未读数一样。
  var footer: some View {
    HStack(spacing: 4) {
      if !store.pending.isEmpty {
        Button { open(.pending) } label: {
          HStack(spacing: 8) {
            PhIcon("tray", size: 14)
            Text(L10n.text(zh: "待确认", en: "To confirm"))
            Text("\(store.pending.count)").monospacedDigit().font(.system(size: TextSize.caption, weight: .semibold))
              .rollingNumber(store.pending.count)
              .padding(.horizontal, 8).frame(minWidth: 18, minHeight: 16)
              .background(.quaternary, in: Capsule())
          }
        }
        .buttonStyle(PanelButtonStyle())
        .transition(.opacity)
      }
      Spacer()
      Button { open(.settings) } label: { PhIcon("gear-six", size: 16) }
        .buttonStyle(PanelButtonStyle()).help(L10n.Menu.settings).accessibilityLabel(L10n.Menu.settings)
      Button { open(.timeline) } label: { PhIcon("app-window", size: 16) }
        .buttonStyle(PanelButtonStyle()).keyboardShortcut("o").help(L10n.Menu.open).accessibilityLabel(L10n.Menu.open)
    }
    .font(.system(size: TextSize.body))
    .foregroundStyle(Palette.muted)
    .animation(Motion.standard, value: store.pending.isEmpty)
  }
}

/// 最近的一段（见 RecentRuns）：开始时刻、时间轴节点、标题，下面一行最新的内容。微信按聊天合成一行，标题是聊天名。
struct RecentRow: View {
  @Environment(\.viewerAccent) private var accent
  /// 带正文的一行大约的高度，读取前占位用。
  static let height: CGFloat = 46
  let run: [HistoryRecord]
  let index: Int
  let last: Bool
  let action: (HistoryRecord) -> Void
  private var timeWidth: CGFloat { AppLanguage.current == .zh ? 34 : 61 }
  private let columnSpacing: CGFloat = 8
  private let verticalInset: CGFloat = 6
  /// 代表这一行的记录：微信取最新的一条消息，其他取最新的一条。
  var record: HistoryRecord { run.first { $0.contextText("chat") != nil } ?? run[0] }
  var chat: String? { RecentRuns.chat(run) }
  @State private var hovering = false

  var body: some View {
    Button { action(record) } label: {
      HStack(alignment: .top, spacing: columnSpacing) {
        Text(ViewerFormat.clock(run.last?.start ?? record.start))
          .font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted)
          .frame(width: timeWidth, alignment: .leading)
          .padding(.top, 4)
        Color.clear.frame(width: 10, height: 0).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 4) {
          Text(title)
            .font(.system(size: TextSize.body, weight: .medium)).foregroundStyle(.primary).lineLimit(1)
          if let line = detail, line != title {
            Text(line).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).lineLimit(1)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.vertical, verticalInset)
      .background { axis }
      .padding(.horizontal, 12)
      // 面板圆角 14，行在 6 的内边距里：悬停底色圆角 14 − 6 = 8。
      .background(RoundedRectangle(cornerRadius: StatusPanel.cornerRadius - 6, style: .continuous).fill(.quaternary.opacity(hovering ? 1 : 0)))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
  }

  private var axis: some View {
    Canvas { context, size in
      let x = timeWidth + columnSpacing + 5
      let y = verticalInset + 8
      let top = index == 0 ? y + 4 : 0
      let bottom = last ? y : size.height
      if bottom > top {
        let rail = CGRect(x: x - 0.5, y: top, width: 1, height: bottom - top)
        context.fill(Path(rail), with: .color(Palette.muted.opacity(0.32)))
      }
      if index == 0 {
        let ring = CGRect(x: x - 3.5, y: y - 3.5, width: 7, height: 7)
        context.stroke(Path(ellipseIn: ring), with: .color(accent), lineWidth: 1.5)
        let core = CGRect(x: x - 1, y: y - 1, width: 2, height: 2)
        context.fill(Path(ellipseIn: core), with: .color(Palette.dynamic(0xB8B0A5, 0xF2EFEA)))
      } else {
        let dot = CGRect(x: x - 2, y: y - 2, width: 4, height: 4)
        let tone = Palette.dynamic(0x6E6860, 0xF2EFEA).opacity(0.86 - Double(index - 1) * 0.16)
        context.fill(Path(ellipseIn: dot), with: .color(tone))
      }
    }
    .accessibilityHidden(true)
  }

  /// 剪贴板记录的标题是复制内容的开头，和下面一行重复，所以改说从哪个应用复制。
  var title: String {
    if let chat { return chat }
    if record.source == "mac.clipboard", record.body?.isEmpty == false {
      if let app = AppIcons.name(record.contextText("app")) { return L10n.text(zh: "从 \(app) 复制", en: "Copied from \(app)") }
      return L10n.text(zh: "复制了一段文字", en: "Copied text")
    }
    return RecordText.title(record)
  }

  /// 标题已经说了内容的，这里写从哪来：工具和项目、应用、网站。聊天写最新一句，其他记录写正文。
  var detail: String? {
    if let origin = RecordText.origin(record) { return origin }
    if let url = record.contextText("url").flatMap(URL.init(string:)), let host = url.host() { return host }
    let identity = TimelineSourceIdentity(record: record)
    if chat == nil, identity.isDesktopWindow { return identity.appLabel }
    let text = L10n.transcript(record.body ?? "").replacingOccurrences(of: #"(?m)^\[\d{2}:\d{2}:\d{2}\]\s*"#, with: "", options: .regularExpression)
      .split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: " ")
    guard !text.isEmpty else { return nil }
    // 一对一聊天里对方的话，名字就是标题。
    guard let chat, let speaker = ChatMessage.speaker(record), speaker != chat else { return text }
    return L10n.text(zh: "\(speaker)：\(text)", en: "\(speaker): \(text)")
  }
}

/// 近 1 小时的活动带：有记录的时段涂深，右端是现在。
struct HourBar: View {
  @Environment(\.viewerAccent) private var accent
  let spans: [DateInterval]
  let range: ClosedRange<Date>

  var body: some View {
    let span = range.upperBound.timeIntervalSince(range.lowerBound)
    Canvas { context, size in
      guard span > 0 else { return }
      let position = { (date: Date) in
        CGFloat(min(max(date.timeIntervalSince(range.lowerBound) / span, 0), 1)) * size.width
      }
      for activity in spans {
        let startX = position(activity.start)
        let width = position(activity.end) - startX
        let inset = min(1, max(0, width) / 4)
        let markWidth = max(1.5, width - 2 * inset)
        let x = max(0, min(startX + inset, size.width - markWidth))
        let rect = CGRect(x: x, y: 0, width: markWidth, height: size.height)
        context.fill(Capsule().path(in: rect), with: .color(accent))
      }
    }
    .frame(height: 6)
    .background(.quaternary, in: Capsule())
    .accessibilityHidden(true)
  }
}

struct PanelButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    PanelButton(configuration: configuration)
  }
  struct PanelButton: View {
    let configuration: ButtonStyleConfiguration
    @State private var hovering = false
    var body: some View {
      configuration.label
        .padding(.horizontal, 8).frame(minWidth: 28, minHeight: 28)
        .background(RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
          .fill(.quaternary.opacity(configuration.isPressed || hovering ? 1 : 0)))
        .pressFeedback(configuration.isPressed)
        .contentShape(Rectangle())
        .hoverState($hovering)
    }
  }
}

// MARK: 面板窗口

/// 无边框浮动面板，贴在菜单栏图标正下方。不用 NSPopover：它带箭头、离图标有一段空，
/// 盖不到全屏 App 上面，App 没激活时点别处也不会收起（2026-11-10 用户报告）。
/// 面板不激活 App（nonactivatingPanel），全屏 App 前也能弹出；点面板外、按 Esc、切换桌面都会收起。
@MainActor final class StatusPanel {
  private final class Panel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
  }

  private let store: ViewerStore
  private let model = MenuBarPanelModel()
  private let open: (ViewerEntry) -> Void
  var onVisibilityChange: ((Bool) -> Void)?
  private var panel: Panel?
  private weak var button: NSStatusBarButton?
  private var monitors: [Any] = []
  private var spaceObserver: Any?
  /// 面板顶边和水平中心（屏幕坐标），内容变高时保持顶边不动。
  private var top: CGFloat = 0
  private var centerX: CGFloat = 0
  /// 菜单栏图标在屏幕上的位置。点在这里的鼠标事件交给图标自己（开关面板），不当成"点了面板外"。
  private var anchor: CGRect = .zero

  init(store: ViewerStore, open: @escaping (ViewerEntry) -> Void) {
    self.store = store
    self.open = open
  }

  /// 正在淡出：此时再点图标算重新打开，不算关闭。
  private var closing = false
  /// 正在开场淡入：此时不让异步高度变化中途打断窗口位置动画，等开场完成后再补一次。
  private var opening = false
  private var pendingSize: CGSize?
  /// 目标位置与尺寸，避免与动画进行中的 p.frame 比较导致重复触发缩放。
  private var targetFrame: CGRect = .zero
  /// 每次打开、关闭都加一；淡出结束的回调只收拾属于自己那一次的面板。
  private var generation = 0
  var isShown: Bool { panel?.isVisible == true && !closing }

  func toggle(from button: NSStatusBarButton) {
    if isShown { close() } else { show(from: button) }
  }

  func show(from button: NSStatusBarButton) {
    guard let anchorWindow = button.window else { return }
    self.button = button
    anchor = anchorWindow.convertToScreen(button.convert(button.bounds, to: nil))
    // 打开前先同步刷新本机采集状态，避免副标题在第一帧之后冒出来撑跳面板。
    store.refreshCapture()
    model.prepareToPresent(using: store)
    let p = panel ?? makePanel()
    panel = p
    // 每次打开都挂新视图（关掉后轮询随之停止），但复用 model 里最近一次的数据，避免先显占位再跳高。
    let content = MenuBarPanel(model: model, open: { [weak self] page in
      self?.close()
      self?.open(page)
    }, onSize: { [weak self] size in self?.resize(to: size) })
    let store = store
    let host = Self.installContent(content.environment(store), in: p, preferences: store.preferences)
    top = anchor.minY - 6
    centerX = anchor.midX
    generation += 1
    let openGeneration = generation
    // 淡出途中又被打开：从当前透明度接着淡回来，不先闪成全透明、也不再落一次。
    let resuming = closing && p.isVisible
    closing = false
    pendingSize = nil
    let frame = frame(for: host.fittingSize)
    targetFrame = frame
    // 从图标下方淡入，顺势往下落 4pt 到位；不缩放，看得出是从图标展开的。
    let drop: CGFloat = Motion.reduced || resuming ? 0 : 4
    opening = drop > 0
    p.setFrame(frame.offsetBy(dx: 0, dy: drop), display: false)
    if !resuming { p.alphaValue = 0 }
    p.makeKeyAndOrderFront(nil)
    NSAnimationContext.runAnimationGroup({ context in
      context.duration = 0.16
      context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
      p.animator().alphaValue = 1
      if drop > 0 { p.animator().setFrame(frame, display: true) }
    }, completionHandler: { [weak self] in
      MainActor.assumeIsolated {
        guard let self, self.generation == openGeneration else { return }
        self.opening = false
        if let pending = self.pendingSize {
          self.pendingSize = nil
          self.resize(to: pending)
        }
      }
    })
    button.highlight(true)
    installMonitors()
    onVisibilityChange?(true)
  }

  func close() {
    guard let p = panel, p.isVisible, !closing else { return }
    closing = true
    model.presented = false
    model.readCounter.close(now: .now)
    opening = false
    pendingSize = nil
    generation += 1
    let closingGeneration = generation
    NSAnimationContext.runAnimationGroup({ context in
      context.duration = 0.14
      context.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
      p.animator().alphaValue = 0
    }, completionHandler: { [weak self] in
      MainActor.assumeIsolated {
        // 淡出途中又被打开了，就不再收起。
        guard let self, self.closing, self.generation == closingGeneration else { return }
        self.closing = false
        p.orderOut(nil)
        p.contentView = nil
      }
    })
    button?.highlight(false)
    for m in monitors { NSEvent.removeMonitor(m) }
    monitors = []
    if let o = spaceObserver { NSWorkspace.shared.notificationCenter.removeObserver(o); spaceObserver = nil }
    onVisibilityChange?(false)
  }

  func clearCachedReads() {
    model.clearCachedReads()
    close()
  }

  /// The glass belongs to AppKit, while the content reads the same SwiftUI preferences as the main window.
  static func installContent<Content: View>(_ content: Content, in panel: NSPanel, preferences: UserDefaults) -> NSView {
    let mode = preferences.string(forKey: ViewerAppearance.preferenceKey).flatMap(ViewerAppearance.init(rawValue:)) ?? .system
    switch mode {
    case .system: panel.appearance = nil
    case .light: panel.appearance = NSAppearance(named: .aqua)
    case .dark: panel.appearance = NSAppearance(named: .darkAqua)
    }
    let host = NSHostingView(rootView: AppLanguageScope { ViewerAppearanceScope { content } }.defaultAppStorage(preferences))
    panel.contentView = backdrop(around: host)
    host.layoutSubtreeIfNeeded()
    return host
  }

  static let cornerRadius: CGFloat = Radius.floating

  /// 面板底子透出后面的内容：macOS 26 起是液态玻璃，更早的系统是菜单同款的模糊材质。
  private static func backdrop(around content: NSView) -> NSView {
    if #available(macOS 26.0, *) {
      let glass = NSGlassEffectView()
      glass.cornerRadius = cornerRadius
      glass.contentView = content
      return glass
    }
    let blur = NSVisualEffectView()
    blur.material = .popover
    blur.blendingMode = .behindWindow
    blur.state = .active
    blur.wantsLayer = true
    blur.layer?.cornerRadius = cornerRadius
    blur.layer?.masksToBounds = true
    content.frame = blur.bounds
    content.autoresizingMask = [.width, .height]
    blur.addSubview(content)
    return blur
  }

  private func makePanel() -> Panel {
    let p = Panel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
    p.isFloatingPanel = true
    p.level = .popUpMenu
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    p.backgroundColor = .clear
    p.isOpaque = false
    // 窗口阴影按矩形算，和玻璃的圆角对不上，会在四角多出一圈深色边；玻璃自带边缘和投影。
    p.hasShadow = false
    p.hidesOnDeactivate = false
    p.isReleasedWhenClosed = false
    // 出现和收起的淡入淡出由 show / close 自己做，不叠系统的窗口动画。
    p.animationBehavior = .none
    return p
  }

  private func frame(for size: CGSize) -> CGRect {
    var frame = CGRect(x: centerX - size.width / 2, y: top - size.height, width: size.width, height: size.height)
    // 不超出图标所在屏幕的左右边。
    if let screen = button?.window?.screen ?? NSScreen.main {
      let bounds = screen.frame.insetBy(dx: 8, dy: 0)
      frame.origin.x = min(max(frame.minX, bounds.minX), bounds.maxX - frame.width)
    }
    return frame
  }

  /// 读完数据后面板变高：顶边不动，底边顺滑地伸缩到位。
  private func resize(to size: CGSize) {
    guard let p = panel, size.width > 0, size.height > 0, !closing else { return }
    let target = frame(for: size)
    if opening {
      if abs(target.height - targetFrame.height) > 0.5 || abs(target.minX - targetFrame.minX) > 0.5 {
        pendingSize = size
      }
      return
    }
    guard abs(target.height - targetFrame.height) > 0.5 || abs(target.minX - targetFrame.minX) > 0.5 else { return }
    targetFrame = target
    guard p.isVisible, !Motion.reduced else { p.setFrame(target, display: true); return }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.18
      context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
      p.animator().setFrame(target, display: true)
    }
  }

  static func shouldHandleEscape(in panel: NSPanel, eventWindowNumber: Int) -> Bool {
    guard panel.isKeyWindow, eventWindowNumber == panel.windowNumber else { return false }
    return (panel.firstResponder as? NSTextInputClient)?.hasMarkedText() != true
  }

  private func installMonitors() {
    guard monitors.isEmpty else { return }
    // 别的 App 里的点击。菜单栏图标的点击也可能从这里进来，同样交给图标自己。
    if let m = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown], handler: { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, !self.anchor.contains(NSEvent.mouseLocation) else { return }
        self.close()
      }
    }) { monitors.append(m) }
    // 本 App 其他窗口里的点击、Esc。点菜单栏图标本身交给图标的点击处理（开关面板）。
    if let m = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown], handler: { [weak self] event in
      let isEscape = event.type == .keyDown && event.keyCode == 53
      let isKey = event.type == .keyDown
      let window = event.windowNumber
      let consume = MainActor.assumeIsolated { () -> Bool in
        guard let self else { return false }
        if isEscape {
          guard let panel = self.panel, Self.shouldHandleEscape(in: panel, eventWindowNumber: window) else { return false }
          self.close()
          return true
        }
        if !isKey, window != self.panel?.windowNumber, !self.anchor.contains(NSEvent.mouseLocation) { self.close() }
        return false
      }
      return consume ? nil : event
    }) { monitors.append(m) }
    spaceObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.close() }
    }
  }
}

/// 新系统的带框菜单按钮是玻璃胶囊；旧系统画成老式下拉框，右边一个深色方块，换成和面板里其他按钮同款的浅底按钮。
private struct PauseMenuLook: ViewModifier {
  func body(content: Content) -> some View {
    if SystemLook.hasGlass {
      content.menuStyle(.borderedButton).fixedSize().controlSize(.small)
    } else {
      content.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.neutral).fixedSize()
    }
  }
}
