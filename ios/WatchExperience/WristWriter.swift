import AVFoundation
import Foundation
import Synchronization
#if os(iOS)
@testable import Tacit
#endif

/// AVAudioEngine owns each callback buffer. Copy the mono input immediately,
/// bound the backlog and do conversion, encryption and sync on a serial queue.
final class WristWriter: @unchecked Sendable {
  enum Issue: Error, Equatable { case input, storage, interrupted }
  enum Event { case saved(frames: Int64), sealed, failed(Issue) }
  struct Completion {
    let frames: Int64
    let lastSaved: UUID?
    let issue: Issue?
    let interruption: UUID?
    var speech: WristSpeechEstimate?
  }

  static let segmentFrames = 30 * 60 * WristTransfer.rate
  private static let batchFrames = 4096
  // This writer's first file ID scopes its callbacks. A resumed writer has
  // a new ID but keeps the offline binding across all subsequent cuts.
  let id: UUID
  private let box: WristOutbox
  private var capture: WristOutbox.Capture?
  private let start: Date
  private let recipient: Data?
  private let recording: UUID?
  private let scene: UUID?
  private let segmentFrames: Int
  private let speech: WristSpeechMonitor?
  private var draft: WristDraft?
  private var completed: Int64 = 0
  private var lastSaved: UUID?
  private var interruption: UUID?
  private var nextSpaceCheck = Int64(30 * WristTransfer.rate)
  private var stoppingForSpace = false
  private let queue = DispatchQueue(label: "top.jinso.tacit.watch.capture", qos: .userInitiated)
  private let copying = DispatchGroup()
  private let backlog = CaptureBacklog()
  private let rejected = Atomic(false)
  private let draining = Atomic(false)
  // A callback can reject input before the main actor receives its event.
  // A low-space drain still preserves the tail but cannot attest to live input.
  var acceptsInput: Bool {
    !draining.load(ordering: .acquiring) && !rejected.load(ordering: .acquiring)
  }
  private let rate: Double
  private let converter: AVAudioConverter
  private var inputBuffer: AVAudioPCMBuffer?
  private let outputBuffer: AVAudioPCMBuffer
  private var canBypassConverter: Bool
  private let event: @Sendable (UUID, Event) -> Void
  private var pending = Data(capacity: WristTransfer.maxBlock + batchFrames * 2)
  private var next: Int64?
  private var silent = 0
  private var heardInput = false
  private var closed = false
  private var issue: Issue?
  private var writeFailed = false

  init(box: WristOutbox, start: Date, recipient: Data?, rate: Double,
       segmentFrames: Int = WristWriter.segmentFrames,
       resumedFrom: UUID? = nil,
       speech: WristSpeechMonitor? = .localEvaluation,
       event: @escaping @Sendable (UUID, Event) -> Void) throws {
    guard (1...Self.segmentFrames).contains(segmentFrames), (8000...192000).contains(rate),
          let input = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1),
          let output = AVAudioFormat(standardFormatWithSampleRate: Double(WristTransfer.rate), channels: 1),
          let converter = AVAudioConverter(from: input, to: output),
          let buffer = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(Self.batchFrames))
    else { throw Issue.input }
    self.rate = rate
    self.converter = converter
    outputBuffer = buffer
    canBypassConverter = rate == Double(WristTransfer.rate)
    self.event = event
    self.box = box
    self.start = start
    self.segmentFrames = segmentFrames
    self.speech = speech
    guard !box.lowSpace else { throw Issue.storage }
    capture = WristOutbox.Capture(box)
    let first = try WristDraft(box: box, start: start, recipient: recipient, resumedFrom: resumedFrom)
    draft = first
    id = first.entry.id
    self.recipient = first.entry.recipient
    recording = first.entry.recording ?? (first.entry.recipient == nil ? id : nil)
    scene = first.entry.scene
  }

  func accept(_ samples: UnsafePointer<Float>?, count: Int, rate: Double, at first: Int64?) {
    copying.enter()
    defer { copying.leave() }
    guard !rejected.load(ordering: .acquiring) else { return }
    guard let samples, (1...65_536).contains(count), rate == self.rate else {
      reject(.input)
      return
    }
    guard backlog.reserve(count) else {
      reject(.storage)
      return
    }
    let copied = Array(UnsafeBufferPointer(start: samples, count: count))
    queue.async {
      defer { self.backlog.release(count) }
      guard !self.closed, self.issue == nil else { return }
      if let first, first > Int64.max - Int64(count) || self.next.map({ first != $0 }) == true {
        self.fail(.interrupted)
        return
      }
      self.next = first.map { $0 + Int64(count) }
      do {
        // Reject the whole callback before a valid-looking prefix can be written.
        guard copied.allSatisfy({ $0.isFinite }) else { throw Issue.input }
        // Wait for a signal before committing initial digital zeros. After
        // that, keep pauses even if stop or interruption is the next event.
        if copied.allSatisfy({ $0 == 0 }) {
          self.silent += count
          if self.heardInput { try self.convert(copied) }
          if self.silent >= Int(rate) * 4 { self.fail(.input) }
          return
        }
        if !self.heardInput, self.silent > 0 {
          try self.convert(Array(repeating: 0, count: self.silent))
        }
        self.heardInput = true
        self.silent = 0
        try self.convert(copied)
      } catch { self.fail(error as? Issue ?? .storage) }
    }
  }

  private func reject(_ problem: Issue) {
    guard !rejected.exchange(true, ordering: .releasing) else { return }
    queue.async { self.fail(problem) }
  }

  private func fail(_ problem: Issue) {
    guard !closed, issue == nil else { return }
    rejected.store(true, ordering: .releasing)
    issue = problem
    event(id, .failed(problem))
  }

  private func convert(_ samples: [Float]?) throws {
    if canBypassConverter {
      guard let samples else { return }
      // Even at 16 kHz the converter can hold a partial batch after a large
      // callback. From then on keep using it, including the final drain.
      if samples.count <= Self.batchFrames { return try samples.withUnsafeBufferPointer(append) }
      canBypassConverter = false
    }
    var input: AVAudioPCMBuffer?
    if let samples {
      let size = AVAudioFrameCount(samples.count)
      if let buffer = inputBuffer, buffer.frameCapacity >= size {
        input = buffer
      } else {
        input = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: size)
        // An initial run of zeros can be much longer than a tap callback.
        if size <= 65_536 { inputBuffer = input }
      }
      guard let input, let channel = input.floatChannelData?[0] else { throw Issue.input }
      input.frameLength = size
      samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: $0.count) }
    }
    let output = outputBuffer
    guard let floats = output.floatChannelData?[0] else { throw Issue.input }
    var supplied = false
    while true {
      var error: NSError?
      output.frameLength = 0
      let status = converter.convert(to: output, error: &error) { _, state in
        guard let input, !supplied else {
          state.pointee = input == nil ? .endOfStream : .noDataNow
          return nil
        }
        supplied = true
        state.pointee = .haveData
        return input
      }
      guard status != .error, error == nil else { throw Issue.input }
      if output.frameLength > 0 {
        let frames = UnsafeBufferPointer(start: floats, count: Int(output.frameLength))
        guard frames.allSatisfy({ $0.isFinite }) else { throw Issue.input }
        try append(frames)
      }
      if status != .haveData || output.frameLength == 0 { break }
    }
  }

  private func append(_ samples: UnsafeBufferPointer<Float>) throws {
    let start = pending.count
    pending.count += samples.count * 2
    pending.withUnsafeMutableBytes { bytes in
      for i in samples.indices {
        let pcm = Int16(max(-32768, min(32767, (samples[i] * 32768).rounded()))).littleEndian
        bytes.storeBytes(of: pcm, toByteOffset: start + i * 2, as: Int16.self)
      }
    }
    // At end of stream finish() drains the filter tail and decides
    // which packet ends an interrupted recording.
    while !closed && !pending.isEmpty && (pending.count >= packetBytes || (frames == 0 && pending.count >= 3200)) {
      try write()
    }
  }

  private var frames: Int64 { completed + Int64(draft?.entry.audio.frames ?? 0) }

  private var packetBytes: Int {
    min(WristTransfer.maxBlock, (segmentFrames - (draft?.entry.audio.frames ?? 0)) * 2)
  }

  private func complete(_ audio: WristManifest?) {
    if let audio {
      completed += Int64(audio.frames)
      lastSaved = audio.id
      interruption = audio.interruption
      // A resume attempt with no audio must leave the preceding pause intact.
      box.trackInterruption(audio.interrupted ? audio.id : nil)
    }
    draft = nil
  }

  private func write() throws {
    do {
      // A full last packet is already durable. Only a following PCM frame
      // proves this is an ordinary cut. Until then finish() (or recovery)
      // can still record an interruption without changing a published file.
      if let draft, draft.entry.audio.frames == segmentFrames {
        complete(try draft.finish(interrupted: false, continuing: true))
        if !closed { event(id, .sealed) }
        return
      }
      let count = min(pending.count, packetBytes)
      // Split only the converted stream. Neither the engine nor the
      // converter restarts, and a stop at the boundary makes no empty file.
      if draft == nil {
        let date = start.addingTimeInterval(Double(completed) / Double(WristTransfer.rate))
        draft = try WristDraft(box: box, start: date, recipient: recipient, recording: recording, scene: scene)
      }
      guard let draft else { throw Issue.storage }
      try draft.append(pending.prefix(count))
      speech?.observe(pending.prefix(count), endingAt: frames)
      // removeFirst advances Data.startIndex for the entire session. Compact
      // the short remainder so a day of PCM cannot overflow an arm64_32 index.
      pending.removeSubrange(pending.startIndex..<(pending.startIndex + count))
    } catch {
      writeFailed = true
      throw Issue.storage
    }
    event(id, .saved(frames: frames))
    if !closed, frames >= nextSpaceCheck, !stoppingForSpace {
      nextSpaceCheck = frames + Int64(30 * WristTransfer.rate)
      if box.lowSpace {
        // Ask the recorder to close the tap, then drain already queued audio
        // into the reserve. A real I/O failure stops appending immediately.
        stoppingForSpace = true
        draining.store(true, ordering: .releasing)
        event(id, .failed(.storage))
      }
    }
  }

  func finish(interrupted: Bool) async throws -> Completion {
    draining.store(true, ordering: .releasing)
    var result: Completion = try await withCheckedThrowingContinuation { continuation in
      // The tap has been removed. An already executing callback can still
      // be copying its buffer before enqueuing the final samples.
      copying.notify(queue: queue) {
        continuation.resume(with: Result {
          guard !self.closed else { throw Issue.storage }
          defer { self.capture = nil }
          self.closed = true
          if self.stoppingForSpace { self.issue = .storage }
          do {
            guard !self.writeFailed else { throw Issue.storage }
            // Flush the converter exactly once, even at a file boundary.
            do { try self.convert(nil) }
            catch Issue.input { self.issue = self.issue ?? .input }
            while !self.pending.isEmpty { try self.write() }
            self.complete(try self.draft?.finish(interrupted: interrupted || self.issue != nil))
          } catch {
            self.issue = .storage
            // The file offset is unknown. Authenticate it on this serial
            // queue, without retrying the same samples or blocking the UI.
            self.complete(try self.draft?.recover())
          }
          return Completion(frames: self.completed, lastSaved: self.lastSaved, issue: self.issue,
                            interruption: self.interruption)
        })
      }
    }
    result.speech = await speech?.finish(at: result.frames)
    return result
  }
}
