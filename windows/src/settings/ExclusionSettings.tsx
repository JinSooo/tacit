import { computed, signal, View, type InputRef } from "nsh";
import { api } from "../api";
import { onMac } from "../bridge";
import { ready, status, t as l } from "../session";
import { Button, Choose, Field, Group, Hint, Row, Setting } from "../ui/Controls";
import { action, read } from "../useResource";
import type { ExclusionKind } from "./SourceTypes";

export function ExclusionSettings() {
  const site = signal(""),
    job = action();
  const resource = read(api.screenExclusions, { interval: 3000 });
  let input: InputRef | undefined;
  const active = () => (resource.error() ? null : resource.value()?.active);
  const device = () => status()?.sourceDevice;
  const history = read(() => api.recentScreenApps(device()!), {
    enabled: () => !onMac() && ready() && !!device(),
    key: () => device() ?? "",
  });
  const apps = computed(() =>
    [...new Set([...(resource.value()?.recentApps ?? []), ...(history.error() ? [] : (history.value() ?? []))])]
      .filter((app) => !active()?.some((rule) => rule.kind === "app" && rule.value === app))
      .slice(0, 24),
  );
  const error = (cause: unknown) =>
    cause === "invalid_site"
      ? l("请输入域名或有效的网页地址。", "Enter a domain or valid web address.")
      : cause === "invalid_app"
        ? l("无法识别这个应用。", "Couldn't identify this app.")
        : l("排除列表未能保存，请检查磁盘。", "Couldn't save exclusions. Check the disk.");

  async function save(kind: ExclusionKind, value: string, excluded: boolean) {
    if (!active()) return;
    const since = onMac() && !excluded
      ? active()?.find((rule) => rule.kind === kind && rule.value === value)?.since
      : undefined;
    await api.setScreenExclusion(kind, value, excluded, since);
    resource.reload();
    if (kind === "site" && excluded) site.set("");
    input?.focus();
  }
  function addSite() {
    if (site().trim()) void job.run(() => save("site", site(), true));
  }
  const recent = l("最近记录的应用", "Recently recorded apps");
  return (
    <Group
      title={l("在这台电脑上排除", "Exclude on this computer")}
      hint={l(
        "仅影响以后的屏幕和浏览记录，含子域名，保留旧记录和录音、微信、AI 会话等独立来源。",
        "Only future screen and browser activity is affected, including subdomains. Existing records remain. Audio, WeChat and AI sessions have separate controls.",
      )}
    >
      {active() === null ? (
        <Hint danger>
          {l(
            "排除列表无法读取，已暂停屏幕和网页记录。",
            "Screen and web recording is paused because exclusions couldn't be read.",
          )}
        </Hint>
      ) : null}
      <Each of={active() ?? []} key={(row) => row.kind + ":" + row.value}>
        {(rule) => (
          <Setting title={rule().label ?? rule().value}>
            <Button
              label={l("恢复记录", "Resume")}
              disabled={job.busy()}
              onPress={() => void job.run(() => save(rule().kind, rule().value, false))}
            />
          </Setting>
        )}
      </Each>
      {active() ? (
        <>
          <Row style={{ paddingVertical: 8 }}>
            <View style={{ flex: 1 }}>
              <Field
                id="excluded-site"
                label={l("域名或网址", "Domain or URL")}
                disabled={job.busy()}
                focus={(ref) => {
                  input = ref;
                }}
                value={site()}
                change={site.set}
                submit={addSite}
              />
            </View>
            <Button
              id="exclude-site"
              label={l("排除网站", "Exclude site")}
              disabled={job.busy() || !site().trim()}
              onPress={addSite}
            />
          </Row>
          <Row style={{ paddingVertical: 8 }}>
            {apps().length ? (
              <Choose
                id="exclude-recent"
                label={recent}
                value=""
                disabled={job.busy()}
                items={apps().map((value) => ({ value, title: value }))}
                change={(app) => void job.run(() => save("app", app, true))}
              />
            ) : null}
            <Button
              id="exclude-app"
              label={l("选择应用…", "Choose app…")}
              disabled={job.busy()}
              onPress={() =>
                void job.run(async () => {
                  const app = await api.pickExclusionApp();
                  if (app) await save("app", app, true);
                })
              }
            />
          </Row>
        </>
      ) : null}
      {job.error() ? <Hint danger>{error(job.error())}</Hint> : null}
    </Group>
  );
}
