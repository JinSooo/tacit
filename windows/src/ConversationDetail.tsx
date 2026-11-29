import { useCallback, type ReactNode } from "react";
import { api } from "./api";
import type { ConversationDetail as Detail, HistoryRecord } from "./backendTypes";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { useResource } from "./useResource";
import { words } from "./words";

export const isConversation = (record: Pick<HistoryRecord, "source">) => record.source.endsWith(".audio");

/**
 * One recorded conversation, the way the Mac window shows it: the summary and its points first, then the cleaned-up
 * transcript (noise out, one person's consecutive lines joined, speakers named "Me" / "Speaker 2"), and the
 * transcript as stored folded behind "Original text". Nothing here calls a model: the summary is written by the
 * background service ten minutes after the conversation ends, and is simply absent until then.
 */
export function ConversationBlocks({ records, lang, raw, rows }: {
  records: HistoryRecord[]; lang: Lang;
  /** The stored transcript, folded. */ raw: (records: HistoryRecord[]) => ReactNode;
  /** What to show when the conversation cannot be read: the ordinary record rows. */ rows: (records: HistoryRecord[]) => ReactNode;
}) {
  const first = records[0];
  const load = useCallback(() => api.conversation(first.id), [first.id]);
  const { data, error } = useResource(first.id, load);
  const t = words(lang);
  if (error) return <>{rows(records)}</>;
  if (data === undefined) return <DelayedMessage text={t.readingRecords} />;
  if (data === null) return <>{rows(records)}</>;
  // A segment can hold records of more than one conversation (a long gap or another meeting app in between).
  const rest = records.filter(record => !data.record_ids.includes(record.id));
  return <>
    <ConversationView detail={data} lang={lang}>{raw(records.filter(record => data.record_ids.includes(record.id)))}</ConversationView>
    {rest.length > 0 && rest.length < records.length && <ConversationBlocks records={rest} lang={lang} raw={raw} rows={rows} />}
  </>;
}

export function ConversationView({ detail, lang, children }: { detail: Detail; lang: Lang; children?: ReactNode }) {
  return <div className="conversation">
    {detail.summary && <p className="conversation-summary">{detail.summary}</p>}
    {detail.points.length > 0 && <ul className="conversation-points">{detail.points.map((point, index) => <li key={index}>{point}</li>)}</ul>}
    {detail.turns.length > 0 && <ol className="turns">
      {detail.turns.map((turn, index) => <li key={index} className="turn">
        <span className="turn-meta"><strong className="turn-speaker">{turn.speaker}</strong><span className="muted mono-numbers">{formatTime(turn.at, lang)}</span></span>
        <p>{turn.text}</p>
      </li>)}
    </ol>}
    {children}
  </div>;
}
