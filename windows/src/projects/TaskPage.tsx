import { useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { CircleIcon, FileIcon, FolderDashedIcon, FolderIcon, LinkIcon, TerminalWindowIcon, UserIcon } from "@phosphor-icons/react";
import { EvidenceRow, RecordList, type OpenRecord } from "../ActivityRecords";
import { api, RequestError } from "../api";
import type { Fact, Project, TaskDetail } from "../backendTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { MenuItem, useContextMenu } from "../ui/Menu";
import { EmptyNote, Loading, LoadFailed } from "../ui/States";
import { FrontPage } from "../ui/Toolbar";
import { useReaderVersion } from "../ReaderState";
import { usePassageScroll } from "../search/focus";
import { useResource } from "../useResource";
import { requestErrorMessage, words } from "../words";
import { DecisionHistoryDisclosure } from "./DecisionHistory";
import { decisionTarget, evidenceTime, laterRecords, readableEvidence, type DecisionAnchor } from "./decisionEvidence";
import { StoryUpdates } from "./StoryUpdates";
import { projectWords } from "./words";

export function TaskStory({ id, lang, openRecord, changed }: {
  id: string; lang: Lang; openRecord: OpenRecord; changed: () => void;
}) {
  const t = projectWords(lang);
  const [retry, setRetry] = useState(0);
  const load = useCallback(() => api.task(id), [id]);
  const { data, error } = useResource(id, load, 0, true, retry);
  if (error) return <LoadFailed lang={lang} retry={() => setRetry(n => n + 1)}>{requestErrorMessage(error, lang)}</LoadFailed>;
  if (!data) return <Loading lang={lang} label={t.loadingStory} />;
  return <>
    <h1>{data.title}</h1>
    <StoryUpdates id={id} lang={lang} changed={changed} openRecord={openRecord} standalone />
  </>;
}

const kinds = ["next", "open", "decision", "inference", "rejected"] as const;

export function TaskDetailPage({ id, lang, changed, openRecord, projects, currentProject, canManage = true, openProject, historyReady = true, anchor }: {
  id: string; lang: Lang; changed: () => void; openRecord: OpenRecord;
  projects: Project[]; currentProject?: string; openProject: (id: string) => void;
  historyReady?: boolean; canManage?: boolean; anchor?: DecisionAnchor;
}) {
  const t = projectWords(lang);
  const [revision, setRevision] = useState(0);
  const [showRecords, setShowRecords] = useState(false);
  const [choice, setChoice] = useState<string | null>();
  const [expandedLater, setExpandedLater] = useState<string>();
  const [edited, setEdited] = useState<{ data: TaskDetail; ids: string[] }>();
  const load = useCallback(() => api.taskDetail(id), [id]);
  const { data, error } = useResource(id, load, 0, !anchor || historyReady, revision);
  const matches = data && data.id === id && (anchor?.project == null || anchor.project === data.project_id);
  const live = (matches && !error ? data.facts ?? [] : []).filter(fact => !fact.invalid_at && !fact.superseded_by
    && !(edited && edited.data === data && edited.ids.includes(fact.id))).reverse();

  const loadHistory = useCallback(() => api.decisionHistoryLinks(id), [id]);
  const front = useContext(FrontPage);
  const key = JSON.stringify([id, revision, useReaderVersion(), historyReady]);
  const canReadHistory = historyReady && live.some(fact => fact.kind === "decision");
  const history = useResource(key, loadHistory, 30_000, front && canReadHistory);
  const loadEvidence = useCallback(async () => {
    if (anchor && (await api.timelineLocation(anchor.record)).thread_id !== id) throw new RequestError(404);
    const index = await api.taskEvidence(id);
    if (index.id !== id || (index.project_id ?? null) !== (data?.project_id ?? null)) throw new RequestError(404);
    return index;
  }, [id, anchor, data?.project_id]);
  const followAnchor = !!anchor && canReadHistory;
  const evidence = useResource(key, loadEvidence, front && historyReady ? 30_000 : 0,
    !!matches && !error && (followAnchor || showRecords || !!choice) && (!anchor || historyReady));
  const target = followAnchor && evidence.data && !evidence.error
    ? decisionTarget(anchor, id, data?.project_id, live, evidence.data, history.error ? [] : history.data ?? []) : undefined;
  const expandedEvidence = choice === undefined ? target?.id : choice;
  const header = useRef<HTMLElement>(null);
  const locate = usePassageScroll(header, matches ? anchor : undefined);

  function refresh() {
    setRevision(n => n + 1);
    changed();
  }

  if (error) return <LoadFailed lang={lang} retry={() => setRevision(n => n + 1)}>{requestErrorMessage(error, lang)}</LoadFailed>;
  if (anchor && (!historyReady || evidence.error instanceof RequestError && (
    [401, 403, 404].includes(evidence.error.status) || ["device_revoked", "permission_denied"].includes(evidence.error.reason ?? "")
  ))) return <EmptyNote>{words(lang).recordUnavailable}</EmptyNote>;
  if (!data) return <Loading lang={lang} page />;
  if (!matches) return <EmptyNote>{words(lang).recordUnavailable}</EmptyNote>;
  const project = projects.find(p => p.id === data.project_id && p.id !== currentProject);
  const unconfirmed = project?.confirmed === false || project?.confirmed === 0;
  const Folder = unconfirmed ? FolderDashedIcon : FolderIcon;
  const status = data.status && data.status !== "active" ? t.status[data.status] : undefined;

  return <>
    <header ref={header} className="task-detail-header">
      {(project || status) && <div className="task-detail-meta">
        {project && <button className="task-project-tag" type="button" onClick={() => openProject(project.id)}
          aria-description={unconfirmed ? words(lang).unconfirmedProjectStatus : undefined} title={t.projectTag(project.name, unconfirmed)}>
          <Folder size={12} aria-hidden /><span>{project.name}</span>
        </button>}
        {status && <span className="task-detail-status">{status}</span>}
      </div>}
      <h1>{data.title}</h1>
      {data.brief?.trim() && <p className="overview">{data.brief.trim()}</p>}
    </header>
    {live.length ? <div className="task-facts">
      {kinds.map(kind => {
        const facts = live.filter(fact => fact.kind === kind);
        return facts.length > 0 && <FactGroup key={kind} title={t.factKinds[kind]} facts={facts} lang={lang} reveal={target?.id} render={fact =>
          <FactRow key={fact.id} fact={fact} lang={lang} canManage={canManage}
            locate={target?.id === fact.id ? locate : undefined}
            showEvidence={expandedEvidence === fact.id} toggleEvidence={() => {
              setChoice(expandedEvidence === fact.id ? null : fact.id);
              setExpandedLater(undefined);
            }}
            evidence={expandedEvidence === fact.id && <TaskRecords evidence={evidence} fact={fact} lang={lang} openRecord={openRecord}
              changed={refresh} showAll={expandedLater === fact.id} toggleLater={() => setExpandedLater(expandedLater === fact.id ? undefined : fact.id)} />}
            history={kind === "decision" && !history.error && history.data?.includes(fact.id) &&
              <DecisionHistoryDisclosure thread={id} fact={fact.id} lang={lang} historyIds={history.data}
                revealPrevious={target?.id === fact.id && target.previous} />}
            updated={() => {
              setEdited(previous => ({ data, ids: [...(previous?.data === data ? previous.ids : []), fact.id] }));
              if (expandedEvidence === fact.id) setChoice(null);
              refresh();
            }} />} />;
      })}
    </div> : <EmptyNote>{t.noFacts}</EmptyNote>}
    <TaskBody detail={data.detail} lang={lang} />
    <div className="task-support">
      <button type="button" className="link" aria-expanded={showRecords} onClick={() => setShowRecords(!showRecords)}>{t.supportingRecords}</button>
      {showRecords && <TaskRecords evidence={evidence} lang={lang} openRecord={openRecord} changed={refresh} />}
    </div>
  </>;
}

function TaskBody({ detail, lang }: { detail: TaskDetail["detail"]; lang: Lang }) {
  if (!detail) return null;
  const t = projectWords(lang);
  const paragraphs = [[t.goal, detail.goal], [t.progress, detail.progress], [t.people, detail.people?.join(lang === "zh" ? "、" : ", ")]]
    .filter(([, value]) => value?.trim());
  const artifacts = (["urls", "files", "commands"] as const).flatMap(kind => {
    const values = detail.artifacts?.[kind];
    return Array.isArray(values) ? values.flatMap(value => typeof value === "string" ? [{ kind, value }] : []) : [];
  });
  if (!paragraphs.length && !artifacts.length) return null;
  return <div className="task-detail-body">
    {paragraphs.map(([label, value]) => <section key={label}><h2>{label}</h2><p>{value}</p></section>)}
    {artifacts.length > 0 && <section><h2>{t.related}</h2>
      <div className="task-artifacts">
        {artifacts.map(({ kind, value }, index) => <TaskArtifact key={index} kind={kind} value={value} lang={lang} />)}
      </div>
    </section>}
  </div>;
}

const artifactIcons = { urls: LinkIcon, files: FileIcon, commands: TerminalWindowIcon };

function TaskArtifact({ kind, value, lang }: { kind: keyof typeof artifactIcons; value: string; lang: Lang }) {
  const t = projectWords(lang);
  const Icon = artifactIcons[kind];
  const tip = kind === "commands" ? t.copyCommand : t.open;
  const anchor = kind !== "commands" && /^https?:\/\//i.test(value);
  const label = <><Icon size="1em" aria-hidden /><span>{value}</span></>;
  const className = kind === "urls" ? "task-artifact" : "task-artifact task-artifact-mono";
  async function activate() {
    if (kind !== "commands" && /^(?:[a-z]:[\\/]|~(?:[\\/]|$))/i.test(value) && await api.revealTaskPath(value).catch(() => false)) return;
    await navigator.clipboard.writeText(value).catch(() => {});
  }
  return anchor ? <a className={className} title={tip} href={value} target="_blank" rel="noreferrer">{label}</a>
    : <button type="button" className={className} title={tip} onClick={() => void activate()}>{label}</button>;
}

function TaskRecords({ evidence, fact, lang, openRecord, changed, showAll, toggleLater }: {
  evidence: { data?: Awaited<ReturnType<typeof api.taskEvidence>>; error?: unknown };
  showAll?: boolean; toggleLater?: () => void;
  fact?: Fact; lang: Lang; openRecord: OpenRecord; changed: () => void;
}) {
  const t = projectWords(lang), { data, error } = evidence;
  if (error) return <LoadFailed lang={lang} retry={changed}>{requestErrorMessage(error, lang)}</LoadFailed>;
  if (!data) return <Loading lang={lang} />;
  // The linked projection exposes public citation IDs. The local response additionally carries the entire supporting record index.
  if (!data.records) {
    const ids = new Set(fact?.evidence ?? [
      ...(data.facts ?? []).filter(item => !item.invalid_at && !item.superseded_by).flatMap(item => item.evidence),
      ...(data.detail?.quotes ?? []).map(quote => quote.record_id),
    ]);
    return <div className="task-evidence">{ids.size
      ? <RecordList ids={[...ids].join(",")} lang={lang} openRecord={openRecord} changed={changed} />
      : <EmptyNote>{fact ? t.missingEvidence : t.noEvidence}</EmptyNote>}</div>;
  }
  const supporting = data.records.filter(row => readableEvidence(row) && (!fact || fact.evidence.includes(row.id)))
    .sort((a, b) => (evidenceTime(b) ?? -Infinity) - (evidenceTime(a) ?? -Infinity));
  const later = fact?.kind === "decision" ? laterRecords(fact.evidence, data.records) : undefined;
  return <div className="task-evidence">
    {supporting.length ? supporting.map(record => <EvidenceRow key={record.id} record={record} lang={lang} open={id => openRecord(id, changed)} />)
      : <EmptyNote>{fact ? t.missingEvidence : t.noEvidence}</EmptyNote>}
    {later && <>
      <p className="muted">{later.length ? t.laterRecords : t.noLaterEvidence}</p>
      {(showAll ? later : later.slice(0, 3)).map(record =>
        <EvidenceRow key={record.id} record={record} lang={lang} open={id => openRecord(id, changed)} />)}
      {later.length > 3 && <button type="button" className="link" aria-expanded={showAll} onClick={toggleLater}>
        {showAll ? words(lang).collapse : t.moreRecords(later.length - 3)}
      </button>}
    </>}
  </div>;
}

function FactGroup({ title, facts, lang, reveal, render }: {
  reveal?: string;
  title: string; facts: Fact[]; lang: Lang; render: (fact: Fact) => ReactNode;
}) {
  const [choice, setShowAll] = useState<boolean>();
  const showAll = choice ?? facts.slice(5).some(fact => fact.id === reveal);
  return <section className="fact-group">
    <h2>{title}</h2>
    {(showAll ? facts : facts.slice(0, 5)).map(render)}
    {facts.length > 5 && <button type="button" className="link" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
      {showAll ? words(lang).collapse : projectWords(lang).showFacts(facts.length)}
    </button>}
  </section>;
}

type Action = "correct" | "detach";

function FactRow({ fact, lang, canManage, updated, showEvidence, toggleEvidence, evidence, history, locate }: {
  locate?: (element: HTMLElement | null) => void;
  fact: Fact; lang: Lang; canManage: boolean; updated: () => void; showEvidence: boolean; toggleEvidence: () => void;
  evidence: ReactNode; history: ReactNode;
}) {
  const t = projectWords(lang), common = words(lang);
  const context = useContextMenu(common.more);
  const composition = useCompositionGuard();
  const inFlight = useRef(false);
  const [action, setAction] = useState<Action>();
  const [replacement, replace] = useState(fact.text);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const canCorrect = canManage && (fact.kind === "decision" || fact.kind === "inference");
  const canDetach = canManage && Boolean(fact.thread_id);
  const text = replacement.trim();
  const ready = action === "detach" || action === "correct" && text !== "" && text !== fact.text;

  function choose(value: Action) {
    setFailed(undefined);
    replace(fact.text);
    setAction(value);
  }

  async function submit() {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setBusy(true);
    setFailed(undefined);
    try {
      if (action === "detach") await api.detachFact(fact.id);
      else await api.correctFact(fact, text);
      setAction(undefined);
      updated();
    } catch (error) {
      setFailed(requestErrorMessage(error, lang));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const close = () => { if (!inFlight.current) setAction(undefined); };
  const confidence = fact.confidence == null ? null : Math.trunc(fact.confidence * 100);

  return <div className="fact-row" onContextMenu={event => {
    if (canCorrect || canDetach) context.open(event, <>
      {canCorrect && <MenuItem onSelect={() => choose("correct")}>{t.wrong}…</MenuItem>}
      {canDetach && <MenuItem onSelect={() => choose("detach")}>{t.detach}…</MenuItem>}
    </>);
  }}>
    <p ref={locate}>{fact.text}</p>
    {fact.reason && <p className="fact-reason muted">{fact.reason}</p>}
    <div className="fact-actions">
      {fact.kind === "inference" && <span className="fact-annotation muted" title={t.confidenceHelp}>
        <span aria-hidden className="confidence-dots">{[0, 1, 2, 3, 4].map(i =>
          <CircleIcon key={i} size={5} weight={i < (fact.confidence ?? 0) * 5 - .001 ? "fill" : "regular"} />)}</span>
        {t.confidence(confidence)}
      </span>}
      {fact.origin === "user" && <span className="fact-annotation muted"><UserIcon size={12} aria-hidden />{t.writtenByYou}</span>}
      <button type="button" className="link" aria-expanded={showEvidence} onClick={toggleEvidence}>{t.basedOn(fact.evidence.length)}</button>
      <span className="fact-corrections">
        {canCorrect && <button type="button" className="quiet" onClick={() => choose("correct")}>{t.wrong}</button>}
        {canDetach && <button type="button" className="quiet" onClick={() => choose("detach")}>{t.detach}</button>}
      </span>
    </div>
    {history}
    {evidence}
    {context.menu}
    {action && <ConfirmDialog title={action === "detach" ? t.detachTitle : t.wrong} close={close}>
      <form onSubmit={event => { event.preventDefault(); if (composition.canSubmit()) void submit(); }}>
        {action === "detach" ? <p>{t.detachPrompt(fact.evidence.length)}</p> : <>
          <p className="muted">{fact.text}</p>
          <label className="fact-replacement">{t.replacement}
            <textarea {...composition.inputEvents} autoFocus required rows={4} value={replacement} disabled={busy} onChange={event => replace(event.target.value)} />
          </label>
          <p className="muted">{t.correctionExplanation}</p>
        </>}
        {failed && <LoadFailed lang={lang}>{failed}</LoadFailed>}
        <div className="dialog-actions">
          <button className="button" type="button" autoFocus={action === "detach"} disabled={busy} onClick={close}>{common.cancel}</button>
          <button className={action === "detach" ? "button" : "button primary"} type="submit" disabled={busy || !ready || composition.composing}>
            {action === "detach" ? busy ? t.removing : t.detachAction : busy ? t.correcting : t.correct}
          </button>
        </div>
      </form>
    </ConfirmDialog>}
  </div>;
}
