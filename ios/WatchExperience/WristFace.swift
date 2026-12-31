import SwiftUI
#if os(iOS)
@testable import Tacit
#endif

struct WristDelivery: Equatable {
  enum State { case ready, waiting, openPhone, unlockPhone, retry, stalled, sent, changed, expired, removed, damaged, locked }
  var state = State.ready
  var pending = 0
  var interrupted = false
  var direct = false
  var pairingUnreadable = false
}

/// Work in the safe content rectangle. Balance the unequal top and bottom
/// insets so the centre is the screen centre, including the space for the clock.
struct WristFaceLayout {
  let size: CGSize
  let center: CGPoint
  let side: CGFloat
  static let footer: CGFloat = 38

  init(size: CGSize, insets: EdgeInsets) {
    self.size = size
    let middle = (size.height + insets.bottom - insets.top) / 2
    let y = min(max(24, middle), max(24, size.height - Self.footer - 24))
    center = CGPoint(x: size.width / 2, y: y)
    side = max(0, min(112, size.width * 0.58, 2 * min(y, size.height - Self.footer - y)))
  }
}

/// The action stays in one place. The centre becomes a stop square and the
/// elapsed time is driven by durable samples, never by the time since a tap.
struct WristFace: View {
  let layout: WristFaceLayout
  let phase: WristRecorder.Phase
  let frames: Int64
  let problem: WristRecorder.Problem?
  let delivery: WristDelivery
  let reduceMotion: Bool
  let action: () -> Void
  var review: () -> Void = {}
  var quiet = false
  var transferred = false
  var resuming = false
  var computer: (() -> Void)?
  var linked = false

  @Environment(\.locale) private var locale
  @Environment(\.colorScheme) private var scheme
  @Environment(\.isLuminanceReduced) private var dimmed

  @State private var explaining = false
  @State private var receiptVisible = true
  @State private var handoffVisible = true

  private var active: Bool { phase == .recording || phase == .starting }
  private var unavailable: Bool { phase == .idle && !resuming && (problem == .denied || delivery.state == .locked) }
  private var transferWarning: Bool {
    [.changed, .expired, .removed, .damaged, .locked, .retry, .stalled].contains(delivery.state)
  }
  private var computerWarning: Bool {
    delivery.pairingUnreadable || (linked && delivery.direct && (delivery.state == .retry || delivery.state == .changed))
  }

  private var computerLabel: String {
    if delivery.pairingUnreadable {
      return words("请修复电脑配对。新录音仅存手表，修复后也不补传。",
                   "Check pairing. New clips stay on this watch and won’t sync later.")
    }
    if computerWarning {
      return delivery.state == .retry ? words("电脑暂时离线", "Computer offline") :
        words("请检查电脑连接", "Check the computer connection")
    }
    return linked ? words("已连接的电脑", "Paired computer") : words("连接电脑", "Connect to computer")
  }

  private func words(_ zh: String, _ en: String) -> String {
    locale.language.languageCode?.identifier == "zh" ? zh : en
  }

  private var title: String {
    switch phase {
    case .idle where problem == .denied: words("麦克风已关闭", "Mic off")
    case .idle where unavailable: words("请先解锁", "Locked")
    case .idle where problem == .interrupted: words("继续录音", "Resume recording")
    case .idle: words("开始录音", "Record")
    case .requesting: words("等待授权", "Allow access")
    case .starting: words("正在开启…", "Starting…")
    case .recording: words("停止录音", "Stop recording")
    case .saving: words("正在保存", "Saving")
    }
  }

  private var spokenStatus: String {
    if phase == .starting { return title }
    guard phase == .recording else { return "" }
    if quiet { return words("正在录音", "Recording") }
    let duration = Duration.seconds(frames / Int64(WristTransfer.rate))
      .formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide).locale(locale))
    return words("正在录音，\(duration)", "Recording, \(duration)")
  }

  private var elapsed: String {
    let seconds = frames / Int64(WristTransfer.rate)
    return seconds >= 3600
      ? String(format: "%lld:%02lld:%02lld", seconds / 3600, seconds / 60 % 60, seconds % 60)
      : String(format: "%02lld:%02lld", seconds / 60, seconds % 60)
  }

  private var detail: String {
    // The outbox can become inaccessible after a recording is interrupted.
    // Tapping the central lock must explain that lock, not the earlier stop.
    if unavailable && problem != .denied { return deliveryDetail }
    switch problem {
    case .denied:
      return words("请在手表设置中允许使用麦克风", "Allow microphone access in Settings.")
    case .input:
      return frames > 0 ? words("输入中断，已保留前段", "Mic stopped. Earlier audio saved.")
                        : words("没收到声音，请重试", "No audio. Try again.")
    case .interrupted:
      return frames > 0 ? words("录音中断，已保留前段", "Interrupted. Earlier audio saved.")
                        : words("录音中断，请重试", "Interrupted. Try again.")
    case .storage:
      return words("保存遇到问题，请检查手表空间", "Couldn’t finish saving. Check watch storage.")
    case .thermal:
      return words("手表过热，降温后再录", "Let your watch cool, then tap Record.")
    case .locked:
      return words("请解锁手表后重试", "Unlock your watch and retry.")
    case nil: return deliveryDetail
    }
  }

  private var deliveryDetail: String {
    let count = delivery.pending
    let saved = count > 1 ? words("\(count) 段在手表", "\(count) on watch") : words("已存手表", "On watch")
    if delivery.direct { return saved }
    switch delivery.state {
    case .ready: return words("请先征得在场人同意", "Ask everyone first")
    case .sent: return words("iPhone 已收到", "Saved on iPhone")
    case .waiting:
      if delivery.interrupted { return words("\(saved)，包含中断前的录音", "\(saved), including interrupted audio.") }
      return words("\(saved) · 待同步", "\(saved) · Pending")
    case .openPhone: return words("\(saved)\n在手机打开 Tacit", "\(saved). Open Tacit on iPhone.")
    case .unlockPhone: return words("\(saved)，请解锁 iPhone", "\(saved). Unlock iPhone.")
    case .retry: return words("\(saved)，稍后会再试", "\(saved). Will retry.")
    case .stalled: return words("\(saved) · 同步未完成", "\(saved) · Review")
    case .expired: return words("\(saved)，请在 iPhone 延长保留期", "\(saved). Extend retention on iPhone.")
    case .removed: return words("原件仍在手表\n查看手机删除情况", "Original on watch. Review deletion.")
    case .changed: return words("\(saved)，只能送到原 iPhone", "\(saved). Original iPhone needed.")
    case .damaged: return words("有录音无法读取，仍在手表上", "Unreadable audio kept on watch.")
    case .locked: return words("无法打开录音，请解锁手表后重试", "Unlock your watch to open recordings.")
    }
  }

  private var transferSymbol: String {
    if delivery.direct { return transferWarning && !computerWarning ? "exclamationmark.circle" : "waveform" }
    return switch delivery.state {
    case .openPhone: "iphone"
    case .unlockPhone, .locked: "lock.fill"
    case .expired: "hourglass"
    case .retry: "clock.arrow.circlepath"
    case .stalled: "arrow.triangle.2.circlepath"
    case .changed, .removed, .damaged: "exclamationmark.triangle.fill"
    default: delivery.interrupted ? "tray.full.fill" : "clock"
    }
  }

  private var problemSymbol: String {
    switch problem {
    case .thermal: "thermometer.high"
    case .storage: "internaldrive.fill"
    case .locked: "lock.fill"
    case .denied: "mic.slash.fill"
    default: "waveform.slash"
    }
  }

  var body: some View {
    ZStack(alignment: .bottom) {
      control.position(layout.center)
      footer.frame(height: WristFaceLayout.footer)
    }
    .frame(width: layout.size.width, height: layout.size.height)
    .background(scheme == .dark ? Color.black : Color(white: 0.98))
    .alert(words("手表录音", "Watch recording"), isPresented: $explaining) {
      Button(words("好", "OK"), role: .cancel) {}
    } message: { SwiftUI.Text(detail) }
    .task(id: delivery.state) {
      receiptVisible = true
      guard delivery.state == .sent else { return }
      do { try await Task.sleep(for: .seconds(3)) } catch { return }
      receiptVisible = false
    }
    .task(id: transferred) {
      handoffVisible = transferred
      guard transferred else { return }
      do { try await Task.sleep(for: .seconds(4)) } catch { return }
      handoffVisible = false
    }
  }

  private var control: some View {
    let side = layout.side
    return Button {
      if unavailable { explaining = true } else { action() }
    } label: {
      ZStack {
        Image(decorative: "Signal").resizable().aspectRatio(contentMode: .fit)
          .opacity(unavailable ? 0.5 : 1)
        Group {
          if resuming {
            WristMark(phase: .starting, reduceMotion: true)
          } else if unavailable || phase == .saving || phase == .requesting {
            Image(systemName: unavailable ? (problem == .denied ? "mic.slash.fill" : "lock.fill") : "ellipsis")
              .resizable().scaledToFit().padding(2)
          } else if phase == .idle, problem == .interrupted, !transferred {
            Image(systemName: "arrow.clockwise")
              .resizable().scaledToFit().fontWeight(.semibold)
              .foregroundStyle(scheme == .dark ? Color(red: 1, green: 0.55, blue: 0.36) : Color(red: 0.72, green: 0.21, blue: 0.04))
          } else {
            WristMark(phase: phase, reduceMotion: reduceMotion || dimmed)
          }
        }
        .frame(width: side * 0.37, height: side * 0.37)
        .offset(y: side * 0.04)
      }
      .frame(width: side, height: side)
      .contentShape(Circle())
    }
    .buttonStyle(WristPress(reduced: reduceMotion || dimmed))
    .disabled(!resuming && (phase == .saving || phase == .requesting))
    .accessibilityLabel(resuming ? words("取消自动恢复", "Cancel auto resume") :
      (active ? words("停止录音", "Stop recording") : title))
    .accessibilityValue(resuming ? words("等待恢复录音", "Waiting to resume") : (unavailable ? detail : spokenStatus))
    .accessibilityHint(phase == .idle && !unavailable && !resuming ? words("请先征得在场人同意", "Ask everyone first") : "")
    .accessibilityAddTraits(phase == .recording ? .updatesFrequently : [])
    .accessibilityIdentifier("watch.record")
  }

  @ViewBuilder private var footer: some View {
    if resuming {
      Image(systemName: "arrow.clockwise").foregroundStyle(secondary).accessibilityHidden(true)
    } else if phase == .recording && !quiet {
      SwiftUI.Text(elapsed)
        .font(.system(.title3, design: .rounded, weight: .medium)).monospacedDigit()
        .lineLimit(1).minimumScaleFactor(0.65)
        .padding(.horizontal, 8)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    } else if phase == .idle {
      let confirmed = transferred && handoffVisible && !transferWarning && problem == nil
      let switched = words("已切换到 iPhone 录音", "Switched to iPhone recording")
      HStack(spacing: 6) {
        if let computer, problem == nil || problem == .interrupted {
          Button(action: computer) {
            Image(systemName: "desktopcomputer")
              .foregroundStyle(linked && !computerWarning ? Color.primary : secondary)
              .overlay(alignment: .bottomTrailing) {
                if computerWarning {
                  Image(systemName: delivery.state == .retry && !delivery.pairingUnreadable ? "wifi.slash" : "exclamationmark.circle.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(attention)
                    .background(Circle().fill(.black).padding(-2))
                    .offset(x: 5, y: 2)
                }
              }
              .frame(width: 44, height: WristFaceLayout.footer)
              .contentShape(Rectangle())
          }
          .accessibilityLabel(computerLabel)
          .accessibilityIdentifier("watch.computer")
        }
        // The central arrow is already the action for an interrupted take.
        // Keep the footer for a distinct problem or the local copies.
        if problem != nil && problem != .interrupted && !unavailable {
          Button { explaining = true } label: {
            Image(systemName: problemSymbol).foregroundStyle(attention)
              .frame(width: 44, height: WristFaceLayout.footer)
              .contentShape(Rectangle())
          }
          .accessibilityLabel(detail)
          .accessibilityIdentifier("watch.problem")
        }
        if delivery.pending > 0 {
          Button(action: review) {
            HStack(spacing: 4) {
              if confirmed {
                confirmedSymbol
              } else {
                Image(systemName: transferSymbol)
              }
              if (confirmed || delivery.pending > 1) && (problem == nil || delivery.pending < 100) {
                SwiftUI.Text(delivery.pending, format: .number).font(.footnote.monospacedDigit())
                  .lineLimit(1).minimumScaleFactor(0.7)
              }
            }
            .foregroundStyle(transferWarning && !computerWarning ? attention : secondary)
            .frame(minWidth: 44, minHeight: WristFaceLayout.footer)
            .contentShape(Rectangle())
          }
          .accessibilityLabel(confirmed ? switched + ". " + deliveryDetail : deliveryDetail)
          .accessibilityHint(words("查看手表上的录音", "Review recordings on this watch"))
          .accessibilityIdentifier("watch.copies")
        } else if confirmed {
          confirmedSymbol.foregroundStyle(secondary).accessibilityLabel(switched)
        } else if problem == nil && !(transferred && handoffVisible) && receiptVisible && delivery.state == .sent {
          Image(systemName: "checkmark.circle.fill").foregroundStyle(secondary)
            .accessibilityLabel(deliveryDetail)
        }
      }
      .font(.body.weight(.medium))
      .dynamicTypeSize(...DynamicTypeSize.xxLarge)
      .buttonStyle(.plain)
    }
  }

  private var confirmedSymbol: some View {
    // A microphone switch is independent of delivery. Reserve the check
    // for a durable receipt and keep the pending count alongside the phone.
    HStack(spacing: 2) {
      Image(systemName: "arrow.right").font(.footnote.weight(.semibold))
      Image(systemName: "iphone")
    }
    .accessibilityElement(children: .ignore)
  }

  private var attention: Color {
    scheme == .dark ? Color(red: 1, green: 0.53, blue: 0.62) : Color(red: 0.69, green: 0.11, blue: 0.28)
  }
  private var secondary: Color { Color(white: scheme == .dark ? 0.73 : 0.36) }
}

private struct WristPress: ButtonStyle {
  let reduced: Bool
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .opacity(configuration.isPressed ? 0.72 : 1)
      .animation(reduced ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

private struct WristMark: View {
  let phase: WristRecorder.Phase
  let reduceMotion: Bool
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    GeometryReader { proxy in
      let side = proxy.size.width
      let active = phase == .starting || phase == .recording
      let amber = scheme == .dark ? Color(red: 1, green: 0.55, blue: 0.36) : Color(red: 0.72, green: 0.21, blue: 0.04)
      RoundedRectangle(cornerRadius: active ? side * 0.16 : side / 2, style: .continuous)
        .strokeBorder(phase == .starting ? amber : .clear, lineWidth: 2.5)
        .background {
          RoundedRectangle(cornerRadius: active ? side * 0.16 : side / 2, style: .continuous)
            .fill(phase == .starting ? .clear : active ? Color.primary : amber)
        }
        .scaleEffect(active ? 0.76 : 1)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: phase)
    }.accessibilityHidden(true)
  }
}
