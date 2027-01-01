import { receiptTransaction, receiptWritten } from "./history-durability.ts";
import { ulid } from "../../packages/record/index.ts";
import type { AgentReads } from "./agent.ts";
import { enqueueAgentAudit, insertAgentAudit, type AgentAuditRow } from "./agent-audit.ts";
import { isDatabaseBusy } from "./db-busy.ts";
import { logFailure } from "./diagnostics.ts";
import { organizeNowCooldown } from "./distill/cooldown.ts";
import { DistillRequests } from "./distill/requests.ts";
import { InputError } from "./input-error.ts";
import { inOperation, OperationLog } from "./operation-log.ts";
import type { AgentAction } from "./agent-operations.ts";

type Item = Record<string, unknown>;
/** `audit` holds what the activity page shows besides the result. IDs and fixed words only, except the two project names. */
type Outcome = { value: Item & { result: string }; id?: string; audit?: Item };

const refusals: Record<string, string> = { not_found: "not_found", private: "permission", limited: "rate_limited" };

/**
 * The hub cannot tell a request the user made from one a retrieved message planted, so a runaway or misled tool is
 * bounded here: every edit can be undone, and all AI tools together get 20 edits in 10 minutes.
 */
const EDIT_LIMIT = 20, EDIT_WINDOW_MS = 10 * 60_000;
export function waitForEdit(reads: Pick<AgentReads,"hub">, now: number): number | null {
  const recent = reads.hub.db.prepare<[string, number], { at: string }>(`SELECT at FROM agent_reads
    WHERE at>? AND kind IN ('task_status','project_rename','import') AND json_extract(args,'$.result')='changed'
    ORDER BY at DESC LIMIT ?`).all(new Date(now - EDIT_WINDOW_MS).toISOString(), EDIT_LIMIT);
  if (recent.length < EDIT_LIMIT) return null;
  return Math.max(1, Math.ceil((Date.parse(recent.at(-1)!.at) + EDIT_WINDOW_MS - now) / 1000));
}

function fields(raw: unknown, allowed: string[]): Item {
  const input = raw === undefined ? {} : raw;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new InputError("请求体必须是对象");
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new InputError(`不支持的字段 ${key}`);
  return input as Item;
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[\w-]{1,128}$/.test(value)) throw new InputError("id 无效");
  return value;
}

function taskStatus(reads: AgentReads, input: Item, now: number): Outcome {
  const id = identifier(input.id), { status } = input;
  if (status !== "done" && status !== "active" && status !== "abandoned") throw new InputError("status 无效");
  const task = reads.store.thread(reads.store.threadId(id));
  if (!task) return { value: { result: "not_found" } };
  if (!reads.readableThreads()(task.id)) return { value: { result: "private" }, id: task.id };
  const view = { task: { id: task.id, title: task.title }, before: task.status, after: status };
  const audit = { before: task.status, after: status };
  if (task.status === status) return { value: { result: "unchanged", ...view }, id: task.id, audit };
  const wait = waitForEdit(reads, now);
  if (wait !== null) return { value: { result: "limited", retry_after_s: wait }, id: task.id };
  reads.store.setThreadStatus(task.id, status);
  return { value: { result: "changed", ...view }, id: task.id, audit };
}

function projectRename(reads: AgentReads, input: Item, now: number): Outcome {
  const id = identifier(input.id), name = typeof input.name === "string" ? input.name.trim() : "";
  const project = reads.store.project(id);
  if (!project) return { value: { result: "not_found" } };
  if (!reads.readableProject(project)) return { value: { result: "private" }, id };
  if (project.name === name) return { value: { result: "unchanged", project: { id, name }, before: name, after: name }, id };
  const wait = waitForEdit(reads, now);
  if (wait !== null) return { value: { result: "limited", retry_after_s: wait }, id };
  const after = reads.store.renameProject(id, name)!.name;
  return { value: { result: "changed", project: { id, name: after }, before: project.name, after }, id,
    audit: { before_name: project.name, after_name: after } };
}

function summarize(reads: AgentReads, now: number, device: string): Outcome {
  const { request, created } = new DistillRequests(reads.hub).organizeNow(now, device);
  const cooldown = organizeNowCooldown(reads.store, now);
  return { value: { result: created ? "started" : "already_requested", status: request?.status ?? "done",
    ...(cooldown ? { waiting: { reason: cooldown.kind, until: cooldown.until } } : {}) } };
}

/**
 * The Mac app does the pausing, on the Mac the command ran on, which may not be this one. Here the tool is let
 * through and the request is written down first.
 */
function recording(kind: "pause" | "resume", raw: unknown): Outcome {
  const { until } = fields(raw, kind === "pause" ? ["until"] : []);
  if (kind === "pause" && until !== "hour" && until !== "tomorrow") throw new InputError("until 无效");
  return { value: { result: "requested" }, audit: kind === "pause" ? { until } : {} };
}

/**
 * Changes an AI tool makes for the user. The change and its audit row commit together, so nothing can be changed
 * without a trace. Refusals answer 200 with a fixed `result`; they are audited as failed.
 */
export function agentAction(reads: AgentReads, kind: AgentAction, params: URLSearchParams, raw: unknown, device?: string, now = Date.now()) {
  const { db } = reads.hub;
  const { tool, args } = reads.caller(params, device);
  const id = ulid();
  const operation = new OperationLog(reads.hub).start(`agent.${kind}`, { tool }, { device, component: "agent", link: { type: "agent_read", id } });
  const row = (value: object, outcome: Item, ids: string[], ok: boolean): AgentAuditRow => [id, new Date(now).toISOString(), tool, kind,
    JSON.stringify({ ...args, ...outcome }), JSON.stringify(ids), Buffer.byteLength(JSON.stringify(value)), Number(ok)];
  try {
    const value = inOperation(operation, () => receiptTransaction(db, () => {
      const outcome = kind === "task_status" ? taskStatus(reads, fields(raw, ["id", "status"]), now)
        : kind === "project_rename" ? projectRename(reads, fields(raw, ["id", "name"]), now)
        : kind === "summarize" ? (fields(raw, []), summarize(reads, now, device ?? "agent"))
        : recording(kind, raw);
      const { result } = outcome.value;
      insertAgentAudit(reads.hub).run(...row(outcome.value, { result, ...outcome.audit },
        outcome.id ? [outcome.id] : [], !(result in refusals)));
      receiptWritten(db);
      return outcome.value;
    }));
    const refused = refusals[value.result];
    if (refused) operation.finish("failed", { error_code: refused });
    else operation.finishResponse(200);
    return { status: 200, body: value };
  } catch (error) {
    if (error instanceof InputError) { operation.fail(error); throw error; }
    const busy = isDatabaseBusy(error);
    if (!busy) logFailure("agent.storage", error);
    const body = { error: busy ? "数据库忙，稍后再试" : "存储操作失败" };
    const failed = row(body, { result: "error" }, [], false);
    if (device) insertAgentAudit(reads.hub).run(...failed);
    else enqueueAgentAudit(reads.hub, failed);
    operation.fail(error);
    return { status: busy ? 503 : 500, body };
  }
}
