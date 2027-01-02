import AppKit
import CollectorCore
import Darwin
import Foundation
import os
import Testing
@testable import Collector

@Suite(.serialized) @MainActor
struct LinkedRecordingBackupTests {
  typealias Object = [String: DeviceJSON]

  struct Fixture: Sendable {
    let root: URL
    let config: Config
    let route: HubBinding.Route
    let slot: String
    let sample: [String: Object]
    let archive: [String: Object]
    let gate = RemoteSwitchWriteGate()
    let online = OSAllocatedUnfairLock(initialState: true)
    let valid = OSAllocatedUnfairLock(initialState: true)
    let sends = OSAllocatedUnfairLock(initialState: [String]())
    var marker: URL { root.appendingPathComponent("linked-audio-backup.json") }
    var pidFile: URL { root.appendingPathComponent("running.pid") }

    init(_ code: String = "") throws {
      let sampleFile = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../schema/fixtures/drive-transfer.json").standardizedFileURL
      sample = try JSONDecoder().decode([String: Object].self, from: Data(contentsOf: sampleFile))
      let archiveData = try Data(contentsOf: sampleFile.deletingLastPathComponent()
        .appendingPathComponent("linked-recording-archive.json"))
      archive = try JSONDecoder().decode([String: Object].self, from: archiveData)
      slot = try #require(sample["join"]?["slot"]?.stringValue)
      let key = Data(repeating: 7, count: 32)
      let remote = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key),
                                         hubPublicKey: DeviceProtocol.base64URLEncode(key))
      route = HubBinding(generation: 3, target: .remote, phase: .committed, remote: remote).route
      root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../.build/linked test " + UUID().uuidString).standardizedFileURL
      try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
      let mock = root.appendingPathComponent("mock-bun")
      config = Config(dataDir: root, repo: root.path, bun: mock.path)
      let script = """
      #!/usr/bin/python3 -u
      import json, os, signal, sys, time
      root = os.environ['RA_DATA_DIR']
      assert sys.argv[1:] == ['--no-install', root+'/hub/src/cli.ts', 'backup', 'linked', '--data-dir', root]
      assert os.path.samefile(os.getcwd(), root)
      assert os.path.samestat(os.fstat(2), os.stat(os.devnull))
      def read():
          return json.loads(sys.stdin.buffer.readline())
      def emit(message):
          print(json.dumps(message), flush=True)
      def parked():
          signal.signal(signal.SIGTERM, signal.SIG_IGN)
          with open('running.pid', 'w') as f:
              f.write(str(os.getpid()))
          time.sleep(15)
          sys.exit(91)
      archive = json.loads(r'''\(String(decoding: archiveData, as: UTF8.self))''')
      opening = read()
      action = opening['action']
      expected = dict(action=action, hub_id='\(remote.hub_id)', device_id='mac-abcd2345', generation=3)
      if action in ['prepare', 'enable']:
          expected['slot'] = '\(slot)'
      if action == 'archive-enable':
          expected.update(archive['enable'])
      assert opening == expected
      result = dict(available=True, enabled=False)
      \(code)
      """
      try script.write(to: mock, atomically: true, encoding: .utf8)
      try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: mock.path)
    }

    func remove() { try? FileManager.default.removeItem(at: root) }

    func request(_ action: String) throws -> LinkedRecordingRequest {
      var args: [String: Any] = ["action": action, "generation": route.generation]
      if action == "prepare" || action == "enable" { args["slot"] = slot }
      if action == "archive-enable" {
        args["slot"] = slot
        args["archive_session"] = archive["enable"]?["archive_session"]?.stringValue
      }
      return try LinkedRecordingRequest(args, on: route)
    }

    func target(_ operation: @escaping @Sendable (Object) async throws -> DeviceResponsePayload = { _ in
      DeviceResponsePayload(status: 200, body: [:], bodyData: Data())
    }) -> LinkedRecordingTarget {
      LinkedRecordingTarget(route: route, deviceID: "mac-abcd2345", validate: {
        guard valid.withLock({ $0 }) else { throw NSHFailure.changed }
      }, direct: { online.withLock { $0 } }, send: { body in
        sends.withLock { $0.append(body["action"]?.stringValue ?? "") }
        return try await operation(body)
      })
    }

    func runningPID() async throws -> pid_t {
      for _ in 0..<200 {
        if let string = try? String(contentsOf: pidFile, encoding: .utf8), let pid = pid_t(string), pid > 0 { return pid }
        try await Task.sleep(for: .milliseconds(15))
      }
      throw NSHFailure.unavailable
    }
  }

  @Test func commandsCannotSupplyIdentityOrScheduleAndSlotsAreStrict() throws {
    let f = try Fixture()
    defer { f.remove() }
    func request(_ args: [String: Any]) throws -> LinkedRecordingRequest {
      try LinkedRecordingRequest(args, on: f.route)
    }
    for action in ["prepare", "enable", "archive-enable"] {
      for slot in ["", f.slot.uppercased(), f.slot.replacingOccurrences(of: "-4cde-", with: "-1cde-"),
                   f.slot.replacingOccurrences(of: "-8fab-", with: "-7fab-"), f.slot + "\n"] {
        #expect(throws: NSHFailure.invalid) { try request(["action": action, "slot": slot, "generation": 3]) }
      }
      #expect(throws: NSHFailure.invalid) { try request(["action": action, "generation": 3]) }
      #expect(try f.request(action).slot == f.slot)
    }
    for action in ["status", "archive-disable", "archive-enable"] {
      #expect(throws: NSHFailure.invalid) {
        try request(["action": action, "generation": 3, "slot": f.slot, "archive_session": "bad"])
      }
    }
    for name in ["scheduled", "proof", "other", "archive-read", "archive-begin", "archive-finish"] {
      #expect(throws: NSHFailure.invalid) { try request(["action": name, "generation": 3]) }
    }
    for key in ["hub_id", "device_id", "path", "secret"] {
      #expect(throws: NSHFailure.invalid) { try request(["action": "status", "generation": 3, key: "untrusted"]) }
    }
    for generation in [true, 3.2, "3"] as [Any] {
      #expect(throws: NSHFailure.invalid) { try request(["action": "run", "generation": generation]) }
    }
    #expect(throws: NSHFailure.changed) { try request(["action": "stop", "generation": 2]) }
    #expect(throws: NSHFailure.denied) { try LinkedRecordingRequest(["action": "status", "generation": 0], on: .local) }
  }

  @Test func childUsesPairedIdentityStreamsChunksAndReceivesOnlyDirectReplies() async throws {
    let f = try Fixture("""
    assert action == 'run'
    sys.stderr.write('discarded' * 40000)
    for op in ['status', 'proof', 'begin', 'chunk', 'finish', 'abort']:
        body = dict(action=op, extra={'v':[1, False, None]})
        if op == 'chunk':
            body.update(offset=0, data='X'*700000)
        emit(dict(send=body))
        reply = read()
        if op == 'proof':
            assert reply == {'status':503, 'body':{}}
        elif op == 'begin':
            assert reply == {'status':409, 'body':{'next':4}}
        elif op == 'status':
            assert reply['status'] == 200 and reply['body']['slot']
            result.update(slot=reply['body']['slot'], file=reply['body']['file'], last=reply['body']['last'])
        else:
            assert reply == {'status':200,'body':{}}
    result.update(enabled=True, recordings=2, pending=1, issue='waiting')
    emit(dict(result=result))
    """)
    defer { f.remove() }
    let target = f.target { body in
      #expect(body["extra"] == .object(["v": .array([.int(1), .bool(false), .null])]))
      var code = 200, response: Object = [:]
      switch body["action"]?.stringValue {
      case "status": response = try #require(f.sample["status"])
      case "proof": throw DeviceClientError.transportError("synthetic failure")
      case "begin": code = 409; response["next"] = f.sample["chunk"]?["next"]
      case "chunk":
        #expect(body["offset"] == f.sample["chunk"]?["offset"])
        #expect(body["data"]?.stringValue?.utf8.count == 700_000)
      default: break
      }
      return DeviceResponsePayload(status: code, body: response, bodyData: Data())
    }
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) { target }
    let data = try await backup.perform(f.request("run"), copy: { _ in Issue.record("Unexpected copy"); return false })
    let result = try JSONDecoder().decode(Object.self, from: data)
    #expect(result["enabled"] == .bool(true))
    #expect(result["available"] == .bool(true))
    #expect(result["file"] == f.sample["status"]?["file"])
    #expect(result["last"] == f.sample["status"]?["last"])
    #expect(result["slot"] == .string(f.slot))
    #expect(result["recordings"] == .int(2))
    #expect(result["pending"] == .int(1))
    #expect(result["issue"] == .string("waiting"))
    #expect(f.sends.withLock { $0 } == ["status", "proof", "begin", "chunk", "finish", "abort"])
    #expect(f.gate.isIdle)
  }

  @Test func archiveConsentUsesTheActiveGrantAndOnlyReturnsItsPublicReceipt() async throws {
    let f = try Fixture("""
    assert action == 'archive-enable'
    for op in archive['operations']['direct']:
        emit(dict(send=dict(action=op, slot=opening['slot'])))
        assert read()['status'] == 200
    emit(dict(result=archive['result']))
    """)
    defer { f.remove() }
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) { f.target() }
    let data = try await backup.perform(f.request("archive-enable")) { _ in Issue.record("Unexpected key"); return false }
    #expect(try JSONDecoder().decode(Object.self, from: data) == f.archive["result"])
    #expect(f.sends.withLock { $0 } == f.archive["operations"]?["direct"]?.arrayValue?.compactMap { $0.stringValue })
  }

  @Test func disablingArchivesInterruptsAStalledWriterWithoutStoppingDailyBackups() async throws {
    let f = try Fixture("""
    if action == 'archive-enable':
        parked()
    assert action == 'archive-disable'
    emit(dict(result=dict(result, enabled=True, archive_enabled=False)))
    """)
    defer { f.remove() }
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) { f.target() }
    let job = Task { try await backup.perform(f.request("archive-enable")) { _ in false } }
    defer { job.cancel() }
    let pid = try await f.runningPID()
    let data = try await backup.perform(f.request("archive-disable")) { _ in false }
    await #expect(throws: NSHFailure.self) { try await job.value }
    let result = try JSONDecoder().decode(Object.self, from: data)
    #expect(result["enabled"] == .bool(true))
    #expect(result["archive_enabled"] == .bool(false))
    #expect(Darwin.kill(pid, 0) == -1 && errno == ESRCH)
    #expect(f.sends.withLock { $0.isEmpty })
  }

  @Test func onlySuccessfulPrepareCopiesAndTheReaderGetsNoSecret() async throws {
    let f = try Fixture("""
    assert action == 'prepare'
    result.update(slot=opening['slot'], secret='synthetic-' + str(opening['generation']))
    emit(dict(result=result))
    """)
    defer { f.remove() }
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) { f.target() }
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let data = try await backup.perform(f.request("prepare")) { value in KeyBackup.copySecret(value, to: board) }
    #expect(board.string(forType: .string) == "synthetic-3")
    #expect(board.types?.contains(.init("org.nspasteboard.ConcealedType")) == true)
    #expect(board.types?.contains(.init("org.nspasteboard.TransientType")) == true)
    let result = try JSONDecoder().decode(Object.self, from: data)
    #expect(result == ["slot": .string(f.slot), "available": .bool(true), "enabled": .bool(false), "copied": .bool(true)])
    await #expect(throws: NSHFailure.unavailable) {
      try await backup.perform(f.request("prepare")) { _ in false }
    }
  }

  @Test func offlineColdStartMayInspectAndStopButCannotSendOrPrepareAKey() async throws {
    let f = try Fixture("""
    assert action in ['status','stop','archive-disable']
    if action == 'archive-disable':
        result.update(enabled=True, archive_enabled=False)
    if action == 'status':
        emit(dict(send=dict(action='status')))
        assert json.loads(sys.stdin.readline()) == dict(status=503,body={})
        result.update(enabled=True,issue='waiting',slot='\(UUID().uuidString.lowercased())',file='hidden')
    emit(dict(result=result))
    """)
    defer { f.remove() }
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) {
      var pinned = f.target()
      pinned.localOnly = true
      return pinned
    }
    let status = try await backup.perform(f.request("status")) { _ in false }
    let info = try JSONDecoder().decode(Object.self, from: status)
    #expect(info == ["enabled": .bool(true), "available": .bool(false), "issue": .string("waiting")])
    let disabled = try await backup.perform(f.request("archive-disable")) { _ in false }
    #expect(try JSONDecoder().decode(Object.self, from: disabled)["archive_enabled"] == .bool(false))
    for action in ["prepare", "enable", "run", "archive-enable"] {
      await #expect(throws: NSHFailure.denied) { try await backup.perform(f.request(action)) { _ in false } }
    }
    let stopped = try await backup.perform(f.request("stop")) { _ in false }
    #expect(try JSONDecoder().decode(Object.self, from: stopped)["enabled"] == .bool(false))
    #expect(f.sends.withLock { $0.isEmpty })
  }

  @Test func linkedViewerGetsOnlyItsOwnTextReceipt() async throws {
    let f = try Fixture("""
    assert action == 'status'
    emit(dict(result=dict(result,library_backup=dict(target="drive",last="2026-12-28T10:00:00.000Z",records=23))))
    """)
    defer { f.remove() }
    let output = try await LinkedRecordingCLI().run(config: f.config, request: f.request("status"), target: f.target()) { _ in false }
    let data = try JSONDecoder().decode(Object.self, from: output)
    #expect(data["library_backup"]?.objectValue?["records"]?.intValue == 23)
    let rejected = try Fixture("emit(dict(result=dict(result,library_backup=dict(target='drive',path='not public'))))")
    defer { rejected.remove() }
    await #expect(throws: NSHFailure.unavailable) {
      try await LinkedRecordingCLI().run(config: rejected.config, request: rejected.request("status"),
                                          target: rejected.target()) { _ in false }
    }
  }

  @Test func malformedFramesAndIncompleteChildrenCannotCopyOrSend() async throws {
    for source in [
      "print('not-json')",
      "emit(dict(unknown={}))",
      "emit(dict(send=dict(action='status'),result=result))",
      "emit(dict(send=dict(action='other')))",
      "emit(dict(send=dict(action='chunk',secret='fictional')))",
      "emit(dict(result=dict(available=True)))",
      "emit(dict(result=dict(result,enabled=1)))",
      "emit(dict(result=dict(result,recordings=-1)))",
      "emit(dict(result=dict(result,file={'nested':1})))",
      "emit(dict(result=dict(result,issue='other')))",
      "emit(dict(result=dict(result,archive_session='unexpected')))",
      "emit(dict(result=dict(result,archive_last='unexpected')))",
      "emit(dict(result=dict(result,archive_count=-1)))",
      "emit(dict(result=dict(result,archive_available=1)))",
      "emit(dict(result=dict(result,archive_enabled='yes')))",
      "emit(dict(result=dict(result,unknown='fictional')))",
      "emit(dict(result=dict(result,secret='fictional'))); sys.exit(9)",
      "emit(dict(result=dict(result,secret='fictional'))); emit(dict(result=result))",
      "sys.stdout.write(json.dumps(dict(result=result)))",
      "sys.stdout.write(' ' * (8*1024*1024+1)); emit(dict(result=result))",
    ] {
      let f = try Fixture(source)
      defer { f.remove() }
      await #expect(throws: NSHFailure.unavailable) {
        try await LinkedRecordingCLI(idleTimeout: 3).run(config: f.config, request: f.request("prepare"), target: f.target()) { _ in
          Issue.record("Invalid output reached the clipboard")
          return true
        }
      }
      #expect(f.sends.withLock { $0.isEmpty })
    }
    let f = try Fixture("emit(dict(result=dict(result,secret='fictional')))")
    defer { f.remove() }
    await #expect(throws: NSHFailure.unavailable) {
      try await LinkedRecordingCLI().run(config: f.config, request: f.request("enable"), target: f.target()) { _ in
        Issue.record("enable cannot copy a key")
        return true
      }
    }
  }

  @Test func timerRequiresConfigurationAndDirectAccessAndRetriesOnReconnect() async throws {
    let f = try Fixture("""
    assert action == 'scheduled'
    emit(dict(send=dict(action='status')))
    assert read()['status'] == 200
    emit(dict(result=result))
    """)
    defer { f.remove() }
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) { f.target() }
    let now = Date()
    await backup.tick(at: now)
    #expect(f.sends.withLock { $0.isEmpty })
    try Data("{}".utf8).write(to: f.marker)
    f.online.withLock { $0 = false }
    await backup.tick(at: now)
    #expect(f.sends.withLock { $0.isEmpty })
    f.online.withLock { $0 = true }
    await backup.tick(at: now)
    await backup.tick(at: now.addingTimeInterval(899))
    #expect(f.sends.withLock { $0.count } == 1)
    await backup.tick(at: now.addingTimeInterval(900))
    #expect(f.sends.withLock { $0.count } == 2)
    f.online.withLock { $0 = false }
    await backup.tick(at: now.addingTimeInterval(930))
    f.online.withLock { $0 = true }
    await backup.tick(at: now.addingTimeInterval(960))
    #expect(f.sends.withLock { $0.count } == 3)
    f.gate.setPaused(true)
    await backup.tick(at: now.addingTimeInterval(3000))
    #expect(f.sends.withLock { $0.count } == 3)
  }

  @Test func stopReapsAStubbornScheduledChildBeforeItPersistsTheChange() async throws {
    let f = try Fixture("""
    if action == 'scheduled':
        parked()
    assert action == 'stop'
    with open('running.pid') as file:
        previous = int(file.read())
    try:
        os.kill(previous, 0)
        sys.exit(92)
    except ProcessLookupError:
        emit(dict(result=result))
    """)
    defer { f.remove() }
    try Data("{}".utf8).write(to: f.marker)
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) { f.target() }
    let scheduled = Task { await backup.tick() }
    defer { scheduled.cancel() }
    let pid = try await f.runningPID()
    #expect(!f.gate.isIdle)
    await backup.tick(at: Date().addingTimeInterval(1800))
    await #expect(throws: NSHFailure.busy) { try await backup.perform(f.request("run")) { _ in false } }
    let data = try await backup.perform(f.request("stop")) { _ in false }
    await scheduled.value
    #expect(try JSONDecoder().decode(Object.self, from: data)["enabled"] == .bool(false))
    #expect(Darwin.kill(pid, 0) == -1 && errno == ESRCH)
    #expect(f.gate.isIdle)
  }

  @Test(arguments: ["cancel", "return", "quit", "revoke"])
  func cancellationInterruptsSilentChildren(reason: String) async throws {
    let f = try Fixture("parked()")
    defer { f.remove() }
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) { f.target() }
    let job = Task { try await backup.perform(f.request("run")) { _ in false } }
    defer { job.cancel() }
    let pid = try await f.runningPID()
    switch reason {
    case "cancel": job.cancel()
    case "return": f.gate.setReturning(true)
    case "quit":
      backup.cancel(terminating: true)
      backup.finishTermination()
    default: f.valid.withLock { $0 = false }
    }
    await #expect(throws: NSHFailure.self) { try await job.value }
    #expect(Darwin.kill(pid, 0) == -1 && errno == ESRCH)
    #expect(f.gate.isIdle)
    if reason == "quit" {
      await #expect(throws: NSHFailure.denied) { try await backup.perform(f.request("status")) { _ in false } }
    }
  }

  @Test func revocationCancelsPendingReplyAndCannotRedirectOrCopy() async throws {
    let f = try Fixture("""
    emit(dict(send=dict(action='status')))
    read()
    emit(dict(send=dict(action='begin')))
    read()
    emit(dict(result=dict(result,secret='fictional')))
    """)
    defer { f.remove() }
    let resolutions = OSAllocatedUnfairLock(initialState: 0)
    let backup = LinkedRecordingBackup(config: f.config, gate: f.gate) {
      resolutions.withLock { $0 += 1 }
      return f.target { _ in
        f.valid.withLock { $0 = false }
        try await Task.sleep(for: .seconds(10))
        Issue.record("An outstanding transfer survived revocation")
        throw NSHFailure.unavailable
      }
    }
    await #expect(throws: NSHFailure.changed) {
      try await backup.perform(f.request("prepare")) { _ in Issue.record("Stale key copied"); return true }
    }
    #expect(resolutions.withLock { $0 } == 1)
    #expect(f.sends.withLock { $0 } == ["status"])
    #expect(f.gate.isIdle)
  }

  @Test func permissionLossAndTimeoutFailClosed() async throws {
    let f = try Fixture("""
    emit(dict(send=dict(action='status')))
    read()
    emit(dict(result=result))
    """)
    defer { f.remove() }
    var missing = f.config
    missing.bun = f.root.appendingPathComponent("missing-runtime").path
    await #expect(throws: NSHFailure.unavailable) {
      try await LinkedRecordingCLI().run(config: missing, request: f.request("status"), target: f.target()) { _ in false }
    }
    let denied = f.target { _ in throw DeviceClientError.operationError(op: "backup.transfer", status: 403, message: "synthetic") }
    await #expect(throws: NSHFailure.denied) {
      try await LinkedRecordingCLI().run(config: f.config, request: f.request("run"), target: denied) { _ in false }
    }
    let waiting = try Fixture("parked()")
    defer { waiting.remove() }
    await #expect(throws: NSHFailure.unavailable) {
      try await LinkedRecordingCLI(idleTimeout: 1).run(config: waiting.config, request: waiting.request("run"),
                                                      target: waiting.target()) { _ in false }
    }
    let pid = try await waiting.runningPID()
    #expect(Darwin.kill(pid, 0) == -1 && errno == ESRCH)
  }
}
