// Consume synthetic, four-second PCM windows using the same WAV writer and
// player initializer as ConversationAudio and LocalAudioPlayback. Never play.
import AVFoundation
import CollectorCore
import Foundation

let samples = 16_000 * 4
let bytes = samples * MemoryLayout<Int16>.stride
let input = FileHandle.standardInput
func acknowledge() { FileHandle.standardOutput.write(Data([1])) }
acknowledge()
while true {
  var data = Data()
  while data.count < bytes {
    guard let part = try input.read(upToCount: bytes - data.count), !part.isEmpty else {
      exit(data.isEmpty ? 0 : 1)
    }
    data.append(part)
  }
  try autoreleasepool {
    let floats = data.withUnsafeBytes { buffer in
      (0..<samples).map { i in
        Float(Int16(littleEndian: buffer.loadUnaligned(fromByteOffset: 2 * i, as: Int16.self))) / 32_768
      }
    }
    let player = try AVAudioPlayer(data: WorkerLogic.wav(floats))
    guard player.numberOfChannels == 1, player.format.sampleRate == 16_000,
          abs(player.duration - 4) < 1.0 / 16_000, !player.isPlaying else { exit(2) }
  }
  acknowledge()
}
