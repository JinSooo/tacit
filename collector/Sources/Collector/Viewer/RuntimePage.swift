import SwiftUI
import CollectorCore

struct RuntimePage: View {
  @State private var section = "models"
  var body: some View {
    Group {
      if section == "models" { ModelCallsPage() }
      else if section == "reads" { AuditPage() }
      else { BackgroundCallsPage() }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Palette.paper).navigationTitle(L10n.runLog)
    .toolbar {
      ToolbarItem(placement: .primaryAction) {
        Picker(L10n.runLogType, selection: $section) {
          Text(L10n.modelSummaries).tag("models")
          Text(L10n.aiToolReads).tag("reads")
          Text(L10n.backgroundActivity).tag("background")
        }
        .pickerStyle(.segmented).labelsHidden().fixedSize()
      }
    }
  }
}

/// 一句说明在左，筛选在右。
struct RuntimeHeader<Filter: View>: View {
  let note: String
  @ViewBuilder var filter: Filter
  var body: some View {
    HStack(spacing: 16) {
      Text(note).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      filter.pickerStyle(.menu).labelsHidden().fixedSize()
    }
  }
}

/// 运行记录的栏宽和设置页的卡片对齐。
struct RuntimeColumn: ViewModifier {
  func body(content: Content) -> some View {
    content.frame(maxWidth: 704, alignment: .leading).padding(24).frame(maxWidth: .infinity)
  }
}

private struct ModelCallsPage: View {
  @Environment(ViewerStore.self) private var store
  @State private var calls: [ModelCall] = []
  @State private var cursor: String?
  @State private var error: String?
  @State private var busy = false
  @State private var selected: String?
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        RuntimeHeader(note: L10n.callRetentionExplanation) { EmptyView() }
        if let error { Text(error).foregroundStyle(Palette.attention).textSelection(.enabled) }
        if calls.isEmpty && !busy && error == nil { Placeholder(kind:.empty("clock", L10n.noModelCallsYet)).frame(height:240) }
        // 按天分组，和“AI 读过什么”一样：小标题写哪天，行里只写几点（2026-12-11）。
        let days = Dictionary(grouping: calls) { Calendar.current.startOfDay(for: $0.date ?? .distantPast) }.sorted { $0.key > $1.key }
        ForEach(days, id: \.key) { day, rows in
          VStack(alignment: .leading, spacing: 8) {
            Text(ViewerFormat.dayTitle(day)).sectionTitle().accessibilityAddTraits(.isHeader)
            LazyVStack(spacing:0) {
              ForEach(rows) { call in
                if call.id != rows.first?.id { Divider().padding(.horizontal,16) }
                ModelCallRow(call:call,expanded:selected == call.id) { selected = selected == call.id ? nil : call.id }
              }
            }.settingsGroup()
          }
        }
        if busy { DelayedProgress().frame(maxWidth: .infinity) }
        else if cursor != nil { Button(L10n.loadMore) { Task { await load(reset:false) } }.frame(maxWidth:.infinity) }
      }
      .modifier(RuntimeColumn())
    }.task {
      // 页面自己刷新；展开了某次调用或加载过更多时不重排列表。
      await load(reset:true)
      while !Task.isCancelled {
        await WindowVisibility.pause(.seconds(30))
        if selected == nil, !loadedMore { await load(reset:true) }
      }
    }
  }
  @State private var loadedMore = false
  private func load(reset: Bool) async {
    guard !busy else { return }; busy = true; defer { busy = false }
    do {
      let page = try await store.api.modelCalls(cursor:reset ? nil : cursor)
      calls = reset ? page.calls : calls + page.calls.filter { item in !calls.contains(where: { $0.id == item.id }) }
      cursor = page.nextCursor; error = nil
      if !reset { loadedMore = true }
    } catch is CancellationError {} catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

private struct ModelCallRow: View {
  let call: ModelCall
  let expanded: Bool
  let toggle: () -> Void
  @Environment(\.viewerAccent) private var accent
  @State private var hovering = false

  var body: some View {
    VStack(alignment:.leading,spacing:0) {
      Button { Motion.animate { toggle() } } label: {
        HStack(spacing:16) {
          VStack(alignment:.leading,spacing:4) {
            Text(call.title).font(.system(size:TextSize.body,weight:.medium)).foregroundStyle(Palette.ink)
            // 不是例行结果时，状态接在同一行后面；出错只把那两个字染成胭脂色。
            (Text([call.model ?? L10n.modelUnknown, call.elapsed].joined(separator: L10n.comma)).foregroundStyle(Palette.muted)
              + (call.isRoutine ? Text("") : Text(L10n.comma).foregroundStyle(Palette.muted)
                 + Text(call.status).foregroundStyle(call.error == nil ? Palette.muted : Palette.attention)))
              .font(.system(size:TextSize.caption)).monospacedDigit().fixedSize(horizontal:false,vertical:true)
          }
          Spacer(minLength:8)
          Text(call.date.map { ViewerFormat.clock($0) } ?? call.at)
            .font(.system(size:TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted)
          DisclosureChevron(expanded: expanded, size: 12, sideways: true).foregroundStyle(expanded ? accent : Palette.muted)
        }.padding(.horizontal,16).padding(.vertical,12).frame(maxWidth:.infinity,alignment:.leading).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .background(hovering ? Palette.ink.opacity(0.045) : .clear)
      .hoverState($hovering)
      .accessibilityLabel([call.title, call.status].joined(separator: L10n.comma))
      .accessibilityValue(expanded ? L10n.expanded : L10n.closed)
      if expanded {
        VStack(alignment:.leading,spacing:12) {
          ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 16) {
              counts
              states
            }
            VStack(alignment: .leading, spacing: 12) {
              counts
              states
            }
          }
          .monospacedDigit()
          if let error = call.error { Text(ModelErrorText.plain(error)).foregroundStyle(Palette.attention).textSelection(.enabled) }
          if let missing = CallSnapshot.missing(call.contentState), call.contentState == "not_recorded" {
            Text(missing).foregroundStyle(Palette.muted)
          } else { RuntimeSnapshotView(id:call.id) }
        }.font(.system(size:TextSize.body)).padding(.horizontal,16).padding(.bottom,16)
      }
    }
  }

  private var counts: some View {
    HStack(alignment: .top, spacing: 16) {
      field(L10n.text(zh: "输入", en: "Input"), L10n.callTokenCount(call.inputTokens))
      field(L10n.text(zh: "输出", en: "Output"), L10n.callTokenCount(call.outputTokens))
    }
  }

  private var states: some View {
    HStack(alignment: .top, spacing: 16) {
      field(L10n.text(zh: "模型响应", en: "Response"), L10n.callResponse(call.providerState))
      field(L10n.text(zh: "校验", en: "Validation"), L10n.callValidation(call.validationState))
    }
  }

  private func field(_ name: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(name).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
      Text(value).fontWeight(.medium).foregroundStyle(Palette.ink)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .fixedSize(horizontal: false, vertical: true)
    .accessibilityElement(children: .combine)
  }
}

struct RuntimeSnapshotView: View {
  let id: String
  @Environment(ViewerStore.self) private var store
  @State private var snapshot: CallSnapshot?
  @State private var error: String?
  @State private var inputOpen = true
  @State private var outputOpen = false
  var body: some View {
    VStack(alignment:.leading,spacing:12) {
      if let error { Text(error).foregroundStyle(Palette.attention) }
      else if let snapshot {
        if let missing = snapshot.missing { Text(missing).foregroundStyle(Palette.muted) }
        else {
          if snapshot.kind != "context" {
            Text(snapshot.transport == "cli" ? L10n.commandLineSnapshotExplanation : L10n.apiSnapshotExplanation)
              .foregroundStyle(Palette.muted).fixedSize(horizontal:false,vertical:true)
          }
          if snapshot.redactions > 0 { Text(L10n.snapshotRedactions(snapshot.redactions)).foregroundStyle(Palette.muted) }
          DisclosureGroup(snapshot.kind == "context" ? L10n.savedSessionContext : L10n.request, isExpanded:$inputOpen) { code(snapshot.inputText) }
          if snapshot.kind != "context" {
            DisclosureGroup(snapshot.responseTruncated.value ? L10n.truncatedResponse(128_000) : L10n.response,isExpanded:$outputOpen) {
              if let response = snapshot.response { code(response) } else { Text(L10n.noResponseToShowYet).foregroundStyle(Palette.muted) }
            }
          }
        }
      } else { DelayedProgress() }
    }.font(.system(size:TextSize.body))
    .task(id:id) {
      snapshot = nil; error = nil
      while !Task.isCancelled {
        do { let value = try await store.api.callSnapshot(id); if !Task.isCancelled { snapshot = value; error = nil } }
        catch is CancellationError { break }
        catch let failure as HubError where failure.status == 404 {
          snapshot = nil
          error = CallSnapshot.missing("missing")
        }
        catch { snapshot = nil; self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
        await WindowVisibility.pause(.seconds(5))
      }
    }
  }
  private func code(_ text: String) -> some View {
    ScrollView {
      Text(text).font(.system(size:TextSize.caption,design:.monospaced)).textSelection(.enabled)
        .frame(maxWidth:.infinity,alignment:.leading).padding(12)
    }.frame(maxHeight:320).background(Palette.paper).clipShape(RoundedRectangle(cornerRadius:Radius.control))
  }
}

private struct BackgroundCallsPage: View {
  @Environment(ViewerStore.self) private var store
  private enum Source: String, CaseIterable, Identifiable {
    case service = "hub", summaries = "distill", capture = "collector"

    var id: Self { self }
    var title: String {
      switch self {
      case .service: return L10n.backgroundService
      case .summaries: return L10n.summaries
      case .capture: return L10n.activityCapture
      }
    }
  }

  @State private var source = Source.service
  @State private var page: BackgroundLogPage?
  @State private var error: String?
  var body: some View {
    ScrollView {
      VStack(alignment:.leading,spacing:16) {
        RuntimeHeader(note: L10n.backgroundLogExplanation) {
          Picker(L10n.source, selection: $source) {
            ForEach(Source.allCases) { Text($0.title).tag($0) }
          }
        }
        if let error { Text(error).foregroundStyle(Palette.attention) }
        else if let page {
          if page.events.isEmpty { Placeholder(kind:.empty("clock",L10n.emptyBackgroundLog)).frame(height:240) }
          ForEach(Array(page.events.enumerated()),id:\.offset) { _,event in
            eventRow(event).id(event)
          }
        } else { DelayedProgress().frame(maxWidth: .infinity) }
      }.modifier(RuntimeColumn())
    }.task(id: source) {
      page = nil; error = nil
      // 运行状态自己刷新，不放刷新按钮。
      while !Task.isCancelled {
        do { let value = try await store.api.backgroundLog(source.rawValue); if !Task.isCancelled { page = value; error = nil } }
        catch is CancellationError {} catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
        await WindowVisibility.pause(.seconds(15))
      }
    }
  }

  private func eventRow(_ event: JSONValue) -> some View {
    let summary = BackgroundLogEvent(event)
    return DisclosureGroup {
      Text(event.prettyJSON).font(.system(size: TextSize.caption, design: .monospaced)).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
    } label: {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          Text(summary.title).font(.system(size: TextSize.body, weight: .medium))
          if let result = summary.result {
            Text(result).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
          }
        }
        Spacer(minLength: 0)
        if let date = summary.date {
          Text(Fmt.dateTime(date)).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
        }
      }
    }
    .padding(16).settingsGroup()
  }
}
