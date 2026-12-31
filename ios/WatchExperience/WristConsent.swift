import SwiftUI

struct WristConsent: View {
  let cancel: () -> Void
  let confirm: () -> Void
  @Environment(\.locale) private var locale

  var body: some View {
    VStack(spacing: 9) {
      SwiftUI.Text(locale.words("仅转写这一段？", "Just this clip?")).font(.headline)
      SwiftUI.Text(locale.words("整段录音会加密发到电脑。即使你没说话，电脑也会转写他人的谈话。",
                                "This computer will receive the encrypted clip and transcribe other voices even if you didn’t speak."))
        .font(.footnote).foregroundStyle(.secondary)
      Button(locale.words("取消", "Cancel"), role: .cancel, action: cancel)
      Button(locale.words("同意并转写", "Transcribe"), action: confirm)
        .tint(wristAccent)
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
  }
}

let wristAccent = Color(red: 1, green: 0.59, blue: 0.37)
