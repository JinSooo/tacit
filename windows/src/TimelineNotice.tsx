import { useState } from "react";
import { ArrowCircleUpIcon, CaretRightIcon, ListChecksIcon, TrayIcon, WarningIcon } from "@phosphor-icons/react";
import { api, RequestError } from "./api";
import { audioWords } from "./audioWords";
import type { Pending, Project, StatusSnapshot } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { useResource } from "./useResource";
import { words } from "./words";

const string = (value: unknown) => typeof value === "string" ? value : undefined;
const poll = 30_000;

export function TimelineNotice({ snapshot, statusError, projects, lang, openSettings, onProjectChange }: {
  snapshot?: StatusSnapshot; statusError: boolean; projects: Project[]; lang: Lang;
  openSettings: () => void; onProjectChange: () => void;
}) {
  const t = words(lang);
  const ready = snapshot?.hub.state === "running";
  const backendStatus = useResource("backend", api.backendStatus, poll, ready);
  const tools = useResource("agents", api.agents, poll, ready).data;
  const pending = useResource("pending", api.pending, poll, ready).data;
  const update = useResource("update", api.updateNotice, poll, ready).data;
  const [resolved, setResolved] = useState<Set<string>>(new Set());
  const [logError, setLogError] = useState(false);
  const remaining = pending?.filter(item => !resolved.has(item.id)) ?? [];
  const distill = backendStatus.data?.distill;
  const needsModel = distill && (!!distill.config_error || !distill.last_ok_at);
  const needsTool = tools && !tools.some(tool => tool.connected);

  if (snapshot?.hub.state === "failed" || statusError
      || backendStatus.error instanceof RequestError && backendStatus.error.status === 0) {
    return <div className="notice-line">
      <div className="notice-unavailable">
        <span className="attention"><WarningIcon size={16} aria-hidden />{t.unavailable}</span>
        <button className="text-button" onClick={() => {
          setLogError(false);
          void api.logs().catch(() => setLogError(true));
        }}>{t.logs}</button>
      </div>
      {logError && <p className="attention" role="alert">{t.couldNotFinish}</p>}
    </div>;
  }
  if (snapshot?.hub.state === "starting") return <div className="notice-line muted" role="status">{t.starting}</div>;
  const micIssue = snapshot?.audio?.micIssue;
  if (micIssue) {
    const a = audioWords(lang);
    return <div className="notice-line">
      <div className="notice-unavailable">
        <span className="attention"><WarningIcon size={16} aria-hidden />{a.micIssue[micIssue]}</span>
        <button className="text-button" onClick={() => {
          setLogError(false);
          void api.openMicrophoneSettings().catch(() => setLogError(true));
        }}>{a.openPrivacy}</button>
      </div>
      {logError && <p className="attention" role="alert">{t.couldNotFinish}</p>}
    </div>;
  }
  if (needsModel || needsTool) {
    return <details className="notice-line" key="setup">
      <summary className="notice-summary">
        <ListChecksIcon size={16} aria-hidden />{t.setup}<CaretRightIcon className="notice-caret" size={12} aria-hidden />
      </summary>
      <div className="notice-content">
        <ul className="checklist">
          {needsModel && <li>{t.setupModels}</li>}
          {needsTool && <li>{t.setupTools}</li>}
        </ul>
        <button className="text-button" onClick={openSettings}>{t.settings}</button>
      </div>
    </details>;
  }
  if (remaining.length) {
    return <details className="notice-line" key="pending">
      <summary className="notice-summary">
        <TrayIcon size={16} aria-hidden />{t.pending(remaining.length)}<CaretRightIcon className="notice-caret" size={12} aria-hidden />
      </summary>
      <div className="notice-content">
        {remaining.map(item => <PendingRow key={item.id} item={item} projects={projects} lang={lang} done={() => {
          setResolved(previous => new Set([...previous, item.id]));
          if (item.kind !== "voice") onProjectChange();
        }} />)}
      </div>
    </details>;
  }
  if (update) {
    return <div className="notice-line notice-unavailable">
      <span className="update-notice"><ArrowCircleUpIcon size={16} aria-hidden />{t.update}</span>
      <span className="muted mono-numbers">{update.version}</span>
    </div>;
  }
  return null;
}

function PendingRow({ item, projects, lang, done }: { item: Pending; projects: Project[]; lang: Lang; done: () => void }) {
  const t = words(lang);
  const zh = lang === "zh";
  const payload = item.payload;
  const project = projects.find(project => project.id === (payload.project_id ?? payload.id));
  const name = string(payload.name) ?? project?.name ?? t.newProject;
  const [rename, setRename] = useState(false);
  const [newName, setNewName] = useState(name);
  const [ignore, setIgnore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function resolve(action: string, values?: { name?: string; target?: string }) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await api.resolve(item.id, action, values);
      done();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const button = (label: string, action: string) => <button type="button" className="text-button" disabled={busy} onClick={() => void resolve(action)}>{label}</button>;
  const otherProjects = projects.filter(candidate => candidate.id !== (payload.project_id ?? payload.id));
  const projectName = (key: "a" | "b") => string(payload[key + "_name"]) ?? projects.find(candidate => candidate.id === payload[key])?.name;

  return <div className="pending-row">
    {item.kind === "project" && <>
      <strong>{name}</strong>
      <div className="notice-actions">
        {button(t.confirm, "confirm")}
        <button className="text-button neutral" disabled={busy} onClick={() => setRename(true)}>{t.rename}</button>
        {otherProjects.length > 0 && <label className="merge-picker">
          <select disabled={busy} aria-label={zh ? "并入已有项目" : "Merge into an existing project"} value="" onChange={event => {
            if (event.target.value) void resolve("merge_into", { target: event.target.value });
          }}>
            <option value="" disabled>{zh ? "并入已有项目" : "Merge into an existing project"}</option>
            {otherProjects.map(other => <option key={other.id} value={other.id}>{other.name}</option>)}
          </select>
        </label>}
        <button className="text-button neutral" disabled={busy} onClick={() => setIgnore(true)}>{t.ignore}</button>
      </div>
      {rename && <ConfirmDialog title={t.rename} close={() => { if (!busy) setRename(false); }}>
        <form onSubmit={event => { event.preventDefault(); void resolve("rename", { name: newName.trim() }); }}>
          <input autoFocus aria-label={t.projectName} value={newName} onChange={event => setNewName(event.target.value)} />
          {error && <p className="attention" role="alert">{t.couldNotFinish}</p>}
          <div className="dialog-actions">
            <button type="button" className="text-button neutral" disabled={busy} onClick={() => setRename(false)}>{t.cancel}</button>
            <button className="text-button" disabled={busy || !newName.trim()}>{t.save}</button>
          </div>
        </form>
      </ConfirmDialog>}
      {ignore && <ConfirmDialog title={t.removeProject} close={() => { if (!busy) setIgnore(false); }}>
        <p>{t.removeExplanation}</p>
        {error && <p className="attention" role="alert">{t.couldNotFinish}</p>}
        <div className="dialog-actions">
          <button className="text-button neutral" autoFocus disabled={busy} onClick={() => setIgnore(false)}>{t.cancel}</button>
          <button className="text-button attention" disabled={busy} onClick={() => void resolve("ignore")}>{t.ignore}</button>
        </div>
      </ConfirmDialog>}
    </>}
    {item.kind === "merge" && <>
      <strong>{t.mergeQuestion}</strong>
      <div>{[projectName("a"), projectName("b")].filter(Boolean).join(zh ? "、" : ", ")}</div>
      <div className="notice-actions">{button(t.merge, "merge")}{button(t.keepSeparate, "keep")}</div>
    </>}
    {item.kind === "voice" && <>
      <strong>{t.whoseVoice}</strong>
      <div className="notice-actions">{button(t.myVoice, "me")}{button(t.ignore, "ignore")}</div>
    </>}
    {error && !rename && !ignore && <p className="attention" role="alert">{t.couldNotFinish}</p>}
  </div>;
}
