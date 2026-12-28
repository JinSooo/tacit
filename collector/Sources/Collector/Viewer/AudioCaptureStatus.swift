import CollectorCore
import Foundation

extension AudioCaptureReport {
  // At the narrowest sidebar width the title shares a row with two controls.
  // Keep the affected input in the title and the recovery action below it.
  func headline(lang: AppLanguage = .current, compact: Bool = false) -> String? {
    switch (mic.phase.interrupted, sys.phase.interrupted) {
    case (true, true): return L10n.text(zh: "录音中断", en: compact ? "Audio issue" : "Recording interrupted", lang: lang)
    case (true, false): return L10n.text(zh: "麦克风中断", en: compact ? "Mic issue" : "Microphone interrupted", lang: lang)
    case (false, true): return L10n.text(zh: "系统声中断", en: compact ? "Mac audio issue" : "System audio interrupted", lang: lang)
    default: return nil
    }
  }

  func guidance(lang: AppLanguage = .current) -> String? {
    let issues = [mic.phase, sys.phase].filter(\.interrupted)
    guard !issues.isEmpty else { return nil }
    if issues.contains(.blocked) {
      return L10n.text(zh: "连续启动失败。关闭再打开录音可重试。", en: "Repeated start failures. Turn recording off and on to retry.", lang: lang)
    }
    if issues.contains(.denied) {
      return L10n.text(zh: "请在系统设置中允许 Tacit 使用麦克风。", en: "Allow Tacit to use the microphone in System Settings.", lang: lang)
    }
    if issues.contains(.silent) {
      return L10n.text(zh: "麦克风没有声音，请检查静音和输入设备。", en: "No sound from the microphone. Check mute and input selection.", lang: lang)
    }
    if issues.contains(.processing) {
      return L10n.text(zh: "录音处理失败。请检查可用空间，Tacit 会重试。", en: "Audio processing failed. Check free space. Tacit will retry.", lang: lang)
    }
    if issues.contains(.unsupported) {
      return L10n.text(zh: "录制系统声需要 macOS 14.2 或更高版本。", en: "System audio requires macOS 14.2 or later.", lang: lang)
    }
    if mic.phase == .receiving {
      return L10n.text(zh: "麦克风仍在录音，正在恢复系统声。", en: "The microphone is still recording. Retrying system audio.", lang: lang)
    }
    return L10n.text(zh: "正在自动重试。中断期间的声音可能没有录到。", en: "Retrying automatically. Some audio may be missing.", lang: lang)
  }

  /// Show the latest interval per input for this recording session. Keep
  /// timestamps out of source descriptions and the menu bar title.
  func interruptions(lang: AppLanguage = .current) -> [String] {
    func interval(_ input: AudioInputReport, _ name: String) -> String? {
      guard let since = input.interruptedAt else { return nil }
      let format = Date.FormatStyle(date: .abbreviated, time: .standard, locale: lang.locale())
      let start = since.formatted(format)
      if let until = input.recoveredAt {
        let end = Calendar.current.isDate(since, inSameDayAs: until)
          ? until.formatted(Date.FormatStyle(date: .omitted, time: .standard, locale: lang.locale()))
          : until.formatted(format)
        return L10n.text(zh: "\(name)在 \(start) 至 \(end) 中断，已恢复。", en: "\(name) was interrupted from \(start) to \(end) and has recovered.", lang: lang)
      }
      return L10n.text(zh: "\(name)从 \(start) 起中断。", en: "\(name) has been interrupted since \(start).", lang: lang)
    }
    return [interval(mic, L10n.text(zh: "麦克风", en: "Microphone", lang: lang)),
            interval(sys, L10n.text(zh: "系统声", en: "System audio", lang: lang))].compactMap { $0 }
  }
}

extension CaptureSnapshot {
  var isPaused: Bool {
    if case .paused = state { return true }
    return false
  }

  var audioInterrupted: Bool { canPause && recordingEnabled && audioCapture.interrupted }
  var showsListeningMark: Bool {
    canPause && recordingEnabled && audioCapture.mic.phase == .receiving && !audioInterrupted && saveIssue == nil
  }
  var needsCaptureAttention: Bool { saveIssue?.needsAttention == true || audioInterrupted }
  var audioGuidance: String? { audioInterrupted ? audioCapture.guidance() : nil }
}
