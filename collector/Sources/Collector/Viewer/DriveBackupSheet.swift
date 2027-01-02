import AppKit
import CollectorCore
import SwiftUI

extension IncrementalBackup {
  enum DriveChoice {
    case automatic, file

    var action: String { self == .automatic ? "save" : "pack" }

    func arguments(_ folder: URL) -> [String] {
      let path = ["--output", folder.path]
      return self == .automatic ? path + ["--drive", "--media", "include"] : path
    }

    var guidance: String {
      switch self {
      case .automatic:
        L10n.text(zh: "选择由网盘同步、在本机可用的专用文件夹。首次写入成功后将改为每天备份到这里。",
                  en: "Choose a dedicated folder synced by your drive app and available offline. Daily backups switch here after the first successful save.")
      case .file:
        L10n.text(zh: "选择保存加密文件的位置。请自行上传，自动备份设置保持不变。",
                  en: "Choose where to save the encrypted file for upload. Your automatic backup settings will stay the same.")
      }
    }
  }

  struct DriveFile: Decodable, Sendable {
    let path: String
    let writtenBytes: Int64
    let records: Int
    let media: Media

    var summary: String {
      let count = L10n.Settings.recordCount(records)
      var parts = [IncrementalBackup.byteCount(writtenBytes), L10n.text(zh: "\(count)记录", en: count)]
      if media.recordings > 0 {
        parts.append(L10n.text(zh: "\(media.recordings) 段录音",
                               en: media.recordings == 1 ? "1 recording" : "\(media.recordings) recordings"))
      }
      if media.frames > 0 {
        parts.append(L10n.text(zh: "\(media.frames) 张截图",
                               en: media.frames == 1 ? "1 screenshot" : "\(media.frames) screenshots"))
      }
      return parts.joined(separator: " · ")
    }
  }
}

struct DriveBackupSheet: View {
  typealias Choice = IncrementalBackup.DriveChoice
  typealias Saved = IncrementalBackup.DriveFile

  let submit: (Choice, URL) async throws -> Saved?
  @Environment(\.dismiss) private var dismiss
  @State private var working: Choice?
  @State private var result: Saved?
  @State private var failure: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(result == nil ? L10n.text(zh: "备份到网盘", en: "Back up to a cloud drive") :
             L10n.text(zh: "已保存加密文件", en: "Encrypted file saved"))
        .font(.system(size: TextSize.title, weight: .semibold))
      if let result {
        saved(result)
      } else {
        Text(L10n.text(zh: "可配合 Google Drive、百度网盘、OneDrive 或阿里云盘使用。",
                       en: "Use Google Drive, Baidu Netdisk, OneDrive, or Aliyun Drive."))
          .fixedSize(horizontal: false, vertical: true)
        option(.automatic, title: L10n.text(zh: "每天自动备份", en: "Back up daily"),
               subtitle: L10n.text(zh: "网盘客户端负责上传，镜像文件会占用本机空间。",
                                   en: "Your drive app handles uploads. Mirrored files use local space."),
               button: L10n.text(zh: "选择同步文件夹…", en: "Choose synced folder…"))
        Divider()
        option(.file, title: L10n.text(zh: "只保存这一次", en: "Save a single copy"),
               subtitle: L10n.text(zh: "保存一个加密文件，自行上传到网盘。",
                                   en: "Save one encrypted file to upload yourself."),
               button: L10n.text(zh: "保存加密文件…", en: "Save encrypted file…"))
        Text(L10n.text(zh: "加密保存本机文字、录音和截图，包含私密记录。\n不含连接其他电脑时的录音。请在网盘外单独保存密钥备份。",
                       en: "Includes private records, local text, recordings and screenshots. Recordings made while connected to another computer are excluded. Save your key backup outside the drive."))
          .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
        if let failure { SettingsMessage(text: failure) }
        HStack {
          if working != nil { ProgressView(L10n.Settings.backingUp).controlSize(.small) }
          Spacer()
          Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(working != nil)
        }
      }
    }
    .padding(24).frame(width: 490)
    .interactiveDismissDisabled(working != nil)
  }

  private func option(_ choice: Choice, title: String, subtitle: String, button: String) -> some View {
    HStack(spacing: 16) {
      VStack(alignment: .leading, spacing: 4) {
        Text(title).fontWeight(.medium)
        Text(subtitle).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
      Button(button) { Task { await choose(choice) } }
        .buttonStyle(.neutral).fixedSize().disabled(working != nil)
    }
  }

  @ViewBuilder private func saved(_ file: Saved) -> some View {
    let url = URL(fileURLWithPath: file.path)
    Text(url.lastPathComponent).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    Text(file.summary)
      .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
      .fixedSize(horizontal: false, vertical: true)
    if file.media.pending > 0 {
      SettingsMessage(text: L10n.text(zh: "还有 \(file.media.pending) 段录音未备份完整，处理结束后请重新保存。",
                                       en: "\(file.media.pending) \(file.media.pending == 1 ? "recording is" : "recordings are") incomplete. Save a new file after processing finishes."))
    }
    Text(L10n.text(zh: "请自行上传文件，把完整密钥备份单独存进密码管理器。旧文件不会更新。删除记录或片段、改为私密、撤下摘录或引用后，请另存新文件并再次复制完整密钥备份。",
                   en: "Upload the file to your drive and keep the full key backup separately. Old files stay unchanged. After deleting a record or segment, making it private or removing an excerpt or link, save a new file and copy the full key backup again."))
      .fixedSize(horizontal: false, vertical: true)
    HStack {
      Button(L10n.text(zh: "在访达中显示", en: "Show in Finder")) { NSWorkspace.shared.activateFileViewerSelecting([url]) }
        .buttonStyle(.neutral)
      Spacer()
      Button(L10n.done) { dismiss() }.buttonStyle(.accent).keyboardShortcut(.defaultAction)
    }
  }

  private func choose(_ choice: Choice) async {
    guard working == nil else { return }
    working = choice
    defer { working = nil }
    guard let folder = await IncrementalBackup.pickFolder(message: choice.guidance) else { return }
    failure = nil
    do {
      result = try await submit(choice, folder)
      if result == nil { dismiss() }
    } catch { failure = error.localizedDescription }
  }
}
