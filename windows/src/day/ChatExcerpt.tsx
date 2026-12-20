import { useCallback, useMemo, useState } from "react";
import { fetchRecords, PrivateBadge } from "../ActivityRecords";
import type { RecordSummary } from "../backendTypes";
import { formatTime, type Lang } from "../i18n";
import { timelineWords } from "../timeline/words";
import { Loading } from "../ui/States";
import { useResource } from "../useResource";
import { chatName, chatSpeaker, newestFirst, recordTitle } from "./model";
import { dayWords } from "./words";

const limit = 40;

export function ChatExcerpt({ records, selected, locate, lang, revision, row, open, keepVisible }: {
  records: RecordSummary[]; selected?: string; locate?: string; lang: Lang; revision: number;
  row: (id: string) => React.Ref<HTMLButtonElement> | undefined; open: (id: string) => void; keepVisible: (id: string) => void;
}) {
  const chats = useMemo(() => {
    const groups = new Map<string, RecordSummary[]>();
    for (const record of records.toSorted((a, b) => newestFirst(b, a))) {
      const name = chatName(record)!;
      const messages = groups.get(name);
      if (messages) messages.push(record);
      else groups.set(name, [record]);
    }
    return groups;
  }, [records]);

  return <div className="history-members">
    {[...chats].map(([name, messages]) => <Chat key={name} messages={messages} name={chats.size > 1 ? name : undefined}
      selected={selected} locate={locate} lang={lang} revision={revision} row={row} open={open} keepVisible={keepVisible} />)}
  </div>;
}

function Chat({ messages, name, selected, locate, lang, revision, row, open, keepVisible }: {
  messages: RecordSummary[]; name?: string; selected?: string; locate?: string; lang: Lang; revision: number;
  row: (id: string) => React.Ref<HTMLButtonElement> | undefined; open: (id: string) => void; keepVisible: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [anchor, setAnchor] = useState(selected);
  // A keyboard step within the excerpt should not shift the window it is stepping through.
  const target = messages.some(record => record.id === locate) ? locate : undefined;
  if (target !== undefined && anchor !== target) setAnchor(target);
  const count = expanded ? messages.length : Math.min(messages.length, limit);
  const index = messages.findIndex(record => record.id === (target ?? anchor));
  const start = Math.min(messages.length - count, Math.max(0, index - Math.floor(count / 2)));
  const preview = messages.slice(start, start + count);
  const ids = preview.map(record => record.id).join(",");
  const all = messages.map(record => record.id).join(",");
  const load = useCallback(async (signal: AbortSignal) => {
    const result = await fetchRecords(ids, signal);
    // When the entire preview is title-only, read the rest to find the messages with text.
    if (all !== ids && !result.some(record => record.body)) {
      const attempted = new Set(ids.split(","));
      const rest = await fetchRecords(all.split(",").filter(id => !attempted.has(id)).join(","), signal);
      return { records: [...result, ...rest], fallback: true };
    }
    return { records: result, fallback: false };
  }, [ids, all]);
  const { data, error } = useResource(ids + "/" + all, load, 0, true, revision);
  const bodies = new Map((error ? [] : data?.records ?? []).map(record => [record.id, record.body]));
  const shown = error || data?.fallback ? messages : preview;

  return <div className="chat-lines history-chat">
    {name !== undefined && <h4>{name}</h4>}
    {!data && !error ? <Loading lang={lang} label={dayWords(lang).loadingOriginals} /> : shown.map((message, index) => {
      const time = formatTime(message.t_start, lang);
      const repeated = index > 0 && formatTime(shown[index - 1].t_start, lang) === time;
      const speaker = chatSpeaker(message, lang);
      const body = bodies.get(message.id);
      return <button type="button" key={message.id} ref={row(message.id)} className="chat-line" data-day-record={message.id}
        aria-current={selected === message.id ? "true" : undefined} onClick={() => open(message.id)}>
        <span className="history-time mono-numbers">{!repeated && time}</span>
        <span className="chat-text">{body ? <>{speaker.name && <b data-me={speaker.me}>{speaker.name}</b>}{body}</> : recordTitle(message, lang)}</span>
        {message.sensitivity === "private" && <PrivateBadge lang={lang} />}
      </button>;
    })}
    {messages.length > limit && data && shown === preview && <button type="button" className="link" aria-expanded={expanded}
      onClick={() => {
        if (selected && shown.some(message => message.id === selected)) {
          setAnchor(selected);
          keepVisible(selected);
        }
        setExpanded(!expanded);
      }}>{expanded ? dayWords(lang).collapse : timelineWords(lang).allMessages(messages.length)}</button>}
  </div>;
}
