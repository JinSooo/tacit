import Combine
import SwiftUI

struct AskRecordsPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.scenePhase) private var scenePhase
  @State private var refresh = 0

  var body: some View {
    let _ = refresh
    let _ = phone.book.revision
    Group {
      if let access = DesktopAskAccess.current(phone), let send = phone.connection.viewerRequest(phone) {
        DesktopAskPage(access: access, send: access.guardRequest(send) { DesktopAskAccess.current(phone) })
          .id(access)
      } else {
        PhoneAskPage()
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: ComputerTimeline.didChange).receive(on: RunLoop.main)) { event in
      if let vault = event.object as? Vault, vault === phone.library?.vault { refresh &+= 1 }
    }
    .onReceive(NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange).receive(on: RunLoop.main)) { _ in
      refresh &+= 1
    }
    .onChange(of: scenePhase) { if scenePhase == .active { refresh &+= 1 } }
  }
}

struct AskField: View {
  let prompt: String
  @Binding var text: String
  let focus: FocusState<Bool>.Binding
  let clear: () -> Void

  var body: some View {
    HStack(alignment: .bottom, spacing: 0) {
      TextField(prompt, text: $text, prompt: SwiftUI.Text(prompt).foregroundColor(Paper.muted), axis: .vertical)
        .lineLimit(1...4)
        .focused(focus)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
        .foregroundStyle(Paper.ink)
        .padding(.vertical, 12)
        .frame(minHeight: 48)
      ClearInput(empty: text.isEmpty) {
        text = ""
        clear()
      }
    }
    .paperInput(focused: focus.wrappedValue)
  }
}

struct AskProgress: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let cancel: () -> Void

  var body: some View {
    let layout = typeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
      : AnyLayout(HStackLayout(spacing: 12))
    layout {
      PaperLoading(words("正在查找…", "Looking up…")).frame(maxWidth: .infinity, alignment: .leading)
      Button(words("取消", "Cancel"), action: cancel).buttonStyle(PaperActionStyle())
    }
  }
}

private struct DesktopAskPage: View {
  private struct Submission: Identifiable {
    let id = UUID()
    let question: String
    let history: DesktopAsk.History
    let language: IntelligenceLanguage
  }

  let access: DesktopAskAccess
  let send: HubRequest
  @Environment(Phone.self) private var phone
  @FocusState private var focused: Bool
  @State private var question = ""
  @State private var submission: Submission?
  @State private var reply: DesktopAsk.Reply?
  @State private var history = DesktopAsk.History()
  @State private var issue: String?
  @State private var following = false
  @State private var denied = false
  @State private var citation: DesktopAsk.Evidence?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        ViewThatFits(in: .horizontal) {
          HStack { scope.fixedSize(); Spacer(); phoneLink.fixedSize() }
          VStack(alignment: .leading, spacing: 4) { scope; phoneLink }
        }
        composer
        if submission != nil {
          AskProgress { reset() }
        }
        if let issue { SwiftUI.Text(issue).foregroundStyle(Paper.warning) }
        if let reply, access == DesktopAskAccess.current(phone) {
          DesktopAskAnswer(reply: reply, onCitation: { citation = $0 }) {
            replyToAnswer()
          }
        }
      }
      .padding(20)
    }
    .scrollDismissesKeyboard(.interactively)
    .font(Paper.body).tint(Paper.accent).page(words("问一问", "Ask"))
    .onAppear { focused = true }
    .onDisappear { if citation == nil { reset() } }
    .task(id: submission?.id) { if let submission { await load(submission) } }
    .sheet(item: $citation, content: original)
  }

  private func original(_ selected: DesktopAsk.Evidence) -> some View {
    let request: HubRequest = send
    return NavigationStack {
      DesktopAskOriginalPage(citation: selected, access: access, send: request, onDenied: denyAccess)
    }
  }

  private var scope: some View {
    SwiftUI.Text(reply == nil ? words("电脑上的全部记录", "All records on your computer")
                              : words("已查电脑上的记录", "Searched records on your computer"))
      .font(.footnote).foregroundStyle(Paper.muted)
  }

  private var phoneLink: some View {
    NavigationLink { PhoneAskPage() } label: {
      SwiftUI.Text(words("问手机对话", "Ask about iPhone conversations")).frame(minHeight: 48).contentShape(Rectangle())
    }
    .font(.footnote)
  }

  private var composer: some View {
    VStack(alignment: .leading, spacing: 8) {
      AskField(prompt: following ? words("追问", "Follow up") : words("你想问什么？", "What would you like to ask?"),
               text: $question, focus: $focused) { reset(keepHistory: following) }
        .onChange(of: question) { old, new in
          if DesktopAsk.question(old) != DesktopAsk.question(new), submission != nil || reply != nil {
            reset(keepHistory: following)
          }
        }
      if question.unicodeScalars.count > DesktopAsk.maxQuestion {
        SwiftUI.Text(words("问题最多 \(DesktopAsk.maxQuestion) 个字符。",
                          "Use \(DesktopAsk.maxQuestion) characters or fewer."))
          .font(.footnote).foregroundStyle(Paper.warning)
      }
      if !question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && submission == nil {
        Button(words("问", "Ask"), action: submit)
          .buttonStyle(PaperActionStyle(primary: true))
          .disabled(denied || DesktopAsk.question(question) == nil)
          .frame(minHeight: 44)
      }
    }
  }

  private func submit() {
    guard !denied, access == DesktopAskAccess.current(phone), let text = DesktopAsk.question(question) else { return }
    let prior = following ? history : DesktopAsk.History()
    reset(keepHistory: following)
    focused = false
    submission = Submission(question: text, history: prior, language: .current)
  }

  private func load(_ request: Submission) async {
    defer { if submission?.id == request.id { submission = nil } }
    do {
      let result = try await DesktopAsk.send(request.question, history: request.history, language: request.language,
                                             zone: access.zone, using: send)
      guard submission?.id == request.id, !Task.isCancelled, access == DesktopAskAccess.current(phone) else { return }
      if let code = result.error {
        issue = DesktopAskLabels.modelIssue(code, until: result.until)
      } else {
        reply = result
        following = false
        history.append(question: request.question, reply: result)
      }
    } catch is CancellationError {
      return
    } catch {
      guard submission?.id == request.id, !Task.isCancelled else { return }
      if DesktopAsk.accessDenied(error) { denyAccess() }
      else { issue = DesktopAskLabels.transportIssue(error) }
    }
  }

  private func replyToAnswer() {
    reset(keepHistory: true)
    following = true
    question = ""
    focused = true
  }

  private func denyAccess() {
    reset()
    denied = true
    issue = words("已无法查看电脑上的记录。", "Records on your computer are no longer available.")
  }

  private func reset(keepHistory: Bool = false) {
    submission = nil
    reply = nil
    citation = nil
    if !denied { issue = nil }
    if !keepHistory {
      history = DesktopAsk.History()
      following = false
    }
  }
}

private struct DesktopAskAnswer: View {
  let reply: DesktopAsk.Reply
  let onCitation: (DesktopAsk.Evidence) -> Void
  let onFollowUp: () -> Void
  @ScaledMetric(relativeTo: .footnote) private var citationWidth = 44.0

  var body: some View {
    if reply.sentences.isEmpty {
      SwiftUI.Text(words("没找到相关记录。", "No related records found.")).foregroundStyle(Paper.muted)
      let conditions = reply.queries.map(DesktopAskLabels.query).filter { !$0.isEmpty }
      if !conditions.isEmpty {
        let joined = conditions.joined(separator: words("、", " · "))
        SwiftUI.Text(words("已查找：\(joined)", "Searched: \(joined)"))
          .font(.footnote).foregroundStyle(Paper.muted)
      }
    } else {
      ForEach(reply.sentences) { sentence in
        VStack(alignment: .leading, spacing: 2) {
          rendered(sentence).foregroundStyle(Paper.text).lineSpacing(6).textSelection(.enabled)
          LazyVGrid(columns: [GridItem(.adaptive(minimum: max(44, citationWidth)), spacing: 4)], spacing: 0) {
            ForEach(sentence.cites, id: \.self) { number in
              if let source = reply.evidence[number] {
                Button { onCitation(source) } label: {
                  SwiftUI.Text("[\(number)]").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .font(.footnote.monospacedDigit())
                .accessibilityLabel(words("出处 \(number)", "Source \(number)"))
                .accessibilityHint([source.title, source.start.date.formatted(date: .abbreviated, time: .shortened)]
                  .filter { !$0.isEmpty }.joined(separator: " · "))
              }
            }
          }
        }
      }
      Button(words("追问", "Ask a follow-up"), action: onFollowUp).buttonStyle(PaperActionStyle())
    }
  }

  private func quote(_ sentence: DesktopAsk.Reply.Sentence) -> (lead: String, source: String, passages: [DesktopAskQuote.Passage])? {
    for n in sentence.cites {
      guard let item = reply.evidence[n], let lead = DesktopAskQuote.lead(sentence: sentence.text, quote: item.quote) else { continue }
      let passages = DesktopAskQuote.passages(item.quote, source: item.source)
      return passages.isEmpty ? nil : (lead, item.source, passages)
    }
    return nil
  }

  private func rendered(_ sentence: DesktopAsk.Reply.Sentence) -> SwiftUI.Text {
    guard let quoted = quote(sentence) else { return SwiftUI.Text(verbatim: sentence.text) }
    let previous = reply.sentences.prefix { $0.id != sentence.id }.last.flatMap(quote)
    var text = AttributedString()
    if !quoted.lead.isEmpty, previous?.lead != quoted.lead {
      text.append(AttributedString(quoted.lead + words("：\n", ":\n")))
    }
    for (index, part) in quoted.passages.enumerated() {
      if index != 0 { text.append(AttributedString("\n")) }
      if let speaker = part.speaker {
        var name = AttributedString(DesktopAskLabels.speaker(speaker, source: quoted.source) + "\u{2003}")
        name.foregroundColor = speaker == "我" || speaker == "Me" ? Paper.accent : Paper.muted
        text.append(name)
      }
      text.append(AttributedString(part.text))
    }
    return SwiftUI.Text(text)
  }
}
