import struct CollectorCore.HubBinding
import struct CollectorCore.HubError
import enum CollectorCore.ViewerTime
import Foundation
import struct Network.IPv4Address
import Observation

/// Only the local service has a watch invitation. Never translate these calls to device operations.
extension HubAPI {
  var watchPairingBinding: HubBinding.Route? {
    let origin = base
    guard let route = currentBinding, route.remote == nil, let port = origin.port,
          (1...65535).contains(port), origin.absoluteString == "http://127.0.0.1:\(port)" else { return nil }
    return route
  }

  func watchPairing(_ action: WatchPairing.Action, on binding: HubBinding.Route) async throws -> WatchPairing.Reply {
    guard watchPairingBinding == binding else { throw HubError.needsLocalHub }
    let path = "/v1/settings/devices/watch"
    let request: (String, String, [String: String]?) = switch action {
    case .create: ("POST", path, [:])
    case .read: ("GET", path, nil)
    case .approve(let session, let code): ("POST", path + "/approve", ["session": session, "code": code])
    case .cancel(let session): ("POST", path + "/cancel", ["session": session])
    }
    return try await call(WatchPairing.Reply.self, request.0, request.1, request.2, timeout: 5, expectedBinding: binding)
  }
}

/// One instance per explicitly opened sheet. The session comes only from its own creation response.
@MainActor @Observable final class WatchPairing {
  enum Action: Equatable { case create, read, approve(String, String), cancel(String) }
  struct Reply: Decodable {
    let state: String?
    let session: String?
    let expiresAt: String?
    let addrs: [String]?
    let code: String?
    let deviceId: String?
    let ok: Bool?
  }
  enum Failure { case unavailable, updateRequired, noAddress, expired, ended, invalid }
  enum Step: Equatable {
    case opening, waiting([String]), verify(String), approved(String), paired, stopped(Failure)
    var code: String? {
      switch self {
      case .verify(let code), .approved(let code): code
      default: nil
      }
    }
  }
  enum Warning { case checking, cancelFailed }
  private(set) var step: Step = .opening
  private(set) var expires: Date?
  private(set) var busy = false
  private(set) var warning: Warning?
  private var session: String?
  private var revision = 0
  private var closed = false
  private let now: () -> Date
  private let request: (Action) async throws -> Reply

  init(now: @escaping () -> Date = Date.init, request: @escaping (Action) async throws -> Reply) {
    self.now = now
    self.request = request
  }

  func start() async {
    guard !closed, !busy else { return }
    revision += 1
    busy = true
    step = .opening
    warning = nil
    expires = nil
    defer { busy = false }
    // Never adopt a GET result after a lost POST. Only another explicit attempt may replace it.
    let previous = session
    session = nil
    if let previous { _ = try? await request(.cancel(previous)) }
    guard !closed else { return }
    do {
      let reply = try await request(.create)
      guard reply.state == "waiting", let id = reply.session, !id.isEmpty else { return stop(.invalid) }
      if closed { _ = try? await request(.cancel(id)); return }
      session = id
      apply(reply)
    } catch {
      stop((error as? HubError)?.status == 404 ? .updateRequired : .unavailable)
    }
  }

  func refresh() async {
    guard !closed, !busy, expires != nil else { return }
    let before = revision
    do {
      let reply = try await request(.read)
      guard !closed, before == revision, !Task.isCancelled else { return }
      apply(reply)
    } catch {
      guard !closed, before == revision, !Task.isCancelled else { return }
      if (expires ?? .distantPast) <= now() { stop(.expired) }
      else if (error as? HubError)?.status == 404 { stop(.updateRequired) }
      else if (error as? HubError)?.reason == .badResponse { stop(.invalid) }
      else if warning != .cancelFailed { warning = .checking }
    }
  }

  func approve(_ displayedCode: String) async {
    guard !closed, !busy, warning == nil, let session, step == .verify(displayedCode) else { return }
    guard let expires, expires > now() else { return stop(.expired) }
    revision += 1 // A GET started before this click may still be in flight.
    busy = true
    defer { busy = false }
    do {
      let reply = try await request(.approve(session, displayedCode))
      guard !closed else { return }
      apply(reply)
    } catch {
      if (error as? HubError)?.status == 409 { stop(.ended) }
      else { warning = .checking } // The next poll reconciles a lost reply. Never replay approval.
    }
  }

  func cancel() async -> Bool {
    guard !closed else { return false }
    // The creation request may still be pending. Its completion will cancel its own session.
    if step == .opening { dismiss(); return true }
    guard !busy else { return false }
    guard let session else { return true }
    revision += 1
    busy = true
    defer { busy = false }
    do {
      guard try await request(.cancel(session)).ok == true else { throw HubError(status: 0) }
      self.session = nil
      return true
    } catch {
      if (expires ?? .distantPast) <= now() { return true }
      warning = .cancelFailed
      return false
    }
  }

  func dismiss() {
    guard !closed else { return }
    closed = true
    if let session {
      Task { [request] in _ = try? await request(.cancel(session)) }
    }
    session = nil
  }

  private func stop(_ failure: Failure) {
    step = .stopped(failure)
    expires = nil
    warning = nil
  }

  private func apply(_ reply: Reply) {
    guard reply.state != "idle", let session, reply.session == session else {
      self.session = nil
      return stop(reply.state == "idle" && (expires ?? .distantFuture) <= now() ? .expired : .ended)
    }
    if warning != .cancelFailed { warning = nil }
    if reply.state == "paired" {
      guard let id = reply.deviceId, DeviceSettings.isWatchID(id) else { return stop(.invalid) }
      self.session = nil
      expires = nil
      warning = nil
      step = .paired
      return
    }
    guard let date = reply.expiresAt.flatMap(ViewerTime.parse) else { return stop(.invalid) }
    guard date > now() else { return stop(.expired) }
    expires = date
    switch reply.state {
    case "waiting":
      guard step.code == nil else { return stop(.ended) }
      var seen = Set<String>()
      let addresses = reply.addrs?.filter { Self.validAddress($0) && seen.insert($0).inserted } ?? []
      guard !addresses.isEmpty else { return stop(.noAddress) }
      step = .waiting(addresses)
    case "verify", "approved":
      guard let code = reply.code, code.wholeMatch(of: #/[0-9]{8}/#) != nil else { return stop(.invalid) }
      guard step.code == nil || step.code == code else { return stop(.ended) }
      if case .approved = step, reply.state == "verify" { return stop(.ended) }
      step = reply.state == "verify" ? .verify(code) : .approved(code)
    default:
      stop(.invalid)
    }
  }

  private static func validAddress(_ address: String) -> Bool {
    guard let match = address.wholeMatch(of: #/((?:[0-9]{1,3}\.){3}[0-9]{1,3})(?::([0-9]{1,5}))?/#),
          let bytes = IPv4Address(String(match.1))?.rawValue else { return false }
    // The service filters network interfaces. Only show private LAN addresses, even on older services.
    switch (bytes[0], bytes[1]) {
    case (10, _), (172, 16...31), (192, 168): break
    default: return false
    }
    guard let port = match.2 else { return true }
    return (UInt16(port) ?? 0) > 0
  }
}
