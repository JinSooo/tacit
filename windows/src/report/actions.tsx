import { noteDiagnosticButton } from "./diagnostic";
import { lang, present } from "../session";
import { Button } from "../ui/Controls";
import { IssueReport } from "./IssueReport";
import type { ReportCategory } from "./share";
import { reportWords } from "./words";

export type ReportRequest = { category: ReportCategory; from: Date; to: Date };

export function report(category: ReportCategory = "timeline_load", range?: { from: Date; to: Date }) {
  const to = new Date();
  noteDiagnosticButton("report.open");
  const request = { category, ...(range ?? { from: new Date(+to - 900000), to }) };
  present(() => <IssueReport request={request} />);
}
export function IssueReportButton(p: { category: ReportCategory; range?: () => { from: Date; to: Date } }) {
  return <Button kind="quiet" label={reportWords(lang()).report} onPress={() => report(p.category, p.range?.())} />;
}
