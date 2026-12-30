import SwiftUI
import CollectorCore

struct ModelNamePicker: View {
  let models: [String]
  let current: String
  let select: (String) -> Void
  @State private var visible = false
  @State private var text = ""

  private var results: [String] {
    text.isEmpty ? models : models.filter { $0.localizedCaseInsensitiveContains(text) }
  }

  var body: some View {
    Button(L10n.Settings.chooseModel) { text = ""; visible = true }.fixedSize()
      .popover(isPresented: $visible, arrowEdge: .bottom) {
        VStack(spacing: 10) {
          TextField(L10n.text(zh: "搜索模型", en: "Search models"), text: $text).textFieldStyle(.roundedBorder)
            .onSubmit { if let model = results.first { select(model); visible = false } }
          if results.isEmpty {
            Text(L10n.text(zh: "没有匹配项，可在模型栏手动填写。", en: "No matches. Enter a name in the model field."))
              .foregroundStyle(Palette.muted)
          } else {
            ScrollView {
              LazyVStack(spacing: 2) {
                ForEach(results, id: \.self) { model in
                  Button {
                    select(model); visible = false
                  } label: {
                    HStack {
                      Text(verbatim: model).lineLimit(1).truncationMode(.middle)
                      Spacer()
                      if model == current { PhIcon("check", size: 14) }
                    }.contentShape(Rectangle()).padding(.horizontal, 8).frame(height: 30)
                  }.buttonStyle(.plain).help(model)
                }
              }
            }.frame(height: min(260, CGFloat(results.count * 32)))
          }
        }.padding(12).frame(width: 328)
      }
  }
}

/// Includes the API dialect and path, e.g. two tenants behind the same gateway are distinct.
struct ModelDestination: Hashable, Identifiable {
  let provider: String
  let address: String
  var id: Self { self }

  init?(_ c: ModelTierConfig) {
    self.init(c, includeLoopback: false)
  }

  init?(_ c: ModelTierConfig, includeLoopback: Bool) {
    guard ["openai-compatible", "anthropic"].contains(c.provider) else { return nil }
    let anthropic = c.provider == "anthropic"
    let raw = c.baseUrl ?? (anthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1")
    guard !raw.contains("\\"), !raw.contains("{"), !raw.contains("}"),
          !raw.contains(where: { $0.isWhitespace || $0.isNewline }),
          var url = URLComponents(string: raw), let scheme = url.scheme?.lowercased(),
          ["https", "http"].contains(scheme), let host = url.host?.lowercased(), !host.isEmpty,
          url.user == nil, url.password == nil, url.fragment == nil, url.query == nil else { return nil }
    url.scheme = scheme
    url.host = host
    if url.port == (scheme == "https" ? 443 : 80) { url.port = nil }
    var path = url.percentEncodedPath
    while path.hasSuffix("/") { path.removeLast() }
    let suffix = anthropic ? "/messages" : "/chat/completions"
    if path.hasSuffix(suffix) { path.removeLast(suffix.count) }
    url.percentEncodedPath = path
    guard let target = url.string, includeLoopback || !ModelSettingsView.isLoopback(target) else { return nil }
    provider = c.provider
    address = target
  }
}

extension ModelSettingsInfo {
  var needsModelFileRecovery: Bool { modelKeys != nil && revision == nil && configError != nil }

  func savedKey(_ c: ModelTierConfig) -> SavedKey? {
    guard let dest = ModelDestination(c) else { return nil }
    return modelKeys?.first { $0.provider == dest.provider && $0.baseUrl == dest.address }
  }

  func preset(_ c: ModelTierConfig) -> OpenAIPreset? {
    guard c.provider == "openai-compatible", let url = c.baseUrl else { return nil }
    return openaiPresets.first { $0.matches(url) }
  }

  func serviceName(_ c: ModelTierConfig) -> String {
    if let preset = preset(c) { return preset.name }
    if c.provider == "openai-compatible" {
      return c.baseUrl.flatMap { URL(string: $0)?.host } ?? "OpenAI"
    }
    if c.provider == "anthropic", let host = c.baseUrl.flatMap({ URL(string: $0)?.host }), host != "api.anthropic.com" { return host }
    return L10n.Settings.providerName(c.provider, fallback: providers.first { $0.id == c.provider }?.label ?? c.provider)
  }
}

// Local provider and tool artwork. See Resources/AIProviders/NOTICE for sources and licensing.
struct ServiceIcon: View {
  let id: String
  var size: CGFloat = 22
  var resources: URL? = ServiceIcon.defaultResources
  @Environment(\.colorScheme) private var colorScheme
  private static let files = ["dashscope": "qwen", "ark": "volcengine", "bigmodel": "zhipu",
    "siliconflow": "siliconcloud", "qianfan": "baiducloud", "claude-code": "claudecode",
    "claude-cli": "claudecode", "claude-desktop": "claude", "codex-cli": "codex", "qwen-code": "qwen",
    "kimi-cli": "kimi", "deepseek-harness": "deepseek"]
  private static let monochrome: Set<String> = ["anthropic", "kimi", "openrouter", "bigmodel", "ark",
    "siliconflow", "hunyuan", "qianfan", "stepfun", "mcp", "kimi-cli", "qoder",
    "opencode", "copilot-cli", "cursor", "droid", "t3-code"]
  private static let darkQwenBlue = Color(red: 0x73 / 255, green: 0x94 / 255, blue: 1.0)
  private static var images: [URL: NSImage] = [:]
  private static let defaultResources: URL? = {
    #if DEBUG
    if Bundle.main.bundleURL.pathExtension != "app" {
      return URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Resources")
    }
    #endif
    return Bundle.main.resourceURL
  }()

  private var icon: NSImage? {
    let file = Self.files[id] ?? id
    guard !file.isEmpty, file.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }) else { return nil }
    let ext = file == "doubaowork" ? "png" : "svg"
    guard let source = resources?.appendingPathComponent("AIProviders/\(file).\(ext)") else { return nil }
    if let cached = Self.images[source] { return cached }
    guard let image = NSImage(contentsOf: source) else { return nil }
    Self.images[source] = image
    return image
  }

  private var brightQwenInDark: Bool {
    colorScheme == .dark && (id == "dashscope" || id == "qwen" || id == "qwen-code")
  }

  var body: some View {
    Group {
      if let icon {
        let template = Self.monochrome.contains(id) || brightQwenInDark
        Image(nsImage: icon).renderingMode(template ? .template : .original).resizable().scaledToFit()
      } else { PhIcon("globe", size: size) }
    }
    .foregroundStyle(brightQwenInDark ? Self.darkQwenBlue : Palette.ink)
    .frame(width: size, height: size).accessibilityHidden(true)
  }
}

struct ModelService: Identifiable {
  enum Group: CaseIterable {
    case domestic, overseas, custom, account

    var title: String {
      switch self {
      case .domestic: return L10n.text(zh: "国内服务", en: "Mainland China")
      case .overseas: return L10n.text(zh: "海外服务", en: "International")
      case .custom: return L10n.Settings.custom
      case .account: return L10n.text(zh: "本机账号", en: "Local accounts")
      }
    }
  }
  let id: String
  let name: String
  let hint: String
  let group: Group
  var search: String = ""

  static func list(_ info: ModelSettingsInfo, remote: Bool) -> [Self] {
    let aliases = ["deepseek": "深度求索", "dashscope": "通义千问 qwen aliyun", "kimi": "月之暗面 moonshot",
                   "bigmodel": "glm zhipu", "ark": "doubao 字节 火山引擎", "minimax": "海螺",
                   "siliconflow": "硅基", "hunyuan": "tencent", "qianfan": "文心 ernie baidu"]
    let presets = info.openaiPresets.map { p in
      Self(id: p.id, name: p.name, hint: p.models["minute"] ?? "", group: p.id == "openrouter" ? .overseas : .domestic,
           search: ([p.label, p.labelEn, aliases[p.id] ?? ""] + p.recommended).joined(separator: " "))
    }
    let providers = info.availableProviders(remote: remote)
    return presets + ["anthropic", "openai-compatible", "claude-cli", "codex-cli"].compactMap { id in
      guard let p = providers.first(where: { $0.id == id }) else { return nil }
      if id == "openai-compatible" {
        return Self(id: id, name: L10n.text(zh: "OpenAI 兼容接口", en: "OpenAI-compatible"),
                    hint: L10n.text(zh: "填写模型和服务地址", en: "Enter a model and endpoint"), group: .custom, search: "代理 中转 proxy")
      }
      return Self(id: id, name: L10n.Settings.providerName(id, fallback: p.label),
                  hint: p.models?["minute"] ?? "", group: p.needsKey ? .overseas : .account, search: id == "anthropic" ? "claude" : "")
    }
  }

  func matches(_ query: String) -> Bool {
    [id, name, hint, search].joined(separator: " ").localizedCaseInsensitiveContains(query)
  }
}

struct ModelServicePicker: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.dismiss) private var dismiss
  let services: [ModelService]
  let current: String
  let select: (String) -> Void
  @State private var query = ""
  @State private var group: ModelService.Group = .domestic
  @FocusState private var searching: Bool

  private var matches: [ModelService] {
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return services.filter { text.isEmpty ? $0.group == group : $0.matches(text) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        Text(L10n.Settings.selectProvider).font(.system(size: TextSize.title, weight: .semibold))
        Spacer()
        Button(L10n.Settings.cancel) { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.neutral)
      }
      HStack(spacing: 8) {
        PhIcon("magnifying-glass", size: 16).foregroundStyle(Palette.muted)
        TextField(L10n.text(zh: "搜索服务商或模型", en: "Search providers or models"), text: $query)
          .textFieldStyle(.plain).focused($searching)
          .onSubmit { if let result = matches.first { select(result.id); dismiss() } }
      }.padding(10).card(Radius.control)
      Picker(L10n.Settings.provider, selection: $group) {
        ForEach(ModelService.Group.allCases.filter { g in services.contains { $0.group == g } }, id: \.self) { g in
          Text(g.title).tag(g)
        }
      }.labelsHidden().viewerSegments().onChange(of: group) { query = "" }
      if !query.isEmpty {
        Text(L10n.text(zh: "所有服务的搜索结果", en: "Results from all services")).foregroundStyle(Palette.muted)
      }
      if matches.isEmpty {
        Text(L10n.text(zh: "没有找到匹配的服务", en: "No matching providers")).foregroundStyle(Palette.muted)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        ScrollView {
          LazyVGrid(columns: [.init(.flexible(), spacing: 10), .init(.flexible())], spacing: 10) {
            ForEach(matches) { service in
              Button { select(service.id); dismiss() } label: {
                HStack(spacing: 12) {
                  ServiceIcon(id: service.id)
                  VStack(alignment: .leading, spacing: 4) {
                    Text(service.name).fontWeight(.medium)
                    if !service.hint.isEmpty {
                      Text(verbatim: service.hint).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
                    }
                  }.lineLimit(1)
                  Spacer(minLength: 0)
                  if current == service.id { PhIcon("check", size: 16).foregroundStyle(accent) }
                }.frame(height: 40).padding(.horizontal, 3)
              }
              .buttonStyle(SettingsRowButtonStyle()).card(Radius.control)
              .overlay(RoundedRectangle(cornerRadius: Radius.control).stroke(current == service.id ? accent : .clear))
              .accessibilityAddTraits(current == service.id ? .isSelected : [])
              .help(service.hint)
            }
          }.padding(1)
        }.frame(maxHeight: 344)
      }
    }
    .padding(24).frame(width: 592, height: 536, alignment: .top).background(Palette.paper)
    .onAppear { searching = true }
  }
}
