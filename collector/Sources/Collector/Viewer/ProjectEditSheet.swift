import SwiftUI
import CollectorCore

struct ProjectEdit: Identifiable {
  enum Kind { case rename, merge }
  let project: Project
  let kind: Kind
  var id: String { project.id }
}

struct ProjectMenuActions: View {
  let project: Project
  @Environment(ViewerStore.self) private var store

  var body: some View {
    Button(L10n.renameProject + "…") { store.projectEdit = .init(project: project, kind: .rename) }
    Button(L10n.mergeIntoAnotherProject + "…") { store.projectEdit = .init(project: project, kind: .merge) }
      .disabled(!store.projects.contains { $0.id != project.id })
    Divider()
    Button(L10n.removeProject, role: .destructive) { store.projectToRemove = project }
      .disabled(store.removingProject)
  }
}

struct ProjectEditSheet: View {
  let edit: ProjectEdit
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @FocusState private var nameFocused: Bool
  @State private var name: String
  @State private var targetID: String?
  @State private var confirming = false
  @State private var saving = false
  @State private var error: String?

  init(edit: ProjectEdit) {
    self.edit = edit
    _name = State(initialValue: edit.project.name)
  }

  private var targets: [Project] { store.projects.filter { $0.id != edit.project.id } }
  private var target: Project? { targets.first { $0.id == targetID } }
  private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var validName: Bool {
    (1...60).contains(trimmedName.unicodeScalars.count) &&
      !trimmedName.unicodeScalars.contains { $0.properties.generalCategory == .control }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(edit.kind == .rename ? L10n.renameProject : L10n.mergeIntoAnotherProject)
        .font(.system(size: TextSize.title, weight: .semibold))
      switch edit.kind {
      case .rename:
        TextField(L10n.projectName, text: $name).focused($nameFocused)
          .textFieldStyle(.plain)
          .padding(.horizontal, 12).padding(.vertical, 8)
          .readingField(focused: nameFocused)
          .onSubmit { if validName { submit(trimmedName) } }
        if !validName { Text(L10n.keepProjectNameLength).foregroundStyle(Palette.muted) }
      case .merge:
        if confirming, let target {
          Text(L10n.confirmProjectMerge(edit.project.name, target.name))
            .fixedSize(horizontal: false, vertical: true)
        } else {
          Picker(L10n.project, selection: $targetID) {
            Text(L10n.chooseProjectToMergeInto).tag(nil as String?)
            ForEach(targets) { Text($0.name).tag(Optional($0.id)) }
          }
          .labelsHidden().accessibilityLabel(L10n.chooseProjectToMergeInto)
        }
      }
      if let error { Text(error).foregroundStyle(Palette.attention) }
      HStack {
        if confirming {
          Button(L10n.back) { confirming = false; error = nil }.buttonStyle(.neutral)
        }
        Spacer()
        Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        switch edit.kind {
        case .rename:
          Button(L10n.save) { submit(trimmedName) }
            .buttonStyle(.accent).keyboardShortcut(.defaultAction)
            .disabled(!validName)
            .disabledWhileComposing()
        case .merge:
          if confirming {
            Button(L10n.mergeProject) { if let target { submit(target.id) } }
              .buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(target == nil)
          } else {
            Button(L10n.Settings.continueAction) { confirming = true }
              .buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(target == nil)
          }
        }
      }
    }
    .font(.system(size: TextSize.body))
    .padding(24)
    .frame(width: 400)
    .awaitingSave(saving)
    .onAppear { if edit.kind == .rename { nameFocused = true } }
    .onChange(of: targetID) { _, _ in confirming = false; error = nil }
    .onChange(of: target == nil) { _, missing in if missing { confirming = false } }
  }

  private func submit(_ value: String) {
    guard !saving else { return }
    saving = true
    error = nil
    Task {
      defer { saving = false }
      do {
        try await store.editProject(edit, value: value)
        dismiss()
      } catch is CancellationError {
      } catch {
        self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      }
    }
  }
}
