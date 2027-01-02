import { invoke, onMac } from "../bridge";
import { copyText } from "../ui/clipboard";
import { signal, View } from "nsh";
import { api } from "../api";
import { lang, t } from "../session";
import { Button, Failure, Footer, Label, Loading, Modal, Prose } from "../ui/Controls";
import { action, read } from "../useResource";
import { noteDiagnosticButton } from "./diagnostic";
import type { ReportRequest } from "./actions";
import { makeShare, type Share } from "./share";
import { reportWords } from "./words";

export function IssueReport(p: { request: ReportRequest }) {
  const r = p.request;
  const data = read(async () => {
    if (onMac()) return invoke<Share>("mac_issue", { category: r.category, from: +r.from, to: +r.to });
    const context = await api.reportContext(+r.from, +r.to).catch(() => ({ buttons: [], incomplete: true }));
    return makeShare(r.category, context, r.from, r.to, "unresolved", lang());
  });
  return <IssueReportPreview preview={data.value()} error={data.error()} />;
}

export function IssueReportPreview(p: { preview?: Share; error?: unknown }) {
  const w = reportWords(lang()),
    job = action(),
    copied = signal(false);
  function copy() {
    if (!p.preview) return;
    const text = p.preview.text;
    noteDiagnosticButton("report.copy");
    void job.run(
      () => copyText(text),
      () => copied.set(true),
    );
  }
  function publish() {
    const url = p.preview?.url;
    if (!url) return;
    noteDiagnosticButton("report.github");
    void job.run(() => api.openDiagnosticIssue(url));
  }
  return (
    <Modal
      title={w.reportPreview}
      width={690}
      id="issue-report-preview"
      footer={
        <Footer label={w.close}>
          {p.preview ? (
            <Button
              id="copy-issue"
              label={copied() ? t("已复制", "Copied") : t("复制", "Copy")}
              disabled={job.busy()}
              onPress={copy}
            />
          ) : null}
          {p.preview?.url ? (
            <Button kind="primary" label={w.openGitHub} onPress={publish} disabled={job.busy()} />
          ) : null}
        </Footer>
      }
    >
      {p.preview ? (
        <>
          <Label tone="muted">{w.publicIssue}</Label>
          <View selectable style={{ gap: 10 }}>
            <Prose bold>{p.preview.title}</Prose>
            <Prose>{p.preview.body}</Prose>
          </View>
        </>
      ) : !p.error ? (
        <Loading />
      ) : null}
      <Failure error={job.error() || p.error} fallback={w.failed} />
    </Modal>
  );
}
