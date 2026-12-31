import SwiftUI

struct WatchTranscriptionNote: View {
  let interrupted: Bool
  let needsConsent: Bool
  let short: Bool
  let awaitingTranscript: Bool

  private var detail: String {
    if needsConsent && short {
      return words("不足 20 秒，可在这台 iPhone 手动转写。",
                   "Under 20 seconds. You can transcribe it on this iPhone.")
    }
    if needsConsent {
      return words("只在本机转写。自动转写整场需要认出你至少 20 秒的发言。",
                   "Transcription stays on this iPhone. Automatic transcription requires 20 seconds of your voice.")
    }
    return words("这段录音只在本机转写。", "This clip is transcribed on this iPhone only.")
  }

  var body: some View {
    if interrupted {
      SwiftUI.Text(words("录音中断，已保留前段。", "Recording interrupted. Earlier audio saved."))
        .font(.footnote).foregroundStyle(Paper.warning)
    }
    if awaitingTranscript {
      SwiftUI.Text(detail)
        .font(.footnote).foregroundStyle(Paper.muted).fixedSize(horizontal: false, vertical: true)
    }
  }
}
