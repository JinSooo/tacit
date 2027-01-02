import SwiftUI
import UniformTypeIdentifiers
import UIKit

struct StorageSettingsSections: View {
  @Environment(Phone.self) private var phone

  var body: some View {
    Section(words("归档与备份", "Archives and backups")) {
      NavigationLink { StorageLocalSettings(encrypted: false) } label: {
        PreferenceLabel(words("本机文字归档", "Local text archive"), "doc.text")
      }
      NavigationLink { StorageLocalSettings(encrypted: true) } label: {
        PreferenceLabel(words("本机加密备份", "Local encrypted backup"), "lock.doc")
      }
      NavigationLink { StorageCloudSettings() } label: {
        PreferenceLabel(words("云备份", "Cloud backup"), "icloud")
      }
    }.disabled(!phone.ready)
    Section {
      NavigationLink { StorageCleanupSettings() } label: {
        PreferenceLabel(words("清理空间", "Free up space"), "internaldrive")
      }
    }.disabled(!phone.ready)
  }
}

private func storageMessage(_ error: Error) -> String? {
  if error is CancellationError || (error as? CocoaError)?.code == .userCancelled { return nil }
  if let fileError = error as? CocoaError {
    switch fileError.code {
    case .fileReadNoPermission, .fileWriteNoPermission: return storageMessage(StorageError.access)
    case .fileWriteOutOfSpace: return words("可用空间不足，请为备份和临时副本腾出空间。", "Free up space for the backup and its temporary copy.")
    default: break
    }
  }
  switch error as? StorageError {
  case .key: return words("请检查完整的恢复密钥。", "Check the full recovery key.")
  case .invalid: return words("无法验证文件或备份，检查文件和恢复密钥。", "Couldn’t verify the file or backup. Check the file and recovery key.")
  case .tooLarge: return words("文件过大或空间不足。请检查可用空间，再重新检查备份大小。", "Size limit reached or storage full. Check free space and recheck the backup size.")
  case .changed: return words("记录或备份版本已变化，请重新检查。", "The records or backup changed. Check again.")
  case .address: return words("请检查 HTTPS 地址、目录及存储设置。", "Check the HTTPS address, folder, and storage settings.")
  case .access: return words("无法访问存储位置，请检查账号和权限。", "Can’t access this location. Check the account and permissions.")
  case .unsupported: return words("存储服务缺少安全完成此操作所需的版本信息。", "The storage service lacks the version information needed for this operation.")
  case .busy: return words("正在处理另一项备份操作。", "Another backup operation is running.")
  case .recording: return words("请先停止并保存录音，再恢复含原声的备份。", "Stop and save the recording before restoring a backup with audio.")
  case .empty: return words("当前没有可用的记录或备份。", "There are no eligible records or backups.")
  case .legacyOnly: return words("归档里只有旧版 Android 的使用记录、通知或笔记，iPhone 无法导入。可在归档中阅读。",
                                 "This archive contains only older Android usage records, notifications or notes. Read them in the archive.")
  default: return words("无法完成操作，请重试。", "Couldn’t complete the operation. Try again.")
  }
}

private func storageBytes(_ bytes: Int64) -> String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }

private struct StorageCapacity: View {
  let preview: StorageLocalPreview

  var body: some View {
    let limit = "\(StorageArchive.contentLimit / 1_048_576) MiB"
    if preview.lines == 0 {
      PreferenceNote(words("还没有可备份的记录。", "No records are ready for backup."))
    } else {
      VStack(alignment: .leading, spacing: 12) {
        LabeledContent(words("文字记录", "Text records"), value: preview.lines.formatted())
        LabeledContent(words("原声片段", "Audio clips"), value: preview.clips.formatted())
        if let bytes = preview.contentBytes {
          let amount = bytes < 104_858 ? words("不到 0.1", "Under 0.1") :
            (Double(bytes) / 1_048_576).formatted(.number.precision(.fractionLength(1)))
          LabeledContent(words("合计", "Total"), value: "\(amount) MiB")
          PreferenceNote(words("单个备份文件上限为 \(limit)。", "Single-file limit of \(limit)."))
        } else {
          PreferenceNote(words("超过单个文件的 \(limit) 上限，将分块保存在加密备份文件夹里。",
                               "Above the \(limit) single-file limit. Tacit will save an encrypted backup folder in chunks."))
        }
      }
      .monospacedDigit().padding(.vertical, 6)
    }
  }
}

private func storageResult(_ result: StorageImportResult) -> String {
  words("补入 \(result.imported) 条文字和 \(result.audio) 段原声，跳过 \(result.skipped) 条。",
        "Added \(result.imported) lines and \(result.audio) audio clips. Skipped \(result.skipped) lines.")
}

private func storageRestoreSummary(_ summary: StorageSummary, skippedLegacy: Int = 0) -> String {
  let talks = summary.records == 1 ? "1 conversation" : "\(summary.records) conversations"
  let lines = summary.lines == 1 ? "1 line" : "\(summary.lines) lines"
  let audio = summary.audio == 1 ? "1 audio clip" : "\(summary.audio) audio clips"
  var text = words("\(summary.records) 场谈话，\(summary.lines) 条文字，\(summary.audio) 段原声。",
                   "\(talks), \(lines) and \(audio).")
  if let first = summary.first, let last = summary.last {
    text += "\n" + first.formatted(date: .abbreviated, time: .omitted)
    if !Calendar.current.isDate(first, inSameDayAs: last) { text += " – " + last.formatted(date: .abbreviated, time: .omitted) }
  }
  if skippedLegacy > 0 {
    text += words("\n\n将跳过 \(skippedLegacy) 条旧版 Android 的使用记录、通知或笔记。原文件保留。",
                  "\n\n\(skippedLegacy) older Android usage records, notifications or notes will be skipped. The archive stays intact.")
  }
  return text + "\n\n" + words("已有记录和本机已知的删除会跳过。早于删除的备份可能包含其他设备上曾删除的内容。",
                               "Existing records and deletions known to this iPhone are skipped. Older backups can contain records deleted on another device.")
}

private func storageCopy(_ secret: String) {
  UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: secret]],
                                options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(60)])
}

private struct StorageDocument: FileDocument {
  static var readableContentTypes: [UTType] { [.data, .zip] }
  let bytes: Data

  init(_ bytes: Data) { self.bytes = bytes }
  init(configuration: ReadConfiguration) throws {
    guard let data = configuration.file.regularFileContents, data.count <= StorageArchive.fileLimit else {
      throw StorageError.invalid
    }
    bytes = data
  }

  func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
    FileWrapper(regularFileWithContents: bytes)
  }
}

private struct StorageLocalSettings: View {
  @Environment(Phone.self) private var phone
  let encrypted: Bool
  @State private var includePrivate = false
  @State private var secret = ""
  @State private var status: String?
  @State private var busy = false
  @State private var file: StorageDocument?
  @State private var importing = false
  @State private var exporting = false
  @State private var confirmExport = false
  @State private var capacity: StorageLocalPreview?
  @State private var capacityError: String?
  @State private var checkID = 0
  @State private var fileExceededLimit = false
  private enum Picker { case file, folder, destination }
  @State private var picker = Picker.file
  @State private var staged: StoragePreparedRestore?
  @State private var confirming = false

  private var type: UTType { encrypted ? .data : .zip }
  private var needsFolder: Bool { encrypted && (capacity?.exceedsLimit == true || fileExceededLimit) }
  private var saveTitle: String {
    if needsFolder { return words("保存加密备份文件夹…", "Save encrypted backup folder…") }
    return encrypted ? words("保存加密备份…", "Save encrypted backup…") : words("导出文字…", "Export text…")
  }
  private var hasKey: Bool { !encrypted || (try? StorageRecoveryKey(secret)) != nil }

  var body: some View {
    Form {
      if encrypted {
        Section {
          PreferenceInput(words("恢复密钥", "Recovery key"), text: $secret, secure: true)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
          if secret.isEmpty {
            Button(words("生成恢复密钥", "Generate recovery key")) { secret = StorageRecoveryKey().text }
          } else if hasKey {
            Button(words("复制恢复密钥", "Copy recovery key")) {
              storageCopy(secret)
              status = words("密钥已复制。", "Recovery key copied.")
            }
          }
        } footer: {
          PreferenceNote(words("请分开保管密钥和备份。恢复时需要同一把密钥。", "Keep this key separate from the backup. You’ll need it to restore your data."))
        }
      }
      Section {
        if !encrypted {
          Toggle(words("包含私密文字", "Include private text"), isOn: $includePrivate)
        }
        if encrypted {
          if let capacity {
            StorageCapacity(preview: capacity)
          } else if let capacityError {
            SwiftUI.Text(capacityError).font(.subheadline)
          } else {
            ProgressView(words("正在检查备份大小…", "Checking backup size…"))
          }
        }
        if encrypted && (capacity?.lines == 0 || capacityError != nil) {
          Button(words("重新检查", "Check again")) { checkID += 1 }
        } else {
          Button(saveTitle) {
            confirmExport = true
          }.disabled(!hasKey || (encrypted && capacity == nil))
        }
        if encrypted {
          Menu(words("检查并恢复备份…", "Verify and restore backup…")) {
            Button(words("选择备份文件…", "Choose backup file…")) { choose(.file) }
            Button(words("选择备份文件夹…", "Choose backup folder…")) { choose(.folder) }
          }.disabled(!hasKey)
        } else {
          Button(words("检查并导入归档…", "Verify and import archive…")) { choose(.file) }
        }

      } footer: {
        if encrypted {
          PreferenceNote(words("包含转写原文、修正、导入的微信文字、私密记录和可备份的原声。恢复后仍按本机设置保留原声。",
                             "Includes original and corrected transcripts, imported WeChat text, private records and eligible recordings. Restored audio follows this iPhone’s retention setting."))
        } else {
          PreferenceNote(words("导出的 ZIP 未加密。转写、修正和导入的微信文字按天存放。也可导入 Android 手机的文字归档。", "The unencrypted ZIP contains daily Markdown, transcripts, corrections and imported WeChat text. Android phone archives can also be imported."))
        }
      }
      if busy { ProgressView() }
      if let status { SwiftUI.Text(status).foregroundStyle(Paper.muted) }
    }
    .disabled(busy)
    .scrollContentBackground(.hidden)
    .page(encrypted ? words("本机加密备份", "Local encrypted backup") : words("本机文字归档", "Local text archive"))
    .task(id: checkID) {
      guard encrypted else { return }
      capacity = nil
      capacityError = nil
      do {
        guard let library = phone.library else { throw StorageError.unavailable }
        let result = try await library.storageLocalPreview()
        try Task.checkCancellation()
        capacity = result
      } catch {
        if !Task.isCancelled { capacityError = storageMessage(error) }
      }
    }
    .confirmationDialog(needsFolder ? words("选择备份文件夹的保存位置？", "Choose where to save a backup folder?") :
                          words("导出到文件？", "Export to a file?"), isPresented: $confirmExport, titleVisibility: .visible) {
      Button(words("继续", "Continue")) {
        if needsFolder { choose(.destination) } else { export() }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(needsFolder ? words("请保管整个文件夹，将恢复密钥另存。所选文件服务可能会同步备份。", "Keep the whole folder together and the recovery key separate. Your selected file service may sync the backup.") :
                    encrypted ? words("文件需要独立恢复密钥才能打开。", "The file requires your separate recovery key.") :
                    words("明文归档含改字前后的文字和导入的微信文字，请确认保存位置。", "This readable archive includes original and corrected text and imported WeChat text. Choose a private location."))
    }
    .fileExporter(isPresented: $exporting, document: file, contentType: type,
                  defaultFilename: encrypted ? "Tacit-iPhone-Backup.tacitbackup" : "Tacit-iPhone-Archive.zip") { result in
      file = nil
      switch result {
      case .success: status = words("文件已保存。", "File saved.")
      case .failure(let error): status = storageMessage(error)
      }
    }
    .fileImporter(isPresented: $importing, allowedContentTypes: picker == .file ? [type] : [.folder]) { result in
      switch result {
      case .success(let url):
        if picker == .destination { saveFolder(in: url) } else { inspect(url, isFolder: picker == .folder) }
      case .failure(let error): status = storageMessage(error)
      }
    }
    .onChange(of: confirming) { _, shown in if !shown { staged = nil } }
    .confirmationDialog(words("将记录补入本机？", "Add records to this iPhone?"),
                        isPresented: $confirming, titleVisibility: .visible, presenting: staged) { payload in
      if payload.summary.audio == 0 || !phone.recordingBlocksAudioRestore {
        Button(words("补入记录", "Add records")) { restore(payload); staged = nil }
      }
      Button(words("取消", "Cancel"), role: .cancel) { staged = nil }
    } message: { payload in
      let blocked = payload.summary.audio > 0 && phone.recordingBlocksAudioRestore
      let instruction = phone.canStopRecording ?
        words("\n\n请先停止录音，再恢复含原声的备份。", "\n\nStop recording before restoring a backup with audio.") :
        words("\n\n录音尚未保存。请先回到时间线重试保存。", "\n\nThe recording hasn’t been saved. Retry saving on the timeline first.")
      SwiftUI.Text(storageRestoreSummary(payload.summary, skippedLegacy: payload.payload.skippedLegacy) + (blocked ?
        instruction :
        phone.connection.name == nil ? "" :
        words("\n\n符合条件的导入文字会同步到已连接的电脑。", "\n\nEligible imported records will sync to the connected computer.")))
    }
  }

  private func choose(_ action: Picker) {
    picker = action
    importing = true
  }

  private func saveFolder(in parent: URL) {
    guard let library = phone.library else { return }
    busy = true
    let keyText = secret
    status = nil
    Task {
      defer { busy = false }
      do {
        let folder = try await StorageFolder.save(in: parent, key: StorageRecoveryKey(keyText), library: library)
        status = words("已保存到 \(folder.lastPathComponent)。", "Saved to \(folder.lastPathComponent).")
      } catch { status = storageMessage(error) }
    }
  }

  private func export() {
    guard let library = phone.library else { return }
    busy = true
    status = nil
    let keyText = secret
    let useEncryption = encrypted
    let include = includePrivate || encrypted
    Task {
      defer { busy = false }
      do {
        let key = try useEncryption ? StorageRecoveryKey(keyText) : nil
        let payload = try await library.storageSnapshot(includePrivate: include, includeAudio: useEncryption)
        guard !payload.isEmpty else { throw StorageError.empty }
        let data = try await Task.detached(priority: .userInitiated) {
          if let key { return try StorageArchive.seal(payload, key: key) }
          return try StorageArchive.plain(payload, includePrivate: include)
        }.value
        try await library.storageVerify(payload)
        file = StorageDocument(data)
        exporting = true
      } catch StorageError.tooLarge where useEncryption {
        // Transcription may finish while this page is open. The encoded file
        // can also exceed its separate 80 MiB limit even if the content fits.
        fileExceededLimit = true
        checkID += 1
        status = words("单个文件装不下，请改用加密备份文件夹。", "The backup no longer fits in a file. Save an encrypted backup folder.")
      } catch { status = storageMessage(error) }
    }
  }

  private func inspect(_ file: URL, isFolder: Bool) {
    guard let library = phone.library else { return }
    staged = nil
    status = nil
    let keyText = secret
    let useEncryption = encrypted
    busy = true
    Task {
      defer { busy = false }
      do {
        if isFolder {
          staged = try await StorageFolder.inspect(file, key: StorageRecoveryKey(keyText), library: library)
        } else {
          staged = try await Task.detached(priority: .userInitiated) {
            let key = try useEncryption ? StorageRecoveryKey(keyText) : nil
            return try StoragePreparedRestore(StorageArchive.open(StorageArchive.read(file), key: key))
          }.value
        }

        confirming = true
      } catch { status = storageMessage(error) }
    }
  }

  private func restore(_ payload: StoragePreparedRestore) {
    busy = true
    Task {
      defer { busy = false }
      do {
        let result = try await phone.restoreLocal(payload)
        fileExceededLimit = false
        checkID += 1
        await phone.refresh()
        status = storageResult(result)
      } catch { status = storageMessage(error) }
    }
  }
}

private struct StorageCleanupSettings: View {
  @Environment(Phone.self) private var phone
  @State private var viewerBytes: Int64 = 0
  @State private var preview: StorageCleanupPreview?
  @State private var busy = false
  @State private var confirming = false
  @State private var status: String?

  var body: some View {
    Form {
      if phone.connection.canView && viewerBytes > 0 {
        Section {
          LabeledContent(words("电脑查看缓存", "Computer cache"), value: storageBytes(viewerBytes))
          Button(words("清除查看缓存", "Clear viewing cache")) {
            Task {
              guard let library = phone.library, !phone.connection.busy else { return }
              busy = true
              defer { busy = false }
              do {
                try await library.clearViewingCache()
                viewerBytes = 0
                await phone.refresh()
              } catch { status = storageMessage(error) }
            }
          }.disabled(phone.connection.busy)
        } footer: { SwiftUI.Text(words("连接电脑后可重新下载。", "Available to download again when connected.")) }
      }
      Section {
        if busy && preview == nil { ProgressView() }
        else if let preview, preview.bytes > 0 {
          LabeledContent(words("已转写的本机录音", "Transcribed recordings"), value: storageBytes(preview.bytes))
          Button(words("删除原声…", "Delete original audio…"), role: .destructive) { confirming = true }
            .tint(Paper.warning)
        } else if status == nil {
          SwiftUI.Text(words("没有可以清理的录音。", "No recordings are eligible for cleanup."))
        }
      } footer: {
        PreferenceNote(words("保留转写文字和仍需处理的录音。", "Retains transcripts and audio that still needs processing."))
      }
      if let status { SwiftUI.Text(status).foregroundStyle(Paper.muted) }
    }
    .disabled(busy)
    .scrollContentBackground(.hidden).page(words("清理空间", "Free up space"))
    .task(id: phone.book.revision) { await load() }
    .confirmationDialog(words("删除已转写的原声？", "Delete transcribed audio?"),
                        isPresented: $confirming, titleVisibility: .visible, presenting: preview) { approved in
      Button(words("删除原声", "Delete audio"), role: .destructive) { cleanup(approved) }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { approved in
      SwiftUI.Text(words("最多移除 \(storageBytes(approved.bytes)) 原声，保留已保存的文字和主动记住的熟人声纹。此操作无法撤销。",
                         "This permanently removes up to \(storageBytes(approved.bytes)) of audio. Transcripts and voices you chose to remember will stay."))
    }
  }

  private func load() async {
    viewerBytes = (try? phone.library?.vault.bytes(prefix: "computer/")) ?? 0
    guard let library = phone.library, !confirming else { return }
    do { preview = try await library.storageCleanupPreview(capturing: phone.enabled) }
    catch { status = storageMessage(error) }
  }

  private func cleanup(_ approved: StorageCleanupPreview) {
    guard !busy, let library = phone.library else { return }
    busy = true
    phone.stopPlayback()
    Task {
      defer { busy = false }
      do {
        let result = try await library.storageCleanup(approved, capturing: phone.enabled)
        await phone.refresh()
        let size = storageBytes(result.bytes)
        if result.bytes == 0 {
          status = words("本次没有移除录音。", "No audio was removed.")
        } else if result.compacted {
          status = words("已移除 \(size) 原声，并压缩记录库。", "Removed \(size) of audio and compacted the record database.")
        } else {
          status = words("已移除 \(size) 原声，记录库可重用这些空间。",
                         "Removed \(size) of audio. The record database can reuse this space.")
        }
      } catch { status = storageMessage(error) }
      await load()
    }
  }
}

private struct StorageAccountFields: View {
  @Binding var preset: StoragePreset
  @Binding var address: String
  @Binding var user: String
  @Binding var password: String
  @Binding var bucket: String
  @Binding var region: String

  var body: some View {
    Picker(words("存储服务", "Storage service"), selection: $preset) {
      ForEach(StoragePreset.allCases) { item in SwiftUI.Text(item.label).tag(item) }
    }.onChange(of: preset) {
      address = ""; user = ""; password = ""; bucket = ""; region = ""
    }
    if preset != .b2 {
      PreferenceInput(preset == .r2 ? words("账户 ID", "Account ID") :
                  preset == .jianguoyun ? words("目录（可选）", "Folder (optional)") : words("HTTPS 地址", "HTTPS address"),
                text: $address)
        .keyboardType(preset == .r2 || preset == .jianguoyun ? .default : .URL)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
    }
    if preset.provider == .s3 {
      PreferenceInput(words("存储桶", "Bucket"), text: $bucket).textInputAutocapitalization(.never).autocorrectionDisabled()
      if preset != .r2 {
        PreferenceInput(words("区域", "Region"), text: $region).textInputAutocapitalization(.never).autocorrectionDisabled()
      }
    }
    PreferenceInput(preset.provider == .s3 ? words("访问密钥 ID", "Access key ID") : words("账号", "Username"), text: $user)
      .textInputAutocapitalization(.never).autocorrectionDisabled()
    PreferenceInput(preset.provider == .s3 ? words("访问密钥", "Secret access key") : words("应用密码", "App password"), text: $password, secure: true)
      .textInputAutocapitalization(.never).autocorrectionDisabled()
  }
}

private struct StorageCloudSettings: View {
  @Environment(Phone.self) private var phone
  var restoreMode = false
  @State private var profile: StorageCloudProfile?
  @State private var preset = StoragePreset.webdav
  @State private var address = ""
  @State private var user = ""
  @State private var password = ""
  @State private var bucket = ""
  @State private var region = ""
  @State private var recovery = ""
  @State private var busy = false
  @State private var status: String?
  @State private var confirmBackup = false
  @State private var confirmStop = false
  @State private var usage: StorageCloudUsage?
  @State private var keep = "3"
  @State private var plan: StorageCloudCleanup?
  @State private var confirmCleanup = false
  @State private var restoreFrom: StorageCloudProfile?

  var body: some View {
    Form {
      if let profile, !restoreMode {
        Section {
          LabeledContent(words("存储服务", "Storage service"), value: profile.account.preset.label)
          if let last = profile.last {
            LabeledContent(words("最近成功", "Last backup"), value: last.formatted(date: .abbreviated, time: .shortened))
          }
          if let attempt = profile.failedAttempt {
            LabeledContent(words("自动备份未完成", "Automatic backup incomplete"),
                           value: attempt.formatted(date: .abbreviated, time: .shortened)).foregroundStyle(Paper.warning)
          }
          Button(words("立即备份", "Back up now")) { confirmBackup = true }
          Button(words("复制恢复密钥", "Copy recovery key")) {
            storageCopy(profile.secret)
            status = words("密钥已复制。", "Recovery key copied.")
          }
          NavigationLink(words("从此备份恢复…", "Restore from this backup…")) { StorageCloudRestore(profile: profile) }
        }
        Section(words("云端占用", "Cloud storage")) {
          Button(words("检查占用", "Check usage")) { run { library in usage = try await StorageCloud.shared.usage(library) } }
          if let usage {
            LabeledContent(words("可用版本", "Available backups"), value: "\(usage.versions)")
            LabeledContent(words("当前占用", "Storage used"), value: storageBytes(usage.bytes))
          }
          if let quota = profile.account.preset.storageQuota {
            LabeledContent(words("参考容量", "Reference capacity"), value: storageBytes(quota))
          }
          if let quota = profile.account.preset.monthlyUploadQuota {
            LabeledContent(words("本机本月已上传", "Uploaded this month"), value: storageBytes(profile.currentUploads))
            LabeledContent(words("参考月上传额度", "Reference monthly upload quota"), value: storageBytes(quota))
          }
          if let keep = Int(keep), (1...100_000).contains(keep) {
            Button(words("预览清理…", "Preview cleanup…")) {
              run { library in
                let next = try await StorageCloud.shared.preview(library, keep: keep)
                if next.versions == 0 && next.bytes == 0 {
                  status = words("没有需要清理的云备份。", "There are no cloud backups to remove.")
                } else {
                  plan = next
                  confirmCleanup = true
                }
              }
            }
          }
          PreferenceInput(words("保留最近几份", "Backups to keep"), text: $keep).keyboardType(.numberPad)
        }
        Section {
          Button(words("停用云备份…", "Turn off cloud backup…"), role: .destructive) { confirmStop = true }
            .tint(Paper.warning)
        }
      } else {
        Section {
          StorageAccountFields(preset: $preset, address: $address, user: $user, password: $password,
                               bucket: $bucket, region: $region)
          if restoreMode {
            PreferenceInput(words("恢复密钥", "Recovery key"), text: $recovery, secure: true)
              .textInputAutocapitalization(.never).autocorrectionDisabled()
          }
        } footer: {
          if !restoreMode {
            PreferenceNote(words("先创建 WebDAV 目录或 S3 存储桶。距上次成功备份满 24 小时后，下次打开 Tacit 时会自动备份。存储服务可能收费。",
                                 "Create a WebDAV folder or S3 bucket first. Tacit backs up when you reopen it at least 24 hours after the last successful backup. Storage charges may apply."))
          }
        }
        if restoreMode {
          Button(words("查看恢复点", "Find backups")) {
            do { restoreFrom = try configuration(secret: StorageRecoveryKey(recovery).text) }
            catch { status = storageMessage(error) }
          }
        } else {
          Button(words("开启云备份…", "Turn on cloud backup…")) { confirmBackup = true }
          if !recovery.isEmpty {
            Button(words("复制恢复密钥", "Copy recovery key")) { storageCopy(recovery) }
          }
          NavigationLink(words("从旧备份恢复…", "Restore an existing backup…")) { StorageCloudSettings(restoreMode: true) }
        }
      }
      if busy { ProgressView() }
      if let status { SwiftUI.Text(status).foregroundStyle(Paper.muted) }
    }
    .disabled(busy)
    .scrollContentBackground(.hidden)
    .page(restoreMode ? words("云备份恢复", "Restore cloud backup") : words("云备份", "Cloud backup"))
    .task {
      if !restoreMode, let library = phone.library {
        do { profile = try await StorageCloud.shared.profile(library) }
        catch { status = storageMessage(error) }
      }
    }
    .navigationDestination(isPresented: Binding(get: { restoreFrom != nil }, set: { if !$0 { restoreFrom = nil } })) {
      if let restoreFrom { StorageCloudRestore(profile: restoreFrom) }
    }
    .confirmationDialog(words("将加密备份上传到你的存储？", "Upload an encrypted backup to your storage?"),
                        isPresented: $confirmBackup, titleVisibility: .visible) {
      Button(profile == nil ? words("开启并备份", "Enable and back up") : words("备份", "Back up")) {
        run { library in
          let previous = profile
          if previous == nil && recovery.isEmpty { recovery = StorageRecoveryKey().text }
          let configured = try previous ?? configuration(secret: recovery)
          profile = try await StorageCloud.shared.backup(library, configured: configured)
          if previous == nil { password = ""; recovery = "" }
          status = previous == nil ? words("首份备份已保存，请复制恢复密钥并单独保管。",
                                          "First backup saved. Copy the recovery key and keep it separately.") :
            words("备份已保存。", "Backup saved.")
        }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("包含转写原文和修正、微信导入文字、私密记录和符合备份条件的原声。",
                         "Includes original and corrected transcripts, imported WeChat text, private records and eligible recordings."))
    }
    .confirmationDialog(words("停用云备份？", "Turn off cloud backup?"), isPresented: $confirmStop, titleVisibility: .visible) {
      Button(words("停用", "Turn off"), role: .destructive) {
        run { library in
          try await StorageCloud.shared.stop(library)
          profile = nil
          usage = nil
          status = words("云备份已停用。", "Cloud backup turned off.")
        }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("本机会移除备份配置和密钥副本。云端文件仍由你的存储账户保管。",
                         "This iPhone removes its saved connection and copy of the key. The files remain in your storage account."))
    }
    .confirmationDialog(words("删除较早的云备份？", "Delete older cloud backups?"),
                        isPresented: $confirmCleanup, titleVisibility: .visible, presenting: plan) { approved in
      Button(words("删除旧备份", "Delete older backups"), role: .destructive) {
        run { library in
          let bytes = try await StorageCloud.shared.cleanup(library, approved: approved)
          usage = nil
          status = words("已清理 \(storageBytes(bytes)) 云备份数据。", "Removed \(storageBytes(bytes)) of cloud backup data.")
        }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { approved in
      SwiftUI.Text(words("移除 \(approved.versions) 个较早的版本和 \(storageBytes(approved.bytes)) 数据，保留最近 \(approved.keep) 份。",
                         "Remove \(approved.versions) older backups and \(storageBytes(approved.bytes)) of data. Keep the latest \(approved.keep)."))
    }
  }

  private func configuration(secret: String) throws -> StorageCloudProfile {
    let account = try preset.account(address: address, user: user, password: password, bucket: bucket, region: region)
    return StorageCloudProfile(account: account, secret: secret)
  }

  private func run(_ action: @escaping (Library) async throws -> Void) {
    guard !busy, let library = phone.library else { return }
    busy = true
    status = nil
    Task {
      defer { busy = false }
      do { try await action(library) }
      catch { status = storageMessage(error) }
    }
  }
}

private struct StorageCloudRestore: View {
  @Environment(Phone.self) private var phone
  let profile: StorageCloudProfile
  @State private var points: [StorageCloudPoint] = []
  @State private var busy = true
  @State private var selected: StorageCloudPoint?
  @State private var summary: StorageSummary?
  @State private var confirming = false
  @State private var exporting = false
  @State private var archive: StorageWaveFile?
  @State private var status: String?

  var body: some View {
    Form {
      ForEach(points) { point in
        Button {
          inspect(point)
        } label: {
          LabeledContent(point.created.formatted(date: .abbreviated, time: .shortened),
                         value: words("\(point.lines) 条", "\(point.lines) lines"))
        }
      }
      if busy { ProgressView() }
      if let status { SwiftUI.Text(status).foregroundStyle(Paper.muted) }
    }
    .disabled(busy)
    .scrollContentBackground(.hidden).page(words("云备份恢复", "Restore cloud backup"))
    .task {
      defer { busy = false }
      do {
        points = try await StorageCloud.shared.points(profile)
        if points.isEmpty { status = storageMessage(StorageError.empty) }
      } catch { status = storageMessage(error) }
    }
    .confirmationDialog(words("使用这份备份？", "Use this backup?"),
                        isPresented: $confirming, titleVisibility: .visible, presenting: selected) { point in
      Button(words("补入文字", "Add text records")) { restore(point) }
      if point.audio > 0 {
        Button(words("另存 WAV 压缩包…", "Save WAV archive…")) { exportAudio(point) }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { point in
      if let summary {
        let warning = point.audio == 0 ? "" : words("\n\n另存的 WAV 压缩包为明文，可能包含私密谈话。",
                                                   "\n\nThe WAV archive is unencrypted and can contain private conversations.")
        SwiftUI.Text(storageRestoreSummary(summary) + warning)
      }
    }
    .fileExporter(isPresented: $exporting, item: archive, contentTypes: [.zip],
                  defaultFilename: "Tacit-iPhone-Audio.zip") { result in
      archive = nil
      switch result {
      case .success: status = words("录音已保存。", "Audio archive saved.")
      case .failure(let error): status = storageMessage(error)
      }
    } onCancellation: { archive = nil }
  }

  private func inspect(_ point: StorageCloudPoint) {
    guard let library = phone.library else { return }
    busy = true
    Task {
      defer { busy = false }
      do {
        let staged = try await StorageCloud.shared.inspect(profile, point: point, library: library)
        selected = point
        let text = staged.summary
        summary = StorageSummary(records: text.records, lines: text.lines, audio: point.audio, first: text.first, last: text.last)
        confirming = true
      } catch { status = storageMessage(error) }
    }
  }

  private func restore(_ point: StorageCloudPoint) {
    guard let library = phone.library else { return }
    busy = true
    Task {
      defer { busy = false }
      do {
        let result = try await StorageCloud.shared.restore(profile, point: point, library: library)
        await phone.refresh()
        status = storageResult(result)
      } catch { status = storageMessage(error) }
    }
  }

  private func exportAudio(_ point: StorageCloudPoint) {
    guard let library = phone.library else { return }
    busy = true
    Task {
      defer { busy = false }
      do {
        archive = try await StorageCloud.shared.audioArchive(profile, point: point, library: library)
        exporting = true
      } catch { status = storageMessage(error) }
    }
  }
}
