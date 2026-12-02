import { useCallback, useEffect, useRef, useState } from "react";
import { FolderDashedIcon, FolderIcon } from "@phosphor-icons/react";
import { RecentRecords, RecordRow, type OpenRecord } from "./ActivityRecords";
import { api } from "./api";
import type { Fact, Project } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { DelayedMessage } from "./DelayedMessage";
import { DecisionHistoryDisclosure } from "./DecisionHistory";
import type { Lang } from "./i18n";
import { StoryUpdates } from "./StoryUpdates";
import { useResource } from "./useResource";
import { words } from "./words";

export function TaskStory({ id, lang, openRecord, openTaskDetail, changed }: {
  id: string; lang: Lang; openRecord: OpenRecord; openTaskDetail: (id: string, changed: () => void) => void;
  changed: () => void;
}) {
  const t = words(lang);
  const [revision, setRevision] = useState(0);
  const load = useCallback(() => api.task(id), [id]);
  const { data, error } = useResource(id, load);
  return <>
    {error ? <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p> : null}
    {!data && !error && <DelayedMessage text={t.loadTimeline} />}
    {data && <>
      <h1>{data.title}</h1>
      <StoryUpdates id={id} lang={lang} version={revision} changed={changed} openRecord={openRecord} />
      <button className="text-button task-facts" onClick={() => openTaskDetail(id, () => {
        setRevision(n => n + 1);
        changed();
      })}>{t.whatAiRemembers}</button>
    </>}
  </>;
}

const levels = ["brief", "detail", "evidence"] as const;
const kinds = ["next", "open", "decision", "inference", "rejected"] as const;

export function TaskDetailPage({ id, lang, changed, openRecord, projects, openProject, historyReady = true }: {
  id: string; lang: Lang; changed: () => void; openRecord: OpenRecord;
  projects: Project[]; openProject: (id: string) => void;
  historyReady?: boolean;
}) {
  const t = words(lang);
  const [level, setLevel] = useState<(typeof levels)[number]>("detail");
  const [revision, setRevision] = useState(0);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const load = useCallback(() => api.taskDetail(id), [id]);
  const { data, error } = useResource(id, load, 0, true, revision);
  const live = (data?.facts ?? []).filter(fact => !fact.invalid_at && !fact.superseded_by && !hidden.has(fact.id)).reverse();
  const loadHistory = useCallback(() => api.decisionHistoryLinks(id), [id]);
  const [historyVisit, setHistoryVisit] = useState(0);
  const canReadHistory = historyReady && level === "detail" && live.some(fact => fact.kind === "decision");
  const history = useResource(`${id}:${revision}:${historyVisit}`, loadHistory, 30_000, canReadHistory);
  useEffect(() => { if (!canReadHistory) setHistoryVisit(visit => visit + 1); }, [canReadHistory]);

  function updated(fact: Fact) {
    setHidden(previous => new Set([...previous, fact.id]));
    refresh();
  }

  function refresh() {
    setRevision(n => n + 1);
    changed();
  }

  if (error) return <p className="attention" role="alert">{t.couldNotFinish}</p>;
  if (!data) return <DelayedMessage text={t.loadTimeline} />;
  const labels = { brief: t.taskBrief, detail: t.detailed, evidence: t.taskEvidence };
  const project = projects.find(project => project.id === data.project_id);
  const unconfirmed = project?.confirmed === false || project?.confirmed === 0;
  const Folder = unconfirmed ? FolderDashedIcon : FolderIcon;
  const status = data.status ? t.taskStatus[data.status] : undefined;

  return <>
    <header className="task-detail-header">
      {(project || status) && <div className="task-detail-meta">
        {project && <button className="task-project-tag" type="button" onClick={() => openProject(project.id)}
          title={unconfirmed ? t.unconfirmedProject(project.name) : project.name}>
          <Folder size={12} aria-hidden /><span>{project.name}</span>
        </button>}
        {status && <span className="task-detail-status">{status}</span>}
      </div>}
      <h1>{data.title}</h1>
      <div className="task-level-picker">
        <div className="density" role="group" aria-label={t.taskDetailLevel}>
          {levels.map(value => <button key={value} type="button" aria-pressed={level === value} onClick={() => setLevel(value)}>
            {labels[value]}
          </button>)}
        </div>
      </div>
    </header>
    {level === "brief" && <p className="task-brief">{data.brief?.trim() || t.noTaskBrief}</p>}
    {level === "detail" && <div className="task-detail-body">
      {data.detail?.goal?.trim() && <section><h2>{t.taskGoal}</h2><p>{data.detail.goal}</p></section>}
      {data.detail?.progress?.trim() && <section><h2>{t.taskProgress}</h2><p>{data.detail.progress}</p></section>}
      {!live.length && !data.detail?.goal?.trim() && !data.detail?.progress?.trim() && <p className="muted">{t.noFacts}</p>}
      {kinds.map(kind => {
        const facts = live.filter(fact => fact.kind === kind);
        return facts.length > 0 && <FactGroup key={kind} thread={id} facts={facts} kind={kind} lang={lang} updated={updated}
          openRecord={openRecord} evidenceChanged={refresh} historyIds={kind === "decision" && !history.error ? history.data : undefined} />;
      })}
    </div>}
    {level === "evidence" && <TaskEvidenceList id={id} lang={lang} revision={revision} openRecord={openRecord} changed={refresh} />}
  </>;
}

function TaskEvidenceList({ id, lang, revision, openRecord, changed }: {
  id: string; lang: Lang; revision: number; openRecord: OpenRecord; changed: () => void;
}) {
  const t = words(lang);
  const load = useCallback(() => api.taskEvidence(id), [id]);
  const { data, error } = useResource(id + ":" + revision, load);
  if (error) return <p className="attention" role="alert">{t.couldNotFinish}</p>;
  if (!data) return <DelayedMessage text={t.readingRecords} />;

  // Windows' remote projection carries facts and quotations, while a local Hub supplies the full evidence list.
  if (!data.records) {
    const ids = new Set([
      ...(data.facts ?? []).filter(fact => !fact.invalid_at && !fact.superseded_by).flatMap(fact => fact.evidence),
      ...(data.detail?.quotes ?? []).map(quote => quote.record_id),
    ]);
    return <div className="task-evidence">{ids.size
      ? <RecentRecords ids={[...ids].join(",")} lang={lang} openRecord={openRecord} changed={changed} />
      : <p className="muted">{t.noTaskEvidence}</p>}</div>;
  }
  const records = [...data.records].sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start));
  return <div className="task-evidence">
    {records.length
      ? records.map(record => <RecordRow key={record.id} record={record} lang={lang} open={id => openRecord(id, changed)} />)
      : <p className="muted">{t.noTaskEvidence}</p>}
  </div>;
}

function FactGroup({ thread, facts, kind, lang, updated, openRecord, evidenceChanged, historyIds }: {
  thread: string; historyIds?: string[];
  facts: Fact[]; kind: Fact["kind"]; lang: Lang; updated: (fact: Fact) => void; openRecord: OpenRecord; evidenceChanged: () => void;
}) {
  const t = words(lang);
  const [showAll, setShowAll] = useState(false);
  return <section className="fact-group">
    <h2>{t.factKinds[kind]}</h2>
    {(showAll ? facts : facts.slice(0, 5)).map(fact => <FactRow key={fact.id} thread={thread} fact={fact} lang={lang} updated={updated}
      openRecord={openRecord} evidenceChanged={evidenceChanged} historyIds={historyIds} />)}
    {facts.length > 5 && <button className="text-button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
      {showAll ? t.collapse : t.expandAll}
    </button>}
  </section>;
}

type Action = "correct" | "detach";

function FactRow({ thread, fact, lang, updated, openRecord, evidenceChanged, historyIds }: {
  thread: string; historyIds?: string[];
  fact: Fact; lang: Lang; updated: (fact: Fact) => void; openRecord: OpenRecord; evidenceChanged: () => void;
}) {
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
    {historyIds?.includes(fact.id) && <DecisionHistoryDisclosure thread={thread} fact={fact.id} lang={lang} historyIds={historyIds} />}
    {evidence && <RecentRecords ids={fact.evidence.join(",")} lang={lang} openRecord={openRecord} changed={evidenceChanged} />}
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
