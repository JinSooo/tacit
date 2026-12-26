import Foundation
import Network

// These entries follow packages/model-settings/transcription-presets.json.
enum CloudSpeechProvider: String, CaseIterable, Codable, Sendable {
  case dashscope, siliconflow
  case compatible = "openai-compatible"

  var label: String {
    switch self {
    case .dashscope: return words("阿里百炼", "Alibaba Cloud Model Studio")
    case .siliconflow: return words("硅基流动", "SiliconFlow")
    case .compatible: return words("OpenAI 兼容", "OpenAI-compatible")
    }
  }

  var limits: (seconds: Int, bytes: Int) {
    switch self {
    case .dashscope: return (180, 10_485_760)
    case .siliconflow: return (3_600, 52_428_800)
    case .compatible: return (600, 26_214_400)
    }
  }

  var keyURL: URL? {
    switch self {
    case .dashscope: return URL(string: "https://bailian.console.aliyun.com/model/settings/api-key")
    case .siliconflow: return URL(string: "https://cloud.siliconflow.cn/account/ak")
    case .compatible: return nil
    }
  }
}

struct CloudSpeechService: Codable, Equatable, Sendable {
  var provider: CloudSpeechProvider = .dashscope
  var workspace = ""
  var base = ""
  var model = ""

  var endpoint: URL? {
    let base: String
    switch provider {
    case .dashscope:
      let workspace = workspace.trimmingCharacters(in: .whitespacesAndNewlines)
      guard workspace.range(of: #"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$"#,
                            options: .regularExpression) != nil,
            !Self.hasControl(workspace) else { return nil }
      base = "https://\(workspace).cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
    case .siliconflow:
      base = "https://api.siliconflow.cn/v1"
    case .compatible:
      base = self.base.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard !Self.hasControl(base), !base.contains("\\"),
          var url = URLComponents(string: base), let host = url.host?.lowercased(), !host.isEmpty,
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          url.port.map({ (1...65535).contains($0) }) != false,
          let scheme = url.scheme?.lowercased(), scheme == "https" || (scheme == "http" && Self.local(host)) else {
      return nil
    }
    url.scheme = scheme
    url.host = host
    if (scheme == "https" && url.port == 443) || (scheme == "http" && url.port == 80) {
      url.port = nil
    }
    var path = url.percentEncodedPath
    while path.last == "/" { path.removeLast() }
    url.percentEncodedPath = path + (provider == .dashscope ? "/chat/completions" : "/audio/transcriptions")
    return url.url
  }

  var modelName: String? {
    switch provider {
    case .dashscope: return "qwen3-asr-flash"
    case .siliconflow: return "FunAudioLLM/SenseVoiceSmall"
    case .compatible:
      let model = model.trimmingCharacters(in: .whitespacesAndNewlines)
      return model.isEmpty || Self.hasControl(model) ? nil : model
    }
  }

  func sameAddress(as other: Self) -> Bool {
    guard provider == other.provider, let endpoint else { return false }
    return endpoint.absoluteString == other.endpoint?.absoluteString
  }

  static func normalizedKey(_ input: String) -> String? {
    let key = input.trimmingCharacters(in: .whitespacesAndNewlines)
    return !key.isEmpty && !hasControl(key) ? key : nil
  }

  private static func hasControl(_ value: String) -> Bool {
    value.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
  }

  private static func local(_ host: String) -> Bool {
    if host == "localhost" || host.hasSuffix(".local") { return true }
    if let ip = IPv4Address(host) {
      let octets = Array(ip.rawValue)
      return ip.isLoopback || ip.isLinkLocal || octets[0] == 10 ||
        (octets[0] == 172 && (16...31).contains(octets[1])) ||
        (octets[0] == 192 && octets[1] == 168)
    }
    let literal = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    guard let ip = IPv6Address(literal) else { return false }
    return ip.isLoopback || ip.isLinkLocal || (ip.rawValue.first ?? 0) & 0xfe == 0xfc
  }
}

struct CloudSpeechTarget: Sendable, CustomStringConvertible {
  let url: URL
  let model: String
  let provider: CloudSpeechProvider
  fileprivate let key: String

  init?(service: CloudSpeechService, key: String) {
    guard let url = service.endpoint, let model = service.modelName,
          let key = CloudSpeechService.normalizedKey(key) else { return nil }
    self.url = url
    self.model = model
    provider = service.provider
    self.key = key
  }

  var description: String { "CloudSpeechTarget" }
}

enum CloudSpeechFailure: Error, Equatable {
  case configuration, authorization, busy, network, server, response, tooLong, noSpeech

  var message: String {
    switch self {
    case .configuration: return words("检查服务地址、模型和 API 密钥。", "Check the service address, model, and API key.")
    case .authorization: return words("服务未接受这个 API 密钥。", "The service rejected the API key.")
    case .busy: return words("服务请求过多，请稍后重试。", "The service is busy. Try again later.")
    case .network: return words("连不上转写服务，请检查网络。", "Check your connection to the transcription service.")
    case .server: return words("转写服务暂不可用，请稍后重试。", "The transcription service is unavailable. Try again later.")
    case .response: return words("服务返回了无法读取的结果。", "The service returned an unreadable result.")
    case .tooLong: return words("这段原声超过了服务的大小限制。", "This clip exceeds the service’s audio limit.")
    case .noSpeech: return words("转写没有返回文字。", "No transcript was returned.")
    }
  }
}

struct CloudSpeechClient: Sendable {
  typealias Transport = @Sendable (URLRequest) async throws -> (status: Int, body: Data)
  private let transport: Transport
  private static let maxResponseBytes = 1_048_576
  private static let providerTags = #"<\|[^<>]*\|>"#

  init(transport: @escaping Transport) {
    self.transport = transport
  }

  static let live = CloudSpeechClient { request in
    let (bytes, response) = try await session.bytes(for: request, delegate: NoRedirect())
    guard let status = (response as? HTTPURLResponse)?.statusCode else { throw CloudSpeechFailure.response }
    guard (200...299).contains(status) else { return (status, Data()) }
    guard response.expectedContentLength <= maxResponseBytes else { throw CloudSpeechFailure.response }
    var body = Data()
    for try await byte in bytes {
      guard body.count < maxResponseBytes else { throw CloudSpeechFailure.response }
      body.append(byte)
    }
    return (status, body)
  }

  private static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.timeoutIntervalForRequest = 30
    configuration.timeoutIntervalForResource = 30
    configuration.waitsForConnectivity = false
    return URLSession(configuration: configuration)
  }()

  func test(_ target: CloudSpeechTarget) async throws {
    // Only a second of silence is sent by a connection test.
    _ = try await recognize(PCM(Array(repeating: 0, count: PCM.rate)), using: target)
  }

  func recognize(_ audio: PCM, using target: CloudSpeechTarget,
                 authorize: @Sendable () async throws -> Void = {}) async throws -> String {
    let request = try Self.request(audio, target: target)
    try await authorize()
    try Task.checkCancellation()
    let reply: (status: Int, body: Data)
    do {
      reply = try await transport(request)
    } catch let error as CloudSpeechFailure {
      throw error
    } catch {
      try Task.checkCancellation()
      throw CloudSpeechFailure.network
    }
    try Task.checkCancellation()
    switch reply.status {
    case 200...299: break
    case 401, 403: throw CloudSpeechFailure.authorization
    case 429: throw CloudSpeechFailure.busy
    case 500...599: throw CloudSpeechFailure.server
    default: throw CloudSpeechFailure.response
    }
    guard reply.body.count <= Self.maxResponseBytes,
          let object = try? JSONDecoder().decode(Reply.self, from: reply.body),
          let text = target.provider == .dashscope ? object.choices?.first?.message.content : object.text else {
      throw CloudSpeechFailure.response
    }
    let value = text.replacingOccurrences(of: Self.providerTags, with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    // The backup must hold the whole line, and the 200k-character wire body
    // also contains a timestamp and speaker label. Never save a partial reply.
    guard value.utf8.count <= SpokenLine.textByteLimit, value.unicodeScalars.count <= 200_000 - 64,
          try JSONEncoder().encode(value).count < 650_000 else { throw CloudSpeechFailure.response }
    return value
  }

  private struct Reply: Decodable {
    struct Choice: Decodable {
      struct Message: Decodable { let content: String }
      let message: Message
    }
    let text: String?
    let choices: [Choice]?
  }

  private static func request(_ audio: PCM, target: CloudSpeechTarget) throws -> URLRequest {
    let limits = target.provider.limits
    guard audio.count > 0, audio.bytes.count.isMultiple(of: 2),
          audio.count <= limits.seconds * PCM.rate, audio.bytes.count <= limits.bytes - 44 else {
      throw CloudSpeechFailure.tooLong
    }
    let wav = wavData(audio)
    var request = URLRequest(url: target.url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    request.httpMethod = "POST"
    request.setValue("Bearer \(target.key)", forHTTPHeaderField: "Authorization")
    if target.provider == .dashscope {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: [
        "model": target.model, "stream": false,
        "messages": [["role": "user", "content": [
          ["type": "input_audio", "input_audio": ["data": "data:audio/wav;base64," + wav.base64EncodedString()]]
        ]]],
        "asr_options": ["enable_itn": false]
      ])
    } else {
      let boundary = UUID().uuidString
      request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
      var payload = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n\(target.model)\r\n".utf8)
      payload.append(contentsOf: "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\n".utf8)
      payload.append(contentsOf: "Content-Type: audio/wav\r\n\r\n".utf8)
      payload.append(wav)
      payload.append(contentsOf: "\r\n--\(boundary)--\r\n".utf8)
      request.httpBody = payload
    }
    return request
  }

  private static func wavData(_ audio: PCM) -> Data {
    // PCM already contains little-endian 16-bit mono samples on iOS.
    let size = UInt32(audio.bytes.count)
    var wav = Data("RIFF".utf8)
    func append<T: FixedWidthInteger>(_ value: T) {
      var littleEndian = value.littleEndian
      withUnsafeBytes(of: &littleEndian) { wav.append(contentsOf: $0) }
    }
    append(size + 36)
    wav.append(contentsOf: "WAVEfmt ".utf8)
    append(UInt32(16))
    append(UInt16(1))
    append(UInt16(1))
    append(UInt32(PCM.rate))
    append(UInt32(PCM.rate * 2))
    append(UInt16(2))
    append(UInt16(16))
    wav.append(contentsOf: "data".utf8)
    append(size)
    wav.append(audio.bytes)
    return wav
  }

  private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
      completionHandler(nil)
    }
  }
}
