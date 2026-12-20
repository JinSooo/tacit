import type { AuditRead, SecurityEvent } from "../backendTypes";
import type { Lang } from "../i18n";
import { visibleModelError } from "../modelStatus";
import type { ServiceStatus } from "../settingsTypes";
import { localDay, localDayBounds, shiftDay, toDayKey } from "../dates";

// What the top of the timeline says, and in which order. Shared cases: schema/fixtures/timeline-top-notice.json.

export type BackendState = "unknown" | "ready" | "preparing" | "failed";
export type NoticeSlot = "needs_you" | "pending" | "configure_model" | "waiting" | "none";
type Health = ServiceStatus["distill"];

/** Only one of these shows at a time. Something that needs the user comes first, then a question, then setting up. */
export function noticeSlot({ backend, missingPermission = false, health, modelMissing = false, pending = false }: {
  backend: BackendState; missingPermission?: boolean; health?: Health; modelMissing?: boolean; pending?: boolean;
}): NoticeSlot {
  if (backend === "preparing" || backend === "failed" || missingPermission) return "needs_you";
  const failure = visibleModelError(health)?.error;
  // A missing command-line tool also fails the first summary. It is still the same piece of setup.
  if (failure && !(modelMissing && failure === "cli_missing")) return "needs_you";
  if (pending) return "pending";
  if (modelMissing) return "configure_model";
  return backend === "ready" && health && !health.last_ok_at ? "waiting" : "none";
}

/** A moment without an answer is no news once the backend has worked: it is busy, or the computer just woke up. */
export class BackendWatch {
  static readonly grace = 15_000;
  private seenReady = false;
  private since?: number;

  update(state: BackendState, now: number): BackendState {
    if (state === "ready") {
      this.seenReady = true;
      this.since = undefined;
    }
    if (state === "ready" || state === "unknown" || !this.seenReady) return state;
    this.since ??= now;
    return now - this.since >= BackendWatch.grace ? state : "ready";
  }
}

const changes = new Set(["status", "task_status", "project_rename", "summarize", "pause", "resume"]);

/** The first time an AI tool looked anything up, if that was today. "earlier": it already had before today. */
export function firstAgentRead(reads: AuditRead[], [from, to] = localDayBounds(toDayKey())): AuditRead | "earlier" | undefined {
  // A question asked in Tacit itself is not an AI tool, and checking the status or finishing a task looks nothing up.
  const lookups = reads.filter(read => read.tool !== "ask" && !changes.has(read.kind) && !Number.isNaN(Date.parse(read.at)));
  if (lookups.some(read => Date.parse(read.at) < from)) return "earlier";
  return lookups.filter(read => Date.parse(read.at) < to)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.id < b.id ? -1 : 1))[0];
}

export function firstReadDetail({ ok, kind, args, result_ids }: Pick<AuditRead, "ok" | "kind" | "args" | "result_ids">, lang: Lang): string {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  if (!ok) return l("这次请求未能完成。", "This request couldn't be completed.");
  if (kind === "append") return l("它提交了一条记录。", "It submitted a record.");
  const letters = [...(args.q ?? "")], query = letters.length > 16 ? letters.slice(0, 16).join("") + "…" : letters.join("");
  const searched = kind === "search" && query, count = result_ids.length;
  if (!count) return searched ? l(`它搜了“${query}”，这次没找到相关记录。`, `It searched “${query}” and found nothing related this time.`)
    : l("这次没找到相关记录。", "It found nothing related this time.");
  if (kind === "project" || kind === "context" && args.event === undefined) return l("它查看了项目进展。", "It viewed the project’s progress.");
  if (kind === "get" && args.target_kind === "record" && ["detail", "evidence"].includes(args.level ?? "")) return l("它读了一条原始记录。", "It read an original record.");
  const n = count.toLocaleString(lang === "zh" ? "zh-CN" : "en"), results = count === 1 ? "result" : "results";
  return searched ? l(`它搜了“${query}”，找到 ${n} 个结果。`, `It searched “${query}” and found ${n} ${results}.`)
    : l(`找到 ${n} 个结果。`, `It found ${n} ${results}.`);
}

export function securityEventText(action: SecurityEvent["action"], lang: Lang): string {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  switch (action) {
    case "pair.complete": return l("有一台新的管理设备已连接", "A new managing device connected");
    case "device.role_change": return l("另一台设备修改了设备权限", "Another device changed device permissions");
    case "key.set": return l("另一台设备修改了 AI 模型的密钥", "Another device changed an AI model key");
    default: return l("另一台设备修改了后台安全设置", "Another device changed a backend security setting");
  }
}

const REMIND_FROM = 1000, SNOOZE_DAYS = 30;
/** With this many records and no automatic copy, losing the computer would lose all of them. */
export const backupDue = (records: number | undefined, snoozedUntil: number, now = Date.now()) =>
  records !== undefined && records >= REMIND_FROM && now >= snoozedUntil;
export const snoozeUntil = (now = new Date()) => localDay(shiftDay(toDayKey(now), SNOOZE_DAYS)).getTime();

/** 9.3 万, the way people say it. */
export function notBackedUp(records: number, lang: Lang) {
  if (lang !== "zh") return `${records.toLocaleString("en")} records aren’t backed up yet`;
  return (records < 10_000 ? `${records} ` : `${Math.round(records / 1000) / 10} 万`) + "条记录还没有备份";
}
