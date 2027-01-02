import CollectorCore
import SwiftUI

extension IncrementalBackup {
  struct Recording: Decodable, Sendable {
    let token: String
    let day: String
    let time: String?
    let bytes: Int64

    func label(_ ordinal: Int) -> String {
      let size = IncrementalBackup.byteCount(bytes)
      // Legacy points have the original directory date but no authenticated
      // clock. The session identifier is not a substitute for a start time.
      if let time { return "\(time) · \(size)" }
      return L10n.text(zh: "录音 \(ordinal) · \(size)", en: "Recording \(ordinal) · \(size)")
    }
  }

  struct RecordingList {
    let days: [String]
    let items: [String: [Recording]]

    init(_ choices: [Recording]) throws {
      guard !choices.isEmpty else { throw Failure(code: "backup_media_missing") }
      let groups = Dictionary(grouping: choices, by: \.day)
      days = groups.keys.sorted(by: >)
      items = groups
    }
  }
}

struct BackupRecordingPicker: View {
  let choices: IncrementalBackup.RecordingList
  let cancel: () -> Void
  let save: (String) -> Void
  @State private var day: String
  @State private var token: String

  init(choices: IncrementalBackup.RecordingList, cancel: @escaping () -> Void, save: @escaping (String) -> Void) {
    self.choices = choices
    self.cancel = cancel
    self.save = save
    let latest = choices.days.first ?? ""
    _day = State(initialValue: latest)
    _token = State(initialValue: choices.items[latest]?.first?.token ?? "")
  }

  var body: some View {
    let items = choices.items[day] ?? []
    VStack(alignment: .leading, spacing: 10) {
      Picker(L10n.text(zh: "录音日期", en: "Recording date"), selection: Binding(
        get: { day }, set: { selected in
          day = selected
          token = choices.items[selected]?.first?.token ?? ""
        })) {
        ForEach(choices.days, id: \.self) { date in Text(date).tag(date) }
      }
      Picker(L10n.text(zh: "录音", en: "Recording"), selection: $token) {
        ForEach(Array(items.enumerated()), id: \.element.token) { index, row in
          Text(row.label(index + 1)).tag(row.token)
        }
      }
      HStack {
        Button(L10n.text(zh: "返回", en: "Back"), action: cancel).buttonStyle(.neutral)
        Spacer()
        Button(L10n.text(zh: "另存所选录音…", en: "Save selected recording…")) { save(token) }
          .buttonStyle(.accent).disabled(!items.contains { $0.token == token })
      }
    }
  }
}
