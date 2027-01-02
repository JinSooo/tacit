import CollectorCore
import SwiftUI

struct VoiceDirectoryLink: View {
  @Environment(ViewerStore.self) private var store

  var body: some View {
    if let route = store.api.currentBinding, store.canManageVoices(on: route) {
      SettingsLinkRow(title: VoiceDirectory.title, icon: "user") {
        store.path.append(.settings(.savedVoices))
      }
    }
  }
}

/// A name groups samples for browsing. Playback, renaming and removal are
/// always addressed to an individual example, including when names match.
struct VoiceDirectory: View {
  static var title: String { L10n.text(zh: "熟人声纹", en: "Saved voices") }
  let store: ViewerStore
  var choose: ((String) -> Void)?
  @State private var player = VoicePlayer()
  @State private var samples: [VoiceSample]?
  @State private var query = ""
  @State private var expanded: String?
  @State private var renaming: VoiceSample?
  @State private var forgetting: VoiceSample?
  @State private var failed = false
  @State private var saving = false
  @State private var reload = 0

  private struct Access: Hashable {
    let route: HubBinding.Route?
    let revision: Int
  }

  private var route: HubBinding.Route? {
    guard store.momentWindowVisible, let route = store.api.currentBinding, store.canManageVoices(on: route)
    else { return nil }
    return route
  }

  private func clear() {
    player.stop()
    samples = nil
    expanded = nil
    renaming = nil
    forgetting = nil
    failed = false
  }

  var body: some View {
    let access = Access(route: route, revision: reload)
    Group {
      if let library = FamiliarVoiceLibrary(store: store, route: access.route) {
        SettingsForm {
          if failed {
            Section {
              HStack {
                Text(L10n.text(zh: "暂时无法读取熟人声纹。", en: "Couldn’t load saved voices."))
                Spacer()
                Button(L10n.text(zh: "重试", en: "Retry")) { reload += 1 }
              }
            }
          } else if let samples {
            directory(samples, library: library)
          } else {
            ProgressView().controlSize(.small)
          }
        }
        .disabled(saving)
        .sheet(item: $renaming) { sample in
          VoiceRename(item: sample) { name in
            try await library.edit(sample.id, expected: sample.name, replacement: name)
            renaming = nil
            reload += 1
          }
        }
        .confirmationDialog(L10n.text(zh: "忘记这份声纹？", en: "Forget this voiceprint?"),
                            isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }),
                            presenting: forgetting) { row in
          Button(L10n.text(zh: "忘记", en: "Forget"), role: .destructive) {
            saving = true
            Task {
              defer { saving = false }
              do {
                try await library.edit(row.id, expected: row.name, replacement: nil)
                reload += 1
              } catch {
                clear()
                failed = true
              }
            }
          }
          Button(L10n.cancel, role: .cancel) {}
        } message: { row in
          Text(L10n.text(zh: "将从本机移除「\(row.name)」在 \(row.date) 的这份声纹。其他样本、原录音和已确认的名字都会保留。",
                         en: "Remove this voiceprint for \(row.name) from \(row.date) on this Mac. Other samples, original recordings and confirmed names will stay."))
        }
      } else {
        Text(L10n.text(zh: "暂时无法读取熟人声纹。", en: "Couldn’t load saved voices.")).foregroundStyle(Palette.muted)
      }
    }
    .task(id: access) {
      clear()
      guard let library = FamiliarVoiceLibrary(store: store, route: access.route) else { query = ""; return }
      do {
        let result = try await library.list()
        guard !Task.isCancelled, access.route == route else { return }
        samples = result
        if Set(result.map(\.name)).count < FamiliarVoice.searchStartsAt { query = "" }
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
    .segmentCutHold(.draft, roots: Set(samples?.map(\.root) ?? [])) {
      clear()
      reload += 1
    }
    .onChange(of: query) { player.stop(); expanded = nil }
    .onDisappear { player.stop() }
  }

  @ViewBuilder private func directory(_ rows: [VoiceSample], library: FamiliarVoiceLibrary) -> some View {
    let groups = FamiliarVoice.directory(rows, query: query, name: \.name)
    if rows.isEmpty {
      Section {
        Text(L10n.text(zh: "还没有记住的声音", en: "No saved voices yet"))
        Text(L10n.text(zh: "给对话里的人起名时，选「在本机记住这个声音」。下次起名时就能比对。",
                       en: "Choose “Remember this voice on this Mac” when naming someone. Next time, you can compare their voice."))
          .foregroundStyle(Palette.muted)
      }
    } else {
      if Set(rows.map(\.name)).count >= FamiliarVoice.searchStartsAt {
        SourceFinder(query: $query, label: L10n.text(zh: "搜索名字", en: "Search names"))
      }
      if groups.isEmpty {
        Text(L10n.text(zh: "没有找到这个名字", en: "No matching names")).foregroundStyle(Palette.muted)
      }
      Section {
        ForEach(groups) { group in
          let open = group.name == expanded
          Button {
            player.stop()
            expanded = open ? nil : group.name
          } label: {
            HStack {
              DisclosureChevron(expanded: open, sideways: true).foregroundStyle(Palette.muted)
              Text(group.name).lineLimit(2)
              Spacer(minLength: 8)
              let count = group.samples.count
              Text(L10n.text(zh: "\(count) 份样本", en: count == 1 ? "1 sample" : "\(count) samples"))
                .foregroundStyle(Palette.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityValue(open ? L10n.Settings.expanded : L10n.Settings.collapsed)
          if open {
            if let choose {
              Button(L10n.text(zh: "用这个名字", en: "Use this name")) {
                player.stop()
                choose(group.name)
              }.buttonStyle(.link).padding(.leading, 18)
            }
            ForEach(group.samples) { sample in
              sampleRow(sample, library: library).padding(.leading, 18)
            }
          }
        }
      } footer: {
        Text(L10n.text(zh: "声纹只保存在这台 Mac 上，原声到期后仍可比对。",
                       en: "Voiceprints stay on this Mac. You can still compare them after the audio expires."))
      }
    }
  }

  private func sampleRow(_ sample: VoiceSample, library: FamiliarVoiceLibrary) -> some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 3) {
        Text(sample.date)
        Text(sample.duration).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
      }
      Spacer(minLength: 2)
      if sample.playable {
        VoiceListen(target: .sample(sample.id), root: sample.root, player: player, library: library)
      } else {
        Text(L10n.text(zh: "原声不可用", en: "Audio unavailable")).foregroundStyle(Palette.muted)
      }
      if choose == nil {
        Menu {
          Button(L10n.text(zh: "改名", en: "Rename")) { player.stop(); renaming = sample }
          Divider()
          Button(L10n.text(zh: "忘记…", en: "Forget…"), role: .destructive) { player.stop(); forgetting = sample }
        } label: {
          PhIcon("dots-three", size: 18, label: L10n.text(zh: "管理声纹", en: "Manage voiceprint") + " · " + sample.name + " · " + sample.date)
            .frame(width: 24)
        }
        .menuStyle(.button).menuIndicator(.hidden).fixedSize()
        .help(L10n.text(zh: "管理声纹", en: "Manage voiceprint"))
      }
    }
  }
}

private struct VoiceRename: View {
  let item: VoiceSample
  let save: (String) async throws -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var input = ""
  @State private var saving = false
  @State private var failed = false

  var body: some View {
    let name = ConversationParticipantAlias.normalized(input) ?? ""
    VStack(alignment: .leading, spacing: 12) {
      Text(L10n.text(zh: "给这份声纹改名", en: "Rename this voiceprint")).font(.headline)
      Text(item.date).foregroundStyle(Palette.muted)
      TextField(L10n.text(zh: "名字", en: "Name"), text: $input).textFieldStyle(.roundedBorder)
      Text(L10n.text(zh: "只影响以后比对，已确认的对话名字不会改变。",
                     en: "Only future comparisons will change. Confirmed names in conversations will stay."))
        .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      if failed {
        Text(L10n.text(zh: "未能改名，请重试。", en: "Couldn’t rename this voiceprint. Try again."))
          .foregroundStyle(Palette.attention)
      }
      HStack {
        Spacer()
        Button(L10n.cancel) { dismiss() }.keyboardShortcut(.cancelAction)
        Button(L10n.save) {
          saving = true
          Task {
            defer { saving = false }
            do { try await save(name) } catch { failed = true }
          }
        }
        .buttonStyle(.accent).disabled(name.isEmpty || name == item.name).disabledWhileComposing()
      }
    }
    .onAppear { input = item.name }
    .disabled(saving).interactiveDismissDisabled(saving).padding(22).frame(width: 360)
  }
}
