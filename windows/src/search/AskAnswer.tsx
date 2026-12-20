import { requestErrorMessage, words } from "../words";
import { useEffect, useState } from "react";
import { api } from "../api";
import { formatDateTime, formatReadingDate, localDay } from "../dates";
import type { Lang } from "../i18n";
import { searchSourceName } from "../SourceIcons";
import { ReplyText } from "../ui/ReplyText";
import { AGENT_SESSION_NAMES } from "../../../packages/record/agent-tools";
import { askQuoteLead, askQuoteTurns, audioSource } from "./askText";
import type { AskEvidence, AskQuery, AskReply } from "./askTypes";
import { searchWords } from "./words";

export type AskTurn = { question: string; reply?: AskReply; failure?: unknown };
type Answer = Extract<AskReply, { status: "answered" }>;

const dateTime = formatDateTime;

function modelMessage(code: string, until: string | undefined, lang: Lang) {
  const t = searchWords(lang);
  const category = code.split(":")[0];
  if (until && ["rate_limited", "quota", "network"].includes(category)) {
    const time = dateTime(until, lang);
    if (time) return t.cooldown(time);
  }
  const messages = new Map([
    ["budget", t.budget], ["quota", t.quota], ["rate_limited", t.rateLimited], ["network", t.network],
    ["content_refused", t.contentRefused], ["config_error", t.noModel], ["no_model", t.noModel], ["not_configured", t.noModel],
    ["key_unbound", t.key], ["auth", t.auth], ["bad_request", t.badRequest], ["timeout", t.incomplete], ["server_error", t.incomplete],
    ["schema_mismatch", t.incomplete], ["invalid_json", t.incomplete], ["unknown", t.incomplete], ["cli_missing", t.cliMissing],
    ["cli_not_logged_in", t.cliLogin], ["cli_outdated", t.cliOutdated], ["cli_model_unavailable", t.cliModel], ["cli_network", t.cliNetwork],
    ["cli_runtime_missing", t.cliRuntime], ["cli_failed", t.cliFailed], ["usage_record_failed", t.usageFailed],
  ]);
  return /^[a-z_]+(?::[1-5][0-9]{2})?$/.test(code) ? messages.get(category) ?? t.unknown : t.incomplete;
}

function speakerName(speaker: string, source: string, lang: Lang) {
  const t = searchWords(lang);
  if (speaker === "AI") return AGENT_SESSION_NAMES[source] ?? speaker;
  if (speaker === "我") return t.me;
  if (speaker === "其他人") return t.otherPeople;
  return speaker.replace(/^对方/, t.other);
}

function subject(item: AskEvidence, lang: Lang) {
  if (audioSource(item.source)) return "";
  const known = new Set([searchSourceName(item.source, lang), AGENT_SESSION_NAMES[item.source], "未知项目"]);
  return [...new Set(item.title.split(" · ").map(part => part.trim()))]
    .filter(part => part && !known.has(part) && !item.quote?.includes(part.replace(/…$/, ""))).join(" · ");
}

function describe(query: AskQuery, lang: Lang) {
  const date = (value?: string | null) => {
    if (!value) return "";
    const day = /^\d{4}-\d{2}-\d{2}$/.test(value) ? localDay(value) : new Date(value);
    return Number.isFinite(day.getTime()) ? formatReadingDate(day, lang) : "";
  };
  const first = date(query.from), last = date(query.to);
  return [query.keywords, first && last && first !== last ? `${first} – ${last}` : first || last,
    query.source && searchSourceName(query.source, lang)].filter(Boolean).join(searchWords(lang).comma);
}

function AnswerBody({ answer, lang, open }: { answer: Answer; lang: Lang; open: (item: AskEvidence) => void }) {
  const t = searchWords(lang);
  const sources = new Map(answer.evidence.map(item => [item.n, item]));
  const lines = answer.sentences.map(sentence => {
    for (const n of sentence.cites) {
      const item = sources.get(n);
      if (!item?.quote) continue;
      const lead = askQuoteLead(sentence.text, item.quote);
      if (lead === null) continue;
      const turns = askQuoteTurns(item.quote, item.source);
      if (turns.length) return { sentence, item, lead, turns };
    }
    return { sentence };
  });

  function cited(text: string, cites: number[]) {
    const end = /[。！？；.!?;]$/.test(text) ? text.length - 1 : text.length;
    return <><ReplyText text={text.slice(0, end)} />{cites.map(n => {
      const item = sources.get(n);
      return item && <button key={n} type="button" className="link ask-cite" aria-label={`${t.source} ${n}`} onClick={() => open(item)}>{n}</button>;
    })}{text.slice(end)}</>;
  }

  return <>
    <div className="ask-sentences">{lines.map(({ sentence, item, lead, turns }, index) => <div key={index} className="ask-sentence">
      {item && turns ? <>
        {lead && lines[index - 1]?.lead !== lead && <div><ReplyText text={lead + t.colon.trimEnd()} /></div>}
        {turns.map((turn, i) => <div key={i}>
          {turn.speaker && <span className="ask-speaker" data-me={turn.speaker === "我"}>{speakerName(turn.speaker, item.source, lang)}</span>}
          {i === turns.length - 1 ? cited(turn.text, sentence.cites) : <ReplyText text={turn.text} />}
        </div>)}
      </> : cited(sentence.text, sentence.cites)}
    </div>)}</div>
    <div className="ask-sources">
      {[...sources.values()].sort((a, b) => a.n - b.n).map(item => {
        const turns = askQuoteTurns(item.quote ?? "", item.source);
        const quote = lines.some(line => line.item?.n === item.n) ? undefined : turns.length
          ? turns.map(turn => (turn.speaker ? speakerName(turn.speaker, item.source, lang) + t.colon : "") + turn.text).join("\n")
          : item.quote;
        return <button key={item.n} type="button" className="ask-source" aria-description={words(lang).openTimeline} onClick={() => open(item)}>
          <span className="ask-source-number mono-numbers">{item.n}</span>
          <span className="ask-source-body"><span className="ask-source-meta">
            {[searchSourceName(item.source, lang), dateTime(item.t_start, lang), subject(item, lang)].filter(Boolean).join(t.comma)}
          </span>{quote && <span className="ask-source-quote">{quote}</span>}</span>
        </button>;
      })}
    </div>
  </>;
}

export function AskAnswer({ turns, current, lang, scoped, open, retry, followUp }: {
  turns: AskTurn[]; current: string; lang: Lang; scoped: boolean; open: (item: AskEvidence) => void;
  retry: (index: number) => void; followUp: (text: string) => void;
}) {
  const t = searchWords(lang);
  const [followUpText, setFollowUpText] = useState("");
  const last = turns.at(-1);
  return <section className="ask-answer" aria-label={t.ask}>
    {turns.map(({ question, reply, failure }, index) => {
      const error = reply?.status === "error" ? modelMessage(reply.error, reply.until, lang) : failure ? requestErrorMessage(failure, lang, words(lang).serviceUnavailable) : "";
      const busy = !reply && !failure;
      return <div className="ask-turn" key={index}>
        <p className="ask-question">{error && turns.length === 1 && question === current ? t.cannotAnswer : question}</p>
        {busy && <AskProgress label={t.asking} />}
        {error && <div className="load-failed"><span role="alert">{error}</span>
          <button type="button" className="quiet" onClick={() => retry(index)}>{t.retry}</button></div>}
        {reply?.status === "answered" && reply.sentences.length > 0 && <AnswerBody answer={reply} lang={lang} open={open} />}
        {(reply?.status === "not_found" || reply?.status === "answered" && !reply.sentences.length) && <div role="status" className="ask-no-evidence">
          <p>{scoped ? t.notFoundInScope : t.notFound}</p>
          {reply.queries.length > 0 && <div className="ask-queries">
            <div>{t.searched}</div>{reply.queries.map((query, i) => <div key={i}>{describe(query, lang)}</div>)}
          </div>}
        </div>}
      </div>;
    })}
    {last?.reply && last.reply.status !== "error" && <form className="ask-follow-up" onSubmit={event => {
      event.preventDefault();
      if (!followUpText.trim()) return;
      followUp(followUpText.trim());
      setFollowUpText("");
    }}>
      <input aria-label={t.followUp} placeholder={t.followUp} value={followUpText} onChange={event => setFollowUpText(event.target.value)} />
      {followUpText.trim() && <button className="link" type="submit">{t.ask}</button>}
    </form>}
  </section>;
}

export async function askHistory(turns: AskTurn[], question: string, lang: Lang, scope: Parameters<typeof api.ask>[0]["scope"], signal: AbortSignal) {
  const history = turns.flatMap(turn => {
    const result = turn.reply;
    if (!result || result.status === "error") return [];
    return [{ question: turn.question, answer: result.status === "answered" && result.sentences.length
      ? result.sentences.map(sentence => sentence.text).join(" ") : searchWords(lang).notFound }];
  }).slice(-3);
  return api.ask({ question, language: lang, scope, history }, signal);
}

function AskProgress({ label }: { label: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), 350);
    return () => window.clearTimeout(timer);
  }, []);
  return shown ? <div className="ask-pending" role="status"><span className="spinner" aria-hidden />{label}</div> : null;
}
