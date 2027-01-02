import { signal } from "nsh";
import { api } from "../api";
import type { Lang } from "../i18n";
import { canEdit, generation, lang as language, ready, remote, t as l } from "../session";
import type { ModelUsage, TimelineSettings } from "../settingsTypes";
import { Button, Choose, Failure, Field, Group, Hint, Label, Loading, Row, Setting, Space } from "../ui/Controls";
import { action, read } from "../useResource";
import { settingsWords } from "../words";
import { Link } from "./controls";
import { ManagementNotice } from "./ManagementNotice";
import { modelWords } from "./ModelWords";

const count = (n: number, lang: Lang) => n.toLocaleString(lang === "zh" ? "zh-CN" : "en", { maximumFractionDigits: 0 });
const units = (n: number) => (n / 10_000).toLocaleString("zh-CN", { maximumFractionDigits: n >= 100_000 ? 0 : 1 });

export function ScheduleLink(p: { usage?: ModelUsage }) {
  const lang = language();
  function usageValue() {
    const today = p.usage?.today_tokens ?? 0;
    return today <= 0
      ? undefined
      : lang === "zh"
        ? `今天已用 ${today < 10000 ? count(today, lang) : units(today) + " 万"} token`
        : `${count(today, lang)} tokens today`;
  }
  return <Link to={{ page: "schedule" }} icon="clock" title={modelWords(lang).schedule} value={usageValue()} />;
}

export function Schedule() {
  const lang = language(),
    t = settingsWords(lang),
    w = modelWords(lang),
    job = action(),
    error = signal("");
  const limit = signal<string | null>();
  const resource = read(api.generalSettings, { enabled: canEdit, interval: 30000, key: () => String(generation()) });
  const data = resource.value;
  const savedLimit = () => (data()?.daily_token_limit == null ? null : String(data()!.daily_token_limit! / 10000));
  const input = () => (limit() === undefined ? savedLimit() : limit());
  const usage = () => data()?.model_usage;
  const usageValue = (n: number) =>
    lang === "zh" && n >= 10000 ? units(n) + " 万 token" : count(n, lang) + l(" token", " tokens");
  function save(values: Partial<TimelineSettings>) {
    if (!canEdit() || !data()) return;
    error.set("");
    void job.run(
      () => api.saveGeneral(values),
      (updated) => {
        data.set(updated);
        if ("daily_token_limit" in values) limit.set(undefined);
        resource.reload();
      },
    );
  }
  function edit(value: string | null | undefined) {
    error.set("");
    job.clear();
    limit.set(value);
  }
  function saveLimit() {
    if (input() === savedLimit()) return;
    const range = data()?.ranges.daily_token_limit,
      text = input()?.trim();
    const tokens = text && /^\d+(?:\.\d{1,4})?$/.test(text) ? Math.round(Number(text) * 10000) : 0;
    if (input() !== null && (!range || tokens < range[0] || tokens > range[1]))
      error.set(
        l("用量上限请填大于 0 的数字，最多四位小数。", "Enter a limit greater than 0 with up to four decimal places."),
      );
    else save({ daily_token_limit: input() === null ? null : tokens });
  }
  return (
    <>
      {!ready() ? (
        <Hint danger>{t.unavailable}</Hint>
      ) : !canEdit() ? (
        <ManagementNotice />
      ) : !data() ? (
        resource.error() ? (
          <Failure error={resource.error()} retry={resource.reload} />
        ) : (
          <Loading />
        )
      ) : (
        <>
          <Group rows title={l("整理", "Summaries")}>
            <Setting
              title={l("整理时间线", "Summarize timeline")}
              detail={l(
                "晚些整理更省用量。草稿仍会实时显示。",
                "Later summaries use fewer tokens. Drafts still appear right away.",
              )}
            >
              <Choose
                label={l("整理时间线", "Summarize timeline")}
                id="polish"
                value={data()!.timeline_polish}
                disabled={job.busy()}
                change={(v) => save({ timeline_polish: v as TimelineSettings["timeline_polish"] })}
                items={[
                  { value: "after_segment", title: l("每段结束后", "After each activity") },
                  { value: "hourly", title: l("每小时", "Hourly") },
                  { value: "nightly", title: l("只在晚上", "Only at night") },
                ]}
              />
            </Setting>
            <Setting title={l("每天用量上限", "Daily token limit")}>
              <Choose
                label={l("每天用量上限", "Daily token limit")}
                id="usage-limit"
                value={input() === null ? "unlimited" : "custom"}
                disabled={job.busy()}
                change={(v) => edit(v === "unlimited" ? null : (savedLimit() ?? ""))}
                items={[
                  { value: "unlimited", title: l("不限", "Unlimited") },
                  { value: "custom", title: l("自定义", "Custom") },
                ]}
              />
            </Setting>
            <If when={input() !== null}>
              <Setting
                title={l("每天最多", "Daily maximum")}
                detail={l(
                  "达到后当天暂停整理，明天 0 点恢复，草稿照常出现。",
                  "Summaries pause at the limit and resume at midnight, while drafts keep appearing.",
                )}
              >
                <Field
                  id="limit"
                  label={l("每天最多", "Daily maximum")}
                  width={130}
                  value={input() ?? ""}
                  disabled={job.busy()}
                  change={edit}
                  submit={saveLimit}
                  placeholder={l("例如 50", "For example, 50")}
                />
                <Hint>{l("万 token", "× 10,000 tokens")}</Hint>
              </Setting>
            </If>
            {input() !== savedLimit() ? (
              <Row style={{ paddingVertical: 10 }}>
                <Space />
                <Button label={w.revert} disabled={job.busy()} onPress={() => edit(undefined)} />
                <Button
                  label={job.busy() ? l("正在保存…", "Saving…") : t.save}
                  id="save-limit"
                  kind="primary"
                  disabled={job.busy()}
                  onPress={saveLimit}
                />
              </Row>
            ) : null}
            {error() || job.error() ? <Hint danger>{error() || t.failed}</Hint> : null}
          </Group>
          {usage() &&
          usage()!.days_with_usage > 0 &&
          usage()?.average_daily_tokens != null &&
          usage()?.average_daily_timeline_tokens != null ? (
            <Group rows>
              <Setting title={l("今天已用", "Today")}>
                <Label>{usageValue(usage()!.today_tokens)}</Label>
              </Setting>
              <Setting title={l("近 7 天日均", "7-day average")}>
                <Label>{usageValue(usage()!.average_daily_tokens!)}</Label>
              </Setting>
              <Setting title={l("其中时间线日均", "Timeline, daily avg.")}>
                <Label>{usageValue(usage()!.average_daily_timeline_tokens!)}</Label>
              </Setting>
            </Group>
          ) : null}
          {!remote() ? (
            <Row>
              <Button
                kind="link"
                label={l("查看详细用量", "View usage details")}
                onPress={() => void job.run(() => api.openStatus("usage"))}
              />
            </Row>
          ) : null}
        </>
      )}
    </>
  );
}
