import { useCallback } from "react";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { redactString } from "../../../packages/record/redaction";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { isModelErrorCode, modelErrorText } from "../modelStatus";
import { Actions, SettingsError } from "../settings/controls";
import { CopyButton } from "../ui/CopyButton";
import { Loading } from "../ui/States";
import { useResource } from "../useResource";
import { numericVersion, windowsVersion, type SystemVersion } from "./share";
import { reportWords } from "./words";
import { reloadReasons } from "./pageReloads";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const timestamp = (value: unknown) => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined;
const codes = new Set([
  "unknown", "running", "starting", "background_unavailable", "db_key_missing", "db_key_unreadable", "master_key_unreadable", "db_open_failed",
  "db_migration_failed", "port_in_use", "bundle_incomplete", "bun_too_old", "disk_full", "background_blocked", "service_unhealthy", "runtime_missing", "hub_missing", "setup_failed", "startup_timeout", "database", "dependencies",
  "started", "outbox_degraded", "outbox_dropped", "status_write_failed", "audio_worker_launch_failed", "audio_worker_exit",
  "wechat_forward_unavailable", "permission", "storage", "storage_busy", "invalid_input", "auth", "key_unbound", "quota", "bad_request",
  "budget", "config_error", "content_refused", "cli_missing", "cli_failed", "cli_not_logged_in", "cli_outdated", "cli_model_unavailable",
  "cli_network", "cli_runtime_missing", "network", "rate_limited", "timeout", "server_error", "schema_mismatch", "invalid_json", "usage_record_failed",
]);
function code(value: unknown) {
  if (typeof value !== "string") return undefined;
  const base = value.replace(/:[1-5][0-9]{2}$/, "");
  return codes.has(base) ? value : "unknown";
}
function diagnosticModelError(value: unknown, lang: Lang) {
  const { l } = reportWords(lang);
  const labels: Record<string, string> = {
    timeout: l("超时", "Timed out"),
    network: l("网络不可用", "Network unavailable"),
    rate_limited: l("请求太频繁", "Rate limited"),
    quota: l("额度用完", "Quota exhausted"),
    auth: l("密钥无效", "Invalid API key"),
    bad_request: l("请求被拒绝", "Request rejected"),
    server_error: l("服务出错", "Service error"),
    invalid_json: l("返回不是 JSON", "Response is not JSON"),
    schema_mismatch: l("返回格式不对", "Unexpected response format"),
    cli_missing: l("没找到命令行工具", "Command-line tool missing"),
    cli_failed: l("命令行调用失败", "Command failed"),
    usage_record_failed: l("用量记录失败", "Usage logging failed"),
    config_error: l("模型配置无效", "Invalid model settings"),
    unknown: l("未知错误", "Unknown error"),
    cli_not_logged_in: l("命令行工具未登录", "Command-line tool signed out"),
    cli_outdated: l("命令行工具版本不兼容", "Incompatible command-line tool version"),
    cli_model_unavailable: l("命令行模型不可用", "Command-line model unavailable"),
    cli_network: l("命令行工具连不上模型服务", "Command-line tool can't reach the model service"),
    cli_runtime_missing: l("找不到 Node.js", "Node.js missing"),
    key_unbound: modelErrorText("key_unbound", lang),
  };
  if (typeof value === "string" && isModelErrorCode(value)) {
    const category = value.split(":")[0];
    if (Object.hasOwn(labels, category)) return l(`${labels[category]}（${value}）`, `${labels[category]} (${value})`);
  }
  return labels.unknown;
}

const sourceIDs = new Set(["mac.screen", "mac.app", "mac.clipboard", "mac.file", "mac.calendar", "mac.shell", "mac.git", "mac.browser",
  "mac.audio", "windows.screen", "windows.browser", "windows.audio", "manual.note", "manual.correction", "manual.agent",
  "mac.wechat", "windows.wechat", "android.audio", "claude_desktop.session", ...AGENT_TOOLS.flatMap(tool => "source" in tool ? [tool.source] : [])]);

const eventLabel = (value: unknown) => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}(?![\s\S])/.test(value)
  && redactString(value).count === 0 ? value : undefined;
const reserved = new Set(["at", "code", "category", "component", "location", "step", "name", "times"]);
const privateField = /token|secret|key|password|authorization|credential|body|title|path|query|project|search/i;

export function foldedEvents(events: unknown[]) {
  const groups = new Map<string, { safe: Fields; at?: string; order: number; times: number }>();
  for (const [order, event] of events.entries()) {
    const entry = fields(event);
    const kind = eventLabel(entry.code) ?? eventLabel(entry.category);
    if (!kind) continue;
    const at = timestamp(entry.at);
    const safe: Fields = { code: kind };
    const component = eventLabel(entry.component) ?? eventLabel(entry.location) ?? eventLabel(entry.step);
    if (component) safe.component = component;
    const name = eventLabel(entry.name);
    if (name) safe.name = name;
    for (const [key, value] of Object.entries(entry)) {
      if (!reserved.has(key) && !privateField.test(key) && eventLabel(key)
        && (typeof value === "boolean" || typeof value === "number" && Number.isFinite(value))) safe[key] = value;
    }
    const identity = JSON.stringify(Object.fromEntries(Object.keys(safe).sort().map(key => [key, safe[key]])));
    const previous = groups.get(identity);
    const times = (previous?.times ?? 0) + (Number.isSafeInteger(entry.times) && Number(entry.times) > 0 ? Number(entry.times) : 1);
    const time = (value?: string) => value ? Date.parse(value) : -Infinity;
    groups.set(identity, previous && time(previous.at) > time(at) ? { ...previous, times } : { safe, at, order, times });
  }
  return [...groups.values()].sort((a, b) => (a.at ? Date.parse(a.at) : -Infinity) - (b.at ? Date.parse(b.at) : -Infinity) || a.order - b.order)
    .slice(-30).map(({ safe, at, times }) => JSON.stringify({ ...safe, at, times: times > 1 ? times : undefined }));
}

export function diagnosticSummary(local: Fields, service: unknown, events: unknown[], lang: Lang, now = new Date()) {
  const { l } = reportWords(lang);
  const version = numericVersion(local.version) ?? l("开发版", "dev");
  const build = numericVersion(local.build) ?? l("本地", "local");
  const arch = ["x86_64", "aarch64", "x86"].includes(String(local.architecture)) ? local.architecture : l("未知架构", "Unknown architecture");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const generated = now.toLocaleString(lang === "zh" ? "zh-CN" : "en-GB", { timeZone: zone, hour12: false });
  const reachable = service != null || local.background_service === "running";
  const lines = [
    l(`Tacit ${version}，构建 ${build}`, `Tacit ${version}, build ${build}`),
    windowsVersion(local.system as SystemVersion | undefined) + l(`，${arch}`, `, ${arch}`),
    l(`生成于 ${generated}（${zone}）`, `Generated at ${generated} (${zone})`),
    "",
    reachable ? l("后台服务可达", "Background service reachable") : l("后台服务不可达", "Background service unreachable"),
  ];
  function add(label: string, value: string | number | undefined) {
    if (value !== undefined) lines.push(label + "  " + value);
  }
  const status = fields(service), distill = fields(status.distill);
  const count = (label: string, value: unknown, zh: string, en: string) => {
    const n = number(value);
    if (n !== undefined) add(label, l(`${n} ${zh}`, en ? `${n} ${en}` : String(n)));
  };
  if (service) {
    count(l("运行时长", "Uptime"), fields(status.hub).uptime_s, "秒", "sec");
    count(l("记录库大小", "Database size"), fields(status.database).bytes, "字节", "B");
    let other = 0;
    const sources = fields(status.records).by_source;
    if (Array.isArray(sources)) for (const source of sources) {
      const row = fields(source), n = number(row.count);
      if (n === undefined) continue;
      const name = typeof row.source === "string" && sourceIDs.has(row.source) ? row.source : l(`其他来源 ${++other}`, `Other source ${other}`);
      const at = timestamp(row.last_received) ?? l("未提供", "Unavailable");
      add(name, l(`${n} 条，最近入库 ${at}`, `${n} ${n === 1 ? "record" : "records"}, last received ${at}`));
    }
    const health = fields(status.source_health);
    const ax = number(fields(health.wechat).ax), ocr = number(fields(health.wechat).ocr);
    if (Array.isArray(health.issues) && ax !== undefined && ocr !== undefined)
      add(l("最近 24 小时数据源", "Sources in the past 24 hours"), l(`问题 ${health.issues.length} 项，微信直接读取 ${ax} 条，截图认字 ${ocr} 条`,
        `${health.issues.length} alerts, ${ax} WeChat messages read directly, ${ocr} from screenshots`));
    add(l("整理最近响应", "Last response from summarizer"), timestamp(distill.heartbeat_at));
    add(l("最近一轮整理", "Last summary round"), timestamp(distill.last_round_at));
    if (distill.last_error && typeof distill.last_error === "object")
      add(l("最近模型错误", "Last model error"), diagnosticModelError(fields(distill.last_error).error, lang));
    const cooldown = fields(distill.cooldown), until = timestamp(cooldown.until);
    if (until) {
      const state = Date.parse(until) > +now ? l("暂停重试至", "Retries paused until") : l("暂停重试已结束于", "Retry pause ended at");
      const kind = diagnosticModelError(cooldown.kind, lang);
      add(l("模型重试", "Model retries"), l(`${state} ${until}（${kind}）`, `${state} ${until} (${kind})`));
    }
    count(l("今天模型调用", "Model calls today"), fields(fields(status.llm_today).total).calls, "次", "");
    count(l("今天模型调用失败", "Failed model calls today"), fields(fields(status.llm_today).total).failed, "次", "");
  } else if (reachable) lines.push(l("未能读取后台详细状态", "Couldn't read background service status"));
  const startup = code(local.startup_error) ?? (!reachable && local.background_service !== "starting" ? code(local.background_service) : undefined);
  add(l("启动错误类别", "Startup error category"), startup);
  const setup = fields(local.setup);
  const setupAt = timestamp(setup.at);
  if (setupAt && typeof setup.ok === "boolean") {
    lines.push("", l("后台准备", "Background service setup"));
    add(l("时间", "Time"), setupAt);
    add(l("Tacit 版本", "Tacit version"), numericVersion(setup.version));
    add(l("构建", "Build"), numericVersion(setup.build));
    add(l("结果", "Result"), setup.ok ? l("成功", "Succeeded") : l("失败", "Failed"));
    if (!setup.ok) add(l("准备失败类别", "Setup failure category"), code(setup.reason));
    if (Number.isSafeInteger(setup.exit_code)) add(l("退出码", "Exit code"), Number(setup.exit_code));
  }
  const recording = fields(local.recording);
  if (Object.keys(recording).length) {
    lines.push("", l("记录状态", "Recording status"));
    add(l("更新时间", "Updated at"), timestamp(recording.updated_at));
    for (const [key, label, unit] of [
      ["waiting", l("等待保存", "Waiting to be saved"), "条"],
      ["sent", l("本次已保存", "Saved this session"), "条"],
      ["rejected", l("拒收", "Rejected"), "条"],
      ["dropped", l("丢弃", "Discarded"), "条"],
      ["outbox_bytes", l("待发送文件大小", "Pending upload size"), "字节"],
      ["outbox_dropped", l("待发送记录丢弃", "Pending records discarded"), "条"],
    ]) count(label, recording[key], unit, key === "outbox_bytes" ? "B" : "");
    const saveErrors = {
      access_token_missing: l("未找到访问令牌", "Access token missing"),
      network: l("连不上后台服务", "Can't reach background service"),
      remote_credentials: l("后台连接凭据不可用，待发送记录已保留。", "Background service credentials are unavailable. Pending records are kept."),
      remote_network: l("远端后台暂不可用，待发送记录已保留。", "The remote background service is temporarily unavailable. Pending records are kept."),
      needs_direct: l("待发送队列中有记录需要直连上传。", "Some pending records need a direct connection to upload."),
      upload_rejected: l("后台服务拒绝请求", "Background service rejected the request"),
      upload_too_large: l("待发送记录超过上传大小限制。", "Pending records exceed the upload size limit."),
      incomplete_receipt: l("接收确认不完整", "Incomplete receipt confirmation"),
      outbox_degraded: l("待发送记录保存失败", "Couldn't save pending records"),
      outbox_quarantined: l(number(recording.outbox_quarantined) === undefined ? "损坏的待发送记录已隔离。" : `已隔离 ${recording.outbox_quarantined} 条损坏的待发送记录。`, "Damaged pending records were quarantined."),
      binding_corrupt: l("后台连接配置无法读取，待发送记录已保留。", "The background service connection settings couldn't be read. Pending records are kept."),
      unknown: l("未知错误", "Unknown error"),
    };
    if (typeof recording.save_error === "string") {
      const category = recording.save_error as keyof typeof saveErrors;
      add(l("保存错误类别", "Save error category"), Object.hasOwn(saveErrors, category) ? saveErrors[category] : saveErrors.unknown);
    }
    const transcription = fields(recording.transcription);
    count(l("等待转写", "Awaiting transcription"), transcription.pending, "段", "");
    count(l("转写失败", "Transcription failed"), transcription.failed, "段", "");
    if (typeof recording.outbox_degraded === "boolean")
      add(l("待发送记录仅在内存中重试", "Pending uploads retried from memory"), recording.outbox_degraded ? l("是", "Yes") : l("否", "No"));
  }
  const reloads = fields(local.page_reloads), since = timestamp(reloads.since);
  if (since) {
    const entries = fields(reloads.entries);
    const counts: string[] = [];
    for (const reason of reloadReasons) {
      const entry = fields(entries[reason]), last = timestamp(entry.last);
      const total = number(entry.total), peak = number(entry.peak);
      if (!last || !total || !peak || !Number.isSafeInteger(total) || !Number.isSafeInteger(peak) || peak > total) continue;
      counts.push(l(`${reason}  ${total} 次，最多一分钟 ${peak} 次，最近 ${last}`,
        `${reason}  ${total} times, at most ${peak} in a minute, last ${last}`));
    }
    if (counts.length) lines.push("", l(`主窗口重读（本次运行，自 ${since}）`, `Main window reloads (this run, since ${since})`), ...counts);
  }
  const logs = Array.isArray(local.logs) ? local.logs : [];
  if (logs.length) {
    lines.push("", l("日志文件", "Log files"));
    let other = 0;
    for (const entry of logs) {
      const row = fields(entry), bytes = number(row.bytes), at = timestamp(row.modified_at);
      if (bytes === undefined || !at) continue;
      const label = typeof row.name === "string" && ["hub.log", "collector.log", "distill.log", "setup.log"].includes(row.name)
        ? row.name : l(`其他日志 ${++other}`, `Other log ${other}`);
      add(label, l(`${bytes} 字节，修改于 ${at}`, `${bytes} B, modified ${at}`));
    }
  }
  const recent = foldedEvents(events);
  if (recent.length) lines.push("", l("近期日志事件", "Recent log events"), ...recent);
  return lines.join("\n");
}

export function DiagnosticsPreview({ lang, ready, close }: { lang: Lang; ready: boolean; close: () => void }) {
  const t = reportWords(lang);
  const load = useCallback(async () => {
    const [local, service] = await Promise.all([
      api.diagnostics(), ready ? api.serviceStatus().catch(() => null) : null,
    ]);
    return diagnosticSummary(local, service, Array.isArray(local.recent_events) ? local.recent_events : [], lang);
  }, [lang, ready]);
  const { data, error } = useResource("diagnostics", load);
  return <ConfirmDialog title={t.diagnostics} close={close}>
    <div className="diagnostic-report">
      {data ? <pre className="diagnostic-report-body" aria-label={t.diagnosticsPreview} tabIndex={0}>{data}</pre>
        : error ? <SettingsError lang={lang} /> : <Loading lang={lang} label={t.loadingDiagnostics} />}
      <Actions lang={lang}>{(run, busy) => <div className="dialog-actions">
        <button type="button" className="button dialog-aside" disabled={busy} onClick={() => void run(api.logs)}>{t.openLogs}</button>
        <button type="button" className="button" onClick={close}>{t.close}</button>
        {data ? <CopyButton lang={lang} text={data} className="button primary" /> : <button type="button" className="button primary" disabled>{t.copy}</button>}
      </div>}</Actions>
    </div>
  </ConfirmDialog>;
}
