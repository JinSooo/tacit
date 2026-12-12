import CollectorCore
import Foundation

/// Times are integer microseconds on one authenticated timeline. Each block
/// supplies its own clock, including duplicate coverage and echo-only tracks.
public enum SegmentRange {
  public struct Anchor: Codable, Equatable, Sendable {
    public let us: Int64
    public let frame: Int
    public init(_ us: Int64, _ frame: Int) { self.us = us; self.frame = frame }
  }

  public struct Line: Sendable {
    public let root: String
    public let index: Int
    public let startUs, endUs: Int64?
    public init(root: String, index: Int, startUs: Int64?, endUs: Int64?) {
      self.root = root; self.index = index; self.startUs = startUs; self.endUs = endUs
    }
  }

  public static func frames(_ span: Range<Int64>, anchors: [Anchor], otherBound: [Anchor]? = nil) throws -> Range<Int> {
    guard !span.isEmpty else { throw SegmentCutError.invalidRange }
    guard anchors.count >= 2, let first = anchors.first, let last = anchors.last, first.frame >= 0,
          first.us <= span.lowerBound, last.us >= span.upperBound else { throw SegmentCutError.needsReview }
    for (a, b) in zip(anchors, anchors.dropFirst()) {
      guard a.us < b.us, a.frame < b.frame, !b.us.subtractingReportingOverflow(a.us).overflow else {
        throw SegmentCutError.needsReview
      }
    }
    // Positive, monotone slopes make the union across intermediate anchors
    // contiguous. Full-width product avoids losing a sample at large offsets.
    func boundary(_ time: Int64, roundUp: Bool) throws -> Int {
      for (a, b) in zip(anchors, anchors.dropFirst()) where time <= b.us {
        let product = (time - a.us).multipliedFullWidth(by: Int64(b.frame - a.frame))
        let (q, r) = (b.us - a.us).dividingFullWidth(product)
        return a.frame + Int(q) + (roundUp && r != 0 ? 1 : 0)
      }
      throw SegmentCutError.needsReview
    }
    let result = try boundary(span.lowerBound, roundUp: false)..<boundary(span.upperBound, roundUp: true)
    if let otherBound, try frames(span, anchors: otherBound) != result { throw SegmentCutError.needsReview }
    return result
  }

  public static func expand(_ selection: Range<Int64>, lines: [Line], linkedRoots: Set<String>,
                            scene: Range<Int64>, clocks: [[Anchor]] = []) throws -> Range<Int64> {
    guard !selection.isEmpty else { throw SegmentCutError.invalidRange }
    guard selection.clamped(to: scene) == selection, !linkedRoots.isEmpty else { throw SegmentCutError.needsReview }
    var seen: [String: Set<Int>] = [:]
    var spans: [Range<Int64>] = []
    for line in lines where linkedRoots.contains(line.root) {
      guard line.index >= 0, seen[line.root, default: []].insert(line.index).inserted,
            let start = line.startUs, let end = line.endUs, start < end,
            scene.lowerBound <= start, end <= scene.upperBound else { throw SegmentCutError.needsReview }
      spans.append(start..<end)
    }
    guard Set(seen.keys) == linkedRoots, spans.contains(where: { $0.overlaps(selection) }) else {
      throw SegmentCutError.needsReview
    }
    func sharesSample(_ a: Range<Int64>, _ b: Range<Int64>) throws -> Bool {
      for clock in clocks {
        guard let first = clock.first, let last = clock.last, first.us < last.us else { throw SegmentCutError.needsReview }
        let window = first.us..<last.us
        let left = a.clamped(to: window), right = b.clamped(to: window)
        if !left.isEmpty, !right.isEmpty, try frames(left, anchors: clock).overlaps(frames(right, anchors: clock)) {
          return true
        }
      }
      return false
    }
    var cut = selection
    while true {
      let previous = cut
      for span in spans where span.lowerBound < cut.lowerBound || span.upperBound > cut.upperBound {
        if try cut.overlaps(span) || sharesSample(cut, span) {
          cut = min(cut.lowerBound, span.lowerBound)..<max(cut.upperBound, span.upperBound)
        }
      }
      if previous == cut { break }
    }
    guard cut != scene else { throw SegmentCutError.wholePreviewRequired }
    return cut
  }
}

/// LF coordinates for the original accepted root. The hub owns the mapping
/// from surviving original ordinals to replacement roots and revisions.
public struct SegmentLocator: Codable, Sendable, Equatable {
  public let index: Int
  public let file: String
  public let frames: Range<Int>
}

extension AudioStore {
  package func saveSegmentLocators(_ lines: [TranscriptLine], for meta: AudioMetadata, rootID: String) throws {
    guard AudioPolicy.validID(rootID), !lines.isEmpty else { throw SegmentCutError.needsReview }
    let dir = try directory(for: meta)
    let disk = CutDisk(directory: dir, key: key)
    let locators = try WorkerLogic.orderedTranscript(lines).enumerated().map { offset, line -> SegmentLocator in
      guard let range = line.clipFrames, !line.text.contains(where: { $0.isNewline }),
            meta.segments.contains(where: { $0.file == line.segment.file && $0.track == line.segment.track }) else {
        throw SegmentCutError.needsReview
      }
      let evidence = try timing(line.segment.file, on: disk)
      // Legacy transcription includes the trailing AAC padding. It is not speech.
      let valid = range.clamped(to: 0..<evidence.input)
      guard !valid.isEmpty, range.lowerBound >= 0, range.upperBound <= evidence.input + evidence.trailing,
            evidence.leading == WorkerLogic.aacPriming else { throw SegmentCutError.needsReview }
      return .init(index: offset, file: line.segment.file, frames: valid)
    }
    let encrypted = try disk.seal(JSONEncoder().encode(locators), "locators/" + rootID)
    try encrypted.write(to: dir.appendingPathComponent(".cut-lines"), options: .atomic)
  }

  func locators(on disk: CutDisk, rootID: String) throws -> [SegmentLocator] {
    guard let bytes = try? disk.bytes(disk.directory.appendingPathComponent(".cut-lines")),
          let plain = try? disk.openBox(bytes, "locators/" + rootID),
          let lines = try? JSONDecoder().decode([SegmentLocator].self, from: plain), !lines.isEmpty else {
      throw SegmentCutError.needsReview
    }
    return lines
  }
}
