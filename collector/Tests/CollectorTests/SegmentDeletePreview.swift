import AppKit
import SwiftUI
@testable import Collector

// Only the test bundle owns the UI and the injected 6.14 exchange. Text is resolved
// locally by (root, revision, LF line), never included in a command or receipt.
struct CutPoint: Codable, Hashable {
  let root, revision: String
  let line: Int
}

struct CutRequest: Codable, Equatable {
  let op, scope, date, segment, start: String
  let members: [String]
  let first, last: CutPoint
}

struct CutCommit: Encodable, Equatable {
  let v = 1
  let request: CutRequest
  let planMac: String
  let cut: [Int64]
}

struct CutDevice: Hashable {
  let target, role: String
}

struct CutDelivery: Equatable {
  let device: CutDevice
  let phase: String
  var error: String? = nil

  var label: String {
    switch error {
    case "upgrade_required": return "需要升级"
    case "needs_review": return "待核对"
    case "storage", "key_unavailable": return "清理失败"
    case nil, "busy":
      switch phase {
      case "cleaned": return "已清理"
      case "pending", "blocked", "switched": return "等待连接"
      default: return "待核对"
      }
    default: return "待核对"
    }
  }
}

struct CutSnapshot {
  struct Line: Equatable {
    let id: CutPoint
    let speaker, text: String
    let span: Range<Int64>
  }
  struct Recording: Equatable {
    let device: CutDevice
    let lines: [Line]
    let removed: Set<CutPoint>
    let expired: Bool

    var context: [Line] {
      let hits = lines.indices.filter { removed.contains(lines[$0].id) }
      let visible = Set(hits.flatMap { [$0 - 1, $0, $0 + 1] })
      return lines.indices.filter(visible.contains).map { lines[$0] }
    }
  }
  let commit: CutCommit
  let recordings: [Recording]
  let copies: [CutDevice]
  let review: [String]
  var ready: Bool
  var devices: [CutDevice] { recordings.map(\.device) + copies }
  var removed: [Line] { recordings.flatMap { source in source.lines.filter { source.removed.contains($0.id) } } }
  var count: Int { removed.count }
  var canConfirm: Bool {
    let ids = Set(removed.map(\.id))
    return ready && !ids.isEmpty && ids.count == count &&
      ids.contains(commit.request.first) && ids.contains(commit.request.last) &&
      recordings.allSatisfy { $0.removed.isSubset(of: Set($0.lines.map(\.id))) }
  }
  var interval: String {
    commit.cut.map { us in
      let fraction = String(format: "%06lld", us % 1_000_000).replacingOccurrences(of: "0+$", with: "", options: .regularExpression)
      return String(format: "%02lld:%02lld", us / 60_000_000, us / 1_000_000 % 60) + (fraction.isEmpty ? "" : "." + fraction)
    }.joined(separator: " – ")
  }
}

@MainActor final class CutHost: ObservableObject {
  enum Action: Equatable {
    case commit(CutCommit), status(String), cancel(String), reread
  }
  enum Phase: Equatable {
    case preview, confirming, cancelling, loading, closed, failed(String), receipt([CutDelivery])
  }
  @Published private(set) var phase = Phase.preview
  private(set) var snapshot: CutSnapshot?
  private(set) var changes = Set<CutPoint>()
  private(set) var conflict = false
  private var receiptOp: String?
  private let send: (Action) -> Void

  static func begin(online: Bool, paired: Bool, source: CutSnapshot.Recording,
                    view: ConversationOriginalTextView, ranges: [Int: NSRange],
                    preview: (CutPoint, CutPoint) -> CutSnapshot?,
                    send: @escaping (Action) -> Void) -> CutHost? {
    guard online, paired, let points = source.selection(view.selectedRange(), ranges: ranges),
          let plan = preview(points.first, points.last),
          plan.commit.request.first == points.first, plan.commit.request.last == points.last else { return nil }
    return CutHost(plan, send: send)
  }

  init(_ preview: CutSnapshot, send: @escaping (Action) -> Void) {
    snapshot = preview
    self.send = send
  }

  func confirm(_ displayed: CutCommit) {
    guard phase == .preview, let snapshot, snapshot.canConfirm, snapshot.commit == displayed else { return }
    phase = .confirming
    send(.commit(displayed))
  }

  func cancel() {
    guard phase == .preview, let snapshot else { return }
    phase = .cancelling
    send(.cancel(snapshot.commit.request.op))
  }

  func timeout() {
    guard phase == .confirming || phase == .cancelling, let snapshot else { return }
    send(.status(snapshot.commit.request.op))
  }

  func reject(op: String, code: Int) {
    guard phase == .confirming, snapshot?.commit.request.op == op else { return }
    if code == 409 {
      phase = .loading
      send(.reread)
    } else {
      snapshot = nil
      phase = .failed(code == 429 ? "已达到删除上限，请稍后再试" : "无法确认删除结果")
    }
  }

  func reload(_ fresh: CutSnapshot) {
    guard phase == .loading, let old = snapshot, fresh.commit.request.op != old.commit.request.op else { return }
    // A new revision also covers unchanged LF lines.
    let previous = old.removed
    changes = Set(fresh.removed.filter { row in
      !previous.contains { before in
        before.id.root == row.id.root && before.id.line == row.id.line &&
          before.text == row.text && before.span == row.span && before.speaker == row.speaker
      }
    }.map(\.id))
    conflict = true
    snapshot = fresh
    phase = .preview
  }

  func status(op: String, state: String, ready: Bool = false, delivery: [CutDelivery] = []) {
    if case .receipt(let items) = phase, receiptOp == op, state == "committed" {
      phase = .receipt(items.map { previous in
        guard previous.phase != "cleaned" else { return previous }
        return delivery.first { $0.device == previous.device } ?? previous
      })
      return
    }
    guard let plan = snapshot, plan.commit.request.op == op else { return }
    switch state {
    case "committed":
      receiptOp = op
      snapshot = nil
      phase = .receipt(plan.devices.map { device in
        delivery.first { $0.device == device } ?? CutDelivery(device: device, phase: "unknown")
      })
    case "cancelled", "expired":
      snapshot = nil
      phase = .closed
    case "preview" where phase == .preview:
      snapshot?.ready = ready
      objectWillChange.send()
    default: break
    }
  }
}

@MainActor struct CutSheet: View {
  @ObservedObject var host: CutHost
  private let muted = Palette.muted

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      switch host.phase {
      case .receipt(let devices):
        title("已从后台撤下")
        ForEach(devices, id: \.device) { item in
          pair(item.device.target, item.label, problem: item.label == "清理失败")
        }
        Text("离线设备上可能仍能看到这些话。").foregroundStyle(muted)
        Text("无法撤回").fontWeight(.semibold).padding(.top, 8)
        Text("已解除配对的设备、导出文件、独立备份和已分享内容").foregroundStyle(muted)
      case .failed(let message): Text(message).foregroundStyle(Palette.attention)
      case .loading: Text("正在重新读取原文…")
      case .closed: EmptyView()
      default:
        if let plan = host.snapshot { preview(plan) }
      }
    }
    .font(.system(size: 13)).foregroundStyle(Palette.ink)
    .padding(24).frame(width: 500, alignment: .leading).background(Palette.paper)
  }

  private func title(_ text: String) -> some View {
    Text(text).font(.system(size: 17, weight: .semibold))
  }

  private func pair(_ name: String, _ detail: String, problem: Bool = false) -> some View {
    HStack(alignment: .firstTextBaseline) {
      Text(name)
      Spacer(minLength: 16)
      Text(detail).foregroundStyle(problem ? Palette.attention : muted).monospacedDigit()
    }
  }

  @ViewBuilder private func preview(_ plan: CutSnapshot) -> some View {
    title(host.conflict ? "预览已更新，请重新确认" : "核对要删除的原文")
    ForEach(plan.recordings, id: \.device) { source in
      VStack(alignment: .leading, spacing: 4) {
        pair(source.device.target, plan.interval).fontWeight(.medium)
        ForEach(source.context, id: \.id) { row in
          let hit = source.removed.contains(row.id)
          let overlap = plan.removed.contains { $0.id != row.id && $0.speaker != row.speaker && row.span.overlaps($0.span) }
          HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(row.speaker).font(.system(size: 12)).foregroundStyle(muted).frame(width: 48, alignment: .leading)
            Text(row.text).foregroundStyle(hit ? Palette.ink : muted)
            Spacer()
            if hit && overlap { Text("重叠发言").foregroundStyle(muted) }
            if host.changes.contains(row.id) { Text("已变化").foregroundStyle(Palette.accent) }
          }
          .padding(.horizontal, 8).padding(.vertical, 4)
          .background(hit ? Palette.accent.opacity(0.13) : .clear, in: RoundedRectangle(cornerRadius: 8))
        }
      }
    }
    VStack(spacing: 8) {
      group("仅有缓存", plan.copies.filter { $0.role == "viewer" }.map(\.target))
      group("可写备份", plan.copies.filter { $0.role == "backup" }.map(\.target))
      group("原声已清理", plan.recordings.filter(\.expired).map(\.device.target))
      group("待核对", plan.review)
    }
    Text("这些话和对应录音将永久删除，后面的话仍在原时间。").foregroundStyle(Palette.readingBody)
    HStack(spacing: 16) {
      if !plan.canConfirm { Text(plan.ready ? "待核对" : "等待连接").foregroundStyle(muted) }
      Spacer()
      Button("取消", action: host.cancel).disabled(host.phase != .preview)
      let label = host.phase == .confirming ? "正在确认…" : host.phase == .cancelling ? "正在取消…" : "永久删除这 \(plan.count) 句"
      Button { host.confirm(plan.commit) } label: {
        Text(label).foregroundStyle(host.phase == .preview && plan.canConfirm ? Palette.attention : muted)
      }.disabled(!plan.canConfirm || host.phase != .preview)
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder private func group(_ title: String, _ names: [String]) -> some View {
    if !names.isEmpty { pair(title, names.joined(separator: "、")) }
  }
}

extension CutSnapshot.Recording {
  func selection(_ range: NSRange, ranges: [Int: NSRange]) -> (first: CutPoint, last: CutPoint)? {
    let points = lines.filter { row in
      guard let original = ranges[row.id.line] else { return false }
      return NSIntersectionRange(range, original).length > 0
    }
    guard let first = points.first, let last = points.last else { return nil }
    return (first.id, last.id)
  }
}
