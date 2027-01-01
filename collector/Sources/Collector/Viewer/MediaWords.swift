import CollectorCore
import Foundation

enum MediaWords {
  static var menu: String { L10n.text(zh: "导入…", en: "Import…") }
  static var action: String { L10n.text(zh: "导入", en: "Import") }
  static var choose: String { L10n.text(zh: "选择文件", en: "Choose files") }
  static var add: String { L10n.text(zh: "添加文件…", en: "Add files…") }
  static var attach: String { L10n.text(zh: "关联记录或谈话…", en: "Link a record or conversation…") }
  static var attachHere: String { L10n.text(zh: "导入到这条记录…", en: "Import to this record…") }
  static var attachment: String { L10n.text(zh: "查看关联记录", en: "View linked record") }
  static var original: String { L10n.text(zh: "查看原件", en: "View original") }
  static func playFrom(_ time: String) -> String { L10n.text(zh: "从 \(time) 播放", en: "Play from \(time)") }
  static var unconfirmed: String { L10n.text(zh: "未确认是否已保存", en: "Save not confirmed") }
  static var unavailable: String { L10n.text(zh: "这台 Mac 上没有原件。", en: "The original isn’t on this Mac.") }
  static var unreadable: String { L10n.text(zh: "无法读取文件，请检查文件和读取权限。", en: "Check the file and its read permissions.") }
  static var loadFailed: String { L10n.text(zh: "未能读取原件。", en: "Couldn’t load the original.") }
  static var retry: String { L10n.text(zh: "重试识别", en: "Retry recognition") }
  static var remove: String { L10n.text(zh: "删除 Tacit 内的副本…", en: "Delete Tacit’s copy…") }
  static var deleteTitle: String { L10n.text(zh: "删除 Tacit 内的副本？", en: "Delete Tacit’s copy?") }
  static func deletion(_ title: String) -> String {
    L10n.text(zh: "将永久删除 Tacit 中的“\(title)”和识别文字，原文件和关联记录会保留。",
              en: "This permanently deletes “\(title)” and its recognized text from Tacit. The source file and linked records are kept.")
  }

  static func count(_ n: Int) -> String {
    L10n.count(n, one: "%@ file", other: "%@ files", zh: "\(n) 个文件")
  }

  static func groupTitle(_ title: String, count n: Int) -> String {
    guard n > 1 else { return title }
    return L10n.text(zh: "\(title)（\(count(n))）", en: "\(title) (\(count(n)))")
  }

  static func kind(_ kind: MediaKind) -> String {
    switch kind {
    case .image: L10n.text(zh: "图片", en: "Image")
    case .audio: L10n.text(zh: "音频", en: "Audio")
    case .video: L10n.text(zh: "视频", en: "Video")
    }
  }

  static func state(_ state: MediaState) -> String {
    switch state {
    case .saving: L10n.text(zh: "正在保存…", en: "Saving…")
    case .processing: L10n.text(zh: "已保存，正在识别…", en: "Saved, recognizing…")
    case .ready: L10n.text(zh: "已保存", en: "Saved")
    case .failed: L10n.text(zh: "已保存，识别未完成", en: "Saved, recognition incomplete")
    case .rejected: L10n.text(zh: "未能导入", en: "Couldn’t import")
    }
  }

  static func problem(_ error: Error) -> String {
    switch error as? MediaImportFile.Failure {
    case .unsupported: return L10n.text(zh: "不支持这种格式。", en: "Unsupported file format.")
    case .unreadable: return unreadable
    case .empty: return L10n.text(zh: "文件是空的。", en: "The file is empty.")
    case .tooLarge: return L10n.text(zh: "单个文件不能超过 8 GB。", en: "Choose a file up to 8 GB.")
    case .changed: return L10n.text(zh: "文件已更改，请重新选择。", en: "The file changed. Choose it again.")
    case .invalidName: return L10n.text(zh: "请更改文件名后重试。", en: "Rename the file and try again.")
    case .rejected, nil: break
    }
    if let hub = error as? HubError {
      if hub.hasServiceMessage("invalid_target") {
        return L10n.text(zh: "无法关联这条记录，请重新选择。", en: "Couldn’t link this record. Choose another.")
      }
      if hub.hasServiceMessage("deleted") {
        return L10n.text(zh: "这份文件已删除或设为私密。", en: "This file was deleted or marked private.")
      }
      if hub.hasServiceMessage("unsupported_format") {
        return L10n.text(zh: "无法识别文件格式，请检查文件内容和扩展名。", en: "Check that the file contents match its extension.")
      }
      if hub.hasServiceMessage("storage_failed") {
        return L10n.text(zh: "未能保存，请检查磁盘空间后重试。", en: "Couldn’t save. Check disk space and retry.")
      }
      if hub.status == 400 || hub.status == 415 {
        return L10n.text(zh: "请检查文件格式和导入信息。", en: "Check the file format and import details.")
      }
    }
    return UserFacingError.message(for: error, fallback: state(.rejected))
  }
}
