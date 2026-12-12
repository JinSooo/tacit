import AppKit
import CollectorCore
import SwiftUI
import UniformTypeIdentifiers

struct ScreenExclusionSettings: View {
  let app: AppDelegate
  @State private var rules: ScreenExclusions?
  @State private var site = ""
  @State private var message: String?

  var body: some View {
    Section {
      if let rules {
        ForEach(rules.active) { rule in
          HStack {
            Text(label(rule)).textSelection(.enabled)
            Spacer()
            Button(L10n.text(zh: "恢复记录", en: "Resume")) {
              save { $0.remove(rule) }
            }
          }
        }
        HStack {
          TextField(L10n.text(zh: "域名或网址", en: "Domain or URL"), text: $site)
            .onSubmit(addSite)
          Button(L10n.text(zh: "排除网站", en: "Exclude site")) { addSite() }.disabled(site.isEmpty)
          Button(L10n.text(zh: "选择应用…", en: "Choose app…")) { addApp() }
        }
      } else {
        SettingsMessage(text: L10n.text(zh: "排除列表无法读取，已暂停屏幕和网页记录。", en: "Screen and web recording is paused because exclusions couldn't be read."), warning: true)
      }
      if let message { SettingsMessage(text: message, warning: true) }
    } header: {
      Text(L10n.text(zh: "在这台 Mac 上排除", en: "Exclude on this Mac"))
    } footer: {
      Text(L10n.text(
        zh: "仅影响以后的屏幕和浏览记录，含子域名，保留旧记录和录音、微信、AI 会话等独立来源。",
        en: "Only future screen and browser activity is affected, including subdomains. Existing records remain. Audio, WeChat and AI sessions have separate controls."
      ))
    }
    .onAppear { rules = app.screenExclusions.snapshot }
  }

  private func label(_ rule: ScreenExclusions.Rule) -> String {
    guard rule.kind == .app, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: rule.value) else { return rule.value }
    return url.deletingPathExtension().lastPathComponent
  }

  private func addSite() {
    guard let host = ScreenExclusions.host(site) else {
      message = L10n.text(zh: "请输入域名或有效的网页地址。", en: "Enter a domain or valid web address.")
      return
    }
    if save({ try $0.add(.site, value: host) }) { site = "" }
  }

  private func addApp() {
    let panel = NSOpenPanel()
    panel.directoryURL = URL(fileURLWithPath: "/Applications")
    panel.allowedContentTypes = [.applicationBundle]
    panel.allowsMultipleSelection = false
    panel.begin { result in
      guard result == .OK else { return }
      guard let url = panel.url, let bundle = Bundle(url: url)?.bundleIdentifier else {
        message = L10n.text(zh: "无法识别这个应用。", en: "Couldn't identify this app.")
        return
      }
      save { try $0.add(.app, value: bundle) }
    }
  }

  @discardableResult private func save(_ change: (inout ScreenExclusions) throws -> Void) -> Bool {
    do {
      rules = try app.screenExclusions.update(change)
      app.closeSegment()
      message = nil
      return true
    } catch {
      message = L10n.text(zh: "排除列表未能保存，请检查磁盘。", en: "Couldn't save exclusions. Check the disk.")
      return false
    }
  }
}
