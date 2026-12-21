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
      let fields = [endpoint, username, password] + (provider == .s3 ? [bucket, region] : [])
      return fields.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
  }
}

struct CloudBackupForm: View {
  let restoring: Bool
  var media = IncrementalBackup.Scope.exclude
  let submit: (IncrementalBackup.Source) async throws -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var target = IncrementalBackup.Cloud()
  @State private var busy = false
  @State private var failure: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(restoring ? L10n.text(zh: "从云端恢复", en: "Restore from cloud")
           : L10n.text(zh: "备份到自己的云存储", en: "Back up to your storage"))
        .font(.system(size: TextSize.title, weight: .semibold))
      Form {
        Picker(L10n.text(zh: "服务", en: "Service"), selection: $target.provider) {
          Text("S3").tag(IncrementalBackup.Cloud.Provider.s3)
          Text("WebDAV").tag(IncrementalBackup.Cloud.Provider.webdav)
        }
        .pickerStyle(.segmented)
        .onChange(of: target.provider) { _, provider in
          target = .init(provider: provider)
          failure = nil
        }
        TextField(target.provider == .s3 ? L10n.text(zh: "服务地址", en: "Endpoint")
                  : L10n.text(zh: "文件夹地址", en: "Folder URL"), text: $target.endpoint,
                  prompt: Text(target.provider == .s3 ? "https://s3.us-east-1.amazonaws.com" : "https://example.com/dav/"))
        if target.provider == .s3 {
          TextField(L10n.text(zh: "存储桶", en: "Bucket"), text: $target.bucket)
          TextField(L10n.text(zh: "区域", en: "Region"), text: $target.region)
          SecureField("Access Key ID", text: $target.username)
          SecureField("Secret Access Key", text: $target.password)
        } else {
          TextField(L10n.text(zh: "用户名", en: "Username"), text: $target.username)
          SecureField(L10n.text(zh: "应用密码", en: "App password"), text: $target.password)
        }
      }
      .disabled(busy)
      Text(restoring ? L10n.text(zh: "填写备份时用的存储地址和账号，再选择要恢复的日期。", en: "Enter the original storage address and account, then choose a backup by date.") :
        media == .audio ? L10n.text(zh: "文字（含私密记录）和本机录音会加密上传，占用你的云存储空间。请单独保管密钥备份。", en: "Text, including private records, and local recordings are encrypted before upload to your storage. Keep the key backup separately.") :
        media == .frames ? L10n.text(zh: "文字（含私密记录）和关键截图会加密上传，占用你的云存储空间。请单独保管密钥备份。", en: "Text, including private records, and key screenshots are encrypted before upload to your storage. Keep the key backup separately.") :
        media == .include ? L10n.text(zh: "文字（含私密记录）、本机录音和关键截图会加密上传。录音和截图占用更多云存储空间。请单独保管密钥备份。",
          en: "Tacit encrypts text, including private records, along with recordings and key screenshots before upload. Media uses more of your storage. Keep the key backup separately.") :
        L10n.text(zh: "只备份文字，包括私密记录。上传前会在本机加密，占用你的云存储空间。请单独保管密钥备份。",
          en: "Only text, including private records, is encrypted and uploaded to your storage. Keep the key backup separately."))
        .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      if let failure { SettingsMessage(text: failure) }
      HStack {
        if busy { ProgressView(restoring ? L10n.text(zh: "正在读取恢复点…", en: "Reading restore points…") : L10n.Settings.backingUp).controlSize(.small) }
        Spacer()
        Button(L10n.text(zh: "取消", en: "Cancel")) { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(restoring ? L10n.text(zh: "读取恢复点", en: "List restore points") :
               L10n.text(zh: "开启并备份", en: "Enable and back up")) {
          busy = true
          failure = nil
          Task {
            defer { busy = false }
            do {
              try await submit(.cloud(target))
              dismiss()
            } catch { failure = error.localizedDescription }
          }
        }.buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy || !target.ready)
      }
    }
    .padding(24).frame(width: 450).interactiveDismissDisabled(busy)
  }
}
