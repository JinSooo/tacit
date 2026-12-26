import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { DecisionHistoryEvidence, DecisionHistorySide as DecisionSide } from "../backendTypes";
import { dayTitle } from "../dates";
import { Loading } from "../ui/States";
import { useReaderVersion } from "../ReaderState";
import { formatTime, type Lang } from "../i18n";
import { useResource } from "../useResource";
import { projectWords } from "./words";

interface DecisionLocation { thread: string; fact: string; lang: Lang }

export function DecisionHistoryDisclosure({ thread, fact, lang, historyIds, revealPrevious = false }: DecisionLocation & {
  historyIds: string[]; revealPrevious?: boolean;
}) {
  const [choice, setExpanded] = useState<boolean>();
  const expanded = choice ?? revealPrevious;
  const [withdrawn, setWithdrawn] = useState<string[]>();
  if (withdrawn === historyIds) return null;
  return <div className="decision-history">
    <button type="button" className="link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {projectWords(lang).decisionHistory}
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
  const t = projectWords(lang);
  useEffect(() => { if (error || data === null) withdraw(); }, [error, data, withdraw]);
  if (error) return null;
  if (!data) return <Loading lang={lang} />;
  return <div className="decision-history-content">
    <DecisionHistorySide side={data.previous} label={t.previousDecision} thread={thread} fact={fact} lang={lang} withdraw={withdraw} />
    <DecisionHistorySide side={data.current} label={t.currentDecision} thread={thread} fact={fact} lang={lang} withdraw={withdraw} />
    {data.reason && <div><div className="muted">{t.decisionChangeReason}</div><p>{data.reason}</p></div>}
  </div>;
}

function DecisionHistorySide({ side, label, thread, fact, lang, withdraw }: DecisionLocation & {
  side: DecisionSide; label: string; withdraw: () => void;
}) {
  const at = new Date(side.at);
  return <div className="decision-history-side">
    <div className="muted">{label}{Number.isFinite(at.getTime()) &&
      <> · <time dateTime={side.at}>{dayTitle(at, lang)} {formatTime(side.at, lang)}</time></>}</div>
    {side.text && <p>{side.text}</p>}
    {side.evidence.map(evidence => <DecisionOriginal
      key={JSON.stringify(evidence)}
      evidence={evidence} thread={thread} fact={fact} lang={lang} withdraw={withdraw} />)}
  </div>;
}

function DecisionOriginal({ evidence, thread, fact, lang, withdraw }: DecisionLocation & {
  evidence: DecisionHistoryEvidence; withdraw: () => void;
}) {
  const t = projectWords(lang);
  const mounted = useRef<AbortController>(undefined);
  const version = useReaderVersion();
  const [more, setMore] = useState<{ text: string; offset: number | null; version: string }>();
  const [busy, setBusy] = useState(false);
  const current = more?.version === version ? more : undefined;
  const offset = current ? current.offset : evidence.kind === "record" ? evidence.next_offset : null;
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    setBusy(false);
    return () => controller.abort();
  }, [version]);

  async function loadMore() {
    const signal = mounted.current?.signal;
    if (!signal || signal.aborted || busy || evidence.kind !== "record" || offset == null) return;
    setBusy(true);
    try {
      const page = await api.decisionHistoryOriginal(thread, fact, evidence.id, offset);
      if (signal.aborted) return;
      if (page) setMore({ text: (current?.text ?? "") + page.text, offset: page.next_offset, version });
      else withdraw();
    } catch {
      if (!signal.aborted) withdraw();
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return <div className="decision-history-original">
    <div className="muted">{t.decisionEvidence[evidence.kind]}</div>
    <blockquote>{evidence.text}{current?.text}</blockquote>
    {offset != null && <button type="button" className="link" disabled={busy} onClick={() => void loadMore()}>{t.readMore}</button>}
  </div>;
}
