import SwiftUI
import Observation
import enum CollectorCore.AppLanguage
import enum CollectorCore.L10n
import enum CollectorCore.UserFacingError
import enum CollectorCore.ViewerTime

/// 问问的这一次会话：只在搜索页开着时存在，离开就清空，不存历史。
@MainActor @Observable final class AskSession {
  struct Turn: Identifiable {
    let id = UUID()
    let question: String
    var state: State

    // The search field already contains the initial question. A failed follow-up,
    // however, has no other visible copy and must keep the original wording.
    func heading(singleTurn: Bool, search: String) -> String {
      if case .failed = state, singleTurn, question == search.trimmingCharacters(in: .whitespacesAndNewlines) {
        return L10n.text(zh: "暂时无法回答这个问题", en: "Couldn’t answer this question")
      }
      return question
    }
  }

  enum State {
    case asking
    case answered([AskSentence], [AskEvidence])
    case notFound([AskQuery])
    case failed(String)

    var allowsFollowUp: Bool {
      switch self {
      case .answered, .notFound: true
      case .asking, .failed: false
      }
    }
  }

  private(set) var scope: AskScope?
  private(set) var turns: [Turn] = []
  private var task: Task<Void, Never>?

  var busy: Bool { if case .asking = turns.last?.state { true } else { false } }

  /// 从搜索框问是新的一问；从“接着问”问时带上之前最多 3 轮问答。
  func ask(_ question: String, followUp: Bool, scope: AskScope, api: HubAPI) {
    let question = question.trimmingCharacters(in: .whitespacesAndNewlines)
    guard scope.allowsAsk, !question.isEmpty, let binding = api.currentBinding, binding == scope.binding,
          !followUp || self.scope == scope else { return }
    task?.cancel()
    self.scope = scope
    if !followUp { turns = [] }
    let history = Self.history(turns)
    let turn = Turn(question: question, state: .asking)
    withAnimation(Motion.standard) { turns.append(turn) }
    let language = AppLanguage.current
    task = Task { [weak self] in
      let state: State
      do {
        let reply = try await api.ask(question, history: history, language: language, scope: scope)
        state = Self.state(reply)
      } catch is CancellationError {
        return
      } catch {
        state = .failed(UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed))
      }
      guard !Task.isCancelled, let self, let at = self.turns.firstIndex(where: { $0.id == turn.id }) else { return }
      withAnimation(Motion.standard) { self.turns[at].state = state }
    }
  }

  func retry(_ id: UUID, api: HubAPI) {
    guard let scope, let at = turns.firstIndex(where: { $0.id == id }) else { return }
    let question = turns[at].question
    turns = Array(turns[..<at])
    ask(question, followUp: true, scope: scope, api: api)
  }

  func clearIfChanged(_ current: AskScope) {
    if scope != current { clear() }
  }

  func clear() {
    scope = nil
    task?.cancel()
    task = nil
    turns = []
  }

  static func history(_ turns: [Turn]) -> [(question: String, answer: String)] {
    turns.compactMap { turn -> (question: String, answer: String)? in
      switch turn.state {
      case .answered(let sentences, _): (turn.question, sentences.map(\.text).joined(separator: " "))
      case .notFound: (turn.question, AskText.notFound)
      case .asking, .failed: nil
      }
    }.suffix(3)
  }

  static func state(_ reply: AskReply) -> State {
    switch reply.status {
    case "answered":
      let sentences = reply.sentences ?? [], evidence = reply.evidence ?? []
      return sentences.isEmpty ? .notFound(reply.queries) : .answered(sentences, evidence)
    case "not_found": return .notFound(reply.queries)
    default: return .failed(AskText.error(reply.error ?? "unknown", until: reply.until.flatMap(ViewerTime.parse)))
    }
  }
}
