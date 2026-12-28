import { TimerIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { api } from "../api";
import { Loading } from "../ui/States";
import type { Lang } from "../i18n";
import type { GeneralSettings, ModelUsage, TimelineSettings } from "../settingsTypes";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { LinkRow, Row, Section, Select, SettingsError } from "./controls";
import { ManagementNotice } from "./Models";
import { modelWords } from "./ModelWords";
import { useSettings } from "./pages";

const count = (n: number, lang: Lang) => n.toLocaleString(lang === "zh" ? "zh-CN" : "en", { maximumFractionDigits: 0 });
const units = (n: number) => (n / 10_000).toLocaleString("zh-CN", { maximumFractionDigits: n >= 100_000 ? 0 : 1 });
export function ScheduleLink({ usage }: { usage?: ModelUsage }) {
  const { lang, open } = useSettings();
  const today = usage?.today_tokens ?? 0;
  const value = today <= 0 ? undefined : lang === "zh"
    ? `今天已用 ${today < 10_000 ? count(today, lang) : units(today) + " 万"} token` : `${count(today, lang)} tokens today`;
  return <LinkRow icon={<TimerIcon size={19} />} title={modelWords(lang).schedule} value={value} open={() => open({ page: "schedule" })} />;
}

export function Schedule() {
  const { lang, generation, ready, canManage, remote } = useSettings();
  const { l, ...t } = settingsWords(lang);
  const [revision, refresh] = useState(0);
  const [patch, setPatch] = useState<{ generation: number; base: GeneralSettings; saved: GeneralSettings }>();
  const [limit, setLimit] = useState<{ generation: number; value: string | null }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const resource = useResource(`schedule:${generation}`, api.generalSettings, 30_000, ready && canManage, revision);
  const data = patch?.generation === generation && patch.base === resource.data ? patch.saved : resource.data;
  if (!ready) return <SettingsError lang={lang} message={t.unavailable} />;
  if (!canManage) return <Section><ManagementNotice /></Section>;
  if (!data) return resource.error ? <SettingsError lang={lang} /> : <Loading lang={lang} />;
  const savedLimit = data.daily_token_limit === null ? null : String(data.daily_token_limit / 10_000);
  const input = limit?.generation === generation ? limit.value : savedLimit;
  const usage = data.model_usage;
  const usageValue = (n: number) => lang === "zh" && n >= 10_000 ? `${units(n)} 万` : count(n, lang);
  const summary = usage.days_with_usage > 0 && usage.average_daily_tokens != null && usage.average_daily_timeline_tokens != null
    ? <dl className="token-usage">
        <div><dt>{l("今天已用", "Today")}</dt><dd>{usageValue(usage.today_tokens)} {l("token", "tokens")}</dd></div>
        <div><dt>{l("近 7 天日均", "7-day average")}</dt><dd>{usageValue(usage.average_daily_tokens)} {l("token", "tokens")}</dd></div>
        <div><dt>{l("其中时间线日均", "Timeline, daily avg.")}</dt><dd>{usageValue(usage.average_daily_timeline_tokens)} {l("token", "tokens")}</dd></div>
      </dl>
    : undefined;
  async function save(values: Partial<TimelineSettings>) {
    const base = resource.data;
    if (!base) return;
    setBusy(true);
    setError("");
    try {
      const saved = await api.saveGeneral(values);
      setPatch({ generation, base, saved });
      if ("daily_token_limit" in values) setLimit(undefined);
      refresh(n => n + 1);
    } catch { setError(t.failed); }
    finally { setBusy(false); }
  }
  function saveLimit() {
    const range = data?.ranges.daily_token_limit;
    const text = input?.trim();
    const tokens = text && /^\d+(?:\.\d{1,4})?$/.test(text) ? Math.round(Number(text) * 10_000) : 0;
    if (input !== null && (!range || tokens < range[0] || tokens > range[1])) {
      setError(l("用量上限请填大于 0 的数字，最多四位小数。", "Enter a limit greater than 0 with up to four decimal places."));
    } else void save({ daily_token_limit: input === null ? null : tokens });
  }
  return <Section title={l("整理", "Summaries")} footer={(summary || !remote) && <div className="usage-footer">
    {summary}{!remote && <button type="button" className="link"
      onClick={() => void api.openStatus("usage").catch(() => setError(t.failed))}>{l("查看详细用量", "View usage details")}</button>}
  </div>}>
    <Row title={l("整理时间线", "Summarize timeline")}
      detail={l("晚些整理更省用量。草稿仍会实时显示。", "Later summaries use fewer tokens. Drafts still appear right away.")}>
      <Select label={l("整理时间线", "Summarize timeline")} disabled={busy} value={data.timeline_polish} change={timeline_polish => void save({ timeline_polish })}
        options={[{ value: "after_segment", label: l("每段结束后", "After each activity") }, { value: "hourly", label: l("每小时", "Hourly") }, { value: "nightly", label: l("只在晚上", "Only at night") }]} />
    </Row>
    <Row title={l("每天用量上限", "Daily token limit")}>
      <Select label={l("每天用量上限", "Daily token limit")} disabled={busy} value={input === null ? "unlimited" : "custom"}
        change={value => { setError(""); setLimit({ generation, value: value === "unlimited" ? null : savedLimit ?? "" }); }}
        options={[{ value: "unlimited", label: l("不限", "Unlimited") }, { value: "custom", label: l("自定义", "Custom") }]} />
    </Row>
    {input !== null && <Row title={l("每天最多", "Daily maximum")}
      detail={l("达到后当天暂停整理，明天 0 点恢复，草稿照常出现。", "Summaries pause at the limit and resume at midnight, while drafts keep appearing.")}>
      <input className="ai-limit" aria-label={l("每天最多", "Daily maximum")} value={input} disabled={busy} inputMode="decimal"
        placeholder={l("例如 50", "For example, 50")} onChange={event => setLimit({ generation, value: event.target.value })}
        onKeyDown={event => { if (event.key === "Enter" && input !== savedLimit) saveLimit(); }} />
      <span className="muted">{l("万 token", "× 10,000 tokens")}</span>
    </Row>}
    {input !== savedLimit && <Row title="">
      <button type="button" className="button" disabled={busy} onClick={() => { setLimit(undefined); setError(""); }}>{modelWords(lang).revert}</button>
      <button type="button" className="button primary" disabled={busy} onClick={saveLimit}>{busy ? l("正在保存…", "Saving…") : t.save}</button>
    </Row>}
    {error && <SettingsError lang={lang} message={error} />}
  </Section>;
}
