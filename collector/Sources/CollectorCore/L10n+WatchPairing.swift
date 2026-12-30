import Foundation

public extension L10n.Settings {
  enum Watch {
    public static let name = "Apple Watch"
    public static var purpose: String { L10n.text(zh: "在这台电脑上转写手表的新录音", en: "Transcribe new watch recordings on this computer") }
    public static var receiveOnly: String { L10n.text(zh: "仅接收录音", en: "Receive recordings only") }
    public static var connect: String { L10n.text(zh: "连接 Apple Watch", en: "Connect Apple Watch") }
    public static var opening: String { L10n.text(zh: "正在准备配对…", en: "Preparing to pair…") }
    public static var enterAddress: String {
      L10n.text(zh: "在手表上点 Tacit 底部的电脑图标，输入这个地址。",
                en: "In Tacit on your watch, tap the computer icon at the bottom and enter this address.")
    }
    public static var network: String { L10n.text(zh: "手表和电脑需要连到同一局域网。", en: "Keep both devices on the same local network.") }
    public static var switchAddress: String { L10n.text(zh: "换个地址", en: "Next address") }
    public static var compare: String { L10n.text(zh: "核对 Apple Watch 上的数字", en: "Check the code on your watch") }
    public static var consent: String {
      L10n.text(zh: "两端都确认后，手表的新录音会直传这台电脑，在本机转写。",
                en: "Confirm on both devices to send new watch recordings directly to this computer for local transcription.")
    }
    public static var approve: String { L10n.text(zh: "数字一致，配对", en: "Pair if codes match") }
    public static var confirmOnWatch: String { L10n.text(zh: "请在 Apple Watch 上确认", en: "Confirm on your Apple Watch") }
    public static var approved: String { L10n.text(zh: "电脑已确认，手表上的数字一致时再继续。", en: "You’ve confirmed on this computer. Continue only if the codes match.") }
    public static func remaining(_ seconds: Int) -> String {
      let clock = String(format: "%02d:%02d", seconds / 60, seconds % 60)
      return L10n.text(zh: "剩余 \(clock)", en: "\(clock) left")
    }
    public static var checking: String { L10n.text(zh: "暂时无法确认配对状态，正在重试…", en: "Can’t check pairing status. Trying again…") }
    public static var cancelFailed: String { L10n.text(zh: "取消失败，配对到期前仍可能完成。", en: "Couldn’t cancel. Pairing may still finish before the invitation expires.") }
    public static var retryCancel: String { L10n.text(zh: "再次取消", en: "Retry cancellation") }
    public static var restart: String { L10n.text(zh: "重新配对", en: "Start again") }
    public static var unavailable: String { L10n.text(zh: "无法开始配对，请检查本机的后台服务后重试。", en: "Couldn’t start pairing. Check the local background service and try again.") }
    public static var updateRequired: String { L10n.text(zh: "请更新这台电脑上的 Tacit 后再配对。", en: "Update Tacit on this computer before pairing.") }
    public static var noAddress: String { L10n.text(zh: "没有可用的地址，请将电脑连到局域网后重试。", en: "No address is available. Connect this computer to a local network and try again.") }
    public static var expired: String { L10n.text(zh: "配对已过期。", en: "Pairing has expired.") }
    public static var ended: String { L10n.text(zh: "这次配对已失效，请重新配对。", en: "This pairing is no longer active. Start again.") }
    public static var invalid: String { L10n.text(zh: "无法核对配对信息，请重新配对。", en: "Couldn’t verify the pairing details. Start again.") }
  }
}
