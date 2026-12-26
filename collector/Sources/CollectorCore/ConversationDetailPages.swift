import Compression
import CryptoKit
import Foundation

/// Reassemble a single version in memory. Never publish a partially read conversation.
struct ConversationDetailPages {
  private let limit = RawReadMemoryCache.defaultMaxBytes
  private var header: (digest: String, total: Int, length: Int)?
  private var packed = Data()
  private var count = 0

  var cursor: DeviceJSON? {
    header.map { .object(["sha256": .string($0.digest), "offset": .int(Int64(packed.count))]) }
  }

  mutating func append(_ response: DeviceResponsePayload, recordID: String) throws -> DeviceResponsePayload? {
    let invalid = DeviceClientError.invalidEnvelope("谈话详情分页无效")
    guard let field = response.body["detail_page"] else {
      guard header == nil else { throw invalid }
      return response
    }
    count += 1
    guard count <= 128, let page = field.objectValue,
          page["offset"]?.intValue == Int64(packed.count),
          let total = page["total"]?.intValue, (1...Int64(limit)).contains(total),
          let length = page["raw_bytes"]?.intValue, (1...Int64(limit)).contains(length),
          let digest = page["sha256"]?.stringValue, digest.utf8.count == 64,
          let text = page["data"]?.stringValue, let part = Data(base64Encoded: text),
          !part.isEmpty, part.count <= Int(total) - packed.count else { throw invalid }
    let next = (digest, Int(total), Int(length))
    if let header, header != next { throw invalid }
    header = next
    packed.append(part)
    guard packed.count == total else { return nil }
    let actual = SHA256.hash(data: packed).map { String(format: "%02x", $0) }.joined()
    guard actual == digest else { throw invalid }
    // An extra byte detects output longer than the authenticated size.
    let capacity = Int(length) + 1
    var raw = Data(count: capacity)
    let written = raw.withUnsafeMutableBytes { output in
      packed.withUnsafeBytes { input in
        compression_decode_buffer(output.baseAddress!, capacity, input.baseAddress!, input.count, nil, COMPRESSION_ZLIB)
      }
    }
    guard written == length else { throw invalid }
    raw.removeLast()
    guard let body = try? JSONDecoder().decode([String: DeviceJSON].self, from: raw),
          body["record_ids"]?.arrayValue?.contains(.string(recordID)) == true,
          body["records"]?.arrayValue != nil, body["turns"]?.arrayValue != nil else { throw invalid }
    return DeviceResponsePayload(status: response.status, body: body, bodyData: raw)
  }
}
