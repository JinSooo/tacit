/// Rows on the AI activity page for what an AI tool did through the tacit command, as opposed to records it looked up.
/// The kinds and results are written by hub/src/agent-actions.ts.
extension AuditRead {
  public var isLookup: Bool {
    !["status", "task_status", "project_rename", "summarize", "pause", "resume"].contains(kind)
  }

  public var changeTitle: String? {
    switch kind {
    case "status": return L10n.text(zh: "查看 Tacit 状态", en: "Check Tacit status")
    case "task_status":
      switch args["after"]?.text {
      case "done": return L10n.text(zh: "完成事项", en: "Finish a task")
      case "active": return L10n.text(zh: "重开事项", en: "Reopen a task")
      case "abandoned": return L10n.text(zh: "放弃事项", en: "Abandon a task")
      default: return L10n.text(zh: "改事项状态", en: "Change a task")
      }
    case "project_rename": return L10n.text(zh: "项目改名", en: "Rename a project")
    case "summarize": return L10n.text(zh: "整理今天", en: "Summarize today")
    // Written down before the app is asked, and the app may refuse.
    case "pause": return L10n.text(zh: "请求暂停记录", en: "Ask to pause recording")
    case "resume": return L10n.text(zh: "请求恢复记录", en: "Ask to resume recording")
    default: return nil
    }
  }

  /// What came of it, when the title alone would mislead.
  public var changeNote: String? {
    guard !isLookup else { return nil }
    if let before = args["before_name"]?.text, let after = args["after_name"]?.text { return "\(before) → \(after)" }
    if args["until"]?.text == "tomorrow" { return L10n.text(zh: "到明天", en: "Until tomorrow") }
    if args["until"]?.text == "hour" { return L10n.text(zh: "1 小时", en: "One hour") }
    switch args["result"]?.text {
    case "unchanged": return L10n.text(zh: "本来就是这样", en: "Already that way")
    case "already_requested": return L10n.text(zh: "刚请求过，没有重复整理", en: "Already requested")
    case "private": return L10n.text(zh: "含私密记录，没让它改", en: "Contains private records, refused")
    case "not_found": return L10n.text(zh: "没有这一项", en: "No such item")
    case "limited": return L10n.text(zh: "短时间改得太多，已拦下", en: "Too many changes at once, refused")
    default: return nil
    }
  }
}
