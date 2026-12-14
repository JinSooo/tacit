import AVFoundation
import Foundation
import Speech

if #available(macOS 26, *), CommandLine.arguments.count == 3 {
    let locale = Locale(identifier: CommandLine.arguments[1])
    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    do {
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[2]))
        let transcript = Task {
            var text = ""
            for try await part in transcriber.results where part.isFinal {
                text += String(part.text.characters)
            }
            return text
        }
        try await analyzer.start(inputAudioFile: file, finishAfterFile: true)
        print(try await transcript.value)
    } catch {
        FileHandle.standardError.write(Data("Local recognition failed (\((error as NSError).code))\n".utf8))
        exit(1)
    }
} else {
    FileHandle.standardError.write(Data("usage on macOS 26+: apple zh_CN|en_US clip.wav\n".utf8))
    exit(2)
}
