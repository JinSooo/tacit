import AppKit
import SwiftUI
import CollectorCore

struct OperationReportPreview {
  struct Report: Decodable {
    struct Summary: Decodable {
      struct Failure: Decodable { let eventId, operation, step, errorCode: String }
      let traceCount, eventCount: Int
      let captureCount: Int?
      let truncated: Bool?
      let incomplete: Bool
      let failures: [Failure]
    }
    struct Trace: Decodable {
      struct Run: Decodable { let traceId, operation: String; let startedMs: Double }
      struct Event: Decodable {
        struct Attributes: Decodable {
          let status, errorCode, recordingState, syncResult: String?
          let buttonId: DiagnosticButton?
          let attempt: Int?
        }
        let eventId, operation, phase, outcome: String
        let eventMs: Double
        let attrs: Attributes
      }
      let run: Run
      let events: [Event]
    }
    let id, schema: String
    let from, to: String?
    let captureHistory: CaptureHistoryView.History?
    let summary: Summary
    let traces: [Trace]
  }
  let report: Report
  var summary: Report.Summary { report.summary }
  let json: String
}

private func operationText(_ name: String) -> String {
  switch name {
  case "ui.button": L10n.text(zh: "按钮操作", en: "Button press")
  case "audio.recording.state": L10n.text(zh: "录音状态", en: "Recording state")
  case "audio.recording.read_failure": L10n.text(zh: "麦克风读取失败", en: "Microphone read failed")
  case "sync.result": L10n.text(zh: "同步结果", en: "Sync result")
  case "started": L10n.text(zh: "已开始", en: "Started")
  case "stopped": L10n.text(zh: "已停止", en: "Stopped")
  case "system_muted": L10n.text(zh: "被系统静音", en: "Muted by system")
  case "resumed": L10n.text(zh: "已继续录音", en: "Recording resumed")
  case "waiting": L10n.text(zh: "等待同步", en: "Waiting to sync")
  case "revoked": L10n.text(zh: "配对已撤销", en: "Pairing revoked")
  case "read_failed": L10n.text(zh: "音频读取失败", en: "Audio read failed")
  case "device_lost": L10n.text(zh: "麦克风已断开", en: "Microphone disconnected")
  case "capture.state": L10n.text(zh: "采集状态", en: "Capture state")
  case "settings.models.test": L10n.text(zh: "测试模型连接", en: "Test model connection")
  case "model.call": L10n.text(zh: "模型调用", en: "Model call")
  case "distill.request": L10n.text(zh: "手动整理", en: "Manual summary")
  case "ingest": L10n.text(zh: "接收上传记录", en: "Receive uploaded records")
  case "audio.transcript.ingest": L10n.text(zh: "保存转写", en: "Save transcript")
  case "agent.read": L10n.text(zh: "AI 工具读取", en: "AI tool read")
  case "agent.append", "agent.task_status", "agent.project_rename", "agent.summarize", "agent.pause", "agent.resume": L10n.text(zh: "AI 工具改动", en: "AI tool change")
  case "sync.upload": L10n.text(zh: "上传记录", en: "Upload records")
  case "audio.transcribe": L10n.text(zh: "转写录音", en: "Transcribe recording")
  case "plugin.run": L10n.text(zh: "运行采集插件", en: "Run capture plugin")
  case "captured": L10n.text(zh: "已采集", en: "Captured")
  case "processing": L10n.text(zh: "正在处理", en: "Processing")
  case "sending": L10n.text(zh: "正在发送", en: "Sending")
  case "acknowledged": L10n.text(zh: "已收到回执", en: "Receipt received")
  case "recovered": L10n.text(zh: "已恢复", en: "Recovered")
  case "skipped": L10n.text(zh: "已跳过", en: "Skipped")
  case "interrupted": L10n.text(zh: "已中断", en: "Interrupted")
  case "network": L10n.text(zh: "网络不可用", en: "Network unavailable")
  case "timeout": L10n.text(zh: "等待超时", en: "Timed out")
  case "storage": L10n.text(zh: "存储失败", en: "Storage failed")
  case "storage_busy": L10n.text(zh: "存储正忙", en: "Storage busy")
  case "unknown": L10n.text(zh: "原因未知", en: "Unknown")
  case "hub.start": L10n.text(zh: "启动后台服务", en: "Start background service")
  case "intent": L10n.text(zh: "发起", en: "Requested")
  case "accepted": L10n.text(zh: "已接收", en: "Accepted")
  case "attempt": L10n.text(zh: "尝试执行", en: "Attempt")
  case "error", "failed": L10n.text(zh: "失败", en: "Failed")
  case "succeeded": L10n.text(zh: "成功", en: "Succeeded")
  case "abandoned": L10n.text(zh: "已中断", en: "Interrupted")
  case "cancelled": L10n.text(zh: "已取消", en: "Cancelled")
  case "queued": L10n.text(zh: "已排队", en: "Queued")
  case "claimed": L10n.text(zh: "已领取", en: "Picked up")
  case "requeued": L10n.text(zh: "重新排队", en: "Requeued")
  case "state": L10n.text(zh: "状态更新", en: "Status updated")
  case "invalid_input": L10n.text(zh: "数据格式无效", en: "Invalid input")
  case "permission": L10n.text(zh: "权限不足", en: "Permission denied")
  default: name
  }
}

struct OperationReportSheet: View {
  let api: HubAPI
  @Environment(\.dismiss) private var dismiss
  @State private var category = "all"
  @State private var minutes = 15
  @State private var from = Calendar.current.dateInterval(of: .minute, for: Date().addingTimeInterval(-3600))!.start
  @State private var to = Calendar.current.dateInterval(of: .minute, for: Date())!.start
  @State private var preview: OperationReportPreview?
  @State private var error: String?
  @State private var busy = false
  @State private var copied = false
  @State private var task: Task<Void, Never>?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.text(zh: "报告问题", en: "Report a problem")).font(.system(size: TextSize.title, weight: .semibold))
      if let preview {
        Text(verbatim: preview.report.id).font(.caption.monospaced()).textSelection(.enabled)
          .accessibilityLabel(L10n.text(zh: "诊断编号 \(preview.report.id)", en: "Report ID \(preview.report.id)"))
        let captureCount = preview.summary.captureCount ?? 0
        if (category == "capture" || minutes == 0), let start = preview.report.from.flatMap(ViewerTime.parse), let end = preview.report.to.flatMap(ViewerTime.parse) {
          Text(verbatim: "\(Fmt.dateTime(start)) – \(Fmt.dateTime(end))")
        }
        if preview.summary.traceCount > 0 || captureCount == 0 {
          Text(L10n.text(zh: "\(preview.summary.traceCount) 次操作，共 \(preview.summary.eventCount) 条事件",
                         en: "\(preview.summary.traceCount) operations, \(preview.summary.eventCount) events"))
        }
        if preview.summary.traceCount == 0 && captureCount == 0 {
          Text(L10n.text(zh: "这段时间内，后台服务没有收到符合条件的操作，无法确认原因。", en: "The background service received no matching operations in this time range. The cause is unknown."))
            .foregroundStyle(Palette.attention)
        } else if preview.summary.truncated == true {
          Text(L10n.text(zh: "报告已达条数上限，部分记录未列出。", en: "The report reached its limit. Some records were omitted."))
            .foregroundStyle(Palette.attention)
        } else if preview.summary.incomplete {
          Text(L10n.text(zh: "部分操作的证据不完整，无法确认这些操作的根因。", en: "Some operations have incomplete evidence. Their cause is unconfirmed."))
            .foregroundStyle(Palette.attention)
        }
        ForEach(Array(preview.summary.failures.prefix(5)), id: \.eventId) { item in
          VStack(alignment: .leading) {
            Text(verbatim: item.operation == item.step ? operationText(item.step) : "\(operationText(item.operation)) → \(operationText(item.step))")
            Text(item.step == "model.call" ? ModelErrorText.plain(item.errorCode) : operationText(item.errorCode))
          }.textSelection(.enabled)
        }
        if let history = preview.report.captureHistory, captureCount > 0 {
          CaptureHistoryView(history: history, expanded: category == "capture" || preview.report.traces.isEmpty)
        }
        if !preview.report.traces.isEmpty {
          DisclosureGroup(L10n.text(zh: "操作经过", en: "Operation history")) {
            ScrollView {
              LazyVStack(alignment: .leading, spacing: 8) {
                ForEach(preview.report.traces, id: \.run.traceId) { trace in
                  DisclosureGroup {
                    ForEach(trace.events, id: \.eventId) { event in
                      let phase = event.attrs.recordingState ?? event.attrs.syncResult
                        ?? (event.phase == "result" ? event.outcome : event.attrs.status ?? event.phase)
                      HStack(alignment: .firstTextBaseline) {
                        Text(Date(timeIntervalSince1970: event.eventMs / 1000), format: .dateTime.hour().minute().second()).monospacedDigit()
                        let label = operationText(phase) + (event.attrs.attempt.map { " \($0)" } ?? "")
                        Text(verbatim: [operationText(event.operation), event.attrs.buttonId?.rawValue ?? label, event.attrs.errorCode.map(operationText)].compactMap { $0 }.joined(separator: " · "))
                      }.font(.caption).frame(maxWidth: .infinity, alignment: .leading)
                    }
                  } label: {
                    Text(Date(timeIntervalSince1970: trace.run.startedMs / 1000), format: .dateTime.hour().minute().second())
                    Text(verbatim: operationText(trace.run.operation))
                  }
                }
              }
            }.frame(maxHeight: 180)
          }
        }
        DisclosureGroup(L10n.text(zh: "查看诊断包", en: "View report")) {
          ScrollView { Text(verbatim: preview.json).font(.system(.caption, design: .monospaced))
              .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }.frame(height: 220)
        }
      } else {
        Picker(L10n.text(zh: "时间范围", en: "Time range"), selection: $minutes) {
          Text(L10n.text(zh: "最近 15 分钟", en: "Last 15 minutes")).tag(15)
          Text(L10n.text(zh: "最近 1 小时", en: "Last hour")).tag(60)
          Text(L10n.text(zh: "最近 24 小时", en: "Last 24 hours")).tag(1440)
          Text(L10n.text(zh: "自选时间段", en: "Custom range")).tag(0)
        }.disabled(busy)
        if minutes == 0 {
          DatePicker(L10n.start, selection: $from, in: ...Date(), displayedComponents: [.date, .hourAndMinute]).disabled(busy)
          DatePicker(L10n.end, selection: $to, in: ...Date(), displayedComponents: [.date, .hourAndMinute]).disabled(busy)
        }
        Picker(L10n.text(zh: "操作类型", en: "Operation type"), selection: $category) {
          Text(L10n.text(zh: "全部操作", en: "All operations")).tag("all")
          Text(L10n.text(zh: "采集状态", en: "Capture state")).tag("capture")
          Text(L10n.modelSummaries).tag("model")
          Text(L10n.text(zh: "设备同步", en: "Device sync")).tag("sync")
          Text(L10n.text(zh: "按钮操作", en: "Button presses")).tag("interaction")
          Text(L10n.text(zh: "录音转写", en: "Transcription")).tag("audio")
          Text(L10n.text(zh: "采集插件", en: "Capture plugins")).tag("plugin")
          Text(L10n.text(zh: "AI 工具", en: "AI tools")).tag("agent")
        }.disabled(busy)
        Text(L10n.text(zh: "诊断包里是操作时间、步骤、错误类别和设备状态，不含记录内容。生成后先预览，再决定要不要分享。",
                       en: "The report has times, steps, error types, and device status. It has no record content. Preview it before sharing."))
          .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      }
      if let error { Text(error).foregroundStyle(Palette.attention) }
      HStack {
        Spacer()
        Button(L10n.Settings.close) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        if let preview {
          Button(copied ? L10n.Settings.copied : L10n.text(zh: "复制诊断包", en: "Copy report")) {
            NSPasteboard.general.clearContents()
            copied = NSPasteboard.general.setString(preview.json, forType: .string)
          }.buttonStyle(.accent).keyboardShortcut(.defaultAction)
        } else {
          if busy { ProgressView().controlSize(.small) }
          Button(L10n.text(zh: "生成诊断包", en: "Generate report")) {
            guard minutes != 0 || (from <= to && to <= Date() && to.timeIntervalSince(from) <= 7 * 86_400) else {
              error = L10n.text(zh: "请选择过去的起止时间，范围最长 7 天。", en: "Choose a past time range of up to seven days.")
              return
            }
            let range = minutes == 0 ? from...to : nil
            error = nil
            busy = true
            task = Task {
              defer { busy = false }
              do { preview = try await api.operationReport(category: category, minutes: minutes, range: range) }
              catch is CancellationError {}
              catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
            }
          }.buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy)
        }
      }
    }.padding(24).frame(width: 520).onDisappear { task?.cancel() }
  }
}
