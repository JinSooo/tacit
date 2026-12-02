import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { DecisionHistoryEvidence, DecisionHistorySide as DecisionSide } from "./backendTypes";
import { formatReadingDate } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { useResource } from "./useResource";
import { words } from "./words";

interface DecisionLocation { thread: string; fact: string; lang: Lang }

export function DecisionHistoryDisclosure({ thread, fact, lang, historyIds }: DecisionLocation & { historyIds: string[] }) {
  const [expanded, setExpanded] = useState(false);
  const [withdrawn, setWithdrawn] = useState<string[]>();
  if (withdrawn === historyIds) return null;
  return <div className="decision-history">
    <button className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {words(lang).decisionHistory}
    </button>
    {expanded && <DecisionHistoryContent thread={thread} fact={fact} lang={lang} withdraw={() => {
      setWithdrawn(historyIds);
      setExpanded(false);
    }} />}
  </div>;
}

function DecisionHistoryContent({ thread, fact, lang, withdraw }: DecisionLocation & { withdraw: () => void }) {
  const load = useCallback(() => api.decisionHistory(thread, fact), [thread, fact]);
  const { data, error } = useResource(fact, load, 30_000);
  const t = words(lang);
  useEffect(() => { if (error) withdraw(); }, [error, withdraw]);
  if (error) return null;
  if (!data) return <DelayedMessage text={t.readingRecords} />;
  return <div className="decision-history-content">
    <DecisionHistorySide side={data.previous} label={t.previousDecision} thread={thread} fact={fact} lang={lang} withdraw={withdraw} />
    <DecisionHistorySide side={data.current} label={t.currentDecision} thread={thread} fact={fact} lang={lang} withdraw={withdraw} />
    {data.reason && <div><div className="muted">{t.decisionChangeReason}</div><p>{data.reason}</p></div>}
  </div>;
}

function DecisionHistorySide({ side, label, thread, fact, lang, withdraw }: DecisionLocation & {
  side: DecisionSide & { text?: string }; label: string; withdraw: () => void;
}) {
  return <div className="decision-history-side">
    <div className="muted">{label} · <time dateTime={side.at}>{formatReadingDate(new Date(side.at), lang)} {formatTime(side.at, lang)}</time></div>
    {side.text && <p>{side.text}</p>}
    {side.evidence.map(evidence => <DecisionOriginal
      key={evidence.kind === "record" ? evidence.id : evidence.kind}
      evidence={evidence} thread={thread} fact={fact} lang={lang} withdraw={withdraw} />)}
  </div>;
}

function DecisionOriginal({ evidence, thread, fact, lang, withdraw }: DecisionLocation & {
  evidence: DecisionHistoryEvidence; withdraw: () => void;
}) {
  const t = words(lang);
  const mounted = useRef<AbortController>(undefined);
  const [more, setMore] = useState<{ text: string; offset: number | null }>();
  const [busy, setBusy] = useState(false);
  const offset = more ? more.offset : evidence.kind === "record" ? evidence.next_offset : null;
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    return () => controller.abort();
  }, []);

  async function loadMore() {
    const signal = mounted.current?.signal;
    if (!signal || busy || evidence.kind !== "record" || offset === null) return;
    setBusy(true);
    try {
      const page = await api.decisionHistoryOriginal(thread, fact, evidence.id, offset);
      if (!signal.aborted) setMore({ text: (more?.text ?? "") + page.text, offset: page.next_offset });
    } catch {
      if (!signal.aborted) withdraw();
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return <div className="decision-history-original">
    <div className="muted">{t.decisionEvidence[evidence.kind]}</div>
    <blockquote>{evidence.text}{more?.text}</blockquote>
    {offset !== null && <button className="text-button" disabled={busy} onClick={() => void loadMore()}>{t.loadMore}</button>}
  </div>;
}
