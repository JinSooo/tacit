import { useContext, useState } from "react";
import { sessionReadback } from "./sessionReadback";
import type { SearchHitRange } from "../../../packages/record/search-snippet";
import { RecordText } from "../ActivityRecords";
import { speakerDisplayName } from "../audioWords";
import type { HistoryRecord } from "../backendTypes";
import { formatTime, type Lang } from "../i18n";
import { LocatePassage } from "../search/focus";
import { recordSourceApp, sourceLabel } from "../SourceIcons";
import { ReplyText } from "../ui/ReplyText";
import { recordWords } from "./words";

const previewLines = 40;

/** The words of an AI session. */
export function SessionBody({ record, lang, hit }: { record: HistoryRecord; lang: Lang; hit?: SearchHitRange }) {
  const { lead, turns } = sessionReadback(record);
  const parts = [{ role: "", text: lead, start: record.body.length - record.body.trimStart().length }, ...turns].filter(part => part.text);
  // A hit across two turns, or on the marker between them, can only be shown in the text as stored.
  if (!turns.length || hit && !parts.some(part => hit.start >= part.start && hit.end <= part.start + part.text.length)) {
    return <RecordText record={record} lang={lang} showCopy={false} searchRange={hit} />;
  }
  return <SessionTurns key={record.id} parts={parts} tool={sourceLabel(recordSourceApp(record), lang)} lang={lang} hit={hit} />;
}

/** Who said what, the name once per run of the same speaker. A long session starts with its first lines. */
function SessionTurns({ parts, tool, lang, hit }: {
  parts: { role: string; text: string; start: number; at?: string }[]; tool: string; lang: Lang; hit?: SearchHitRange;
}) {
  const t = recordWords(lang);
  const locate = useContext(LocatePassage);
  const [all, setAll] = useState(false);
  const total = parts.reduce((count, part) => count + part.text.split("\n").length, 0);
  let left = all || hit ? Infinity : previewLines;
  const shown = parts.flatMap(part => {
    if (left <= 0) return [];
    const lines = part.text.split("\n"), text = lines.slice(0, left).join("\n");
    left -= lines.length;
    return [{ ...part, text }];
  });
  return <div className="record-session">
    <dl>{shown.map(({ role, text, start, at }, index) => {
      const from = hit && hit.start - start, to = hit && hit.end - start;
      const name = role === "AI" ? tool : role && speakerDisplayName(role, lang);
      return <div key={index}>
        {name && <dt data-me={role !== "AI"}>{shown[index - 1]?.role === role ? <span className="visually-hidden">{name}</span> : name}
          {at && <time className="muted mono-numbers" dateTime={at} title={formatTime(at, lang, "seconds")}
            aria-label={formatTime(at, lang, "seconds")}>{formatTime(at, lang)}</time>}
        </dt>}
        <dd>{from !== undefined && to !== undefined && from >= 0 && to <= text.length
          ? <>{text.slice(0, from)}<mark ref={locate}>{text.slice(from, to)}</mark>{text.slice(to)}</>
          : role === "AI" ? <ReplyText text={text} /> : text}</dd>
      </div>;
    })}</dl>
    {!hit && total > previewLines &&
      <button className="link" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t.collapse : t.l("展开全部", "Show all")}</button>}
  </div>;
}
