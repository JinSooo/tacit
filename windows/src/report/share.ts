import buttonSchema from "../../../packages/diagnostics/button-ids.json";
import type { Lang } from "../i18n";
import { reportWords } from "./words";

export const issueAddress = "https://github.com/JinSooo/tacit/issues/new";
export const urlLimit = 1800;
export const recentButtonLimit = 8;

export type DiagnosticButton =
  | "capture.pause" | "capture.resume" | "summary.run" | "recent_delete.open" | "recent_delete.confirm"
  | "segment.rewrite.open" | "segment.rewrite.confirm" | "segment.delete.open" | "segment.delete.confirm"
  | "retry" | "device.pair" | "device.disconnect" | "model.test" | "update.check"
  | "report.open" | "report.github" | "report.copy";

export type ReportCategory = "timeline_load" | "summary" | "recording_recovery";
export type Recovery = "recovered" | "unresolved" | "unknown";
export type SystemVersion = { platform: "Windows"; build: number };
export type ReportContext = { version?: string; system?: SystemVersion; buttons: string[]; incomplete: boolean };
export type Share = { title: string; body: string; text: string; url: string | null };

const buttonIDs = new Set(buttonSchema.oneOf.map(entry => entry.const));
const titles: Record<ReportCategory, [string, string]> = {
  timeline_load: ["时间线加载失败", "Timeline failed to load"],
  summary: ["整理失败", "Summary failed"],
  recording_recovery: ["录音没能转写", "Recording couldn’t be transcribed"],
};
const recoveries: Record<Recovery, [string, string]> = {
  recovered: ["已恢复", "Recovered"], unresolved: ["尚未恢复", "Unresolved"], unknown: ["未知", "Unknown"],
};

export function numericVersion(version: unknown) {
  return typeof version === "string" && /^[0-9]{1,5}(\.[0-9]{1,5}){0,3}(?![\s\S])/.test(version) ? version : undefined;
}

export function windowsVersion(system: SystemVersion | undefined) {
  return system?.platform === "Windows" && Number.isInteger(system.build) && system.build > 0 && system.build <= 999_999
    ? "Windows " + system.build : "Windows";
}

const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());

export function fitShare(title: string, essential: string[], details: string[], heading: string, steps: string[]): Share {
  function issue(body: string): Share {
    const url = issueAddress + "?title=" + encode(title) + "&body=" + encode(body);
    return { title, body, text: title + "\n\n" + body, url: url.length <= urlLimit ? url : null };
  }
  for (let count = steps.length; count >= 0; count--) {
    const section = count ? ["", heading, ...steps.slice(0, count)] : [];
    const share = issue([...essential, ...details, ...section].join("\n"));
    if (share.url) return share;
  }
  return issue(essential.join("\n"));
}

function clock(date: Date, zone?: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  return { day: [get("year"), get("month"), get("day")].join("-"), time: [get("hour"), get("minute")].join(":") };
}

export function makeShare(category: ReportCategory, context: ReportContext, from: Date, to: Date, recovery: Recovery, lang: Lang, zone?: string): Share {
  const { l } = reportWords(lang);
  const title = l(...(Object.hasOwn(titles, category) ? titles[category] : titles.timeline_load));
  const status = l(...(Object.hasOwn(recoveries, recovery) ? recoveries[recovery] : recoveries.unknown));
  const version = numericVersion(context.version) ?? l("未知", "Unknown");
  const system = windowsVersion(context.system);
  const start = clock(from, zone), end = clock(to, zone);
  const until = start.day === end.day ? end.time : end.day + " " + end.time;
  const essential = [l(`Tacit ${version}，${system}`, `Tacit ${version}, ${system}`), l(`恢复状态：${status}`, `Recovery: ${status}`)];
  const details = [
    l(`时间范围：${start.day} ${start.time} 至 ${until}`, `Time range: ${start.day} ${start.time} to ${until}`),
    context.incomplete ? l("证据缺口：本机仅有部分近期操作，原因待确认。", "Evidence gap: Some recent local actions are unavailable. Cause unknown.")
      : l("证据缺口：本机只确认了界面状态与近期操作，原因待确认。", "Evidence gap: Local UI state and recent actions only. Cause unknown."),
  ];
  const steps = context.buttons.filter(id => buttonIDs.has(id) && !id.startsWith("report.")).slice(0, recentButtonLimit).map(id => "- " + id);
  return fitShare(title, essential, details, l("近期按钮操作", "Recent button presses"), steps);
}
