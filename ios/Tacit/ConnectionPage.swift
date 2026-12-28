import SwiftUI
import VisionKit
import AVFoundation

struct ConnectionPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var invitation = ""
  @State private var address = ""
  @State private var scanning = false
  @State private var confirmation = false
  @State private var leaving = false
  @State private var denied = false
  @State private var validation: String?
  @State private var pairing = false
  @State private var justPaired = false

  private var link: Connection { phone.connection }
  private var parsed: DevicePairingInvitation? { try? DevicePairingInvitation.parse(invitation) }

  var body: some View {
    let preview = parsed
    Form {
      if let name = link.name {
        Section {
          HStack(spacing: 12) {
            if justPaired {
              InkSeal(paired: true)
            } else {
              Image(systemName: "desktopcomputer").foregroundStyle(Paper.muted)
                .frame(width: 44, height: 44).accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 4) {
              SwiftUI.Text(name).font(.headline).foregroundStyle(Paper.ink).fixedSize(horizontal: false, vertical: true)
              ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { connectionStatus }.fixedSize()
                VStack(alignment: .leading, spacing: 4) { connectionStatus }
              }.font(.footnote)
            }
          }
          .accessibilityElement(children: .combine)
          if let time = link.lastSync {
            LabeledContent(words("上次同步", "Last sync")) { SwiftUI.Text(time, style: .relative) }
          }
          if let route = link.route {
            LabeledContent(words("连接方式", "Connection"), value: route == "direct" ? words("直连", "Direct") : words("中转信箱", "Mailbox"))
          }
          if !link.mailbox.isEmpty { LabeledContent(words("中转信箱", "Mailbox"), value: link.mailbox) }
          if link.rejected > 0 {
            SwiftUI.Text(words("\(link.rejected) 条文字未被电脑接收。", "\(link.rejected) records were rejected.")).foregroundStyle(Paper.warning)
          }
          if link.deletes > 0 {
            SwiftUI.Text(words("\(link.deletes) 条删除待电脑确认。", "\(link.deletes) deletions awaiting confirmation.")).foregroundStyle(Paper.warning)
          }
          if link.canView {
            NavigationLink(words("使用电脑的设置", "Use computer settings")) { ComputerSettings() }
          }
          Button(words("同步", "Sync")) { Task { await link.sync(phone, retry: true) } }
            .buttonStyle(PaperActionStyle())
        }
      } else {
        Section {
          VStack(alignment: .leading, spacing: 8) {
            PreferenceLabel(words("在电脑上添加手机", "Add a phone on your computer"), "desktopcomputer").font(.headline)
            PreferenceNote(words("打开电脑上的 Tacit，进入「设置 → 设备」。在这里扫描电脑上的二维码，或粘贴邀请链接。",
                                 "In Tacit on your computer, open Settings → Devices. Scan its QR code here or paste an invitation link."))
          }.padding(.vertical, 6)
          Button { scan() } label: {
            Label(words("扫码", "Scan code"), systemImage: "qrcode.viewfinder").frame(minHeight: 44)
          }
          PreferenceInput(words("粘贴邀请链接", "Paste invitation"), text: $invitation, secure: true)
            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
          if let invite = preview {
            LabeledContent(invite.hubName, value: invite.role == "view" ? words("查看", "View") : words("采集", "Collect"))
          }
          Button {
            do {
              let invite = try DevicePairingInvitation.parse(invitation)
              guard invite.role != "admin" else { throw PhoneLinkError.noAccess }
              _ = try PhoneRoute.manual(address)
              confirmation = true
            } catch { validation = Connection.explanation(error) }
          } label: {
            SwiftUI.Text(words("连接", "Connect")).frame(maxWidth: .infinity)
          }
          .buttonStyle(PaperActionStyle(primary: true))
          .disabled(invitation.isEmpty || !phone.ready)
          .preparationStroke(when: preview != nil && preview?.role != "admin" && phone.ready)
        } footer: {
          PreferenceNote(words("连接后，可同步的新旧转写和导入的微信文字会发到这台电脑。原声留在 iPhone。",
                               "The computer receives eligible past and future transcripts and imported WeChat text. Audio stays on this iPhone."))
        }
      }
      if link.busy {
        PaperLoading(link.name == nil ? words("正在连接…", "Connecting…") : words("正在同步…", "Syncing…"))
      } else if let message = validation ?? link.issue {
        SwiftUI.Text(message).foregroundStyle(Paper.warning)
      }
      Section {
        PreferenceInput(words("地址和设备端口", "Address and device port"), text: $address)
          .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
        if link.name != nil && address != link.manual {
          Button(words("保存并连接", "Save and connect")) { Task { await link.setAddress(address, phone: phone) } }
        }
      } header: { SwiftUI.Text(words("直连地址", "Direct address")) }
      footer: {
        PreferenceNote(words("通常留空。跨网络使用 Tailscale 时，填电脑的 Tailscale 地址和 Tacit 设备端口。",
                         "Usually left blank. For Tailscale, enter the computer’s Tailscale address and Tacit device port."))
      }
      if link.name != nil {
        Section {
          Button(words("断开连接…", "Disconnect…"), role: .destructive) { leaving = true }.foregroundStyle(Paper.warning)
        }
      }
    }
    .font(Paper.body).disabled(link.busy).scrollContentBackground(.hidden)
    .page(words("连接电脑", "Connect computer"))
    .onAppear { address = link.manual }
    .onDisappear { pairing = false; justPaired = false }
    .onChange(of: scenePhase) {
      // A system permission sheet can temporarily make this scene inactive.
      if scenePhase == .background { pairing = false; justPaired = false }
    }
    .onChange(of: invitation) { validation = nil }
    .onChange(of: link.name) { old, name in
      justPaired = pairing && old == nil && name != nil && link.issue == nil && scenePhase == .active
      pairing = false
      if name != nil { invitation = "" }
      address = link.manual
    }
    .task(id: justPaired) {
      guard justPaired else { return }
      do { try await Task.sleep(for: .milliseconds(1400)) } catch { return }
      justPaired = false
    }
    .sheet(isPresented: $scanning) {
      NavigationStack {
        InvitationScanner { value in invitation = value; scanning = false }
          .ignoresSafeArea(edges: .bottom)
          .navigationTitle(words("扫描电脑二维码", "Scan the code on your computer"))
          .navigationBarTitleDisplayMode(.inline)
          .toolbar { Button(words("取消", "Cancel")) { scanning = false } }
      }
    }
    .alert(words("相机访问已关闭", "Camera access is off"), isPresented: $denied) {
      Button(words("打开设置", "Open Settings")) { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }
      Button(words("取消", "Cancel"), role: .cancel) {}
    }
    .confirmationDialog(words("连接到「\(parsed?.hubName ?? "")」？", "Connect to \(parsed?.hubName ?? "")?"),
                        isPresented: $confirmation, titleVisibility: .visible) {
      Button(words("连接并同步", "Connect and sync")) {
        guard let invite = parsed else { validation = Connection.explanation(PhoneLinkError.expired); return }
        pairing = true
        Task {
          await link.pair(invite, address: address, phone: phone)
          if link.name == nil { pairing = false }
        }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("仍可同步的旧转写、新转写和导入的微信文字都会发给这台电脑。还会同步近 7 天的录音和同步状态、重试按钮记录（仅时间和操作代码）。原始录音留在 iPhone。两端的删除和修正会同步。",
                       "This computer will receive eligible earlier and future transcripts and imported WeChat text. It also receives seven days of recording and sync states and retry taps (codes and times only). Audio stays on this iPhone. Deletions and corrections sync both ways."))
    }
    .confirmationDialog(words("断开电脑连接？", "Disconnect this computer?"), isPresented: $leaving, titleVisibility: .visible) {
      Button(words("断开连接", "Disconnect"), role: .destructive) { Task { await link.disconnect(phone) } }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("移除电脑同步来的时间线和原文。本机转写、录音、声音和总结保留。电脑尚未确认的删除可能无法送达。",
                       "Shared timeline and originals will be removed. Local recordings, transcripts, voice and summaries stay here. Pending deletions may not reach the computer."))
    }
  }

  @ViewBuilder private var connectionStatus: some View {
    SwiftUI.Text(link.canView ? words("查看", "View") : words("采集", "Collect")).foregroundStyle(Paper.muted)
    if justPaired { SwiftUI.Text(words("连上了", "Connected")).foregroundStyle(Paper.accent) }
  }

  private func scan() {
    guard DataScannerViewController.isSupported else {
      validation = words("当前设备无法扫码，请粘贴邀请链接。", "Paste the invitation on this device.")
      return
    }
    Task {
      guard await AVCaptureDevice.requestAccess(for: .video) else { denied = true; return }
      if DataScannerViewController.isAvailable { scanning = true }
      else { validation = words("相机暂不可用，请粘贴邀请链接。", "Camera unavailable. Paste an invitation instead.") }
    }
  }
}

private struct InvitationScanner: UIViewControllerRepresentable {
  var found: (String) -> Void
  func makeCoordinator() -> Coordinator { Coordinator(found) }
  func makeUIViewController(context: Context) -> DataScannerViewController {
    let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
      qualityLevel: .balanced, recognizesMultipleItems: false, isHighlightingEnabled: true)
    scanner.delegate = context.coordinator
    Task { @MainActor in
      do { try scanner.startScanning() } catch { context.coordinator.finish("") }
    }
    return scanner
  }
  func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
  static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) { scanner.stopScanning() }
  @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
    private var found: ((String) -> Void)?
    init(_ found: @escaping (String) -> Void) { self.found = found }
    func finish(_ value: String) { found?(value); found = nil }
    func dataScanner(_ scanner: DataScannerViewController, didAdd added: [RecognizedItem], allItems: [RecognizedItem]) {
      for item in added {
        if case .barcode(let code) = item, let value = code.payloadStringValue,
           value.hasPrefix("tacit://pair?"), value.utf8.count < 16500 { finish(value); break }
      }
    }
  }
}
