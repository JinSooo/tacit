import CryptoKit
import Foundation

struct SegmentDestination: Codable, Equatable {
  let hub: String
  let device: String

  init(_ binding: PhoneBinding) {
    hub = binding.hub
    device = binding.device
  }

  var key: String {
    "segment/device/" + DeviceProtocol.hexEncode(Data(SHA256.hash(data: Data((hub + "\n" + device).utf8))))
  }
}

struct SegmentSpan: Codable, Equatable {
  let from: Int64
  let until: Int64

  var wire: DeviceJSON { .array([.int(from), .int(until)]) }
  func intersects(_ other: Self) -> Bool { from < other.until && other.from < until }

  init(from: Int64, until: Int64) {
    self.from = from
    self.until = until
  }

  init(_ value: DeviceJSON?) throws {
    guard let pair = value?.arrayValue, pair.count == 2, let from = pair[0].intValue,
          let until = pair[1].intValue, from >= 0, until > from else { throw PhoneLinkError.invalidReply }
    self.init(from: from, until: until)
  }
}

// One original root covers one complete PCM blob, including the detector's
// captured onset. Millisecond or second display times never locate samples.
struct SegmentCapture: Codable, Equatable {
  let scene: UUID
  let epoch: Int64
  let start: Int64
  let frames: Int
  let zoneOffset: Int
  let audioDigest: Data

  static func key(_ line: UUID) -> String { "segment/capture/\(line)" }

  static func microseconds(_ date: Date) -> Int64 {
    Int64((date.timeIntervalSince1970 * 1_000_000).rounded())
  }

  static func sampleTime(_ frames: Int) -> Int64 { Int64(frames) * 1_000_000 / Int64(PCM.rate) }

  static func capture(scene: UUID, epoch: Int64?, start: Int64, audio: PCM) -> Self {
    let at = Date(timeIntervalSince1970: Double(start) / 1_000_000)
    return Self(scene: scene, epoch: epoch ?? start, start: start, frames: audio.count,
                zoneOffset: TimeZone.current.secondsFromGMT(for: at), audioDigest: Self.digest(audio))
  }

  static func digest(_ audio: PCM) -> Data { Data(SHA256.hash(data: audio.bytes)) }

  var span: SegmentSpan { SegmentSpan(from: start - epoch, until: start - epoch + Self.sampleTime(frames)) }

  // Preserve all the original UUID bits in the ULID-sized origin field.
  var origin: String {
    var value = "", buffer = 0, bits = 2
    let bytes = withUnsafeBytes(of: scene.uuid) { Array($0) }
    for byte in bytes {
      buffer = (buffer << 8) | Int(byte)
      bits += 8
      while bits >= 5 {
        bits -= 5
        value.append(ULID.alphabet[(buffer >> bits) & 31])
      }
      buffer &= (1 << bits) - 1
    }
    return value
  }

  static func iso(_ micros: Int64, zoneOffset: Int) -> String {
    let fraction = (micros % 1_000_000 + 1_000_000) % 1_000_000
    let seconds = Date(timeIntervalSince1970: Double((micros - fraction) / 1_000_000))
    let zone = TimeZone(secondsFromGMT: zoneOffset) ?? .gmt
    let base = LocalTime.iso(seconds, timeZone: zone)
    let suffixLength = base.hasSuffix("Z") ? 1 : 6
    return base.dropLast(suffixLength) + String(format: ".%06d", Int(fraction)) + base.suffix(suffixLength)
  }

  var startISO: String { Self.iso(start, zoneOffset: zoneOffset) }
  var endISO: String { Self.iso(epoch + span.until, zoneOffset: zoneOffset) }
  var valid: Bool { frames > 0 && frames <= PCM.rate * 60 && start >= epoch }

  // Call immediately before ingest. Legacy rows have no capture evidence.
  @discardableResult
  static func apply(to upload: inout PhoneUpload, vault: Vault) throws -> Bool {
    guard upload.delivery.revision == upload.delivery.root,
          upload.wire["source"] == .string("android.audio"),
          let capture = try vault.load(Self.self, key(upload.id)), capture.valid,
          segmentSingleLine(upload.wire["body"]?.stringValue)
    else { return false }
    upload.wire["t_start"] = .string(capture.startISO)
    upload.wire["t_end"] = .string(capture.endISO)
    return true
  }

  // Call only inside the actor's verified ingest receipt path, for individually
  // accepted roots. An aggregate that can include a duplicate is insufficient.
  static func recordReceipt(_ upload: PhoneUpload, binding: PhoneBinding, vault: Vault) throws {
    guard let capture = try vault.load(Self.self, key(upload.id)), capture.valid,
          upload.wire["source"] == .string("android.audio"),
          upload.delivery.root == upload.delivery.revision,
          upload.wire["t_start"] == .string(capture.startISO), upload.wire["t_end"] == .string(capture.endISO),
          segmentSingleLine(upload.wire["body"]?.stringValue) else { return }
    let owner = SegmentDestination(binding)
    var state = try SegmentLedger.load(vault, owner)
    state.ingested[upload.id] = upload.delivery.fingerprint
    try state.save(vault)
  }
}

func segmentSingleLine(_ body: String?) -> Bool {
  guard let body, !body.isEmpty else { return false }
  return body.unicodeScalars.allSatisfy { !CharacterSet.newlines.contains($0) }
}

struct SegmentRoot {
  let line: SpokenLine
  let talkID: UUID
  let capture: SegmentCapture

  var root: String { line.recordID }
  var id: UUID { line.id }
  var span: SegmentSpan { capture.span }
  var manifest: String {
    let header = "\(capture.origin)|\(root)|\(capture.epoch)|\(capture.start)|\(capture.frames)|"
    return Data(SHA256.hash(data: Data(header.utf8) + capture.audioDigest))
      .base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  var registration: DeviceBody {
    ["v": .int(1), "capability": .string("audio_cut_v1"), "origin": .string(capture.origin),
     "root": .string(root), "generation": .int(0), "manifest": .string(manifest), "start": .string(String(capture.epoch)),
     "span": span.wire, "lines": .array([.object(["line": .int(0), "span": span.wire])]),
     "tracks": .array([.object(["id": .string(root),
                               "anchors": .array([.array([.int(span.from), .int(0)]),
                                                   .array([.int(span.until), .int(Int64(capture.frames))])])])])]
  }

  var anchor: DeviceJSON { .object(["root": .string(root), "revision": .string(root), "line": .int(0)]) }

  func verifyTarget(_ target: DeviceBody, owner: SegmentDestination, generation: Int64) throws {
    guard target["root"] == .string(root), target["revision"] == .string(root),
          target["owner"] == .string(owner.device), target["manifest"] == .string(manifest),
          target["generation"] == .int(generation), target["audio"] == .string("mapped"),
          target["removed"] == .array([.object(["line": .int(0), "span": span.wire])]),
          target["samples"] == .array([.object(["id": .string(root),
                                               "range": .array([.int(0), .int(Int64(capture.frames))])])])
    else { throw PhoneLinkError.invalidReply }
  }
}

struct SegmentScene {
  let roots: [SegmentRoot]
  let generation: Int64
  var origin: String { roots[0].capture.origin }
  var epoch: Int64 { roots[0].capture.epoch }

  func targets(_ cut: SegmentSpan) throws -> [SegmentRoot] {
    let selected = roots.filter { $0.span.intersects(cut) }
    guard !selected.isEmpty, selected.count < roots.count,
          selected.first?.span.from == cut.from, selected.last?.span.until == cut.until,
          selected.allSatisfy({ $0.span.from >= cut.from && $0.span.until <= cut.until })
    else { throw LocalError.changed }
    return selected
  }
}
