import SwiftUI
import Observation
import enum CollectorCore.AgentTools
import enum CollectorCore.AppLanguage
import enum CollectorCore.AuditGrouping
import enum CollectorCore.L10n
import enum CollectorCore.UserFacingError
import enum CollectorCore.ViewerFormat
import struct CollectorCore.AuditRead

@MainActor @Observable
final class AuditPagination {
  typealias Page = (reads: [AuditRead], next: String?)

  private(set) var reads: [AuditRead] = []
  private(set) var cursor: String?
  private(set) var error: String?
  private(set) var loading = false
  private var requestID = 0

  @discardableResult
  func load(reset: Bool, fetch: (String?) async throws -> Page) async -> [AuditRead]? {
    guard reset || (!loading && cursor != nil) else { return nil }
    if reset {
      reads = []
      cursor = nil
    }
    requestID += 1
    let id = requestID
    loading = true
    error = nil
    defer { if id == requestID { loading = false } }
    do {
      let page = try await fetch(cursor)
      guard !Task.isCancelled, id == requestID else { return nil }
      let existing = Set(reads.map(\.id))
      reads += page.reads.filter { !existing.contains($0.id) }
      cursor = page.next
      return page.reads
    } catch is CancellationError {
      return nil
    } catch {
      guard !Task.isCancelled, id == requestID else { return nil }
      self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      return nil
    }
  }
}

/// Agent 每次读了什么。
struct AuditPage: View {
  @Environment(ViewerStore.self) private var store
  @State private var tool = ""
  @State private var observedTools: Set<String> = []
  @State private var pagination = AuditPagination()
  @State private var expanded: Set<String> = []
  @State private var targets: [String: (kind: String, title: String)?] = [:]
  @State private var resolving: Set<String> = []
  @State private var lookupQueue: [String] = []
  @State private var draining = false

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 0) {
        RuntimeHeader(note: L10n.auditExplanation) {
          if observedTools.count > 1 {
            Picker(L10n.tool, selection: $tool) {
              Text(L10n.all).tag("")
              ForEach(observedTools.map(AgentTools.auditTool).sorted { $0.label < $1.label }, id: \.id) { entry in
                Text(entry.label).tag(entry.id)
              }
            }
            .valueMenuTint()
          }
        }
        if pagination.reads.isEmpty && pagination.cursor == nil {
          if pagination.loading { Placeholder(kind: .loading).frame(height: 240) }
          else if let error = pagination.error { Placeholder(kind: .error(error) { Task { await load(reset: true) } }).frame(height: 240) }
          else { Placeholder(kind: .empty("eye-slash", L10n.aiToolsHaventReadAnythingYet)).frame(height: 240) }
        }
        let days = Dictionary(grouping: pagination.reads) { Calendar.current.startOfDay(for: $0.date ?? .distantPast) }.sorted { $0.key > $1.key }
        ForEach(days, id: \.key) { day, rows in
          Text(ViewerFormat.dayTitle(day)).sectionTitle().accessibilityAddTraits(.isHeader).padding(.top, 16).padding(.bottom, 8)
          let groups = AuditGrouping.group(rows)
          VStack(spacing: 0) {
            ForEach(Array(groups.enumerated()), id: \.element.id) { i, g in
              if g.reads.count == 1 {
                row(g.latest)
              } else {
                // 相邻、完全相同的读取合成一行，展开后逐次列出。
                let key = "group:" + g.id
                AuditRow(read: g.latest, count: g.reads.count, expanded: expanded.contains(key), targets: targets) { toggle(key) }
                if expanded.contains(key) {
                  VStack(spacing: 0) { ForEach(g.reads) { r in row(r, nested: true) } }
                    .padding(.leading, 40).transition(.opacity)
                }
              }
              if i < groups.count - 1 { Divider().padding(.leading, 52) }
            }
          }
          .settingsGroup()
        }
        if let cursor = pagination.cursor {
          if let error = pagination.error {
            ReadingNote(text: error, tone: .problem) { Task { await load(reset: false) } }
              .frame(maxWidth: .infinity).padding(24)
          } else {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(24)
              .id(cursor)
              .onAppear {
                Task {
                  guard pagination.cursor == cursor, pagination.error == nil else { return }
                  await load(reset: false)
                }
              }
          }
        }
      }
      .modifier(RuntimeColumn())
    }
    .task(id: tool) { await load(reset: true) }
  }

  func row(_ r: AuditRead, nested: Bool = false) -> some View {
    AuditRow(read: r, nested: nested, expanded: expanded.contains(r.id), targets: targets) {
      toggle(r.id)
      if expanded.contains(r.id) { Task { await resolve(r.resultIds) } }
    }
  }

  func toggle(_ key: String) {
    Motion.animate { if expanded.remove(key) == nil { expanded.insert(key) } }
  }

  func load(reset: Bool) async {
    let requestedTool = tool
    guard let page = await pagination.load(reset: reset, fetch: { cursor in
      try await store.api.audit(tool: requestedTool.isEmpty ? nil : requestedTool, cursor: cursor)
    }), tool == requestedTool else { return }
    if requestedTool.isEmpty {
      if reset { observedTools = [] }
      observedTools.formUnion(page.map(\.tool))
    }
    let ids = page.compactMap { $0.isLookup ? $0.args["id"]?.text : $0.resultIds.first }
    Task { await resolve(ids) }
  }

  /// 每条要依次试线程、项目、记录，最多三次查询。连的是另一台机器上的后台时每次都要走一趟网络，
  /// 一条接一条查，展开一次读到六十多条的记录要等十几秒（2026-12-07）。所以几条一起查，查到一条就显示一条。
  /// 整页共用一个队列：连着展开几条、翻下一页时，同时在查的也不超过几条。
  func resolve(_ ids: [String]) async {
    var seen = Set<String>()
    let fresh = ids.filter { targets[$0] == nil && !resolving.contains($0) && seen.insert($0).inserted }
    guard !fresh.isEmpty else { return }
    resolving.formUnion(fresh)
    lookupQueue.append(contentsOf: fresh)
    guard !draining else { return }
    draining = true
    defer { draining = false }
    let api = store.api
    await withTaskGroup(of: (String, (kind: String, title: String)?).self) { group in
      func start() -> Bool {
        guard !lookupQueue.isEmpty else { return false }
        let id = lookupQueue.removeFirst()
        group.addTask { (id, (try? await api.resolveTarget(id)) ?? nil) }
        return true
      }
      for _ in 0..<Self.lookupsAtOnce where start() {}
      while let (id, target) = await group.next() {
        targets[id] = .some(target)
        resolving.remove(id)
        _ = start()
      }
    }
  }

  private static let lookupsAtOnce = 6
}

struct AuditRow: View {
  let read: AuditRead
  /// 合并行的次数；大于 1 时右侧显示"N 次"，点开逐次列出。
  var count = 1
  var nested = false
  let expanded: Bool
  let targets: [String: (kind: String, title: String)?]
  let toggle: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var hovering = false
  @State private var showSnapshot = false

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button(action: toggle) {
        HStack(spacing: 12) {
          if !nested {
            let entry = AgentTools.auditTool(id: read.tool)
            SourceGlyph(source: entry.source ?? "", app: entry.bundle, size: 28, symbol: entry.symbol)
              .help(entry.label)
          }
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
              Text(action).font(.system(size: TextSize.body, weight: .medium)).foregroundStyle(Palette.ink)
              if !read.ok.value { Text(L10n.failed).font(.system(size: TextSize.caption, weight: .semibold)).foregroundStyle(Palette.attention) }
            }
            if path != nil || summary != nil {
              HStack(spacing: 8) {
                if let path { Text(path).font(.mono(TextSize.caption)).lineLimit(1).truncationMode(.middle) }
                if let summary { Text(summary).font(.system(size: TextSize.caption)).lineLimit(1).truncationMode(.tail) }
              }
              .foregroundStyle(Palette.muted)
            }
          }
          Spacer(minLength: 16)
          // count：连续几次一模一样的读取被合成这一行；resultIds：这次读到 / 带入的项目、事项、事实和记录的条数。
          Group {
            if count > 1 { Text(L10n.repeatedReads(count)).help(L10n.groupedReads(count)) }
            else if read.isLookup, !read.resultIds.isEmpty { Text(L10n.itemsRead(Set(read.resultIds).count)).help(read.kind == "context" ? L10n.contextResultCountHelp : L10n.readResultCountHelp) }
          }
          .font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted)
          Text(read.date.map { ViewerFormat.clock($0) } ?? "").font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted).frame(width: AppLanguage.current == .zh ? 40 : 66, alignment: .trailing)
          DisclosureChevron(expanded: expanded, size: 12, sideways: true).foregroundStyle(Palette.faint)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .background(hovering ? Palette.fill : .clear)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .hoverState($hovering)
      if expanded && count == 1 {
        VStack(alignment: .leading, spacing: 4) {
          if read.isLookup, read.resultIds.isEmpty { Text(L10n.nothingWasReturned).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).padding(.vertical, 4) }
          ForEach(Array(Set(read.resultIds)).sorted(), id: \.self) { id in target(id) }
          if read.kind == "context" {
            Button(showSnapshot ? L10n.hideSavedSessionContext : L10n.showSavedSessionContext) { Motion.animate { showSnapshot.toggle() } }.buttonStyle(.accentLink).padding(.vertical,8)
            if showSnapshot { RuntimeSnapshotView(id:read.id).transition(.reveal) }
          }
          // bytes：返回给 AI 工具的 JSON 大小。
          Text(L10n.bytesReturned(ViewerFormat.bytes(read.bytes))).font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted).padding(.top, 4)
        }
        .padding(.leading, 56).padding(.trailing, 16).padding(.bottom, 12)
        .transition(.reveal)
      }
    }
  }

  @ViewBuilder func target(_ id: String) -> some View {
    switch targets[id] {
    case .none:
      HStack(spacing: 8) { ProgressView().controlSize(.mini); Text(L10n.loading).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted) }.padding(.vertical, 4)
    case .some(.none):
      Text(L10n.thisItemWasDeleted).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).padding(.vertical, 4).help(id)
    case .some(.some(let t)):
      let label = HStack(spacing: 8) {
        PhIcon(t.kind == "thread" ? "list-bullets" : t.kind == "project" ? "folder" : "file-text", size: 14)
          .foregroundStyle(Palette.muted).frame(width: 16)
          .help(["thread": L10n.task, "project": L10n.project, "record": L10n.record][t.kind] ?? "")
        Text(t.title).font(.system(size: TextSize.body)).foregroundStyle(Palette.ink).lineLimit(1)
        Spacer()
      }
      .padding(.vertical, 4)
      .contentShape(Rectangle())
      Button {
        if t.kind == "thread" { store.path.append(.threadStory(id)) }
        else if t.kind == "project" { store.section = .project(id) }
        else { store.path.append(.reviewRecord(id)) }
      } label: { label }
      .buttonStyle(.plain)
    }
  }

  var action: String {
    if let title = read.changeTitle { return title }
    switch read.kind {
    // 带 event 的是 2026-11-27 之前会话开始钩子留下的记录；之后都是 AI 通过 MCP 的 project 主动查的。
    case "context":
      guard let event = read.args["event"]?.text else { return L10n.contextOnRequest }
      return event == "compact" ? L10n.contextAfterCompaction : L10n.contextAtSessionStart
    case "now": return L10n.viewNow
    case "get": return L10n.readAction(read.args["level"]?.text ?? "brief")
    case "search": return L10n.searchRecords
    case "timeline": return L10n.viewTimeline
    case "tasks": return L10n.text(zh: "查看未完成事项", en: "View unfinished tasks")
    case "append": return L10n.addToRecords
    default: return read.kind
    }
  }

  /// 会话所在目录，等宽显示。
  var path: String? { read.args["cwd"]?.text.map { ($0 as NSString).abbreviatingWithTildeInPath } }

  var summary: String? {
    if !read.isLookup {
      let title = read.args["before_name"] == nil ? read.resultIds.first.flatMap { targets[$0] }??.title : nil
      let parts = [title, read.changeNote].compactMap { $0 }
      return parts.isEmpty ? nil : parts.joined(separator: L10n.comma)
    }
    var parts: [String] = []
    if let id = read.args["id"]?.text {
      // 线程、项目显示标题；按天读取的 id 就是日期；认不出来时显示 id。
      if let t = targets[id], let title = t?.title { parts.append(title) } else { parts.append(id) }
    }
    if let n = read.args["q_length"]?.text { parts.append(L10n.searchCharacters(n)) }
    if read.kind == "search", let n = read.args["record_result_count"]?.text {
      parts.append(L10n.text(zh: "本页命中 \(n) 条原文", en: "\(n) original \(n == "1" ? "record" : "records") on this page"))
    }
    if let r = read.args["result"]?.text { parts.append(["created": L10n.addedARecord, "unchanged": L10n.alreadySaved, "corrected": L10n.appendedCorrection, "deleted": L10n.previouslyDeleted][r] ?? r) }
    if let n = read.args["redactions"]?.text { parts.append(L10n.hiddenSecrets(n)) }
    if let from = read.args["from"]?.text ?? read.args["to"]?.text { parts.append(from) }
    return parts.isEmpty ? nil : parts.joined(separator: L10n.comma)
  }
}
