import SwiftUI

struct VoicePlayButton: View {
  @Environment(Phone.self) private var phone
  let source: VoiceExample
  var savedID: UUID?
  let label: String
  var body: some View {
    let selected = phone.selectedClip == source.anchor
    Button {
      phone.playVoice(source, savedID: savedID)
    } label: {
      Label(selected ? words("停止试听", "Stop") : label, systemImage: selected ? "stop.fill" : "play.fill")
        .labelStyle(.titleAndIcon).frame(minHeight: 36)
    }
    .foregroundStyle(selected ? Paper.accent : Paper.text).buttonStyle(.borderless)
    .accessibilityHint(phone.status == .recording ? words("试听时暂停录音", "Recording pauses during playback") : "")
    .onDisappear { if phone.selectedClip == source.anchor { phone.stopPlayback() } }
  }
}

struct VoiceReferenceRow: View {
  let row: RememberedVoice.Row
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 12) {
        details.fixedSize(horizontal: true, vertical: false)
        Spacer(minLength: 0)
        listening.fixedSize(horizontal: true, vertical: false)
      }
      VStack(alignment: .leading, spacing: 8) { details; listening }
    }
    .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
  }

  private var details: some View {
    VStack(alignment: .leading, spacing: 4) {
      SwiftUI.Text(row.name).font(Paper.body).foregroundStyle(Paper.ink)
      PreferenceNote(row.source.start.calendarLabel(month: .abbreviated) + "  " + row.source.start.clock)
    }
  }

  @ViewBuilder private var listening: some View {
    if row.playable {
      VoicePlayButton(source: row.source, savedID: row.id, label: words("听样本", "Sample"))
    } else {
      PreferenceNote(words("原声不可用", "Audio unavailable"))
    }
  }
}

private extension RememberedVoice.Row {
  var sourceLabel: String { source.start.sentenceClock(includingDate: true) }
}

struct RememberedVoicesPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.scenePhase) private var scenePhase
  var choose: ((String) -> Void)?
  @State var expandedName: String?
  @State private var query = ""
  @State private var rows: [RememberedVoice.Row]?
  @State private var pending: RememberedVoice.Row?
  @State private var renaming: RememberedVoice.Row?
  @State private var failed = false
  @State private var saving = false

  var body: some View {
    Form {
      if let rows, !rows.isEmpty {
        directory(rows)
      } else if rows != nil && !failed {
        PreferenceNote(words("在对话里长按对方的发言，选「这是谁…」来记住声音。",
                             "Press and hold a speaker’s words and choose “Name this speaker…” to save a voice."))
      } else if !failed {
        PaperLoading(words("读取声纹", "Loading voiceprints"))
      }
      if failed {
        SwiftUI.Text(words("无法更新熟人声纹。", "Couldn’t update saved voices.")).foregroundStyle(Paper.warning)
        Button(words("重试", "Retry")) { Task { await reload() } }
      }
    }
    .disabled(saving)
    .page(words("熟人声纹", "Saved voices"))
    .task(id: phone.book.revision) { await reload() }
    .onChange(of: scenePhase) { if scenePhase == .active { Task { await reload() } } }
    .onChange(of: query) { if !query.isEmpty { expandedName = nil } }
    .confirmationDialog(words("忘记这份声纹？", "Forget this voiceprint?"),
                        isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                        titleVisibility: .visible, presenting: pending) { row in
      Button(words("忘记", "Forget"), role: .destructive) {
        saving = true
        Task {
          defer { saving = false }
          do { try await update(row, to: nil) }
          catch { await reload(); failed = true }
        }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { row in
      SwiftUI.Text(words("只删除「\(row.name)」在 \(row.sourceLabel) 的这份声纹，原录音和已确认的名字都保留。",
                         "Only the voiceprint for \(row.name) from \(row.sourceLabel) will be deleted. Recordings and confirmed names stay."))
    }
    .sheet(item: $renaming) { row in
      VoiceNameEditor(row: row) { name in try await update(row, to: name) }
    }
  }

  @ViewBuilder private func directory(_ rows: [RememberedVoice.Row]) -> some View {
    let all = FamiliarVoice.directory(rows, query: "", name: \.name)
    let groups = query.isEmpty ? all : FamiliarVoice.directory(rows, query: query, name: \.name)
    if all.count >= FamiliarVoice.searchStartsAt || !query.isEmpty {
      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass").foregroundStyle(Paper.muted).accessibilityHidden(true)
        PreferenceInput(words("搜索名字", "Search names"), text: $query)
          .autocorrectionDisabled().textInputAutocapitalization(.never)
        if !query.isEmpty {
          Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
            .buttonStyle(.borderless).foregroundStyle(Paper.muted)
            .accessibilityLabel(words("清除搜索", "Clear search"))
        }
      }
    }
    if groups.isEmpty {
      PreferenceNote(words("没有找到这个名字。", "No matching name."))
    } else {
      Section {
        ForEach(groups) { group in
          let expanded = Binding(get: { expandedName == group.name }, set: { expandedName = $0 ? group.name : nil })
          DisclosureGroup(isExpanded: expanded) {
            if let choose {
              Button(words("用这个名字", "Use this name")) { choose(group.name) }
                .buttonStyle(.borderless).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
            ForEach(group.samples) { row in
              Divider()
              sample(row)
            }
          } label: {
            VStack(alignment: .leading, spacing: 4) {
              SwiftUI.Text(group.name).font(Paper.body).foregroundStyle(Paper.ink)
                .fixedSize(horizontal: false, vertical: true)
              let count = group.samples.count
              let amount = words("\(count) 份声纹", count == 1 ? "1 voiceprint" : "\(count) voiceprints")
              let date = group.samples[0].source.start.calendarLabel(month: .abbreviated)
              PreferenceNote(expanded.wrappedValue ? amount : amount + " · " + date)
            }.padding(.vertical, 4)
          }
          .disclosureGroupStyle(PaperDisclosureStyle(itemCount: group.samples.count))
        }
      } footer: {
        PreferenceNote(words("声纹只保存在这台 iPhone 上，原声到期后仍可比对。",
                             "Voiceprints stay on this iPhone and can be compared after the recording expires."))
      }
    }
  }

  private func sample(_ row: RememberedVoice.Row) -> some View {
    HStack(alignment: .center, spacing: 4) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) {
          PreferenceNote(row.sourceLabel).fixedSize()
          Spacer(minLength: 0)
          audio(row).fixedSize()
        }
        VStack(alignment: .leading, spacing: 4) {
          PreferenceNote(row.sourceLabel)
          audio(row)
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
      if choose == nil {
        Menu {
          Button(words("改名字…", "Rename…")) { phone.stopPlayback(); renaming = row }
          Button(words("忘记这份声纹…", "Forget this voiceprint…"), role: .destructive) {
            phone.stopPlayback()
            pending = row
          }
        } label: {
          Image(systemName: "ellipsis").foregroundStyle(Paper.text).frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(words("管理\(row.name)在\(row.sourceLabel)的声纹", "Manage \(row.name), \(row.sourceLabel)"))
      }
    }.padding(.vertical, 4)
  }

  @ViewBuilder private func audio(_ row: RememberedVoice.Row) -> some View {
    if row.playable {
      VoicePlayButton(source: row.source, savedID: row.id,
                      label: words("试听 \(row.source.seconds) 秒", "Play \(row.source.seconds) sec"))
        .accessibilityLabel(phone.selectedClip == row.source.anchor
          ? words("停止试听", "Stop")
          : words("试听\(row.name)在\(row.sourceLabel)的声音", "Listen to \(row.name), \(row.sourceLabel)"))
    } else {
      PreferenceNote(words("原声不可用", "Audio unavailable"))
    }
  }

  private func update(_ row: RememberedVoice.Row, to name: String?) async throws {
    guard let library = phone.library else { throw LocalError.missing }
    try await library.editRememberedVoice(row, replacement: name)
    if let name {
      query = ""
      expandedName = name
    }
    await phone.refresh()
    await reload()
  }

  private func reload() async {
    do {
      guard let library = phone.library else { throw LocalError.missing }
      let result = try await library.rememberedVoices(picking: choose != nil)
      guard !Task.isCancelled else { return }
      rows = result
      if result.isEmpty { query = "" }
      if !result.contains(where: { $0.name == expandedName }) { expandedName = nil }
      failed = false
    } catch {
      guard !Task.isCancelled else { return }
      rows = nil
      failed = true
    }
  }
}

private struct VoiceNameEditor: View {
  @Environment(\.dismiss) private var dismiss
  let row: RememberedVoice.Row
  let save: (String) async throws -> Void
  @State private var draft: String
  @State private var busy = false
  @State private var failed = false

  init(row: RememberedVoice.Row, save: @escaping (String) async throws -> Void) {
    self.row = row
    self.save = save
    _draft = State(initialValue: row.name)
  }

  var body: some View {
    let name = TranscriptEdit.validName(draft)
    NavigationStack {
      Form {
        Section {
          PreferenceInput(words("名字", "Name"), text: $draft)
            .autocorrectionDisabled().textInputAutocapitalization(.words)
            .onChange(of: draft) { failed = false }
        } header: {
          SwiftUI.Text(row.sourceLabel)
        } footer: {
          PreferenceNote(words("只改这份声纹的名字，过去的对话保持原样。",
                               "This changes only this voiceprint. Past conversations stay as they are."))
        }
        if failed || name == nil {
          SwiftUI.Text(failed ? words("没有保存，请重新核对这份声纹。", "Couldn’t save. Check this voiceprint again.")
                        : words("请换一个名字。", "Choose a different name.")).foregroundStyle(Paper.warning)
        }
      }
      .disabled(busy)
      .navigationTitle(words("改声纹名字", "Rename voiceprint")).toolbarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(words("取消", "Cancel")) { dismiss() }.disabled(busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(words("保存", "Save")) {
            guard let name, !name.isEmpty, name != row.name, !busy else { return }
            busy = true
            Task {
              do { try await save(name); dismiss() }
              catch { busy = false; failed = true }
            }
          }.disabled(busy || name?.isEmpty != false || name == row.name)
        }
      }
    }.interactiveDismissDisabled(busy)
  }
}

struct VoiceEditorOptions: View {
  @Environment(Phone.self) private var phone
  let talk: Conversation
  let line: SpokenLine
  @Binding var draft: String
  @Binding var example: VoiceExample?
  @State private var review: VoiceReview?
  @State private var picking = false
  @State private var failed = false
  @State private var loaded = false

  private var hasName: Bool { TranscriptEdit.validName(draft)?.isEmpty == false }

  var body: some View {
    Group {
      if let review {
        if let match = review.match {
          Section(words("声音相近", "Similar voice")) {
            VoiceReferenceRow(row: match)
            Button(words("用这个名字", "Use this name")) { draft = match.name }
              .disabled(draft == match.name)
          }
        }
        Section {
          if review.canBrowse {
            Button(words("从熟人声纹选名字", "Choose from saved voices")) {
              phone.stopPlayback()
              picking = true
            }
          }
          VoicePlayButton(source: review.source, label: words("听这次的声音，\(review.source.seconds) 秒",
                                                              "Listen to this speaker, \(review.source.seconds) sec"))
          if review.saved {
            PreferenceNote(words("本机已记住这个声音，改名只影响本场。", "Voice saved on this iPhone. Name changes apply only here."))
          } else {
            Toggle(words("在本机记住这个声音", "Remember this voice on this iPhone"),
                   isOn: Binding(get: { example != nil }, set: { example = $0 ? review.source : nil }))
              .disabled(!hasName)
          }
        } footer: {
          if example != nil {
            PreferenceNote(words("请先征得对方同意，声纹会加密保留到你忘记它或删除来源记录。",
                                 "Ask permission first. The encrypted voiceprint stays until you forget it or delete the source record."))
          }
        }
      } else if failed {
        PreferenceNote(words("暂时无法比对声音，仍可给本场起名。", "Voice comparison unavailable. You can still name this speaker here."))
      } else if loaded && talk.isPrivate != true && line.canPlay && line.speakerCorrection == nil {
        PreferenceNote(words("同一人的可用原声满 6 秒才能记住声音。", "At least 6 seconds of usable speech are needed to remember a voice."))
      } else {
        PreferenceNote(words("名字只在这场对话里使用。", "The name applies only to this conversation."))
      }
    }
    .onChange(of: TranscriptEdit.validName(draft)) { example = nil }
    .sheet(isPresented: $picking) {
      RememberedVoicesPage(choose: { name in
        phone.stopPlayback()
        example = nil
        draft = name
        picking = false
      })
    }
    .task(id: phone.book.revision) {
      guard let library = phone.library else { return }
      do {
        let result = try await library.reviewVoice(talk: talk.id, line: line)
        guard !Task.isCancelled else { return }
        if result?.source != example || result?.saved == true { example = nil }
        review = result
        failed = false
        loaded = true
      } catch {
        guard !Task.isCancelled else { return }
        review = nil
        example = nil
        failed = true
      }
    }
  }
}
