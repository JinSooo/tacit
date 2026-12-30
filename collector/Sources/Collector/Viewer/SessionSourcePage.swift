import SwiftUI
import CollectorCore

struct SourceFinder: View {
  @Environment(\.viewerAccent) private var accent
  @Binding var query: String
  let label: String
  var openMatch: (() -> Void)?
  @FocusState private var editing: Bool

  var body: some View {
    HStack(spacing: 8) {
      PhIcon("magnifying-glass", size: 16).foregroundStyle(editing ? accent : Palette.muted).accessibilityHidden(true)
      TextField("", text: $query, prompt: Text(label)).labelsHidden().textFieldStyle(.plain).focused($editing)
        .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityLabel(label).onExitCommand { query = "" }
        .onSubmit { if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { openMatch?() } }
      if !query.isEmpty {
        Button { query = ""; editing = true } label: {
          PhIcon("x", size: 12).foregroundStyle(Palette.muted).frame(width: 24, height: 24).contentShape(Rectangle())
        }.buttonStyle(.plain).help(L10n.clearSearch).accessibilityLabel(L10n.clearSearch)
      }
    }.frame(minHeight: 24)
  }
}

extension SessionImportJob {
  var needsAttention: Bool { !running && (receipt == nil || receipt?.failed == true || receipt?.skippedLines == true) }

  var resultText: String {
    if running { return L10n.text(zh: "正在补录…", en: "Importing…") }
    guard let receipt else {
      return L10n.text(zh: "补录未完成，请检查记录开关和后台连接后重试。", en: "Import incomplete. Check recording and the background connection, then retry.")
    }
    var notes: [String] = []
    let n = receipt.accepted, d = receipt.duplicates
    if n > 0 {
      notes.append(L10n.count(n, one: "%@ new record", other: "%@ new records", zh: "新增 \(Fmt.count(n)) 条记录"))
    } else if !receipt.failed { notes.append(L10n.text(zh: "没有新记录", en: "No new records")) }
    if d > 0 { notes.append(L10n.count(d, one: "%@ duplicate skipped", other: "%@ duplicates skipped", zh: "跳过 \(Fmt.count(d)) 条重复记录")) }
    if receipt.failed { notes.append(L10n.text(zh: "补录未完成，请稍后重试", en: "Import incomplete. Try again shortly")) }
    if receipt.skippedLines { notes.append(L10n.text(zh: "已跳过无法识别的内容", en: "Unreadable content was skipped")) }
    return notes.joined(separator: L10n.text(zh: "，", en: ", "))
  }
}

/// Opening a tool reads only health and capture preferences. History is queried on explicit navigation.
struct SessionSourcePage: View {
  let key: String
  let tool: AgentTools.Tool
  let parent: DataSourceStatus
  @Environment(ViewerStore.self) private var store
  @Environment(\.viewerAccent) private var accent
  @State private var health: HubAPI.SourceHealthStatus.Health?

  private var sessions: SessionCapture { store.capture.sessionCapture }
  private var enabled: Bool { sessions.enabled(key) }
  private var active: Bool { enabled && parent.enabled && parent.canRunNow && !store.capture.isPaused }
  private var job: SessionImportJob? { store.sessionImport?.source == key ? store.sessionImport : nil }
  private var recentJob: SessionImportJob? {
    guard let job, job.running || (job.finished ?? .distantPast) >= (parent.lastRun ?? .distantPast) else { return nil }
    return job
  }

  private var saved: String? {
    if let last = Fmt.stamp(health?.sessionLastReceived?[key]) {
      return L10n.text(zh: "本机最近入库 \(last) · 搜索结果按会话时间排列",
                       en: "Last saved from this Mac at \(last). Results are ordered by conversation time.")
    }
    if health?.sessionLastReceived != nil, (recentJob?.receipt?.accepted ?? 0) == 0 {
      return L10n.text(zh: "这台 Mac 尚无已保存的记录", en: "No records from this Mac yet")
    }
    return L10n.text(zh: "可按提问、回复或日期查找", en: "Search by prompt, reply or date")
  }

  private var lastScan: String? { sessions.scan[key] }

  private var importHint: String {
    if recentJob?.running != true, tool.id == "workbuddy", lastScan == "unavailable" || (scanned && lastScan == nil) {
      return L10n.text(zh: "先在 WorkBuddy 侧栏按任务名查找，确认能打开原对话。",
                       en: "Find the task by title in the WorkBuddy sidebar and check that the conversation opens.")
    }
    return L10n.text(zh: "只补录这台 Mac 上的 \(tool.label) 会话，自动跳过重复消息。",
                     en: "Imports only \(tool.label) sessions from this Mac and skips duplicates.")
  }

  private var scanned: Bool { sessions.scanned(key) }

  private var status: (text: String, warning: Bool) {
    if !enabled { return (L10n.text(zh: "已关闭，之前的会话仍可查找", en: "Off. Saved conversations are still searchable."), false) }
    if !parent.enabled { return (L10n.text(zh: "AI 会话总开关已关闭", en: "AI session recording is off"), false) }
    if store.capture.isPaused { return (L10n.recordingPaused, false) }
    if !parent.canRunNow { return (L10n.Settings.reinstallTacit, true) }
    if let job = recentJob, job.running { return (job.resultText, false) }
    let scan = lastScan
    switch scan {
    case "no_transcript": return (L10n.text(zh: "本机没有可读取的对话正文", en: "No readable local transcript"), true)
    case "unrecognized": return (L10n.text(zh: "会话格式无法识别，请检查 Tacit 更新", en: "Unknown session format. Check for Tacit updates."), true)
    case "unavailable": return (L10n.text(zh: "暂时无法读取会话", en: "Sessions are temporarily unavailable."), true)
    case "waiting": return (L10n.text(zh: "有新对话等待保存，Tacit 会自动重试", en: "New messages are pending. Tacit will check again."), false)
    default: break
    }
    if let minutes = health?.issues.first(where: { $0.kind == "quiet_source" && $0.source == key })?.foregroundMinutes {
      let time = Fmt.duration(Double(minutes * 60))
      return (L10n.text(zh: "近 24 小时使用约 \(time) 未记到对话", en: "No chats recorded during \(time) of use in the past 24 hours"), true)
    }
    if scan == "found" { return (L10n.text(zh: "已找到本机会话", en: "Local sessions found"), false) }
    if !scanned { return (L10n.text(zh: "尚未扫描", en: "Not scanned yet"), false) }
    return (L10n.text(zh: "未找到本机会话", en: "No local sessions found"), false)
  }

  var body: some View {
    let state = status
    SettingsForm {
      Section {
        SettingsRow {
          Toggle(tool.label, isOn: Binding(get: { enabled }, set: { store.perform(.setSessionEnabled(key, $0)) }))
            .labelsHidden().toggleStyle(.switch).accessibilityLabel(L10n.Settings.enableSource(tool.label))
        } label: {
          HStack(spacing: 12) {
            ServiceIcon(id: tool.id, size: 28).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
              Text(tool.label)
              Text(tool.recordingScope).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
            }
          }
        }
        if !parent.enabled && enabled {
          SettingsLinkRow(title: state.text, value: L10n.text(zh: "查看总开关", en: "View switch")) {
            store.path = [.source("agent-sessions")]
          }
        } else {
          SettingsRow(L10n.Settings.status) {
            Text(state.text).foregroundStyle(state.warning && !(active && recentJob?.needsAttention == true) ? Palette.attention : Palette.muted)
              .multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
          }
        }
      } footer: {
        Note(L10n.text(zh: "开启后约每 5 分钟检查一次，首次默认读取最近 7 天。暂停记录或单独关闭这款工具期间的消息，恢复后也不会补录。",
                       en: "When on, Tacit checks about every 5 minutes. The first scan covers the last 7 days by default. Messages from periods when recording was paused or this tool was off stay excluded."))
      }
      Section {
        if active {
          SettingsRow {
            Button(recentJob?.needsAttention == true ? L10n.text(zh: "重试", en: "Retry") : L10n.text(zh: "补录", en: "Import")) {
              Task { await store.importRecentSession(key) }
            }.disabled(parent.running || store.sessionImport?.running == true || store.extensions.busy)
          } label: {
            Text(L10n.text(zh: "补录最近 7 天", en: "Import the last 7 days"))
            Text(recentJob.flatMap { $0.running ? nil : $0.resultText } ?? importHint)
              .font(.system(size: TextSize.caption)).fixedSize(horizontal: false, vertical: true)
              .foregroundStyle(recentJob?.needsAttention == true ? Palette.attention : Palette.muted)
          }
        }
        SettingsLinkRow(title: L10n.text(zh: "查找已保存的会话", en: "Find saved conversations"), icon: "magnifying-glass",
                        subtitle: saved) { store.showSourceRecords(key) }
      }
    }
    .tint(accent)
    .task(id: [parent.lastRun, job?.finished]) {
      let latest = try? await store.api.sourceHealth(localDevice: store.device)
      guard !Task.isCancelled else { return }
      health = latest
    }
  }
}
