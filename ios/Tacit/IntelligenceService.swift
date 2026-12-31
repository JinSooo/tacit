import Foundation
import Darwin

enum IntelligenceTemplates {
  static func load(_ name: String) -> Data? {
    Bundle.main.url(forResource: name, withExtension: "json").flatMap { try? Data(contentsOf: $0) }
  }

  static func object(_ data: Data) throws -> [String: Any] {
    guard let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      throw IntelligenceIssue(.json)
    }
    return result
  }

  static func json(_ object: Any) throws -> String {
    try String(decoding: JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
  }
}

struct IntelligenceService: Codable, Equatable, CustomStringConvertible {
  let address: String
  let model: String
  let key: String
  var description: String { "IntelligenceService" }

  var endpoint: URL { get throws { try Self.endpoint(address) } }
  var identity: String { ((try? endpoint.absoluteString) ?? address) + "\n" + model }

  static func endpoint(_ value: String) throws -> URL {
    let address = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !address.contains("{"), !address.contains("}"),
          var parts = URLComponents(string: address), let scheme = parts.scheme?.lowercased(),
          let host = parts.host?.lowercased(), !host.isEmpty, !host.contains("%"),
          parts.port.map({ (1...65535).contains($0) }) ?? true
    else { throw IntelligenceIssue(.address) }
    guard parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil
    else { throw IntelligenceIssue(.components) }
    guard scheme == "https" || scheme == "http" else { throw IntelligenceIssue(.address) }
    guard scheme == "https" || local(host) else { throw IntelligenceIssue(.https) }
    parts.scheme = scheme
    parts.host = host
    let route = "/chat/completions"
    while parts.percentEncodedPath.hasSuffix("/") { parts.percentEncodedPath.removeLast() }
    if !parts.percentEncodedPath.hasSuffix(route) { parts.percentEncodedPath += route }
    guard let url = parts.url else { throw IntelligenceIssue(.address) }
    return url
  }

  private static func local(_ host: String) -> Bool {
    if host == "localhost" || host.hasSuffix(".local") { return true }
    var address = in_addr()
    if inet_pton(AF_INET, host, &address) == 1 {
      let ip = UInt32(bigEndian: address.s_addr)
      return ip >> 24 == 127 || ip >> 24 == 10 || ip >> 20 == 0xAC1 || ip >> 16 == 0xC0A8 || ip >> 16 == 0xA9FE
    }
    var address6 = in6_addr()
    guard inet_pton(AF_INET6, host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")), &address6) == 1 else { return false }
    return withUnsafeBytes(of: &address6) { octets in
      (octets[0] & 0xFE) == 0xFC || (octets[0] == 0xFE && (octets[1] & 0xC0) == 0x80)
        || (octets.prefix(15).allSatisfy { $0 == 0 } && octets[15] == 1)
    }
  }

  func reusesKey(at address: String) -> Bool {
    guard let saved = try? endpoint, let proposed = try? Self.endpoint(address) else { return false }
    return saved.scheme == proposed.scheme && saved.host == proposed.host
      && (saved.port ?? (saved.scheme == "https" ? 443 : 80)) == (proposed.port ?? (proposed.scheme == "https" ? 443 : 80))
      && URLComponents(url: saved, resolvingAgainstBaseURL: false)?.percentEncodedPath
        == URLComponents(url: proposed, resolvingAgainstBaseURL: false)?.percentEncodedPath
  }
}

struct IntelligencePreset: Identifiable {
  let id: String
  let name: String
  let englishName: String
  let address: String
  let models: [String]
  let workspace: String?
  let keyURL: String
  let supportsModels: Bool
  private let rules: [[String: Any]]

  static let choices: [Self] = {
    guard let data = IntelligenceTemplates.load("IntelligencePresets"),
          let catalog = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] else { return [] }
    return catalog.compactMap(Self.init)
  }()

  private init?(_ fields: [String: Any]) {
    guard let id = fields["id"] as? String, let name = fields["label"] as? String,
          let englishName = fields["label_en"] as? String, let address = fields["base_url"] as? String,
          let primary = (fields["models"] as? [String: String])?["minute"],
          let keyURL = fields["key_url"] as? String else { return nil }
    self.id = id
    self.name = name
    self.englishName = englishName
    self.address = address
    self.keyURL = keyURL
    supportsModels = fields["supports_models"] as? Bool ?? false
    models = [primary] + (fields["alternate_models"] as? [String] ?? [])
    workspace = fields["workspace_placeholder"] as? String
    rules = fields["request_rules"] as? [[String: Any]] ?? []
  }

  func address(workspace entry: String) -> String {
    guard let workspace, entry.range(of: #"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$"#, options: .regularExpression) != nil else {
      return address
    }
    return address.replacingOccurrences(of: workspace, with: entry.lowercased())
  }

  func workspaceID(_ url: URL) -> String? {
    guard workspace != nil, let host = url.host,
          let templateHost = (try? IntelligenceService.endpoint(address(workspace: "workspace")))?.host else { return nil }
    let suffix = String(templateHost.dropFirst("workspace".count))
    guard host.hasSuffix(suffix) else { return nil }
    let entry = String(host.dropLast(suffix.count))
    return entry.range(of: #"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"#, options: .regularExpression) == nil ? nil : entry
  }

  func matches(_ url: URL) -> Bool {
    guard let template = try? IntelligenceService.endpoint(address(workspace: workspaceID(url) ?? "")) else { return false }
    return url.scheme == "https" && (url.port ?? 443) == 443 && url.host == template.host && url.path == template.path
  }

  func apply(model: String, to body: inout [String: Any]) {
    guard let rule = rules.first(where: {
      guard let pattern = $0["model_pattern"] as? String else { return false }
      return model.range(of: "\\A(?:\(pattern))\\z", options: [.regularExpression, .caseInsensitive]) != nil
    }) else { return }
    for field in rule["omit"] as? [String] ?? [] { body.removeValue(forKey: field) }
    if rule["omit_response_format"] as? Bool == true { body.removeValue(forKey: "response_format") }
    body.merge(rule["parameters"] as? [String: Any] ?? [:]) { _, new in new }
  }
}

struct IntelligenceIssue: Error, Codable, Equatable {
  enum Kind: String, Codable {
    case address, components, https, config, auth, quota, rejected, timeout, network, rate, server,
         json, format, truncated, refused, changed, storage
  }

  let kind: Kind
  let retryAfter: TimeInterval
  init(_ kind: Kind, retryAfter: TimeInterval = 0) {
    self.kind = kind
    self.retryAfter = retryAfter
  }

  var blocksService: Bool { [.address, .components, .https, .config, .auth, .quota, .rejected, .rate].contains(kind) || retryAfter > 0 }
  var retryableFormat: Bool { [.json, .format, .truncated].contains(kind) }

  var message: String {
    switch kind {
    case .address: words("请检查服务地址。", "Check the service address.")
    case .components: words("服务地址不能包含账号、密码、查询参数或片段。", "Remove credentials, query parameters and fragments from the service address.")
    case .https: words("公网服务地址须使用 HTTPS。", "Public service addresses require HTTPS.")
    case .config: words("请填写服务地址和模型名。", "Enter the service address and model name.")
    case .auth: words("服务无法验证 API 密钥。", "The service could not verify the API key.")
    case .quota: words("服务额度不足。", "The service has insufficient quota.")
    case .rejected: words("服务拒绝了请求，请检查模型名和地址。", "The service rejected the request. Check the model name and address.")
    case .timeout: words("服务响应超时。", "The service timed out.")
    case .network: words("连不上服务，请检查网络和地址。", "Couldn’t reach the service. Check the network and address.")
    case .rate: words("请求太频繁，稍后继续。", "Too many requests. Try again later.")
    case .server: words("服务暂时不可用。", "The service is temporarily unavailable.")
    case .json, .format, .truncated: words("服务返回的内容无法读取。", "The service returned an unreadable response.")
    case .refused: words("服务未能处理这段内容。", "The service could not process this content.")
    case .changed: words("原文或设置已变化，请重试。", "The original text or settings changed. Try again.")
    case .storage: words("无法读取或保存手机对话总结设置。", "Couldn’t read or save phone summary settings.")
    }
  }
}

private final class IntelligenceNoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

struct IntelligenceClient {
  struct Reply {
    let status: Int
    let data: Data
    var retryAfter: String? = nil
  }
  typealias Transport = (URLRequest) async throws -> Reply
  let service: IntelligenceService
  let transport: Transport

  init(service: IntelligenceService, transport: @escaping Transport = Self.send) {
    self.service = service
    self.transport = transport
  }

  static func send(_ request: URLRequest) async throws -> Reply {
    let options = URLSessionConfiguration.ephemeral
    options.httpCookieStorage = nil
    options.httpShouldSetCookies = false
    options.urlCache = nil
    options.urlCredentialStorage = nil
    options.timeoutIntervalForResource = request.timeoutInterval
    let session = URLSession(configuration: options, delegate: IntelligenceNoRedirect(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    do {
      let (bytes, response) = try await session.bytes(for: request)
      guard let http = response as? HTTPURLResponse else { throw IntelligenceIssue(.network) }
      let after = http.value(forHTTPHeaderField: "Retry-After")
      guard http.statusCode != 529 else { return Reply(status: 529, data: Data(), retryAfter: after) }
      guard http.expectedContentLength <= 1_048_576 else { throw IntelligenceIssue(.format) }
      var body = Data()
      for try await byte in bytes {
        guard body.count < 1_048_576 else { throw IntelligenceIssue(.format) }
        body.append(byte)
      }
      return Reply(status: http.statusCode, data: body, retryAfter: after)
    } catch {
      try Task.checkCancellation()
      if let issue = error as? IntelligenceIssue { throw issue }
      throw IntelligenceIssue((error as? URLError)?.code == .timedOut ? .timeout : .network)
    }
  }

  func request(method: String = "POST", url: URL, timeout: TimeInterval) -> URLRequest {
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
    request.httpMethod = method
    request.httpShouldHandleCookies = false
    if !service.key.isEmpty { request.setValue("Bearer " + service.key, forHTTPHeaderField: "Authorization") }
    return request
  }

  func chat(system: String, prompt: String, timeout: TimeInterval) async throws -> String {
    try Task.checkCancellation()
    guard !service.model.intelligenceTrimmed.isEmpty else { throw IntelligenceIssue(.config) }
    let endpoint = try service.endpoint
    let content = RecordRedaction.string(prompt).text
    var payload: [String: Any] = [
      "model": service.model,
      "messages": [["role": "system", "content": system], ["role": "user", "content": content]]
    ]
    IntelligencePreset.choices.first { $0.matches(endpoint) }?.apply(model: service.model, to: &payload)
    var request = request(url: endpoint, timeout: timeout)
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: payload)
    let response = try await transport(request)
    try Task.checkCancellation()
    return try Self.content(response)
  }

  func test() async throws {
    // JSON mode also applies to the connection probe. Give it a valid, content-free example.
    let answer = try await chat(system: #"Reply with only this JSON object: {"ok":true}"#, prompt: "Connection test.", timeout: 45)
    guard !answer.intelligenceTrimmed.isEmpty else { throw IntelligenceIssue(.format) }
  }

  func availableModels(preset: IntelligencePreset) async throws -> [String] {
    let endpoint = try service.endpoint
    guard preset.supportsModels, preset.matches(endpoint), !service.key.isEmpty else { return [] }
    let url = endpoint.deletingLastPathComponent().deletingLastPathComponent().appending(path: "models")
    let response = try await transport(request(method: "GET", url: url, timeout: 5))
    guard (200..<300).contains(response.status),
          let entries = try IntelligenceTemplates.object(response.data)["data"] as? [[String: Any]] else { return [] }
    return Set(entries.compactMap { $0["id"] as? String }.filter {
      !$0.intelligenceTrimmed.isEmpty && $0.count <= 200 && $0.rangeOfCharacter(from: .controlCharacters) == nil
    }).sorted()
  }

  static func content(_ response: Reply, now: Date = Date()) throws -> String {
    if response.status == 529 { throw IntelligenceIssue(.server, retryAfter: overloadDelay(response.retryAfter, now: now)) }
    let json = try? IntelligenceTemplates.object(response.data)
    let error = json?["error"] as? [String: Any]
    let code = (json?["base_resp"] as? [String: Any])?["status_code"] as? Int ?? 0
    let choice = (json?["choices"] as? [[String: Any]])?.first
    let finish = choice?["finish_reason"] as? String
    if [1026, 1027].contains(code) || error?["code"] as? String == "content_filter"
      || (error?["message"] as? String)?.contains("new_sensitive") == true || finish == "content_filter" {
      throw IntelligenceIssue(.refused)
    }
    switch response.status {
    case 200: break
    case 401, 403: throw IntelligenceIssue(.auth)
    case 402: throw IntelligenceIssue(.quota)
    case 408: throw IntelligenceIssue(.timeout)
    case 429:
      let codes = [error?["code"] as? String, error?["type"] as? String]
      let quota = codes.contains { $0.map(["insufficient_quota", "insufficient_balance", "quota_exceeded"].contains) ?? false }
      throw IntelligenceIssue(quota ? .quota : .rate, retryAfter: quota ? 0 : 1800)
    case 500...599: throw IntelligenceIssue(.server)
    default: throw IntelligenceIssue(.rejected)
    }
    guard let json else { throw IntelligenceIssue(.json) }
    if json["error"] != nil || code != 0 {
      throw IntelligenceIssue([1004, 2049].contains(code) ? .auth : (code == 1008 ? .quota : .rejected))
    }
    if finish == "length" { throw IntelligenceIssue(.truncated) }
    guard finish == "stop", let text = (choice?["message"] as? [String: Any])?["content"] as? String else {
      throw IntelligenceIssue(.format)
    }
    return text
  }

  static func overloadDelay(_ value: String?, now: Date) -> TimeInterval {
    let value = value?.intelligenceTrimmed ?? ""
    let delay: TimeInterval
    if !value.isEmpty && value.utf8.allSatisfy({ (48...57).contains($0) }) {
      delay = Double(value) ?? 21_600
    } else {
      let parser = DateFormatter()
      parser.locale = Locale(identifier: "en_US_POSIX")
      parser.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
      delay = parser.date(from: value)?.timeIntervalSince(now) ?? 0
    }
    return min(21_600, max(900, delay))
  }

  static func object(_ content: String) throws -> [String: Any] {
    let clean = content.replacingOccurrences(of: #"^\s*<think>[\s\S]*?</think>\s*"#, with: "", options: .regularExpression)
    guard let first = clean.firstIndex(of: "{"), let last = clean.lastIndex(of: "}"), first < last else {
      throw IntelligenceIssue(.json)
    }
    return try IntelligenceTemplates.object(Data(clean[first...last].utf8))
  }
}

extension String {
  var intelligenceTrimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
