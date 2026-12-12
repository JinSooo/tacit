// A synthetic-only experiment with the production AAC codec and encrypted Mac audio store.
// No user paths, recordings, keys or permission prompts.
import AudioStore
import CollectorCore
import CryptoKit
import Foundation

let rate = 16_000, cut = 38_400..<57_600 // [2.4s, 3.6s)
let count = 6 * rate

func peak(_ samples: [Float], _ range: Range<Int>) -> Float {
  range.reduce(Float.zero) { max($0, abs(samples[$1])) }
}

// The synthetic reference can tell us the codec's delay. Real recordings don't have this marker.
func align(_ decoded: [Float], to reference: [Float]) -> ([Float], Int) {
  precondition(decoded.count >= count)
  var lag = 0, score = -Float.infinity
  for shift in 0...4096 {
    var correlation = Float.zero
    for i in 4_000..<5_024 { correlation += reference[i] * decoded[i + shift] }
    if correlation > score { score = correlation; lag = shift }
  }
  precondition(lag + count <= decoded.count && score > 1)
  return (Array(decoded[lag..<(lag + count)]), lag)
}

func experiment() throws {
  let manager = FileManager.default
  let dir = manager.temporaryDirectory.appendingPathComponent("synthetic-cut-" + UUID().uuidString)
  try manager.createDirectory(at: dir, withIntermediateDirectories: false)
  defer { try? manager.removeItem(at: dir) }
  let key = SymmetricKey(size: .bits256)
  let store = try AudioStore(dataDirectory: dir, key: key)
  let start = Date(timeIntervalSince1970: 1_790_000_000)
  let meta = AudioMetadata(start: start)
  for file in ["mic-0001.enc", "sys-0001.enc"] {
    var random: UInt32 = file.hasPrefix("mic") ? 47 : 91
    let signal: [Float] = (0..<count).map { index in
      random = random &* 1_664_525 &+ 1_013_904_223
      if (4_000..<5_024).contains(index) { return (Float(random) / Float(UInt32.max) - 0.5) * 0.6 }
      return Float(sin(Double(index) * (cut.contains(index) ? 0.42 : 0.18)) * 0.25)
    }
    let original = try AudioCodec.encode(signal)
    try store.writeSegment(original, file: file, meta: meta)
    let path = try store.directory(for: meta).appendingPathComponent(file)
    let oldCiphertext = try Data(contentsOf: path)
    precondition(oldCiphertext.range(of: original) == nil)
    let decoded = try AudioCodec.decode(store.readSegment(file, meta: meta))
    var (pcm, firstLag) = align(decoded, to: signal)
    precondition(peak(pcm, cut) > 0.1)
    for i in cut { pcm[i] = 0 }
    precondition(peak(pcm, cut) == 0)
    try store.writeSegment(AudioCodec.encode(pcm), file: file, meta: meta)
    let newCiphertext = try Data(contentsOf: path)
    precondition(oldCiphertext != newCiphertext)
    let reopened = try AudioStore(dataDirectory: dir, key: key)
    let updated = try AudioCodec.decode(reopened.readSegment(file, meta: meta))
    let (samples, secondLag) = align(updated, to: pcm)
    let interior = (cut.lowerBound + 2048)..<(cut.upperBound - 2048)
    precondition(peak(samples, interior) < 0.001)
    precondition(peak(samples, 8_000..<16_000) > 0.1 && peak(samples, 64_000..<80_000) > 0.1)
    print("track=\(file.prefix(3)) input=\(count) firstDecoded=\(decoded.count) firstLag=\(firstLag) secondLag=\(secondLag) mutedPeak=\(peak(samples, cut)) interiorPeak=\(peak(samples, interior))")
  }
}

try experiment()
