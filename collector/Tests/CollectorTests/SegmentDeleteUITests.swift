import AppKit
import CollectorCore
import SwiftUI
import Testing
@testable import Collector

private let rootURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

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
      return CutSnapshot.Recording(device: CutDevice(target: root == "m" ? "书房电脑" : "随身手机", role: "recorder"),
        lines: lines, removed: removed, expired: root == "a")
    }
    let point = sources[0].lines[1].id
    let request = CutRequest(op: changed ? nextOp : firstOp, scope: "shared", date: "2027-01-15", segment: "s1",
      start: "2027-01-15T08:00:00Z", members: scene.roots.map { fixtureID($0.id) }, first: point, last: point)
    let commit = CutCommit(request: request, planMac: String(repeating: changed ? "b" : "a", count: 64), cut: scene.expected.cut)
    return CutSnapshot(commit: commit, recordings: sources,
      copies: [CutDevice(target: "平板", role: "viewer"), CutDevice(target: "旧电脑", role: "viewer"),
               CutDevice(target: "书房备份", role: "backup")], review: ["未能识别的副本"], ready: true)
  }
}

@Suite @MainActor struct SegmentDeleteUITests {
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

  @Test func originalSelectionAndProductionMenu() throws {
    let source = try Example.read().preview().recordings[0]
    let text = source.lines.map(\.text).joined(separator: "\n")
    let ranges = ConversationOriginalText.ranges(in: text, for: Set(source.lines.indices))
    let view = ConversationOriginalTextView()
    let hit = try #require(ranges[1])
    view.configure(text, lines: [.init(row: 1, range: hit, before: nil, editable: true, nameable: true,
      speakers: [.init(label: "我", title: "我")])], editor: nil, edit: { _ in })
    view.setFrameSize(view.transcriptSize(width: 400))
    let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = view
    view.setSelectedRange(NSRange(location: hit.location + 1, length: 2))
    let selected = source.selection(view.selectedRange(), ranges: ranges)
    #expect(selected?.first == source.lines[1].id)
    #expect(selected?.last == source.lines[1].id)
    #expect(source.selection(NSRange(location: 0, length: 0), ranges: ranges) == nil)
    #expect(source.selection(NSRange(location: 0, length: hit.location + 1), ranges: ranges)?.first == source.lines[0].id)
    let rect = try #require(view.sourceRect(for: hit))
    let event = try #require(NSEvent.mouseEvent(with: .rightMouseDown,
      location: view.convert(NSPoint(x: rect.minX + 2, y: rect.midY), to: nil), modifierFlags: [],
      timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
    let menu = try #require(view.menu(for: event))
    let titles = menu.items.map(\.title)
    let index = try #require(titles.firstIndex(of: L10n.editConversationLine))
    #expect(Array(titles[index...]) == [L10n.editConversationLine, L10n.changeConversationSpeaker, L10n.nameConversationParticipant])
    #expect(!titles.contains { $0.contains("删除这") || $0.contains("Delete segment") })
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
    #expect(signed.devices.map(\.target) == ["书房电脑", "随身手机", "平板", "旧电脑", "书房备份"])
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
    #expect(items.map(\.label) == ["已清理","等待连接","需要升级","清理失败","待核对"])
    #expect(host.snapshot == nil)
    try render(host, "success")
    host.status(op: firstOp, state: "committed", delivery: [CutDelivery(device: devices[1], phase: "cleaned")])
    guard case .receipt(let updated) = host.phase else { Issue.record("lost receipt"); return }
    #expect(updated.map(\.label) == ["已清理","已清理","需要升级","清理失败","待核对"])
  }

  @Test func conflictInvalidatesDisplayedCommit() throws {
    let scene = try Example.read()
    let old = scene.preview(), fresh = scene.preview(changed: true)
    var actions: [CutHost.Action] = []
    let host = CutHost(old) { actions.append($0) }
    host.confirm(old.commit)
    host.reject(op: firstOp, code: 409)
    #expect(actions.last == .reread)
    host.reload(fresh)
    host.confirm(old.commit)
    #expect(actions.count == 2)
    #expect(host.changes == [fresh.commit.request.first])
    try render(host, "conflict")
    host.confirm(fresh.commit)
    #expect(actions.last == .commit(fresh.commit))
    host.reject(op: nextOp, code: 429)
    host.confirm(fresh.commit)
    #expect(actions.count == 3)
    #expect(host.snapshot == nil)
  }

  @Test func productionHasNoCutRoute() throws {
    let app = rootURL.appendingPathComponent("collector/Sources/Collector")
    let files = try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
    for case let file as URL in files where file.pathExtension == "swift" {
      let source = try String(contentsOf: file, encoding: .utf8)
      for token in ["audio.cut.", "CutSheet(", "CutHost(", "永久删除这", "删除这段原文"] {
        #expect(!source.contains(token), "\(file.lastPathComponent) exposes \(token)")
      }
    }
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
