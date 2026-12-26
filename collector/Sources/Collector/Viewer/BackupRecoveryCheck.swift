import CollectorCore
import Foundation
import SwiftUI

extension IncrementalBackup.Source {
  func verificationNotice(for point: IncrementalBackup.Point) -> String? {
    switch self {
    case .cloud:
      return L10n.text(zh: "点「验证」会下载这份备份的完整文字库、清单和删除记录，可能产生流量费。不会下载录音和截图。",
                       en: "Verify downloads the full text library, index and deletion log for this backup. Data charges may apply. Media files stay in cloud storage.")
    case .folder:
      guard point.id != nil else { return nil }
      return L10n.text(zh: "验证会逐个读取备份中的录音和截图。若文件夹由网盘同步，下载文件可能产生流量费。",
                       en: "Verification reads every backed-up recording and screenshot. A synced folder may download files and incur data charges.")
    }
  }
}

extension IncrementalBackup {
  struct RecoveryCheck: Decodable, Sendable {
    struct Database: Decodable, Sendable {
      let records: Int
      let first: Date?
      let last: Date?
    }

    enum Deletions: String, Decodable, Sendable { case matched, none, unknown }
    enum MediaCheck: String, Decodable, Sendable { case verified, indexOnly = "index_only", none, failed }

    let keyVerified: Bool
    let database: Database
    let deletions: Deletions
    let mediaCheck: MediaCheck
    let media: Media?

    var textSummary: String {
      let records = L10n.Settings.recordCount(database.records)
      let text = L10n.text(zh: "密钥可用，已在临时库恢复 \(records)文字记录。", en: "Key verified. Restored \(records) in a temporary library.")
      guard let first = database.first, let last = database.last else { return text }
      let start = Fmt.date(first), end = Fmt.date(last)
      return text + " " + (start == end ? start : L10n.text(zh: "\(start) 至 \(end)", en: "\(start) to \(end)"))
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
      SettingsMessage(text: result.deletionSummary, warning: result.deletions == .unknown)
      SettingsMessage(text: result.mediaSummary, warning: result.mediaCheck == .failed).monospacedDigit()
      if let pending = result.pendingSummary { SettingsMessage(text: pending).monospacedDigit() }
    }
    .fixedSize(horizontal: false, vertical: true)
    .accessibilityElement(children: .combine)
  }
}
