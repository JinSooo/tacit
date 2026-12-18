import struct CollectorCore.PageReloadStats

/// 整个运行期共用一份：换后台时主窗口的 store 会重建，计数要跨过去才看得出换后台前后发生了什么。
@MainActor enum PageReloads {
  private(set) static var stats = PageReloadStats()
  static func note(_ reason: PageReloadStats.Reason) { stats.note(reason) }
}
