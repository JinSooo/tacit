import CollectorCore
import Foundation
import SwiftUI

extension IncrementalBackup {
  struct Estimate: Decodable, Sendable {
    let estimatedBytes: Int64

    func warning(storage: Int64?, upload: Int64?) -> Space.Warning? {
      if let storage, estimatedBytes >= storage * 9 / 10 { return .storage }
      if let upload, estimatedBytes >= upload * 9 / 10 { return .upload }
      return nil
    }
  }

  struct Space: Decodable, Sendable {
    enum Warning: String, Decodable, Sendable { case storage, upload, disk }

    let points: Int
    let keep: Int
    let usedBytes: Int64
    let estimatedBytes: Int64?
    let removablePoints: Int
    let extraArchivePoint: Bool?
    let reclaimableBytes: Int64
    let plan: String?
    let limitBytes: Int64?
    let monthlyUploadBytes: Int64?
    let warning: Warning?

    private var matchesRetention: Bool {
      BackupSpaceInspection.validKeep.contains(keep) && points > 0 && removablePoints >= 0 &&
        removablePoints == max(0, points - keep) - (extraArchivePoint == true ? 1 : 0)
    }

    var cleanupPlan: String? {
      guard matchesRetention, reclaimableBytes > 0, let plan,
            plan.wholeMatch(of: #/[0-9a-f]{64}/#) != nil else { return nil }
      return plan
    }

    var archiveNotice: String? {
      guard extraArchivePoint == true, matchesRetention else { return nil }
      let total = IncrementalBackup.pointCount(keep + 1)
      return L10n.text(zh: "共保留 \(total)，其中 1 份用于恢复长期档案。",
                       en: "Keeping \(total), including one needed to restore the archive.")
    }
  }

  struct Pruned: Decodable, Sendable {
    let removedPoints: Int
    let removedBytes: Int64
    let incomplete: Bool

    var message: String {
      let warning = L10n.text(zh: "清理未完成，请重新检查备份空间。", en: "Cleanup was interrupted. Check backup space again.")
      // A lost response leaves the outcome unknown. Only report confirmed removals.
      if incomplete && removedPoints == 0 && removedBytes == 0 { return warning }
      let bytes = IncrementalBackup.byteCount(removedBytes)
      let report: String
      if removedPoints > 0 {
        let count = IncrementalBackup.pointCount(removedPoints)
        report = L10n.text(zh: "已删除 \(count)，共清理 \(bytes) 的备份文件。", en: "Removed \(count) (\(bytes) of files deleted).")
      } else {
        report = L10n.text(zh: "已清理 \(bytes) 的剩余文件。", en: "Removed \(bytes) of leftover files.")
      }
      return incomplete ? report + L10n.text(zh: "", en: " ") + warning : report
    }
  }

  static func estimate(config: Config) async throws -> Estimate {
    try await command(config: config, action: "estimate")
  }

  static func space(config: Config, keep: Int) async throws -> Space {
    try await command(config: config, action: "space", arguments: ["--keep", String(keep)])
  }

  static func prune(config: Config, keep: Int, plan: String) async throws -> Pruned {
    try await command(config: config, action: "prune", arguments: ["--keep", String(keep), "--plan", plan])
  }

  static func byteCount(_ bytes: Int64) -> String {
    bytes.formatted(.byteCount(style: .file, spellsOutZero: false).locale(AppLanguage.current.locale()))
  }

  static func pointCount(_ count: Int) -> String {
    L10n.text(zh: "\(count) 份备份", en: count == 1 ? "1 backup" : "\(count) backups")
  }

  static func quotaReference(storage: Int64?, monthlyUpload: Int64?) -> String? {
    if let storage, storage > 0 {
      let amount = byteCount(storage)
      return L10n.text(zh: "免费存储额度约 \(amount)", en: "Free storage allowance of about \(amount)")
    }
    if let monthlyUpload, monthlyUpload > 0 {
      let amount = byteCount(monthlyUpload)
      return L10n.text(zh: "每月免费上传约 \(amount)", en: "About \(amount) of free uploads per month")
    }
    return nil
  }

  static var estimateScopeNote: String {
    L10n.text(zh: "仅估算这份记录库。剩余额度请在服务商处查看。",
             en: "This estimate covers this library only. Check your provider for the remaining quota.")
  }
}

struct BackupSpaceInspection {
  static let defaultKeep = 3
  static let validKeep = 1...100_000

  struct Check: Equatable {
    let id: UUID
    let keep: Int
  }

  struct Preview: Identifiable {
    let id: UUID
    let space: IncrementalBackup.Space
  }

  var keepText = String(defaultKeep) {
    didSet { if oldValue != keepText { invalidate() } }
  }
  private(set) var preview: Preview?
  var confirmation: Preview?
  private(set) var checking = false
  private(set) var cleaning = false
  private var revision = UUID()

  var keep: Int? {
    guard !keepText.isEmpty, keepText.utf8.allSatisfy({ (48...57).contains($0) }),
          let count = Int(keepText), Self.validKeep.contains(count) else { return nil }
    return count
  }

  var canDelete: Bool {
    !checking && !cleaning && preview?.space.cleanupPlan != nil
  }

  mutating func invalidate() {
    revision = UUID()
    preview = nil
    confirmation = nil
  }

  mutating func startCheck() -> Check? {
    guard !checking, !cleaning, let keep else { return nil }
    invalidate()
    checking = true
    return Check(id: revision, keep: keep)
  }

  // Every check has one completion. Edits invalidate the result without
  // starting another CLI process while the previous one is still running.
  mutating func finishCheck(_ check: Check, result: IncrementalBackup.Space?) -> Bool {
    checking = false
    guard check.id == revision else { return false }
    if let result, result.keep == check.keep {
      preview = Preview(id: check.id, space: result)
    }
    return true
  }

  mutating func askToDelete() {
    if canDelete { confirmation = preview }
  }

  mutating func startCleanup(_ confirmed: Preview) -> (keep: Int, plan: String)? {
    guard canDelete, confirmation?.id == confirmed.id, preview?.id == confirmed.id,
          let plan = confirmed.space.cleanupPlan, confirmed.space.keep == keep else { return nil }
    invalidate()
    cleaning = true
    return (confirmed.space.keep, plan)
  }

  mutating func finishCleanup() { cleaning = false }
}

struct BackupEstimateRows: View {
  let config: Config
  var storageBytes: Int64? = nil
  var monthlyUploadBytes: Int64? = nil
  @State private var estimating = false
  @State private var estimate: IncrementalBackup.Estimate?
  @State private var failure: String?

  var body: some View {
    SettingsRow(L10n.text(zh: "首次备份空间", en: "First backup size")) {
      if estimating { ProgressView().controlSize(.small) }
      if let estimate {
        Text(IncrementalBackup.byteCount(estimate.estimatedBytes)).monospacedDigit()
      }
      Button(L10n.text(zh: "估算", en: "Estimate")) { Task { await load() } }.disabled(estimating)
    }
    if let reference = IncrementalBackup.quotaReference(storage: storageBytes, monthlyUpload: monthlyUploadBytes) {
      SettingsMessage(text: reference, warning: false).font(.system(size: TextSize.caption))
    }
    if let estimate {
      if storageBytes != nil || monthlyUploadBytes != nil {
        SettingsMessage(text: IncrementalBackup.estimateScopeNote, warning: false).font(.system(size: TextSize.caption))
      }
      if let limit = estimate.warning(storage: storageBytes, upload: monthlyUploadBytes) { warning(limit) }
    }
    if let failure { SettingsMessage(text: failure) }
  }

  private func load() async {
    guard !estimating else { return }
    estimating = true
    estimate = nil
    failure = nil
    defer { estimating = false }
    do { estimate = try await IncrementalBackup.estimate(config: config) }
    catch { failure = error.localizedDescription }
  }
}

struct BackupSpaceRows: View {
  @Binding var inspection: BackupSpaceInspection
  let unavailable: Bool
  let check: () -> Void
  let prune: (BackupSpaceInspection.Preview) -> Void

  var body: some View {
    SettingsRow(L10n.text(zh: "保留最近几份备份", en: "Recent backups to keep")) {
      TextField(L10n.text(zh: "保留最近几份备份", en: "Recent backups to keep"), text: $inspection.keepText)
        .labelsHidden().multilineTextAlignment(.trailing).monospacedDigit().frame(width: 84)
        .disabled(inspection.cleaning || unavailable)
    }
    if inspection.keep == nil {
      SettingsMessage(text: L10n.text(zh: "请输入 1 到 100,000 之间的整数。", en: "Enter a whole number from 1 to 100,000."))
    }
    SettingsRow(L10n.text(zh: "备份空间", en: "Backup space")) {
      if inspection.checking || inspection.cleaning { ProgressView().controlSize(.small) }
      Button(L10n.text(zh: "检查空间", en: "Check space"), action: check)
        .disabled(unavailable || inspection.checking || inspection.cleaning || inspection.keep == nil)
    }
    .sheet(item: $inspection.confirmation) { confirmed in
      VStack(alignment: .leading, spacing: 16) {
        Text(L10n.text(zh: "清理旧备份？", en: "Remove old backups?"))
          .font(.system(size: TextSize.title, weight: .semibold))
        if let notice = confirmed.space.archiveNotice { Text(notice) }
        Text(cleanupSummary(confirmed.space))
        Text(L10n.text(zh: "此操作无法撤销。只保存在待删除备份中的文字、录音和截图将永久丢失。",
                       en: "This can’t be undone. Text, recordings and screenshots found only in the backups being deleted will be lost."))
          .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
        HStack {
          Spacer()
          Button(L10n.cancel) { inspection.confirmation = nil }
            .buttonStyle(.neutral).keyboardShortcut(.cancelAction)
          Button {
            prune(confirmed)
          } label: {
            Text(confirmed.space.removablePoints > 0 ? L10n.text(zh: "删除旧备份", en: "Delete old backups")
                 : L10n.text(zh: "清理剩余文件", en: "Remove leftover files")).foregroundStyle(Palette.attention)
          }.buttonStyle(.neutral).disabled(unavailable || !inspection.canDelete)
        }
      }.padding(24).frame(width: 420)
    }
    if let space = inspection.preview?.space {
      SettingsRow(L10n.text(zh: "备份占用", en: "Backup storage used"),
                  value: "\(IncrementalBackup.pointCount(space.points)) · \(IncrementalBackup.byteCount(space.usedBytes))")
      SettingsRow(L10n.text(zh: "下次预计新增", en: "Estimated addition next time"),
                  value: space.estimatedBytes.map(IncrementalBackup.byteCount) ?? L10n.text(zh: "暂时无法估算", en: "Estimate unavailable"))
      if let reference = IncrementalBackup.quotaReference(storage: space.limitBytes, monthlyUpload: space.monthlyUploadBytes) {
        SettingsMessage(text: reference, warning: false).font(.system(size: TextSize.caption))
        SettingsMessage(text: IncrementalBackup.estimateScopeNote, warning: false).font(.system(size: TextSize.caption))
      }
      if let note = space.warning { warning(note) }
      if let notice = space.archiveNotice { SettingsMessage(text: notice, warning: false) }
      if space.removablePoints == 0 && space.reclaimableBytes == 0 {
        SettingsMessage(text: L10n.text(zh: "没有可清理的旧备份", en: "No old backups to remove"), warning: false)
      } else if inspection.canDelete {
        SettingsRow {
          Button {
            inspection.askToDelete()
          } label: {
            Text(space.removablePoints > 0 ? L10n.text(zh: "清理旧备份…", en: "Remove old backups…")
                 : L10n.text(zh: "继续清理…", en: "Resume cleanup…")).foregroundStyle(Palette.attention)
          }.disabled(unavailable)
        } label: {
          Text(L10n.text(zh: "可清理", en: "Available to remove"))
          Text(cleanupSummary(space)).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
        }
      } else {
        SettingsMessage(text: IncrementalBackup.Failure(code: "backup_cleanup_unsafe").localizedDescription)
      }
    }
  }

  private func cleanupSummary(_ space: IncrementalBackup.Space) -> String {
    let count = IncrementalBackup.pointCount(space.removablePoints)
    let bytes = IncrementalBackup.byteCount(space.reclaimableBytes)
    if space.removablePoints == 0 {
      return L10n.text(zh: "清理上次剩下的文件，预计释放 \(bytes)。",
                       en: "Removing files left from the last cleanup may free \(bytes).")
    }
    return L10n.text(zh: "将删除 \(count)，预计释放 \(bytes)。", en: "Removing \(count) may free \(bytes).")
  }
}

private func warning(_ warning: IncrementalBackup.Space.Warning) -> some View {
  SettingsMessage(text: backupSpaceWarning(warning)).font(.system(size: TextSize.caption))
}

func backupSpaceWarning(_ warning: IncrementalBackup.Space.Warning) -> String {
  let text: String
  switch warning {
  case .storage: text = L10n.text(zh: "备份可能接近或超过免费存储容量。", en: "The backup may approach or exceed the free storage limit.")
  case .upload: text = L10n.text(zh: "备份可能接近或超过免费月上传额度。", en: "The backup may approach or exceed the free monthly upload allowance.")
  case .disk: text = L10n.text(zh: "备份位置的磁盘空间可能不足。", en: "The backup destination may run low on disk space.")
  }
  return text
}
