import SwiftUI

struct WristCopy: Identifiable, Equatable {
  let id: UUID
  var start: Date?
  var duration: TimeInterval?
  var interrupted = false
  var queued = false
  var busy = false
  var state = WristDelivery.State.waiting
  var upload: WristUpload?
  var watchOnly = false
  var detached = false
  var needsVerification = false

  var canRetry: Bool {
    if let upload { return !queued && !busy && !detached && !needsVerification && upload.canRetry }
    return !queued && !busy && [.waiting, .retry, .stalled, .expired].contains(state)
  }

  func name(in locale: Locale) -> String {
    if let start {
      return start.formatted(.dateTime.month(.abbreviated).day().hour().minute().second().locale(locale))
    }
    return locale.words("录音", "Recording") + " · " + id.uuidString.suffix(4)
  }
}

extension Locale {
  func words(_ zh: String, _ en: String) -> String {
    language.languageCode?.identifier == "zh" ? zh : en
  }
}

struct WristCopies: View {
  let items: [WristCopy]
  let retry: (UUID) -> Void
  let remove: (UUID) throws -> Void
  var authorize: ((UUID) throws -> Void)?
  let player: WristListening
  @Environment(\.locale) private var locale
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      List(items) { item in
        NavigationLink(value: item.id) { WristCopyLabel(item: item) }
      }
      .navigationTitle(locale.words("手表上的录音", "On watch"))
      .navigationDestination(for: UUID.self) { id in
        if let item = items.first(where: { $0.id == id }) {
          WristCopyPage(item: item, retry: retry, remove: remove, authorize: authorize, player: player)
        } else {
          SwiftUI.Text(locale.words("此副本已不在手表上", "No longer on your watch"))
        }
      }
    }
    .onChange(of: items.isEmpty) { if items.isEmpty { dismiss() } }
  }
}

struct WristCopyLabel: View {
  let item: WristCopy
  var detail = false
  var playbackFailed = false
  @Environment(\.locale) private var locale

  private var status: String {
    if let upload = item.upload {
      if item.watchOnly { return locale.words("仅存手表，不会补传", "Watch only. Won’t sync.") }
      if item.detached { return locale.words("保留在手表上", "Kept on watch") }
      if item.needsVerification { return locale.words("请在主屏点电脑图标，检查连接。", "Tap the computer icon to check the connection.") }
      if item.queued && upload.state != .processing { return locale.words("正在同步", "Sending") }
      return switch upload.state {
      case .waiting: locale.words("等待电脑", "Waiting for computer")
      case .processing: locale.words("电脑正在转写", "Transcribing on computer")
      case .ready: locale.words("文字已存电脑", "Text on computer")
      case .consent: locale.words("待你确认转写", "Review before transcribing")
      case .retry: locale.words("等待重连", "Reconnecting")
      case .stalled: locale.words("同步未完成", "Couldn’t sync")
      case .expired: locale.words("已过电脑保留期", "Past retention period")
      case .removed: locale.words("电脑已移除", "Removed on computer")
      case .empty: locale.words("未识别出文字", "No words recognized")
      }
    }
    switch item.state {
    case .damaged: return locale.words("无法读取", "Unreadable")
    case .changed: return locale.words("需要原 iPhone", "Needs original iPhone")
    case .expired: return locale.words("请在手机延长保留期", "Extend retention on iPhone")
    case .removed: return locale.words("iPhone 已删除部分或全部录音。原件仍在手表上。",
                                      "Some or all audio was deleted on iPhone. The original is still on this watch.")
    case .unlockPhone: return locale.words("请解锁 iPhone", "Unlock iPhone")
    case .openPhone: return locale.words("请打开手机上的 Tacit", "Open Tacit on iPhone")
    case .retry: return locale.words("稍后重试", "Retry scheduled")
    case .stalled: return locale.words("同步未完成", "Couldn’t sync")
    default: return locale.words("等待 iPhone 确认", "Awaiting iPhone")
    }
  }

  private var length: String? {
    guard let duration = item.duration else { return nil }
    if duration < 1 { return locale.words("不足 1 秒", "Under 1 sec") }
    return Duration.seconds(Int(duration)).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated).locale(locale))
  }

  var body: some View {
    VStack(alignment: detail ? .center : .leading, spacing: 3) {
      if detail, let start = item.start {
        SwiftUI.Text(start.formatted(.dateTime.hour().minute().second().locale(locale)))
          .font(.system(.title3, design: .rounded, weight: .medium)).monospacedDigit()
          .lineLimit(1).minimumScaleFactor(0.72)
        if !playbackFailed {
          SwiftUI.Text([start.formatted(.dateTime.month(.abbreviated).day().locale(locale)), length]
            .compactMap { $0 }.joined(separator: " · "))
            .font(.footnote.monospacedDigit()).foregroundStyle(.secondary)
        }
      } else {
        SwiftUI.Text(item.name(in: locale)).font(.headline)
        if let length { SwiftUI.Text(length).font(.footnote.monospacedDigit()) }
      }
      if item.interrupted { SwiftUI.Text(locale.words("录音中断", "Interrupted")).font(.footnote) }
      if playbackFailed {
        SwiftUI.Text(locale.words("无法回听，请检查音频输出。", "Can’t play. Check audio output."))
          .font(.footnote).foregroundStyle(wristAccent)
      } else {
        SwiftUI.Text(status).font(.footnote).foregroundStyle(.secondary)
      }
    }
    .multilineTextAlignment(detail ? .center : .leading)
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, alignment: detail ? .center : .leading)
    .accessibilityElement(children: .combine)
  }
}

private struct WristCopyPage: View {
  let item: WristCopy
  let retry: (UUID) -> Void
  let remove: (UUID) throws -> Void
  let authorize: ((UUID) throws -> Void)?
  let player: WristListening
  @Environment(\.dismiss) private var dismiss
  @State private var confirming = false
  @State private var consenting = false
  @State private var failed = false

  var body: some View {
    ScrollView {
      WristCopyActions(item: item, failed: failed, retry: { player.stop(); retry(item.id) },
                       ask: { player.stop(); confirming = true },
                       authorize: authorize == nil ? nil : { player.stop(); consenting = true }, player: player)
    }
    .onDisappear(perform: player.stop)
    .sheet(isPresented: $consenting) {
      ScrollView {
        WristConsent(cancel: { consenting = false }) {
          consenting = false
          do { try authorize?(item.id) } catch { failed = true }
        }
      }
    }
    .sheet(isPresented: $confirming) {
      ScrollView {
        WristCopyConfirmation(item: item, cancel: { confirming = false }) {
          confirming = false
          do {
            try remove(item.id)
            dismiss()
          } catch { failed = true }
        }
      }
    }
  }
}

struct WristListening {
  var active: UUID?
  var preparing = false
  var elapsed = 0
  var failed = false
  var enabled = true
  let listen: (UUID) -> Void
  let stop: () -> Void
}

private struct WristPlayButton: View {
  let id: UUID
  let player: WristListening
  @Environment(\.locale) private var locale

  var body: some View {
    let active = player.active == id
    let idle = player.failed ? locale.words("重试回听", "Try again") : locale.words("回听", "Play")
    let preparing = locale.words("正在连接", "Connecting")
    let elapsed = Duration.seconds(player.elapsed).formatted(.time(pattern: .minuteSecond(padMinuteToLength: 2)))
    Button { player.listen(id) } label: {
      HStack(spacing: 7) {
        Image(systemName: active ? "stop.fill" : "play.fill").font(.footnote)
        if active {
          ZStack {
            SwiftUI.Text(preparing).hidden()
            SwiftUI.Text("00:00").monospacedDigit().hidden()
            SwiftUI.Text(player.preparing ? preparing : elapsed).monospacedDigit()
          }
        } else {
          SwiftUI.Text(idle)
        }
      }
      .lineLimit(1).minimumScaleFactor(0.75)
    }
    .tint(wristAccent)
    .disabled(!player.enabled && !active)
    .accessibilityLabel(active ? locale.words("停止回听", "Stop playback") : idle)
    .accessibilityValue(active ? (player.preparing ? locale.words("正在连接", "Connecting") : elapsed) : "")
    .accessibilityIdentifier("watch.play")
  }
}

struct WristCopyActions: View {
  let item: WristCopy
  let failed: Bool
  let retry: () -> Void
  let ask: () -> Void
  var authorize: (() -> Void)?
  var player: WristListening?
  @Environment(\.locale) private var locale

  var body: some View {
    VStack(spacing: 10) {
      WristCopyLabel(item: item, detail: true, playbackFailed: player?.failed == true)
      if let player, item.state != .damaged {
        WristPlayButton(id: item.id, player: player)
      }
      if let authorize, item.upload?.canRequest == true, !item.detached, !item.needsVerification, !item.queued {
        Button(locale.words("转写这一段…", "Transcribe this clip…"), action: authorize)
      }
      if item.canRetry {
        Button(item.state == .expired ? locale.words("检查保留期", "Check retention") : locale.words("重试同步", "Retry sync"),
               action: retry)
      }
      if failed {
        SwiftUI.Text(locale.words("操作未完成，请重试", "Couldn’t finish. Try again.")).font(.footnote)
      }
      Button(role: .destructive, action: ask) {
        Label(locale.words("删除原件…", "Delete…"), systemImage: "trash")
          .font(.footnote.weight(.medium)).labelStyle(.titleAndIcon)
          .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain).foregroundStyle(.red).padding(.top, 6)
      .accessibilityLabel(locale.words("删除手表原件", "Delete watch original"))
    }
  }
}

/// The safe action comes first, even on a small watch with large text.
/// A swipe or back gesture dismisses the sheet without removing anything.
struct WristCopyConfirmation: View {
  let item: WristCopy
  let cancel: () -> Void
  let confirm: () -> Void
  @Environment(\.locale) private var locale

  private var consequence: String {
    if item.watchOnly {
      return locale.words("这是唯一一份，\n删除后无法恢复。", "This is the only copy.")
    }
    if let upload = item.upload {
      if upload.state == .ready {
        return locale.words("原声删除后无法恢复，电脑上的文字保留。",
                            "This permanently deletes the audio. Text on the computer stays.")
      }
      return locale.words("手表原声将永久删除，已发往电脑的内容无法撤回。",
                          "Permanently deletes the original. Anything already sent can’t be recalled.")
    }
    if item.state == .removed {
      return locale.words("手表上的原件删除后无法恢复。iPhone 上保留的部分不受影响。",
                          "This permanently deletes the watch original. Anything still on iPhone is unchanged.")
    }
    return locale.words("iPhone 尚未确认收到。删除后无法恢复，已发出的文件无法撤回。",
                        "iPhone hasn’t confirmed receipt. Deletion is permanent and can’t recall a file already sent.")
  }

  var body: some View {
    VStack(spacing: 8) {
      SwiftUI.Text(item.watchOnly ? locale.words("删除这段录音？", "Delete this clip?") :
        locale.words("删除手表原件？", "Delete watch original?")).font(.headline)
      SwiftUI.Text(item.name(in: locale)).font(.footnote.monospacedDigit())
      SwiftUI.Text(consequence).font(.footnote).foregroundStyle(item.watchOnly ? .primary : .secondary)
      Button(locale.words("取消", "Cancel"), role: .cancel, action: cancel)
      Button(item.watchOnly ? locale.words("永久删除录音", "Delete forever") :
        locale.words("仅从手表删除", "Delete from watch"), role: .destructive, action: confirm)
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
  }
}
