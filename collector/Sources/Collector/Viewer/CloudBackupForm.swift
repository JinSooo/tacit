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
    case r2, b2, infinicloud, jianguoyun, pan123, s3, webdav

    var title: String {
      switch self {
      case .r2: "Cloudflare R2"
      case .b2: "Backblaze B2"
      case .infinicloud: "InfiniCLOUD"
      case .jianguoyun: L10n.text(zh: "坚果云", en: "Nutstore")
      case .pan123: L10n.text(zh: "123 云盘", en: "123 Cloud Drive")
      case .s3: L10n.text(zh: "自定义 S3", en: "Custom S3")
      case .webdav: L10n.text(zh: "自定义 WebDAV", en: "Custom WebDAV")
      }
    }

    var provider: Cloud.Provider {
      switch self {
      case .r2, .b2, .s3: .s3
      case .infinicloud, .jianguoyun, .pan123, .webdav: .webdav
      }
    }

    var defaultEndpoint: String {
      switch self {
      case .jianguoyun: "https://dav.jianguoyun.com/dav/"
      case .pan123: "https://webdav.123pan.cn/webdav/"
      default: ""
      }
    }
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
      case .jianguoyun, .pan123, .infinicloud, .webdav, .s3: break
      }
      if preset != .s3 && preset != .webdav, URLComponents(string: address)?.scheme?.lowercased() != "https" {
        return nil
      }
      if preset == .jianguoyun || preset == .infinicloud || preset == .pan123 {
        guard let url = URLComponents(string: address), let host = url.host?.lowercased(),
              url.port == nil || url.port == 443, !url.path.isEmpty, url.path != "/",
              !url.path.split(separator: "/").contains(where: { $0 == ".." || $0 == "." }) else { return nil }
        if preset == .jianguoyun {
          guard host == "dav.jianguoyun.com", url.path == "/dav" || url.path.hasPrefix("/dav/") else { return nil }
        } else if preset == .pan123 {
          guard host == "webdav.123pan.cn", url.percentEncodedHost?.lowercased() == host,
                url.path == "/webdav" || url.path.hasPrefix("/webdav/"),
                !url.path.contains("\\"), !url.path.contains("%"), !url.path.contains("//"),
                !url.percentEncodedPath.lowercased().contains("%2f"),
                !url.path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { return nil }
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

  @State private var estimate: IncrementalBackup.Estimate?
  @State private var estimating = false

  var body: some View {
    contents.frame(width: 560, height: restoring ? 492 : 566)
      .interactiveDismissDisabled(busy)
  }

  private var contents: NSHForm {
    let title = verifyOnly ? L10n.text(zh: "选择云端备份", en: "Choose cloud backup")
      : restoring ? L10n.text(zh: "从云端恢复", en: "Restore from cloud")
      : L10n.text(zh: "备份到自己的云存储", en: "Back up to your storage")
    var form = NSHForm(title, busy: busy || estimating)
    let presets = IncrementalBackup.CloudPreset.allCases
    let preset = draft.preset
    form.select("provider", L10n.text(zh: "服务商", en: "Provider"), titles: presets.map(\.title),
                selected: presets.firstIndex(of: preset)) { index in
      draft.select(presets[index])
      failure = nil
    }
    let id = preset.rawValue + "."
    switch preset {
    case .r2:
      form.field(id + "account", L10n.text(zh: "Cloudflare 账号 ID", en: "Cloudflare account ID"), text: $draft.account)
    case .b2:
      form.field(id + "region", L10n.text(zh: "区域", en: "Region"), text: $draft.region, prompt: "us-west-004")
    case .s3:
      form.field(id + "endpoint", L10n.text(zh: "服务地址", en: "Endpoint"), text: $draft.endpoint, prompt: "https://s3.us-east-1.amazonaws.com")
      form.field(id + "region", L10n.text(zh: "区域", en: "Region"), text: $draft.region)
    case .infinicloud:
      form.field(id + "endpoint", L10n.text(zh: "完整 WebDAV 地址", en: "Full WebDAV URL"), text: $draft.endpoint)
    case .jianguoyun, .pan123, .webdav:
      form.field(id + "endpoint", L10n.text(zh: "文件夹地址", en: "Folder URL"), text: $draft.endpoint, prompt: "https://example.com/dav/")
    }
    if preset.provider == .s3 {
      form.field(id + "bucket", L10n.text(zh: "存储桶", en: "Bucket"), text: $draft.bucket)
      form.field(id + "username", preset == .b2 ? "keyID" : "Access Key ID", text: $draft.username, secure: true)
      form.field(id + "password", preset == .b2 ? "applicationKey" : "Secret Access Key", text: $draft.password, secure: true)
    } else {
      form.field(id + "username", L10n.text(zh: "用户名", en: "Username"), text: $draft.username)
      form.field(id + "password", L10n.text(zh: "应用密码", en: "App password"), text: $draft.password, secure: true)
    }
    if preset == .pan123 {
      form.note("access", L10n.text(zh: "请使用 123 云盘的 WebDAV 应用密码，备份需要文件夹读写权限。",
                                    en: "Use a 123 Cloud Drive WebDAV app password. Backups require read and write access to the folder."))
    }
    if !restoring {
      let storage = preset.storageBytes, upload = preset.monthlyUploadBytes
      form.button("estimate", L10n.text(zh: "估算首次备份空间", en: "Estimate first backup size")) {
        guard !busy, !estimating else { return }
        estimating = true
        estimate = nil
        failure = nil
        defer { estimating = false }
        do { estimate = try await IncrementalBackup.estimate(config: config) }
        catch { failure = error.localizedDescription }
      }
      form.note("quota", IncrementalBackup.quotaReference(storage: storage, monthlyUpload: upload))
      if let estimate {
        let size = IncrementalBackup.byteCount(estimate.estimatedBytes)
        form.note("size", L10n.text(zh: "首次备份空间 \(size)", en: "First backup size \(size)"))
        if storage != nil || upload != nil { form.note("scope", IncrementalBackup.estimateScopeNote) }
        if let limit = estimate.warning(storage: storage, upload: upload) {
          form.note("limit", backupSpaceWarning(limit), warning: true)
        }
      }
    }
    form.note("notice", verifyOnly
      ? L10n.text(zh: "先从云端读取恢复点列表，验证时才下载完整文字库，可能产生流量费。",
                  en: "This lists cloud backups. The full text library downloads only when you choose Verify. Data charges may apply.")
      : restoring
        ? L10n.text(zh: "填写备份时用的存储地址和账号，再选择要恢复的日期。", en: "Enter the original storage address and account, then choose a backup by date.")
        : L10n.text(zh: "文字（含私密记录）、录音和截图会加密上传，云存储可能收费。",
                    en: "Tacit encrypts and uploads text (including private records), recordings and screenshots. Storage charges may apply."))
    form.note("error", failure, warning: true)
    if busy { form.note("progress", restoring ? L10n.text(zh: "正在读取恢复点…", en: "Reading restore points…") : L10n.Settings.backingUp) }
    form.button("close", L10n.cancel, footer: true) { dismiss() }
    let label = restoring ? L10n.text(zh: "读取恢复点", en: "List restore points") : L10n.text(zh: "开启并备份", en: "Enable and back up")
    form.button("submit", label, primary: true, enabled: draft.target != nil, footer: true) {
      guard !busy, !estimating, let target = draft.target else { return }
      busy = true
      failure = nil
      defer { busy = false }
      do {
        try await submit(.cloud(target))
        dismiss()
      } catch { failure = error.localizedDescription }
    }
    return form
  }
}
