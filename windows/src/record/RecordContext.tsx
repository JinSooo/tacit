import { Fragment, useContext } from "react";
import { AGENT_SESSION_SOURCES } from "../../../packages/record/agent-tools";
import { api } from "../api";
import { chatName, chartSource } from "../day/model";
import { durationText } from "../ActivityRecords";
import type { HistoryRecord } from "../backendTypes";
import { useDeviceNames } from "../deviceNames";
import { formatBytes, type Lang } from "../i18n";
import { recordSourceApp, sourceLabel } from "../SourceIcons";
import { RecordLiveAccess } from "./RecordLiveActions";
import { recordWords as words } from "./words";

function displayValue(value: unknown, lang: Lang): string | undefined {
  if (Array.isArray(value)) return value.map(item => displayValue(item, lang)).filter(Boolean).join(lang === "zh" ? "、" : ", ") || undefined;
  if (typeof value === "boolean") return lang === "zh" ? (value ? "是" : "否") : (value ? "Yes" : "No");
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value || undefined : undefined;
}

function httpAddress(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch { /* A recorded address may be a partial or non-web address. */ }
}

export function RecordContext({ record, lang }: { record: HistoryRecord; lang: Lang }) {
  const t = words(lang);
  const own = useContext(RecordLiveAccess)?.device;
  const device = record.device !== own ? record.device : undefined;
  const { name: deviceName } = useDeviceNames(own && device ? [own, device] : [], lang, true);
  const text = (zh: string, en: string) => lang === "zh" ? zh : en;
  const context = record.context;
  const rows: { key: string; label: string; value: string }[] = [];
  function add(key: string, label: string, value?: string | null) {
    if (value) rows.push({ key, label, value });
  }

  const folder = text("目录", "Folder");
  const location = text("地点", "Location");
  const inChat = Boolean(chatName(record));
  if (!inChat && !AGENT_SESSION_SOURCES.has(record.source) && context?.app && context.app.toLowerCase() !== "unknown") {
    const app = sourceLabel(recordSourceApp(record), lang);
    if (app !== chartSource(record.source, lang)) add("app", t.app, app);
  }
  add("window", t.window, context?.window);
  add("url", text("网址", "URL"), context?.url);
  add("repo", text("仓库", "Repository"), context?.repo);
  if (context?.cwd !== context?.repo) add("cwd", folder, context?.cwd);
  if (!inChat) add("chat", text("会话", "Conversation"), context?.chat);
  add("place", location, context?.place);

  const extras = {
    added: text("新增行", "Lines added"), attendees: text("参会人", "Attendees"), author: text("作者", "Author"),
    calendar: text("日历", "Calendar"), deleted: text("删除行", "Lines deleted"), dir: folder,
    duration_ms: text("耗时", "Duration"), exit: text("退出码", "Exit code"), files: text("文件数", "File count"),
    from_url: text("下载来源", "Download source"), hash: text("提交", "Commit"), location,
    profile: text("浏览器配置", "Browser profile"), size: text("大小", "Size"),
  };
  for (const [key, label] of Object.entries(extras)) {
    let value = displayValue(context?.extra?.[key], lang);
    if (value === undefined) continue;
    if (key === "hash") value = value.slice(0, 10);
    if (key === "size" && Number.isInteger(Number(value)) && Number(value) >= 0) {
      if (Number(value) === 0) continue;
      value = formatBytes(Number(value), lang);
    }
    if (key === "duration_ms" && Number.isFinite(Number(value))) value = durationText(Number(value), lang);
    add(`extra.${key}`, label, value);
  }

  const methods = new Map([
    ["ax", text("读取窗口文字", "Window text")], ["ocr", text("截图识字", "Screen text")],
    ["db", text("读取数据库", "Database read")], ["api", text("系统接口", "System API")],
    ["file", text("读取文件", "File read")], ["hook", text("终端钩子", "Terminal hook")],
    ["asr", text("语音转文字", "Speech to text")], ["manual", text("手动补写", "Note")],
  ]);
  const method = record.capture?.method;
  const confidence = record.capture?.confidence;
  const percent = confidence === undefined ? undefined : Math.round(confidence * 100);
  add("capture", text("怎么记的", "Capture method"), [method && (methods.get(method) ?? method),
    percent !== undefined && text(`识别把握 ${percent}%`, `${percent}% recognition confidence`),
  ].filter(Boolean).join(text("，", ", ")));
  if (own && device) add("device", t.device, deviceName(device));
  const redactions = record.redactions ?? 0;
  if (redactions > 0) add("redactions", text("隐去的密钥", "Secrets hidden"), text(`${redactions} 处`, `${redactions} ${redactions === 1 ? "secret" : "secrets"}`));

  if (!rows.length) return null;
  return <details className="record-inspector-context" key={record.id}>
    <summary>{t.recordingContext}</summary>
    <dl>{rows.map(({ key, label, value }) => {
      const url = key === "url" ? httpAddress(value) : undefined;
      const path = ["repo", "cwd", "extra.dir"].includes(key);
      return <Fragment key={key}><dt>{label}</dt><dd>{url ? <a href={url} target="_blank" rel="noreferrer">{value}</a>
        : path ? <button type="button" className="link record-context-path" title={text("在文件资源管理器中显示", "Show in File Explorer")}
          onClick={() => void api.revealTaskPath(value).catch(() => false)}><code>{value}</code></button> : value}</dd></Fragment>;
    })}</dl>
  </details>;
}
