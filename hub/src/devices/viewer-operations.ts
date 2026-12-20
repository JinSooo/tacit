import { KEY_PROVIDERS } from "../../../packages/model-settings/index.ts";
import { InputError } from "../input-error.ts";
import { localDayStart } from "../local-date.ts";
import { GENERAL_DEFAULTS } from "../general-settings.ts";
import { securityEventID } from "../security-audit.ts";
import { tracePattern, casePattern } from "../operation-events.ts";
import { deviceID } from "./envelope.ts";
import { validSegmentExclusionDate } from "../distill/segment-exclusion.ts";

type PathCheck = (value: string) => boolean;
type Route = {
  method: string;
  path: string;
  params?: Readonly<Record<string, PathCheck>>;
  query?: Readonly<Record<string, "number" | "string">>;
  body?: readonly string[];
  record?: boolean;
  native?: boolean;
  relayLock?: boolean;
  binary?: boolean;
};
const safeID = (value: string) => /^[\w-]{1,128}$/.test(value);
const traceID = (value: string) => tracePattern.test(value);
const caseID = (value: string) => casePattern.test(value);
const segmentID = (value: string) => /^[\w:.-]{1,200}$/.test(value) && value !== "." && value !== "..";
const recordID = (value: string) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
const day = (value: string) => localDayStart(value) !== null;
const provider = (value: string) => KEY_PROVIDERS.some(key => key === value);
const device = (value: string) => deviceID.test(value);
const pagination = { limit: "number", cursor: "string" } as const;
const routes: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["records.create", { method: "POST", path: "/v1/records", record: true }],
  ["wechat.chat-link.get", { method: "GET", path: "/v1/records/:id/wechat-chat-link", params: { id: recordID } }],
  ["wechat.chat-link.undo", { method: "POST", path: "/v1/records/:id/wechat-chat-link", params: { id: recordID }, body: ["target"] }],
  ["delete", { method: "DELETE", path: "/v1/records", body: ["ids", "device", "expected_version_id"], native: true }],
  ["privacy.forget.preview", { method: "POST", path: "/v1/privacy/forget/preview", body: ["minutes"], native: true }],
  ["privacy.forget", { method: "POST", path: "/v1/privacy/forget", body: ["minutes", "to", "selection"], native: true }],
  ["segment.correct", { method: "PATCH", path: "/v1/days/:date/segments/:id", params: { date: day, id: segmentID }, body: ["description", "t_start", "record_ids", "expected_description"], native: true }],
  ["segment.delete", { method: "DELETE", path: "/v1/days/:date/segments/:id", params: { date: day, id: segmentID }, body: ["t_start", "record_ids", "expected_description"], native: true }],
  ["segment.exclude", { method: "POST", path: "/v1/days/:date/segments/:id/exclude", params: { date: validSegmentExclusionDate, id: segmentID }, body: ["t_start", "record_ids"], native: true }],
  ["project.remove", { method: "DELETE", path: "/v1/projects/:id", params: { id: safeID } }],
  ["project.rename", { method: "PATCH", path: "/v1/projects/:id", params: { id: safeID }, body: ["name"] }],
  ["project.merge", { method: "POST", path: "/v1/projects/:id/merge", params: { id: safeID }, body: ["target"] }],
  ["thread.status", { method: "PATCH", path: "/v1/threads/:id", params: { id: safeID }, body: ["status"] }],
  ["ask", { method: "POST", path: "/v1/ask", body: ["question", "history", "language", "scope"] }],
  ["pending.list", { method: "GET", path: "/v1/pending" }],
  ["pending.resolve", { method: "POST", path: "/v1/pending/:id", params: { id: safeID }, body: ["action", "name", "target"] }],
  ["facts.create", { method: "POST", path: "/v1/facts", body: ["kind", "text", "evidence", "thread_id", "project_id", "reason", "supersedes", "valid_at", "confidence"] }],
  ["facts.detach", { method: "POST", path: "/v1/facts/:id/detach", params: { id: safeID } }],
  ["distill.request", { method: "POST", path: "/v1/distill/requests", body: ["kind", "from", "to"] }],
  ["distill.list", { method: "GET", path: "/v1/distill/requests" }],
  ["audio.settings.get", { method: "GET", path: "/v1/audio/settings" }],
  ["audio.settings.put", { method: "PUT", path: "/v1/audio/settings", body: ["retention_days"] }],
  ["audio.purge", { method: "POST", path: "/v1/audio/purge" }],
  ["speakers.list", { method: "GET", path: "/v1/speakers" }],
  ["audio.sample.get", { method: "GET", path: "/v1/audio/samples/:id", params: { id: safeID }, binary: true }],
  // read_nonce：Mac 探测连接和信箱核对时用来强制取一份新回执，后台忽略它的值（2026-11-24 虚拟机联调发现被当成未登记参数拒绝）。
  ["status.get", { method: "GET", path: "/v1/status", native: true, body: ["read_nonce"] }],
  ["diagnostics.get", { method: "GET", path: "/v1/runtime/background" }],
  ["runtime.models", { method: "GET", path: "/v1/runtime/models", query: pagination }],
  ["runtime.call", { method: "GET", path: "/v1/runtime/calls/:id", params: { id: safeID } }],
  ["runtime.background", { method: "GET", path: "/v1/runtime/background", query: { source: "string" } }],
  ["audit.list", { method: "GET", path: "/v1/audit", query: { ...pagination, tool: "string" } }],
  ["operations.list", { method: "GET", path: "/v1/operations", query: { ...pagination, operation: "string", trace_id: "string", status: "string", from: "string", to: "string" } }],
  ["operations.trace", { method: "GET", path: "/v1/operations/:trace_id", params: { trace_id: traceID } }],
  ["diagnostic.case.create", { method: "POST", path: "/v1/diagnostic-cases", body: ["from", "to", "minutes", "category", "trace_ids"] }],
  ["diagnostic.case.get", { method: "GET", path: "/v1/diagnostic-cases/:id", params: { id: caseID } }],
  ["settings.security-events.list", { method: "GET", path: "/v1/settings/security-events" }],
  ["settings.security-events.ack", { method: "POST", path: "/v1/settings/security-events/:id/ack", params: { id: securityEventID } }],
  ["settings.copy", { method: "GET", path: "/v1/settings/copy" }],
  ["settings.hub.get", { method: "GET", path: "/v1/settings/hub" }],
  ["settings.hub.put", { method: "PUT", path: "/v1/settings/hub", body: ["port"] }],
  ["settings.models.get", { method: "GET", path: "/v1/settings/models" }],
  ["settings.models.put", { method: "PUT", path: "/v1/settings/models", body: ["tiers", "credentials", "revision"] }],
  ["settings.models.local", { method: "POST", path: "/v1/settings/models/local", body: ["base_url"] }],
  ["settings.models.catalog", { method: "POST", path: "/v1/settings/models/catalog", body: ["preset"] }],
  ["settings.models.test", { method: "POST", path: "/v1/settings/models/test", body: ["tier", "config", "key"] }],
  ["settings.keys.put", { method: "PUT", path: "/v1/settings/keys/:provider", params: { provider }, body: ["key"] }],
  ["settings.keys.delete", { method: "DELETE", path: "/v1/settings/keys/:provider", params: { provider: v => provider(v) || /^model-[a-f0-9]{32}$/.test(v) } }],
  ["settings.general.get", { method: "GET", path: "/v1/settings/general" }],
  ["settings.general.put", { method: "PUT", path: "/v1/settings/general", body: Object.keys(GENERAL_DEFAULTS) }],
  ["settings.relay.get", { method: "GET", path: "/v1/settings/relay" }],
  ["settings.relay.put", { method: "PUT", path: "/v1/settings/relay", body: ["mode", "url", "code"], relayLock: true }],
  ["settings.relay.test", { method: "POST", path: "/v1/settings/relay/test", body: ["url"] }],
  ["devices.list", { method: "GET", path: "/v1/settings/devices", relayLock: true }],
  ["devices.pairing.create", { method: "POST", path: "/v1/settings/devices/pairing", body: ["role", "viewer"], relayLock: true }],
  ["devices.pairing.cancel", { method: "DELETE", path: "/v1/settings/devices/pairing", relayLock: true }],
  ["devices.remove", { method: "DELETE", path: "/v1/settings/devices/:id", params: { id: device }, native: true, relayLock: true }],
  ["devices.rename", { method: "PUT", path: "/v1/settings/devices/:id/name", params: { id: device }, body: ["name"], native: true, relayLock: true }],
  ["devices.role.update", { method: "PUT", path: "/v1/settings/devices/:id/role", params: { id: device }, body: ["role", "manage_shared"], native: true, relayLock: true }],
]);

// Local and paired clients use the same fixed operation names. Dynamic URL segments never enter the journal.
const mutationRoutes = [...routes].filter(([name,route]) =>
  route.method !== "GET" && name !== "diagnostic.case.create").map(([name,route]) => ({
    name, method:route.method, pattern:new RegExp("^" + route.path.replace(/:\w+/g, "[^/]+") + "$"),
  }));
const hubActions = new Map([
  ["POST /v1/ingest","ingest"],
  ["GET /v1/audio/sync","audio.sync"], ["POST /v1/audio/sync/ack","audio.sync.ack"],
  ["POST /v1/audio/embeddings","audio.embeddings"], ["POST /v1/audio/samples","audio.samples"], ["POST /v1/audio/lines","audio.lines"],
]);
export function localOperationName(method: string, pathname: string): string | undefined {
  const name = hubActions.get(method + " " + pathname);
  if (name) return name;
  if (method === "DELETE" && /^\/v1\/records\/[^/]+$/.test(pathname)) return "delete";
  if (method === "POST" && /^\/v1\/audio\/conversations\/[^/]+\/skipped$/.test(pathname)) return "audio.skipped";
  return mutationRoutes.find(route => route.method === method && route.pattern.test(pathname))?.name;
}

export const viewerOperationNeedsRelayLock = (op: string) => routes.get(op)?.relayLock === true;

export type ViewerOperation = {
  method: string;
  url: URL;
  input?: Record<string, unknown>;
  native: boolean;
  binary: boolean;
};

export function viewerOperation(op: string, body: Record<string, unknown>): ViewerOperation | undefined {
  const route = routes.get(op);
  if (!route) return;
  const keys = [...Object.keys(route.params ?? {}), ...Object.keys(route.query ?? {}), ...(route.body ?? [])];
  if (route.record) {
    // 字段校验交给原接口的 ingest：格式不对时和 HTTP 一样返回逐字段的 rejected，而不是一句笼统的 400。
  } else if (Object.keys(body).some(key => !keys.includes(key))) {
    throw new InputError("设备操作包含未登记的参数");
  }
  const path = route.path.replace(/:(\w+)/g, (_, name: string) => {
    const value = body[name];
    if (typeof value !== "string" || !route.params?.[name]?.(value)) throw new InputError("路径参数无效");
    return value; // Every path check admits only literal characters safe in this path segment.
  });
  const url = new URL(path, "http://127.0.0.1");
  for (const [key, type] of Object.entries(route.query ?? {})) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== type) throw new InputError("查询参数类型无效");
    url.searchParams.set(key, String(value));
  }
  const input = route.record ? body : route.body && Object.fromEntries(
    route.body.filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]),
  );
  return { method: route.method, url, input, native: !!route.native, binary: !!route.binary };
}

export type ViewerActor = { device: string; remote: boolean; relayLocked: boolean; fromRelay: boolean };
