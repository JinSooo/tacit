import CollectorCore
import AppKit
import SwiftUI

/// 只从已安装插件的原来源检查更新。预览本身不运行插件。
private struct ExtensionUpdateView: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var preview: ExtensionPreview?
  @State private var draft = PluginDraft()
  @State private var contentHeight: CGFloat = 320
  @State private var attempt = 0
  let plugin: ExtensionPlugin

  var body: some View {
    let model = store.extensions
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.text(zh: "更新数据源插件", en: "Update source plugin"))
        .font(.system(size: TextSize.title, weight: .semibold))
      if let preview {
        ScrollView {
          review(preview)
            .padding(4)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }
        .frame(height: min(380, contentHeight))
        .disabled(model.busy)
        .id(preview.ticket)
      } else {
        Text(plugin.origin).font(.system(size: TextSize.caption, design: .monospaced))
          .foregroundStyle(Palette.muted).lineLimit(3).truncationMode(.middle).textSelection(.enabled)
      }
      if let error = model.error { SettingsMessage(text: error) }
      HStack(spacing: 8) {
        if model.busy { DelayedProgress() }
        Spacer()
        Button(L10n.Settings.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        if let preview {
          let values = draft.submission(for: preview.manifest)
          Button(L10n.Settings.confirmPluginUpdate) {
            guard let values else { return }
            Task {
              let request = PluginRequest(action: "install", id: plugin.id, ticket: preview.ticket, values: values)
              if await model.send(request, store: store)?.plugin != nil {
                self.preview = nil
                dismiss()
              }
            }
          }.buttonStyle(.accent).disabled(values == nil)
        } else if !model.busy {
          Button(L10n.Settings.retry) { attempt += 1 }.buttonStyle(.accent)
        }
      }.disabled(model.busy)
    }
    .padding(24).frame(width: 560)
    .interactiveDismissDisabled(model.busy)
    .task(id: attempt) { await prepare() }
    .onDisappear {
      guard let preview, let controls = store.controls else { return }
      Task { _ = try? await controls.pluginCommand(PluginRequest(action: "discard", ticket: preview.ticket)) }
    }
  }

  private func review(_ preview: ExtensionPreview) -> some View {
    let manifest = preview.manifest
    return VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 12) {
        SourceBadge(id: manifest.id, size: 32)
        VStack(alignment: .leading, spacing: 4) {
          Text(manifest.name).fontWeight(.semibold)
          Text(manifest.description).foregroundStyle(Palette.muted)
        }
        Spacer(minLength: 0)
        if plugin.manifest.version != manifest.version {
          Text(plugin.manifest.version).foregroundStyle(Palette.muted)
          PhIcon("arrow-right", size: 14).foregroundStyle(Palette.muted)
        }
        Text(manifest.version)
      }
      if let hash = preview.contentHash, hash == plugin.contentHash {
        Note(L10n.text(zh: "插件代码没有变化，重新安装仍会关闭插件。",
                       en: "The code is unchanged. Reinstalling will still turn off the plugin."))
      }
      PluginOrigin(origin: preview.origin, revision: preview.revision, previousRevision: preview.previousRevision)
      Divider()
      PluginFields(manifest: manifest, draft: $draft, installed: plugin, previewing: true)
      HStack(alignment: .top, spacing: 8) {
        PhIcon("shield-check", size: 16)
        Text(L10n.text(zh: "更新后保留读取进度，需手动重新开启。", en: "Updates keep your progress. Turn the plugin back on when ready."))
      }.foregroundStyle(Palette.muted)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .fixedSize(horizontal: false, vertical: true)
  }

  private func prepare() async {
    let model = store.extensions
    guard preview == nil, !Task.isCancelled else { return }
    let request = PluginRequest(action: "prepare", source: plugin.origin, id: plugin.id)
    if let result = await model.send(request, store: store)?.preview {
      draft = PluginDraft(preview: result, replacing: plugin)
      preview = result
    }
  }
}

@MainActor private enum PluginPathPicker {
  static func choose(directory: Bool, select: @escaping (URL) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = directory
    panel.canChooseFiles = !directory
    panel.allowsMultipleSelection = false
    let handler: (NSApplication.ModalResponse) -> Void = { response in
      if response == .OK, let url = panel.url { select(url) }
    }
    if let window = NSApp.keyWindow, !window.isSheet {
      panel.beginSheetModal(for: window, completionHandler: handler)
    } else {
      handler(panel.runModal())
    }
  }
}

private struct PluginOrigin: View {
  let origin: String
  let revision: String?
  var previousRevision: String? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(L10n.Settings.installOrigin).foregroundStyle(Palette.muted)
      Text(origin).font(.system(size: TextSize.caption, design: .monospaced))
      if let revision { Text(L10n.Settings.revision(revision, previous: false)) }
      if let previousRevision { Text(L10n.Settings.revision(previousRevision, previous: true)) }
    }
    .font(.system(size: TextSize.caption))
    .textSelection(.enabled)
    .fixedSize(horizontal: false, vertical: true)
  }
}

/// 插件写的用途说明不决定授权范围。文件、目录与普通配置按清单的 access 分开。
private struct PluginFields: View {
  let manifest: ExtensionManifest
  @Binding var draft: PluginDraft
  let installed: ExtensionPlugin
  var previewing = false

  var body: some View {
    let paths = manifest.config.filter { manifest.scope(of: $0) != nil }
    let options = manifest.config.filter { manifest.scope(of: $0) == nil }
    VStack(alignment: .leading, spacing: 16) {
      if !manifest.permissions.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          Text(L10n.Settings.pluginPurpose).fontWeight(.medium)
          ForEach(manifest.permissions.indices, id: \.self) { index in
            Text(manifest.permissions[index]).foregroundStyle(Palette.muted)
          }
        }
      }
      if paths.isEmpty {
        Note(L10n.Settings.legacyPluginNote)
      } else {
        ForEach(paths) { field in
          if let scope = manifest.scope(of: field) { pathField(field, scope: scope) }
        }
      }
      ForEach(options) { field in
        VStack(alignment: .leading, spacing: 4) {
          if field.type == "boolean" {
            Toggle(field.label, isOn: Binding(get: { draft.values[field.key]?.bool ?? false },
                                              set: { draft.values[field.key] = .boolean($0) }))
          } else {
            Text(label(field)).fontWeight(.medium)
            TextField("", text: binding(field), prompt: Text(field.label))
              .accessibilityLabel(label(field)).textFieldStyle(.roundedBorder)
          }
          hint(field)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .fixedSize(horizontal: false, vertical: true)
  }

  private func pathField(_ field: ExtensionManifest.Field, scope: ExtensionManifest.ReadScope) -> some View {
    let directory = scope == .directory
    let oldScope = installed.manifest.scope(of: field)
    let saved = oldScope == nil ? "" : installed.values[field.key]?.text ?? ""
    let newScope = oldScope != scope
    let edited = draft.text(field) != saved
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        PhIcon(directory ? "folder" : "file", size: 16)
        Text(label(field)).fontWeight(.medium)
        if newScope {
          Text(L10n.text(zh: "新版新增", en: "New in this version")).font(.system(size: TextSize.caption))
        } else if edited, !previewing {
          Text(L10n.text(zh: "待保存", en: "Unsaved")).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
        }
        Spacer(minLength: 0)
        Text(directory ? L10n.text(zh: "只读，含子文件夹", en: "Read only, including subfolders")
                       : L10n.text(zh: "只读此文件", en: "Read only this file"))
          .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
      }
      if edited {
        Text(L10n.Settings.readPath(L10n.text(zh: "当前允许读取", en: "Currently allowed"), path: saved, includesSubfolders: oldScope == .directory))
          .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).textSelection(.enabled)
      }
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        TextField("", text: binding(field), prompt: Text(L10n.Settings.unspecified), axis: .vertical)
          .font(.system(size: TextSize.caption, design: .monospaced))
          .accessibilityLabel(label(field)).textFieldStyle(.roundedBorder)
        Button(L10n.Settings.choosePluginReadPath(directory: directory)) {
          PluginPathPicker.choose(directory: directory) { draft.set($0.path, for: field) }
        }.buttonStyle(.neutral)
          .accessibilityLabel(L10n.Settings.choosePluginReadPath(directory: directory, label: field.label))
      }
      hint(field)
    }
  }

  private func binding(_ field: ExtensionManifest.Field) -> Binding<String> {
    Binding(get: { draft.text(field) }, set: { draft.set($0, for: field) })
  }

  private func label(_ field: ExtensionManifest.Field) -> String {
    field.label + (field.required == true ? L10n.Settings.requiredSuffix : "")
  }

  @ViewBuilder private func hint(_ field: ExtensionManifest.Field) -> some View {
    if let description = field.description { Note(description).font(.system(size: TextSize.caption)) }
    if let issue = draft.issue(field), !draft.text(field).isEmpty || !previewing {
      SettingsMessage(text: issue).font(.system(size: TextSize.caption))
    }
  }
}

struct ExtensionDetailSettings: View {
  @Environment(ViewerStore.self) private var store
  let plugin: ExtensionPlugin
  @State private var draft: PluginDraft
  @State private var update = false
  @State private var uninstall = false
  @State private var showOrigin = false

  init(plugin: ExtensionPlugin) {
    self.plugin = plugin
    _draft = State(initialValue: PluginDraft(plugin.values))
  }

  var body: some View {
    let model = store.extensions
    let changed = draft != PluginDraft(plugin.values)
    let values = draft.submission(for: plugin.manifest)
    Section {
      PluginFields(manifest: plugin.manifest, draft: $draft, installed: plugin).disabled(model.busy)
      if changed {
        HStack {
          Spacer()
          Button(L10n.Settings.revertChanges) { draft = PluginDraft(plugin.values) }.buttonStyle(.neutral)
          Button(L10n.Settings.confirmScopeSave) {
            guard let values else { return }
            Task {
              let request = PluginRequest(action: "configure", id: plugin.id, values: values)
              if let saved = await model.send(request, store: store)?.plugin { draft = PluginDraft(saved.values) }
            }
          }.buttonStyle(.neutral).disabled(values == nil)
        }.disabled(model.busy)
      }
      if model.feedbackID == plugin.id, !update {
        if model.busy { DelayedProgress(label: L10n.Settings.processing) }
        else if let error = model.error { SettingsMessage(text: error) }
        else if !changed, let message = model.message { SettingsMessage(text: message, warning: false) }
      }
    } header: {
      Text(L10n.text(zh: "读取范围与配置", en: "Read access and settings"))
    } footer: {
      Note(L10n.text(zh: "插件只能读取获准的内容，不能联网、改写文件或启动其他程序。",
                     en: "Plugins can only read approved content and can’t go online, change files or launch other apps."))
        .font(.system(size: TextSize.caption))
    }
    Section {
      SettingsRow(L10n.Settings.version) {
        Text(plugin.manifest.version).foregroundStyle(Palette.muted)
        Button(L10n.Settings.checkPluginUpdate) { update = true }.disabled(model.busy || changed)
      }
      DisclosureGroup(L10n.Settings.pluginInfo, isExpanded: $showOrigin) {
        PluginOrigin(origin: plugin.origin, revision: plugin.revision)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4)
      }.disclosureGroupStyle(SettingsDisclosureStyle())
      HStack {
        Button(L10n.Settings.openSystemPrivacy) {
          if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy") { NSWorkspace.shared.open(url) }
        }.buttonStyle(.neutral)
        Spacer()
        Button(L10n.Settings.uninstall, role: .destructive) { uninstall = true }
          .buttonStyle(.borderless).foregroundStyle(Palette.attention).disabled(model.busy)
      }
    }
    .onChange(of: plugin) { _, next in draft = PluginDraft(next.values) }
    .onChange(of: store.capture.source(plugin.id)?.enabled) { model.message = nil }
    .onChange(of: store.capture.source(plugin.id)?.lastRun) { model.message = nil }
    .onDisappear { if model.feedbackID == plugin.id { model.message = nil } }
    .sheet(isPresented: $update) { ExtensionUpdateView(plugin: plugin).environment(store) }
    .confirmationDialog(L10n.Settings.uninstallQuestion(plugin.manifest.name), isPresented: $uninstall) {
      Button(L10n.Settings.uninstallKeepRecords) { remove(false) }
      if store.capture.canDeleteExtensionRecords {
        Button(L10n.Settings.uninstallDeleteRecords, role: .destructive) { remove(true) }
      }
      Button(L10n.Settings.cancel, role: .cancel) {}
    } message: {
      Text(store.capture.canDeleteExtensionRecords ? L10n.Settings.pluginDeleteNote : L10n.Settings.pluginDeletionNeedsLocalBackend)
    }
  }

  private func remove(_ records: Bool) {
    Task { _ = await store.extensions.send(PluginRequest(action: "uninstall", id: plugin.id, deleteRecords: records), store: store) }
  }
}
