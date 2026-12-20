import { useContext } from "react";
import { fetchRecords } from "../ActivityRecords";
import { api } from "../api";
import type { HistoryRecord, RecordSummary } from "../backendTypes";
import { chatName, chatSpeaker } from "../day/model";
import { formatTime, type Lang } from "../i18n";
import { LocatePassage } from "../search/focus";
import { privateMark } from "../timeline/SegmentRow";
import type { SearchHitRange } from "../../../packages/record/search-snippet";

const inOrder = (a: RecordSummary, b: RecordSummary) => Date.parse(a.t_start) - Date.parse(b.t_start) || a.id.localeCompare(b.id);

/** One message alone does not tell what it is about: up to eight before and after it in the same chat. Empty when it stands alone. */
export async function messagesAround(record: HistoryRecord, listed: HistoryRecord[], signal: AbortSignal): Promise<HistoryRecord[]> {
  const room = chatName(record), start = Date.parse(record.t_start);
  if (!room || !Number.isFinite(start)) return [];
  // Reading one in the middle leaves the list as it is. The first and the last bring a few more on their side.
  if (listed.slice(1, -1).some(row => row.id === record.id)) return listed;
  const page = await api.chatRecordCandidates({
    from: new Date(start - 3_600_000).toISOString(), to: new Date(start + 3_600_000).toISOString(), source: record.source,
  });
  signal.throwIfAborted();
  const ids = page.records.filter(row => chatName(row) === room).sort(inOrder).map(row => row.id);
  const at = ids.indexOf(record.id);
  if (at < 0) return [];
  const near = ids.slice(Math.max(0, at - 8), at + 9).filter(id => !listed.some(row => row.id === id));
  const messages = [...listed, ...(await fetchRecords(near.join(","), signal)).filter(row => row.body)].sort(inOrder);
  return messages.length > 1 ? messages : [];
}

/** The message being read in the chat around it: all of its words, and the others as in the timeline. */
export function ChatRecord({ record, messages, lang, hit, open }: {
  record: HistoryRecord; messages: HistoryRecord[]; lang: Lang; hit?: SearchHitRange; open: (id: string) => void;
}) {
  const locate = useContext(LocatePassage);
  return <div className="chat-lines record-chat">
    {messages.map((message, index) => {
      const time = formatTime(message.t_start, lang), speaker = chatSpeaker(message, lang), current = message.id === record.id;
      const body = current ? record.body : message.corrections?.at(-1)?.body ?? message.body;
      const line = <>
        <span className="nested-record-time mono-numbers">{index && formatTime(messages[index - 1].t_start, lang) === time ? "" : time}</span>
        <span className="chat-text">{speaker.name && <b data-me={speaker.me}>{speaker.name}</b>}{current && hit
          ? <>{body.slice(0, hit.start)}<mark ref={locate}>{body.slice(hit.start, hit.end)}</mark>{body.slice(hit.end)}</> : body}</span>
        {message.sensitivity === "private" && privateMark(lang)}
      </>;
      return current ? <div key={message.id} className="chat-line" aria-current="true">{line}</div>
        : <button type="button" key={message.id} className="chat-line" onClick={() => open(message.id)}>{line}</button>;
    })}
  </div>;
}
