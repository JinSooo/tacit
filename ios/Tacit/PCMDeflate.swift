import Foundation

// Same lossless payload as Android. Only finished local recordings opt in.
// Take checkpoints and portable archives keep their original representation.
enum PCMDeflate {
  static let localRecording = CodingUserInfoKey(rawValue: "localRecording")!
  private static let maxBytes = PCM.rate * 31 * 2

  static func pack(_ pcm: Data) -> Data? { PCMDelta.pack(pcm, maxBytes: maxBytes) }

  static func unpack(_ packed: Data) throws -> Data {
    guard let pcm = PCMDelta.unpack(packed, maxBytes: maxBytes) else { throw LocalError.damaged }
    return pcm
  }
}
