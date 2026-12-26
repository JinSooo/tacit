import SwiftUI
import CollectorCore

enum FirstAgentRead {
  static let preferenceKey = "moments.firstAgentRead"

  enum Selection: Equatable {
    case none, previousDay, today(AuditRead)
  }

  static func select(_ reads: [AuditRead], now: Date, calendar: Calendar) -> Selection {
    guard let today = calendar.dateInterval(of: .day, for: now) else { return .none }
    // 用户自己在搜索页提问不算 AI 工具来查；看状态、标完成这类操作也没有查记录。
    let dated = reads.filter { $0.tool != "ask" && $0.isLookup }.compactMap { read in read.date.map { (date: $0, read: read) } }
    if dated.contains(where: { $0.date < today.start }) { return .previousDay }
    let earliest = dated.filter { today.contains($0.date) && $0.date < today.end }
      .min { ($0.date, $0.read.id) < ($1.date, $1.read.id) }
    return earliest.map { .today($0.read) } ?? .none
  }

  static func detail(_ read: AuditRead, lang: AppLanguage = .current) -> String {
    guard read.ok.value else { return L10n.firstReadFailed(lang: lang) }
    if read.kind == "append" { return L10n.firstReadAppend(lang: lang) }
    let count = read.resultIds.count
    guard count > 0 else {
      if read.kind == "search", case .string(let query) = read.args["q"], !query.isEmpty {
        return L10n.firstReadFoundNothing(query: snippet(query), lang: lang)
      }
      return L10n.firstReadFoundNothing(lang: lang)
    }
    if read.kind == "project" || (read.kind == "context" && read.args["event"] == nil) {
      return L10n.firstReadProject(lang: lang)
    }
    if read.kind == "get", read.args["target_kind"]?.text == "record",
       ["detail", "evidence"].contains(read.args["level"]?.text ?? "") {
      return L10n.firstReadOriginal(lang: lang)
    }
    if read.kind == "search", case .string(let query) = read.args["q"], !query.isEmpty {
      return L10n.firstReadResults(count, query: snippet(query), lang: lang)
    }
    return L10n.firstReadResults(count, lang: lang)
  }

  private static func snippet(_ query: String) -> String {
    query.count > 16 ? String(query.prefix(16)) + "…" : query
  }
}

/// The date, summary and activity strip provide the anchor even before the notice exists.
struct FirstAgentReadLine<Header: View>: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.shortReadingWindow) private var shortWindow
  let day: Date
  let showingToday: Bool
  /// 页首那一行此刻让给准备清单或待确认：先不出，让开了再出。
  var yields = false
  @ViewBuilder let header: () -> Header

  @State private var anchorInViewport = false
  @State private var rowInViewport = false
  @State private var presentation: Presentation?

  private struct Presentation {
    let read: AuditRead
    var writesInk: Bool
  }

  private struct Trigger: Equatable {
    let read: AuditRead?
    let onToday: Bool
    let windowVisible: Bool
    let anchorInViewport: Bool
    let yields: Bool
  }

  var body: some View {
    let onToday = showingToday && store.showsTimelineForMoments
    let trigger = Trigger(read: store.firstAgentRead, onToday: onToday,
                          windowVisible: store.momentWindowVisible, anchorInViewport: anchorInViewport, yields: yields)
    let countsAsSeen = onToday && trigger.windowVisible && rowInViewport && presentation != nil
    VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: shortWindow ? 8 : 12, content: header)
        .overlay(alignment: .bottom) {
          Color.clear.frame(height: 1).allowsHitTesting(false)
            .onMomentViewportChange { anchorInViewport = $0; update(currentTrigger(anchor: $0)) }
        }
      if onToday, !yields, let presentation {
        line(presentation)
          .transition(.notice)
          .onMomentViewportChange { rowInViewport = $0 }
          // Appearing also starts the count: the task(id:) below can miss its change during a window's first display.
          .task { await markSeenAfterDelay() }
      }
    }
    .onChange(of: trigger, initial: true) { _, next in update(next) }
    // While a window is first displayed SwiftUI can skip the onChange above; these callbacks still arrive.
    .onReceive(NotificationCenter.default.publisher(for: NSWindow.didChangeOcclusionStateNotification)
      .receive(on: DispatchQueue.main)) { _ in update(currentTrigger(windowVisible: WindowVisibility.visible)) }
    .onChange(of: yields) { _, hidden in if hidden { rowInViewport = false } }
    .onChange(of: rowInViewport) { old, visible in
      if old && !visible { presentation?.writesInk = false }
    }
    .task(id: countsAsSeen) {
      guard countsAsSeen else { return }
      await markSeenAfterDelay()
    }
  }

  private func markSeenAfterDelay() async {
    do { try await Task.sleep(for: Motion.firstReadSeenDelay) } catch { return }
    guard presentation != nil, rowInViewport, WindowVisibility.visible, store.showsTimelineForMoments,
          Calendar.current.isDateInToday(day) else { return }
    store.markFirstAgentReadSeen()
  }

  private func currentTrigger(anchor: Bool? = nil, windowVisible: Bool? = nil) -> Trigger {
    Trigger(read: store.firstAgentRead, onToday: showingToday && store.showsTimelineForMoments,
            windowVisible: windowVisible ?? store.momentWindowVisible, anchorInViewport: anchor ?? anchorInViewport, yields: yields)
  }

  private func update(_ next: Trigger) {
    if !next.onToday {
      if presentation != nil { store.retireFirstAgentRead() }
      presentation = nil
    }
    if !next.windowVisible { presentation?.writesInk = false }
    guard next.onToday, !next.yields, next.windowVisible, WindowVisibility.visible, next.anchorInViewport, presentation == nil else { return }
    if let shown = store.presentedFirstAgentRead {
      // Shown before this page was rebuilt: put it back as it was, without writing the mark again.
      if let date = shown.date, Calendar.current.isDate(date, inSameDayAs: day) {
        presentation = Presentation(read: shown, writesInk: false)
      }
      return
    }
    guard let read = next.read, let date = read.date,
          Calendar.current.isDate(date, inSameDayAs: day), store.offerFirstAgentRead(read) else { return }
    // The line appearing is the moment: people usually open Tacit after the AI tool has already read.
    Motion.animate { presentation = Presentation(read: read, writesInk: true) }
  }

  private func line(_ presentation: Presentation) -> some View {
    let read = presentation.read
    return HStack(alignment: .center, spacing: 8) {
      EnsoMark(size: 24, duration: presentation.writesInk ? Motion.firstReadInkDuration : nil, delay: Motion.firstReadInkDelay)
      VStack(alignment: .leading, spacing: 4) {
        Text(L10n.firstAgentRead(AgentTools.auditTool(id: read.tool).label))
          .font(.system(size: TextSize.body, weight: .medium))
          .foregroundStyle(Palette.ink)
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(FirstAgentRead.detail(read)).foregroundStyle(Palette.muted)
            .fixedSize(horizontal: false, vertical: true)
          Button(L10n.seeAgentRequest) {
            store.markFirstAgentReadSeen()
            store.showSettings(.privacy, page: .audit)
          }
          .buttonStyle(.accentLink).fixedSize()
        }
        .font(.system(size: TextSize.meta))
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.vertical, 4)
  }
}
