import AppKit
import ScreenCaptureKit
import Vision
import CryptoKit
import CollectorCore

/// Equality only within a single segment. Keep neither pixels nor recognized
/// text. Unsupported formats and incomplete backing stores always run Vision.
struct WindowOCRFrame: Equatable, Sendable {
  private let size: CGSize
  private let width, height, stride: Int
  private let format: UInt32
  private let intent: Int32
  private let color: CGColorSpace
  private let headroom: Float
  private let interpolate: Bool
  private let digest: SHA256.Digest

  init?(_ image: CGImage, size: CGSize) {
    guard !image.isMask, image.decode == nil, image.bitsPerComponent == 8, image.bitsPerPixel == 32,
          let space = image.colorSpace, space.model == .rgb, space.name != nil,
          image.bytesPerRow <= 32_000_000 / max(1, image.height),
          let bytes = image.dataProvider?.data,
          CFDataGetLength(bytes) == image.bytesPerRow * image.height else { return nil }
    self.size = size
    width = image.width
    height = image.height
    stride = image.bytesPerRow
    format = image.bitmapInfo.rawValue
    intent = image.renderingIntent.rawValue
    color = space
    if #available(macOS 15, *) { headroom = image.contentHeadroom } else { headroom = 0 }
    interpolate = image.shouldInterpolate
    guard let pointer = CFDataGetBytePtr(bytes) else { return nil }
    var hasher = SHA256()
    hasher.update(bufferPointer: UnsafeRawBufferPointer(start: pointer, count: CFDataGetLength(bytes)))
    digest = hasher.finalize()
    withExtendedLifetime(bytes) {}
  }
}

/// Shared only by the two independent captures started by one observation.
/// Save a decision on *unfiltered* lines, never the image or recognized text.
/// If the screenshot is first, it performs its own full check as usual.
final class WindowTextCheck: @unchecked Sendable {
  // Only a matching screenshot waits for recognition. Never hold the
  // publication lock across Vision or while acquiring the reading's lock.
  private final class Reading {
    let frame: WindowOCRFrame
    let lock = NSLock()
    var allowed: Bool?

    init(_ frame: WindowOCRFrame) { self.frame = frame }
  }

  private let lock = NSLock()
  private var current: Reading?

  func read(_ frame: WindowOCRFrame, recognize: () throws -> [OCRLine]) throws -> [OCRLine] {
    let reading = Reading(frame)
    return try reading.lock.withLock {
      lock.withLock { current = reading }
      let lines = try recognize()
      try Task.checkCancellation()
      if !lines.isEmpty { reading.allowed = VisualPolicy.allowsText(lines) }
      return lines
    }
  }

  func result(for image: CGImage, size: CGSize) -> Bool? {
    guard let reading = lock.withLock({ current }),
          autoreleasepool(invoking: { WindowOCRFrame(image, size: size) }) == reading.frame else { return nil }
    return reading.lock.withLock { reading.allowed }
  }
}

/// Only accessed on captureQueue. A window can stay open across disabling
/// and re-enabling OCR, so a segment ID alone cannot identify a callback.
struct PendingWindowOCR {
  struct Request {
    let segment: UUID
    fileprivate let id = UUID()
    let previous: WindowOCRFrame?
  }

  private var jobs = [UUID: (id: UUID, task: Task<Void, Never>)]()
  private var last: (segment: UUID, frame: WindowOCRFrame)?

  func contains(_ segment: UUID) -> Bool { jobs[segment] != nil }

  mutating func start(_ segment: UUID, run: (Request) -> Task<Void, Never>) {
    guard !contains(segment) else { return }
    let request = Request(segment: segment, previous: last?.segment == segment ? last?.frame : nil)
    jobs[segment] = (request.id, run(request))
  }

  mutating func finish(_ request: Request, accepted frame: WindowOCRFrame? = nil) -> Bool {
    guard jobs[request.segment]?.id == request.id else { return false }
    jobs.removeValue(forKey: request.segment)
    last = frame.map { (request.segment, $0) }
    return true
  }

  mutating func cancel(where shouldCancel: (UUID) -> Bool = { _ in true }) {
    if let last, shouldCancel(last.segment) { self.last = nil }
    for (segment, job) in jobs where shouldCancel(segment) {
      jobs.removeValue(forKey: segment)
      job.task.cancel()
    }
  }
}

/// 辅助功能读不到正文时的兜底（实测：微信、Zed）。截图只在内存里，识别完就丢。
/// 需要录屏权限；没有权限时什么都不做。
final class OCRReader {
  var granted: Bool { CGPreflightScreenCaptureAccess() }
  struct WindowRead {
    // Only nil means the previous successful read already added these pixels.
    let lines: [OCRLine]?
    let frame: WindowOCRFrame?
  }

  static func readWindow(_ image: CGImage, size: CGSize, previous: WindowOCRFrame?, reuse: Bool = true,
                         check: WindowTextCheck? = nil, recognize: (CGImage, CGSize) throws -> [OCRLine] = lines(in:size:)) throws -> WindowRead {
    try Task.checkCancellation()
    let frame = reuse ? autoreleasepool { WindowOCRFrame(image, size: size) } : nil
    if let frame, frame == previous { return WindowRead(lines: nil, frame: frame) }
    let result: [OCRLine]
    if let frame, let check {
      result = try check.read(frame) { try recognize(image, size) }
    } else {
      result = try recognize(image, size)
    }
    return WindowRead(lines: result, frame: result.isEmpty ? nil : frame)
  }

  /// 截图相对窗口点尺寸的最大放大倍数（Retina 屏 2 倍即原生分辨率）。
  var maxScale: CGFloat = 2

  func requestAccess() { _ = CGRequestScreenCaptureAccess() }

  /// 找到 pid 下与 AX 窗口 frame 最接近的屏幕窗口，截图并识别。回调在任意线程。
  func recognize(pid: pid_t, frame: CGRect?, completion: @escaping (_ lines: [String], _ ms: Int) -> Void) {
    recognizeLines(pid: pid, frame: frame, previous: nil, reuse: false) { result, _, ms in
      completion(result.lines?.map(\.text) ?? [], ms)
    }
  }

  /// 只在已接收过识别结果的同一段内比较画面。带编辑区时仍逐次按当前布局过滤。
  @discardableResult
  func recognizeLines(pid: pid_t, frame: CGRect?, previous: WindowOCRFrame?, reuse: Bool,
                      check: WindowTextCheck? = nil, completion: @escaping (WindowRead, CGSize, Int) -> Void) -> Task<Void, Never> {
    let started = Date()
    return Task.detached(priority: .utility) {
      do {
        guard let (image, window) = try await self.capture(pid: pid, frame: frame) else {
          completion(WindowRead(lines: [], frame: nil), .zero, 0); return
        }
        let result = try Self.readWindow(image, size: window.size, previous: previous, reuse: reuse, check: check)
        completion(result, window.size, Int(Date().timeIntervalSince(started) * 1000))
      } catch {
        completion(WindowRead(lines: [], frame: nil), .zero, Int(Date().timeIntervalSince(started) * 1000))
      }
    }
  }

  /// 只截图，不识字。
  func capture(pid: pid_t, frame: CGRect, completion: @escaping ((image: CGImage, window: CGRect)?) -> Void) -> Task<Void, Never> {
    Task.detached(priority: .utility) { completion(try? await self.capture(pid: pid, frame: frame)) }
  }

  /// 截当前桌面上的一个窗口，返回图和窗口在屏幕上的位置。
  func capture(pid: pid_t, frame: CGRect?, requiredWindow: CGWindowID? = nil, windowRank: ((String) -> Int?)? = nil) async throws -> (image: CGImage, window: CGRect)? {
    try Task.checkCancellation()
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    let candidates = content.windows.filter { $0.owningApplication?.processID == pid && $0.windowLayer == 0 && $0.frame.width > 80 }
    // 不知道窗口位置时取最大的那个（主窗口），不取图片查看器、小浮窗。
    func distance(_ w: SCWindow) -> CGFloat {
      guard let f = frame else { return -w.frame.width * w.frame.height }
      return abs(w.frame.minX - f.minX) + abs(w.frame.minY - f.minY) + abs(w.frame.width - f.width) + abs(w.frame.height - f.height)
    }
    let ranked = candidates.compactMap { w in (windowRank ?? { _ in 0 })(w.title ?? "").map { (window: w, rank: $0) } }
    guard let win = ranked.min(by: { ($0.rank, distance($0.window)) < ($1.rank, distance($1.window)) })?.window else { return nil }
    if let requiredWindow {
      guard win.windowID == requiredWindow, distance(win) < 6 else { return nil }
    }
    let filter = SCContentFilter(desktopIndependentWindow: win)
    let cfg = SCStreamConfiguration()
    let scale = min(maxScale, 3000 / max(win.frame.width, 1))
    cfg.width = Int(win.frame.width * scale)
    cfg.height = Int(win.frame.height * scale)
    cfg.showsCursor = false
    try Task.checkCancellation()
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
    try Task.checkCancellation()
    return (image, win.frame)
  }

  // Window OCR, visual screening and chat reads can overlap. Keep only one
  // full-size Vision text request live, releasing its scratch images before
  // starting the next. No capture, callback or main-thread hop holds the lock.
  private static let recognition = NSLock()

  static func lines(in image: CGImage, size: CGSize) throws -> [OCRLine] {
    try recognition.withLock {
      try Task.checkCancellation()
      return try autoreleasepool { try recognizeText(in: image, size: size) }
    }
  }

  private static func recognizeText(in image: CGImage, size: CGSize) throws -> [OCRLine] {
    let request = VNRecognizeTextRequest()
    request.preferBackgroundProcessing = true
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage: image).perform([request])
    let W = Double(size.width), H = Double(size.height)
    // Vision 按从上到下返回；坐标是归一化的、原点在左下，换成窗口内的点。
    return (request.results ?? []).compactMap { o -> OCRLine? in
      guard let c = o.topCandidates(1).first, c.confidence >= 0.3 else { return nil }
      let text = c.string.trimmingCharacters(in: .whitespaces)
      guard !text.isEmpty else { return nil }
      let b = o.boundingBox
      return OCRLine(text, minX: b.minX * W, maxX: b.maxX * W, y: (1 - b.maxY) * H, height: b.height * H)
    }
  }
}
