import AppKit
import CoreImage.CIFilterBuiltins
import CryptoKit
import Foundation
import Testing
import CollectorCore
@testable import Collector

@Test func visualFrameFirstUseAndUpgradeRespectPriorChoices() throws {
  let name = UUID().uuidString
  let prefs = try #require(UserDefaults(suiteName: name))
  defer { prefs.removePersistentDomain(forName: name) }
  VisualOptions.prepare(firstUse: false, defaults: prefs)
  #expect(prefs.object(forKey: VisualOptions.saveKey) == nil)
  #expect(!VisualOptions(prefs).save && !VisualOptions(prefs).cloud)
  VisualOptions.prepare(firstUse: true, defaults: prefs)
  #expect(VisualOptions(prefs).save && !VisualOptions(prefs).cloud && VisualOptions(prefs).days == 30)
  prefs.set(false, forKey: VisualOptions.saveKey)
  prefs.set(12, forKey: VisualOptions.daysKey)
  VisualOptions.prepare(firstUse: true, defaults: prefs)
  #expect(!VisualOptions(prefs).save && VisualOptions(prefs).days == 12)
  prefs.removeObject(forKey: VisualOptions.saveKey)
  prefs.set(true, forKey: VisualOptions.cloudKey)
  VisualOptions.prepare(firstUse: false, defaults: prefs)
  #expect(!VisualOptions(prefs).save && VisualOptions(prefs).cloud)
  #expect(prefs.object(forKey: VisualOptions.saveKey) as? Bool == false)
}

@Test func visualFrameLocalAndCloudConsentAreIndependent() throws {
  let name = UUID().uuidString
  let defaults = try #require(UserDefaults(suiteName: name))
  defer { defaults.removePersistentDomain(forName: name) }
  let off = VisualOptions(defaults)
  #expect(!off.cloud && !off.save && off.days == 30)
  defaults.set(true, forKey: VisualOptions.saveKey)
  #expect(!VisualOptions(defaults).cloud)
  defaults.set(false, forKey: VisualOptions.saveKey)
  defaults.set(true, forKey: VisualOptions.cloudKey)
  defaults.set(0, forKey: VisualOptions.daysKey)
  let online = VisualOptions(defaults)
  #expect(online.cloud && !online.save && online.days == 0)
}

@Test func visualFrameEncryptedRoundTripAndRetention() throws {
  let fm = FileManager.default
  let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? fm.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let store = FrameVault(root: root, key: { key })
  let id = ULID.make(), other = ULID.make()
  let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 12, pixelsHigh: 12,
      bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB,
      bytesPerRow: 0, bitsPerPixel: 0))
  let jpeg = try #require(bitmap.representation(using: .jpeg, properties: [:]))
  try store.write(jpeg, id: id)
  let file = try store.file(id)
  #expect(try Data(contentsOf: file) != jpeg)
  #expect(try store.read(id, days: 30) == jpeg)
  #expect(throws: (any Error).self) { try store.file("../other") }
  try fm.copyItem(at: file, to: store.file(other))
  #expect(throws: (any Error).self) { try store.read(other, days: 30) }
  let future = Date().addingTimeInterval(31 * 86400)
  try store.purge(days: 0, now: future)
  #expect(try store.read(id, days: 0, now: future) == jpeg)
  try store.purge(days: 30, now: future)
  #expect(!fm.fileExists(atPath: file.path))
  try store.write(jpeg, id: id)
  try store.purge(days: 0, all: true)
  #expect(!fm.fileExists(atPath: file.path))
}

@Test func identicalWindowPixelsSkipOnlySuccessfulNonemptyReads() throws {
  let size = CGSize(width: 48, height: 24)
  func picture(_ dot: Bool = false, gray: Bool = false) throws -> CGImage {
    let space = gray ? CGColorSpaceCreateDeviceGray() : CGColorSpaceCreateDeviceRGB()
    let context = try #require(CGContext(data: nil, width: 96, height: 48, bitsPerComponent: 8, bytesPerRow: 0,
      space: space, bitmapInfo: gray ? 0 : CGImageAlphaInfo.premultipliedLast.rawValue))
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 96, height: 48))
    if dot {
      context.setFillColor(CGColor(gray: 0, alpha: 1))
      context.fill(CGRect(x: 95, y: 0, width: 1, height: 1))
    }
    return try #require(context.makeImage())
  }
  var reads = 0
  func recognize(_: CGImage, _: CGSize) -> [OCRLine] {
    reads += 1
    return [OCRLine("蓝色外壳", minX: 5, maxX: 40, y: 7, height: 10)]
  }
  let source = try picture()
  let first = try OCRReader.readWindow(source, size: size, previous: nil, recognize: recognize)
  let known = try #require(first.frame)
  let repeated = try OCRReader.readWindow(picture(), size: size, previous: known, recognize: recognize)
  #expect(repeated.lines == nil && repeated.frame == known)
  #expect(reads == 1)
  let singlePixel = try OCRReader.readWindow(picture(true), size: size, previous: known, recognize: recognize)
  #expect(singlePixel.lines == first.lines && singlePixel.frame != known)
  let layout = try OCRReader.readWindow(source, size: CGSize(width: 96, height: 48), previous: known, recognize: recognize)
  #expect(layout.lines == first.lines && layout.frame != known)
  let field = try OCRReader.readWindow(source, size: size, previous: known, reuse: false, recognize: recognize)
  #expect(field.lines == first.lines && field.frame == nil)
  let other = try OCRReader.readWindow(picture(gray: true), size: size, previous: known, recognize: recognize)
  #expect(other.lines == first.lines && other.frame == nil)
  #expect(reads == 5)
  let empty = try OCRReader.readWindow(source, size: size, previous: nil) { _, _ in [] }
  #expect(empty.lines?.isEmpty == true && empty.frame == nil)
  #expect(throws: CancellationError.self) {
    _ = try OCRReader.readWindow(source, size: size, previous: nil) { _, _ in throw CancellationError() }
  }
}

@Test func pairedWindowCheckRequiresFreshUnfilteredTextAndIdenticalPixels() async throws {
  let context = try #require(CGContext(data: nil, width: 512, height: 384, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  let size = CGSize(width: 256, height: 192)
  context.setFillColor(CGColor(gray: 1, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: 512, height: 384))
  let image = try #require(context.makeImage())
  let same = try #require(context.makeImage())
  context.setFillColor(CGColor(gray: 0, alpha: 1))
  context.fill(CGRect(x: 511, y: 0, width: 1, height: 1))
  let different = try #require(context.makeImage())
  let safe = [OCRLine("东侧苗圃", minX: 0, maxX: 60, y: 2, height: 16)]
  let sensitive = [OCRLine("登录验证码", minX: 0, maxX: 80, y: 2, height: 16)]
  var calls = 0
  func fallback(_: CGImage, _: CGSize) -> [OCRLine] { calls += 1; return sensitive }

  let check = WindowTextCheck()
  let read = try OCRReader.readWindow(image, size: size, previous: nil, check: check) { _, _ in safe }
  #expect(try VisualPolicy.allowsFrame(same, size: size, check: check, recognize: fallback))
  #expect(calls == 0)
  #expect(check.result(for: image, size: CGSize(width: 128, height: 96)) == nil)
  let provider = try #require(image.dataProvider)
  let original = try #require(image.colorSpace)
  let p3 = try #require(CGColorSpace(name: CGColorSpace.displayP3))
  func copy(_ space: CGColorSpace, interpolate: Bool) throws -> CGImage {
    try #require(CGImage(width: image.width, height: image.height, bitsPerComponent: 8, bitsPerPixel: 32,
      bytesPerRow: image.bytesPerRow, space: space, bitmapInfo: image.bitmapInfo, provider: provider,
      decode: nil, shouldInterpolate: interpolate, intent: image.renderingIntent))
  }
  #expect(try check.result(for: copy(p3, interpolate: image.shouldInterpolate), size: size) == nil)
  #expect(try check.result(for: copy(original, interpolate: !image.shouldInterpolate), size: size) == nil)
  #expect(try !VisualPolicy.allowsFrame(different, size: size, check: check, recognize: fallback))
  #expect(calls == 1)

  let denied = WindowTextCheck()
  let raw = try OCRReader.readWindow(image, size: size, previous: nil, check: denied, recognize: fallback)
  #expect(raw.lines == sensitive)
  #expect(try !VisualPolicy.allowsFrame(same, size: size, check: denied) { _, _ in safe })
  let skipped = WindowTextCheck()
  let repeated = try OCRReader.readWindow(image, size: size, previous: read.frame, check: skipped, recognize: fallback)
  #expect(repeated.lines == nil)
  #expect(try !VisualPolicy.allowsFrame(image, size: size, check: skipped, recognize: fallback))
  #expect(calls == 3)

  let empty = WindowTextCheck()
  _ = try OCRReader.readWindow(image, size: size, previous: nil, check: empty) { _, _ in [] }
  #expect(empty.result(for: image, size: size) == nil)
  _ = try OCRReader.readWindow(image, size: size, previous: nil, reuse: false, check: empty) { _, _ in safe }
  #expect(empty.result(for: image, size: size) == nil)
  #expect(throws: CancellationError.self) {
    _ = try OCRReader.readWindow(image, size: size, previous: nil, check: empty) { _, _ in throw CancellationError() }
  }
  #expect(empty.result(for: image, size: size) == nil)

  let cancelled = WindowTextCheck()
  let task = Task {
    try OCRReader.readWindow(image, size: size, previous: nil, check: cancelled) { _, _ in
      withUnsafeCurrentTask { $0?.cancel() }
      return safe
    }
  }
  await #expect(throws: CancellationError.self) { _ = try await task.value }
  #expect(cancelled.result(for: image, size: size) == nil)
}

@Test func changedScreenshotDoesNotWaitForUnrelatedWindowRecognition() throws {
  let context = try #require(CGContext(data: nil, width: 128, height: 64, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  let size = CGSize(width: 128, height: 64)
  let previous = try #require(context.makeImage())
  context.setFillColor(CGColor(gray: 1, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
  let changed = try #require(context.makeImage())
  let check = WindowTextCheck()
  let decided = DispatchSemaphore(value: 0)
  let result = try OCRReader.readWindow(previous, size: size, previous: nil, check: check) { _, _ in
    DispatchQueue.global().async {
      defer { decided.signal() }
      #expect(check.result(for: changed, size: size) == nil)
    }
    // The changed frame can be screened independently even if Vision is still busy.
    #expect(decided.wait(timeout: .now() + 2) == .success)
    return [OCRLine("登录验证码", minX: 0, maxX: 80, y: 2, height: 16)]
  }
  #expect(result.frame != nil)
  #expect(check.result(for: previous, size: size) == false)
  #expect(check.result(for: changed, size: size) == nil)
}

@Test func windowFingerprintsCannotCrossSegmentsCancellationOrRejectedCallbacks() throws {
  let context = try #require(CGContext(data: nil, width: 128, height: 64, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  let image = try #require(context.makeImage())
  let frame = try #require(WindowOCRFrame(image, size: CGSize(width: 128, height: 64)))
  var pending = PendingWindowOCR()
  let segment = UUID(), other = UUID()
  func request(_ id: UUID) throws -> PendingWindowOCR.Request {
    var issued: PendingWindowOCR.Request?
    pending.start(id) { issued = $0; return Task {} }
    return try #require(issued)
  }
  let first = try request(segment)
  #expect(first.previous == nil)
  let accepted = pending.finish(first, accepted: frame)
  #expect(accepted)
  let another = try request(other)
  #expect(another.previous == nil)
  pending.cancel { $0 == other }
  let same = try request(segment)
  #expect(same.previous == frame)
  pending.cancel()
  let reopened = try request(segment)
  #expect(reopened.previous == nil)
  let stale = pending.finish(same, accepted: frame)
  #expect(!stale)
  let rejected = pending.finish(reopened)
  #expect(rejected)
  let next = try request(segment)
  #expect(next.previous == nil)
  _ = pending.finish(next, accepted: frame)
  pending.cancel { $0 == segment }
  let reset = try request(segment)
  #expect(reset.previous == nil)
  pending.cancel()
}

@Test func lateWindowOCRCannotClearANewerRequestAfterDisableAndReenable() throws {
  var pending = PendingWindowOCR()
  let window = UUID(), other = UUID()
  var requests: [PendingWindowOCR.Request] = []
  let first = Task { try? await Task.sleep(for: .seconds(30)); return }
  let second = Task { try? await Task.sleep(for: .seconds(30)); return }
  defer { first.cancel(); second.cancel() }
  pending.start(window) { requests.append($0); return first }
  pending.start(other) { requests.append($0); return second }
  pending.start(window) { requests.append($0); return first }
  try #require(requests.count == 2)
  pending.cancel { $0 == other }
  #expect(!first.isCancelled && second.isCancelled)
  let expired = pending.finish(requests[1])
  #expect(!expired)
  pending.cancel()
  #expect(first.isCancelled && !pending.contains(window))
  pending.start(window) { requests.append($0); return Task {} }
  try #require(requests.count == 3)
  let stale = pending.finish(requests[0])
  #expect(!stale)
  #expect(pending.contains(window))
  let accepted = pending.finish(requests[2])
  let duplicate = pending.finish(requests[2])
  #expect(accepted && !duplicate)
}

@Test func cancelledWindowOCRDoesNotStartRecognition() async throws {
  let work = Task.detached {
    let context = try #require(CGContext(data: nil, width: 128, height: 128, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let frame = try #require(context.makeImage())
    withUnsafeCurrentTask { $0?.cancel() }
    _ = try OCRReader.lines(in: frame, size: CGSize(width: 128, height: 128))
  }
  await #expect(throws: CancellationError.self) { try await work.value }
}

@Test func visualFrameRejectsCodesBeforeReadingTextAndStillScreensUnmarkedFrames() throws {
  let context = try #require(CGContext(data: nil, width: 512, height: 512, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
  let bounds = CGRect(x: 0, y: 0, width: 512, height: 512)
  context.setFillColor(CGColor(gray: 1, alpha: 1))
  context.fill(bounds)
  let plain = try #require(context.makeImage())
  let qr = CIFilter.qrCodeGenerator()
  qr.message = Data("Orchard reference".utf8)
  let code = try #require(qr.outputImage)
  let bitmap = try #require(CIContext(options: [.useSoftwareRenderer: true]).createCGImage(code, from: code.extent))
  context.interpolationQuality = .none
  context.draw(bitmap, in: bounds.insetBy(dx: 80, dy: 80))
  let marked = try #require(context.makeImage())

  var reads = 0
  var text = "果树编号"
  func recognize(_: CGImage, _: CGSize) -> [OCRLine] {
    reads += 1
    return [OCRLine(text, minX: 0, maxX: 80, y: 10, height: 20)]
  }
  let check = WindowTextCheck()
  _ = try OCRReader.readWindow(marked, size: bounds.size, previous: nil, check: check) { _, _ in
    [OCRLine("果树编号", minX: 0, maxX: 80, y: 10, height: 20)]
  }
  #expect(check.result(for: marked, size: bounds.size) == true)
  #expect(try !VisualPolicy.allowsFrame(marked, size: bounds.size, check: check, recognize: recognize))
  #expect(reads == 0)
  #expect(try VisualPolicy.allowsFrame(plain, size: bounds.size, recognize: recognize))
  text = "登录验证码"
  #expect(try !VisualPolicy.allowsFrame(plain, size: bounds.size, recognize: recognize))
  #expect(reads == 2)
}

@Test func visualFrameSecretsAndRepetitions() {
  #expect(!VisualPolicy.safe("-----BEGIN PRIVATE KEY-----"))
  #expect(!VisualPolicy.safe("登录验证码"))
  #expect(!VisualPolicy.safe("sk-" + String(repeating: "x", count: 32)))
  #expect(VisualPolicy.description("无图表趋势、选中项或错误状态。") == nil)
  #expect(VisualPolicy.description("折线峰值在周三") != nil)
  #expect(VisualPolicy.description("三栏界面，左侧为会话列表，底部有输入框。") == nil)
  #expect(VisualPolicy.description("The sidebar is on the left and the input box is at the bottom.") == nil)
  #expect(VisualPolicy.description("左侧边栏选中月报，右侧图表显示用量上升。") != nil)
  #expect(VisualPolicy.description("The input field at the top shows an error.") != nil)
  #expect(!VisualPolicy.changed([8,8,8], [8,9,8]))
  #expect(VisualPolicy.changed([8,8,8], [20,20,8]))
}

@Test func visualFrameBindsModelAndEndpoint() throws {
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/visual-frames.json").standardizedFileURL
  let data = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
  for sample in data["probeAnswers"] as! [[Any]] {
    let correct = VisionModel.probeAnswer(sample[0] as! String) == ["yellow","green","black","blue","red"]
    #expect(correct == (sample[1] as! Bool))
  }
  for sample in data["models"] as! [[String: Any]] {
    let choices = VisionModel.models(try JSONSerialization.data(withJSONObject: sample["config"]!))
    #expect(choices.map { $0.base } == sample["bases"] as! [String])
  }
}

private final class VisualStub: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    let url = request.url!
    let data: Data
    if url.host == "example.org" {
      #expect(url.absoluteString == "https://example.org/v1/messages")
      #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
      #expect(request.value(forHTTPHeaderField: "x-api-key") == "synthetic")
      data = Data(#"{"stop_reason":"end_turn","content":[{"type":"text","text":"OK"}]}"#.utf8)
    } else {
      #expect(url.absoluteString == "https://api.minimax.cn/v1/chat/completions")
      #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic")
      #expect(request.httpMethod == "POST")
      data = Data(#"{"choices":[{"finish_reason":"stop","message":{"content":"折线峰值在周三"}}]}"#.utf8)
    }
    client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}

@Test func visualFrameCloudChecksConsentAgainAfterCredentialLookup() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let config = #"{"tiers":{"minute":{"provider":"openai-compatible","base_url":"https://api.minimax.cn/v1","model":"MiniMax-M3.1-Flash"}}}"#
  try Data(config.utf8).write(to: root.appendingPathComponent("models.json"))
  let model = try #require(VisionModel.available(root).first)
  #expect(model.legacy)
  let session = URLSessionConfiguration.ephemeral
  session.protocolClasses = [VisualStub.self]
  let fixture = Data("synthetic".utf8)
  var allowed = true
  await #expect(throws: CancellationError.self) {
    try await model.send(fixture, root: root, probe: false, allowed: { allowed }, credential: { _ in
      allowed = false
      return (0, "synthetic")
    }, configuration: session)
  }
  let caption = try await model.send(fixture, root: root, probe: false, allowed: { true },
    credential: { _ in (0, "synthetic") }, configuration: session)
  #expect(caption == "折线峰值在周三")
}

@Test func visualFrameDesktopPolicy() throws {
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/visual-frames.json").standardizedFileURL
  let fixture = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
  let examples = try #require(fixture["descriptions"] as? [[Any]])
  for example in examples {
    let text = try #require(example.first as? String)
    let keep = try #require(example.last as? Bool)
    #expect((VisualPolicy.description(text) != nil) == keep)
  }
}

@Test func visualFrameVerifiesGeneratedPixelsAndPinsConsent() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let url = root.appendingPathComponent("models.json")
  let config = #"{"tiers":{"hour":{"provider":"anthropic","model":"chart-vl","base_url":"https://example.org/v1/messages"}}}"#
  try Data(config.utf8).write(to: url)
  let model = try #require(VisionModel.available(root).first)
  let challenge = try VisionModel.challenge()
  let image = try #require(NSBitmapImageRep(data: challenge.png))
  let palette = ["red": [255,0,0], "green": [0,255,0], "blue": [0,0,255], "yellow": [255,255,0], "black": [0,0,0]]
  for (i, code) in challenge.answer.enumerated() {
    // Compare encoded samples without converting through the current display profile.
    var rgb = [Int](repeating: 0, count: image.samplesPerPixel)
    image.getPixel(&rgb, atX: i * 200 + 100, y: 120)
    #expect(rgb == palette[String(code)])
  }
  let suite = UUID().uuidString
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  defaults.set(true, forKey: VisualOptions.cloudKey)
  #expect(VisionModel.selected(root, options: VisualOptions(defaults)) == nil)
  defaults.set(model.id, forKey: VisualOptions.selectionKey)
  #expect(VisionModel.selected(root, options: VisualOptions(defaults)) == model)
  let session = URLSessionConfiguration.ephemeral
  session.protocolClasses = [VisualStub.self]
  await #expect(throws: URLError.self) {
    try await model.verify(root: root, allowed: { true }, credential: { _ in (0,"synthetic") }, configuration: session)
  }
  let answer = try await model.send(challenge.png, root: root, probe: true, allowed: { true },
    credential: { slot in
      #expect(slot == "provider:anthropic")
      return (0, "synthetic")
    }, configuration: session)
  #expect(answer == "OK")
  try Data(config.replacingOccurrences(of: "example.org", with: "other.example.org").utf8).write(to: url)
  #expect(VisionModel.selected(root, options: VisualOptions(defaults)) == nil)
  await #expect(throws: CancellationError.self) {
    try await model.send(challenge.png, root: root, probe: false, allowed: { true },
      credential: { _ in Issue.record("Stale connection loaded a credential"); return (1, "") }, configuration: session)
  }
}

@Test func visualFrameCodexRequiresItsOwnConsent() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let url = root.appendingPathComponent("models.json")
  let config = #"{"tiers":{"minute":{"provider":"codex-cli","model":"demo"}}}"#
  try Data(config.utf8).write(to: url)
  let model = try #require(VisionModel.available(root).first)
  #expect(model.slot == nil)
  let suite = UUID().uuidString
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  defaults.set(true, forKey: VisualOptions.cloudKey)
  #expect(VisionModel.selected(root, options: VisualOptions(defaults)) == nil)
  defaults.set(model.id, forKey: VisualOptions.selectionKey)
  #expect(VisionModel.selected(root, options: VisualOptions(defaults)) == model)
  try Data(config.replacingOccurrences(of: "demo", with: "other").utf8).write(to: url)
  #expect(VisionModel.selected(root, options: VisualOptions(defaults)) == nil)
}

// Opt in explicitly. Only a generated chart is sent, using the local ChatGPT login.
@Test(.enabled(if: ProcessInfo.processInfo.environment["TACIT_TEST_VISION_MODEL"] != nil))
func visualFrameLiveCodexChart() async throws {
  let env = ProcessInfo.processInfo.environment
  let name = try #require(env["TACIT_TEST_VISION_MODEL"])
  let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent()
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let settings = ["tiers": ["minute": ["provider": "claude-cli", "model": "text-only"],
                             "vision": ["provider": "codex-cli", "model": name]]]
  try JSONEncoder().encode(settings).write(to: root.appendingPathComponent("models.json"))
  let model = try #require(VisionModel.available(root).first)
  let chart = try VisionModel.challenge()
  let config = Config(dataDir: root, repo: repo.path, bun: try #require(env["TACIT_BUN"]))
  let result = try await model.codex(chart.png, prompt: VisionModel.probePrompt, root: root, config: config) { true }
  #expect(VisionModel.probeAnswer(result) == chart.answer)
}

@Test func visualFrameCodexRechecksBeforeWritingToPipe() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let script = root.appendingPathComponent("hub/src/llm/codex-vision.ts")
  try FileManager.default.createDirectory(at: script.deletingLastPathComponent(), withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  // A local stand-in reports only how many bytes arrived after the ready signal.
  try Data("printf '!'; /usr/bin/wc -c".utf8).write(to: script)
  let config = Config(dataDir: root, repo: root.path, bun: "/bin/sh")
  let settings = #"{"tiers":{"minute":{"provider":"codex-cli","model":"demo"}}}"#
  try Data(settings.utf8).write(to: root.appendingPathComponent("models.json"))
  let model = try #require(VisionModel.available(root).first)
  let image = try VisionModel.challenge().png
  await #expect(throws: CancellationError.self) {
    try await model.codex(image, prompt: "test", root: root, config: config) { false }
  }
  let size = try await model.codex(image, prompt: "test", root: root, config: config) { true }
  #expect(Int(size.trimmingCharacters(in: .whitespacesAndNewlines)) == image.count)
}

@Test func visualFrameSchedulingSharesDesktopCases() throws {
  struct Scenario: Decodable {
    struct Step: Decodable {
      let at: TimeInterval
      let pixel: UInt8?
      let action: String
    }
    let name: String
    let save: Bool
    let cloud: Bool
    let steps: [Step]
  }
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/visual-scheduling.json").standardizedFileURL
  let cases = try JSONDecoder().decode([Scenario].self, from: Data(contentsOf: url))
  let suite = UUID().uuidString
  let prefs = try #require(UserDefaults(suiteName: suite))
  defer { prefs.removePersistentDomain(forName: suite) }
  for test in cases {
    prefs.set(test.save, forKey: VisualOptions.saveKey)
    prefs.set(test.cloud, forKey: VisualOptions.cloudKey)
    let options = VisualOptions(prefs)
    let key = "chart"
    var schedule = VisualSchedule()
    var pending: VisualSchedule.Frame?
    for step in test.steps {
      let now = Date(timeIntervalSince1970: step.at)
      if let pixel = step.pixel {
        let action: String
        if let send = schedule.begin(at: now, key: key, options: options) {
          let frame = VisualSchedule.Frame(time: now, key: key, options: options, pixels: [pixel])
          if !schedule.changed(frame) {
            schedule.finishCapture()
            action = "duplicate"
          } else if send {
            try #require(pending == nil)
            pending = frame
            schedule.beginOnline(frame)
            action = "send"
          } else {
            schedule.finishCapture(saved: frame)
            action = "save"
          }
        } else {
          action = "skip"
        }
        #expect(action == step.action, "\(test.name) at \(step.at)")
      } else {
        let frame = try #require(pending)
        pending = nil
        schedule.finishOnline(frame, at: now, outcome: step.action == "fail" ? .failed : .cancelled)
      }
    }
  }
}

@Test(arguments: [false, true])
func visualFrameSlowModelKeepsLocalImageAndRechecksAuthorization(revoke: Bool) async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let vault = FrameVault(root: root, key: { SymmetricKey(data: Data(repeating: 42, count: 32)) })
  defer { try? FileManager.default.removeItem(at: root) }
  let suite = UUID().uuidString
  let prefs = try #require(UserDefaults(suiteName: suite))
  defer { prefs.removePersistentDomain(forName: suite) }
  prefs.set(true, forKey: VisualOptions.saveKey)
  prefs.set(true, forKey: VisualOptions.cloudKey)
  let options = VisualOptions(prefs)
  let capture = VisualCapture()
  let at = Date(timeIntervalSince1970: 0)
  let key = "chart"
  let first = VisualSchedule.Frame(time: at + 5, key: key, options: options, pixels: [30])
  let second = VisualSchedule.Frame(time: at + 20, key: key, options: options, pixels: [90])
  // The fake model supplies a continuation only after the online job owns its first frame.
  let (started, signal) = AsyncStream<CheckedContinuation<String?, any Error>>.makeStream()
  let allowed = { VisualOptions(prefs) == options }
  let originalID = ULID.make(), localID = ULID.make()
  #expect(capture.begin(at: at, key: key, options: options) == nil)
  try #require(capture.begin(at: first.time, key: key, options: options) == true)
  async let online: Void = capture.deliver(first, describe: {
    try await withCheckedThrowingContinuation { signal.yield($0) }
  }, allowed: allowed, publish: { caption in
    #expect(caption == "Chart peak on Wednesday")
    try vault.write(Data(first.pixels), id: originalID)
    return true
  }, report: { _ in })
  var starts = started.makeAsyncIterator()
  let finish = try #require(await starts.next())
  defer { signal.finish() }
  // Always unblock the fake model before awaiting the result.
  let localAdmission = capture.begin(at: second.time, key: key, options: options)
  #expect(localAdmission == false)
  do {
    if localAdmission == false {
      try await capture.deliver(second, describe: nil, allowed: allowed, publish: { caption in
        #expect(caption == nil)
        try vault.write(Data(second.pixels), id: localID)
        return true
      }, report: { _ in })
    }
    #expect(try vault.read(localID, days: 0) == Data(second.pixels))
    #expect(throws: (any Error).self) { try vault.read(originalID, days: 0) }
    if revoke { prefs.set(false, forKey: VisualOptions.cloudKey) }
  } catch {
    finish.resume(throwing: error)
    _ = try? await online
    throw error
  }
  finish.resume(returning: "Chart peak on Wednesday")
  try await online
  if revoke {
    #expect(throws: (any Error).self) { try vault.read(originalID, days: 0) }
  } else {
    #expect(try vault.read(originalID, days: 0) == Data(first.pixels))
  }
  #expect(try vault.read(localID, days: 0) == Data(second.pixels))
}

@Test func visualFramePauseDiscardsModelResultAndLocalFallback() async throws {
  let suite = UUID().uuidString
  let prefs = try #require(UserDefaults(suiteName: suite))
  defer { prefs.removePersistentDomain(forName: suite) }
  prefs.set(true, forKey: VisualOptions.saveKey)
  prefs.set(true, forKey: VisualOptions.cloudKey)
  let options = VisualOptions(prefs)
  let capture = VisualCapture()
  let at = Date(timeIntervalSince1970: 0)
  let sample = VisualSchedule.Frame(time: at + 5, key: "chart", options: options, pixels: [30])
  #expect(capture.begin(at: at, key: sample.key, options: options) == nil)
  try #require(capture.begin(at: sample.time, key: sample.key, options: options) == true)
  nonisolated(unsafe) let defaults = prefs
  let authorization = VisualAuthorization(defaults: defaults, isCurrent: { !defaults.bool(forKey: "test.paused") },
    watchSession: false)
  try await capture.deliver(sample, describe: {
    prefs.set(true, forKey: "test.paused")
    prefs.set(false, forKey: "test.paused")
    throw URLError(.timedOut)
  }, allowed: { authorization.current }, publish: { _ in
    Issue.record("Pause was ignored")
    return true
  }, report: { _ in Issue.record("A cancelled job reported a model failure") })
  #expect(!authorization.current)
  #expect(capture.begin(at: at + 20, key: sample.key, options: options) == true)
}
