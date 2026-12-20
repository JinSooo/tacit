import { useCallback, useRef, useState } from "react";
import { api } from "../api";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { Actions, Message, Row, Section } from "./controls";
import { useSettings } from "./pages";
import type { ExclusionKind } from "./SourceTypes";

export function ExclusionSettings() {
  const { lang, ready, snapshot } = useSettings();
  const { l } = settingsWords(lang);
  const [site, setSite] = useState("");
  const [revision, refresh] = useState(0);
  const resource = useResource("screen-exclusions", api.screenExclusions, 3_000, true, revision);
  const input = useRef<HTMLInputElement>(null);
  const active = resource.error ? null : resource.data?.active;
  const device = snapshot?.sourceDevice;
  const loadApps = useCallback(() => api.recentScreenApps(device!), [device]);
  const history = useResource(`recent-screen-apps:${device}`, loadApps, 0, ready && Boolean(device));
  const apps = [...new Set([...(resource.data?.recentApps ?? []), ...(history.error ? [] : history.data ?? [])])]
    .filter(app => !active?.some(rule => rule.kind === "app" && rule.value === app)).slice(0, 24);
  const error = (cause: unknown) => cause === "invalid_site" ? l("请输入域名或有效的网页地址。", "Enter a domain or valid web address.")
    : cause === "invalid_app" ? l("无法识别这个应用。", "Couldn't identify this app.")
    : l("排除列表未能保存，请检查磁盘。", "Couldn't save exclusions. Check the disk.");
  async function save(kind: ExclusionKind, value: string, excluded: boolean) {
    await api.setScreenExclusion(kind, value, excluded);
    refresh(n => n + 1);
  }
  const title = l("在这台电脑上排除", "Exclude on this computer");
  const domain = l("域名或网址", "Domain or URL");
  return <Actions lang={lang} errorText={error}>{(run, busy) =>
    <Section title={title} footer={l(
      "仅影响以后的屏幕和浏览记录，含子域名，保留旧记录和录音、微信、AI 会话等独立来源。",
      "Only future screen and browser activity is affected, including subdomains. Existing records remain. Audio, WeChat and AI sessions have separate controls."
    )}>
      {active === null && <Message attention>{l("排除列表无法读取，已暂停屏幕和网页记录。", "Screen and web recording is paused because exclusions couldn't be read.")}</Message>}
      {active?.map(rule => <Row key={`${rule.kind}:${rule.value}`} title={<span className="exclusion-value">{rule.value}</span>}>
        <button type="button" className="button" disabled={busy}
          aria-label={l(`恢复记录 ${rule.value}`, `Resume recording ${rule.value}`)}
          onClick={() => void run(async () => { await save(rule.kind, rule.value, false); input.current?.focus(); })}>{l("恢复记录", "Resume")}</button>
      </Row>)}
      {active && <div className="exclusion-controls">
        <form className="exclusion-line" onSubmit={event => {
          event.preventDefault();
          if (!site.trim() || busy) return;
          void run(async () => { await save("site", site, true); setSite(""); });
        }}>
          <input ref={input} aria-label={domain} placeholder={domain} value={site} onInput={event => setSite(event.currentTarget.value)} />
          <button className="button" type="submit" disabled={busy || !site.trim()}>{l("排除网站", "Exclude site")}</button>
        </form>
        <div className="exclusion-line">
          {apps.length > 0 && <select className="value-select" value="" disabled={busy} aria-label={l("最近记录的应用", "Recently recorded apps")}
            onChange={event => {
              const app = event.target.value;
              void run(async () => { await save("app", app, true); input.current?.focus(); });
            }}>
            <option value="">{l("最近记录的应用", "Recently recorded apps")}</option>
            {apps.map(app => <option key={app} value={app}>{app}</option>)}
          </select>}
          <button type="button" className="button" disabled={busy} onClick={() => void run(async () => {
            const app = await api.pickExclusionApp();
            if (app) await save("app", app, true);
          })}>{l("选择应用…", "Choose app…")}</button>
        </div>
      </div>}
    </Section>
  }</Actions>;
}
