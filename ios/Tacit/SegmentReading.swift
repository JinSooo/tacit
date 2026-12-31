import SwiftUI

struct SegmentStart: Identifiable {
  let id: UUID
  let options: SegmentOptions
}

struct SegmentDeleteSheet: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  let talk: UUID
  let selection: SegmentStart

  @State private var end: UUID?
  @State private var preview: SegmentPreview?
  @State private var saving = false
  @State private var submitted = false
  @State private var failure: String?
  @State private var result: String?

  private var rows: ArraySlice<SpokenLine> {
    guard let first = selection.options.rows.firstIndex(where: { $0.id == selection.id }) else { return [] }
    return selection.options.rows[first...]
  }

  private var lastChoices: ArraySlice<SpokenLine> {
    if rows.count == selection.options.rows.count && !selection.options.canRemoveAllRows { return rows.dropLast() }
    return rows
  }

  var body: some View {
    NavigationStack {
      List {
        if submitted {
          SwiftUI.Text(resultMessage)
        } else if let preview {
          Section(words("将删除的原文和录音", "Transcript and audio to delete")) {
            let duration = Double(preview.commit.cut.until - preview.commit.cut.from) / 1_000_000
            let formatted = duration.formatted(.number.precision(.fractionLength(1)))
            SwiftUI.Text(words("所选片段约 \(formatted) 秒", "Selected segment is about \(formatted) seconds"))
              .foregroundStyle(Paper.muted)
            ForEach(preview.rows) { row($0) }
          }
          if !preview.copies.isEmpty {
            Section(words("同步撤回", "Withdraw on connected devices")) {
              ForEach(preview.copies.indices, id: \.self) { SwiftUI.Text(preview.copies[$0]) }
            }
          }
          if !preview.unverified.isEmpty {
            Section(words("待核对的录音副本", "Unverified recording copies")) {
              ForEach(preview.unverified.indices, id: \.self) { SwiftUI.Text(preview.unverified[$0]) }
            }
          }
          Button(role: .destructive) { Task { await confirm(preview) } } label: {
            SwiftUI.Text(words("永久删除所选片段", "Permanently delete segment")).foregroundStyle(Paper.warning)
          }
          .disabled(saving || preview.expires <= Date())
        } else {
          Section(words("选择最后一句", "Choose the last sentence")) {
            ForEach(lastChoices) { line in
              Button {
                end = line.id
                failure = nil
              } label: {
                HStack {
                  row(line)
                  Spacer()
                  if (end ?? selection.id) == line.id { Image(systemName: "checkmark").foregroundStyle(Paper.accent) }
                }
              }
              .accessibilityAddTraits((end ?? selection.id) == line.id ? .isSelected : [])
            }
          }
          Button(words("预览删除…", "Preview deletion…")) { Task { await preparePreview() } }
            .disabled(lastChoices.isEmpty || saving)
        }
        if saving { ProgressView() }
        if let failure { SwiftUI.Text(failure).foregroundStyle(Paper.warning) }
        if submitted && result == nil {
          Button(words("重试同步", "Retry sync")) { Task { await syncConfirmed() } }.disabled(saving)
        }
      }
      .navigationTitle(words("删除对话片段", "Delete conversation segment"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(submitted ? words("完成", "Done") : words("取消", "Cancel")) { Task { await close() } }
            .disabled(saving)
        }
      }
    }
    .interactiveDismissDisabled(saving || (preview != nil && !submitted))
    .task(id: phone.book.revision) { refreshResult() }
  }

  private var resultMessage: String {
    switch result {
    case "cleaned": return words("已删除这台 iPhone 上的原文和录音。", "The transcript and recording were deleted from this iPhone.")
    case "expired": return words("预览已过期，请重新选句。", "The preview expired. Select the sentences again.")
    case "cancelled": return words("已取消删除。", "Deletion cancelled.")
    default: return words("已确认，等待同步处理。", "Confirmed. Waiting to sync the deletion.")
    }
  }

  private func row(_ line: SpokenLine) -> some View {
    let options = selection.options.rows
    let spansDays = options.first?.start.day != options.last?.end.day
    return VStack(alignment: .leading, spacing: 4) {
      SwiftUI.Text(line.start.sentenceClock(includingDate: spansDays))
        .font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
      SwiftUI.Text(line.effectiveText ?? "").foregroundStyle(Paper.ink)
    }
  }

  private func channel(_ library: Library) async throws -> PhoneChannel {
    guard let binding = try PhoneBinding.load(library.vault) else { throw PhoneLinkError.notConnected }
    return try await PhoneChannel(binding: binding, transport: PhoneRoute.transport(for: binding), vault: library.vault)
  }

  private func preparePreview() async {
    guard let library = phone.library, !saving else { return }
    saving = true
    failure = nil
    defer { saving = false }
    do {
      let pipe = try await channel(library)
      preview = try await pipe.segmentPreview(library, talk: talk, first: selection.id, last: end ?? selection.id)
    } catch {
      failure = words("无法预览这段录音。请确认电脑在线，再重新选句。", "Couldn’t preview this segment. Check the computer connection and select the sentences again.")
    }
  }

  private func confirm(_ preview: SegmentPreview) async {
    guard let library = phone.library, !saving, !submitted else { return }
    do {
      try await library.segmentConfirm(preview)
      phone.stopPlayback()
      submitted = true
      failure = nil
      await syncConfirmed()
    } catch {
      failure = words("录音或预览已变化，请取消后重新选句。", "The recording or preview changed. Cancel and select the sentences again.")
    }
  }

  private func syncConfirmed() async {
    guard !saving else { return }
    saving = true
    await phone.connection.sync(phone, retry: true)
    refreshResult()
    saving = false
  }

  private func refreshResult() {
    guard submitted, result == nil, let preview, let library = phone.library,
          let state = try? SegmentLedger.load(library.vault, preview.owner),
          state.lastResult?.op == preview.commit.op else { return }
    result = state.lastResult?.outcome
  }

  private func close() async {
    guard !saving else { return }
    if !submitted, let preview, let library = phone.library {
      saving = true
      if let pipe = try? await channel(library) {
        try? await pipe.segmentCancel(preview, library: library)
        await phone.refresh()
      }
      saving = false
    }
    dismiss()
  }
}
