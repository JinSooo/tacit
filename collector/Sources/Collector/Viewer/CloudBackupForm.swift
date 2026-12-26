import CollectorCore
import Foundation
import SwiftUI

extension IncrementalBackup {
  enum Source: Sendable {
    case folder(URL)
    case cloud(Cloud)

    var arguments: [String] {
      switch self {
      case .folder(let url): ["--bundle", url.path]
      case .cloud: ["--cloud-stdin"]
      }
    }

    func input(key: String? = nil) throws -> String? {
      switch self {
      case .folder: return key
      case .cloud(var target):
        target.secret = key
        return String(decoding: try JSONEncoder().encode(target), as: UTF8.self)
      }
    }
  }

  struct Cloud: Encodable, Sendable {
    enum Provider: String, Encodable { case s3, webdav }
    var provider: Provider = .s3
    var endpoint = ""
    var bucket = ""
    var region = "us-east-1"
    var username = ""
    var password = ""
    var secret: String?

    var ready: Bool {
      guard Self.validField(endpoint, max: 2048), Self.validField(username, max: 512),
            Self.validField(password, max: 2048),
            !endpoint.contains(where: { $0 == "?" || $0 == "#" || $0 == "\\" || $0.isWhitespace }),
            let url = URLComponents(string: endpoint), let host = url.host, !host.isEmpty,
            !host.contains(where: \.isWhitespace), url.user == nil, url.password == nil else { return false }
      let loopback = ["127.0.0.1", "[::1]", "::1", "localhost"].contains(host.lowercased())
      guard url.scheme?.lowercased() == "https" || (loopback && url.scheme?.lowercased() == "http") else { return false }
      if provider == .webdav { return !username.contains(":") }
      return (url.path.isEmpty || url.path == "/") &&
        bucket.wholeMatch(of: #/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/#) != nil && !bucket.contains("..") &&
        region.wholeMatch(of: #/[a-z0-9-]{1,63}/#) != nil
    }

    private static func validField(_ field: String, max: Int) -> Bool {
      !field.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && field.utf16.count <= max &&
        !field.unicodeScalars.contains { $0.value < 32 || $0.value == 127 }
    }
  }

  enum CloudPreset: String, CaseIterable {
    case r2, b2, infinicloud, jianguoyun, s3, webdav

    var title: String {
      switch self {
      case .r2: "Cloudflare R2"
      case .b2: "Backblaze B2"
      case .infinicloud: "InfiniCLOUD"
      case .jianguoyun: L10n.text(zh: "坚果云", en: "Nutstore")
      case .s3: L10n.text(zh: "自定义 S3", en: "Custom S3")
      case .webdav: L10n.text(zh: "自定义 WebDAV", en: "Custom WebDAV")
      }
    }

    var provider: Cloud.Provider {
      switch self {
      case .r2, .b2, .s3: .s3
      case .infinicloud, .jianguoyun, .webdav: .webdav
      }
    }

    var defaultEndpoint: String { self == .jianguoyun ? "https://dav.jianguoyun.com/dav/" : "" }
    var defaultRegion: String {
      switch self {
      case .r2: "auto"
      case .s3: "us-east-1"
      default: ""
      }
    }

    var storageBytes: Int64? {
      switch self {
      case .r2, .b2: 10_000_000_000
      case .infinicloud: 20_000_000_000
      default: nil
      }
    }

    var monthlyUploadBytes: Int64? { self == .jianguoyun ? 1_000_000_000 : nil }
  }

  struct CloudDraft {
    private(set) var preset: CloudPreset
    var endpoint: String
    var account = ""
    var bucket = ""
    var region: String
    var username = ""
    var password = ""

    init(preset: CloudPreset = .r2) {
      self.preset = preset
      endpoint = preset.defaultEndpoint
      region = preset.defaultRegion
    }

    mutating func select(_ preset: CloudPreset) {
      if self.preset != preset { self = .init(preset: preset) }
    }

    var target: Cloud? {
      var address = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
      var signingRegion = region.trimmingCharacters(in: .whitespacesAndNewlines)
      switch preset {
      case .r2:
        let id = account.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard id.wholeMatch(of: #/[0-9a-f]{32}/#) != nil else { return nil }
        address = "https://\(id).r2.cloudflarestorage.com"
        signingRegion = preset.defaultRegion
      case .b2:
        guard signingRegion.wholeMatch(of: #/[a-z]{2}(?:-[a-z]+)+-[0-9]{3}/#) != nil else { return nil }
        address = "https://s3.\(signingRegion).backblazeb2.com"
      case .jianguoyun, .infinicloud, .webdav, .s3: break
      }
      if preset != .s3 && preset != .webdav, URLComponents(string: address)?.scheme?.lowercased() != "https" {
        return nil
      }
      if preset == .jianguoyun || preset == .infinicloud {
        guard let url = URLComponents(string: address), let host = url.host?.lowercased(),
              url.port == nil || url.port == 443, !url.path.isEmpty, url.path != "/",
              !url.path.split(separator: "/").contains(where: { $0 == ".." || $0 == "." }) else { return nil }
        if preset == .jianguoyun {
          guard host == "dav.jianguoyun.com", url.path == "/dav" || url.path.hasPrefix("/dav/") else { return nil }
        } else {
          guard host.wholeMatch(of: #/[a-z0-9-]+\.(teracloud\.jp|infini-cloud\.net)/#) != nil else { return nil }
        }
      }
      let target = Cloud(provider: preset.provider, endpoint: address,
                         bucket: preset.provider == .s3 ? bucket.trimmingCharacters(in: .whitespacesAndNewlines) : "",
                         region: preset.provider == .s3 ? signingRegion : "",
                         username: username, password: password)
      return target.ready ? target : nil
    }
  }
}

struct CloudBackupForm: View {
  let config: Config
  let restoring: Bool
  var verifyOnly = false
  let submit: (IncrementalBackup.Source) async throws -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var draft = IncrementalBackup.CloudDraft()
  @State private var busy = false
  @State private var failure: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(verifyOnly ? L10n.text(zh: "选择云端备份", en: "Choose cloud backup")
           : restoring ? L10n.text(zh: "从云端恢复", en: "Restore from cloud")
           : L10n.text(zh: "备份到自己的云存储", en: "Back up to your storage"))
        .font(.system(size: TextSize.title, weight: .semibold))
      Form {
        Picker(L10n.text(zh: "服务商", en: "Provider"), selection: Binding(get: { draft.preset }, set: { preset in
          draft.select(preset)
          failure = nil
        })) {
          ForEach(IncrementalBackup.CloudPreset.allCases, id: \.self) { preset in
            Text(preset.title).tag(preset)
          }
        }
        .pickerStyle(.menu)
        switch draft.preset {
        case .r2:
          TextField(L10n.text(zh: "Cloudflare 账号 ID", en: "Cloudflare account ID"), text: $draft.account)
        case .b2:
          TextField(L10n.text(zh: "区域", en: "Region"), text: $draft.region, prompt: Text("us-west-004"))
        case .s3:
          TextField(L10n.text(zh: "服务地址", en: "Endpoint"), text: $draft.endpoint, prompt: Text("https://s3.us-east-1.amazonaws.com"))
          TextField(L10n.text(zh: "区域", en: "Region"), text: $draft.region)
        case .infinicloud:
          TextField(L10n.text(zh: "完整 WebDAV 地址", en: "Full WebDAV URL"), text: $draft.endpoint)
        case .jianguoyun, .webdav:
          TextField(L10n.text(zh: "文件夹地址", en: "Folder URL"), text: $draft.endpoint, prompt: Text("https://example.com/dav/"))
        }
        if draft.preset.provider == .s3 {
          TextField(L10n.text(zh: "存储桶", en: "Bucket"), text: $draft.bucket)
          SecureField(draft.preset == .b2 ? "keyID" : "Access Key ID", text: $draft.username)
            .id(draft.preset.rawValue + ".username")
          SecureField(draft.preset == .b2 ? "applicationKey" : "Secret Access Key", text: $draft.password)
            .id(draft.preset.rawValue + ".password")
        } else {
          TextField(L10n.text(zh: "用户名", en: "Username"), text: $draft.username)
            .id(draft.preset.rawValue + ".username")
          SecureField(L10n.text(zh: "应用密码", en: "App password"), text: $draft.password)
            .id(draft.preset.rawValue + ".password")
        }
      }
      .disabled(busy)
      if !restoring {
        BackupEstimateRows(config: config, storageBytes: draft.preset.storageBytes, monthlyUploadBytes: draft.preset.monthlyUploadBytes)
          .disabled(busy)
      }
      Text(verifyOnly ? L10n.text(zh: "先从云端读取恢复点列表，验证时才下载完整文字库，可能产生流量费。",
                                 en: "This lists cloud backups. The full text library downloads only when you choose Verify. Data charges may apply.") :
           restoring ? L10n.text(zh: "填写备份时用的存储地址和账号，再选择要恢复的日期。", en: "Enter the original storage address and account, then choose a backup by date.") :
        L10n.text(zh: "文字（含私密记录）、录音和截图会加密上传，云存储可能收费。",
                  en: "Tacit encrypts and uploads text (including private records), recordings and screenshots. Storage charges may apply."))
        .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      if let failure { SettingsMessage(text: failure) }
      HStack {
        if busy { ProgressView(restoring ? L10n.text(zh: "正在读取恢复点…", en: "Reading restore points…") : L10n.Settings.backingUp).controlSize(.small) }
        Spacer()
        Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(busy)
        Button(restoring ? L10n.text(zh: "读取恢复点", en: "List restore points") :
               L10n.text(zh: "开启并备份", en: "Enable and back up")) {
          guard !busy, let target = draft.target else { return }
          busy = true
          failure = nil
          Task {
            defer { busy = false }
            do {
              try await submit(.cloud(target))
              dismiss()
            } catch { failure = error.localizedDescription }
          }
        }.buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy || draft.target == nil)
      }
    }
    .padding(24).frame(width: 450).interactiveDismissDisabled(busy)
  }
}
