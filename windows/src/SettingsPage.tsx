import { useState } from "react";
import { api } from "./api";
import type { StatusSnapshot } from "./backendTypes";
import { DelayedMessage } from "./DelayedMessage";
import { stringsFor, type Lang } from "./i18n";
import { dateTime, Actions, CopyButton, Row, Section, SettingsError, Switch } from "./SettingsControls";
import { Sources } from "./SettingsSources";
import { SettingsMaintenance } from "./SettingsMaintenance";
import { SettingsModels } from "./SettingsModels";
import { SettingsRemoteBackend } from "./SettingsRemoteBackend";
import { SettingsRelay } from "./SettingsRelay";
import { SettingsDevices } from "./SettingsDevices";
import type { LanguagePreference, LocalSettings, OpenAuditTarget, UpdateCheck } from "./settingsTypes";
import { settingsWords } from "./words";
import { useResource } from "./useResource";

type Panel = "general" | "sources" | "models" | "agents" | "privacy" | "maintenance" | "background";
const panels: Panel[] = ["general", "sources", "models", "agents", "privacy", "maintenance", "background"];

export function SettingsPage({ snapshot, lang, local, preference, setPreference, update, initialPanel, openAuditTarget }: {
  snapshot?: StatusSnapshot; lang: Lang; local?: LocalSettings; preference: LanguagePreference;
  setPreference: (language: LanguagePreference) => Promise<void>; update: (snapshot: StatusSnapshot) => void;
  initialPanel: Panel; openAuditTarget: OpenAuditTarget;
}) {
  const t = settingsWords(lang);
  const [panel, setPanel] = useState(initialPanel);
  const ready = snapshot?.hub.state === "running";
  return <div className="settings-page">
    <h1>{t.title}</h1>
    <nav className="settings-nav" aria-label={t.title}>
      {panels.map(key => <button type="button" key={key} aria-current={panel === key ? "page" : undefined} onClick={() => setPanel(key)}>{t[key]}</button>)}
    </nav>
    <div key={panel}>
      {panel === "general" && <General lang={lang} local={local} preference={preference} setPreference={setPreference} />}
      {panel === "sources" && <Sources lang={lang} snapshot={snapshot} update={update} />}
      {panel === "models" && <SettingsModels lang={lang} ready={ready} />}
      {panel === "agents" && <Agents lang={lang} ready={ready} snapshot={snapshot} />}
      {panel === "privacy" && <Actions lang={lang}>{(run, busy) => <Section>
        <Row title={t.pause}><Switch label={t.pause} checked={snapshot?.paused ?? false} disabled={busy || !snapshot}
          change={() => void run(async () => update(await api.pause()))} /></Row>
      </Section>}</Actions>}
      {panel === "maintenance" && <SettingsMaintenance lang={lang} snapshot={snapshot} update={update} openAuditTarget={openAuditTarget} />}
      {panel === "background" && <Background lang={lang} local={local} snapshot={snapshot} update={update} openModels={() => setPanel("models")} />}
    </div>
  </div>;
}

function General({ lang, local, preference, setPreference }: {
  lang: Lang; local?: LocalSettings; preference: LanguagePreference;
  setPreference: (preference: LanguagePreference) => Promise<void>;
}) {
  const t = settingsWords(lang);
  const autostart = useResource("autostart", api.autostart);
  const [enabled, setEnabled] = useState<boolean>();
  const [checking, setChecking] = useState(false);
  const probe = useResource("updater", api.checkUpdate);
  const [result, setResult] = useState<UpdateCheck>();
  const updater = result ?? probe.data;
  const updateMessage = result?.status === "available" ? t.l("可以更新到 ", "Update available: ") + (result.version ?? "")
    : result?.status === "current" ? t.currentUpdate : result?.status === "unreachable" ? t.noUpdateConnection : undefined;
  const launchesOnLogin = enabled ?? autostart.data;
  return <Actions lang={lang}>{(run, busy) => <Section>
    <Row title={t.language}><select aria-label={t.language} value={preference} disabled={busy || !local}
      onChange={event => void run(() => setPreference(event.target.value as LanguagePreference))}>
      <option value="auto">{t.systemLanguage}</option><option value="zh">中文</option><option value="en">English</option>
    </select></Row>
    <Row title={t.autoStart} detail={autostart.error ? t.failed : undefined}>
      <Switch label={t.autoStart} checked={launchesOnLogin ?? false} disabled={busy || launchesOnLogin === undefined}
        change={() => void run(async () => { await api.setAutostart(!launchesOnLogin); setEnabled(!launchesOnLogin); })} />
    </Row>
    <Row title={t.version} detail={updateMessage ? <span role="status">{updateMessage}</span> : undefined}>
      {local?.version && <span className="mono-numbers">{local.version}</span>}
      {updater && updater.status !== "not_configured" && <button type="button" className="text-button" disabled={checking} onClick={async () => {
        setChecking(true);
        try { setResult(await api.checkUpdate()); }
        finally { setChecking(false); }
      }}>{checking ? t.working : t.checkUpdate}</button>}
    </Row>
  </Section>}</Actions>;
}

function Agents({ lang, ready, snapshot }: { lang: Lang; ready: boolean; snapshot?: StatusSnapshot }) {
  const t = settingsWords(lang);
  const { data, error } = useResource("agent-settings", api.agentSettings, 15_000, ready);
  const [changed, setChanged] = useState<{ base: typeof data; tools: Awaited<ReturnType<typeof api.setAgent>>["tools"] }>();
  const tools = ((changed && changed.base === data ? changed.tools : data?.tools) ?? []).filter(tool => ["claude-code", "codex", "claude-desktop"].includes(tool.id));
  const [undo, setUndo] = useState<{ id: string; connected: boolean }>();
  if (!ready || !data) return !ready ? <p className="settings-message attention">{t.unavailable}</p> : error ? <SettingsError lang={lang} /> : <DelayedMessage text={t.loading} />;
  const mcpConfig = JSON.stringify({ mcpServers: { tacit: data.other_mcp } }, null, 2);
  const restartDesktop = undo?.id === "claude-desktop";
  const remoteWithoutDirect = snapshot?.remote?.mode === "remote" && snapshot.remote.channel?.kind !== "direct";
  return <Actions lang={lang}>{(run, busy) => <>
    {remoteWithoutDirect && (
      <p className="settings-message muted">
        {t.l(
          "当前通过中转信箱连接远端后台，AI 工具需要与远端后台直连（局域网或 Tailscale）才能查询上下文。",
          "Currently connected to the remote backend through relay. AI tools need a direct connection (LAN or Tailscale) to query context.",
        )}
      </p>
    )}
    <Section footer={undo && <button type="button" className="text-button" disabled={busy} onClick={() => void run(async () => {
      setChanged({ base: data, tools: (await api.setAgent(undo.id, undo.connected)).tools });
      setUndo(undefined);
    })}>{t.undo}</button>}>
      {tools.map(tool => <Row key={tool.id} title={tool.label} detail={restartDesktop && tool.id === "claude-desktop"
        ? t.l("完全退出并重新打开 Claude Desktop 后生效。", "Quit and reopen Claude Desktop to apply the change.")
        : !tool.installed && !tool.connected ? t.l("这台电脑上没找到", "Not found on this computer") : undefined}>
        <button type="button" className="text-button" disabled={busy || (!tool.connected && !tool.installed)}
          onClick={() => void run(async () => {
            const result = await api.setAgent(tool.id, !tool.connected);
            setChanged({ base: data, tools: result.tools });
            setUndo({ id: tool.id, connected: tool.connected });
          })}>{tool.connected ? t.l("断开", "Disconnect") : t.l("连接", "Connect")}</button>
      </Row>)}
    </Section>
    <Section title={t.l("其他 AI 工具", "Other AI tools")}>
      <Row title={t.l("MCP 配置", "MCP configuration")}><CopyButton lang={lang} value={mcpConfig} /></Row>
      <pre className="settings-code">{mcpConfig}</pre>
    </Section>
  </>}</Actions>;
}

function Background({ lang, snapshot, local, update, openModels }: {
  lang: Lang; snapshot?: StatusSnapshot; local?: LocalSettings;
  update: (snapshot: StatusSnapshot) => void; openModels: () => void;
}) {
  const t = settingsWords(lang);
  const s = stringsFor(lang);
  const ready = snapshot?.hub.state === "running";
  const remote = snapshot?.remote;
  const isRemote = remote?.mode === "remote";
  const revision = remote?.generation ?? 0;
  const { data, error } = useResource("background:" + revision, api.serviceStatus, 15_000, ready);
  const failed = snapshot?.hub.state === "failed";
  const port = data?.listen?.port ?? local?.port;
  const refreshStatus = async () => {
    try { update(await api.status()); } catch { /* status poller will recover */ }
  };
  return <Actions lang={lang}>{(run, busy) => <>
    <SettingsRemoteBackend lang={lang} remote={remote} onChanged={refreshStatus} openModels={openModels}>
      <Row title={t.background} detail={failed ? <span className="attention">{snapshot.hub.state === "failed" && snapshot.hub.message}</span> : ready ? undefined : s.starting}>
        {ready && !isRemote && <button type="button" className="text-button" disabled={busy} onClick={() => void run(api.openStatus)}>{t.l("打开网页版", "Open web view")}</button>}
        {failed && <button type="button" className="text-button" disabled={busy} onClick={() => void run(api.logs)}>{t.openLogs}</button>}
      </Row>
      <Row title={t.l("地址", "Address")}><code>{data?.listen?.host ?? "127.0.0.1"}</code></Row>
      {port && <Row title={t.l("端口", "Port")}><code>{port}</code></Row>}
      {ready && <Row title={t.l("详细状态", "Details")} detail={error ? t.unavailable : undefined}>
        {data && <dl className="settings-status">
          {data.hub?.started_at && <><dt>{t.l("启动时间", "Started")}</dt><dd>{dateTime(data.hub.started_at, lang)}</dd></>}
          {!!data.records?.total && <><dt>{t.l("已保存记录", "Saved records")}</dt><dd>{data.records.total.toLocaleString()}</dd></>}
          {!!data.database?.bytes && <><dt>{t.l("记录库大小", "Database size")}</dt><dd>{(data.database.bytes / 1_048_576).toLocaleString(undefined, { maximumFractionDigits: 2 })} MB</dd></>}
          {data.llm_today && (data.llm_today.used_tokens > 0 || data.llm_today.token_limit !== null) && <>
            <dt>{t.l("今日模型用量", "Model usage today")}</dt>
            <dd>{data.llm_today.used_tokens.toLocaleString()}{data.llm_today.token_limit !== null ? " / " + data.llm_today.token_limit.toLocaleString() : ""} tokens</dd>
          </>}
        </dl>}
      </Row>}
    </SettingsRemoteBackend>
    <SettingsRelay lang={lang} ready={ready && !remote?.frozen} revision={revision} />
    <SettingsDevices lang={lang} ready={ready && !remote?.frozen} revision={revision} />
  </>}</Actions>;
}
