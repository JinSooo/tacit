import SwiftUI

struct IntelligenceSettingsPage: View {
  @Environment(Phone.self) private var phone
  @State private var editing = false
  @State private var removingKey = false
  @State private var work: Task<Void, Never>?
  @State private var feedback: String?
  @State private var connected = false

  var body: some View {
    let controller = phone.intelligence
    Form {
      Section {
        if let config = controller.config {
          Toggle(words("自动写单场总结", "Summarize conversations automatically"),
            isOn: Binding(get: { controller.config?.enabled == true }, set: { enable in
              if enable && config.service.key.isEmpty &&
                (try? config.service.endpoint).map({ url in IntelligencePreset.choices.contains { $0.matches(url) } }) == true {
                editing = true
              } else {
                change(config, enabled: enable, probe: enable)
              }
            })).disabled(work != nil)
          Button {
            editing = true
          } label: {
            LabeledContent(providerName(config.service), value: config.service.model)
          }.disabled(work != nil)
          Button(words("测试连接", "Test connection")) { change(config, enabled: config.enabled, probe: true) }
            .disabled(work != nil)
          if connected {
            Label(words("连接测试通过", "Connection verified"), systemImage: "checkmark")
              .foregroundStyle(Paper.accent)
          }
        } else {
          Button(words("配置总结服务", "Set up a summary service")) { editing = true }
            .disabled(!phone.ready)
        }
        if let work {
          HStack {
            ProgressView()
            Spacer()
            Button(words("取消", "Cancel")) { work.cancel() }
          }
        }
      } footer: {
        SwiftUI.Text(words("开启后，合格的对话转写会发送到你选择的服务。", "When enabled, eligible transcripts are sent to your selected service."))
      }
      if let text = feedback ?? status(controller) {
        SwiftUI.Text(text).foregroundStyle(Paper.warning)
      }
      if let config = controller.config, !config.service.key.isEmpty {
        Section {
          Button(words("删除 API 密钥…", "Delete API key…"), role: .destructive) { removingKey = true }
            .foregroundStyle(Paper.warning).disabled(work != nil)
        }
      }
    }
    .font(Paper.body).scrollContentBackground(.hidden)
    .page(words("手机对话总结", "Phone conversation summaries"))
    .task { if let library = phone.library { controller.load(library) } }
    .onDisappear { work?.cancel() }
    .sheet(isPresented: $editing) {
      IntelligenceServiceEditor(existing: controller.config)
    }
    .confirmationDialog(words("删除 API 密钥？", "Delete the API key?"), isPresented: $removingKey, titleVisibility: .visible) {
      Button(words("删除", "Delete"), role: .destructive) {
        guard let config = controller.config else { return }
        let cleared = IntelligenceService(address: config.service.address, model: config.service.model, key: "")
        change(config, replacement: cleared, enabled: false, probe: false)
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("会关闭自动总结。已保存的总结仍可查看。", "Automatic summaries will turn off. Saved summaries remain available."))
    }
  }

  private func providerName(_ service: IntelligenceService) -> String {
    guard let url = try? service.endpoint, let preset = IntelligencePreset.choices.first(where: { $0.matches(url) })
    else { return words("自定义服务", "Custom service") }
    return words(preset.name, preset.englishName)
  }

  private func status(_ controller: IntelligenceCoordinator) -> String? {
    guard controller.config?.enabled == true else { return nil }
    if let pause = controller.pause, pause.active {
      let resume = pause.until.map { date in
        let when = date.formatted(date: .abbreviated, time: .shortened)
        return words("预计 \(when) 继续。", " Resumes \(when).")
      } ?? ""
      return pause.issue.message + resume
    }
    return controller.notice?.message
  }

  private func change(_ config: IntelligenceConfiguration, replacement: IntelligenceService? = nil, enabled: Bool, probe: Bool) {
    guard work == nil else { return }
    feedback = nil
    connected = false
    let service = replacement ?? config.service
    work = Task {
      defer { work = nil }
      do {
        if probe { try await IntelligenceClient(service: service).test() }
        try await phone.intelligence.apply(IntelligenceConfiguration(service: service, enabled: enabled),
          expected: config.revision, tested: probe, to: phone)
        connected = probe
      } catch is CancellationError {
        return
      } catch {
        feedback = (error as? IntelligenceIssue ?? IntelligenceIssue(.storage)).message
      }
    }
  }
}

private struct IntelligenceServiceEditor: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  @State private var provider: String
  @State private var address: String
  @State private var workspace: String
  @State private var model: String
  @State private var key = ""
  @State private var models: [String] = []
  @State private var message: String?
  @State private var work: Task<Void, Never>?
  @State private var loadingModels = false
  let existing: IntelligenceConfiguration?

  init(existing: IntelligenceConfiguration?) {
    self.existing = existing
    let endpoint = try? existing?.service.endpoint
    let preset = endpoint.flatMap { url in IntelligencePreset.choices.first { $0.matches(url) } }
      ?? (existing == nil ? IntelligencePreset.choices.first : nil)
    _provider = State(initialValue: preset?.id ?? "")
    _address = State(initialValue: existing?.service.address ?? preset?.address ?? "")
    _workspace = State(initialValue: endpoint.flatMap { preset?.workspaceID($0) } ?? "")
    _model = State(initialValue: existing?.service.model ?? preset?.models.first ?? "")
  }

  private var preset: IntelligencePreset? { IntelligencePreset.choices.first { $0.id == provider } }
  private var chosenAddress: String { preset?.address(workspace: workspace) ?? address.intelligenceTrimmed }
  private var keepsKey: Bool {
    guard let saved = existing?.service else { return false }
    return !saved.key.isEmpty && saved.reusesKey(at: chosenAddress)
  }
  private var service: IntelligenceService {
    IntelligenceService(address: chosenAddress, model: model.intelligenceTrimmed,
      key: key.intelligenceTrimmed.isEmpty && keepsKey ? existing?.service.key ?? "" : key.intelligenceTrimmed)
  }
  private var modelChoices: [String] { ((preset?.models ?? []) + models).intelligenceUnique }
  private var canSubmit: Bool {
    !service.address.isEmpty && !service.model.isEmpty && (preset == nil || !service.key.isEmpty)
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          Picker(words("提供商", "Provider"), selection: $provider) {
            ForEach(IntelligencePreset.choices) { preset in
              SwiftUI.Text(words(preset.name, preset.englishName)).tag(preset.id)
            }
            SwiftUI.Text(words("自定义 OpenAI 兼容服务", "Custom OpenAI-compatible service")).tag("")
          }
          if preset?.workspace != nil {
            TextField(words("工作空间 ID", "Workspace ID"), text: $workspace)
              .textInputAutocapitalization(.never).autocorrectionDisabled()
          } else if preset == nil {
            TextField(words("服务地址", "Service address"), text: $address)
              .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
          }
          TextField(words("模型名", "Model name"), text: $model)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
          if !modelChoices.isEmpty {
            Menu(words("选择模型", "Choose a model")) {
              ForEach(modelChoices, id: \.self) { name in Button(name) { model = name } }
            }
          }
          if preset?.supportsModels == true && !service.key.isEmpty {
            Button(words("从服务读取模型", "Load models from service")) { fetchModels() }
          }
          SecureField(keepsKey ? words("API 密钥已设置", "API key set") : words("API 密钥", "API key"), text: $key)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
          if let address = preset?.keyURL, let url = URL(string: address) {
            Link(words("获取 API 密钥", "Get an API key"), destination: url)
          }
        }.disabled(work != nil)
        if let work {
          HStack {
            ProgressView()
            SwiftUI.Text(loadingModels ? words("正在读取模型…", "Loading models…") : words("正在测试连接…", "Testing connection…"))
            Spacer()
            Button(words("取消", "Cancel")) { work.cancel() }
          }
        } else {
          if existing?.enabled != false {
            SwiftUI.Text(words("启用后，符合条件的对话文字会发送至上方服务生成总结。请先确认你同意该服务的数据处理方式。",
                               "Enabling summaries sends eligible transcripts to the service above. Check its data policy before you agree."))
              .font(.footnote).foregroundStyle(Paper.muted)
          }
          Button(existing == nil ? words("保存并开启", "Save and enable") : words("测试并保存", "Test and save")) { save() }
            .disabled(!canSubmit)
        }
        if let message { SwiftUI.Text(message).foregroundStyle(Paper.warning) }
      }
      .font(Paper.body).scrollContentBackground(.hidden).background(Paper.canvas)
      .navigationTitle(words("总结服务", "Summary service")).navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button(words("关闭", "Close")) { dismiss() } } }
      .onChange(of: provider) { _, _ in
        address = preset?.address ?? ""
        workspace = ""
        model = preset?.models.first ?? ""
      }
      .onChange(of: chosenAddress) { old, new in
        if !IntelligenceService(address: old, model: "", key: "").reusesKey(at: new) { key = "" }
        models = []
        message = nil
      }
      .onDisappear { work?.cancel(); key = "" }
    }
  }

  private func fetchModels() {
    guard work == nil, let preset else { return }
    let client = IntelligenceClient(service: service)
    loadingModels = true
    message = nil
    work = Task {
      defer { work = nil; loadingModels = false }
      do {
        let names = try await client.availableModels(preset: preset)
        try Task.checkCancellation()
        models = names
        if names.isEmpty { message = words("服务未返回模型列表。", "The service didn’t return a model list.") }
      } catch is CancellationError {
        return
      } catch { message = (error as? IntelligenceIssue ?? IntelligenceIssue(.network)).message }
    }
  }

  private func save() {
    guard work == nil else { return }
    let candidate = service
    let enabled = existing?.enabled ?? true
    message = nil
    work = Task {
      defer { work = nil }
      do {
        try await IntelligenceClient(service: candidate).test()
        try await phone.intelligence.apply(IntelligenceConfiguration(service: candidate, enabled: enabled),
          expected: existing?.revision, tested: true, to: phone)
        key = ""
        dismiss()
      } catch is CancellationError {
        return
      } catch { message = (error as? IntelligenceIssue ?? IntelligenceIssue(.storage)).message }
    }
  }
}

private struct IntelligenceSelection: Identifiable {
  let originals: [IntelligenceOriginal]
  var id: UUID { originals[0].line }
}

struct ConversationIntelligence: View {
  @Environment(Phone.self) private var phone
  @State private var selection: IntelligenceSelection?
  let talk: Conversation
  var onSources: (([UUID]) -> Void)? = nil

  var body: some View {
    if !talk.transcript.isEmpty, let summary = phone.intelligenceSummary(talk) {
      let lines = Set(talk.transcript.map(\.id))
      VStack(alignment: .leading, spacing: 12) {
        if summary.title != talk.activityDescription {
          SwiftUI.Text(summary.title).font(Paper.title).accessibilityAddTraits(.isHeader)
        }
        SwiftUI.Text(summary.summary).foregroundStyle(Paper.text)
        ForEach(Array(summary.points.enumerated()), id: \.offset) { _, point in
          let sources = point.sources.filter { $0.talk == talk.id && $0.version == summary.version && lines.contains($0.line) }
          if sources.isEmpty {
            SwiftUI.Text(point.text).foregroundStyle(Paper.text)
          } else {
            Button {
              if let onSources { onSources(sources.map(\.line)) }
              else { selection = IntelligenceSelection(originals: sources) }
            } label: {
              HStack(alignment: .firstTextBaseline) {
                SwiftUI.Text(point.text).foregroundStyle(Paper.text).multilineTextAlignment(.leading)
                Spacer(minLength: 4)
                Image(systemName: "arrow.down.right").accessibilityHidden(true)
              }.frame(minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).foregroundStyle(Paper.accent)
              .accessibilityHint(words("定位到原话", "Go to the original text"))
          }
        }
      }
      .font(Paper.body)
      .sheet(item: $selection) { item in
        NavigationStack { IntelligenceOriginalPage(selection: item) }
      }
    }
  }
}

struct PhoneAskPage: View {
  @Environment(Phone.self) private var phone
  @FocusState private var focused: Bool
  @State private var question = ""
  @State private var result: IntelligenceAnswer?
  @State private var history: [IntelligenceAskTurn] = []
  @State private var issue: IntelligenceIssue?
  @State private var request: Task<Void, Never>?
  @State private var generation = UUID()
  @State private var following = false
  @State private var selection: IntelligenceSelection?
  @State private var localResult = false
  let conversation: UUID?

  init(conversation: UUID? = nil) { self.conversation = conversation }

  private var scope: String {
    conversation == nil ? words("这部手机的对话", "Conversations on this iPhone") : words("这场对话", "This conversation")
  }

  private var available: Bool {
    guard let conversation else { return true }
    return phone.book.talks.contains { $0.id == conversation && $0.intelligencePublic }
  }

  var body: some View {
    let active = phone.intelligence.config?.enabled == true
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        if available {
          SwiftUI.Text(scope).font(.footnote).foregroundStyle(Paper.muted)
          HStack {
            TextField(following ? words("追问", "Follow up") : words("你想找什么？", "What are you looking for?"),
              text: $question, axis: .vertical)
              .lineLimit(1...4).focused($focused).textInputAutocapitalization(.never).autocorrectionDisabled()
              .onChange(of: question) { _, _ in
                if request != nil || result != nil && !following { clear(keepHistory: following) }
              }
            if !question.isEmpty {
              Button { question = ""; clear(keepHistory: following) } label: {
                ActionIcon(name: "xmark.circle.fill", label: words("清空", "Clear")).foregroundStyle(Paper.muted)
              }
            }
          }
          .padding(.leading, 12).padding(.trailing, question.isEmpty ? 12 : 0)
          .frame(minHeight: 48).background(Paper.ink.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
          if !question.intelligenceTrimmed.isEmpty && request == nil {
            HStack {
              if active { Button(words("问", "Ask")) { submit(local: false) }.buttonStyle(.borderedProminent) }
              Button(words("找原话", "Find original text")) { submit(local: true) }
                .buttonStyle(.bordered)
            }
          }
          if request != nil {
            HStack {
              ProgressView()
              SwiftUI.Text(words("正在查找…", "Looking up…")).foregroundStyle(Paper.muted)
              Spacer()
              Button(words("取消", "Cancel")) { clear(keepHistory: following) }
            }
          }
          if let issue { SwiftUI.Text(issue.message).foregroundStyle(Paper.warning) }
          if let result, valid(result.originals) { answer(result) }
          if !active && result == nil && question.isEmpty {
            SwiftUI.Text(words("输入记得的原词，可以直接在本机找原话。", "Enter words you remember to find the original text on this iPhone."))
              .foregroundStyle(Paper.muted)
          }
        } else {
          SwiftUI.Text(words("这场对话已不可用于问答。", "This conversation is unavailable for questions."))
            .foregroundStyle(Paper.muted)
        }
      }.padding(20)
    }
    .font(Paper.body).page(words("问一问", "Ask"))
    .task {
      if let library = phone.library { phone.intelligence.load(library) }
      focused = true
    }
    .sheet(item: $selection) { item in NavigationStack { IntelligenceOriginalPage(selection: item) } }
    .onChange(of: phone.book.revision) { _, _ in
      if !available || !valid(history.flatMap { $0.answer.originals } + (result?.originals ?? [])) {
        clear(keepHistory: false)
        issue = IntelligenceIssue(.changed)
      }
    }
    .onChange(of: phone.intelligence.config?.revision) { _, _ in
      if request != nil || !localResult && result != nil { clear(keepHistory: false) }
    }
    .onDisappear { if selection == nil { clear(keepHistory: false) } }
  }

  @ViewBuilder
  private func answer(_ result: IntelligenceAnswer) -> some View {
    if result.sentences.isEmpty {
      SwiftUI.Text(words("这部手机没有找到相关原话。", "No matching original text was found on this iPhone."))
        .foregroundStyle(Paper.muted)
      let labels = result.queries.map(\.label).filter { !$0.isEmpty }
      if !labels.isEmpty {
        SwiftUI.Text(labels.joined(separator: words("、", ", "))).font(.footnote).foregroundStyle(Paper.muted)
      }
    } else {
      ForEach(Array(result.sentences.enumerated()), id: \.offset) { _, sentence in
        VStack(alignment: .leading, spacing: 4) {
          if let note = sentence.qualification {
            SwiftUI.Text(note).font(.footnote).foregroundStyle(Paper.muted)
          }
          if let first = sentence.cites.first, let source = result.evidence[first],
             sentence.verbatim || (sentence.cites.count == 1 && sentence.text == source.text) {
            SwiftUI.Text(source.speaker).font(.footnote).foregroundStyle(Paper.muted)
          }
          SwiftUI.Text(sentence.text).foregroundStyle(Paper.text).textSelection(.enabled)
          ForEach(sentence.cites, id: \.self) { n in
            if let evidence = result.evidence[n] {
              Button {
                if valid([evidence.original]) { selection = IntelligenceSelection(originals: [evidence.original]) }
                else { clear(keepHistory: false); issue = IntelligenceIssue(.changed) }
              } label: {
                Label(evidence.time.formatted(date: .abbreviated, time: .shortened), systemImage: "arrow.down.right")
                  .font(.footnote).frame(minHeight: 44, alignment: .leading)
              }.accessibilityHint(words("查看原话", "Open the original text"))
            }
          }
        }
      }
      if !localResult, !following {
        Button(words("追问", "Follow up")) {
          following = true
          question = ""
          focused = true
        }.frame(minHeight: 44)
      }
    }
  }

  private func valid(_ originals: [IntelligenceOriginal]) -> Bool {
    for (id, citations) in Dictionary(grouping: originals, by: \.talk) {
      guard conversation == nil || conversation == id,
            let talk = phone.book.talks.first(where: { $0.id == id }), talk.intelligencePublic else { return false }
      let version = talk.intelligenceVersion
      let lines = Set(talk.transcript.map(\.id))
      guard citations.allSatisfy({ $0.version == version && lines.contains($0.line) }) else { return false }
    }
    return true
  }

  private func clear(keepHistory: Bool) {
    generation = UUID()
    request?.cancel()
    request = nil
    result = nil
    issue = nil
    if !keepHistory { history = []; following = false }
  }

  private func submit(local: Bool) {
    guard let library = phone.library, let contract = IntelligenceAskContract.shared, available else { return }
    let text = question.intelligenceTrimmed
    guard !text.isEmpty && text.unicodeScalars.count <= contract.maxQuestion else {
      issue = IntelligenceIssue(.format)
      return
    }
    let config = phone.intelligence.config
    let history = (following && !local ? history : []).filter { valid($0.answer.originals) }
    clear(keepHistory: !history.isEmpty)
    let ticket = generation
    focused = false
    localResult = local
    let language = IntelligenceLanguage.current
    let zone = TimeZone.current
    request = Task(priority: .userInitiated) {
      defer { if generation == ticket { request = nil } }
      do {
        let answer: IntelligenceAnswer
        if local {
          let talks = await library.intelligenceTalks(scope: conversation)
          answer = await Task.detached(priority: .userInitiated) {
            contract.local(text, talks: talks, language: language, zone: zone)
          }.value
        } else {
          guard let config, config.enabled else { throw IntelligenceIssue(.config) }
          if let pause = phone.intelligence.pause, pause.active { throw pause.issue }
          let client = IntelligenceClient(service: config.service)
          answer = try await contract.ask(text, history: history, language: language, now: Date(),
            zone: zone, client: client, search: { query in
              let talks = await library.intelligenceTalks(scope: conversation)
              return contract.search(talks, for: query, language: language, zone: zone)
            }, readable: { originals in
              guard await library.intelligenceOriginalsValid(originals, scope: conversation, configuration: config)
              else { throw IntelligenceIssue(.changed) }
            })
        }
        try Task.checkCancellation()
        guard generation == ticket,
              await library.intelligenceOriginalsValid(answer.originals, scope: conversation, configuration: local ? nil : config),
              generation == ticket, valid(answer.originals) else { throw IntelligenceIssue(.changed) }
        result = answer
        following = false
        if !local, !answer.sentences.isEmpty {
          self.history = Array((history + [IntelligenceAskTurn(question: text, answer: answer)]).suffix(contract.maxHistory))
        }
      } catch is CancellationError {
        return
      } catch {
        guard generation == ticket else { return }
        let failure = error as? IntelligenceIssue ?? IntelligenceIssue(.storage)
        if !local, failure.blocksService, let config {
          _ = try? await library.intelligenceSetPause(failure, config: config)
          phone.scheduleIntelligence()
        }
        if generation == ticket { issue = failure }
      }
    }
  }
}

private struct IntelligenceOriginalPage: View {
  @Environment(Phone.self) private var phone
  let selection: IntelligenceSelection

  var body: some View {
    let ids = Set(selection.originals.map(\.line))
    let first = selection.originals[0]
    Group {
      if let talk = phone.book.talks.first(where: { $0.id == first.talk }), talk.intelligencePublic,
         talk.intelligenceVersion == first.version {
        ScrollViewReader { proxy in
          ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
              ForEach(talk.transcript) { line in
                VStack(alignment: .leading, spacing: 4) {
                  HStack {
                    SwiftUI.Text(talk.intelligenceSpeaker(line, .current))
                    SwiftUI.Text(line.start.clock).monospacedDigit()
                  }.font(.footnote).foregroundStyle(Paper.muted)
                  SwiftUI.Text(line.text ?? "").textSelection(.enabled)
                }
                .padding(6).frame(maxWidth: .infinity, alignment: .leading)
                .background(ids.contains(line.id) ? Paper.searchMark : Color.clear)
                .id(line.id)
              }
            }.padding(20)
          }
          .task { proxy.scrollTo(first.line, anchor: .center) }
        }
      } else {
        SwiftUI.Text(words("原话已变化或不可查看。", "The original text changed or is unavailable.")).padding(20)
      }
    }
    .font(Paper.body)
    .page(words("对话原话", "Original conversation"))
  }
}
