import SwiftUI
import AVFoundation
import UIKit

enum PhoneAppearance: String, CaseIterable {
  case system, light, dark

  var label: String {
    switch self {
    case .system: words("跟随系统", "System")
    case .light: words("浅色", "Light")
    case .dark: words("深色", "Dark")
    }
  }

  var scheme: ColorScheme? {
    switch self {
    case .system: nil
    case .light: .light
    case .dark: .dark
    }
  }
}

// Fixed event codes only. No user text, file paths, URLs, or remote errors.
struct PhoneEvent: Codable, Equatable {
  enum Code: String, Codable {
    case recording, stopped, interrupted, captureFailed, processingFailed, recovered
    case paired, disconnected, offline, online, deleted, storageFailed, transferRejected
    case waiting, permissionDenied, retry
    var title: String {
      switch self {
      case .recording: words("正在录音", "Recording")
      case .stopped: words("已停止录音", "Stopped recording")
      case .interrupted: words("录音中断", "Recording interrupted")
      case .captureFailed: words("录音未能继续", "Recording unavailable")
      case .processingFailed: words("转写暂停", "Transcription paused")
      case .recovered: words("转写已恢复", "Transcription resumed")
      case .paired: words("已连接电脑", "Computer paired")
      case .disconnected: words("已断开电脑", "Computer disconnected")
      case .offline: words("电脑同步失败", "Computer sync failed")
      case .waiting: words("等待电脑连接", "Waiting for computer")
      case .permissionDenied: words("麦克风权限已关闭", "Microphone access denied")
      case .retry: words("重试转写", "Retry transcription")
      case .online: words("电脑同步已恢复", "Computer sync resumed")
      case .deleted: words("已在本机删除记录", "Records deleted locally")
      case .storageFailed: words("本机保存失败", "Couldn’t save locally")
      case .transferRejected: words("电脑未接收部分记录", "Some records were rejected")
      }
    }
  }

  let time: Date
  let code: Code
  var id: UUID?
  var deliveredTo: String?
  static let key = "diagnostics/events"
  static func recent(_ stored: [Self], now: Date) -> [Self] {
    Array(stored.filter { $0.time > now.addingTimeInterval(-7 * 86_400) && $0.time <= now }.prefix(100))
  }

  static func recordingChange(_ state: MicrophoneStatus) -> Code? {
    switch state {
    case .off: .stopped
    case .recording: .recording
    case .denied: .permissionDenied
    case .failed, .silent: .captureFailed
    case .storage: .storageFailed
    case .interrupted: .interrupted
    default: nil
    }
  }
}

extension Library {
  func events(adding code: PhoneEvent.Code? = nil, at now: Date = Date()) throws -> [PhoneEvent] {
    let old = try vault.load([PhoneEvent].self, PhoneEvent.key) ?? []
    var next = old
    if let code { next.insert(PhoneEvent(time: now, code: code, id: UUID()), at: 0) }
    next = PhoneEvent.recent(next, now: now)
    if next != old { try vault.put(next, PhoneEvent.key) }
    return next
  }
}

extension Phone {
  func record(_ code: PhoneEvent.Code) {
    guard let library else { return }
    Task { _ = try? await library.events(adding: code) }
  }
}

struct PhoneDiagnostics: View {
  @Environment(Phone.self) private var phone
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var phase
  @State private var events: [PhoneEvent] = []
  @State private var showDiagnostic = false
  @State private var copied: UUID?
  @State private var permission = AVAudioApplication.shared.recordPermission

  private var access: String {
    switch permission {
    case .granted: words("已允许", "Allowed")
    case .denied: words("已拒绝", "Denied")
    default: words("尚未申请", "Not requested")
    }
  }

  private var diagnostic: String {
    let build = Bundle.main.infoDictionary ?? [:]
    let version = build["CFBundleShortVersionString"] as? String ?? "?"
    let number = build["CFBundleVersion"] as? String ?? "?"
    let totals = Dictionary(grouping: events, by: \.code.rawValue).map { "\($0.key)=\($0.value.count)" }.sorted()
    return ([
      "Tacit \(version) (\(number)) • iOS \(UIDevice.current.systemVersion)",
      "microphone=\(access) capture=\(phone.status.message)",
      "processingError=\(phone.processingError) gaps=\(phone.book.gaps.count)",
      "paired=\(phone.connection.name != nil) syncError=\(phone.connection.issue != nil)",
      "pendingDeletes=\(phone.connection.deletes) rejected=\(phone.connection.rejected)"
    ] + totals).joined(separator: "\n")
  }

  var body: some View {
    Form {
      Section {
        LabeledContent {
          SwiftUI.Text(access).foregroundStyle(permission == .denied ? Paper.warning : Paper.muted)
        } label: { PreferenceLabel(words("麦克风", "Microphone"), "mic") }
        LabeledContent {
          SwiftUI.Text(phone.status.message).foregroundStyle(phone.status.needsAttention ? Paper.warning : Paper.muted)
        } label: { PreferenceLabel(words("录音", "Recording"), "waveform") }
        if phone.processingError {
          Button(words("重试转写", "Retry transcription")) { phone.record(.retry); phone.schedule() }
        }
        if permission == .denied {
          Button(words("打开系统设置", "Open Settings")) {
            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
          }
        }
        if phone.enabled && phone.status != .recording {
          Button(words("恢复录音", "Resume recording")) { phone.resume() }
        }
      } footer: {
        PreferenceNote(words("录音中可以锁屏。若系统结束应用，请重新打开。停止期间的声音无法补录。",
                         "You can lock the screen while recording. Reopen Tacit if it is terminated. Audio from a gap cannot be recovered."))
      }
      Section(words("最近运行记录", "Recent activity")) {
        if events.isEmpty { SwiftUI.Text(words("近 7 天没有运行记录。", "No events in the last 7 days.")).foregroundStyle(Paper.muted) }
        ForEach(events.indices, id: \.self) { i in
          LabeledContent(events[i].code.title, value: events[i].time.formatted(date: .abbreviated, time: .standard))
        }
      }
      Section {
        DisclosureGroup(isExpanded: $showDiagnostic) {
          SwiftUI.Text(diagnostic).font(.footnote.monospaced()).lineSpacing(4)
            .foregroundStyle(Paper.text).textSelection(.enabled).padding(.vertical, 4)
          Button {
            UIPasteboard.general.setItems([["public.utf8-plain-text": diagnostic]], options: [
              .localOnly: true, .expirationDate: Date().addingTimeInterval(120)
            ])
            copied = UUID()
          } label: {
            PaperCopyLabel(title: words("复制诊断信息", "Copy diagnostics"), copied: $copied)
          }.buttonStyle(PaperActionStyle())
        } label: {
          PreferenceLabel(words("预览诊断信息", "Preview diagnostics"), "doc.text.magnifyingglass")
        }
      } footer: {
        PreferenceNote(words("只含版本、运行状态和事件次数，不含录音或转写内容。",
                             "Includes versions, status and event counts. Recordings and transcripts are excluded."))
      }
    }
    .scrollContentBackground(.hidden).page(words("运行状况", "App health"))
    .task(id: phase) {
      guard phase == .active else { return }
      permission = AVAudioApplication.shared.recordPermission
      events = (try? await phone.library?.events()) ?? []
    }
  }
}

extension PhoneEvent {
  // Keep this allowlist in lockstep with diagnostic-recent-events.json. Local
  // failures outside its vocabulary never enter the device protocol.
  var wire: DeviceBody? {
    guard let id else { return nil }
    let fields: (String, String, String, String)
    switch code {
    case .recording: fields = ("audio.recording.state", "recording_state", "started", "succeeded")
    case .stopped, .interrupted: fields = ("audio.recording.state", "recording_state", "stopped", "succeeded")
    case .permissionDenied: fields = ("audio.recording.read_failure", "error_code", "permission", "failed")
    case .captureFailed: fields = ("audio.recording.read_failure", "error_code", "unknown", "failed")
    case .online: fields = ("sync.result", "sync_result", "succeeded", "succeeded")
    case .waiting: fields = ("sync.result", "sync_result", "waiting", "unknown")
    case .offline, .transferRejected: fields = ("sync.result", "sync_result", "failed", "failed")
    case .retry: fields = ("ui.button", "button_id", "retry", "succeeded")
    default: return nil
    }
    let trace = id.uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    return ["operation": .string(fields.0), "trace_key": .string(trace), "seq": .int(1),
            "at_ms": .int(Int64(time.timeIntervalSince1970 * 1000)), "phase": .string("result"),
            "outcome": .string(fields.3), "attrs": .object([fields.1: .string(fields.2)])]
  }
}

extension Library {
  func pendingEvents(_ binding: PhoneBinding) throws -> [PhoneEvent] {
    guard binding.matches(try PhoneBinding.load(vault)) else { throw LocalError.changed }
    return try events().filter { $0.deliveredTo != binding.device && $0.wire != nil }
  }

  func acknowledgeEvents(_ batch: [PhoneEvent], binding: PhoneBinding) throws {
    guard binding.matches(try PhoneBinding.load(vault)) else { throw LocalError.changed }
    let ids = Set(batch.compactMap(\.id))
    var recent = try events()
    for i in recent.indices {
      if let id = recent[i].id, ids.contains(id) { recent[i].deliveredTo = binding.device }
    }
    try vault.put(recent, PhoneEvent.key)
  }
}

extension PhoneChannel {
  func publishEvents(_ library: Library) async throws {
    let pending = try await library.pendingEvents(binding)
    guard !pending.isEmpty, try await send("operations.capabilities")["recent_events"] == .int(1) else { return }
    for offset in stride(from: 0, to: pending.count, by: 64) {
      let batch = Array(pending.dropFirst(offset).prefix(64))
      let reply = try await send("operations.publish", ["events": .array(batch.compactMap(\.wire).map(DeviceJSON.object))])
      guard reply["accepted"] == .int(Int64(batch.count)), reply["gaps"] == .int(0) else { return }
      try await library.acknowledgeEvents(batch, binding: binding)
    }
  }
}
