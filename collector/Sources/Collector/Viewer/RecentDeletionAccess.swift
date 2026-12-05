import CollectorCore

/// “删除最近的记录…”在侧栏暂停菜单和隐私页出现的条件：当前后台、这台设备能管理它、远端没冻结也没在恢复。
/// 和时间线原来的入口同一套判断，只是不限今天。
enum RecentDeletionAccess {
  static func binding(current: HubBinding.Route?, confirmedAdmin: HubBinding.Route?,
                      frozen: Bool, recovering: Bool) -> HubBinding.Route? {
    guard !frozen, !recovering, let current, confirmedAdmin == current else { return nil }
    return current
  }
}

extension ViewerStore {
  var recentDeletionBinding: HubBinding.Route? {
    RecentDeletionAccess.binding(current: api.currentBinding, confirmedAdmin: adminCheck.adminBinding,
                                 frozen: remoteBackend?.frozen == true, recovering: remoteBackend?.recovering == true)
  }
}
