import { useCallback, useState, type ReactNode } from "react";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { CopyButton } from "../ui/CopyButton";
import { Loading } from "../ui/States";
import { useResource } from "../useResource";
import { noteDiagnosticButton, ReportRequestContext, type ReportRequest } from "./actions";
import { makeShare, type Share } from "./share";
import { reportWords } from "./words";

export function IssueReportProvider({ children, lang }: { children: ReactNode; lang: Lang }) {
  const [request, show] = useState<ReportRequest>();
  const close = () => {
    show(undefined);
    requestAnimationFrame(() => request?.trigger?.focus());
  };
  return <ReportRequestContext.Provider value={show}>
    {children}
    {request && <IssueReport request={request} lang={lang} close={close} />}
  </ReportRequestContext.Provider>;
}

function IssueReport({ request, lang, close }: { request: ReportRequest; lang: Lang; close: () => void }) {
  const load = useCallback(async () => {
    const context = await api.reportContext(+request.from, +request.to).catch(() => ({ buttons: [], incomplete: true }));
    return makeShare(request.category, context, request.from, request.to, "unresolved", lang);
  }, [lang, request]);
  const { data } = useResource("issue-report", load);
  return <IssueReportPreview lang={lang} preview={data} close={close} />;
}

export function IssueReportPreview({ lang, preview, close }: { lang: Lang; preview?: Share; close: () => void }) {
  const t = reportWords(lang);
  const [error, setError] = useState(false);
  return <ConfirmDialog title={t.reportPreview} close={close}>
    <div className="issue-report">
      {preview ? <>
        <p className="muted">{t.publicIssue}</p>
        <div className="issue-report-body" tabIndex={0}><strong>{preview.title}</strong><p>{preview.body}</p></div>
      </> : <Loading lang={lang} />}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={close}>{t.close}</button>
        {preview && <CopyButton lang={lang} className="button" text={() => {
          noteDiagnosticButton("report.copy");
          return preview.text;
        }} />}
        {preview?.url && <button type="button" className="button primary" onClick={() => {
          noteDiagnosticButton("report.github");
          void api.openDiagnosticIssue(preview.url!).then(() => setError(false), () => setError(true));
        }}>{t.openGitHub}</button>}
      </div>
      {error && <p className="attention" role="alert">{t.failed}</p>}
    </div>
  </ConfirmDialog>;
}
