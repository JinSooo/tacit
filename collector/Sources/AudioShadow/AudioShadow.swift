import AudioAnalysis
import AudioStore
import CollectorCore
import Foundation

struct AudioShadow {
  static func run(
    _ arguments: [String],
    now: Date = Date(),
    openStore: (URL) throws -> AudioStore? = { try AudioStore.openExisting(dataDirectory: $0) },
    makeAnalyzer: (AudioStore, URL) -> AudioAnalyzer
  ) throws {
    let options = try ShadowOptions(arguments)
    let output = try ShadowOutput(dataPath: options.dataPath, outputPath: options.out)
    // A missing path throws from resourceValues; report it as the models directory problem it is.
    guard (try? options.models.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else {
      throw ShadowError.modelsDirectory
    }
    let voiceprint = try options.voiceprint.map(loadVoiceprint)
    let days = options.days ?? savedRetention(in: output.dataDirectory) ?? 7
    var recordings: [ShadowRecording] = []
    if let store = try openStore(output.dataDirectory) {
      let analyzer = makeAnalyzer(store, options.models)
      let inventory: [AudioMetadata]
      do { inventory = try store.conversations(readOnly: true) }
      catch { throw ShadowError.metadata }
      recordings = inventory.filter { !AudioPolicy.shouldDelete($0, now: now, retentionDays: days) }
        .sorted {
          let a = AudioPolicy.date($0.t_start)!, b = AudioPolicy.date($1.t_start)!
          return a == b ? $0.id < $1.id : a < b
        }
        .map { replay($0, analyzer: analyzer, voiceprint: voiceprint, transcribe: options.transcribe) }
    }
    let report = ShadowReport(days: days, transcribe: options.transcribe, voiceprint: voiceprint, recordings: recordings)
    let encoder = JSONEncoder()
    encoder.keyEncodingStrategy = .convertToSnakeCase
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try output.write(encoder.encode(report))
  }

  private static func savedRetention(in directory: URL) -> Int? {
    struct Retention: Decodable { let retention_days: Int }
    let url = directory.appendingPathComponent("collector-audio-state.json")
    guard let properties = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
          properties.isRegularFile == true, properties.isSymbolicLink != true,
          let data = try? Data(contentsOf: url),
          let settings = try? JSONDecoder().decode(Retention.self, from: data),
          (0...365).contains(settings.retention_days) else { return nil }
    return settings.retention_days
  }

  private static func loadVoiceprint(_ url: URL) throws -> Voiceprint {
    struct Input: Decodable { let centroids: [[Float]]; let threshold: Double }
    guard let input = try? JSONDecoder().decode(Input.self, from: Data(contentsOf: url)),
          let first = input.centroids.first, (0...1).contains(input.threshold),
          input.centroids.allSatisfy({ $0.count == 512 && WorkerLogic.unit($0).count == 512 })
    else { throw ShadowError.voiceprint }
    return Voiceprint(vector: first, threshold: input.threshold, additionalCentroids: Array(input.centroids.dropFirst()))
  }

  private static func replay(_ original: AudioMetadata, analyzer: AudioAnalyzer, voiceprint: Voiceprint?,
                             transcribe: Bool) -> ShadowRecording {
    var report = ShadowRecording(original)
    if original.status == .open {
      report.unavailable(.recordingOpen)
      return report
    }
    if original.removing_original_audio == true {
      report.unavailable(.originalAudioRemoved)
      return report
    }

    var meta = original
    meta.segments = analyzer.ordered(meta.segments)
    var music = ShadowMusic()
    let cache: SpeakerCache
    do {
      cache = try analyzer.computeClusters(meta, voiceprint: voiceprint, meetingOnly: meta.hasTimedMeeting,
                                           observeMusic: { music.observe($0) })
    } catch {
      report.unavailable(error is WorkerError ? .inferenceUnavailable : .audioUnavailable)
      return report
    }
    music.keptByVoiceprint = cache.musicVoiceprintCheck?.matchedSegments.count ?? 0
    let rejected = cache.musicSegments?.count ?? 0
    music.taggedSegments = rejected + music.keptByVoiceprint
    report.music = music

    do {
      let samples = try analyzer.outsideMeetingSamples(meta)
      report.meeting.outsideMicrophoneSeconds = Double(samples.mic) / 16_000
      report.meeting.excludedSystemSeconds = meta.hasMeetingContext ? Double(samples.sys) / 16_000 : 0
    } catch {
      report.meeting.boundaryUnavailableReason = .audioUnavailable
    }

    let before = analyzer.initialAdmission(meta, cache: cache, voiceprint: voiceprint)
    report.newDecision.beforeTranscription = before
    if before == .waiting_me {
      report.newDecision.status = before
      report.newDecision.reason = .voiceprintUnconfirmed
    } else if before == .skipped {
      report.newDecision.status = before
      report.newDecision.reason = rejected > 0 && rejected == report.tracks.mic.segments ? .music : .noMatchingSelfSpeaker
    } else if meta.hasMeetingContext {
      report.newDecision.status = before
      report.newDecision.reason = .meeting
    } else {
      report.newDecision.reason = .transcriptionDisabled
    }

    guard transcribe else {
      report.textUnavailableReason = .transcriptionDisabled
      return report
    }
    guard before == .done else {
      report.textUnavailableReason = .notAdmittedForTranscription
      return report
    }

    do {
      let speech = try analyzer.speech(meta, cache: cache, observeEcho: { report.echo = ShadowEcho($0) })
      report.temporaryMeetingSelf = voiceprint == nil &&
        analyzer.unconfirmedMeetingLabels(speech, cache: cache, meta: meta).values.contains("我")
      if try !analyzer.passesSpeechAdmission(speech, cache: cache, meta: meta, voiceprint: voiceprint) {
        report.newDecision.status = .skipped
        report.newDecision.reason = .noRetainedDirectSelfSpeech
      } else if !meta.hasMeetingContext {
        report.newDecision.status = .done
        report.newDecision.reason = .directSelfSpeech
      }
    } catch {
      let reason: ShadowReason = error is WorkerError ? .inferenceUnavailable : .audioUnavailable
      report.echo = nil
      report.temporaryMeetingSelf = nil
      report.textUnavailableReason = reason
      report.newDecision.status = nil
      report.newDecision.reason = reason
    }
    return report
  }
}
