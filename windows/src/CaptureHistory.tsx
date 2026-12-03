import { stringsFor, type Lang } from "./i18n";
import { settingsWords } from "./words";

interface Reading {
  trace_id: string; device: string; at_ms: number; target: string; source_ref?: string;
  control: string; value: string; uncertain: boolean;
}
export interface CaptureReadings { before: Reading[]; during: Reading[] }

export function CaptureHistory({ history, lang, expanded }: { history: CaptureReadings; lang: Lang; expanded: boolean }) {
  const { l } = settingsWords(lang);
  const s = stringsFor(lang);
  const targets: Record<string,string> = { collector:l("采集","Capture"), screen:s.screen, ocr:s.screenText,
    audio:s.audio, wechat:s.wechat, "agent-sessions":s.aiSessions, browser:s.browser, extension:l("扩展数据源","Extension") };
  const values: Record<string,string> = {
    paused:l("已暂停","Paused"), resumed:l("未暂停","Not paused"), enabled:l("已开启","Enabled"), disabled:l("已关闭","Disabled"),
    granted:l("已授权","Permission granted"), denied:l("未获授权","Permission denied"),
    undetermined:l("尚未决定授权","Permission undecided"), not_required:l("无需授权","No permission required"), unknown:l("状态未知","Unknown state"),
  };
  const time = new Intl.DateTimeFormat(lang, {dateStyle:"medium", timeStyle:"medium"});
  function rows(readings: Reading[]) {
    return <ul>{readings.map(item => <li key={item.trace_id}>
      <time dateTime={new Date(item.at_ms).toISOString()}>{time.format(item.at_ms)}</time>
      {" · "}{item.device} · {targets[item.target]}{item.source_ref && ` ${item.source_ref.slice(0,8)}`} · {item.control === "permission" && item.value === "unknown"
        ? l("权限未知","Permission unknown") : values[item.value]}
      {item.uncertain && <span className="attention"> · {l("证据不完整","Incomplete evidence")}</span>}
    </li>)}</ul>;
  }
  return <details open={expanded}><summary>{l("采集状态","Capture state")}</summary>
    <div className="settings-preview">
      <strong>{l("开始前最后一次观测","Last observed before the range")}</strong>
      {history.before.length ? rows(history.before) : <p>{l("没有更早的状态记录。","No earlier state was observed.")}</p>}
      <strong>{l("时段内观测","Observed in the range")}</strong>
      {history.during.length ? rows(history.during) : <p>{l("这个时段没有新的观测，期间是否发生变化仍然未知。","There are no new observations in this range. Changes during it are unknown.")}</p>}
    </div>
  </details>;
}
