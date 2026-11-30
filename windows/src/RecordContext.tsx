import { Fragment } from "react";
import { durationText } from "./ActivityRecords";
import type { HistoryRecord } from "./backendTypes";
import type { Lang } from "./i18n";
import { sourceLabel } from "./SourceIcons";
import { words } from "./words";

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

function sizeText(bytes: number, lang: Lang) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;
  const index = Math.min(Math.floor(Math.log10(bytes) / 3), units.length - 1);
  return new Intl.NumberFormat(lang === "zh" ? "zh-CN" : "en", {
    style: "unit", unit: units[index], maximumFractionDigits: 1,
  }).format(bytes / 1_000 ** index);
}

export function RecordContext({ record, lang }: { record: HistoryRecord; lang: Lang }) {
  const t = words(lang);
  const text = (zh: string, en: string) => lang === "zh" ? zh : en;
  const context = record.context;
  const rows: { key: string; label: string; value: string }[] = [];
  function add(key: string, label: string, value?: string | null) {
    if (value) rows.push({ key, label, value });
  }

  const folder = text("文件夹", "Folder");
  const location = text("地点", "Location");
  add("app", t.app, context?.app?.toLowerCase().endsWith(".exe") ? sourceLabel({ source: "", app: context.app }, lang) : context?.app);
  add("window", t.window, context?.window);
  add("url", t.address, context?.url);
  add("repo", text("仓库", "Repository"), context?.repo);
  if (context?.cwd !== context?.repo) add("cwd", folder, context?.cwd);
  add("chat", text("会话", "Conversation"), context?.chat);
  add("place", location, context?.place);

  const extras = {
    added: text("新增行", "Lines added"), attendees: text("参与者", "Attendees"), author: text("作者", "Author"),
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
      value = sizeText(Number(value), lang);
    }
    if (key === "duration_ms" && Number.isFinite(Number(value))) value = durationText(Number(value), lang);
    add(`extra.${key}`, label, value);
  }

  const methods = new Map([
    ["ax", text("窗口文字", "Window text")], ["ocr", text("截图识字", "Screen text")],
    ["db", text("读取数据库", "Database read")], ["api", text("系统接口", "System API")],
    ["file", text("读取文件", "File read")], ["hook", text("终端钩子", "Terminal hook")],
    ["asr", text("录音转写", "Speech to text")], ["manual", text("手动补写", "Note")],
  ]);
  const method = record.capture?.method;
  const confidence = record.capture?.confidence;
  const percent = confidence === undefined ? undefined : Math.round(confidence * 100);
  add("capture", text("记录方式", "Capture method"), [method && (methods.get(method) ?? method),
    percent !== undefined && text(`识别把握 ${percent}%`, `${percent}% recognition confidence`),
  ].filter(Boolean).join(text("，", ", ")));
  add("device", t.device, record.device);
  const redactions = record.redactions ?? 0;
  if (redactions > 0) add("redactions", t.searchSecretsHidden, text(`${redactions} 处`, `${redactions} ${redactions === 1 ? "secret" : "secrets"}`));

  if (!rows.length) return null;
  return <section className="record-inspector-context">
    <h3>{t.context}</h3>
    <dl>{rows.map(({ key, label, value }) => {
      const url = key === "url" ? httpAddress(value) : undefined;
      const path = ["repo", "cwd", "extra.dir"].includes(key);
      return <Fragment key={key}><dt>{label}</dt><dd>{url ? <a href={url} target="_blank" rel="noreferrer">{value}</a>
        : path ? <code>{value}</code> : value}</dd></Fragment>;
    })}</dl>
  </section>;
}
