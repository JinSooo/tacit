import AppKit
@testable import CollectorCore
import SwiftUI
import Testing
@testable import Collector

private let rootURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

@Suite @MainActor struct SegmentDeleteEntryTests {
  @Test func originalMenuKeepsLineActionsWithoutACutAction() throws {
    let text = "我：蓝色纸船\n对方 1：薄荷蜜罐\n我：纸鹤"
    let ranges = ConversationOriginalText.ranges(in: text, for: [0, 1, 2])
    let view = ConversationOriginalTextView()
    let hit = try #require(ranges[1])
    view.configure(text, lines: [.init(row: 1, range: hit, before: nil, editable: true, nameable: true,
      speakers: [.init(label: "我", title: "我")])], editor: nil, edit: { _ in })
    view.setFrameSize(view.transcriptSize(width: 400))
    let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = view
    view.setSelectedRange(NSRange(location: hit.location + 1, length: 2))
    let menu = try #require(view.menu(for: try rightClick(view, window, hit)))
    let titles = menu.items.map(\.title)
    let index = try #require(titles.firstIndex(of: L10n.editConversationLine))
    #expect(Array(titles[index...]) == [L10n.editConversationLine, L10n.changeConversationSpeaker, L10n.nameConversationParticipant])
    #expect(!titles.contains { $0.contains("删除这") || $0.contains("Delete this part") })
  }
}

@MainActor func rightClick(_ view: ConversationOriginalTextView, _ window: NSWindow, _ range: NSRange) throws -> NSEvent {
  let rect = try #require(view.sourceRect(for: range))
  return try #require(NSEvent.mouseEvent(with: .rightMouseDown,
    location: view.convert(NSPoint(x: rect.minX + 2, y: rect.midY), to: nil), modifierFlags: [],
    timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
}

private func fixtureID(_ alias: String) -> String {
  String(repeating: "0", count: 25) + alias.uppercased()
}
private let firstOp = fixtureID("1"), nextOp = fixtureID("2")

// Only scene is a UI vector. Audio, recovery, quota and replay are tested by M/A/H/S.
private struct Example: Decodable {
  struct Scene: Decodable {
    struct Line: Decodable { let id, root, text: String; let line: Int; let span: [Int64] }
    struct Expected: Decodable { let removedLines: [String]; let cut: [Int64] }
    struct Root: Decodable { let id, revision: String }
    struct Correction: Decodable { let root, replace: String; let line: Int }
    let lines: [Line]
    let roots: [Root]
    let corrections: [Correction]
    let expected: Expected
  }
  let scene: Scene

  static func read() throws -> Example {
    try JSONDecoder().decode(Self.self, from: Data(contentsOf: rootURL.appendingPathComponent("schema/fixtures/segment-delete.json")))
  }

  func preview(changed: Bool = false) -> CutSnapshot {
    let names = ["m": "书房电脑", "a": "随身手机", "pad": "平板", "old": "旧电脑", "archive": "书房备份"]
    let sources = ["m", "a"].map { root in
      let revision = changed && root == "m" ? "d" : scene.roots.first { $0.id == root }!.revision
      let rows = scene.lines.filter { $0.root == root }
      let lines = rows.map { row in
        let edit = scene.corrections.first { $0.root == root && $0.line == row.line }
        return CutSnapshot.Line(id: CutPoint(root: fixtureID(root), revision: fixtureID(revision), line: row.line),
          speaker: root == "m" ? "我" : "对方 1",
          text: changed && row.id == "m1" ? "蓝色的纸船" : edit?.replace ?? row.text,
          span: row.span[0]..<row.span[1])
      }
      let removed = Set(zip(rows, lines).filter { scene.expected.removedLines.contains($0.0.id) }.map { $0.1.id })
      return CutSnapshot.Recording(device: CutDevice(target: root, role: "recorder", names: names),
        lines: lines, removed: removed, expired: root == "a")
    }
    let point = sources[0].lines[1].id
    let request = CutRequest(op: changed ? nextOp : firstOp, scope: "shared", date: "2027-01-15", segment: "s1",
      start: "2027-01-15T08:00:00Z", members: scene.roots.map { fixtureID($0.id) }, first: point, last: point)
    let commit = CutCommit(request: request, planMac: String(repeating: changed ? "b" : "a", count: 64), cut: scene.expected.cut)
    return CutSnapshot(commit: commit, recordings: sources,
      copies: [CutDevice(target: "pad", role: "viewer", names: names), CutDevice(target: "old", role: "viewer", names: names),
               CutDevice(target: "archive", role: "backup", names: names)], review: ["未能识别的副本"], ready: true)
  }
}

@Suite @MainActor struct SegmentDeleteUITests {
  @Test func previewAndReceiptDistinguishNamesakesWithoutChangingTargets() throws {
    let request = try Example.read().preview().commit.request
    let names = ["win-aaaa2222": "会议室", "win-bbbb2222": "会议室"]
    let targets = names.keys.sorted().reversed()
    let preview = CutPreviewReply(op: request.op, state: "preview", planMac: "test", cut: [1, 2],
      copies: targets.map { .init(target: $0, role: "viewer") }, targets: [], ready: true, devices: names)
    let plan = CutSnapshot(preview, request: request, rows: [])
    let receipt = CutStatusReply(op: request.op, state: "committed",
      delivery: targets.map { .init(target: $0, role: "viewer", phase: "cleaned", error_code: nil) },
      ready: true, devices: names)
    #expect(plan.commit.request == request)
    #expect(plan.copies.map(\.name) == ["2 · 会议室", "1 · 会议室"])
    #expect(receipt.deliveries.map(\.device) == plan.copies)
    #expect(plan.copies.map(\.target) == Array(targets))
  }

  private func render(_ host: CutHost, _ state: String) throws {
    let folder = rootURL.appendingPathComponent(".t3-dispatch/u-shots")
    guard FileManager.default.fileExists(atPath: folder.path) else { return }
    for scheme in [ColorScheme.light, .dark] {
      let name = scheme == .light ? "light" : "dark"
      let renderer = ImageRenderer(content: CutSheet(host: host).environment(\.colorScheme, scheme))
      renderer.scale = 2
      let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
      let data = try #require(bitmap.representation(using: .png, properties: [:]))
      try data.write(to: folder.appendingPathComponent("mac-\(name)-\(state).png"))
    }
  }

  @Test func previewRoundsOnlyDisplayedTimesToTenths() throws {
    let plan = try Example.read().preview()
    let commit = CutCommit(request: plan.commit.request, planMac: plan.commit.planMac, cut: [17_126_970, 59_989_016])
    let preview = CutSnapshot(commit: commit, recordings: plan.recordings, copies: [], review: [], ready: true)
    #expect(preview.interval == "00:17.1 – 01:00.0")
    #expect(preview.commit.cut == [17_126_970, 59_989_016])
  }

  @Test func expansionAndReceipt() throws {
    let plan = try Example.read().preview()
    var sent: [CutHost.Action] = []
    let source = plan.recordings[0]
    let text = source.lines.map(\.text).joined(separator: "\n")
    let ranges = ConversationOriginalText.ranges(in: text, for: Set(source.lines.indices))
    let view = ConversationOriginalTextView()
    view.setTranscript(text)
    view.setSelectedRange(try #require(ranges[1]))
    var requested: [CutPoint] = []
    func start(online: Bool, paired: Bool) -> CutHost? {
      CutHost.begin(online: online, paired: paired, source: source, view: view, ranges: ranges,
        preview: { first, last in requested = [first, last]; return plan }, send: { sent.append($0) })
    }
    #expect(start(online: false, paired: true) == nil)
    #expect(start(online: true, paired: false) == nil)
    #expect(requested.isEmpty)
    let host = try #require(start(online: true, paired: true))
    #expect(requested == [plan.commit.request.first, plan.commit.request.last])
    #expect(plan.recordings.map { $0.context.map(\.id.line) } == [[0,1,2], [0,1,2]])
    #expect(plan.count == 2)
    #expect(plan.removed.map(\.text) == ["蓝色纸船", "薄荷蜜罐"])
    #expect(plan.interval == "00:02.4 – 00:03.6")
    try render(host, "preview")
    host.confirm(plan.commit)
    host.confirm(plan.commit)
    host.cancel()
    #expect(host.phase == .confirming)
    #expect(sent == [.commit(plan.commit)])
    guard case .commit(let wire) = sent.first else { Issue.record("missing commit"); return }
    #expect(wire.request.members == ["m", "a", "n"].map(fixtureID))
    #expect(wire.request.first == CutPoint(root: fixtureID("m"), revision: fixtureID("c"), line: 1))
    #expect(wire.cut == [2400000,3600000])
    // The fake service resolves the MAC to its immutable plan, just as 6.14 does.
    let signed = try #require([plan.commit.planMac: plan][wire.planMac])
    #expect(signed.removed.map(\.id) == [CutPoint(root: fixtureID("m"), revision: fixtureID("c"), line: 1), CutPoint(root: fixtureID("a"), revision: fixtureID("a"), line: 1)])
    #expect(signed.devices.map(\.name) == ["书房电脑", "随身手机", "平板", "旧电脑", "书房备份"])
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(wire)) as? [String: Any])
    #expect(Set(json.keys) == ["v", "request", "planMac", "cut"])
    try render(host, "confirming")
    host.timeout()
    #expect(sent.last == .status(firstOp))
    host.status(op: "other", state: "committed")
    host.status(op: firstOp, state: "preview")
    #expect(host.phase == .confirming)
    let devices = plan.devices
    host.status(op: firstOp, state: "committed", delivery: [
      CutDelivery(device: devices[0], phase: "cleaned"), CutDelivery(device: devices[1], phase: "pending"),
      CutDelivery(device: devices[2], phase: "pending", error: "upgrade_required"),
      CutDelivery(device: devices[3], phase: "blocked", error: "storage")])
    guard case .receipt(let items) = host.phase else { Issue.record("no receipt"); return }
    #expect(items.map(\.label) == [CutText.cleaned, CutText.waiting, CutText.upgrade, CutText.failed, CutText.review])
    #expect(host.snapshot == nil)
    try render(host, "success")
    host.status(op: firstOp, state: "committed", delivery: [CutDelivery(device: devices[1], phase: "cleaned")])
    guard case .receipt(let updated) = host.phase else { Issue.record("lost receipt"); return }
    #expect(updated.map(\.label) == [CutText.cleaned, CutText.cleaned, CutText.upgrade, CutText.failed, CutText.review])
  }

  @Test func conflictInvalidatesDisplayedCommit() throws {
    let scene = try Example.read()
    let old = scene.preview(), fresh = scene.preview(changed: true)
    var actions: [CutHost.Action] = []
    let host = CutHost(old) { actions.append($0) }
    host.confirm(old.commit)
    host.reject(op: firstOp, error: HubError(status: 409))
    #expect(actions.last == .reread)
    host.reload(fresh)
    host.confirm(old.commit)
    #expect(actions.count == 2)
    #expect(host.changes == [fresh.commit.request.first])
    try render(host, "conflict")
    host.confirm(fresh.commit)
    #expect(actions.last == .commit(fresh.commit))
    host.reject(op: nextOp, error: HubError(status: 429))
    host.confirm(fresh.commit)
    #expect(actions.count == 3)
    #expect(host.snapshot == nil)
  }

  @Test func lostPreparationChecksTheSameOperationAndExpiredPreviewsRequireFreshConsent() throws {
    let scene = try Example.read()
    var plan = scene.preview()
    plan.ready = false
    let replacement = scene.preview(changed: true)
    var sent: [CutHost.Action] = []
    let host = CutHost(plan) { sent.append($0) }
    host.preparationTimedOut(op: nextOp)
    #expect(host.phase == .preview)
    host.preparationTimedOut(op: firstOp)
    #expect(host.phase == .previewDelayed)
    try render(host, "delayed")
    host.confirm(plan.commit)
    host.retryPreview()
    host.retryPreview()
    #expect(sent == [.status(firstOp)])
    host.status(op: firstOp, state: "expired")
    #expect(host.phase == .previewExpired)
    try render(host, "expired")
    host.retryPreview()
    host.retryPreview()
    host.reload(replacement)
    host.status(op: firstOp, state: "expired")
    host.confirm(plan.commit)
    #expect(host.phase == .preview && sent == [.status(firstOp), .reread])
    host.confirm(replacement.commit)
    #expect(sent.last == .commit(replacement.commit))
  }

  @Test func delayedPreparationCanResumeOrCancelWithoutSubmittingDeletion() throws {
    var plan = try Example.read().preview()
    plan.ready = false
    var sent: [CutHost.Action] = []
    let host = CutHost(plan) { sent.append($0) }
    host.preparationTimedOut(op: firstOp)
    host.retryPreview()
    host.status(op: firstOp, state: "preview", ready: true)
    host.preparationTimedOut(op: firstOp)
    #expect(host.phase == .preview && host.snapshot?.canConfirm == true)
    host.cancel()
    #expect(sent == [.status(firstOp), .cancel(firstOp)])
    let waiting = CutHost(plan) { sent.append($0) }
    waiting.preparationTimedOut(op: firstOp)
    waiting.cancel()
    waiting.retryPreview()
    #expect(waiting.phase == .cancelling && sent == [.status(firstOp), .cancel(firstOp), .cancel(firstOp)])
  }

  @Test func waitingAndCancel() throws {
    var plan = try Example.read().preview()
    plan.ready = false
    var sent: [CutHost.Action] = []
    let host = CutHost(plan) { sent.append($0) }
    host.confirm(plan.commit)
    #expect(sent.isEmpty)
    host.status(op: firstOp, state: "preview", ready: true)
    #expect(host.snapshot?.canConfirm == true)
    host.cancel()
    host.confirm(plan.commit)
    host.timeout()
    host.status(op: firstOp, state: "cancelled")
    #expect(host.phase == .closed)
    #expect(sent == [.cancel(firstOp), .status(firstOp)])
  }
}

/// The real window: selection → preview → confirm → per-device status, against a scripted backend.
@Suite @MainActor struct SegmentCutWindowTests {
  private static let rootA = fixtureID("m"), revisionA = fixtureID("c"), recordB = fixtureID("b")

  private func detail() throws -> ConversationDetail {
    let wire: [String: Any] = [
      "id": "fixture", "record_ids": [Self.rootA], "state": "short", "start": "2027-01-15T08:00:00Z",
      "end": "2027-01-15T08:00:06Z", "points": [], "turns": [],
      "records": [["id": Self.rootA, "revision_id": Self.revisionA, "segment_cut": true, "t_start": "2027-01-15T08:00:00Z",
                   "body": "[08:00:00] 我：蓝色纸船\n\n[08:00:02] 对方 1：薄荷蜜罐\n[08:00:04] 我：纸鹤"]],
    ]
    return try HubJSON.decoder().decode(ConversationDetail.self, from: JSONSerialization.data(withJSONObject: wire))
  }

  @Test func menuRequiresRegistrationForEverySelectedTranscript() throws {
    let records = """
      [{"id":"a","t_start":"2027-01-15T08:00:00Z","body":"我：纸船","segment_cut":true},
       {"id":"b","t_start":"2027-01-15T08:00:02Z","body":"我：风筝"},
       {"id":"c","t_start":"2027-01-15T08:00:04Z","body":"我：花灯","segment_cut":true}]
      """
    let rows = try HubJSON.decoder().decode([ConversationDetail.Raw].self, from: Data(records.utf8)).map {
      ConversationTranscript.RawLine(record: $0, index: 0, text: $0.body, before: nil)
    }
    let text = rows.map(\.text).joined(separator: "\n")
    let ranges = ConversationOriginalText.ranges(in: text, for: Set(rows.indices))
    let view = ConversationOriginalTextView()
    view.configure(text, lines: [], editor: nil, edit: { _ in })
    view.cutSelection = { range in
      guard SegmentCutFlow.points(range, rows: rows, ranges: ranges) != nil else { return nil }
      return {}
    }
    view.setFrameSize(view.transcriptSize(width: 400))
    let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = view
    func offersCut(_ range: NSRange) throws -> Bool {
      view.setSelectedRange(range)
      return try #require(view.menu(for: rightClick(view, window, range))).items.contains { $0.title == CutText.menu }
    }
    let first = try #require(ranges[0]), middle = try #require(ranges[1]), last = try #require(ranges[2])
    #expect(try offersCut(first))
    #expect(try !offersCut(middle))
    #expect(try !offersCut(NSUnionRange(first, last)))
  }

  @Test func menuOffersDeleteOnlyForASelectionAndLast() throws {
    let rows = ConversationTranscript(try detail()).rawRows
    let text = rows.map(\.text).joined(separator: "\n")
    let ranges = ConversationOriginalText.ranges(in: text, for: Set(rows.indices))
    let view = ConversationOriginalTextView()
    let hit = try #require(ranges[2])
    view.configure(text, lines: [.init(row: 2, range: hit, before: nil, editable: true)], editor: nil, edit: { _ in })
    var asked: [NSRange] = []
    view.cutSelection = { range in { asked.append(range) } }
    view.setFrameSize(view.transcriptSize(width: 400))
    let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = view
    view.setSelectedRange(NSRange(location: hit.location, length: 0))
    #expect(!(try #require(view.menu(for: rightClick(view, window, hit)))).items.contains { $0.title == CutText.menu })
    let selection = NSRange(location: try #require(ranges[0]).location + 2, length: hit.location - 1)
    view.setSelectedRange(selection)
    let menu = try #require(view.menu(for: rightClick(view, window, hit)))
    #expect(menu.items.last?.title == CutText.menu)
    #expect(menu.items.dropLast().last?.isSeparatorItem == true)
    let item = try #require(menu.items.last)
    _ = (item.target as? NSObject)?.perform(item.action, with: item)
    #expect(asked == [selection])
    // The selection crosses a blank line: first and last spoken lines, by LF line of this revision.
    let points = try #require(SegmentCutFlow.points(selection, rows: rows, ranges: ranges))
    #expect(points.first == CutPoint(root: Self.rootA, revision: Self.revisionA, line: 0))
    #expect(points.last == CutPoint(root: Self.rootA, revision: Self.revisionA, line: 2))
    #expect(SegmentCutFlow.points(NSRange(location: hit.location, length: 0), rows: rows, ranges: ranges) == nil)
  }

  @Test func missingSegmentIDRequiresExactlyOneContainingDraftOrFormalItem() throws {
    let date = "2027-01-15", start = date + "T08:00:00Z"
    func item(_ id: String, _ members: [String]) -> [String: Any] {
      ["id": id, "title": "纸船", "description": "折纸", "excerpt": "折纸", "t_start": start,
       "t_end": date + "T08:00:06Z", "record_ids": members, "active_seconds": 6,
       "sources": ["mac.audio"], "evidence": [], "apps": []]
    }
    let draft = item("d1", [Self.recordB, Self.rootA]), formal = item("s1", [Self.rootA])
    let other = item("s2", [Self.recordB])
    func resolve(_ drafts: [[String: Any]], _ items: [[String: Any]], id: String? = nil) throws -> CutScope {
      let diary = try HubAPI.decodeDiary(JSONSerialization.data(withJSONObject: [
        "date": date, "drafts": drafts, "detail": ["items": items],
      ]))
      return try SegmentCutFlow.resolveScope(location: .init(date: date, segmentId: id), diary: diary,
                                             binding: .local, record: Self.rootA)
    }
    #expect(try resolve([draft], [other]) == CutScope(date: date, segment: "d1", start: start, members: [Self.recordB, Self.rootA]))
    #expect(try resolve([], [formal]).segment == "s1")
    #expect(throws: HubError.self) { try resolve([], [other]) }
    #expect(throws: HubError.self) { try resolve([draft], [formal]) }
    #expect(throws: HubError.self) { try resolve([draft], [], id: "missing") }
    #expect(try resolve([draft], [formal], id: "s1").segment == "s1")
  }

  @Test(arguments: AppLanguage.allCases)
  func previewFailureExplainsTheCauseWithoutEchoingServerText(language: AppLanguage) async {
    let point = CutPoint(root: Self.rootA, revision: Self.revisionA, line: 2)
    let cases = [
      ("needs_review", 409, "每句话的准确位置", "line timings"),
      ("busy", 409, "稍后再试", "Try again later"),
      ("not_found", 404, "还在整理", "still being organized"),
      ("接口不存在", 404, "不支持", "doesn’t support"),
      ("设备操作无效", 400, "不支持", "doesn’t support"),
      ("fictional private transcript", 500, "无法核对", "Couldn’t verify"),
    ]
    for (code, status, zh, en) in cases {
      let api = HubAPI(base: { URL(string: "http://unused.test")! }, token: { nil }, deviceAction: { _, _, _, _ in
        throw HubError(serviceMessage: code, status: status)
      })
      let flow = SegmentCutFlow(api: api, binding: .local, rows: [], first: point, last: point) { _, _, _ in
        CutScope(date: "2027-01-15", segment: "s1", start: "2027-01-15T08:00:00Z", members: [Self.rootA])
      }
      await AppLanguage.$scopedLanguage.withValue(language) { await flow.start() }
      #expect(flow.failure?.contains(language == .zh ? zh : en) == true)
      #expect(flow.failure?.contains(code) == false)
      #expect(flow.host == nil)
    }
  }

  private struct WindowContent: View {
    let store: ViewerStore
    var body: some View {
      Text(store.path.isEmpty ? "时间线" : "对话")
        .id(store.revision).frame(width: 720, height: 540)
        .segmentCutPresentation(store)
    }
  }

  private func readyFlow(_ response: @escaping @MainActor (String, String) throws -> String) throws -> (HubAPI, SegmentCutFlow) {
    let rows = ConversationTranscript(try detail()).rawRows
    let api = HubAPI(base: { URL(string: "http://unused.test")! }, token: { nil }, deviceAction: { op, body, _, _ in
      let id = body["request"]?.objectValue?["op"]?.stringValue ?? body["op"]?.stringValue ?? ""
      let state = try await MainActor.run { try response(op, id) }
      var reply: [String: Any] = ["op": id, "state": state]
      if op == "audio.cut.preview" {
        reply = ["op": id, "state": state, "planMac": "fixture", "ready": true, "copies": [],
                 "cut": [2_000_000, 4_000_000], "targets": [["root": Self.rootA, "revision": Self.revisionA,
                  "owner": "mac", "audio": "mapped", "removed": [["line": 2, "span": [2_000_000, 4_000_000]]]]]]
      } else if state == "preview" {
        reply["ready"] = true
      } else if state == "committed" {
        reply["delivery"] = [["target": "mac", "role": "recorder", "phase": op == "audio.cut.commit" ? "pending" : "cleaned"]]
      }
      let data = try JSONSerialization.data(withJSONObject: reply)
      return DeviceResponsePayload(status: 200, body: try JSONDecoder().decode([String: DeviceJSON].self, from: data), bodyData: data)
    }, hubRoute: { .local })
    let point = CutPoint(root: Self.rootA, revision: Self.revisionA, line: 2)
    let flow = SegmentCutFlow(api: api, binding: .local, rows: rows, first: point, last: point) { _, _, _ in
      CutScope(date: "2027-01-15", segment: "s1", start: "2027-01-15T08:00:00Z", members: [Self.rootA])
    }
    return (api, flow)
  }

  private func withCutWindow(_ exercise: (ViewerStore, NSWindow, CutHost) async throws -> Void) async throws {
    var calls: [String] = []
    let (api, flow) = try readyFlow { action, _ in
      calls.append(action)
      switch action {
      case "audio.cut.preview": return "preview"
      case "audio.cut.cancel": return "cancelled"
      case "audio.cut.commit", "audio.cut.status": return "committed"
      default: throw HubError(status: 400)
      }
    }
    let store = ViewerStore(api: api, device: "mac", controls: nil)
    store.path = [.reviewRecord(Self.rootA)]
    let window = NSWindow(contentViewController: NSHostingController(rootView: WindowContent(store: store)))
    window.isReleasedWhenClosed = false
    window.alphaValue = 0
    window.orderBack(nil)
    defer { window.orderOut(nil); window.close() }
    store.segmentCutFlow = flow
    for _ in 0..<100 where flow.host == nil || window.attachedSheet == nil { try await Task.sleep(for: .milliseconds(20)) }
    try #require(window.attachedSheet != nil)
    let host = try #require(flow.host)
    try await exercise(store, window, host)
    for _ in 0..<100 where window.attachedSheet != nil { try await Task.sleep(for: .milliseconds(20)) }
    #expect(store.segmentCutFlow == nil && window.attachedSheet == nil)
    if host.phase == .closed { #expect(calls == ["audio.cut.preview", "audio.cut.cancel"]) }
  }

  @Test func receiptSurvivesWithdrawalUntilUserClosesWindowSheet() async throws {
    try await withCutWindow { store, window, host in
      let sheet = try #require(window.attachedSheet)
      host.confirm(try #require(host.snapshot?.commit))
      for _ in 0..<100 where host.phase == .confirming { try await Task.sleep(for: .milliseconds(20)) }
      guard case .receipt(let pending) = host.phase else { Issue.record("missing receipt"); return }
      #expect(pending.first?.label == CutText.waiting)
      store.revision += 1
      for _ in 0..<200 {
        if case .receipt(let devices) = host.phase, devices.first?.label == CutText.cleaned { break }
        try await Task.sleep(for: .milliseconds(20))
      }
      guard case .receipt(let devices) = host.phase else { Issue.record("receipt lost"); return }
      #expect(devices.first?.label == CutText.cleaned)
      #expect(window.attachedSheet === sheet && store.segmentCutFlow?.host === host)
      #expect(host.snapshot == nil)
      store.dismissSegmentCut()
      #expect(store.path.isEmpty)
    }
  }

  @Test func cancelClosesWindowSheetWithoutLeavingTheConversation() async throws {
    try await withCutWindow { store, _, host in
      host.cancel()
      for _ in 0..<100 where host.phase != .closed { try await Task.sleep(for: .milliseconds(20)) }
      #expect(host.phase == .closed)
      #expect(store.path == [.reviewRecord(Self.rootA)])
    }
  }

  @Test(arguments: ["committed", "cancelled", "expired"])
  func lostCommitKeepsCheckingTheOriginalPreviewUntilDecided(terminal: String) async throws {
    var calls: [String] = [], ids = Set<String>()
    let (_, flow) = try readyFlow { action, id in
      calls.append(action)
      ids.insert(id)
      if action == "audio.cut.commit" { throw HubError(networkCode: .timedOut) }
      return calls.count < 4 ? "preview" : terminal
    }
    defer { flow.close() }
    await flow.start()
    let host = try #require(flow.host), commit = try #require(host.snapshot?.commit)
    host.confirm(commit)
    host.confirm(commit)
    for _ in 0..<200 where host.phase == .confirming { try await Task.sleep(for: .milliseconds(20)) }
    #expect(calls == ["audio.cut.preview", "audio.cut.commit", "audio.cut.status", "audio.cut.status"])
    #expect(ids == [commit.request.op])
    #expect(host.snapshot == nil)
    if terminal == "committed" {
      guard case .receipt(let items) = host.phase else { Issue.record("missing receipt"); return }
      #expect(items.first?.phase == "cleaned")
      #expect(flow.replacedRoots == [Self.rootA])
    } else {
      #expect(host.phase == .closed)
      #expect(flow.replacedRoots.isEmpty)
    }
  }

  @Test(arguments: ["preview", "committed", "cancelled", "expired"])
  func lostCancelAfterDismissalOnlyRetriesAnOpenPreview(state: String) async throws {
    var calls: [String] = [], ids = Set<String>()
    let (_, flow) = try readyFlow { action, id in
      calls.append(action)
      ids.insert(id)
      switch action {
      case "audio.cut.preview": return "preview"
      case "audio.cut.cancel" where calls.count == 2: throw HubError(networkCode: .timedOut)
      case "audio.cut.status": return state
      default: return "cancelled"
      }
    }
    await flow.start()
    let host = try #require(flow.host), op = try #require(host.snapshot?.commit.request.op)
    host.cancel()
    flow.close()
    for _ in 0..<100 where host.phase == .cancelling { try await Task.sleep(for: .milliseconds(20)) }
    #expect(calls == ["audio.cut.preview", "audio.cut.cancel", "audio.cut.status"] + (state == "preview" ? ["audio.cut.cancel"] : []))
    #expect(ids == [op])
    if state == "committed" {
      guard case .receipt = host.phase else { Issue.record("lost a committed operation"); return }
      #expect(flow.replacedRoots == [Self.rootA])
    } else {
      #expect(host.phase == .closed)
      #expect(flow.replacedRoots.isEmpty)
    }
  }

  @Test(arguments: ["commit", "cancel"])
  func closingDuringFailedStatusStopsFurtherQueries(action: String) async throws {
    var calls: [String] = []
    let (_, flow) = try readyFlow { action, _ in
      calls.append(action)
      if action == "audio.cut.preview" { return "preview" }
      if calls.count <= 3 { throw HubError(networkCode: .timedOut) }
      return "committed"
    }
    await flow.start()
    let host = try #require(flow.host)
    if action == "commit" { host.confirm(try #require(host.snapshot?.commit)) }
    else { host.cancel() }
    for _ in 0..<100 where calls.count < 3 { try await Task.sleep(for: .milliseconds(20)) }
    flow.close()
    try await Task.sleep(for: .milliseconds(2200))
    #expect(calls == ["audio.cut.preview", "audio.cut." + action, "audio.cut.status"])
    #expect(flow.replacedRoots.isEmpty)
  }

  @Test func previewConfirmTimeoutAndReceipts() async throws {
    let rows = ConversationTranscript(try detail()).rawRows
    var calls: [(String, [String: DeviceJSON])] = []
    var commitTimesOut = true
    func payload(_ object: [String: Any]) throws -> DeviceResponsePayload {
      let data = try JSONSerialization.data(withJSONObject: object)
      return DeviceResponsePayload(status: 200, body: try JSONDecoder().decode([String: DeviceJSON].self, from: data), bodyData: data)
    }
    let api = HubAPI(base: { URL(string: "http://unused.test")! }, token: { nil }, busyRetryDelays: [], deviceAction: { op, body, _, _ in
      calls.append((op, body))
      switch op {
      case "audio.cut.preview":
        let request = try #require(body["request"]?.objectValue)
        return try payload(["op": request["op"]!.stringValue!, "state": "preview", "planMac": String(repeating: "a", count: 64),
          "cut": [2_000_000, 4_000_000], "deleted_count": 3, "ready": false, "expires": 1,
          "devices": ["mac-abcdefgh": "工作电脑", "archive": "书房备份", "pad": "平板"],
          "copies": [["target": "archive", "role": "backup"], ["target": "old", "role": "unverified"], ["target": "pad", "role": "viewer"]],
          "targets": [["root": Self.rootA, "revision": Self.revisionA, "owner": "mac-abcdefgh", "manifest": "m", "generation": 0,
                       "audio": "mapped", "samples": [], "removed": [["line": 2, "span": [2_000_000, 4_000_000]]]]]])
      case "audio.cut.commit":
        if commitTimesOut { commitTimesOut = false; throw HubError(networkCode: .timedOut) }
        throw HubError(status: 500)
      case "audio.cut.status":
        let op = try #require(body["op"]?.stringValue)
        let committed = calls.contains { $0.0 == "audio.cut.commit" }
        return try payload(["op": op, "state": committed ? "committed" : "preview", "ready": true, "seq": 1,
          "devices": ["mac-abcdefgh": "书房电脑", "pad": "  "],
          "delivery": [["target": "mac-abcdefgh", "role": "recorder", "seq": 1, "phase": "cleaned"],
                       ["target": "pad", "role": "viewer", "seq": 1, "phase": "pending"]]])
      default: throw HubError(status: 400)
      }
    }, hubRoute: { .local })
    let first = CutPoint(root: Self.rootA, revision: Self.revisionA, line: 2)
    let flow = SegmentCutFlow(api: api, binding: .local, rows: rows, first: first, last: first) { _, _, _ in
      CutScope(date: "2027-01-15", segment: "s1", start: "2027-01-15T08:00:00Z", members: [Self.rootA])
    }
    await flow.start()
    let host = try #require(flow.host)
    var snapshot = try #require(host.snapshot)
    #expect(snapshot.removed.map(\.text) == ["薄荷蜜罐"])
    #expect(snapshot.count == 1)
    #expect(snapshot.unverified == [CutText.otherDevice])
    #expect(snapshot.recordings.first?.device.name == "工作电脑")
    #expect(snapshot.copies.filter { $0.role == "backup" }.map(\.name) == ["书房备份"])
    #expect(!snapshot.canConfirm)
    let request = try #require(calls.first?.1["request"]?.objectValue)
    #expect(Set(request.keys) == ["op", "scope", "date", "segment", "start", "members", "first", "last"])
    // Recorders are still preparing: the button waits for "ready".
    for _ in 0..<40 where host.snapshot?.ready != true { try await Task.sleep(for: .milliseconds(50)) }
    snapshot = try #require(host.snapshot)
    #expect(snapshot.canConfirm)
    host.confirm(snapshot.commit)
    host.confirm(snapshot.commit)
    for _ in 0..<60 { if case .receipt = host.phase { break }; try await Task.sleep(for: .milliseconds(50)) }
    // The commit timed out once: the window asked about the same operation instead of resending.
    #expect(calls.filter { $0.0 == "audio.cut.commit" }.count == 1)
    guard case .receipt(let items) = host.phase else { Issue.record("no receipt"); return }
    #expect(items.first { $0.device.target == "mac-abcdefgh" }?.label == CutText.cleaned)
    #expect(items.first { $0.device.target == "mac-abcdefgh" }?.device.name == "书房电脑")
    #expect(items.first { $0.device.target == "pad" }?.device.name == CutText.otherDevice)
    #expect(items.first { $0.device.target == "pad" }?.label == CutText.waiting)
    #expect(items.first { $0.device.target == "old" }?.label == CutText.review)
    flow.close()
  }
}
