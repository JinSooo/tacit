import { useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { CaretRightIcon } from "@phosphor-icons/react";
import { AGENT_SESSION_SOURCES } from "../../../packages/record/agent-tools";
import { isWeChatSource } from "../../../packages/record/desktop-sources";
import { sessionReadback } from "../record/sessionReadback";
import { durationText, fetchRecords, RecordRow, type OpenRecord } from "../ActivityRecords";
import { api } from "../api";
import { speakerDisplayName } from "../audioWords";
import { chatSpeaker, recordTitle, sessionOrigin } from "../day/model";
import type { ConversationDetail, HistoryRecord, TimelineItem } from "../backendTypes";
import { isConversation } from "../record/ConversationDetail";
import { formatTime, type Lang } from "../i18n";
import { useDisclosure } from "../ReaderState";
import { isSkeleton, sourceLabel, recordSourceApp } from "../SourceIcons";
import { ReplyText } from "../ui/ReplyText";
import { Loading, LoadFailed } from "../ui/States";
import { useResource } from "../useResource";
import { requestErrorMessage, words } from "../words";
import { SegmentActionRow, useSegmentActions } from "./SegmentActions";
import { listedText, segmentTimes } from "./rows";
import { InlineRecordingLabel, privateMark } from "./SegmentRow";
import { timelineWords } from "./words";

export interface SpokenTurn { speaker?: string; me?: boolean; /** Written by an AI tool, with its formatting. */ reply?: boolean; text: string }
type ExcerptText = { renderText?: (text: string) => ReactNode };
const turnLimit = 6, chatLimit = 40;
const spokenWords = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "");

/** Who said what, the name once per run of the same speaker. */
export function SpokenTurns({ turns, lang, more, open, opensFromText = false, renderText }: ExcerptText & {
  turns: SpokenTurn[]; lang: Lang; more: string; open: () => void; opensFromText?: boolean;
}) {
  const shown = turns.slice(0, turnLimit);
  const dialogue = <dl className="spoken-turns" data-speakers={shown.some(turn => turn.speaker)}>
      {shown.map((turn, index) => {
        const before = shown[index - 1];
        const repeated = before && before.speaker === turn.speaker && before.me === turn.me;
        return <div key={index}>
          <dt data-me={turn.me}>{repeated ? <span className="visually-hidden">{turn.speaker}</span> : turn.speaker}</dt>
          <dd>{turn.reply ? <ReplyText text={turn.text} renderText={renderText} /> : renderText?.(turn.text) ?? turn.text}</dd>
        </div>;
      })}
    </dl>;
  return <div className="spoken">
    {opensFromText ? <div className="spoken-excerpt">{dialogue}
      <button type="button" className="spoken-excerpt-open" aria-label={more} title={more} onClick={open} />
    </div> : dialogue}
    {turns.length > turnLimit && <button type="button" className="link" lang={lang} onClick={open}>{more}</button>}
  </div>;
}

/** The part of a conversation that falls into these records. One conversation may run through several segments. */
export function conversationTurns(scene: ConversationDetail, members: HistoryRecord[], lang: Lang): SpokenTurn[] {
  const start = Math.min(...members.map(record => Date.parse(record.t_start))) - 1_000;
  const end = Math.max(...members.map(record => Date.parse(record.t_end ?? record.t_start))) + 1_000;
  return scene.turns.flatMap(turn => {
    const at = Date.parse(turn.at), text = turn.text.trim();
    if (!text || at < start || at > end) return [];
    return [{ speaker: speakerDisplayName(turn.speaker, lang), me: turn.speaker === "我" || turn.speaker === "Me", text }];
  });
}

export function sessionTurns(record: HistoryRecord, lang: Lang): SpokenTurn[] {
  const tool = sourceLabel(recordSourceApp(record), lang);
  return sessionReadback(record).turns.filter(turn => turn.text).slice(0, turnLimit + 1)
    .map(({ role, text }) => role === "AI" ? { speaker: tool, reply: true, text } : { speaker: speakerDisplayName("我", lang), me: true, text });
}

const chatName = (record: HistoryRecord) => isWeChatSource(record.source) && record.body ? record.context?.chat || undefined : undefined;

/** Messages of one chat, read from top to bottom as in the chat window. Opening a line shows its original record. */
function ChatLines({ name, messages, lang, open, renderText }: ExcerptText & {
  name?: string; messages: HistoryRecord[]; lang: Lang; open: OpenId;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? messages : messages.slice(0, chatLimit);
  return <div className="chat-lines">
    {name && <h4>{name}</h4>}
    {shown.map((message, index) => {
      const time = formatTime(message.t_start, lang), speaker = chatSpeaker(message, lang);
      return <button type="button" key={message.id} className="chat-line" onClick={() => open(message.id)}>
        <span className="nested-record-time mono-numbers">{index && formatTime(shown[index - 1].t_start, lang) === time ? "" : time}</span>
        <span className="chat-text">{speaker.name && <b data-me={speaker.me}>{speaker.name}</b>}{renderText?.(message.body ?? "") ?? message.body}</span>
        {message.sensitivity === "private" && privateMark(lang)}
      </button>;
    })}
    {messages.length > chatLimit && <button type="button" className="link" onClick={() => setAll(!all)}>
      {all ? words(lang).collapse : timelineWords(lang).allMessages(messages.length)}</button>}
  </div>;
}

type OpenId = (id: string) => void;

/** What a segment was made from: the words people said first, other records one line each, screens and pages folded. */
export function SegmentRecords({ item, day, date, draft = false, lang, changed, openRecord, story, extra, renderText }: ExcerptText & {
  item: TimelineItem; /** The day on screen. */ day: string; /** The backend's own day. */ date: string; draft?: boolean; lang: Lang;
  changed: () => void; openRecord: OpenRecord; story?: () => void; extra?: ReactNode;
}) {
  const t = words(lang), timeline = timelineWords(lang);
  const ids = [...new Set(item.record_ids ?? [])], key = ids.join(",");
  const [attempt, setAttempt] = useState(0);
  const [showBackground, setShowBackground] = useDisclosure<boolean>(`background:${date}/${item.id}`, false);
  const { offer } = useSegmentActions();
  const load = useCallback(async (signal: AbortSignal) => {
    const records = (await fetchRecords(key, signal)).filter(record => !draft || record.sensitivity !== "private")
      .sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start) || a.id.localeCompare(b.id));
    const scenes: ConversationDetail[] = [];
    for (const record of records) {
      if (!isConversation(record) || record.sensitivity === "private" || scenes.some(scene => scene.record_ids.includes(record.id))) continue;
      const scene = await api.conversation(record.id).catch(() => null);
      signal.throwIfAborted();
      if (scene) scenes.push(scene);
    }
    return { records, scenes };
  }, [key, draft]);
  const { data, error } = useResource(key + ":" + draft, load, 30_000, true, attempt);
  const open: OpenId = id => openRecord(id, changed);
  const title = listedText(item, draft, lang).title.trim();
  const says = (turns: SpokenTurn[]) => turns.length === 1 && spokenWords(turns[0].text) === spokenWords(title);
  const times = segmentTimes(item, day, lang).join("–");

  const setRecordingLabel = useContext(InlineRecordingLabel);
  const onlyScene = data?.scenes.length === 1 ? data.scenes[0] : undefined;
  const first = data?.records[0];
  const start = Date.parse(item.t_start), end = Date.parse(item.t_end);
  const inline = !!(onlyScene && first && data?.records.length === ids.length
    && (onlyScene.title == null || onlyScene.title.trim() === item.title.trim())
    && start === Date.parse(first.t_start) && end > start && item.active_seconds > 0
    && end === Math.max(...data.records.map(record => Date.parse(record.t_end ?? record.t_start)))
    && data.records.every(record => record.source === first.source && onlyScene.record_ids.includes(record.id)
      && record.sensitivity !== "private" && record.sensitivity !== "redacted" && !record.redactions)
    && conversationTurns(onlyScene, data.records, lang).length);
  const source = inline && first ? sourceLabel(recordSourceApp(first), lang) : undefined;
  const duration = source && end - start >= 60_000 ? durationText(end - start, lang) : undefined;
  useEffect(() => {
    setRecordingLabel?.(source ? { source, duration } : undefined);
    return () => setRecordingLabel?.(undefined);
  }, [setRecordingLabel, source, duration]);

  let body: ReactNode = null;
  if (data) {
    const content = data.records.filter(record => !isSkeleton(record.source));
    const background = content.length ? data.records.filter(record => isSkeleton(record.source)) : [];
    const main = content.length ? content : data.records;
    const chats = new Map<string, HistoryRecord[]>();
    for (const record of main) {
      const name = chatName(record);
      if (name) chats.set(name, [...chats.get(name) ?? [], record]);
    }
    const drawn = new Set<string>();
    const entries = main.flatMap((record): ReactNode[] => {
      const name = chatName(record);
      if (name) {
        if (drawn.has(name)) return [];
        drawn.add(name);
        const messages = chats.get(name)!;
        const named = chats.size > 1 || name !== title && messages.some(message => String(message.context?.extra?.group) === "1");
        return [<ChatLines renderText={renderText} key={"chat:" + name} name={named ? name : undefined} messages={messages} lang={lang} open={open} />];
      }
      const scene = data.scenes.find(scene => scene.record_ids.includes(record.id));
      if (scene) {
        if (drawn.has(scene.id)) return [];
        drawn.add(scene.id);
        const members = main.filter(member => scene.record_ids.includes(member.id)), turns = conversationTurns(scene, members, lang);
        const repeats = !scene.title || scene.title.trim() === item.title.trim();
        const whole = inline;
        // The segment is this one recording: its line above already has the time and the name.
        if (whole && says(turns)) return [<button key={record.id} type="button" className="link spoken-open" onClick={() => open(record.id)}>{t.showOriginal}</button>];
        return [<div key={record.id} className="spoken-record">
          {!whole && <RecordRow record={record} lang={lang} open={open} title={repeats ? sourceLabel(recordSourceApp(record), lang) : recordTitle(record, lang) + (lang === "zh" ? "：" : ": ") + scene.title} knownTime={main.length === 1 ? times : undefined}
            until={members.reduce<string | undefined>((latest, member) => {
              const end = member.t_end ?? member.t_start;
              return !latest || Date.parse(end) > Date.parse(latest) ? end : latest;
            }, undefined)} />}
          {turns.length > 0 && !says(turns) && <SpokenTurns turns={turns} renderText={renderText} lang={lang} more={timeline.readConversation} opensFromText={whole} open={() => open(record.id)} />}
        </div>];
      }
      if (AGENT_SESSION_SOURCES.has(record.source)) {
        const turns = sessionTurns(record, lang);
        if (turns.length) return [<div key={record.id} className="spoken-record">
          <RecordRow record={record} lang={lang} open={open} title={sessionOrigin(record, lang)} knownTime={main.length === 1 ? times : undefined} />
          <SpokenTurns turns={turns} renderText={renderText} lang={lang} more={timeline.readSession} open={() => open(record.id)} />
        </div>];
      }
      const repeats = ids.length === 1 && record.title.trim() === item.title.trim();
      return [<RecordRow key={record.id} record={record} lang={lang} open={open} title={repeats ? sourceLabel(recordSourceApp(record), lang) : undefined}
        knownTime={main.length === 1 ? times : undefined} />];
    });
    body = data.records.length ? <>
      {entries}
      {background.length > 0 && <div className="background-records">
        <button type="button" className="quiet" aria-expanded={showBackground} onClick={() => setShowBackground(!showBackground)}>
          {background.length > 1 && <i className="paper-stack" aria-hidden />}
          <CaretRightIcon className="background-caret" size={11} aria-hidden />{t.backgroundRecords(background.length)}
        </button>
        {showBackground && background.map(record => <RecordRow key={record.id} record={record} lang={lang} open={open} />)}
      </div>}
    </> : <p className="muted segment-note">{t.recordUnavailable}</p>;
  }
  return <div className="activity-records">
    {Boolean(error) && !data && <LoadFailed lang={lang} retry={() => setAttempt(value => value + 1)}>{requestErrorMessage(error, lang)}</LoadFailed>}
    {!data && !error && <Loading lang={lang} label={t.readingRecords} />}
    {body}
    <SegmentActionRow target={offer(item, date)} story={story} lang={lang}>{extra}</SegmentActionRow>
  </div>;
}
