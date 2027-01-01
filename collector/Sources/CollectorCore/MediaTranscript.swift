import Foundation

package extension ImportedMedia.Cue {
  var clock: String { Self.clock(atMs) }
  static func clock(_ milliseconds: Int) -> String {
    let seconds = max(0, milliseconds) / 1000
    return String(format: "%02ld:%02ld:%02ld", seconds / 3600, seconds / 60 % 60, seconds % 60)
  }
}

/// Only replace the generated suffix when it exactly matches the record. In particular, never
/// reinterpret a timestamp the person wrote, or change the text or ranges in a correction.
package struct MediaTranscript: Sendable {
  package let note: String
  package let cues: [ImportedMedia.Cue]
  private let starts: [Int]
  private let end: Int

  package init?(item: ImportedMedia, original: String) {
    guard item.kind != .image, let cues = item.cues, !cues.isEmpty,
          cues.allSatisfy({ $0.atMs >= 0 }) else { return nil }
    var offsets: [Int] = []
    var lines: [String] = []
    var next = 0
    for cue in cues {
      let line = "[\(cue.clock)] \(cue.kind == "ocr" ? "OCR" : "ASR") \(cue.text)"
      offsets.append(next)
      next += line.utf16.count + 1
      lines.append(line)
    }
    let suffix = lines.joined(separator: "\n")
    let text = original as NSString
    let start = text.length - (next - 1)
    guard start >= 0, text.substring(from: start).utf8.elementsEqual(suffix.utf8),
          start == 0 || start >= 2 && text.substring(with: NSRange(location: start - 2, length: 2)) == "\n\n" else { return nil }
    note = start == 0 ? "" : text.substring(to: start - 2)
    self.cues = cues
    starts = offsets.map { start + $0 }
    end = text.length
  }

  package func cue(atUTF16 position: Int) -> ImportedMedia.Cue? {
    guard position < end, let index = starts.lastIndex(where: { $0 <= position }) else { return nil }
    return cues[index]
  }
}
