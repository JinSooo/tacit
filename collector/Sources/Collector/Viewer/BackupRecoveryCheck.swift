import CollectorCore
import Foundation
import SwiftUI

extension IncrementalBackup.Source {
  func verificationNotice(for point: IncrementalBackup.Point, verifyOnly: Bool) -> String? {
    switch self {
    case .cloud:
      return L10n.text(zh: "验证会下载这份备份的完整文字库、清单和删除记录，可能产生流量费。不会下载录音和截图。",
                       en: "Verification downloads the full text library, index and deletion log. Data charges may apply. Media files stay in cloud storage.")
    case .folder(let url):
      guard point.id != nil else { return nil }
      let notice = point.recordingsOnly
        ? L10n.text(zh: "验证会读取全部录音，从网盘下载可能产生流量费。",
                    en: "Verification reads all recordings. Cloud drive downloads may incur data charges.")
        : L10n.text(zh: "验证会读取全部录音和截图，网盘同步可能产生流量费。",
                    en: "Verification reads all recordings and screenshots. Data charges may apply.")
      if verifyOnly { return notice }
      let selection: String
      if point.recordingsOnly {
        selection = L10n.text(zh: "可直接选择一段录音。网盘可能下载整个文件。",
                              en: "You can choose one recording directly. Your cloud drive may download the whole file.")
      } else if !url.hasDirectoryPath && url.pathExtension.lowercased() == "tacit-backup" {
        selection = L10n.text(zh: "可直接选择一段录音，Tacit 会核对删除记录。网盘可能下载整个文件。",
                              en: "Tacit checks for deletions when you choose a recording. Your cloud drive may download the whole file.")
      } else {
        selection = L10n.text(zh: "可直接选择一段录音，Tacit 可能下载完整文字库来核对删除记录。",
                              en: "You can choose one recording without verifying the backup. Tacit may download the full text library to check for deletions.")
      }
      return notice + "\n" + selection
    }
  }
}

extension IncrementalBackup {
  struct RecoveryCheck: Decodable, Sendable {
    struct Database: Decodable, Sendable {
      let records: Int
      let first: Date?
      let last: Date?
      let warning: String?
    }

    enum Deletions: String, Decodable, Sendable { case matched, none, unknown }
    enum MediaCheck: String, Decodable, Sendable { case verified, indexOnly = "index_only", none, failed }

    let keyVerified: Bool
    let recordingsOnly: Bool?
    let database: Database
    let warning: String?
    var withdrawalNotice: String? { warning ?? database.warning }
    let recordsByPlatform: [String: Int]?
    let deletions: Deletions
    let mediaCheck: MediaCheck
    let media: Media?
    struct RecordingReview: Decodable, Sendable {
      let checkedAt: Date
      let source: String
      let days, inspected, checked, eligible: Int
    }
    let recordingReview: RecordingReview?

    var recoveryScope: String? {
      guard let r = recordingReview, r.eligible == 0, r.inspected == media?.recordings,
            r.days > 0, r.days <= r.inspected else { return nil }
      let place: String
      switch (r.source, mediaCheck) {
      case ("cloud", .indexOnly) where r.checked == 0:
        place = L10n.text(zh: "云端清单", en: "Cloud index")
      case ("folder", .verified) where r.checked == r.inspected:
        place = L10n.text(zh: "所选文件夹", en: "Selected folder")
      case ("file", .verified) where r.checked == r.inspected:
        place = L10n.text(zh: "所选文件", en: "Selected file")
      default: return nil
      }
      let at = Fmt.date(r.checkedAt) + " " + ViewerFormat.clock(r.checkedAt)
      let days = L10n.count(r.days, one: "%@ day", other: "%@ days", zh: "%@ 天")
      return L10n.text(
        zh: "\(at) 核对了\(place)，涉及 \(days)的录音。尚未核实两处独立备份，请保留原声。",
        en: "\(place) checked on \(at) · \(days) of recordings. Keep the originals until you have two independently verified backups.")
    }

    var textSummary: String {
      if recordingsOnly == true {
        return L10n.text(zh: "录音恢复密钥可用。这份文件不含文字记录。", en: "Recording key verified. This file contains no text records.")
      }
      let records = L10n.Settings.recordCount(database.records)
      let text = L10n.text(zh: "密钥可用，已在临时库恢复 \(records)文字记录。", en: "Key verified. Restored \(records) in a temporary library.")
      guard let first = database.first, let last = database.last else { return text }
      let start = Fmt.date(first), end = Fmt.date(last)
      return text + " " + (start == end ? start : L10n.text(zh: "\(start) 至 \(end)", en: "\(start) to \(end)"))
    }

    var sourceSummary: String? {
      guard let counts = recordsByPlatform, database.records > 0 else { return nil }
      let sources = [("mac", "Mac"), ("windows", "Windows"), ("android", L10n.text(zh: "Android 手机", en: "Android")),
                     ("watch", "Apple Watch"), ("agent", L10n.text(zh: "AI 工具", en: "AI tools")),
                     ("other", L10n.text(zh: "其他", en: "Other"))]
      var remaining = database.records
      var parts = [String]()
      for (platform, name) in sources {
        guard let count = counts[platform], count >= 0, count <= remaining else { return nil }
        remaining -= count
        if count > 0 {
          parts.append(L10n.text(zh: "\(name) \(L10n.number(count)) 条", en: "\(name) \(L10n.number(count))"))
        }
      }
      return remaining == 0 ? parts.joined(separator: " · ") : nil
    }

    var recordingNotice: String? {
      guard database.records > 0 else { return nil }
      return L10n.text(zh: "手机和其他电脑的原声不会随文字存入这份备份，请到原设备或其备份中找回。",
                       en: "Recordings from a phone or another computer aren’t backed up here with the text. Check that device or its backup.")
    }

    var deletionSummary: String {
      switch deletions {
      case .matched:
        return L10n.text(zh: "已核对谈话片段的删除记录。", en: "Deleted conversation segments match the backup’s deletion log.")
      case .none:
        return L10n.text(zh: "云端没有已同步的片段删除记录。", en: "No segment deletions are recorded in cloud storage.")
      case .unknown:
        return L10n.text(zh: "无法确认备份后是否删过谈话片段。", en: "Can’t confirm whether any segments were deleted after this backup.")
      }
    }

    var mediaSummary: String {
      switch mediaCheck {
      case .none:
        return L10n.text(zh: "这份备份不含录音或截图。", en: "This backup contains no recordings or screenshots.")
      case .failed:
        return L10n.text(zh: "素材未通过验证，请保留原录音和截图。", en: "Media verification failed. Keep the original recordings and screenshots.")
      case .indexOnly, .verified:
        guard let media else { return L10n.text(zh: "无法读取素材清单。", en: "The media index is unavailable.") }
        let recordings = L10n.count(media.recordings, one: "%@ recording", other: "%@ recordings", zh: "%@ 段录音")
        let frames = L10n.count(media.frames, one: "%@ screenshot", other: "%@ screenshots", zh: "%@ 张截图")
        if mediaCheck == .indexOnly {
          return L10n.text(zh: "仅核对清单（\(recordings)、\(frames)），未下载或验证素材文件。",
                           en: "Only the index was checked (\(recordings), \(frames)). Media files were not downloaded or verified.")
        }
        return L10n.text(zh: "已逐个验证清单中的文件（\(recordings)、\(frames)）。",
                         en: "Verified every listed file (\(recordings), \(frames)).")
      }
    }

    var pendingSummary: String? {
      guard let count = media?.pending, count > 0 else { return nil }
      return L10n.count(count, one: "%@ recording wasn’t fully backed up.", other: "%@ recordings weren’t fully backed up.",
                        zh: "有 %@ 段录音未完整备份。")
    }
  }

  static func verifyRecovery(config: Config, source: Source, point: Point, format: HistoryVerification.Format,
                             key: String) async throws -> RecoveryCheck {
    var args = source.arguments + ["--format", format.rawValue]
    if case .folder = source { args.append("--key-stdin") }
    if let id = point.id { args += ["--point", id] }
    let result: RecoveryCheck = try await command(config: config, action: "verify-recovery", arguments: args,
                                                  secret: source.input(key: key))
    guard result.keyVerified else { throw Failure(code: "backup_key_invalid") }
    guard (result.recordingsOnly == true) == point.recordingsOnly else { throw Failure(code: "backup_bundle_invalid") }
    if result.mediaCheck == .indexOnly || result.mediaCheck == .verified {
      guard let media = result.media, media.frames >= 0, media.recordings >= 0, media.pending >= 0 else {
        throw Failure(code: "backup_bundle_invalid")
      }
    }
    return result
  }
}

struct BackupRecoveryResult: View {
  let result: IncrementalBackup.RecoveryCheck

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(result.textSummary).monospacedDigit()
      if let sources = result.sourceSummary { SettingsMessage(text: sources, warning: false).monospacedDigit() }
      if let notice = result.recordingNotice { SettingsMessage(text: notice, warning: false) }
      SettingsMessage(text: result.deletionSummary, warning: result.deletions == .unknown)
      if let notice = result.withdrawalNotice { SettingsMessage(text: notice, warning: true) }
      SettingsMessage(text: result.mediaSummary, warning: result.mediaCheck == .failed).monospacedDigit()
      if let scope = result.recoveryScope { SettingsMessage(text: scope, warning: false) }
      if let pending = result.pendingSummary { SettingsMessage(text: pending).monospacedDigit() }
    }
    .fixedSize(horizontal: false, vertical: true)
    .accessibilityElement(children: .combine)
  }
}
