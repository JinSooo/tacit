import { createContext, useContext } from "react";
import { api } from "../api";
import type { Lang } from "../i18n";
import type { DiagnosticButton, ReportCategory } from "./share";
import { reportWords } from "./words";

export type ReportRequest = { category: ReportCategory; from: Date; to: Date; trigger?: HTMLElement };
export const ReportRequestContext = createContext<((request: ReportRequest) => void) | undefined>(undefined);

export function noteDiagnosticButton(button: DiagnosticButton) {
  void api.noteDiagnosticButton?.(button).catch(() => {});
}

export function IssueReportButton({ category, lang, range }: { category: ReportCategory; lang: Lang; range?: () => { from: Date; to: Date } }) {
  const show = useContext(ReportRequestContext);
  return <button type="button" className="quiet" onClick={event => {
    const to = new Date();
    noteDiagnosticButton("report.open");
    show?.({ category, trigger: event.currentTarget, ...(range?.() ?? { from: new Date(+to - 15 * 60_000), to }) });
  }}>{reportWords(lang).report}</button>;
}
