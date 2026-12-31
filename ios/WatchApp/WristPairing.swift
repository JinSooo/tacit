import SwiftUI

/// Only a physical confirmation ever calls finish. Polling the desktop's
/// approval stops when this sheet goes away, including a swipe to dismiss.
struct WristPairing: View {
  let courier: WatchCourier
  @Environment(\.locale) private var locale
  @Environment(\.dismiss) private var dismiss
  @State private var address = ""
  @State private var verification: WristComputer.Verification?
  @State private var editing = false
  @State private var disconnecting = false
  @State private var work: Task<Void, Never>?
  @State private var issue: String?

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 9) {
          if let verification {
            WristCode(code: verification.code, waiting: work != nil, accept: { compare(verification) },
                      cancel: cancel)
          } else if courier.desktop.pairingUnreadable && !editing {
            WristPairingRecovery(reconnect: { issue = nil; editing = true },
                                usePhone: { disconnecting = true })
          } else if let computer = courier.desktop.computer, !editing {
            VStack(spacing: 5) {
              Image(systemName: "desktopcomputer").font(.title2).foregroundStyle(wristAccent)
                .accessibilityHidden(true)
              SwiftUI.Text(computer.address).font(.headline.monospacedDigit()).lineLimit(1)
                .minimumScaleFactor(0.64).accessibilityLabel(String(computer.address))
              if computer.needsVerification == true {
                caption("电脑未确认连接。请检查地址和配对。录音仍在表上。", "Check the address and pairing. Your recordings are on this watch.")
              } else {
                caption("新录音在这台电脑上转写。原声保存在手表。", "New clips go here for local transcription. Originals stay on this watch.")
              }
            }
            Button(computer.needsVerification == true ? locale.words("检查地址", "Check address") : locale.words("更改地址", "Change address")) {
              issue = nil
              address = computer.address
              editing = true
            }
            Button(locale.words("断开连接…", "Disconnect…"), role: .destructive) { disconnecting = true }
              .padding(.top, 6)
          } else {
            WristAddress(address: $address, changing: editing && courier.desktop.computer != nil,
                         busy: work != nil, action: connect)
            if editing {
              Button(locale.words("取消", "Cancel"), role: .cancel) { cancel(); editing = false }
            }
          }
          if let issue {
            SwiftUI.Text(issue).font(.footnote).foregroundStyle(wristAccent).fixedSize(horizontal: false, vertical: true)
          }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 2)
      }
      .navigationTitle(title)
    }
    .sheet(isPresented: $disconnecting) {
      ScrollView {
        VStack(spacing: 10) {
          SwiftUI.Text(courier.desktop.pairingUnreadable ? locale.words("改用 iPhone？", "Use iPhone?") :
            locale.words("断开电脑？", "Disconnect?")).font(.headline)
          caption("新录音将交给配对的 iPhone。已有录音只留在表上，不能改发其他设备。电脑上已保存的文字不受影响。",
                  "New clips will go to your paired iPhone. Existing originals stay on the watch and can’t be sent elsewhere. Saved text is unchanged.")
          Button(locale.words("取消", "Cancel"), role: .cancel) { disconnecting = false }
          Button(courier.desktop.pairingUnreadable ? locale.words("改用 iPhone", "Use iPhone") :
                   locale.words("断开连接", "Disconnect"), role: .destructive) {
            disconnecting = false
            do { try courier.selectComputer(nil); dismiss() }
            catch { issue = locale.words("未能断开，请重试。", "Couldn’t disconnect. Try again.") }
          }
        }
        .multilineTextAlignment(.center)
      }
    }
    .onDisappear { cancel() }
  }

  private var title: String {
    if verification != nil { return locale.words("核对数字", "Verify code") }
    if courier.desktop.pairingUnreadable { return locale.words("重新配对", "Pair again") }
    if editing { return locale.words("更改地址", "New address") }
    return courier.desktop.computer == nil ? locale.words("连接电脑", "Connect") : locale.words("电脑", "Computer")
  }

  private func caption(_ zh: String, _ en: String) -> some View {
    SwiftUI.Text(locale.words(zh, en)).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
  }

  private func cancel() {
    work?.cancel()
    work = nil
    if let pending = verification {
      verification = nil
      let network = courier.desktop.network
      Task { await pending.cancel(using: network) }
    }
    issue = nil
  }

  private func run(_ action: @escaping @MainActor () async throws -> Void) {
    guard work == nil else { return }
    issue = nil
    work = Task { @MainActor in
      defer { if !Task.isCancelled { work = nil } }
      do { try await action() }
      catch {
        guard !Task.isCancelled else { return }
        switch error {
        case WristComputer.Failure.address:
          issue = locale.words("请核对电脑上显示的局域网地址。", "Check the local address on your computer.")
        case WristComputer.Failure.invitation:
          verification = nil
          issue = locale.words("请在电脑的「设备」里重新添加手表。", "Add the watch again in Devices on your computer.")
        case WristComputer.Failure.removed:
          issue = locale.words("这台电脑没有配对。请核对地址，或断开后重新配对。", "Check the address. If unpaired, disconnect and pair again.")
        case WristTransfer.Failure.inaccessible:
          issue = locale.words("请先解锁手表并结束录音。", "Unlock the watch and finish recording.")
        default:
          issue = locale.words("未连上。请检查两端的 Wi-Fi 和电脑地址。", "Check Wi-Fi on both devices and verify the address.")
        }
      }
    }
  }

  private func connect() {
    let input = address.trimmingCharacters(in: .whitespacesAndNewlines)
    let network = courier.desktop.network
    run {
      if let old = courier.desktop.computer, editing {
        let candidate = WristComputer(address: input, hub: old.hub, publicKey: old.publicKey,
                                      device: old.device, privateKey: old.privateKey)
        _ = try await candidate.check(using: network)
        try Task.checkCancellation()
        try courier.selectComputer(candidate)
        editing = false
      } else {
        let challenge = try await WristComputer.begin(input, using: network)
        guard !Task.isCancelled else {
          Task { await challenge.cancel(using: network) }
          return
        }
        verification = challenge
      }
    }
  }

  private func compare(_ pending: WristComputer.Verification) {
    let network = courier.desktop.network
    run {
      for _ in 0..<60 {
        let result = try await pending.finish(using: network)
        try Task.checkCancellation()
        if let result {
          try courier.selectComputer(result)
          verification = nil
          return
        }
        try await Task.sleep(for: .seconds(2))
      }
      issue = locale.words("电脑尚未确认，请核对后重试。", "Confirm on the computer, then retry.")
    }
  }
}

struct WristPairingRecovery: View {
  let reconnect: () -> Void
  let usePhone: () -> Void
  @Environment(\.locale) private var locale

  var body: some View {
    VStack(spacing: 9) {
      SwiftUI.Text(locale.words("配对信息无法读取。\n新录音仅存手表，\n修复后也不会补传。",
                                "Pairing error.\nNew clips stay here\nand never sync."))
        .font(.footnote).fixedSize(horizontal: false, vertical: true)
      Button(locale.words("重新配对电脑", "Pair computer"), action: reconnect).tint(wristAccent)
      Button(locale.words("改用 iPhone…", "Use iPhone…"), action: usePhone)
    }
    .multilineTextAlignment(.center)
  }
}

struct WristAddress: View {
  @Binding var address: String
  let changing: Bool
  let busy: Bool
  let action: () -> Void
  @Environment(\.locale) private var locale

  var body: some View {
    let prompt = locale.words("电脑地址", "Computer address")
    let input = address.trimmingCharacters(in: .whitespacesAndNewlines)
    VStack(spacing: 8) {
      if !changing {
        SwiftUI.Text(locale.words("在电脑上打开「设备」\n添加 Apple Watch", "On your computer, add Apple Watch in Devices."))
          .font(.footnote).foregroundStyle(.secondary)
      }
      TextFieldLink(prompt: SwiftUI.Text(prompt)) {
        HStack(spacing: 5) {
          if input.count <= 15 { Image(systemName: input.isEmpty ? "keyboard" : "pencil").font(.footnote) }
          SwiftUI.Text(input.isEmpty ? prompt : input).font(.body.monospacedDigit())
            .lineLimit(1).minimumScaleFactor(0.62)
        }
      } onSubmit: { value in
        address = value.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      .disabled(busy)
      .accessibilityLabel(prompt)
      .accessibilityValue(input.map(String.init).joined(separator: " "))
      .accessibilityIdentifier("watch.address")
      Button(action: action) {
        if busy {
          SwiftUI.Text(locale.words("正在连接…", "Connecting…"))
        } else {
          SwiftUI.Text(changing ? locale.words("验证地址", "Check address") : locale.words("下一步", "Continue"))
        }
      }
      .disabled(input.isEmpty || busy)
      .tint(wristAccent)
      .accessibilityIdentifier("watch.connect")
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
  }
}

struct WristCode: View {
  let code: String
  let waiting: Bool
  let accept: () -> Void
  let cancel: () -> Void
  @Environment(\.locale) private var locale

  var body: some View {
    VStack(spacing: 6) {
      HStack(spacing: 14) {
        SwiftUI.Text(String(code.prefix(4)))
        SwiftUI.Text(String(code.suffix(4)))
      }
      .font(.system(.title3, design: .rounded, weight: .semibold)).monospacedDigit()
      .padding(.horizontal, 5)
      .lineLimit(1).minimumScaleFactor(0.67)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(code.map(String.init).joined(separator: " "))
      if waiting {
        Label(locale.words("请在电脑确认", "Confirm on computer"), systemImage: "desktopcomputer")
          .font(.footnote).foregroundStyle(wristAccent)
      } else {
        SwiftUI.Text(locale.words("请与电脑上的数字核对", "Check against your computer."))
          .font(.footnote.weight(.medium)).foregroundStyle(.primary)
        SwiftUI.Text(locale.words("新录音加密发往电脑。转写后，表上原声按电脑设定的期限保留。",
                                  "This computer receives encrypted clips. Its retention period applies on the watch after transcription."))
          .font(.footnote).foregroundStyle(.secondary)
        Button(locale.words("数字一致，连接", "Codes match"), action: accept)
          .tint(wristAccent).accessibilityIdentifier("watch.confirm")
      }
      Button(locale.words("取消", "Cancel"), role: .cancel, action: cancel)
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
  }
}
