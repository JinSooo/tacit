import Foundation
import CollectorCore
import Testing
@testable import Collector

func modelInfo() throws -> ModelSettingsInfo {
  try HubJSON.decoder().decode(ModelSettingsInfo.self, from: modelFixture())
}

func modelFixture() throws -> Data {
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("packages/model-settings/openai-presets.json")
  let presets = try JSONSerialization.jsonObject(with: Data(contentsOf: file))
  let api = "openai-compatible", address = "https://api.deepseek.com"
  let tier = ["provider": api, "base_url": address, "model": "deepseek-flash"]
  let object: [String: Any] = [
    "openai_presets": presets, "revision": "fixture-v1", "tiers": ["minute": tier, "hour": tier, "day": tier], "tier_info": [
      "minute": ["label": "实时整理", "description": "整理近期记录和单场对话。"],
      "hour": ["label": "每小时汇总", "description": "更新事项和项目进展。"],
      "day": ["label": "每日时间线", "description": "写当天概述和时间线。"]
    ],
    "keys": [api: false], "model_keys": [["provider": api, "base_url": address, "set": true, "slot": "fictional"]],
    "providers": [api, "anthropic", "claude-cli", "codex-cli"].map {
      ["id": $0, "needs_key": !$0.hasSuffix("-cli"), "label": $0, "base_url": !$0.hasSuffix("-cli")] as [String: Any]
    }
  ]
  return try JSONSerialization.data(withJSONObject: object)
}

@Test func modelChoicesGroupDomesticServicesAndFindAliasesAcrossTabs() throws {
  let info = try modelInfo()
  let choices = ModelService.list(info, remote: false)
  #expect(choices.filter { $0.group == .domestic }.map(\.id) ==
          ["deepseek", "dashscope", "kimi", "bigmodel", "ark", "minimax", "siliconflow", "hunyuan", "qianfan", "stepfun"])
  #expect(choices.filter { $0.group == .overseas }.map(\.id) == ["openrouter", "anthropic"])
  #expect(choices.filter { $0.matches("通义千问") }.first?.id == "dashscope")
  #expect(choices.filter { $0.matches("豆包") }.first?.id == "ark")
  #expect(choices.contains { $0.matches("GLM") && $0.id == "bigmodel" })
  #expect(ModelService.list(info, remote: true).allSatisfy { $0.group != .account })
}

@Test func savedKeysNeverFollowAModelToAnotherService() throws {
  let info = try modelInfo()
  var tier = try #require(info.tiers["minute"])
  tier.baseUrl = "https://API.DEEPSEEK.COM:443/chat/completions/"
  #expect(info.serviceName(tier) == "DeepSeek")
  #expect(info.savedKey(tier)?.set == true)
  for changed in ["https://api.moonshot.cn/v1", "https://api.deepseek.com:8443", "https://api.deepseek.com/custom",
                  "http://api.deepseek.com", "https://api.deepseek.com@other.invalid", "https://api.deepseek.com/?x"] {
    tier.baseUrl = changed
    #expect(info.savedKey(tier) == nil)
  }
  tier.baseUrl = "https://api.deepseek.com"
  tier.provider = "anthropic"
  #expect(info.savedKey(tier) == nil)
}

@MainActor @Test func selectingTheSameServiceForAllTasksDoesNotRestoreThreeDifferentEndpoints() throws {
  let info = try modelInfo()
  let scope = ModelSettingsView.tiers
  let aliyun = try #require(info.openaiPresets.first { $0.id == "dashscope" })
  for id in ["openai-compatible", "dashscope", "anthropic"] {
    let saved = Dictionary(uniqueKeysWithValues: scope.map { task in
      let url = id == "dashscope" ? aliyun.address(workspaceID: task) : "https://\(task).invalid/v1"
      let tier = ModelTierConfig(provider: id == "anthropic" ? id : "openai-compatible", model: "demo", baseUrl: url)
      return (task, tier)
    })
    #expect(ModelSettingsView.sharedService(in: saved, scope: scope, info: info).isEmpty)
    let unified = ModelSettingsView.serviceDefaults(id, scope: scope, saved: saved, info: info)
    #expect(ModelSettingsView.sharedService(in: unified, scope: scope, info: info) == id)
    #expect(unified.values.allSatisfy { $0.baseUrl == (id == "dashscope" ? aliyun.baseUrl : nil) })
    let one = ModelSettingsView.serviceDefaults(id, scope: ["hour"], saved: saved, info: info)
    #expect(one.count == 1 && one["hour"] == saved["hour"])
  }
}

@Test func unboundKeysRequireAttentionAndBrokenFilesCannotStartSetup() throws {
  #expect(ModelErrorText.needsUser("key_unbound"))
  #expect(ModelErrorText.plain("key_unbound", lang: .zh).contains("服务地址"))
  #expect(ModelErrorText.plain("key_unbound", lang: .en).contains("Settings"))
  let raw = try JSONSerialization.jsonObject(with: modelFixture())
  var fixture = try #require(raw as? [String: Any])
  fixture["config_error"] = "synthetic"
  fixture["tiers"] = NSNull()
  func decode() throws -> ModelSettingsInfo {
    try HubJSON.decoder().decode(ModelSettingsInfo.self, from: JSONSerialization.data(withJSONObject: fixture))
  }
  #expect(try !decode().needsModelFileRecovery) // First setup on an empty server.
  fixture["revision"] = NSNull()
  #expect(try decode().needsModelFileRecovery)
}

@Test func clientImportLinksCarryOnlyTheBundledRuntimeAndFixedArguments() throws {
  let app = URL(fileURLWithPath: "/Applications/Test Folder/Tacit.app")
  let entry = AgentMCPConfig(command: app.path + "/Contents/Helpers/Tacit",
                             args: ["--config=/dev/null", "--no-env-file", app.path + "/Contents/Resources/runtime/hub/src/cli.ts", "mcp", "--tool", "mcp"])
  for installer in AgentInstaller.allCases {
    let url = try #require(installer.link(entry, bundle: app))
    let component = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
    var data: Data
    switch installer {
    case .trae:
      #expect(url.absoluteString.hasPrefix("trae-cn://trae.ai-ide/mcp-import?type=stdio&name=tacit&config="))
      let value = try #require(component.queryItems?.first { $0.name == "config" }?.value)
      data = try #require(Data(base64Encoded: value))
    case .vscode:
      #expect(url.absoluteString.hasPrefix("vscode:mcp/install?%7B"))
      data = try #require(component.query?.data(using: .utf8))
    }
    let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(object.keys.sorted() == (installer == .trae ? ["args", "command"] : ["args", "command", "name"]))
    #expect(object["command"] as? String == entry.command)
    #expect(object["args"] as? [String] == entry.args)
    #expect(installer.link(.init(command: "/tmp/untrusted", args: entry.args), bundle: app) == nil)
    #expect(installer.link(.init(command: entry.command, args: entry.args + ["extra"]), bundle: app) == nil)
    // Without the start options the client would run code from whatever project it opens.
    #expect(installer.link(.init(command: entry.command, args: Array(entry.args.dropFirst(2))), bundle: app) == nil)
  }
}

@MainActor @Test(.timeLimit(.minutes(1))) func openRouterGrantBindsToOneLocalCallbackAndNeverSendsVerifierToBrowser() async throws {
  let grant = OpenRouterAuthorization.Grant()
  let sample = "GET \(grant.path)?state=\(grant.state)&code=synthetic HTTP/1.1\r\nHost: localhost:81\r\n\r\n"
  #expect(grant.code(sample, port: 81) == "synthetic")
  #expect(grant.code(sample.replacingOccurrences(of: "localhost", with: "LocalHost"), port: 81) == "synthetic")
  #expect(grant.code(sample.replacingOccurrences(of: "state=\(grant.state)&", with: ""), port: 81) == nil)
  for wrong in [sample.replacingOccurrences(of: grant.state, with: "wrong"), sample.replacingOccurrences(of: grant.path, with: "/wrong"),
                sample.replacingOccurrences(of: "localhost", with: "something.invalid"),
                sample.replacingOccurrences(of: "synthetic", with: "test&code=duplicate")] {
    #expect(grant.code(wrong, port: 81) == nil)
  }
  let callback = try OpenRouterAuthorization.Callback(grant: grant)
  // Both listeners and the simulated browser share the main actor with layout tests.
  // Bound the test as a whole and wait for the final HTTP response too.
  var browser: Task<Void, Never>?
  defer { browser?.cancel() }
  let result = try await callback.wait { authorization in
    #expect(authorization.host == "openrouter.ai")
    #expect(!authorization.absoluteString.contains(grant.verifier))
    let query = URLComponents(url: authorization, resolvingAgainstBaseURL: false)?.queryItems
    guard let callback = query?.first(where: { $0.name == "callback_url" })?.value,
          let state = query?.first(where: { $0.name == "state" })?.value,
          let url = URL(string: callback + "?code=synthetic&state=" + state), url.host == "localhost" else { return false }
    browser = Task {
      let session = URLSession(configuration: .ephemeral)
      defer { session.invalidateAndCancel() }
      do {
        // Contact each address explicitly. Numeric Host headers must fail, without
        // consuming the valid localhost grant that follows.
        for host in ["[::1]", "127.0.0.1"] {
          let probe = try #require(URL(string: url.absoluteString.replacingOccurrences(of: "localhost", with: host)))
          let (body, reply) = try await session.data(from: probe)
          #expect((reply as? HTTPURLResponse)?.statusCode == 400)
          #expect(!String(decoding: body, as: UTF8.self).contains("synthetic"))
        }
        let (body, reply) = try await session.data(from: url)
        #expect((reply as? HTTPURLResponse)?.statusCode == 200)
        #expect(!String(decoding: body, as: UTF8.self).contains("synthetic"))
      } catch { Issue.record("Loopback callback failed: \(error)") }
    }
    return true
  }
  await browser?.value
  #expect(result == "synthetic")
}

@MainActor @Test func desktopVisionUsesTheSharedEditorWithoutAddingARemoteTask() throws {
  var fixture = try #require(JSONSerialization.jsonObject(with: modelFixture()) as? [String: Any])
  var tasks = try #require(fixture["tier_info"] as? [String: Any])
  tasks["vision"] = ["label": "图片理解", "description": "识别窗口截图"]
  fixture["tier_info"] = tasks
  let info = try HubJSON.decoder().decode(ModelSettingsInfo.self, from: JSONSerialization.data(withJSONObject: fixture))
  let scope = info.tasks(remote: false)
  #expect(scope == ["minute", "hour", "day", "vision"])
  #expect(info.tasks(remote: true) == ["minute", "hour", "day"])
  let shared = info.editorModels(remote: false, root: nil)
  #expect(shared["vision"] == shared["minute"])
  let separate = ModelSettingsView.serviceDefaults("minimax", scope: ["vision"], saved: shared, info: info)
  #expect(separate.count == 1)
  let preset = try #require(info.openaiPresets.first { $0.id == "minimax" })
  #expect(separate["vision"]?.baseUrl == preset.baseUrl)
  #expect(separate["vision"]?.model == preset.models["minute"])
  let mixed = shared.merging(separate) { _, new in new }
  #expect(ModelSettingsView.sharedService(in: mixed, scope: scope, info: info).isEmpty)
  #expect(mixed["day"] == shared["day"])
}
