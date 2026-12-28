import AppKit
import CollectorCore
import SwiftUI

enum CutText {
  static var otherDevice: String { L10n.text(zh: "另一台设备", en: "Another device") }
  static var menu: String { L10n.text(zh: "删除这一段…", en: "Delete this part…") }
  static var upgrade: String { L10n.text(zh: "需要升级", en: "Needs update") }
  static var review: String { L10n.text(zh: "待核对", en: "Unverified") }
  static var untouched: String { L10n.text(zh: "待核对，本次保留", en: "Unverified · kept") }
  static var failed: String { L10n.text(zh: "清理失败", en: "Cleanup failed") }
  static var cleaned: String { L10n.text(zh: "已清理", en: "Cleaned") }
  static var waiting: String { L10n.text(zh: "等待连接", en: "Waiting to connect") }
  static var previewDelayed: String {
    L10n.text(zh: "还没收到录音设备的确认，未提交删除。", en: "The recorder hasn't confirmed the preview. No deletion was requested.")
  }
  static var previewExpired: String {
    L10n.text(zh: "预览已过期，请重新核对要删除的原文。", en: "This preview expired. Check the lines again before deleting.")
  }
  static var limit: String { L10n.text(zh: "已达到删除上限，请稍后再试", en: "Deletion limit reached. Try again later.") }
  static var unknown: String { L10n.text(zh: "无法确认删除结果", en: "Couldn't confirm the result") }
  static var withdrawn: String { L10n.text(zh: "已从后台撤下", en: "Removed from the backend") }
  static var offline: String { L10n.text(zh: "离线设备上可能仍能看到这些话。", en: "Offline devices may still show these lines.") }
  static var irreversible: String { L10n.text(zh: "无法撤回", en: "Can't be withdrawn") }
  static var irreversibleItems: String {
    L10n.text(zh: "已解除配对的设备、导出文件、独立备份和已分享内容", en: "Unpaired devices, exports, separate backups and shared content")
  }
  static var rereading: String { L10n.text(zh: "正在重新读取原文…", en: "Reading the transcript again…") }
  static var changed: String { L10n.text(zh: "预览已更新，请重新确认", en: "The preview changed. Check it again.") }
  static var check: String { L10n.text(zh: "核对要删除的原文", en: "Check the lines to delete") }
  static var overlap: String { L10n.text(zh: "重叠发言", en: "Overlapping") }
  static var rowChanged: String { L10n.text(zh: "已变化", en: "Changed") }
  static var cacheOnly: String { L10n.text(zh: "仅有缓存", en: "Cache only") }
  static var backup: String { L10n.text(zh: "备份", en: "Backup") }
  static var expired: String { L10n.text(zh: "原声已清理", en: "Audio already removed") }
  static var permanent: String {
    L10n.text(zh: "标出的原文和对应录音将永久删除，后面的话仍在原时间。",
              en: "The highlighted lines and their audio will be permanently deleted. Later lines keep their times.")
  }
  static var outside: String {
    L10n.text(zh: "无法撤回已分享的内容、导出文件、独立备份和解除配对设备上的副本。",
              en: "Shared content, exports, separate backups and copies on unpaired devices will remain.")
  }
  static var confirming: String { L10n.text(zh: "正在确认…", en: "Confirming…") }
  static var cancelling: String { L10n.text(zh: "正在取消…", en: "Cancelling…") }
  static func delete(_ count: Int) -> String {
    L10n.text(zh: "永久删除这 \(count) 句", en: count == 1 ? "Permanently delete 1 line" : "Permanently delete \(count) lines")
  }
}

/// Never display or log the server's free-form message.
enum CutFailure: String {
  case needsReview = "needs_review", busy, notFound = "not_found", unsupported, limit
  case whole = "whole_preview_required", changed, unavailable

  init(_ error: Error) {
    guard let hub = error as? HubError else { self = .unavailable; return }
    if hub.hasServiceMessage("接口不存在") || hub.hasServiceMessage("设备操作无效") || hub.hasServiceMessage("upgrade_required") {
      self = .unsupported
    } else if hub.hasServiceMessage("needs_review") { self = .needsReview }
    else if hub.hasServiceMessage("whole_preview_required") { self = .whole }
    else if hub.hasServiceMessage("busy") || hub.status == 503 { self = .busy }
    else if hub.hasServiceMessage("not_found") || hub.status == 404 { self = .notFound }
    else if hub.status == 429 { self = .limit }
    else if hub.hasServiceMessage("changed") { self = .changed }
    else { self = .unavailable }
  }

  func report() -> String {
    fputs("segment deletion failed: \(rawValue)\n", stderr)
    switch self {
    case .needsReview:
      return L10n.text(zh: "这场录音缺少每句话的准确位置，无法单独删除这一段。", en: "This recording lacks precise line timings, so you can’t delete just this part.")
    case .busy, .notFound:
      return L10n.text(zh: "这一段还在整理，请稍后再试。", en: "This part is still being organized. Try again later.")
    case .unsupported:
      return L10n.text(zh: "这台电脑上的 Tacit 不支持删除部分录音。", en: "Tacit on this computer doesn’t support deleting part of a recording.")
    case .whole:
      return L10n.text(zh: "选中的内容覆盖了整场录音，请少选几句。", en: "Your selection covers the entire recording. Select fewer lines.")
    case .changed:
      return L10n.text(zh: "原文已更新，请重新选择。", en: "The transcript changed. Select the lines again.")
    case .limit: return CutText.limit
    case .unavailable:
      return L10n.text(zh: "无法核对要删除的内容，请稍后再试。", en: "Couldn’t verify the selected lines. Try again later.")
    }
  }
}

// Text is resolved locally by
// (root, revision, LF line), never included in a command or receipt.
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
  let target, role, name: String

  init(target: String, role: String, names: [String: String]?) {
    self.target = target
    self.role = role
    let value = names?[target]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    name = value.isEmpty ? CutText.otherDevice : value
  }

  func matches(_ other: CutDevice) -> Bool { target == other.target && role == other.role }
}

struct CutDelivery: Equatable {
  let device: CutDevice
  let phase: String
  var error: String? = nil

  var label: String {
    switch error {
    case "upgrade_required": return CutText.upgrade
    case "needs_review": return CutText.review
    case "storage", "key_unavailable": return CutText.failed
    case nil, "busy":
      switch phase {
      case "cleaned": return CutText.cleaned
      case "pending", "blocked", "switched": return CutText.waiting
      default: return CutText.review
      }
    default: return CutText.review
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
  /// Other devices' overlapping recordings without same-scene proof, plus anything else unverified.
  var unverified: [String] { copies.filter { $0.role == "unverified" }.map(\.name) + review }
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
      let tenths = us / 100_000 + (us % 100_000 >= 50_000 ? 1 : 0)
      return String(format: "%02lld:%02lld.%lld", tenths / 600, tenths / 10 % 60, tenths % 10)
    }.joined(separator: " – ")
  }
}

@MainActor final class CutHost: ObservableObject {
  enum Action: Equatable {
    case commit(CutCommit), status(String), cancel(String), reread
  }
  enum Phase: Equatable {
    case previewDelayed, previewExpired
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
    if phase == .previewExpired {
      snapshot = nil
      phase = .closed
      return
    }
    guard phase == .preview || phase == .previewDelayed, let snapshot else { return }
    phase = .cancelling
    send(.cancel(snapshot.commit.request.op))
  }

  func preparationTimedOut(op: String) {
    guard phase == .preview, let snapshot, !snapshot.ready, snapshot.commit.request.op == op else { return }
    phase = .previewDelayed
  }

  func retryPreview() {
    guard let snapshot else { return }
    switch phase {
    case .previewDelayed:
      // The request may still be live. Look up the original operation first.
      phase = .preview
      send(.status(snapshot.commit.request.op))
    case .previewExpired:
      phase = .loading
      send(.reread)
    default: break
    }
  }

  func timeout() {
    guard phase == .confirming || phase == .cancelling, let snapshot else { return }
    send(.status(snapshot.commit.request.op))
  }

  func reject(op: String, error: HubError) {
    guard phase == .confirming, snapshot?.commit.request.op == op else { return }
    let failure = CutFailure(error)
    if error.status == 409 && (failure == .changed || failure == .unavailable) {
      phase = .loading
      send(.reread)
    } else {
      snapshot = nil
      let message = failure.report()
      phase = .failed(failure == .unavailable ? CutText.unknown : message)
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
        return delivery.first { $0.device.matches(previous.device) } ?? previous
      })
      return
    }
    guard let plan = snapshot, plan.commit.request.op == op else { return }
    switch state {
    case "committed":
      receiptOp = op
      snapshot = nil
      phase = .receipt(plan.devices.map { device in
        delivery.first { $0.device.matches(device) } ?? CutDelivery(device: device, phase: "unknown")
      })
    case "expired" where phase == .preview || phase == .previewDelayed:
      snapshot?.ready = false
      phase = .previewExpired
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
        title(CutText.withdrawn)
        ForEach(devices, id: \.device) { item in
          pair(item.device.name, item.label, problem: item.label == CutText.failed)
        }
        Text(CutText.offline).foregroundStyle(muted)
        Text(CutText.irreversible).fontWeight(.semibold).padding(.top, 8)
        Text(CutText.irreversibleItems).foregroundStyle(muted)
      case .failed(let message): Text(message).foregroundStyle(Palette.attention)
      case .previewDelayed, .previewExpired:
        title(CutText.check)
        Text(host.phase == .previewExpired ? CutText.previewExpired : CutText.previewDelayed)
          .foregroundStyle(Palette.readingBody).fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 12) {
          Spacer()
          Button(L10n.cancel, action: host.cancel).buttonStyle(.neutral).keyboardShortcut(.cancelAction)
          Button(host.phase == .previewExpired
            ? L10n.text(zh: "重新预览", en: "New preview")
            : L10n.text(zh: "重新连接", en: "Reconnect"), action: host.retryPreview)
            .buttonStyle(.accentLink)
        }
      case .loading: Text(CutText.rereading)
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

  @ViewBuilder private func selection(_ plan: CutSnapshot) -> some View {
    ForEach(plan.recordings, id: \.device) { source in
      VStack(alignment: .leading, spacing: 4) {
        pair(source.device.name, plan.interval).fontWeight(.medium)
        ForEach(source.context, id: \.id) { row in
          let hit = source.removed.contains(row.id)
          let overlap = plan.removed.contains { $0.id != row.id && $0.speaker != row.speaker && row.span.overlaps($0.span) }
          HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(row.speaker).font(.system(size: 12)).foregroundStyle(muted).frame(width: 48, alignment: .leading)
            Text(row.text).foregroundStyle(hit ? Palette.ink : muted)
            Spacer()
            if hit && overlap { Text(CutText.overlap).foregroundStyle(muted) }
            if host.changes.contains(row.id) { Text(CutText.rowChanged).foregroundStyle(Palette.accent) }
          }
          .padding(.horizontal, 8).padding(.vertical, 4)
          .background(hit ? Palette.accent.opacity(0.13) : .clear, in: RoundedRectangle(cornerRadius: 8))
        }
      }
    }
    VStack(spacing: 8) {
      group(CutText.cacheOnly, plan.copies.filter { $0.role == "viewer" }.map(\.name))
      group(CutText.backup, plan.copies.filter { $0.role == "backup" }.map(\.name))
      group(CutText.expired, plan.recordings.filter(\.expired).map(\.device.name))
      // Copies recorded on other devices have no same-scene proof: listed, never deleted.
      group(CutText.untouched, plan.unverified)
    }
  }

  @ViewBuilder private func preview(_ plan: CutSnapshot) -> some View {
    title(host.conflict ? CutText.changed : CutText.check)
    // Long selections scroll independently. Keep the scope and decision visible together.
    let rows = VStack(alignment: .leading, spacing: 16) { selection(plan) }
    ViewThatFits(in: .vertical) {
      rows.fixedSize(horizontal: false, vertical: true)
      ScrollView { rows }
    }
    .frame(maxHeight: 380)
    VStack(alignment: .leading, spacing: 6) {
      Text(CutText.permanent).foregroundStyle(Palette.readingBody)
      Text(CutText.outside).font(.system(size: TextSize.caption)).foregroundStyle(muted)
    }
    .fixedSize(horizontal: false, vertical: true)
    HStack(spacing: 16) {
      if !plan.canConfirm { Text(plan.ready ? CutText.review : CutText.waiting).foregroundStyle(muted) }
      Spacer()
      Button(L10n.cancel, action: host.cancel).disabled(host.phase != .preview)
      let label = host.phase == .confirming ? CutText.confirming : host.phase == .cancelling ? CutText.cancelling : CutText.delete(plan.count)
      Button { host.confirm(plan.commit) } label: {
        Text(label).foregroundStyle(host.phase == .preview && plan.canConfirm ? Palette.attention : muted)
      }.disabled(!plan.canConfirm || host.phase != .preview)
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder private func group(_ title: String, _ names: [String]) -> some View {
    if !names.isEmpty { pair(title, names.joined(separator: L10n.text(zh: "、", en: ", "))) }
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
