import AudioAnalysis
import AudioStore
import Darwin
import Foundation

struct ShadowOptions {
  static let usage = """
    Usage: AudioShadow --data-dir <dir> --models <dir> [--voiceprint <json>] [--days N] [--transcribe] --out <json>
      --days N       Limit by recording end time. Default: saved retention or 7 days. Use 0 for all retained audio.
      --transcribe   Run local SenseVoice to resolve text-dependent decisions.
    """

  let dataPath: String
  let models: URL
  let voiceprint: URL?
  let days: Int?
  let transcribe: Bool
  let out: String

  init(_ arguments: [String]) throws {
    var values: [String: String] = [:]
    var transcribe = false
    var args = arguments.makeIterator()
    while let flag = args.next() {
      if flag == "--transcribe", !transcribe {
        transcribe = true
        continue
      }
      guard ["--data-dir", "--models", "--voiceprint", "--days", "--out"].contains(flag),
            values[flag] == nil, let value = args.next(), !value.isEmpty, !value.hasPrefix("--")
      else { throw ShadowError.arguments }
      values[flag] = value
    }
    guard let dataPath = values["--data-dir"], let modelsPath = values["--models"], let out = values["--out"]
    else { throw ShadowError.arguments }
    if let value = values["--days"] {
      guard let days = Int(value), (0...365).contains(days) else { throw ShadowError.arguments }
      self.days = days
    } else {
      days = nil
    }
    self.dataPath = dataPath
    self.models = URL(fileURLWithPath: modelsPath, isDirectory: true)
    self.voiceprint = values["--voiceprint"].map { URL(fileURLWithPath: $0) }
    self.transcribe = transcribe
    self.out = out
  }
}

@main struct Entry {
  static func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["--help"] {
      print(ShadowOptions.usage)
      return
    }
    do {
      if args.first == "--tag-music", args.count == 2 {
        do { try MusicTaggerProcess.serve(directory: URL(fileURLWithPath: args[1], isDirectory: true)) }
        catch { throw ShadowError.musicTagger }
        return
      }
      let executable = Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0])
      try AudioShadow.run(args, makeAnalyzer: { store, models in
        AudioAnalyzer(store: store, loadMusicTagger: {
          try MusicTaggerProcess.load(directory: models.appendingPathComponent("audio-tagging", isDirectory: true),
                                      executable: executable)
        }, loadModels: { try Models(directory: models) })
      })
    } catch let error as ShadowError {
      fputs("AudioShadow: \(error.rawValue)\n", stderr)
      if error == .arguments { fputs(ShadowOptions.usage + "\n", stderr) }
      exit(1)
    } catch {
      fputs("AudioShadow: Could not open the existing audio store or encode the report.\n", stderr)
      exit(1)
    }
  }
}
