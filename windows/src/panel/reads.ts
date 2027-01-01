import { RequestError } from "../api";
import type { readLocalTimeline } from "../localTimeline";
import type { HistoryRecord, StatusSnapshot } from "../backendTypes";
import type { Lang } from "../i18n";
import { deviceActionMessage } from "../deviceErrors";
import { panelWords } from "./words";

export type Snapshot = {
  day?: string;
  timeline?: Awaited<ReturnType<typeof readLocalTimeline>>;
  currentError?: string;
  hour?: HistoryRecord[];
  recent?: HistoryRecord[];
  recentError?: string;
  recentAt?: number;
  reads: number;
  pending: number;
  now: number;
};

export const started = (): Snapshot => ({ now: Date.now(), reads: 0, pending: 0 });
export const routeKey = (status?: StatusSnapshot) => {
  const remote = status?.remote;
  const directAdmin = remote?.role === "admin" && remote.channel?.kind === "direct";
  return `${remote?.generation ?? 0}:${remote?.projection_generation ?? 0}:${remote?.mode ?? "local"}:${directAdmin}`;
};

export function mergePanelReads(kept: Snapshot, day: string, now: number, result: {
  current: PromiseSettledResult<Snapshot["timeline"]>;
  hour: PromiseSettledResult<HistoryRecord[]>;
  recent: PromiseSettledResult<HistoryRecord[]>;
  reads: PromiseSettledResult<number | undefined>;
  pending: PromiseSettledResult<number>;
}, lang: Lang): Snapshot {
  const { current, hour, recent, reads, pending } = result;
  const error = (result: PromiseSettledResult<unknown>) => result.status === "rejected"
    ? deviceActionMessage(result.reason, panelWords(lang).requestFailed, lang) : undefined;
  // A temporary failure may keep the last display. A revoked read must
  // discard every part of the cached display, including the pending count.
  const denied=[current,hour,recent].find(value=>value.status==="rejected" && value.reason instanceof RequestError &&
    (value.reason.status===401 || value.reason.status===403 || value.reason.reason==="permission_denied"));
  if(denied)return {...started(),day,now,currentError:error(denied),recentError:error(denied)};
  return {
    day, now, timeline: current.status === "fulfilled" ? current.value : kept.day === day ? kept.timeline : undefined,
    currentError: error(current), hour: hour.status === "fulfilled" ? hour.value : undefined,
    recent: recent.status === "fulfilled" ? recent.value : kept.recent, recentError: error(recent),
    recentAt: recent.status === "fulfilled" ? now : kept.recentAt,
    reads: (reads.status === "fulfilled" ? reads.value : undefined) ?? (kept.day === day ? kept.reads : 0),
    pending: pending.status === "fulfilled" ? pending.value : kept.pending,
  };
}
