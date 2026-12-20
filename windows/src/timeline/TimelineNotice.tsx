import { useEffect, useRef, useState } from "react";
import { ShieldCheckIcon } from "@phosphor-icons/react";
import { api, RequestError } from "../api";
import type { Project, SecurityEvent, StatusSnapshot } from "../backendTypes";
import { formatDateTime } from "../dates";
import type { Lang } from "../i18n";
import type { Panel, Subpage } from "../settings/pages";
import { useResource } from "../useResource";
import { requestErrorMessage } from "../words";
import { BackupReminder } from "./BackupReminder";
import { FirstRead } from "./FirstRead";
import { BackendWatch, noticeSlot, securityEventText } from "./notice";
import { PendingNotice } from "./PendingNotice";
import { SetupChecklist } from "./SetupChecklist";
import { UpdateNotice } from "./UpdateNotice";

const poll = 30_000;
const commandLine: Record<string, string> = { "claude-cli": "claude-code", "codex-cli": "codex" };
const expired = (error: unknown) => error instanceof RequestError && error.status === 404;

/** The news under the day header: what needs the user, what Tacit asks, and what is new. `first` keeps its own place above it. */
export function useTimelineNotices({ snapshot, statusError, projects, lang, isToday, canManage, openSettings, onProjectChange }: {
  snapshot?: StatusSnapshot; statusError: boolean; projects: Project[]; lang: Lang; isToday: boolean; canManage: boolean;
  openSettings: (panel: Panel, page?: Subpage) => void; onProjectChange: () => void;
}) {
  const remote = snapshot?.remote?.mode === "remote";
  const ready = snapshot?.hub.state === "running";
  const status = useResource("backend", api.backendStatus, poll, ready);
  const tools = useResource("agents", api.agents, poll, ready && !remote).data;
  const models = useResource("models-notice", api.models, poll, ready).data;
  const pending = useResource("pending", api.pending, poll, ready).data ?? [];
  const events = useResource("security-events", api.securityEvents, poll, ready).data;
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(() => new Set());
  const event = events?.find(item => !acknowledged.has(item.id));
  const update = useResource("update", api.updateNotice, poll).data;

  // Another computer's backend is the connection's business, not this checklist's.
  const silent = statusError || status.error instanceof RequestError && status.error.status === 0;
  const seen = remote ? "ready" : snapshot?.hub.state === "failed" || silent ? "failed"
    : snapshot?.hub.state === "starting" ? "preparing" : status.data ? "ready" : "unknown";
  const watch = useRef<BackendWatch>(undefined);
  const [, tick] = useState(0);
  const state = (watch.current ??= new BackendWatch()).update(seen, Date.now());
  useEffect(() => {
    if (state === seen) return;
    const timer = window.setTimeout(() => tick(n => n + 1), BackendWatch.grace);
    return () => window.clearTimeout(timer);
  }, [state, seen]);

  const health = state === "ready" ? status.data?.distill : undefined;
  const model = models?.tiers?.minute, tool = model && commandLine[model.provider];
  const modelMissing = !!health && !health.last_ok_at && !remote && !!tool && tools?.find(item => item.id === tool)?.installed === false;
  const microphone = !snapshot?.settings?.audio ? undefined : snapshot.audio?.micIssue === "blocked" ? "blocked" as const : "ok" as const;
  const slot = noticeSlot({ backend: state, missingPermission: microphone === "blocked", health, modelMissing, pending: pending.length > 0 });
  const [celebrating, setCelebrating] = useState(false);
  return {
    first: isToday && <FirstRead count={status.data?.agent_reads_today} yields={slot !== "none" || celebrating} lang={lang} open={() => openSettings("privacy", { page: "audit" })} />,
    notices: <>
      {event && <SecurityNotice key={event.id} event={event} lang={lang} openDevices={() => openSettings("devices")}
        onAcknowledged={() => setAcknowledged(previous => new Set([...previous, event.id]))} />}
      <SetupChecklist slot={slot} onCelebration={setCelebrating} backend={{ state, message: snapshot?.hub.state === "failed" ? snapshot.hub.message : undefined }}
        microphone={microphone} health={health} modelMissing={modelMissing} model={canManage ? model : undefined}
        offersTools={!!tools?.some(item => item.installed) && !tools.some(item => item.connected)} lang={lang} openSettings={page => openSettings("ai", page === "models" ? { page: "models" } : undefined)} />
      {!remote && <BackupReminder records={status.data?.records?.total} lang={lang} started={() => openSettings("general", { page: "backup", id: "started" })} />}
      {update && <UpdateNotice key={update.version} version={update.version} lang={lang} />}
      {slot === "pending" && <PendingNotice items={pending} projects={projects} lang={lang} changed={onProjectChange} />}
    </>,
  };
}

function SecurityNotice({ event, lang, openDevices, onAcknowledged }: {
  event: SecurityEvent; lang: Lang; openDevices: () => void; onAcknowledged: () => void;
}) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const when = formatDateTime(event.at, lang);
  return <>
    <div className="notice" role="alert">
      <ShieldCheckIcon size={14} aria-hidden />
      <span>{securityEventText(event.action, lang)}{when && <small>{when}</small>}</span>
      <span className="notice-actions">
        <button type="button" className="link" onClick={openDevices}>{l("查看设备", "View devices")}</button>
        <button type="button" className="link" disabled={busy} onClick={() => {
          setBusy(true);
          setError(undefined);
          // Gone already: the time the backend keeps these for has passed.
          void api.ackSecurityEvent(event.id).then(onAcknowledged, failure => {
            if (expired(failure)) onAcknowledged();
            else setError(requestErrorMessage(failure, lang, l("暂时无法确认，请重试。", "Couldn't acknowledge. Try again.")));
          }).finally(() => setBusy(false));
        }}>{l("知道了", "Got it")}</button>
      </span>
    </div>
    {error && <p className="notice-problem" role="alert">{error}</p>}
  </>;
}
