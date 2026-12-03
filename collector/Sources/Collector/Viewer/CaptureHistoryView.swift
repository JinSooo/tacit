import CollectorCore
import SwiftUI

struct CaptureHistoryView: View {
  struct Reading: Decodable {
    let traceId, device, target, control, value: String
    let sourceRef: String?
    let atMs: Double
    let uncertain: Bool

    var sourceTitle: String {
      if target == "collector" { return L10n.text(zh: "采集", en: "Capture") }
      if let sourceRef { return L10n.text(zh: "扩展数据源", en: "Extension") + " " + sourceRef.prefix(8) }
      return DataSourceCatalog.descriptor(target)?.title ?? target
    }
    var valueTitle: String {
      switch value {
      case "paused": return L10n.text(zh: "已暂停", en: "Paused")
      case "resumed": return L10n.text(zh: "未暂停", en: "Not paused")
      case "enabled": return L10n.text(zh: "已开启", en: "Enabled")
      case "disabled": return L10n.text(zh: "已关闭", en: "Disabled")
      case "granted": return L10n.text(zh: "已授权", en: "Permission granted")
      case "denied": return L10n.text(zh: "未获授权", en: "Permission denied")
      case "undetermined": return L10n.text(zh: "尚未决定授权", en: "Permission undecided")
      case "not_required": return L10n.text(zh: "无需授权", en: "No permission required")
      case "unknown" where control == "permission": return L10n.text(zh: "权限未知", en: "Permission unknown")
      default: return L10n.text(zh: "状态未知", en: "Unknown state")
      }
    }
  }
  struct History: Decodable { let before, during: [Reading] }

  let history: History
  @State private var expanded: Bool
  init(history: History, expanded: Bool) {
    self.history = history
    _expanded = State(initialValue: expanded)
  }

  var body: some View {
    DisclosureGroup(L10n.text(zh: "采集状态", en: "Capture state"), isExpanded: $expanded) {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          Text(L10n.text(zh: "开始前最后一次观测", en: "Last observed before the range")).bold()
          if history.before.isEmpty { Text(L10n.text(zh: "没有更早的状态记录。", en: "No earlier state was observed.")) }
          rows(history.before)
          Text(L10n.text(zh: "时段内观测", en: "Observed in the range")).bold()
          if history.during.isEmpty { Text(L10n.text(zh: "这个时段没有新的观测，期间是否发生变化仍然未知。", en: "There are no new observations in this range. Changes during it are unknown.")) }
          rows(history.during)
        }.font(.caption).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
      }.frame(maxHeight: 180)
    }
  }

  private func rows(_ readings: [Reading]) -> some View {
    ForEach(readings, id: \.traceId) { item in
      let time = Date(timeIntervalSince1970: item.atMs / 1000).formatted(date: .abbreviated, time: .standard)
      Text(verbatim: [time, item.device, item.sourceTitle, item.valueTitle,
                      item.uncertain ? L10n.text(zh: "证据不完整", en: "Incomplete evidence") : nil].compactMap { $0 }.joined(separator: " · "))
    }
  }
}
