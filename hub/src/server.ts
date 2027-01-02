import { installedWatchWorker } from "./devices/watch-worker.ts";
import { agentImport, startMedia, stopMedia } from "./media/service.ts";
import type { MediaWorker } from "./media/worker.ts";
import { localTranscriptionTerms } from "./distill/known-terms.ts";
import { QuoteMarks, quoteMarkQuery } from "./quote-marks.ts";
import { SavedPassages } from "./saved-passages.ts";
import { object, WireError } from "./devices/envelope.ts";
import { currentNow } from "./now-status.ts";
import { logFailure } from "./diagnostics.ts";
import { BusyResponses, isDatabaseBusy } from "./db-busy.ts";
import { AudioStore } from "./audio.ts";
import { McpAccess } from "./mcp-access.ts";
import { AgentReads } from "./agent.ts";
import { agentAction } from "./agent-actions.ts";
import { isAgentAction, isAgentRead } from "./agent-operations.ts";
import { ask } from "./ask.ts";
import { DistillStore, type Fact } from "./distill/store.ts";
import { DistillRequests } from "./distill/requests.ts";
import { organizeNowCooldown } from "./distill/cooldown.ts";
import { ulid } from "../../packages/record/index.ts";
import { timingSafeEqual } from "node:crypto";
import { segmentCutKeys } from "./segment-cut-keys.ts";
import { mirrorCutLedger } from "./segment-cut-ledger-mirror.ts";
import { cutLedgerTarget } from "./incremental-backup.ts";
import { readSecretFile } from "./backup.ts";
import { realpath, stat } from "node:fs/promises";
import { resolve, extname, sep, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { forwardedChatLink, undoForwardedChatLink } from "./wechat-match.ts";
import { devicePermissionDenied } from "./devices/permissions.ts";
import { historySegments } from "./history.ts";
import { conversationDetail, conversationRelistenMembers } from "./conversations.ts";
import { relistenCapability, setConversationRelisten } from "./conversation-relisten.ts";
import { setParticipantAlias } from "./conversation-participant-alias-write.ts";
import { resolveLang } from "./i18n/accept-language.ts";
import { hubStatus } from "./status.ts";
import { DEFAULT_LAN_PORT, DEFAULT_PORT, dataDirOf, hubModeOf, resolveLanPort, type HubMode } from "./hub-json.ts";
import { createSettings, type SettingsDeps } from "./settings.ts";
import { DeviceService, type DeviceDeps } from "./devices/service.ts";
import { Projection } from "./devices/projection.ts";
import { localOperationName, type ViewerActor } from "./devices/viewer-operations.ts";
import { RuntimeLog, backgroundLog } from "./runtime-log.ts";
import { currentOperation, inOperation, OperationLog } from "./operation-log.ts";
import { recentOperationCapabilities } from "./recent-operation-events.ts";
import { DiagnosticCases } from "./diagnostic-cases.ts";
import { acceptsOperationContext, journalPublisher, publishOperations, takeOperationContext } from "./devices/operation-publisher.ts";
import { activeDaysInMonth, correctTimelineSegment, deleteTimelineSegment, timelineDays, timelineRecord } from "./timeline.ts";
import { excludeTimelineSegment } from "./distill/segment-exclusion.ts";
import { ingestLocalAudio } from "./record-sources.ts";
import { localRecorderDevice } from "./windows-device.ts";
import { ingestStatus } from "./db.ts";
import { hasLineCorrection } from "./conversation-line-correction.ts";

const defaultWebDir = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const csp = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'";
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2",
};

async function serveWeb(pathname: string, directory: string): Promise<Response> {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return new Response("路径无效", { status: 400 }); }
  if (decoded.includes("\\") || decoded.includes("\0") || decoded.split("/").some(part => part === ".." || part === ".")) {
    return new Response("禁止目录穿越", { status: 403 });
  }
  let root: string;
  try { root = await realpath(directory); } catch {
    return new Response("网页尚未构建，请运行 bunx vite build --config web/vite.config.ts", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const findFile = async (file: string) => {
    try {
      const actual = await realpath(file);
      if (actual !== root && !actual.startsWith(root + sep)) throw new InputError("禁止目录穿越");
      return (await stat(actual)).isFile() ? actual : null;
    } catch (error) { if (error instanceof InputError) throw error; return null; }
  };
  try {
    const file = await findFile(resolve(root, "." + decoded)) ?? await findFile(resolve(root, "index.html"));
    if (!file) return new Response("网页缺少 index.html", { status: 404 });
    const type = contentTypes[extname(file).toLowerCase()] ?? Bun.file(file).type;
    return new Response(Bun.file(file), { headers: {
      "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache",
      ...(type.startsWith("text/html") ? { "Content-Security-Policy": csp } : {}),
    } });
  } catch (error) {
    return new Response(error instanceof InputError ? error.message : "读取网页失败", { status: error instanceof InputError ? 403 : 500 });
  }
}

function authorized(request: Request, token: string): boolean {
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** settings 不传时用默认数据目录和系统钥匙串，不会重启进程。 */
export function createHandler(options: { db: HubDB; token: string; agentToken?: string; port?: number; webDir?: string; settings?: SettingsDeps; devices?: DeviceService; mode?: HubMode; env?: NodeJS.ProcessEnv; deviceOnly?: boolean; mediaWorker?: MediaWorker; mcp?: McpAccess }) {
  if (!options.token) throw new Error("本地 token 不能为空");
  const { db, token } = options;
  const operations = new OperationLog(db);
  const cases = new DiagnosticCases(db);
  const env = options.env ?? options.settings?.env ?? process.env;
  const mode = options.mode ?? options.settings?.mode ?? hubModeOf(env);
  const settingsDataDir = options.settings?.dataDir ?? dataDirOf(env);
  const settings = createSettings({ ...(options.settings ?? { dataDir: settingsDataDir }), mode, env });
  // The admin token proves the caller runs on this computer. Only its own recorder id owns local audio.
  const ownDevice = mode === "mac" ? localRecorderDevice(settingsDataDir) : null;
  const media = ownDevice && !options.deviceOnly ? startMedia(db,ownDevice,settingsDataDir,options.mediaWorker) : undefined;
  const recorder = ownDevice && { device: ownDevice, platform: ownDevice === "mac" ? "mac" : "windows" };
  const busy = new BusyResponses();
  const port = options.port ?? DEFAULT_PORT;
  const statusSnapshot = (sourceDevice?: string) => hubStatus(db, {
    sourceDevice,
    port: options.deviceOnly ? null : port, lanPort: options.devices?.open ? options.devices.lanPort : null,
    busy: busy.snapshot(), relay: options.devices?.relay.status(), mode, env, dataDir: settingsDataDir,
  });
  const handleHTTP = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const method = request.method;
    const host = request.headers.get("host");
    // 被拒的请求不写审计：未鉴权的来源（例如 DNS 重绑定的网页）不能往库里写东西。
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return new Response("Host 不被允许", { status: 421 });
    if (method === "GET" && url.pathname === "/v1/health") return Response.json({ ok: true });
    if (method === "GET" && url.pathname !== "/v1" && !url.pathname.startsWith("/v1/")) return serveWeb(url.pathname, options.webDir ?? defaultWebDir);
    const admin = authorized(request, token);
    const agent = !!options.agentToken && authorized(request, options.agentToken);
    const upload = media && (method === "PUT" || method === "DELETE") && /^\/v1\/media\/upload\/([a-f0-9]{64})$/.exec(url.pathname);
    if (media && upload) return media.upload(upload[1]!,url.searchParams.get("offset"),request);
    const preview = media && /^\/v1\/media\/preview\/([a-f0-9]{64})$/.exec(url.pathname);
    if (media && preview) return media.play(preview[1]!,request);
    if (!admin && !agent) return Response.json({ error: "需要有效的 Bearer token" }, { status: 401 });
    if (admin && options.mcp && (url.pathname === "/v1/settings/mcp" || url.pathname.startsWith("/v1/settings/mcp/"))) {
      return options.mcp.manage(request, url.pathname);
    }
    if (media && admin && url.pathname.startsWith("/v1/media/")) return media.local(request,url);
    if (media && method === "POST" && url.pathname === "/v1/agent/import") {
      const result = agentImport(db,url.searchParams.get("tool") ?? "",await request.json().catch(() => null));
      return Response.json(result.body,{status:result.status,headers:{"Cache-Control":"no-store"}});
    }
    const agentKind = /^\/v1\/agent\/([a-z_]+)$/.exec(url.pathname)?.[1] ?? "";
    if (!admin && !(method === "GET" && isAgentRead(agentKind) || method === "POST" && (agentKind === "append" || isAgentAction(agentKind)))) {
      return Response.json({ error: "此令牌仅允许给 AI 工具的操作" }, { status: 403 });
    }
    let payload: Promise<unknown> | undefined;
    const readJSON = () => payload ??= request.json().catch(() => { throw new InputError("请求体必须是 JSON"); });
    const operationName = localOperationName(method, url.pathname);
    let origin;
    if (operationName && acceptsOperationContext(operationName) && request.body !== null) {
      // Keep the normal route's validation and error response even if the optional context is unusable.
      const body = object(await readJSON().catch(() => null));
      if (body) origin = takeOperationContext(operationName,body,journalPublisher(body.device,true));
    }
    const operation = operationName ? operations.start(operationName, {}, {component:"http",root:true,origin}) : null;
    const response = await inOperation(operation, () => handleRoute(method, url, readJSON, request.body !== null,
      host === `127.0.0.1:${port}` ? `http://127.0.0.1:${port}/v1/device` : undefined, undefined, request.headers.get("accept-language")));
    if (operation) {
      operation.finishResponse(response.status);
      response.headers.set("X-Tacit-Trace-Id", operation.span.trace_id);
    }
    return response;
  };
  // The HTTP entry authenticates its token. DeviceService authorizes its own
  // identity and can enter here only with a route compiled from the op registry.
  const handleRoute = async (method: string, url: URL, readJSON: () => Promise<unknown>,
                             hasBody: boolean, loopbackEndpoint?: string, actor?: ViewerActor,
                             acceptLanguage?: string | null): Promise<Response> => {
    try {
      const cut = !actor && method === "POST" && /^\/v1\/audio\/cut\/(register|preview|status|commit|cancel|pull|progress)$/.exec(url.pathname);
      const cutSync = options.devices?.segmentDelete;
      if (cut && cutSync?.supports("audio.cut." + cut[1])) {
        const body = object(await readJSON()) ?? {};
        const delivery = cut[1] === "pull" ? "audio.cut.pull" : cut[1] === "progress" ? "audio.cut.progress" : null;
        if (delivery && (!recorder || recorder.platform !== "windows")) return Response.json({error:"forbidden"},{status:403});
        const reply = delivery && recorder
          ? cutSync.executeLocalRecorder(recorder.device, delivery, body)
          : cutSync.execute("local", "audio.cut." + cut[1], body, false);
        return Response.json(reply.body, { status: reply.status, headers: {"Cache-Control":"no-store"} });
      }
      if (method === "GET" && url.pathname.startsWith("/v1/agent/")) return await new AgentReads(db).handle(url.pathname.slice("/v1/agent/".length),url.searchParams);
      if (method === "POST" && url.pathname === "/v1/agent/append") return new AgentReads(db).append(url.searchParams,await readJSON());
      const agentChange = method === "POST" && url.pathname.startsWith("/v1/agent/") ? url.pathname.slice("/v1/agent/".length) : "";
      if (isAgentAction(agentChange)) {
        const result = agentAction(new AgentReads(db), agentChange, url.searchParams, await readJSON());
        return Response.json(result.body, { status: result.status });
      }
      if (method === "GET" && url.pathname === "/v1/status") return Response.json(statusSnapshot(url.searchParams.get("source_device") ?? undefined));
      if (method === "GET" && url.pathname === "/v1/operations/capabilities") return Response.json(recentOperationCapabilities, {headers:{"Cache-Control":"no-store"}});
      if (method === "POST" && url.pathname === "/v1/operations/publish") {
        const input = object(await readJSON());
        const publisher = journalPublisher(input?.device,true);
        if (!input || !publisher) throw new InputError("本机采集端编号无效");
        const { device: _, ...batch } = input;
        return Response.json(publishOperations(db,publisher,batch), {headers:{"Cache-Control":"no-store"}});
      }
      if (method === "GET" && url.pathname === "/v1/operations") return Response.json(operations.list(url.searchParams), { headers: { "Cache-Control": "no-store" } });
      const trace = /^\/v1\/operations\/([0-9a-f]{32})$/.exec(url.pathname);
      if (method === "GET" && trace) {
        const value = operations.trace(trace[1]!);
        return Response.json(value, { status: value.run ? 200 : 404, headers: { "Cache-Control": "no-store" } });
      }
      if (method === "POST" && url.pathname === "/v1/diagnostic-cases") return Response.json(cases.create(await readJSON()), { status: 201, headers: { "Cache-Control": "no-store" } });
      const diagnosticCase = /^\/v1\/diagnostic-cases\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(url.pathname);
      if (method === "GET" && diagnosticCase) {
        const value = cases.get(diagnosticCase[1]!);
        return Response.json(value ?? { error: "诊断包不存在或已过期" }, { status: value ? 200 : 404, headers: { "Cache-Control": "no-store" } });
      }
      if (url.pathname.startsWith("/v1/settings/")) {
        const deviceResponse = await options.devices?.settings(method, url.pathname, hasBody ? readJSON : undefined, loopbackEndpoint, actor);
        if (deviceResponse) return deviceResponse;
        const relayResponse = await options.devices?.relay.settings(method, url.pathname, readJSON, actor);
        if (relayResponse) return relayResponse;
        const response = await settings(method, url, { db, port, readJSON, lan: options.devices?.open ?? false, actor: actor?.device, remoteActor: actor?.remote, deferRestart: actor?.fromRelay });
        if (response) return response;
      }
      if (method === "GET" && url.pathname === "/v1/audit") return Response.json(new AgentReads(db).audit(url.searchParams));
      if (method === "GET" && url.pathname === "/v1/runtime/models") return Response.json(new RuntimeLog(db).models(url.searchParams));
      if (method === "GET" && url.pathname === "/v1/runtime/background") return Response.json(backgroundLog(settingsDataDir,url.searchParams.get("source") ?? "hub"));
      const runtime = /^\/v1\/runtime\/calls\/([\w-]{1,128})$/.exec(url.pathname);
      if (method === "GET" && runtime) {
        const detail = new RuntimeLog(db).detail(runtime[1]!);
        return Response.json(detail ?? { error: "当时未保存正文" },{ status: detail ? 200 : 404, headers: { "Cache-Control": "no-store" } });
      }
      const audio = new AudioStore(db);
      if (method === "GET" && url.pathname === "/v1/audio/sync") return Response.json({
        ...audio.sync(url.searchParams.get("device")),
        ...(!actor && recorder && !db.frozen && url.searchParams.get("device") === recorder.device &&
          url.searchParams.get("local_terms") === "1" ? { transcription_terms: localTranscriptionTerms(db, Date.now()) } : {}),
        ...(recorder && !db.frozen && url.searchParams.get("device") === recorder.device &&
          url.searchParams.get("conversation_relisten") === "1" ? relistenCapability : {}),
      });
      if (method === "POST" && !actor && recorder && url.pathname === "/v1/audio/conversation-relisten/members") {
        const args = object(await readJSON());
        return Response.json(conversationRelistenMembers(db, args?.record_id, { ...recorder, privateRead: true, legacy: true }),
          { headers: { "Cache-Control": "no-store" } });
      }
      if (method === "POST" && !actor && recorder && url.pathname === "/v1/audio/conversation-relisten") {
        const result = setConversationRelisten(db, await readJSON(), { ...recorder, privateRead: true, legacy: true });
        return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
      }
      if (method === "POST" && url.pathname === "/v1/audio/sync/ack") return Response.json(audio.ack(await readJSON()));
      if (method === "POST" && url.pathname === "/v1/audio/embeddings") return Response.json(audio.embeddings(await readJSON()));
      if (method === "GET" && url.pathname === "/v1/audio/settings") return Response.json(audio.settings());
      if (method === "PUT" && url.pathname === "/v1/audio/settings") return Response.json(audio.updateSettings(await readJSON()));
      if (method === "POST" && url.pathname === "/v1/audio/purge") return Response.json(audio.purge());
      if (method === "GET" && url.pathname === "/v1/speakers") return Response.json(audio.speakers());
      if (method === "POST" && url.pathname === "/v1/audio/samples") return Response.json(audio.uploadSamples(await readJSON()));
      if (method === "POST" && url.pathname === "/v1/audio/lines") return Response.json(audio.lines(await readJSON()));
      const sample = /^\/v1\/audio\/samples\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && sample) {
        const clip = audio.sample(sample[1]!);
        return clip ? new Response(new Uint8Array(clip.data), { headers: { "Content-Type": clip.mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } }) : Response.json({ error: "样本不存在" }, { status: 404 });
      }
      const skipped = /^\/v1\/audio\/conversations\/([^/]+)\/skipped$/.exec(url.pathname);
      if (method === "POST" && skipped) {
        let ref: string;
        try { ref = decodeURIComponent(skipped[1]!); } catch { throw new InputError("对话键无效"); }
        return Response.json(audio.skipped(ref));
      }
      // 问问：查看及以上权限可用（设备权限在 DeviceService 里判断），后台不保存问答。
      if (method === "POST" && url.pathname === "/v1/ask") {
        const result = await ask(db, await readJSON(), { dataDir: settingsDataDir, mode, llm: options.settings?.llm });
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      }
      const store = new DistillStore(db);
      const respond = (value: unknown) => value === null ? Response.json({ error: "内容不存在" }, { status: 404 }) : Response.json(value);
      if (url.pathname === "/v1/distill/requests") {
        const requests = new DistillRequests(db);
        if (method === "GET") return Response.json({ requests: requests.list() });
        if (method === "POST") {
          const input = await readJSON();
          const fields = object(input);
          if (fields?.kind === "organize_now") {
            if (Object.keys(fields).length !== 1) throw new InputError("organize_now 不接受日期范围");
            const now = Date.now();
            const { request, created, already_organizing } = requests.organizeNow(now, actor?.device ?? "local");
            return Response.json({ request, already_organizing, cooldown: organizeNowCooldown(store, now) },
              { status: created ? 202 : 200 });
          }
          const { request: r, created } = requests.create(input);
          return Response.json(r, { status: created ? 202 : 200 });
        }
      }
      if (method === "GET" && url.pathname === "/v1/now") return Response.json({ now: currentNow(db) });
      if (method === "GET" && url.pathname === "/v1/threads") return Response.json(store.threads(url.searchParams));
      if (method === "GET" && url.pathname === "/v1/projects") return Response.json({ projects: store.projectSummaries() });
      if (method === "GET" && url.pathname === "/v1/pending") return Response.json({ pending: store.pending().filter(item => item.kind !== "thread_done") });
      if (method === "GET" && url.pathname === "/v1/timeline") return Response.json(timelineDays(db,url.searchParams));
      const timelineMember = /^\/v1\/timeline\/record\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(url.pathname);
      if (method === "GET" && timelineMember) return respond(timelineRecord(db,timelineMember[1]!));
      const projectContext = /^\/v1\/projects\/([\w-]{1,128})\/context$/.exec(url.pathname);
      if (method === "GET" && projectContext) {
        const project = store.project(projectContext[1]!);
        if (!project) return respond(null);
        const { threads } = new AgentReads(db).projectContext(project, { includeEvidence: false });
        return Response.json({ threads: threads.map(({ detail: _detail, ...brief }) => brief) });
      }
      const projectEvidence = /^\/v1\/projects\/([\w-]{1,128})\/pending-evidence(?:\/([0-9A-HJKMNP-TV-Z]{26}))?$/.exec(url.pathname);
      if (method === "GET" && projectEvidence) {
        const projection = new Projection(db, Date.now());
        const projectId = projectEvidence[1]!, recordId = projectEvidence[2];
        const value = recordId ? projection.projectEvidenceRecord(projectId, recordId) : projection.projectEvidence(projectId);
        return Response.json(value, { headers: { "cache-control": "no-store" } });
      }
      const priorDecision = /^\/v1\/threads\/([\w-]{1,128})\/decision-history(?:\/([0-9A-HJKMNP-TV-Z]{26}))?$/.exec(url.pathname);
      if (method === "GET" && priorDecision) {
        const [, thread_id, fact_id] = priorDecision;
        const record_id = url.searchParams.get("record_id") ?? undefined;
        const offset = url.searchParams.has("offset") ? Number(url.searchParams.get("offset")) : undefined;
        const value = db.db.transaction(() =>
          new Projection(db, Date.now()).decisionHistory({ thread_id, fact_id, record_id, offset }, !!fact_id),
        )();
        return Response.json(value, { headers: { "cache-control": "no-store" } });
      }
      const entity = /^\/v1\/(threads|projects)\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && entity) {
        const level = url.searchParams.get("level") ?? "brief";
        if (entity[1] === "threads" && level !== "brief") store.wantDigest(entity[2]!);
        return respond(store.view(entity[1] as "threads" | "projects",entity[2]!,level));
      }
      if (method === "PATCH" && entity?.[1] === "projects") {
        return respond(store.renameProject(entity[2]!, object(await readJSON())?.name));
      }
      const projectMerge = /^\/v1\/projects\/([\w-]{1,128})\/merge$/.exec(url.pathname);
      if (method === "POST" && projectMerge) {
        const target = object(await readJSON())?.target;
        if (typeof target !== "string" || !/^[\w-]{1,128}$/.test(target)) throw new InputError("合并目标无效");
        return Response.json(store.mergeProjects(projectMerge[1]!, target));
      }
      if (method === "PATCH" && entity?.[1] === "threads") {
        const status = object(await readJSON())?.status;
        if (status !== "done" && status !== "active" && status !== "abandoned") throw new InputError("事项状态无效");
        return respond(store.setThreadStatus(entity[2]!, status));
      }
      if (method === "DELETE" && entity?.[1] === "projects") {
        return store.removeProject(entity[2]!) ? Response.json({ removed: true }) : Response.json({ error: "项目不存在" }, { status: 404 });
      }
      if (method === "GET" && url.pathname === "/v1/days/active") return Response.json(activeDaysInMonth(db, url.searchParams.get("month") ?? "", {}, url.searchParams.get("time_zone") ?? undefined));
      const day = /^\/v1\/days\/(\d{4}-\d{2}-\d{2})$/.exec(url.pathname);
      // The month calendar reads many days at once and only needs saved results, so it opts out of past-day drafts.
      if (method === "GET" && day) return respond(store.dayView(day[1]!, { historicalDrafts: url.searchParams.get("drafts") !== "0", privateLocalMedia: !actor }));
      const exclusion = /^\/v1\/days\/(\d{4}-\d{2}-\d{2})\/segments\/([\w:%.-]{1,200})\/exclude$/.exec(url.pathname);
      if (method === "POST" && exclusion) {
        let id: string;
        try { id = decodeURIComponent(exclusion[2]!); } catch { throw new InputError("段编号无效"); }
        return Response.json(excludeTimelineSegment(store, exclusion[1]!, id, await readJSON(), Date.now(), { historicalDrafts: true }));
      }
      const segment = /^\/v1\/days\/(\d{4}-\d{2}-\d{2})\/segments\/([\w:%.-]{1,200})$/.exec(url.pathname);
      if (segment && (method === "PATCH" || method === "DELETE")) {
        let id: string;
        try { id = decodeURIComponent(segment[2]!); } catch { throw new InputError("段编号无效"); }
        if (method === "PATCH") return respond(correctTimelineSegment(store,segment[1]!,id,await readJSON()));
        return respond(deleteTimelineSegment(store,segment[1]!,id,await readJSON()));
      }
      const pending = /^\/v1\/pending\/([^/]+)$/.exec(url.pathname);
      if (method === "POST" && pending) {
        const body = await readJSON() as Record<string,unknown> | null;
        if (!body || typeof body !== "object" || typeof body.action !== "string" || body.name !== undefined && typeof body.name !== "string" || body.target !== undefined && typeof body.target !== "string") throw new InputError("待确认操作参数无效");
        store.resolvePending(pending[1]!,body.action,body.name as string | undefined,body.target as string | undefined);
        return Response.json({ resolved: true });
      }
      const detach = /^\/v1\/facts\/([^/]+)\/detach$/.exec(url.pathname);
      if (method === "POST" && detach) return Response.json(store.detachFact(detach[1]!));
      if (method === "POST" && url.pathname === "/v1/facts") {
        const body = await readJSON() as Record<string,unknown> | null;
        if (!body || typeof body !== "object" || !["decision","rejected","open","next","inference"].includes(String(body.kind)) || typeof body.text !== "string" || !body.text.trim() || !Array.isArray(body.evidence) || !body.evidence.every(id => typeof id === "string")) throw new InputError("事实参数无效");
        // 网页把已有 fact 的字段原样回传，没有归属的字段是 null，按未提供处理。
        for (const field of ["thread_id","project_id","reason","supersedes","valid_at"]) {
          if (body[field] === null) delete body[field];
          if (body[field] !== undefined && typeof body[field] !== "string") throw new InputError("事实字段类型无效");
        }
        if (body.confidence !== undefined && (typeof body.confidence !== "number" || !Number.isFinite(body.confidence) || body.confidence < 0 || body.confidence > 1)) throw new InputError("置信度无效");
        if (body.valid_at !== undefined && !Number.isFinite(Date.parse(body.valid_at as string))) throw new InputError("事实时间无效");
        const at = new Date().toISOString();
        const fact: Fact = { id: ulid(),kind: body.kind as Fact["kind"],text: body.text,evidence: body.evidence as string[],origin: "user",valid_at: body.valid_at as string ?? at,created_at: at,thread_id: body.thread_id as string | undefined,project_id: body.project_id as string | undefined,reason: body.reason as string | undefined,confidence: body.confidence as number | undefined };
        store.writeFact(fact,body.supersedes as string | undefined);
        return Response.json(fact);
      }
      if (method === "POST" && url.pathname === "/v1/ingest") {
        const body = await readJSON();
        if (!body || typeof body !== "object" || !Array.isArray((body as { records?: unknown }).records)
          || typeof (body as { device?: unknown }).device !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test((body as { device: string }).device)) {
          throw new InputError("需要 device 和 records 数组");
        }
        const request = body as { device: string; records: unknown[]; verify_audio_duplicate?: boolean };
        const ingest = () => db.ingest(request.records, undefined, undefined, {verifyAudioDuplicate:request.verify_audio_duplicate === true});
        const result = !actor && recorder && request.device === recorder.device ? ingestLocalAudio(db, request.device, ingest) : ingest();
        const status = ingestStatus(result, request.records.length);
        currentOperation(db.db)?.finishResponse(status,result);
        return Response.json(result, { status });
      }
      if (method === "POST" && (url.pathname === "/v1/privacy/forget/preview" || url.pathname === "/v1/privacy/forget")) {
        const body = await readJSON() as { minutes?: unknown; to?: unknown; selection?: unknown } | null;
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("需要删除范围");
        return Response.json(url.pathname.endsWith("/preview") ? db.previewRecentDeletion(body.minutes) : db.forgetRecent(body));
      }
      if (method === "DELETE" && url.pathname === "/v1/records") {
        const body = await readJSON() as { ids?: unknown };
        if (!body || !Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 100
          || body.ids.some(id => typeof id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) throw new InputError("每次删除需要 1–100 个有效记录 id");
        return Response.json({ deleted: db.deleteMany(body.ids) });
      }
      if (method === "GET" && url.pathname === "/v1/records/sources") {
        return Response.json(new Projection(db, Date.now()).recordSources(url.searchParams.get("from"), url.searchParams.get("to"), true));
      }
      if (method === "GET" && url.pathname === "/v1/records") return Response.json(db.list(url.searchParams));
      if (method === "GET" && url.pathname === "/v1/history/segments") return Response.json(historySegments(db,url.searchParams));
      const alias = /^\/v1\/conversations\/([0-9A-HJKMNP-TV-Z]{26})\/participant-alias$/.exec(url.pathname);
      if (method === "PATCH" && alias) {
        const result = setParticipantAlias(db, await readJSON(), undefined, alias[1]!);
        return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
      }
      const conversation = /^\/v1\/conversations\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(url.pathname);
      if (method === "GET" && conversation) return Response.json(conversationDetail(db, conversation[1]!, Date.now(), resolveLang(acceptLanguage, "zh")));
      if (method === "POST" && url.pathname === "/v1/records") {
        const input = object(await readJSON());
        if (!input || typeof input.source !== "string" || !input.source.startsWith("manual."))
          throw new InputError("手动记录的 source 必须是 manual.*");
        const { expected_version_id = url.searchParams.get("expected_version_id") ?? undefined, ...record } = input;
        if (expected_version_id !== undefined && (record.source !== "manual.correction" || hasLineCorrection(record)))
          throw new InputError("记录版本无效");
        const result = db.withRecordVersion(record.corrects, expected_version_id, current => {
          // A slow desktop clock must not put a successfully saved correction behind the version it edited.
          if (current && typeof record.t_start === "string" && Date.parse(record.t_start) <= Date.parse(current.t_start))
            record.t_start = new Date(Date.parse(current.t_start) + 1).toISOString();
          return db.ingest([record], undefined, undefined, { fromRelay: actor?.fromRelay, publicLineCorrections: actor?.fromRelay });
        });
        const rejection = result.rejected[0];
        if (rejection && hasLineCorrection(record)) {
          const status = rejection.status ?? 400;
          currentOperation(db.db)?.finishResponse(status, result);
          return Response.json({ ...result, error: rejection.errors[0], ...rejection.conflict },
            { status, headers: { "Cache-Control": "no-store" } });
        }
        currentOperation(db.db)?.finishResponse(200,result);
        return Response.json(result);
      }
      if (url.pathname === "/v1/saved-passages" || url.pathname.startsWith("/v1/saved-passages/")) {
        // Local owner only. Pairing and permission to read ordinary records
        // do not grant a device access to explicitly retained screen text.
        if (actor || !recorder || options.deviceOnly || db.frozen) throw new WireError(403, devicePermissionDenied);
        const saved = new SavedPassages(db);
        const reply = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
        const id = /^\/v1\/saved-passages\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(url.pathname)?.[1];
        if (id && method === "GET") return reply(saved.get(id));
        if (id && method === "DELETE") return reply(saved.remove(id));
        if (url.pathname === "/v1/saved-passages/status" && method === "GET") return reply(saved.status());
        if (url.pathname === "/v1/saved-passages" && method === "GET")
          return reply(saved.list(Object.fromEntries(url.searchParams)));
        if (method === "POST") {
          const body = object(await readJSON());
          if (!body) throw new InputError("摘录或引用参数无效");
          if (url.pathname === "/v1/saved-passages") return reply(saved.save(body));
          if (url.pathname === "/v1/saved-passages/note") return reply(saved.writeNote(body, recorder.device));
        }
      }
      if (url.pathname === "/v1/quote-marks" && method === "GET") {
        return Response.json(new QuoteMarks(db).list(quoteMarkQuery(url.searchParams)), { headers: { "cache-control": "no-store" } });
      }
      if (url.pathname === "/v1/quote-marks/selection") {
        const marks = new QuoteMarks(db);
        if (method === "GET") {
          return Response.json({ can_mark: true, ...marks.selection(quoteMarkQuery(url.searchParams)) }, { headers: { "cache-control": "no-store" } });
        }
        if (method === "PUT") {
          const body = await readJSON();
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("重点参数无效");
          return Response.json(marks.set(body as Record<string, unknown>));
        }
      }
      const quoteMark = /^\/v1\/quote-marks\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(url.pathname);
      if (quoteMark && method === "GET") {
        return Response.json(new QuoteMarks(db).get(quoteMark[1]), { headers: { "cache-control": "no-store" } });
      }
      const recordRead = /^\/v1\/records\/([0-9A-HJKMNP-TV-Z]{26})\/(quote|agent-reads)$/.exec(url.pathname);
      if (recordRead && method === "GET") {
        const projection = new Projection(db, Date.now()), params = url.searchParams;
        const value = recordRead[2] === "quote" ? projection.recordQuote(recordRead[1], {
          version_id: params.get("version_id"), start: Number(params.get("start") || NaN),
          end: Number(params.get("end") || NaN), project_id: params.get("project_id") ?? undefined,
        }) : projection.recordAgentReads(recordRead[1], {
          cursor: params.get("cursor") ?? undefined, limit: params.has("limit") ? Number(params.get("limit")) : undefined,
        });
        return Response.json(value, { headers: { "cache-control": "no-store" } });
      }
      const forwardedLink = /^\/v1\/records\/([0-9A-HJKMNP-TV-Z]{26})\/wechat-chat-link$/.exec(url.pathname);
      if (forwardedLink && (method === "GET" || method === "POST")) {
        if (actor?.fromRelay) throw new WireError(403, devicePermissionDenied);
        const id = forwardedLink[1]!;
        const result = method === "GET" ? { link: forwardedChatLink(db, id) } : undoForwardedChatLink(db, id, await readJSON());
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      }
      const match = /^\/v1\/records\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(url.pathname);
      if (match && method === "GET") {
        const record = db.get(match[1]!);
        return record ? Response.json(record) : Response.json({ error: "记录不存在" }, { status: 404 });
      }
      if (match && method === "DELETE") {
        const deleted = db.withRecordVersion(match[1], url.searchParams.get("expected_version_id") ?? undefined,
          () => db.delete(match[1]!));
        return deleted ? Response.json({ deleted: true }) : Response.json({ error: "记录不存在" }, { status: 404 });
      }
      return Response.json({ error: "接口不存在" }, { status: 404 });
    } catch (e) {
      if (e instanceof WireError) return Response.json({ error: e.message }, { status: e.status });
      if (e instanceof InputError) return Response.json({ error: e.message }, { status: 400 });
      if (isDatabaseBusy(e)) return Response.json({ error: "数据库忙，稍后再试" }, { status: 503 });
      logFailure("server.request", e);
      return Response.json({ error: "存储操作失败" }, { status: 500 });
    }
  };
  options.devices?.setViewerHandlers(
    (route, actor) => handleRoute(route.method, route.url, async () => route.input, route.input !== undefined, undefined, actor),
    statusSnapshot,
    options.settings?.restart,
  );
  return async (request: Request): Promise<Response> => {
    const response = await handleHTTP(request);
    // Agent 内部也会捕获库忙并返回响应，统一在出口计数，避免漏计或重复计数。
    if (response.status === 503) busy.record(new URL(request.url).pathname);
    return response;
  };
}

export interface StartServerOptions {
  db: HubDB; token: string; agentToken?: string; port?: number; settings?: SettingsDeps; deviceDeps?: DeviceDeps;
  mode?: HubMode; lanPort?: number; localStatusPort?: number; env?: NodeJS.ProcessEnv; mediaWorker?: MediaWorker;
}
export interface RunningServer {
  port: number | null; lanPort: number; hostname: string; url: URL | null; mode: HubMode;
  stop(force?: boolean): Promise<void>;
}
export interface MacRunningServer extends RunningServer {
  port: number; url: URL; mode: "mac";
}

export function startServer(options: StartServerOptions & { mode: "server" }): RunningServer;
export function startServer(options: StartServerOptions & { mode: HubMode }): RunningServer;
export function startServer(options: StartServerOptions & { mode?: "mac" }): MacRunningServer;
export function startServer(options: StartServerOptions): RunningServer {
  const journal = new OperationLog(options.db);
  journal.recoverInterrupted();
  const startup = journal.start("hub.start");
  try {
    const server = startListeners(options);
    startup.finish("succeeded");
    return server;
  } catch (error) {
    startup.fail(error);
    throw error;
  }
}

function startListeners(options: StartServerOptions): RunningServer {
  const env = options.env ?? options.settings?.env ?? process.env;
  const mode = options.mode ?? options.settings?.mode ?? hubModeOf(env);
  const databaseFile = options.db.db.name;
  // The task page and its project visibility check revisit the same encrypted
  // pages. Keep that working set on the serving connection only. SQLite grows
  // this cache on demand, without changing the file or backup connections.
  if (!options.db.db.memory) options.db.db.pragma("cache_size=-24576");
  const dataDir = options.settings?.dataDir ?? (databaseFile === ":memory:" ? null : dirname(databaseFile));
  const lanPort = options.lanPort ?? (dataDir === null ? DEFAULT_LAN_PORT : resolveLanPort(dataDir, env));
  let localServer: Bun.Server<unknown> | undefined;
  const cutDir = databaseFile === ":memory:" ? null : dataDir;
  const devices = new DeviceService(options.db, lanPort, {
    ...options.deviceDeps,
    backupReport: mode === "mac" && cutDir ? options.deviceDeps?.backupReport : undefined,
    driveInbox: mode === "mac" && cutDir ? options.deviceDeps?.driveInbox : undefined,
    watchWorker: mode === "mac" ? options.deviceDeps?.watchWorker ?? (dataDir ? installedWatchWorker(dataDir) : undefined) : undefined,
    segmentDelete: cutDir ? segmentCutKeys(options.db, cutDir, env) : undefined,
    // Mirror the deletion watermark next to the backups after each committed cut.
    // A failure stays pending and the next scheduled backup retries it.
    onCommitted: cutDir ? seq => {
      try {
        const key = readSecretFile(cutDir), target = cutLedgerTarget(cutDir, key);
        mirrorCutLedger(options.db.db, target?.path ?? null, key, target?.drive);
      }
      catch { /* retried after the next backup */ }
      options.deviceDeps?.onCommitted?.(seq);
    } : options.deviceDeps?.onCommitted,
    alwaysListen: mode === "server",
  });
  let mcp: McpAccess | undefined;
  const startLocal = (port: number) => {
    const local = Bun.serve({ hostname: "127.0.0.1", port, websocket: devices.events, fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/device" || path === "/v1/device/events" || path === "/v1/device/hello") {
        const host = request.headers.get("host");
        if (host !== `127.0.0.1:${server.port}` && host !== `localhost:${server.port}`) return new Response("Host 不被允许", { status: 421 });
        const routed = devices.route(request, server, true);
        if (routed !== null) return routed;
      }
      // 测试连接最长等 60 秒，超过 Bun 默认的 10 秒空闲超时。
      if (path === "/v1/settings/models/test") server.timeout(request, 75);
      // Sharing checks the route before and after starting the foreground proxy.
      if (path === "/v1/settings/mcp/sharing") server.timeout(request, 15);
      // 问问最多调用三次模型（改写、回答、补查后再回答）。
      if (path === "/v1/ask") server.timeout(request, 240);
      if (path.startsWith("/v1/settings/relay") || path.startsWith("/v1/settings/devices/")) server.timeout(request, 0);
      return handler(request);
    } });
    if (mode === "mac" && dataDir) mcp = new McpAccess(options.db, dataDir, options.token, { lanPort });
    const handler = createHandler({ ...options, mode, env, devices, port: local.port, mcp });
    return local;
  };

  if (mode === "server") {
    if (options.localStatusPort !== undefined) localServer = startLocal(options.localStatusPort);
    else createHandler({ ...options, mode, env, devices, deviceOnly: true });
    try { devices.start(); }
    catch (error) { void localServer?.stop(true); void devices.stop(true); throw error; }
    return {
      port: localServer?.port ?? null,
      lanPort: devices.lanPort,
      hostname: localServer?.hostname ?? "0.0.0.0",
      url: localServer?.url ?? null,
      mode,
      async stop(force?: boolean) { await Promise.all([localServer?.stop(force), devices.stop(force)]); },
    };
  }

  localServer = startLocal(options.port ?? DEFAULT_PORT);
  try { devices.start(); }
  catch (error) { void mcp?.stop(); void localServer.stop(true); void devices.stop(true); throw error; }
  return {
    port: localServer.port ?? (options.port ?? DEFAULT_PORT),
    lanPort: devices.lanPort,
    hostname: localServer.hostname ?? "127.0.0.1",
    url: localServer.url,
    mode,
    async stop(force?: boolean) { stopMedia(options.db); await Promise.all([mcp?.stop(), localServer?.stop(force), devices.stop(force)]); },
  };
}
