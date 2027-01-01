import CollectorCore
import Foundation
import SwiftUI

/// Wire shapes of docs/contracts.md 6.14 that the window reads.
struct CutPreviewReply: Decodable {
  struct Copy: Decodable { let target, role: String }
  struct Target: Decodable {
    struct Line: Decodable { let line: Int; let span: [Int64] }
    let root, revision, owner, audio: String
    let removed: [Line]
  }
  let op, state, planMac: String
  let cut: [Int64]
  let copies: [Copy]
  let targets: [Target]
  let ready: Bool?
  let devices: [String: String]?
}

struct CutStatusReply: Decodable {
  struct Delivery: Decodable { let target, role, phase: String; let error_code: String? }
  let op, state: String
  let delivery: [Delivery]?
  let ready: Bool?
  let devices: [String: String]?

  var deliveries: [CutDelivery] {
    let names = HistoryDeviceFilter.distinctNames((devices ?? [:]).compactMapValues(DeviceSettings.normalizedName))
    return (delivery ?? []).map { CutDelivery(device: CutDevice(target: $0.target, role: $0.role, names: names), phase: $0.phase, error: $0.error_code) }
  }
}

/// The timeline segment that holds a conversation: the backend checks the whole segment.
struct CutScope: Equatable {
  let date, segment, start: String
  let members: [String]
}

extension CutSnapshot {
  /// Builds the preview from the signed reply. Lines this window cannot show stay out
  /// of `lines`, which keeps the confirmation disabled.
  init(_ reply: CutPreviewReply, request: CutRequest, rows: [ConversationTranscript.RawLine]) {
    let names = HistoryDeviceFilter.distinctNames((reply.devices ?? [:]).compactMapValues(DeviceSettings.normalizedName))
    let recordings = reply.targets.map { target -> Recording in
      let removed = Dictionary(target.removed.map { ($0.line, $0.span) }, uniquingKeysWith: { first, _ in first })
      let lines = rows.filter { row in
        row.record.id == target.root && (row.record.revisionId ?? row.record.id) == target.revision &&
          !ConversationLine.trimmed(ConversationLine(row.text).text).isEmpty
      }.map { row -> Line in
        let span = removed[row.index].flatMap { $0.count == 2 && $0[0] < $0[1] ? $0[0]..<$0[1] : nil } ?? 0..<0
        let speaker = ConversationSpeaker(row.text).map { L10n.speaker($0.label) } ?? ""
        return Line(id: CutPoint(root: target.root, revision: target.revision, line: row.index), speaker: speaker,
                    text: ConversationLine(row.text).text, span: span)
      }
      let points = Set(target.removed.map { CutPoint(root: target.root, revision: target.revision, line: $0.line) })
      return Recording(device: CutDevice(target: target.owner, role: "recorder", names: names), lines: lines, removed: points,
                       expired: target.audio == "expired")
    }
    self.init(commit: CutCommit(request: request, planMac: reply.planMac, cut: reply.cut), recordings: recordings,
              copies: reply.copies.map { CutDevice(target: $0.target, role: $0.role, names: names) }, review: [],
              ready: reply.ready == true)
  }
}

/// Selection → preview → confirm → per-device status for one conversation window.
@MainActor final class SegmentCutFlow: ObservableObject, Identifiable {
  let id = UUID()
  @Published private(set) var host: CutHost?
  @Published private(set) var failure: String?
  private let api: HubAPI
  private let binding: HubBinding.Route
  private var rows: [ConversationTranscript.RawLine]
  private(set) var replacedRoots = Set<String>()
  private let points: (first: CutPoint, last: CutPoint)
  private var scope: CutScope?
  private var watch: Task<Void, Never>?
  private var closed = false
  private let locate: (HubAPI, HubBinding.Route, String) async throws -> CutScope

  init(api: HubAPI, binding: HubBinding.Route, rows: [ConversationTranscript.RawLine], first: CutPoint, last: CutPoint,
       locate: @escaping (HubAPI, HubBinding.Route, String) async throws -> CutScope = SegmentCutFlow.scope) {
    self.api = api; self.binding = binding; self.rows = rows; points = (first, last); self.locate = locate
  }

  deinit { watch?.cancel() }

  /// The rows a selection touches, by LF line of the original text.
  static func points(_ selection: NSRange, rows: [ConversationTranscript.RawLine],
                     ranges: [Int: NSRange]) -> (first: CutPoint, last: CutPoint)? {
    guard selection.length > 0 else { return nil }
    var first: Int?, last: Int?
    for index in rows.indices {
      guard let range = ranges[index], NSIntersectionRange(selection, range).length > 0 else { continue }
      guard rows[index].record.segmentCut == true else { return nil }
      guard !ConversationLine.trimmed(ConversationLine(rows[index].text).text).isEmpty else { continue }
      if first == nil { first = index }
      last = index
    }
    guard let first, let last else { return nil }
    func point(_ row: ConversationTranscript.RawLine) -> CutPoint {
      CutPoint(root: row.record.id, revision: row.record.revisionId ?? row.record.id, line: row.index)
    }
    return (point(rows[first]), point(rows[last]))
  }

  static func scope(api: HubAPI, binding: HubBinding.Route, record: String) async throws -> CutScope {
    let location = try await api.timelineLocation(record: record)
    let diary = try await api.canonicalDiary(location.date, on: binding)
    return try resolveScope(location: location, diary: diary, binding: binding, record: record)
  }

  static func resolveScope(location: HubAPI.TimelineLocation, diary: DayDiary?, binding: HubBinding.Route,
                           record: String) throws -> CutScope {
    let items = (diary?.drafts ?? []).map(\.item) + (diary?.detail?.items ?? [])
    let target: SegmentActionTarget
    if let segment = location.segmentId, !segment.isEmpty {
      guard let item = items.first(where: { $0.id == segment }),
            let named = SegmentActionTarget(item, on: location.date, binding: binding) else { throw HubError(status: 404) }
      target = named
    } else {
      let matches = items.compactMap { SegmentActionTarget($0, on: location.date, binding: binding) }
        .filter { $0.recordIDs.contains(record) }
      guard matches.count == 1, let match = matches.first else { throw HubError(status: 404) }
      target = match
    }
    return CutScope(date: target.date, segment: target.item.id, start: target.item.tStart, members: target.recordIDs)
  }

  func start() async {
    do {
      let scope = try await locate(api, binding, points.first.root)
      self.scope = scope
      let snapshot = try await preview(scope)
      host = CutHost(snapshot) { [weak self] action in self?.perform(action) }
      watchStatus()
    } catch {
      failure = CutFailure(error).report()
    }
  }

  private func preview(_ scope: CutScope) async throws -> CutSnapshot {
    let request = CutRequest(op: ULID.make(), scope: "shared", date: scope.date, segment: scope.segment, start: scope.start,
                             members: scope.members, first: points.first, last: points.last)
    struct Body: Encodable { let v = 1; let request: CutRequest }
    let data = try await api.segmentCut("preview", JSONEncoder().encode(Body(request: request)), expectedBinding: binding)
    return CutSnapshot(try JSONDecoder().decode(CutPreviewReply.self, from: data), request: request, rows: rows)
  }

  private func status(_ op: String, cancel: Bool = false) async throws -> CutStatusReply {
    struct Body: Encodable { let v = 1; let op: String }
    let data = try await api.segmentCut(cancel ? "cancel" : "status", JSONEncoder().encode(Body(op: op)), expectedBinding: binding)
    return try JSONDecoder().decode(CutStatusReply.self, from: data)
  }

  func perform(_ action: CutHost.Action) {
    watch?.cancel()
    // Strong: a cancel sent while the sheet closes must still reach the backend.
    Task { await self.run(action) }
  }

  private func receive(_ reply: CutStatusReply, on host: CutHost) {
    if reply.state == "committed", let plan = host.snapshot, plan.commit.request.op == reply.op {
      replacedRoots = Set(plan.removed.map { $0.id.root })
      rows.removeAll()
      scope = nil
    }
    host.status(op: reply.op, state: reply.state, ready: reply.ready == true, delivery: reply.deliveries)
  }

  private func run(_ action: CutHost.Action) async {
    guard let host else { return }
    switch action {
    case .commit(let commit):
      do {
        let data = try await api.segmentCut("commit", JSONEncoder().encode(commit), timeout: 30, expectedBinding: binding)
        let reply = try JSONDecoder().decode(CutStatusReply.self, from: data)
        receive(reply, on: host)
        if case .receipt = host.phase { watchDelivery(reply.op) }
        else { host.timeout() }
      } catch let error as HubError where error.status != 0 && error.reason != .timedOut {
        host.reject(op: commit.request.op, error: error)
      } catch {
        // No reply: ask about the same operation, never resend blindly.
        host.timeout()
      }
    case .status(let op):
      guard host.snapshot?.commit.request.op == op else { return }
      if host.phase == .confirming || host.phase == .preview {
        watchStatus()
      } else if host.phase == .cancelling, let reply = try? await status(op), reply.op == op {
        receive(reply, on: host)
        // The sheet has already dismissed. Only retry cancellation once, on a verified open preview.
        if reply.state == "preview", let retry = try? await status(op, cancel: true) {
          receive(retry, on: host)
        }
      }
    case .cancel(let op):
      if let reply = try? await status(op, cancel: true) {
        receive(reply, on: host)
      }
      if host.phase == .cancelling { host.timeout() }
    case .reread:
      do {
        guard let scope else { throw HubError(status: 404) }
        host.reload(try await preview(scope))
        watchStatus()
      } catch {
        self.host = nil
        failure = CutFailure(error).report()
      }
    }
  }

  /// Before confirmation wait for preparation. After a lost commit reply, only a terminal
  /// state resolves the operation: a status request can overtake the original commit.
  private func watchStatus() {
    guard !closed, let host, let op = host.snapshot?.commit.request.op else { return }
    let phase = host.phase
    guard phase == .confirming || (phase == .preview && host.snapshot?.ready == false) else { return }
    watch?.cancel()
    watch = Task { [weak self] in
      let deadline = ContinuousClock.now + .seconds(300)
      while !Task.isCancelled, host.phase == phase, host.snapshot?.commit.request.op == op {
        if let reply = try? await self?.status(op), !Task.isCancelled {
          self?.receive(reply, on: host)
          if case .receipt = host.phase { self?.watchDelivery(op); return }
          if host.phase != phase || (phase == .preview && host.snapshot?.ready == true) { return }
        }
        guard !Task.isCancelled else { return }
        // A full preview lifetime without a decision is unknown, never evidence of expiry.
        if ContinuousClock.now >= deadline {
          if phase == .confirming { host.reject(op: op, error: HubError(networkCode: .timedOut)) }
          else { host.preparationTimedOut(op: op) }
          return
        }
        try? await Task.sleep(for: .seconds(phase == .confirming ? 2 : 1))
      }
    }
  }

  /// Each device's state after the receipt, until every one is cleaned or the window closes.
  private func watchDelivery(_ op: String) {
    guard !closed else { return }
    watch?.cancel()
    watch = Task { [weak self] in
      for _ in 0..<120 {
        try? await Task.sleep(for: .seconds(2))
        guard !Task.isCancelled, let self, let host = self.host, case .receipt(let items) = host.phase,
              items.contains(where: { $0.phase != "cleaned" }) else { return }
        guard let reply = try? await self.status(op), !Task.isCancelled else { continue }
        receive(reply, on: host)
      }
    }
  }

  func close() {
    closed = true
    watch?.cancel()
    host?.cancel()
  }
}

/// Registers what a view shows while it shows it, so a committed cut can take it away.
private struct SegmentCutHoldModifier: ViewModifier {
  let kind: SegmentCutWithdrawal.Kind
  let roots: Set<String>
  let withdraw: @MainActor () -> Void
  @State private var hold: SegmentCutWithdrawal.Hold?

  func body(content: Content) -> some View {
    content
      .task(id: roots) {
        hold?.cancel()
        hold = roots.isEmpty ? nil : SegmentCutWithdrawal.shared.hold(kind, roots: roots, withdraw: withdraw)
      }
      .onDisappear {
        hold?.cancel()
        hold = nil
      }
  }
}

extension View {
  func segmentCutHold(_ kind: SegmentCutWithdrawal.Kind, roots: Set<String>,
                      withdraw: @escaping @MainActor () -> Void) -> some View {
    modifier(SegmentCutHoldModifier(kind: kind, roots: roots, withdraw: withdraw))
  }
}

extension ViewerStore {
  func dismissSegmentCut() {
    guard let flow = segmentCutFlow else { return }
    flow.close()
    segmentCutFlow = nil
    guard case .receipt = flow.host?.phase else { return }
    switch path.last {
    case .reviewRecord(let id, _), .markedQuote(let id, _):
      if flow.replacedRoots.contains(id) { path.removeLast() }
    default: break
    }
    refreshContentSoon()
  }
}

extension View {
  /// Outside both the inspector and the navigation subtree keyed by the viewer revision.
  func segmentCutPresentation(_ store: ViewerStore) -> some View {
    sheet(item: Binding(get: { store.segmentCutFlow }, set: { if $0 == nil { store.dismissSegmentCut() } })) { flow in
      SegmentCutSheet(flow: flow) {
        if store.segmentCutFlow === flow { store.dismissSegmentCut() }
      }
    }
  }
}

struct SegmentCutSheet: View {
  @ObservedObject var flow: SegmentCutFlow
  let dismiss: () -> Void

  var body: some View {
    VStack(alignment: .trailing, spacing: 0) {
      if let host = flow.host {
        SegmentCutResult(host: host, dismiss: dismiss)
      } else if let failure = flow.failure {
        Text(failure).padding(24).frame(width: 500, alignment: .leading)
      } else {
        DelayedProgress().padding(24).frame(width: 500)
      }
      if flow.host == nil {
        Button(L10n.text(zh: "关闭", en: "Close")) { dismiss() }
          .buttonStyle(.neutral).keyboardShortcut(.cancelAction).padding([.horizontal, .bottom], 24)
      }
    }
    .background(Palette.paper)
    .task { if flow.host == nil && flow.failure == nil { await flow.start() } }
  }
}

/// Observe the nested object directly. Changing its phase doesn't republish flow.host.
private struct SegmentCutResult: View {
  @ObservedObject var host: CutHost
  let dismiss: () -> Void

  var body: some View {
    VStack(alignment: .trailing, spacing: 0) {
      CutSheet(host: host)
      switch host.phase {
      case .receipt, .failed, .loading:
        Button(L10n.text(zh: "关闭", en: "Close"), action: dismiss)
          .buttonStyle(.neutral).keyboardShortcut(.cancelAction).padding([.horizontal, .bottom], 24)
      default: EmptyView()
      }
    }
    .interactiveDismissDisabled(host.phase == .confirming)
    .onChange(of: host.phase, initial: true) { _, phase in
      if phase == .closed || phase == .cancelling { dismiss() }
    }
  }
}
