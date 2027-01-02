import SwiftUI

// Keep the iPhone policy available without a network connection or a web view.
struct PrivacyPage: View {
  private func paragraph(_ zh: String, _ en: String) -> some View {
    SwiftUI.Text(words(zh, en)).foregroundStyle(Paper.text).lineSpacing(6).textSelection(.enabled)
  }

  private func topic<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      SwiftUI.Text(title).font(.headline).foregroundStyle(Paper.ink).accessibilityAddTraits(.isHeader)
      content()
    }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 32) {
        topic(words("这台 iPhone 上的记录", "Records on this iPhone")) {
          paragraph("Tacit 默认不录音。开始前请征得在场人员同意。允许麦克风并开启后，锁屏时也会录音。可在时间线停止，也可在系统设置中撤销麦克风权限。",
                    "Recording starts off. Obtain consent from everyone present. After you allow the microphone and start recording, Tacit can keep recording with the screen locked. Stop on the timeline or revoke access in Settings.")
          paragraph("录音、文字和用于辨认说话人的声音特征加密保存在本机。可以在设置中撤销声音确认。主动记住的熟人声纹仅在这台 iPhone 上保留，直到你忘记它或删除来源记录。扫码配对才需要相机，导入微信记录只读取你选择的文件。",
                    "Audio, text and voice features for identifying speakers are encrypted on this iPhone. You can forget your own voice in Settings. Other voices you choose to remember stay only on this iPhone until you forget them or delete the source record. The camera is used to scan pairing codes. WeChat import reads only files you select.")
          paragraph("主动导入的照片、音频、视频、识别文字和关联只在这台 iPhone 上加密保存，不同步、不备份，也不按录音期限清理。普通和私密资料分别去重。删除导入记录不会改动原文件。",
                    "Imported photos, audio, video, recognized text and links stay encrypted on this iPhone. They aren’t synced, backed up or subject to recording expiry. Private and non-private files are deduplicated separately. Deleting an import leaves your source file untouched.")
          paragraph("Tacit 不收集遥测，也不跟踪广告。运行状况在本机保留最近 7 天的事件类型和时间。分享诊断信息前可以预览。",
                    "Tacit collects no telemetry and does not track you for advertising. App health keeps event types and times locally for seven days. You can review diagnostics before sharing them.")
        }
        topic("Apple Watch") {
          paragraph("点按后手表才开始录音。短暂中断时，系统允许且 Tacit 在手表前台，才会尝试续录。主动停止后不会自动重开。",
                    "Tap to start on the watch. After a brief interruption, Tacit can try to resume in the foreground if watchOS allows it. Tapping Stop ends that recording.")
          paragraph("自动接力只对你选中的这次录音生效。手表开始充电或录音中断时，iPhone 须已解锁、打开 Tacit 并连上手表。接力后，iPhone 录下的声音沿用手机的转写设置，可能上传至你选择的云端服务。",
                    "Auto handoff is opt-in for one recording. When charging starts or watch audio is interrupted, your iPhone must already be unlocked, connected and showing Tacit. Audio recorded by iPhone follows your transcription settings and may go to your chosen cloud service.")
          paragraph("默认发给配对的 iPhone。手机确认存好后，手表移除这一份。录音只在手机本地转写，保留期限、加密备份、文字同步和总结沿用手机设置。",
                    "By default the watch sends recordings to its paired iPhone. Once the phone confirms storage, the watch removes its copy. Transcription runs on the phone. Its settings govern retention, encrypted backup, text sync and summaries.")
          paragraph("在手表上连接电脑后，新录音加密直发这台电脑，在电脑本地转写。电脑保存文字。原声留在表上，转写成功后按电脑的保留和清理设置移除。断开连接不会改发旧录音。",
                    "If you connect a computer on the watch, new audio goes encrypted to that computer for local transcription. It saves the text. The watch keeps the original and follows the computer’s retention and cleanup settings after transcription. Disconnecting won’t reroute existing audio.")
          paragraph("「删除最近录音」只删除 iPhone 已收到的手表录音。传输中的录音仍可能送达，手表上的副本要在表上另删。",
                    "When you delete recent recordings, only watch audio already on this iPhone is affected. Files in transit may still arrive. Delete watch copies separately.")
        }
        topic(words("哪些操作会联网", "What uses the network")) {
          paragraph("首次处理录音时会从魔搭社区、GitHub 或 Hugging Face 下载模型。导入照片、音频和视频不会触发模型下载。下载站可看到网络请求和 IP 地址。下载模型不上传录音或文字。",
                    "Tacit downloads speech models from ModelScope, GitHub or Hugging Face for the first recording. Media imports never trigger model downloads. Hosts can see the request and IP address. Downloads do not send audio or text.")
          paragraph("配对或改连电脑后，可同步的新旧文字、微信记录和修改会发到该电脑。同步不发送录音。中转信箱传递加密内容。断开连接会停止同步，电脑上已有的记录会保留。",
                    "Pairing or changing computers sends eligible past and future text, WeChat history and edits to the computer. Sync leaves audio on the phone. Relay content is encrypted. Disconnecting stops sync and leaves existing copies on the computer.")
          paragraph("云端转写会发送符合条件的录音。自动总结会发送符合条件的文字。问问可能发送问题、追问上下文和相关原文到所选服务或电脑。请先查看接收方的隐私政策。可在设置中关闭相关服务，已发送内容的保留和删除由接收方处理。",
                    "Cloud transcription sends eligible audio. Automatic summaries send eligible text. Ask may send questions, follow-ups and relevant excerpts to your chosen service or computer. Review its privacy terms before use. Disable services in Settings. Recipients control retention and deletion of previous requests.")
        }
        topic(words("保留、导出与删除", "Retention, export and deletion")) {
          paragraph("录音默认保留 7 天，可以修改期限。录音过期后，已保存的文字仍保留。可删除谈话或最近一段记录。其他设备要在同步后才会收到删除操作。",
                    "Audio is kept for seven days by default. You can change this period. Saved text remains after audio expires. Delete a conversation or a recent interval. Other devices receive deletions on sync.")
          paragraph("加密备份包含私密记录和符合条件的录音。所选文件服务可能同步本机导出的文件或文件夹。启用云备份会将备份发到你选择的存储服务。导出的文字归档和 WAV 文件未加密。请单独保管恢复密钥，并自行管理已导出或另存的副本。",
                    "Encrypted backups include private records and eligible audio. Your selected file service may sync exported files and folders. Cloud backup sends them to your chosen storage provider. Exported text archives and WAV files are unencrypted. Keep the recovery key separate and manage any exported or independent copies.")
        }
        VStack(alignment: .leading, spacing: 4) {
          if let url = URL(string: words("https://tacit.jinso.top/zh/docs/privacy-and-data/",
                                         "https://tacit.jinso.top/en/docs/privacy-and-data/")) {
            Link(words("各端隐私与数据说明", "Privacy across devices"), destination: url).frame(minHeight: 48)
          }
          if let url = URL(string: "https://github.com/JinSooo/tacit/issues") {
            Link(words("联系项目维护者", "Contact the maintainers"), destination: url).frame(minHeight: 48)
          }
          PreferenceNote(words("反馈页面公开可见，请勿附上录音、原文或密钥。", "Feedback is public. Never include audio, transcripts or keys."))
            .padding(.top, 8)
        }
      }.padding(20)
    }
    .font(Paper.body).page(words("隐私政策", "Privacy policy"))
  }
}
