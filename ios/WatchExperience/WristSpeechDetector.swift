import Accelerate

/// Streaming acoustic evidence only. No speaker identity or transcription.
/// All buffers and noise estimates belong to one writer's analysis queue.
final class WristSpeechDetector {
  enum Activity { case background, uncertain, speech, unexamined }

  static let frameSize = 512 // 32 ms at the writer's 16 kHz, even across file cuts.
  private static let window = vDSP.window(ofType: Float.self, usingSequence: .hanningDenormalized,
                                          count: frameSize, isHalfWindow: false)
  // DCT-II bins are 15.625 Hz wide. Track background power in 250, 500
  // then 1000 Hz bands above 125 Hz. A fan needn't mask a soft answer.
  private static let edges = [8, 24, 40, 56, 72, 104, 136, 168, 200, 264, 328, 392]
  private let transform = vDSP.DCT(count: frameSize, transformType: .II)
  private var input = [Float](repeating: 0, count: frameSize)
  private var windowed = [Float](repeating: 0, count: frameSize)
  private var spectrum = [Float](repeating: 0, count: frameSize)
  private var gradient = [Float](repeating: 0, count: frameSize / 4 - 1)
  private var noise = [Float](repeating: 0, count: edges.count - 1)
  private var previousRise = false

  func reset() {
    previousRise = false
    vDSP.clear(&noise)
  }

  func classify(_ samples: [Int16]) -> Activity {
    guard let transform else { return .unexamined }
    vDSP.convertElements(of: samples, to: &input)
    vDSP.multiply(input, Self.window, result: &windowed)
    transform.transform(windowed, result: &spectrum)

    var strongest: Float = 0
    var second: Float = 0
    for i in noise.indices {
      let power = vDSP.sumOfSquares(spectrum[Self.edges[i]..<Self.edges[i + 1]])
      // Seed from the room, not a fixed microphone gain. Bound the rise so
      // vowels don't immediately become the background. Floor at PCM noise.
      let base = max(4_096, noise[i] == 0 ? power : noise[i])
      let ratio = power / base
      noise[i] = base + (min(power, 3 * base) - base) * (power < base ? 0.09 : 0.025)
      second = max(second, min(strongest, ratio))
      strongest = max(strongest, ratio)
    }

    // These are ratios to each band's background power, not probabilities.
    // Two modest rises can be a distant syllable. Keep them, a single
    // stronger onset or an unvoiced consonant even before confirming voice.
    let voiced = strongest > 4 && hasPitch()
    let rise = voiced || strongest > 5 || second > 3
    let continued = previousRise && rise
    previousRise = rise
    if continued, voiced, second > 2 { return .speech }
    return continued || voiced || strongest > 10 || second > 5 ? .uncertain : .background
  }

  private func hasPitch() -> Bool {
    // Difference of adjacent four-sample averages suppresses DC and rumble.
    // Test normalized autocorrelation at 4 kHz for ~75–445 Hz fundamentals.
    vDSP.downsample(input, decimationFactor: 4, filter: [-1, -1, -1, -1, 1, 1, 1, 1],
                    result: &gradient)
    var energy = 2 * vDSP.sumOfSquares(gradient)
    for lag in 1...53 {
      let first = gradient[lag - 1], last = gradient[gradient.count - lag]
      energy -= first * first + last * last
      guard lag >= 9 else { continue }
      let cross = vDSP.dot(gradient.dropLast(lag), gradient.dropFirst(lag))
      if 2 * cross > 0.5 * max(1, energy) { return true }
    }
    return false
  }
}
