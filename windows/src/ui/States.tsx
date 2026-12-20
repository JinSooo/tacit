import { useEffect, useState, type ReactNode } from "react";
import { IssueReportButton, noteDiagnosticButton } from "../report/actions";
import type { ReportCategory } from "../report/share";
import { words } from "../words";
import type { Lang } from "../i18n";

/** Reading from this computer is usually faster than this, so most of the time nothing flashes. */
const LOADING_DELAY = 350;

export function Loading({ lang, label, page = false }: { lang: Lang; label?: string; page?: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), LOADING_DELAY);
    return () => window.clearTimeout(timer);
  }, []);
  return shown ? <div className={page ? "loading loading-page" : "loading"} role="status" aria-label={label ?? (lang === "zh" ? "正在读取" : "Loading")}>
    <i className="spinner" aria-hidden />
  </div> : null;
}

/** The whole page has nothing to show: one sentence in the middle. */
export const EmptyPage = ({ children }: { children: ReactNode }) => <p className="empty-page" role="status">{children}</p>;

/** One block of a page has nothing to show: one sentence where its content would be. */
export const EmptyNote = ({ children }: { children: ReactNode }) => <p className="empty-note">{children}</p>;

/** Why something could not be read, with a way to try again. */
export function LoadFailed({ lang, children, retry, report, range }: {
  lang: Lang; children: ReactNode; retry?: () => void; report?: ReportCategory; range?: () => { from: Date; to: Date };
}) {
  return <p className="load-failed" role="alert">{children}
    {retry && <button type="button" className={report ? "quiet" : "link"} onClick={() => {
      if (report) noteDiagnosticButton("retry");
      retry();
    }}>{words(lang).retry}</button>}
    {report && <IssueReportButton lang={lang} category={report} range={range} />}
  </p>;
}
