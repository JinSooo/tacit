@testable import AudioAnalysis
import Foundation
import Testing
@testable import ra_audio_worker

private struct WatchFixtures: Decodable {
  struct Example: Decodable {
    let name: String
    let frames: Int
    let manual: Bool
    let owner: [Float]?
    let threshold: Double?
    let speech: [[Double]]
    let matched: Int
    let state: String
    let lines: [Bounds]
    let silence: Bool?
    let levels: [[Int]]?
    let noise: Bool?
    let pattern: String?
    let tone: Int?
    let island: [Int]?

    func syntheticPCM() -> WatchPCM {
      var signal = [Int16](repeating: silence == true ? 0 : 1, count: frames)
      for span in levels ?? [] {
        for i in span[0]..<span[1] { signal[i] = Int16(span[2]) }
      }
      if noise == true {
        var seed: UInt32 = 1
        for i in signal.indices {
          seed = 1_664_525 &* seed &+ 1_013_904_223
          let x = Int16(seed >> 24) - 128
          signal[i] *= x == 0 ? 1 : x
        }
      }
      if pattern == "colored" {
        let original = signal
        for i in signal.indices { signal[i] = original[max(0, i - 3)...i].reduce(0, +) }
      } else if pattern == "highpass" {
        for i in (1..<frames).reversed() { signal[i] -= signal[i - 1] }
      } else if pattern == "pulse" {
        for i in signal.indices {
          let gain = 1.0 + 0.7 * sin(6 * Double.pi * Double(i) / 16_000)
          signal[i] = Int16((Double(signal[i]) * gain).rounded())
        }
      }
      if let tone {
        let step = 2 * Double.pi * Double(tone) / 16_000
        for i in signal.indices { signal[i] += Int16((512 * sin(Double(i) * step)).rounded()) }
      }
      if let island {
        let step = 2 * Double.pi * Double(island[2]) / 16_000
        for i in island[0]..<island[1] { signal[i] += Int16((Double(island[3]) * sin(Double(i) * step)).rounded()) }
      }
      return WatchPCM(signal.withUnsafeBytes { Data($0) })
    }
  }
  struct Bounds: Decodable {
    let start, end: Int
    let speaker: String
    init(from decoder: Decoder) throws {
      var values = try decoder.unkeyedContainer()
      start = try values.decode(Int.self)
      end = try values.decode(Int.self)
      speaker = try values.decode(String.self)
    }
  }
  let cases: [Example]
  struct Answer: Decodable {
    let attack, halfPeriod, middleHalfPeriod: Int?
    let name: String
    let level, voiced, offset, rawMS: Int?
    let movedMS: Int?
    let movedWord: String?
    let ambient, highFrequency, assigned: Bool?
    let replies: [String]
    let expected: String
  }
  struct Timing: Decodable {
    let text: String
    let lastMS: [Int?]
    let seconds: Int?
    let onsetClick, syllableAt, burstAt: Int?
    let toneBursts: [[Int]]?
    let punctuationAt: [Int]?
    let rawWord: String?
    let probeWords: [String]?
    let rawMS: Int?
    let detected, modulated, rattle, softOnset: Bool?
    let show: Bool
  }
  let timing: [Timing]
  let shortAnswers: [Answer]
  let invalidHeaders: [String]

  static func load() throws -> Self {
    let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/watch-worker.json")
    return try JSONDecoder().decode(Self.self, from: Data(contentsOf: path))
  }
}

private func watchVector(_ prefix: [Float]) -> [Float] {
  prefix + Array(repeating: 0, count: 512 - prefix.count)
}

@Test func watchAudioUsesIndependentUnpaddedSpeechForConsent() throws {
  for sample in try WatchFixtures.load().cases {
    let message = Comment(rawValue: sample.name)
    let header = WatchAudio.Header(v: 1, frames: sample.frames, manual: sample.manual,
      owner: sample.owner.map { WatchAudio.Owner(vector: watchVector($0), threshold: sample.threshold ?? 0.49) })
    let pcm = sample.syntheticPCM()
    let models = FakeModels()
    var embeddings = [[Float]]()
    let detected = sample.speech.map { item -> Range<Int> in
      let span = Int(item[0])..<Int(item[1])
      if span.count >= 8000 {
        let vector = watchVector(item.dropFirst(2).map(Float.init))
        embeddings += repeatElement(vector, count: (span.count + 47_999) / 48_000)
      }
      return span
    }
    models.vector = { window in
      #expect(!window.isEmpty && window.count <= 48_000, message)
      return embeddings.isEmpty ? [] : embeddings.removeFirst()
    }
    let result = try WatchAudio.process(header, pcm, models: { models }) { detected }
    #expect(result.state == sample.state, message)
    #expect(result.matched_frames == sample.matched, message)
    #expect(result.lines == sample.lines.map {
      WatchAudio.Line(start: $0.start, end: $0.end, speaker: $0.speaker, text: "合成测试文字")
    }, message)
    #expect(models.transcriptions == sample.lines.count, message)
    if header.owner == nil && !header.manual { #expect(models.embeddings == 0) }
    else { #expect(embeddings.isEmpty, message) }
  }
}

private func watchRead(_ bytes: Data) throws -> (WatchAudio.Header, WatchPCM) {
  let pipe = Pipe()
  try pipe.fileHandleForWriting.write(contentsOf: bytes)
  try pipe.fileHandleForWriting.close()
  return try WatchAudio.read(pipe.fileHandleForReading)
}

@Test func watchAudioOnlyQuestionsUnsupportedWordsInUndetectedGaps() throws {
  for test in try WatchFixtures.load().timing {
    var source = [Int16](repeating: 32, count: (test.seconds ?? 1) * 16000)
    if test.seconds != nil {
      for i in source.indices where !i.isMultiple(of: 2) { source[i] = -32 }
    }
    if test.modulated == true || test.rattle == true || test.softOnset == true {
      var seed: UInt32 = 31
      for i in source.indices {
        seed = seed &* 1_664_525 &+ 1_013_904_223
        let noise = Int16(seed >> 26) - 32
        if test.softOnset == true {
          let period = (i / 800).isMultiple(of: 2) ? 32 : 64
          let wave = (i % period - period / 2) * 32 / period
          source[i] = noise / 2 + (i < 6000 ? 0 : Int16(wave))
        } else if test.rattle == true {
          source[i] = Int16(i % 32 - 16) + noise / 2
        } else {
          source[i] = (6000..<9200).contains(i) ? Int16(i % 80 - 40) : noise
        }
      }
    }
    if let click = test.onsetClick {
      for i in source.indices {
        source[i] = i < 6000 ? Int16(i % 80 - 40) / 2 : (i.isMultiple(of: 2) ? 1 : -1)
      }
      source[click] = 1800
    }
    if let start = test.syllableAt {
      for i in start..<(start + 6144) { source[i] = (i / 40).isMultiple(of: 2) ? 256 : -256 }
    }
    if let start = test.burstAt {
      var seed: UInt32 = 31
      for i in start..<(start + 6144) {
        seed = seed &* 1_664_525 &+ 1_013_904_223
        source[i] = Int16(seed >> 22) - 512
      }
    }
    if let bursts = test.toneBursts {
      source = [Int16](repeating: 0, count: source.count)
      for span in bursts {
        let level = Int16(span[2])
        for i in span[0]..<span[1] { source[i] = (i / 40).isMultiple(of: 2) ? level : -level }
      }
    }
    let pcm = WatchPCM(source.withUnsafeBytes { Data($0) })
    let header = WatchAudio.Header(v: 1, frames: source.count, manual: true, owner: nil)
    let models = FakeModels()
    models.text = { _ in test.text }
    models.originalTiming = test.rawMS.map { .word(test.rawWord ?? test.text, at: Float($0) / 1000) }
    var count = 0
    models.lastWord = { input in
      guard count < test.lastMS.count else { Issue.record("Unexpected timing check"); return nil }
      let lead = [11520, 21120, 4800][count]
      #expect(input.count == lead + source.count + [3200, 3840, 0][count])
      #expect(input.prefix(lead).allSatisfy { $0 == 0 })
      #expect(Array(input.dropFirst(lead).prefix(source.count)) == pcm.samples(0..<source.count))
      #expect(input.dropFirst(lead + source.count).allSatisfy { $0 == 0 })
      defer { count += 1 }
      if test.punctuationAt?.contains(count) == true { return .punctuation }
      let word = test.probeWords?[count] ?? test.rawWord ?? test.text
      return test.lastMS[count].map { .word(word, at: Float($0) / 1000) }
    }
    let result = try WatchAudio.process(header, pcm, models: { models }) { test.detected == true ? [0..<4800] : [] }
    let note = Comment(rawValue: "\(test.text) \(test.lastMS)")
    #expect(count == test.lastMS.count, note)
    #expect(result.lines.map(\.text) == (test.show ? [test.text] : []), note)
    #expect(result.matched_frames == 0)
  }
}

@Test func watchAudioShortAnswersNeverChangeTheSourceOrInventNumbers() throws {
  for sample in try WatchFixtures.load().shortAnswers {
    let message = Comment(rawValue: sample.name)
    let level = Int16(sample.level ?? 64)
    let offset = sample.offset ?? 9600
    let assigned = sample.assigned == true
    let frames = assigned ? 336_000 : (sample.ambient == true ? 48_000 : 32_000)
    var source = [Int16](repeating: 0, count: frames)
    func put(_ span: Range<Int>, _ amplitude: Int16) {
      for i in span {
        let pitched = sample.highFrequency != true && i - span.lowerBound < (sample.attack ?? span.count)
        let third = span.count / 3
        let middle = span.lowerBound != 0 && (third..<(2 * third)).contains(i - span.lowerBound)
        let period = middle ? (sample.middleHalfPeriod ?? sample.halfPeriod) : sample.halfPeriod
        let halfPeriod = pitched ? (period ?? 40) : 1
        source[i] = (i / halfPeriod).isMultiple(of: 2) ? amplitude : -amplitude
      }
    }
    if sample.ambient == true {
      put(0..<frames, 64)
      if sample.voiced == nil { put(14_400..<17_600, 96) }
      let onset = sample.offset ?? 19_200
      put(onset..<(onset + (sample.voiced ?? 9600)), Int16(sample.level ?? 256))
    } else { put(offset..<(offset + (sample.voiced ?? 4800)), level) }
    let pcm = WatchPCM(source.withUnsafeBytes { Data($0) })
    let models = FakeModels()
    var calls = sample.replies[...]
    models.originalTiming = sample.rawMS.map { .word(sample.replies[0], at: Float($0) / 1000) }
    var checked = false
    models.lastWord = { input in
      guard input.count == source.count + 4800 else { return nil }
      #expect(!checked && input.prefix(4800).allSatisfy { $0 == 0 }, message)
      #expect(input.dropFirst(4800).elementsEqual(source.map { Float($0) / 32768 }), message)
      checked = true
      return sample.movedMS.map { .word(sample.movedWord ?? sample.replies[0], at: Float($0) / 1000) }
    }
    var attempts = [[Float]]()
    models.text = { input in
      #expect(input.count >= 8000, message)
      if attempts.isEmpty { #expect(input == source.map { Float($0) / 32768 }, message) }
      #expect(!attempts.contains(input), message)
      attempts.append(input)
      return calls.popFirst() ?? (assigned ? "来了。" : "unexpected")
    }
    let owner = WatchAudio.Owner(vector: watchVector([1]), threshold: 0.5)
    let header = WatchAudio.Header(v: 1, frames: frames, manual: !assigned, owner: assigned ? owner : nil)
    let result = try WatchAudio.process(header, pcm, models: { models }) { assigned ? [16_000..<frames] : [] }
    #expect(models.transcriptions == sample.replies.count, message)
    if sample.movedMS != nil { #expect(checked, message) }
    #expect(result.matched_frames == (assigned ? 320_000 : 0), message)
    let expected = WatchAudio.Line(start: 0, end: frames, speaker: assigned ? "我" : "对方", text: sample.expected)
    #expect(result.lines == (sample.expected.isEmpty ? [] : [expected]), message)
    #expect(result.state == (sample.expected.isEmpty ? "empty" : "ready"), message)
    #expect(pcm.samples(0..<source.count) == source.map { Float($0) / 32768 }, message)
  }
}

@Test func watchAudioFramingRequiresExactBytesAndValidHeaders() throws {
  for raw in try WatchFixtures.load().invalidHeaders {
    #expect(throws: (any Error).self) { try WatchAudio.Header.parse(Data(raw.utf8)) }
  }
  let json = Data(#"{"v":1,"frames":2,"manual":true,"owner":null}"#.utf8)
  let valid = Data([0, 0, 0, UInt8(json.count)]) + json + Data([0, 128, 255, 127])
  let (header, pcm) = try watchRead(valid)
  #expect(header.manual && pcm.frames == 2)
  #expect(pcm.samples(0..<2) == [-1, Float(32767) / 32768])
  for invalid in [Data(), Data([0, 0, 0]), Data([0, 0, 0, 0]), Data([0, 0, 64, 1]),
                  Data([255, 255, 255, 255]), Data([0, 0, 0, 1, 255]), Data(valid.dropLast()),
                  valid + Data([0])] {
    #expect(throws: (any Error).self) { try watchRead(invalid) }
  }
}

@Test func watchAudioRejectsBadVoiceprints() throws {
  func parse(_ vector: [Float], _ threshold: Double) throws -> WatchAudio.Header {
    let data = try JSONSerialization.data(withJSONObject: [
      "v": 1, "frames": 28_800_000, "manual": false, "owner": ["vector": vector, "threshold": threshold]
    ])
    return try WatchAudio.Header.parse(data)
  }
  let vector = watchVector([1])
  #expect(try parse(vector, 0.49).owner?.vector == vector)
  for bad in [watchVector([]), vector + [1], [1]] {
    #expect(throws: (any Error).self) { try parse(bad, 0.49) }
  }
  for threshold in [-1, 0, 1.1] {
    #expect(throws: (any Error).self) { try parse(vector, threshold) }
  }
}

@Test func watchAudioSuppressesBlankTextRedactsAndRejectsPartialFailure() throws {
  let header = WatchAudio.Header(v: 1, frames: 32_000, manual: true, owner: nil)
  let pcm = WatchPCM(Data(repeating: 1, count: 64_000))
  let models = FakeModels()
  models.text = { _ in "  \n " }
  let blank = try WatchAudio.process(header, pcm, models: { models }) { [] }
  #expect(blank.state == "empty" && blank.lines.isEmpty)
  models.text = { _ in " …。！? " }
  let punctuation = try WatchAudio.process(header, pcm, models: { models }) { [] }
  #expect(punctuation.state == "empty" && punctuation.lines.isEmpty)
  models.text = { _ in "好。" }
  let word = try WatchAudio.process(header, pcm, models: { models }) { [] }
  #expect(word.state == "ready" && word.lines.first?.text == "好。")
  models.text = { _ in "4" }
  let digit = try WatchAudio.process(header, pcm, models: { models }) { [] }
  #expect(digit.state == "ready" && digit.lines.first?.text == "4")
  models.text = { _ in "密码是987654" }
  let redacted = try WatchAudio.process(header, pcm, models: { models }) { [] }
  #expect(redacted.lines.first?.text.contains("[已脱敏:") == true)
  #expect(redacted.lines.first?.text.contains("987654") == false)
  var calls = 0
  models.afterTranscribe = {
    calls += 1
    if calls == 2 { throw WorkerError.transcription }
  }
  #expect(throws: WorkerError.transcription) {
    try WatchAudio.process(header, pcm, models: { models }) { [0..<16_000, 16_000..<32_000] }
  }
  #expect(calls == 2)
  models.text = { _ in String(repeating: "x", count: 2 * 1024 * 1024 + 1) }
  #expect(throws: WorkerError.recordTooLarge) { try WatchAudio.process(header, pcm, models: { models }) { [] } }
}
