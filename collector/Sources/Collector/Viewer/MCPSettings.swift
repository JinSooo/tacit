import AppKit
import SwiftUI
import Observation
import enum CollectorCore.DeviceProtocol
import struct CollectorCore.HubBinding
import struct CollectorCore.HubError
import enum CollectorCore.L10n

struct MCPAccessState: Decodable, Equatable {
  struct Key: Decodable, Equatable, Identifiable {
    let id, name, createdAt: String
  }
  struct Sharing: Decodable, Equatable {
    let available, enabled, starting, interrupted: Bool
    let url, error: String?
  }
  let keys: [Key]
  let url: String?
  let sharing: Sharing

  var ssh: String? {
    guard let url, let port = URL(string: url)?.port else { return nil }
    return "ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:\(port):127.0.0.1:\(port) user@host"
  }
  var privateDomain: String? {
    guard let address = sharing.url, let host = URL(string: address)?.host,
          host.hasSuffix(".ts.net"), let dot = host.firstIndex(of: ".") else { return nil }
    return String(host[host.index(after: dot)...])
  }
}

private func mcpText(_ zh: String, _ en: String) -> String { L10n.text(zh: zh, en: en) }

@MainActor @Observable final class MCPConnections {
  enum Change { case create(String), revoke(String), retry, share(Bool) }
  // The one-use secret is only available to the native clipboard operation.
  private struct Issued: Decodable { let secret: String }
  private let api: HubAPI
  private let binding: HubBinding.Route
  private var refresh: UUID?
  private(set) var state: MCPAccessState?
  private(set) var busy = false
  private(set) var loadError: String?
  private(set) var warning: String?
  var receipt: String?

  init(api: HubAPI, binding: HubBinding.Route) {
    self.api = api
    self.binding = binding
  }

  private var current: Bool { binding.remote == nil && api.currentBinding == binding }

  func load() async {
    guard !busy else { return }
    let id = UUID()
    refresh = id
    guard current else { state = nil; loadError = HubError.needsLocalHub.message; return }
    do {
      let latest = try await api.call(MCPAccessState.self, "GET", "/v1/settings/mcp", nil, expectedBinding: binding)
      guard id == refresh, current, !Task.isCancelled else { return }
      state = latest
      loadError = nil
    } catch {
      guard id == refresh, !Task.isCancelled else { return }
      state = nil
      loadError = Self.problem(error)
    }
  }

  func change(_ change: Change, active: () -> Bool, copy: (String) -> Bool) async {
    guard !busy, current, active() else { return }
    busy = true
    refresh = nil
    warning = nil
    receipt = nil
    do {
      defer { busy = false }
      switch change {
      case .create(let name):
        let issued = try await api.call(Issued.self, "POST", "/v1/settings/mcp/keys", ["name": name], expectedBinding: binding)
        let copied = current && !Task.isCancelled && active() && issued.secret.hasPrefix("tacit_mcp_") && copy(issued.secret)
        receipt = copied
          ? mcpText("密钥已复制。先粘贴到 Bearer Token 或存入密码管理器，再复制地址。密钥只能复制这一次。",
                 "Key copied. Paste it into Bearer Token or save it before copying the URL. You can only copy it once.")
          : mcpText("密钥已创建但未复制。请撤销后重新创建。", "Key created but not copied. Revoke it and create another.")
      case .revoke(let id):
        guard state?.keys.contains(where: { $0.id == id }) == true else { return }
        state = try await api.call(MCPAccessState.self, "DELETE", "/v1/settings/mcp/keys/" + id, nil, expectedBinding: binding)
        return
      case .retry:
        state = try await api.call(MCPAccessState.self, "POST", "/v1/settings/mcp/retry", [:] as [String: String], expectedBinding: binding)
        return
      case .share(let enabled):
        state = try await api.call(MCPAccessState.self, "PUT", "/v1/settings/mcp/sharing", ["enabled": enabled],
                                   timeout: 16, expectedBinding: binding)
        return
      }
    } catch {
      // Failed reconnects are reported by the next live state, which may already have recovered.
      if case .share(true) = change, state?.sharing.enabled == true, (error as? HubError)?.status == 409 {
        warning = nil
      } else if let hub = error as? HubError,
                hub.hasServiceMessage("mcp_created_unconfirmed") || hub.hasServiceMessage("mcp_revoked_unconfirmed") {
        receipt = Self.problem(error)
      } else {
        warning = Self.problem(error)
      }
    }
    // The Hub may have committed a change even when the reply was lost.
    await load()
  }

  static func problem(_ error: Error) -> String {
    guard let hub = error as? HubError else { return mcpText("无法更新 MCP 连接，请重试。", "Could not update MCP access. Try again.") }
    if let entry = messages.first(where: { hub.hasServiceMessage($0.key) }) { return entry.value }
    return hub.message
  }

  static var messages: [String: String] { [
    "invalid_key_name": mcpText("请用简短的设备名，不要填入密钥。", "Enter a short device name without any secrets."),
    "duplicate_key_name": mcpText("已有同名密钥，请换个名称。", "This name is taken. Choose another name."),
    "key_limit": mcpText("最多创建 32 把密钥，请先撤销不用的密钥。", "Revoke an unused key first. The limit is 32."),
    "mcp_port_busy": mcpText("本机端口被占用，请释放后重试。", "The local port is in use. Free it and retry."),
    "mcp_in_use": mcpText("请在管理 MCP 的本机后台进行操作。", "Use the local service that manages MCP."),
    "mcp_access_unreadable": mcpText("无法读取密钥，请检查数据目录权限。", "Cannot read the keys. Check data folder permissions."),
    "mcp_save_failed": mcpText("无法保存密钥变更，请检查可用空间和目录权限。", "Could not save the change. Check storage and folder permissions."),
    "mcp_created_unconfirmed": mcpText("无法确认是否保存成功。如果列表中有这把密钥，请撤销后重新创建。", "The key may have been saved. If listed, revoke it and create another."),
    "mcp_revoked_unconfirmed": mcpText("密钥已停用，但无法确认是否保存成功。请检查磁盘，重启后台后再核对。", "Key disabled for now. Check storage and review the keys after restarting the service."),
    "tailscale_missing": mcpText("先安装 Tailscale，或使用下方的 SSH 方式。", "Install Tailscale or use SSH below."),
    "tailscale_outdated": mcpText("请将 Tailscale 更新到 1.52 或更高版本。", "Update Tailscale to version 1.52 or later."),
    "share_host_changed": mcpText("设备域名已更改。确认私网后，请先停止共享，再重新开启。", "The device domain changed. Check the network, then stop and restart sharing."),
    "share_offline": mcpText("请在这台电脑上连接 Tailscale。", "Connect to Tailscale on this computer."),
    "share_starting": mcpText("正在连接 Tailscale…", "Connecting to Tailscale…"),
    "share_port_busy": mcpText("Tailscale 已在使用这个端口，原有转发未改动。", "Tailscale already uses this port. Existing routes are unchanged."),
    "share_unavailable": mcpText("请检查 Tailscale 已连接，且网络已启用 HTTPS。", "Check the Tailscale connection and HTTPS settings."),
    "share_save_failed": mcpText("无法保存设置，共享已关闭。", "Could not save the setting. Sharing is off."),
    "share_stop_unconfirmed": mcpText("本次共享已停止，但后台重启后可能恢复。请检查磁盘空间和写入权限，再核对共享状态。",
                                  "Sharing stopped for now but may resume after a restart. Check storage and write permissions, then review sharing.")
  ] }
}

struct MCPSettingsSheet: View {
  static var title: String { mcpText("MCP 服务地址", "MCP server URL") }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.viewerAccent) private var accent
  @State private var connections: MCPConnections
  @State private var name = ""
  @State private var creating = false
  @State private var selected: MCPAccessState.Key?
  @State private var copied: String?
  @FocusState private var editing: Bool

  init(connections: MCPConnections) {
    _connections = State(initialValue: connections)
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(Self.title).font(.system(size: TextSize.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
        Spacer()
        Button(L10n.Settings.close) { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.neutral)
          .disabled(connections.busy)
      }.padding(.horizontal, 24).padding(.top, 20)
      SettingsForm {
        if let state = connections.state {
          keyRows(state)
          Section(mcpText("本机", "This computer")) {
            if let url = state.url {
              copyRow(url)
            } else if state.keys.isEmpty {
              SettingsMessage(text: mcpText("创建密钥后生成地址", "Create a key to get the URL"), warning: false)
            } else {
              HStack {
                SettingsMessage(text: MCPConnections.messages["mcp_port_busy"]!)
                Spacer()
                Button(L10n.Settings.retry) { change(.retry) }
              }
            }
          }
          sharing(state)
        } else if let error = connections.loadError {
          SettingsMessage(text: error)
          Button(L10n.Settings.retry) { Task { await connections.load() } }
        } else {
          ProgressView().frame(maxWidth: .infinity)
        }
      }.buttonStyle(.neutral).disabled(connections.busy)
      if let warning = connections.warning {
        SettingsMessage(text: warning).padding(.horizontal, 24).padding(.bottom, 16)
      }
    }
    .font(.system(size: TextSize.body)).frame(width: 596, height: 580)
    .background(Palette.paper).tint(accent)
    .interactiveDismissDisabled(connections.busy)
    .task {
      while !Task.isCancelled {
        await connections.load()
        await WindowVisibility.pause(.seconds(5))
      }
    }
    .alert(mcpText("访问密钥", "Access key"), isPresented: Binding(
      get: { connections.receipt != nil }, set: { if !$0 { connections.receipt = nil } }
    )) {
      Button(mcpText("知道了", "Done")) { connections.receipt = nil }
    } message: {
      Text(connections.receipt ?? "")
    }
    .alert(mcpText("撤销密钥？", "Revoke key?"), isPresented: Binding(get: { selected != nil }, set: { if !$0 { selected = nil } }), presenting: selected) { key in
      Button(mcpText("撤销", "Revoke"), role: .destructive) { change(.revoke(key.id)) }
      Button(L10n.Settings.cancel, role: .cancel) {}
    } message: { key in
      Text(mcpText("使用「\(key.name)」的工具将立即失去访问权限，已读走的内容仍在对方手中。",
                "Tools using “\(key.name)” will lose access immediately. They keep anything already read.") +
           (connections.state?.keys.count == 1 ? mcpText("撤销最后一把密钥也会停用本机地址和共享。", " Revoking the last key also stops local URL access and sharing.") : ""))
    }
  }

  private func keyRows(_ state: MCPAccessState) -> some View {
    Section {
      if creating {
        HStack {
          TextField(mcpText("设备或工具名称", "Device or tool name"), text: $name).focused($editing)
            .onSubmit(createKey)
          Button(L10n.Settings.cancel) { creating = false }
          Button(mcpText("创建并复制", "Create and copy"), action: createKey)
            .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        SettingsMessage(text: mcpText("名称只作备注。能连接地址并持有密钥的人可以查询全部非私密记录，结果可能发给模型服务商。",
                                   "Anyone with the key and access to the URL can search all non-private records. Results may go to the tool’s model provider."), warning: false)
      } else {
        HStack {
          Text(mcpText("仅可查询非私密记录", "Read-only access to non-private records"))
          Spacer()
          Button(mcpText("创建密钥", "Create key")) { name = ""; creating = true; editing = true }
        }
      }
      ForEach(state.keys) { key in
        HStack {
          VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: key.name)
            if let date = DeviceProtocol.parseRFC3339(key.createdAt) {
              Text(Fmt.dateTime(date)).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
            }
          }
          Spacer()
          Button(mcpText("撤销", "Revoke"), role: .destructive) { selected = key }
        }
      }
    } header: {
      Text(mcpText("访问密钥", "Access keys"))
    } footer: {
      Text(mcpText("建议每台设备单独创建。选择 Streamable HTTP，将密钥填入 Bearer Token。",
                "Use a key per device. Choose Streamable HTTP and paste the key into Bearer Token."))
    }
  }

  private func createKey() {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, creating else { return }
    change(.create(trimmed))
  }

  private func change(_ change: MCPConnections.Change) {
    Task { @MainActor in
      guard let window = NSApp.keyWindow else { return }
      await connections.change(change, active: {
        guard window.isKeyWindow, NSApp.isActive, let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return session[kCGSessionOnConsoleKey as String] as? Bool == true && session["CGSSessionScreenIsLocked"] as? Bool != true
      }, copy: { KeyBackup.copySecret($0) })
      if connections.receipt != nil { creating = false; name = "" }
      copied = nil
    }
  }

  private func copyRow(_ value: String) -> some View {
    HStack {
      Text(verbatim: value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      Spacer()
      Button(copied == value ? mcpText("已复制", "Copied") : L10n.Settings.copy) {
        NSPasteboard.general.clearContents()
        copied = NSPasteboard.general.setString(value, forType: .string) ? value : nil
      }
    }
  }

  private func sharing(_ state: MCPAccessState) -> some View {
    let share = state.sharing
    return Section(mcpText("其他设备", "Other devices")) {
      HStack {
        Text(mcpText("通过 Tailscale 共享", "Share via Tailscale"))
        Spacer()
        if share.enabled || share.starting || share.url != nil {
          if share.url == nil && !share.starting && state.url != nil && share.available && share.error != "share_host_changed" {
            Button(L10n.Settings.retry) { change(.share(true)) }
          }
          Button(mcpText("停止共享", "Stop sharing")) { change(.share(false)) }
        } else {
          Button(mcpText("开启共享", "Start sharing")) { change(.share(true)) }
            .disabled(state.url == nil || !share.available)
        }
      }
      SettingsMessage(text: detail(state), warning: share.error != nil)
      if let address = share.url {
        copyRow(address)
        DisclosureGroup(mcpText("其他设备连不上？", "Trouble connecting?")) {
          let domain = state.privateDomain ?? mcpText("私网域名", "the private domain")
          SettingsMessage(text: mcpText("确认两端的 Tailscale 能互访。如果另一台设备开了代理，让它把 \(domain) 下的域名交给 MagicDNS 解析，或使用 SSH。",
                                     "Check Tailscale connectivity. If the other device uses a proxy, let MagicDNS resolve names under \(domain) or use SSH."), warning: false)
        }
      }
      DisclosureGroup(mcpText("通过 SSH 连接", "Connect with SSH")) {
        if let command = state.ssh {
          copyRow(command)
          SettingsMessage(text: mcpText("将 user@host 换成这台电脑的 SSH 登录名和地址。在另一台设备运行并保持连接，再使用本机地址。",
                                     "Replace user@host with this computer’s SSH login and host. Run on the other device, keep it open and use the local URL."), warning: false)
        } else {
          SettingsMessage(text: mcpText("本机地址可用后，这里会显示转发命令。", "The forwarding command will appear when the local URL is available."), warning: false)
        }
      }
    }
  }

  private func detail(_ state: MCPAccessState) -> String {
    let share = state.sharing
    if share.url != nil { return mcpText("后台重启后自动恢复共享", "Sharing resumes when the background service restarts.") }
    if share.starting { return MCPConnections.messages["share_starting"]! }
    if let code = share.error, let message = MCPConnections.messages[code] { return message }
    if !share.available { return MCPConnections.messages["tailscale_missing"]! }
    if share.enabled || share.interrupted { return mcpText("共享已中断。", "Sharing was interrupted.") }
    return mcpText("所有有效密钥均可在私网使用。后台重启后自动恢复。证书会公开设备域名。",
                "All active keys work on the private network. Sharing resumes after a restart. HTTPS certificates make the device’s domain name public.")
  }
}
