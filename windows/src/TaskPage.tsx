import { useCallback, useEffect, useRef, useState } from "react";
import { CaretDownIcon, CaretLeftIcon } from "@phosphor-icons/react";
import { RecentRecords } from "./ActivityRecords";
import { api } from "./api";
import type { Fact } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { DelayedMessage } from "./DelayedMessage";
import type { Lang } from "./i18n";
import { StoryUpdates } from "./StoryUpdates";
import { useResource } from "./useResource";
import { words } from "./words";

export function TaskPage({ id, lang, back }: { id: string; lang: Lang; back: () => void }) {
  const t = words(lang);
  const [revision, setRevision] = useState(0);
  const changed = () => setRevision(n => n + 1);
  const load = useCallback(() => api.task(id), [id]);
  const { data, error } = useResource(id, load);
  return <section className="reading-column task-page" lang={lang}>
    <button className="text-button" onClick={back}><CaretLeftIcon size={14} aria-hidden />{t.back}</button>
    {error ? <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p> : null}
    {!data && !error && <DelayedMessage text={t.loadTimeline} />}
    {data && <>
      <h1>{data.title}</h1>
      <StoryUpdates id={id} lang={lang} version={revision} changed={changed} />
      <TaskFactsDisclosure id={id} lang={lang} changed={changed} />
    </>}
  </section>;
}

export function TaskFactsDisclosure({ id, lang, changed }: { id: string; lang: Lang; changed: () => void }) {
  const [open, setOpen] = useState(false);
  const t = words(lang);
  return <div className="task-facts">
    <button className="text-button" onClick={() => setOpen(!open)} aria-expanded={open}>
      <CaretDownIcon size={12} className="record-caret" aria-hidden />{t.whatAiRemembers}
    </button>
    {open && <TaskFacts id={id} lang={lang} changed={changed} />}
  </div>;
}

const kinds = ["next", "open", "decision", "inference", "rejected"] as const;

function TaskFacts({ id, lang, changed }: { id: string; lang: Lang; changed: () => void }) {
  const t = words(lang);
  const [revision, setRevision] = useState(0);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const load = useCallback(() => api.taskDetail(id), [id]);
  const { data, error } = useResource(id, load, 0, true, revision);
  const live = (data?.facts ?? []).filter(fact => !fact.invalid_at && !fact.superseded_by && !hidden.has(fact.id)).reverse();

  function updated(fact: Fact) {
    setHidden(previous => new Set([...previous, fact.id]));
    setRevision(n => n + 1);
    changed();
  }

  return <>
    {!data && !error && <DelayedMessage text={t.loadTimeline} />}
    {error ? <p className="attention" role="alert">{t.couldNotFinish}</p> : null}
    {data && !live.length && <p className="muted">{t.noFacts}</p>}
    {kinds.map(kind => {
      const facts = live.filter(fact => fact.kind === kind);
      return facts.length > 0 && <FactGroup key={kind} facts={facts} kind={kind} lang={lang} updated={updated} />;
    })}
  </>;
}

function FactGroup({ facts, kind, lang, updated }: {
  facts: Fact[]; kind: Fact["kind"]; lang: Lang; updated: (fact: Fact) => void;
}) {
  const t = words(lang);
  const [showAll, setShowAll] = useState(false);
  return <section className="fact-group">
    <h2>{t.factKinds[kind]}</h2>
    {(showAll ? facts : facts.slice(0, 5)).map(fact => <FactRow key={fact.id} fact={fact} lang={lang} updated={updated} />)}
    {facts.length > 5 && <button className="text-button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
      {showAll ? t.collapse : t.expandAll}
    </button>}
  </section>;
}

type Action = "correct" | "detach";

function FactRow({ fact, lang, updated }: { fact: Fact; lang: Lang; updated: (fact: Fact) => void }) {
  const t = words(lang);
  const [evidence, setEvidence] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const [action, setAction] = useState<Action>();
  const [replacement, replace] = useState(fact.text);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const canCorrect = fact.kind === "decision" || fact.kind === "inference";
  const canDetach = Boolean(fact.thread_id);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector("button")?.focus({ preventScroll: true });
    const dismiss = (event: Event) => {
      if (event.type === "scroll" || !menuRef.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenu(undefined);
      row.current?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("keydown", escape);
    };
  }, [menu]);

  function choose(value: Action) {
    setMenu(undefined);
    setFailed(false);
    replace(fact.text);
    setAction(value);
  }

  async function submit() {
    if (busy || !action) return;
    setBusy(true);
    setFailed(false);
    try {
      if (action === "detach") await api.detachFact(fact.id);
      else await api.correctFact(fact, replacement.trim());
      setAction(undefined);
      updated(fact);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const actions = (className: string) => <>
    {canCorrect && <button className={className} onClick={() => choose("correct")}>{t.thisIsWrong}</button>}
    {canDetach && <button className={className} onClick={() => choose("detach")}>{t.doesNotBelong}</button>}
  </>;

  return <div ref={row} className="fact-row" tabIndex={-1} onContextMenu={event => {
    if (!canCorrect && !canDetach) return;
    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();
    setMenu({
      x: Math.max(8, Math.min(event.clientX || bounds.left, window.innerWidth - 220)),
      y: Math.max(8, Math.min(event.clientY || bounds.top, window.innerHeight - 92)),
    });
  }}>
    <p>{fact.text}</p>
    {fact.reason && <p className="fact-reason muted">{fact.reason}</p>}
    <div className="fact-actions">
      {fact.evidence.length > 0 && <button className="text-button" aria-expanded={evidence} onClick={() => setEvidence(!evidence)}>
        {t.basedOn(fact.evidence.length)}
      </button>}
      <span className="fact-corrections">{actions("text-button")}</span>
    </div>
    {evidence && <RecentRecords ids={fact.evidence.join(",")} lang={lang} />}
    {menu && <div ref={menuRef} className="context-menu fact-menu" style={{ left: menu.x, top: menu.y }}>{actions("nav-row")}</div>}
    {action && <ConfirmDialog title={action === "detach" ? t.detachTitle : t.thisIsWrong} close={() => { if (!busy) setAction(undefined); }}>
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        {action === "detach" ? <p>{t.detachExplanation}</p> : <textarea autoFocus required rows={4} aria-label={t.thisIsWrong}
          value={replacement} onChange={event => replace(event.target.value)} />}
        {failed && <p className="attention" role="alert">{t.couldNotFinish}</p>}
        <div className="dialog-actions">
          <button className="text-button neutral" type="button" autoFocus={action === "detach"} disabled={busy} onClick={() => setAction(undefined)}>{t.cancel}</button>
          <button className="text-button" type="submit" disabled={busy || action === "correct" && (!replacement.trim() || replacement.trim() === fact.text)}>
            {action === "detach" ? t.remove : t.save}
          </button>
        </div>
      </form>
    </ConfirmDialog>}
  </div>;
}
