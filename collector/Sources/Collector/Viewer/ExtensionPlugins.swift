import Foundation
import SwiftUI
import enum CollectorCore.L10n
import enum CollectorCore.UserFacingError
import struct CollectorCore.HubError

// 与 docs/plugins.md 的清单和本机管理 CLI 一致。
enum PluginValue: Codable, Equatable {
  case string(String), number(Double), boolean(Bool)
  init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if let b = try? c.decode(Bool.self) { self = .boolean(b) }
    else if let n = try? c.decode(Double.self) { self = .number(n) }
    else { self = .string(try c.decode(String.self)) }
  }
  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self { case .string(let s): try c.encode(s); case .number(let n): try c.encode(n); case .boolean(let b): try c.encode(b) }
  }
  var text: String { switch self { case .string(let s): return s; case .number(let n): return n.formatted(.number.grouping(.never)); case .boolean(let b): return b ? "true" : "false" } }
  var bool: Bool { if case .boolean(let b) = self { return b }; return false }
}
struct ExtensionManifest: Codable, Equatable {
  struct Field: Codable, Equatable, Identifiable {
    let key: String; let label: String; let type: String; let description: String?; let required: Bool?; let `default`: PluginValue?
    var id: String { key }
  }
  let schema: Int; let id: String; let name: String; let version: String; let description: String; let entry: String
  struct Access: Codable, Equatable { var readFiles: [String]?; var readDirectories: [String]? }
  let permissions: [String]; let config: [Field]; var access: Access?

  enum ReadScope { case file, directory }
  func scope(of field: Field) -> ReadScope? {
    if access?.readFiles?.contains(field.key) == true { return .file }
    if access?.readDirectories?.contains(field.key) == true { return .directory }
    return nil
  }
}

/// 安装预览和已安装的配置都由后台填过默认值。空字段不能在改别的设置时悄悄恢复默认路径。
struct PluginDraft: Equatable {
  var values: [String: PluginValue]
  private var numbers: [String: String] = [:]

  init(_ values: [String: PluginValue] = [:]) { self.values = values }

  init(preview: ExtensionPreview, replacing installed: ExtensionPlugin?) {
    self.init(preview.values)
    guard let installed else { return }
    // 更新清单会补默认值。曾经留空的路径不能变回默认授权，普通文本也不能直接变成授权。
    for field in preview.manifest.config where preview.manifest.scope(of: field) != nil {
      if installed.manifest.scope(of: field) != preview.manifest.scope(of: field) || installed.values[field.key] == nil {
        values[field.key] = nil
      }
    }
  }

  func text(_ field: ExtensionManifest.Field) -> String {
    if let number = numbers[field.key] { return number }
    if case .number(let value) = values[field.key] { return String(value) }
    return values[field.key]?.text ?? ""
  }

  mutating func set(_ text: String, for field: ExtensionManifest.Field) {
    if field.type == "number" {
      numbers[field.key] = text
      values[field.key] = Double(text).flatMap { $0.isFinite ? .number($0) : nil }
    } else {
      values[field.key] = .string(text)
    }
  }

  func issue(_ field: ExtensionManifest.Field) -> String? {
    guard field.type != "boolean" else { return nil }
    if text(field).isEmpty {
      if field.required == true { return L10n.text(zh: "请填写\(field.label)", en: "Enter \(field.label)") }
      return nil
    }
    return field.type == "number" && values[field.key] == nil ? L10n.Settings.invalidNumber : nil
  }

  func submission(for manifest: ExtensionManifest) -> [String: PluginValue]? {
    var result = values
    for field in manifest.config {
      guard issue(field) == nil else { return nil }
      // valuesFor 把省略当作使用默认值，把显式空串当作清空可选项（也包括数值）。
      if result[field.key] == nil, field.default != nil { result[field.key] = .string("") }
    }
    return result
  }
}

struct ExtensionPlugin: Codable, Equatable, Identifiable {
  let manifest: ExtensionManifest; let origin: String; var revision: String?; var contentHash: String?; var values: [String: PluginValue]
  var id: String { manifest.id }
}
struct ExtensionPreview: Codable, Identifiable {
  let ticket: String; let manifest: ExtensionManifest; let origin: String; let updating: Bool; var revision: String?; var contentHash: String?; var previousRevision: String?; var values: [String: PluginValue]
  var id: String { ticket }
}
struct PluginRequest: Encodable {
  let action: String
  var source: String?; var id: String?; var ticket: String?; var values: [String: PluginValue]?; var deleteRecords: Bool?; var hub: String?

  var needsLocalBackend: Bool { action == "uninstall" && deleteRecords == true }
}
struct PluginResponse: Decodable {
  var plugins: [ExtensionPlugin]?; var preview: ExtensionPreview?; var plugin: ExtensionPlugin?; var deleted: Int?; var error: String?
}
@MainActor @Observable final class ExtensionSettings {
  var busy = false
  var error: String?
  var message: String?
  private(set) var feedbackID: String?

  func send(_ request: PluginRequest, store: ViewerStore) async -> PluginResponse? {
    guard store.extensions === self, !busy, let controls = store.controls else { return nil }
    busy = true; error = nil; message = nil
    feedbackID = request.action == "configure" || request.action == "uninstall" ? request.id : nil
    defer { busy = false; store.refreshCapture() }
    do {
      let result = try await controls.pluginCommand(request)
      guard store.extensions === self, !(Task.isCancelled && result.preview != nil) else {
        if let preview = result.preview {
          _ = try? await controls.pluginCommand(PluginRequest(action: "discard", ticket: preview.ticket))
        }
        return nil
      }
      if let error = result.error { throw HubError(serviceMessage: error, status: 0) }
      if let plugin = result.plugin {
        feedbackID = plugin.id
        message = request.action == "install" ? L10n.Settings.pluginInstalled : L10n.Settings.pluginSaved
      }
      if request.action == "uninstall" { message = request.deleteRecords == true ? L10n.Settings.pluginDeleted : L10n.Settings.pluginUninstalled }
      return result
    } catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.pluginOperationFailed); return nil }
  }
}
