import AppKit
import CollectorCore
import SwiftUI

struct IssueReportRequest: Identifiable {
  let id = UUID()
  let category: DiagnosticShare.Category
  let range: ClosedRange<Date>

  init(_ category: DiagnosticShare.Category, range: ClosedRange<Date>? = nil, now: Date = Date()) {
    self.category = category
    self.range = range ?? (now.addingTimeInterval(-15 * 60)...now)
  }
}

struct IssueReportButton: View {
  @Environment(ViewerStore.self) private var store
  let request: () -> IssueReportRequest

  var body: some View {
    Button(L10n.text(zh: "报告", en: "Report")) {
      store.noteDiagnosticButton(.openReport)
      store.issueReportRequest = request()
    }.buttonStyle(.accentLink).fixedSize()
  }
}

struct TimelineFailureLine: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.readingScale) private var readingScale
  let text: String
  let request: () -> IssueReportRequest
  var retry: (() -> Void)?

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Text(text).foregroundStyle(Palette.attention)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
      if let retry {
        Button(L10n.retry) {
          store.noteDiagnosticButton(.retry)
          retry()
        }.buttonStyle(.accentLink).fixedSize()
      }
      IssueReportButton(request: request)
    }
    .font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
  }
}

struct IssueReportSheet: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.viewerAccent) private var accent
  let request: IssueReportRequest
  @State private var preview: DiagnosticShare?
  @State private var copied = false

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.text(zh: "报告预览", en: "Report preview"))
        .font(.system(size: TextSize.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
      if let preview {
        Text(L10n.text(zh: "GitHub 上的问题是公开的，由你确认后提交。", en: "GitHub issues are public. You choose whether to submit."))
          .foregroundStyle(Palette.muted)
        ScrollView {
          VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: preview.title).fontWeight(.semibold)
            Text(verbatim: preview.body).lineSpacing(4)
          }
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 300)
      } else {
        DelayedProgress().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      HStack(spacing: 8) {
        Spacer()
        Button(L10n.Settings.close) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        if let preview {
          Button(copied ? L10n.Settings.copied : L10n.text(zh: "复制", en: "Copy")) {
            store.noteDiagnosticButton(.copyReport)
            NSPasteboard.general.clearContents()
            copied = NSPasteboard.general.setString(preview.text, forType: .string)
          }.buttonStyle(.neutral)
          if preview.url != nil {
            Button(L10n.text(zh: "在 GitHub 打开", en: "Open in GitHub")) {
              store.noteDiagnosticButton(.openReportOnGitHub)
              preview.openGitHub { _ = NSWorkspace.shared.open($0) }
            }.buttonStyle(.accent)
          }
        }
      }
    }
    .padding(24).frame(width: 520, height: 400, alignment: .topLeading)
    .font(.system(size: TextSize.body))
    .background(Palette.paper).foregroundStyle(Palette.ink).tint(accent)
    .task { await prepare() }
  }

  private func prepare() async {
    preview = try? await request.preview(store: store)
  }
}

extension IssueReportRequest {
  @MainActor func preview(store: ViewerStore) async throws -> DiagnosticShare {
    let observations = await store.localDiagnosticHistory?.recentButtons(from: range.lowerBound, to: range.upperBound)
    try Task.checkCancellation()
    return DiagnosticShare.make(category: category, appVersion: store.update.currentVersion,
      systemVersion: ProcessInfo.processInfo.operatingSystemVersion, range: range,
      recovery: .unresolved, buttons: observations?.buttons ?? [], incomplete: observations?.incomplete ?? true,
      chinese: LanguageStore.shared.resolved == .zh)
  }
}
