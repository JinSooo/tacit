import SwiftUI

struct DesktopAskOriginalPage: View {
  let citation: DesktopAsk.Evidence
  let access: DesktopAskAccess
  let send: HubRequest
  let onDenied: () -> Void
  @Environment(Phone.self) private var phone
  @State private var record: DesktopAskOriginal?
  @State private var retry = 0
  @State private var loading = true
  @State private var failed = false

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if let record, access == DesktopAskAccess.current(phone) {
            let spans = DesktopAskQuote.segments(record.body, source: record.source)
            let focus = spans.first { highlighted($0, record: record) != nil }?.id
            if !record.title.isEmpty {
              SwiftUI.Text(record.title).font(Paper.title).accessibilityAddTraits(.isHeader)
            }
            SwiftUI.Text(DesktopAskLabels.source(record.source) + " · " + record.start.formatted(date: .abbreviated, time: .shortened))
              .font(.footnote).foregroundStyle(Paper.muted)
            LazyVStack(alignment: .leading, spacing: 20) {
              ForEach(spans) { span in
                VStack(alignment: .leading, spacing: 8) {
                  if let name = span.speaker {
                    TranscriptByline(label: DesktopAskLabels.speaker(name, source: record.source),
                                     clock: nil, isMe: name == "我" || name == "Me", query: "")
                  }
                  SwiftUI.Text(passage(span, record: record))
                    .foregroundStyle(Paper.text).lineSpacing(6).textSelection(.enabled)
                }
                .id(span.id)
              }
            }
            .task(id: focus) { if let focus { proxy.scrollTo(focus, anchor: .center) } }
          } else if loading {
            PaperLoading(words("正在读取原文…", "Loading original text…"))
          } else if failed {
            SwiftUI.Text(words("暂时无法读取原文。", "Couldn’t load the original text.")).foregroundStyle(Paper.warning)
            Button(words("重试", "Retry")) { retry &+= 1 }.frame(minHeight: 44)
          } else {
            SwiftUI.Text(words("这条原文已不可用。", "No original text available.")).foregroundStyle(Paper.muted)
          }
        }.frame(maxWidth: .infinity, alignment: .leading).padding(20)
      }
    }
    .font(Paper.body).tint(Paper.accent).page(words("原文", "Original text"))
    .task(id: retry) { await read() }
  }

  private func read() async {
    loading = true
    failed = false
    defer { if !Task.isCancelled { loading = false } }
    do {
      let result = try await DesktopAskOriginal.read(citation, using: send)
      guard !Task.isCancelled, access == DesktopAskAccess.current(phone) else { return }
      record = result
    } catch is CancellationError {
      return
    } catch {
      guard !Task.isCancelled else { return }
      if DesktopAsk.accessDenied(error) { onDenied() }
      else { failed = true }
    }
  }

  private func highlighted(_ span: DesktopAskQuote.Segment, record: DesktopAskOriginal) -> NSRange? {
    guard let highlight = record.highlight else { return nil }
    let overlap = NSIntersectionRange(span.content, highlight)
    return overlap.length > 0 ? overlap : nil
  }

  private func passage(_ span: DesktopAskQuote.Segment, record: DesktopAskOriginal) -> AttributedString {
    let text = (record.body as NSString).substring(with: span.content)
    var styled = AttributedString(text)
    if let highlight = highlighted(span, record: record) {
      let local = NSRange(location: highlight.location - span.content.location, length: highlight.length)
      if let range = Range(local, in: text), let range = Range(range, in: styled) {
        styled[range].backgroundColor = Paper.searchMark
        styled[range].foregroundColor = Paper.ink
      } else {
        styled.backgroundColor = Paper.searchMark
        styled.foregroundColor = Paper.ink
      }
    }
    return styled
  }
}

enum DesktopAskLabels {
  static func query(_ query: IntelligenceQuery) -> String {
    let dates = [query.from, query.to].compactMap { $0 }.intelligenceUnique.joined(separator: "–")
    return [query.keywords, dates, query.source.map(source) ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")
  }

  static func source(_ source: String) -> String {
    switch source {
    case "mac.audio": return words("Mac 录音", "Mac recording")
    case "windows.audio": return words("Windows 录音", "Windows recording")
    case "android.audio", "ios.audio": return words("手机录音", "Phone recording")
    case "watch.audio": return words("手表录音", "Apple Watch recording")
    case "manual.note": return words("补写", "Note")
    case "manual.agent": return words("AI 补写", "AI note")
    case "claude_code.session": return "Claude Code"
    case "t3_code.session": return "T3 Code"
    case "copilot_cli.session": return "Copilot CLI"
    case "qwen_code.session": return "Qwen Code"
    case "gemini_cli.session": return "Gemini CLI"
    case "vscode_copilot.session": return "VS Code Copilot Chat"
    case "qwenwork.session": return words("千问办公", "QwenWork")
    case "doubaowork.session": return words("豆包工作", "Doubao Work")
    default:
      if source.contains("wechat") { return words("微信", "WeChat") }
      if source.hasSuffix(".session") { return String(source.dropLast(".session".count)).capitalized }
      return source
    }
  }

  static func speaker(_ name: String, source: String) -> String {
    switch name {
    case "AI": return self.source(source)
    case "我", "Me": return words("我", "Me")
    case "其他人": return words("其他人", "Others")
    case "对方", "Speaker": return words("对方", "Speaker")
    default:
      let number = name.drop(while: { !$0.isNumber })
      return number.isEmpty ? name : words("对方 \(number)", "Speaker \(number)")
    }
  }

  static func modelIssue(_ error: String, until: Date?) -> String {
    switch error.split(separator: ":", maxSplits: 1).first {
    case "budget": return words("今天的模型用量已用完，明天可以再问。", "Today’s model usage limit is reached. You can ask again tomorrow.")
    case "content_refused": return words("模型服务的内容审核未通过。", "The model service declined this request in its content review.")
    case "auth", "invalid_key": return words("请检查电脑模型的 API key。", "Check the model’s API key on your computer.")
    case "config", "not_configured": return words("请检查电脑上的模型设置。", "Check the model settings on your computer.")
    case "network", "quota", "rate_limited":
      if let until {
        let date = until.formatted(date: .abbreviated, time: .shortened)
        return words("模型服务暂时不可用，\(date) 后可再试。", "The model service is unavailable for now. Try again after \(date).")
      }
    default: break
    }
    return failed
  }

  @MainActor static func transportIssue(_ error: Error) -> String {
    switch error {
    case PhoneLinkError.noRoute, PhoneLinkError.notConnected, DeviceClientError.operationError(_, 404, _):
      return words("暂时连不上电脑。", "Couldn’t reach your computer.")
    case PhoneLinkError.unsupported, DeviceClientError.operationError(_, 426, _):
      return Connection.explanation(error)
    default: return failed
    }
  }

  private static var failed: String { words("这次查找没有完成，请再试一次。", "This lookup didn’t finish. Try asking again.") }
}
