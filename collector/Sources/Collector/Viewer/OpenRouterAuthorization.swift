import AppKit
import CollectorCore
import CryptoKit
import Network

/// https://openrouter.ai/docs/guides/overview/auth/oauth
/// Only the challenge leaves the app before the callback. The verifier and grant never go to the hub.
enum OpenRouterAuthorization {
  static let endpoint = "https://openrouter.ai/api/v1"
  enum Failure: Error { case unavailable, rejected, timeout }

  struct Grant {
    let verifier: String
    let state = UUID().uuidString
    let path = "/tacit/\(UUID().uuidString)"

    init() {
      verifier = SymmetricKey(size: .bits256).withUnsafeBytes { Self.base64URL(Data($0)) }
    }

    static func base64URL(_ bytes: Data) -> String {
      bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    func authorizationURL(_ port: UInt16) -> URL? {
      let proof = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
      var url = URLComponents(string: "https://openrouter.ai/auth")
      url?.queryItems = [
        .init(name: "callback_url", value: "http://localhost:\(port)\(path)"),
        // OpenRouter echoes the top-level state on success. Never accept a code without it.
        .init(name: "state", value: state), .init(name: "key_label", value: "Tacit"),
        .init(name: "code_challenge", value: proof), .init(name: "code_challenge_method", value: "S256"),
      ]
      return url?.url
    }

    func code(_ request: String, port: UInt16) -> String? {
      let lines = request.components(separatedBy: "\r\n")
      let hosts = lines.dropFirst().prefix(while: { !$0.isEmpty }).filter { $0.lowercased().hasPrefix("host:") }
      guard hosts.count == 1, hosts[0].dropFirst(5).trimmingCharacters(in: .whitespaces).lowercased() == "localhost:\(port)",
            let first = lines.first?.split(separator: " "), first.count == 3, first[0] == "GET",
            first[1].hasPrefix(path + "?"), let fields = URLComponents(string: String(first[1]))?.queryItems else { return nil }
      let codes = fields.filter { $0.name == "code" }
      guard fields.filter({ $0.name == "state" }) == [.init(name: "state", value: state)],
            codes.count == 1, let value = codes.first?.value, !value.isEmpty else { return nil }
      return value
    }

    func exchange(_ code: String) async throws -> String {
      struct Response: Decodable { let key: String }
      var request = URLRequest(url: URL(string: endpoint + "/auth/keys")!)
      request.httpMethod = "POST"
      request.timeoutInterval = 30
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONEncoder().encode(["code": code, "code_verifier": verifier, "code_challenge_method": "S256"])
      let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
      defer { session.invalidateAndCancel() }
      let (data, response) = try await session.data(for: request)
      guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else { throw Failure.rejected }
      let key = try JSONDecoder().decode(Response.self, from: data).key
      guard !key.isEmpty else { throw Failure.rejected }
      return key
    }
  }

  private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
      completionHandler(nil)
    }
  }

  @MainActor static func authorize() async throws -> String {
    let grant = Grant()
    let callback = try Callback(grant: grant)
    let code = try await callback.wait { NSWorkspace.shared.open($0) }
    try Task.checkCancellation()
    return try await grant.exchange(code)
  }

  @MainActor final class Callback {
    private let listener: NWListener
    private var ipv6: NWListener?
    private let grant: Grant
    private var continuation: CheckedContinuation<String, Error>?
    private var timeout: Task<Void, Never>?
    private var clients: [NWConnection] = []
    private var launched = false

    init(grant: Grant) throws {
      self.grant = grant
      let options = NWParameters.tcp
      // Network.framework reserves the ephemeral port across families unless the first listener
      // permits a second local endpoint. The IPv6 listener below keeps the default exclusive bind.
      options.allowLocalEndpointReuse = true
      options.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
      listener = try NWListener(using: options)
    }

    func wait(_ launch: @escaping @MainActor (URL) -> Bool) async throws -> String {
      try await withTaskCancellationHandler {
        try Task.checkCancellation()
        return try await withCheckedThrowingContinuation { continuation in
          self.continuation = continuation
          timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(180))
            if !Task.isCancelled { self?.finish(.failure(Failure.timeout)) }
          }
          start(listener, launch: launch)
        }
      } onCancel: { Task { @MainActor in self.finish(.failure(CancellationError())) } }
    }

    // Bind only the two loopback addresses. The browser may resolve localhost to either
    // one, so open it after the second listener is ready (or unavailable on this Mac).
    private func start(_ server: NWListener, launch: @escaping @MainActor (URL) -> Bool) {
      server.stateUpdateHandler = { [weak self, weak server] state in
        Task { @MainActor in
          guard let self, let server, self.continuation != nil else { return }
          switch state {
          case .ready where server === self.listener:
            guard let port = server.port else { self.finish(.failure(Failure.unavailable)); return }
            let options = NWParameters.tcp
            options.requiredLocalEndpoint = .hostPort(host: "::1", port: port)
            if let second = try? NWListener(using: options) {
              self.ipv6 = second
              self.start(second, launch: launch)
              return
            }
          case .ready: break
          case .failed, .waiting:
            guard server !== self.listener else { self.finish(.failure(Failure.unavailable)); return }
            server.cancel()
          default: return
          }
          guard !self.launched else { return }
          self.launched = true
          guard let port = self.listener.port?.rawValue, let url = self.grant.authorizationURL(port), launch(url)
          else { self.finish(.failure(Failure.unavailable)); return }
        }
      }
      server.newConnectionHandler = { [weak self] client in
        Task { @MainActor in
          guard let self, self.continuation != nil, self.clients.count < 8 else { client.cancel(); return }
          self.clients.append(client)
          client.start(queue: .main)
          self.receive(client, Data())
        }
      }
      server.start(queue: .main)
    }

    private func receive(_ client: NWConnection, _ prefix: Data) {
      client.receive(minimumIncompleteLength: 1, maximumLength: 8192 - prefix.count) { [weak self] data, _, complete, error in
        Task { @MainActor in
          guard let self, self.continuation != nil, let port = self.listener.port?.rawValue else { client.cancel(); return }
          let bytes = prefix + (data ?? Data())
          let request = String(decoding: bytes, as: UTF8.self)
          if !request.contains("\r\n\r\n"), bytes.count < 8192, error == nil, !complete {
            self.receive(client, bytes)
            return
          }
          self.clients.removeAll { $0 === client }
          let code = request.contains("\r\n\r\n") ? self.grant.code(request, port: port) : nil
          let status = code == nil ? "400 Bad Request" : "200 OK"
          let text = code == nil
            ? L10n.text(zh: "这次授权请求无效。请返回 Tacit 重试。", en: "Invalid authorization request. Return to Tacit and try again.")
            : L10n.text(zh: "请返回 Tacit 继续。可以关闭此页。", en: "Return to Tacit to continue. You can close this page.")
          let response = "HTTP/1.1 \(status)\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n\(text)"
          client.send(content: Data(response.utf8), completion: .contentProcessed { _ in client.cancel() })
          // A stray request (including favicon.ico) must not consume the pending grant.
          if let code { self.finish(.success(code)) }
        }
      }
    }

    private func finish(_ result: Result<String, Error>) {
      guard let continuation else { return }
      self.continuation = nil
      timeout?.cancel()
      clients.forEach { $0.cancel() }
      clients.removeAll()
      ipv6?.cancel()
      listener.cancel()
      continuation.resume(with: result)
    }
  }
}
