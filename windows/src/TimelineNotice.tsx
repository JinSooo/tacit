import { useEffect, useState } from "react";
import { CaretRightIcon, ListChecksIcon, ShieldWarningIcon, TrayIcon, WarningIcon } from "@phosphor-icons/react";
import { api, RequestError } from "./api";
import { audioWords } from "./audioWords";
import type { Pending, Project, SecurityEvent, StatusSnapshot } from "./backendTypes";
import { modelErrorText, visibleModelError } from "./modelStatus";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { isExpanded, modelConnected, readCollapsed, rememberedCollapse, writeCollapsed } from "./setupChecklist";
import type { Panel } from "./SettingsLayout";
import { UpdateNotice } from "./UpdateNotice";
import { VoiceQuestion } from "./VoiceQuestion";
import { useResource } from "./useResource";
import { words } from "./words";

const string = (value: unknown) => typeof value === "string" ? value : undefined;
const poll = 30_000;

const loadSecurityEvents = () => (typeof api.securityEvents === "function" ? api.securityEvents() : Promise.resolve<SecurityEvent[]>([]));

function securityEventText(action: string, lang: Lang): string {
  const zh = lang === "zh";
  switch (action) {
    case "pair.complete":
      return zh ? "另一台管理设备刚刚配对到了后台服务。" : "Another admin device was paired with your backend.";
    case "device.role_change":
      return zh ? "另一台设备更改了已配对设备的权限。" : "Another device changed a paired device’s permissions.";
    case "key.set":
      return zh ? "另一台设备更新了 AI 模型的 API key。" : "Another device updated an AI model API key.";
    default:
      return zh ? "另一台设备修改了后台安全设置。" : "Another device changed a backend security setting.";
  }
}

export function TimelineNotice({ snapshot, statusError, projects, lang, openSettings, onProjectChange }: {
  snapshot?: StatusSnapshot; statusError: boolean; projects: Project[]; lang: Lang;
  openSettings: (panel: Panel) => void; onProjectChange: () => void;
}) {
  const t = words(lang);
  const ready = snapshot?.hub.state === "running";
  const backendStatus = useResource("backend", api.backendStatus, poll, ready);
  const tools = useResource("agents", api.agents, poll, ready).data;
  const pending = useResource("pending", api.pending, poll, ready).data;
  const securityEvents = useResource("security-events", loadSecurityEvents, poll, ready).data;
  const update = useResource("update", api.updateNotice, poll, ready).data;
  const [resolved, setResolved] = useState<Set<string>>(new Set());
  const [ackedEvents, setAckedEvents] = useState<Set<string>>(new Set());
  const [logError, setLogError] = useState(false);
  const remaining = pending?.filter(item => !resolved.has(item.id)) ?? [];
  const remainingEvents = securityEvents?.filter(event => !ackedEvents.has(event.id)) ?? [];
  const models = useResource("models-notice", api.models, poll, ready);
  const distill = backendStatus.data?.distill;
  const connected = modelConnected(distill?.last_ok_at, models.data?.tested_at?.minute);
  const provider = models.data?.tiers?.minute.provider;
  const cli = provider === "claude-cli" ? "claude-code" : provider === "codex-cli" ? "codex" : undefined;
  const missingCli = !connected && snapshot?.remote?.mode !== "remote" && cli
    ? tools?.find(tool => tool.id === cli && tool.installed === false) : undefined;
  const cliName = missingCli?.label || (cli === "codex" ? "Codex" : "Claude Code");
  const modelError = visibleModelError(distill)?.error ?? (missingCli ? "cli_missing" : undefined);
  const modelDetail = modelError === "cli_missing" && missingCli
    ? (lang === "zh" ? `没找到 ${cliName}。请安装并登录，或在模型设置中改用 API。`
      : `Install and sign in to ${cliName}, or choose an API provider in model settings.`)
    : modelError && modelErrorText(modelError, lang);
  const needsModel = !!distill && (!!modelError || !connected && (!!models.data || !!models.error));
  const needsTool = !!tools && !tools.some(tool => tool.connected);
  const unfinished = new Set([...needsModel ? ["model"] : [], ...needsTool ? ["tools"] : []]);
  const completed = new Set([...distill && connected && !modelError ? ["model"] : [], ...tools && !needsTool ? ["tools"] : []]);
  const [collapsedWith, setCollapsedWith] = useState(readCollapsed);
  const unfinishedKey = [...unfinished].sort().join("|") + "#" + [...completed].sort().join("|");
  useEffect(() => {
    const next = rememberedCollapse(unfinished, completed, collapsedWith);
    if (next.size !== collapsedWith.size || [...next].some(item => !collapsedWith.has(item))) {
      writeCollapsed(next);
      setCollapsedWith(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unfinishedKey]);
  const setupOpen = isExpanded(unfinished, collapsedWith);

  if (snapshot?.hub.state === "failed" || statusError
      || backendStatus.error instanceof RequestError && backendStatus.error.status === 0) {
    const reason = snapshot?.hub.state === "failed" ? snapshot.hub.message : undefined;
    return <div className="notice-line">
      <div className="notice-unavailable">
        <span className="attention" role="alert"><WarningIcon size={16} aria-hidden />{reason || t.unavailable}</span>
        <button className="text-button" onClick={() => {
          setLogError(false);
          void api.logs().catch(() => setLogError(true));
        }}>{t.logs}</button>
      </div>
      {logError && <p className="attention" role="alert">{t.couldNotFinish}</p>}
    </div>;
  }
  if (snapshot?.hub.state === "starting") return <div className="notice-line muted" role="status">{t.starting}</div>;
  const lines = [];
  const micIssue = snapshot?.audio?.micIssue;
  if (micIssue) {
    const a = audioWords(lang);
    lines.push(<div className="notice-line" key="microphone">
      <div className="notice-unavailable">
        <span className="attention"><WarningIcon size={16} aria-hidden />{a.micIssue[micIssue]}</span>
        <button className="text-button" onClick={() => {
          setLogError(false);
          void api.openMicrophoneSettings().catch(() => setLogError(true));
        }}>{a.openPrivacy}</button>
      </div>
      {logError && <p className="attention" role="alert">{t.couldNotFinish}</p>}
    </div>);
  }
  if (remainingEvents.length) {
    lines.push(<div className="notice-line" key="security-events" role="alert">
      {remainingEvents.map(event => (
        <div className="notice-unavailable security-event-row" key={event.id}>
          <span className="attention">
            <ShieldWarningIcon size={16} aria-hidden />
            {securityEventText(event.action, lang)}
          </span>
          <button type="button" className="text-button" onClick={() => {
            setAckedEvents(prev => new Set([...prev, event.id]));
            void api.ackSecurityEvent?.(event.id).catch(() => {
              setAckedEvents(prev => {
                const next = new Set(prev);
                next.delete(event.id);
                return next;
              });
            });
          }}>{lang === "zh" ? "知道了" : "Got it"}</button>
        </div>
      ))}
    </div>);
  }
  if (remaining.length) {
    lines.push(<details className="notice-line" key="pending">
      <summary className="notice-summary">
        <TrayIcon size={16} aria-hidden />{t.pending(remaining.length)}<CaretRightIcon className="notice-caret" size={12} aria-hidden />
      </summary>
      <div className="notice-content">
        {remaining.map(item => {
          const done = () => {
            setResolved(previous => new Set([...previous, item.id]));
            if (item.kind !== "voice") onProjectChange();
          };
          return item.kind === "voice"
            ? <VoiceQuestion key={item.id} item={item} lang={lang} done={done} />
            : <PendingRow key={item.id} item={item} projects={projects} lang={lang} done={done} />;
        })}
      </div>
    </details>);
  }
  if (update) lines.push(<UpdateNotice key={`update-${update.version}`} version={update.version} lang={lang} />);
  if (unfinished.size) {
    lines.push(<details className="notice-line" key="setup" open={setupOpen}>
      <summary className="notice-summary" onClick={event => {
        event.preventDefault();
        const next = setupOpen ? new Set(unfinished) : new Set<string>();
        writeCollapsed(next);
        setCollapsedWith(next);
      }}>
        <ListChecksIcon size={16} aria-hidden />{t.setup}<CaretRightIcon className="notice-caret" size={12} aria-hidden />
      </summary>
      <div className="notice-content">
        <ul className="checklist">
          {needsModel && <li><button type="button" className="text-button" onClick={() => openSettings("models")}>{t.setupModels}</button>
            {modelDetail && <p className="setup-model-reason">{modelDetail}</p>}</li>}
          {needsTool && <li><button type="button" className="text-button" onClick={() => openSettings("agents")}>{t.setupTools}</button></li>}
        </ul>
      </div>
    </details>);
  }
  return lines.length ? <>{lines}</> : null;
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
    {error && !rename && !ignore && <p className="attention" role="alert">{t.couldNotFinish}</p>}
  </div>;
}
