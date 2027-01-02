import AppKit
import CollectorCore
import Testing
@testable import Collector

@Suite(.serialized) @MainActor struct MCPSettingsTests {
  private func api(binding: @escaping () -> HubBinding.Route = { .local }) -> HubAPI {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MCPFixture.self]
    return HubAPI(base: { URL(string: "http://mcp.test")! }, token: { "test" }, configuration: config, hubRoute: binding)
  }

  @Test func onlyNewKeysAreCopiedAndOnlyWhileActive() async throws {
    let manager = MCPConnections(api: api(), binding: .local)
    var copies = 0
    func copy(_ value: String) -> Bool {
      copies += 1
      return value.hasPrefix("tacit_mcp_")
    }
    await manager.change(.create("Tablet"), active: { true }, copy: copy)
    let current = try #require(manager.state)
    #expect(current.keys.first?.name == "Tablet")
    #expect(current.privateDomain == "example.ts.net")
    #expect(current.ssh == "ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:49001:127.0.0.1:49001 user@host")
    #expect(manager.receipt != nil)
    #expect(copies == 1)
    await manager.load()
    #expect(copies == 1)
    var checks = 0
    await manager.change(.create("Tablet"), active: { checks += 1; return checks == 1 }, copy: copy)
    #expect(checks == 2)
    #expect(copies == 1)
    #expect(manager.receipt != nil)
    #expect(manager.state?.keys.count == 1)
    await manager.change(.revoke(current.keys[0].id), active: { true }, copy: copy)
    #expect(manager.state?.keys.isEmpty == true)
    #expect(manager.state?.url == nil)
    #expect(manager.state?.sharing.enabled == false)
    #expect(copies == 1)
  }

  @Test func switchedLibraryAndInactiveWindowCannotCreate() async {
    var route = HubBinding.Route.local
    let manager = MCPConnections(api: api { route }, binding: .local)
    var copies = 0
    await manager.change(.create("Tablet"), active: { false }, copy: { _ in copies += 1; return true })
    #expect(manager.receipt == nil)
    await manager.load()
    #expect(manager.state != nil)
    route = HubBinding(generation: 1, target: .local, phase: .local).route
    await manager.change(.create("Tablet"), active: { true }, copy: { _ in copies += 1; return true })
    await manager.load()
    #expect(manager.state == nil)
    #expect(manager.receipt == nil)
    #expect(copies == 0)
  }

  @Test func stopWarningSurvivesRefreshAndFailedRetryDoesNotMaskRecovery() async {
    let manager = MCPConnections(api: api(), binding: .local)
    await manager.load()
    await manager.change(.share(false), active: { true }, copy: { _ in false })
    #expect(manager.warning == MCPConnections.messages["share_stop_unconfirmed"])
    await manager.load()
    #expect(manager.warning != nil)
    await manager.change(.share(true), active: { true }, copy: { _ in false })
    #expect(manager.state?.sharing.url != nil)
    #expect(manager.warning == nil)
    #expect(!manager.busy)
  }

  @Test func clipboardIsConcealedAndLocal() {
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    #expect(KeyBackup.copySecret("example", to: board))
    #expect(board.string(forType: .string) == "example")
    #expect(board.types?.contains(.init("org.nspasteboard.ConcealedType")) == true)
    #expect(board.types?.contains(.init("org.nspasteboard.TransientType")) == true)
  }
}

private final class MCPFixture: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "mcp.test" }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let url = request.url!
    let code: Int, payload: String
    switch (request.httpMethod, url.path) {
    case ("GET", "/v1/settings/mcp"):
      code = 200
      payload = """
        {"keys":[{"id":"1234567890abcdef","name":"Tablet","created_at":"2026-01-10T00:00:00Z"}],
         "url":"http://127.0.0.1:49001/mcp","sharing":{"url":"https://orchard.example.ts.net:49001/mcp",
         "available":true,"enabled":true,"starting":false,"interrupted":false}}
        """
    case ("POST", "/v1/settings/mcp/keys"):
      code = 201
      payload = #"{"id":"1234567890abcdef","secret":"tacit_mcp_example"}"#
    case ("DELETE", "/v1/settings/mcp/keys/1234567890abcdef"):
      code = 200
      payload = #"{"keys":[],"sharing":{"available":true,"enabled":false,"starting":false,"interrupted":false}}"#
    case ("PUT", "/v1/settings/mcp/sharing"):
      var input = request.httpBody ?? Data()
      if let stream = request.httpBodyStream {
        stream.open()
        defer { stream.close() }
        var bytes = [UInt8](repeating: 0, count: 1024)
        let n = stream.read(&bytes, maxLength: 1024)
        if n > 0 { input = Data(bytes.prefix(n)) }
      }
      let enable = (try? JSONSerialization.jsonObject(with: input) as? [String: Bool])?["enabled"] == true
      code = enable ? 409 : 500
      payload = enable ? #"{"error":"share_offline"}"# : #"{"error":"share_stop_unconfirmed"}"#
    default:
      code = 404
      payload = "{}"
    }
    client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: code, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(payload.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}
