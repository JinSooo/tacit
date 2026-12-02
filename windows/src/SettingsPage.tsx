import { useState } from "react";
import { LinkSimpleIcon } from "@phosphor-icons/react";
import { AGENT_SESSIONS, AGENT_TOOLS } from "../../packages/record/agent-tools";
import { api } from "./api";
import type { StatusSnapshot } from "./backendTypes";
import { DelayedMessage } from "./DelayedMessage";
import { stringsFor, type Lang } from "./i18n";
import { dateTime, Actions, ConnectionDetails, CopyButton, Help, Row, Section, SettingsError } from "./SettingsControls";
import { Sources } from "./SettingsSources";
import { SettingsGeneral } from "./SettingsGeneral";
import { SettingsMaintenance } from "./SettingsMaintenance";
import { SettingsModels } from "./SettingsModels";
import { SettingsRemoteBackend } from "./SettingsRemoteBackend";
import { SettingsRelay } from "./SettingsRelay";
import { SettingsDevices } from "./SettingsDevices";
import type { LanguagePreference, LocalSettings, OpenAuditTarget } from "./settingsTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { settingsPanelTitle, type Panel } from "./SettingsLayout";
import { SettingsPrivacy } from "./SettingsPrivacy";
import { settingsWords } from "./words";
import { useResource } from "./useResource";

export function SettingsPage({ snapshot, lang, local, preference, setPreference, update, panel, select, viewerEpoch, openAuditTarget, onViewerCacheCleared }: {
  snapshot?: StatusSnapshot; lang: Lang; local?: LocalSettings; preference: LanguagePreference;
  setPreference: (language: LanguagePreference) => Promise<void>; update: (snapshot: StatusSnapshot) => void;
  panel: Panel; select: (panel: Panel) => void; viewerEpoch: number; openAuditTarget: OpenAuditTarget; onViewerCacheCleared: () => void;
}) {
  const ready = snapshot?.hub.state === "running";
  return <section className="reading-column settings-page" aria-label={settingsPanelTitle(panel, lang)}>
    {panel !== "sources" && <h1 className="settings-page-heading">{settingsPanelTitle(panel, lang)}</h1>}
    {panel === "general" && <SettingsGeneral lang={lang} local={local} preference={preference} setPreference={setPreference} />}
    {panel === "sources" && <Sources lang={lang} snapshot={snapshot} update={update} />}
    {panel === "models" && <SettingsModels lang={lang} ready={ready} />}
    {panel === "agents" && <Agents lang={lang} ready={ready} snapshot={snapshot} />}
    {panel === "privacy" && <SettingsPrivacy lang={lang} snapshot={snapshot}
      setPause={async action => update(await api.setRecordingPause(action))} />}
    {panel === "maintenance" && <SettingsMaintenance viewerEpoch={viewerEpoch} lang={lang} snapshot={snapshot} update={update} openAuditTarget={openAuditTarget} onViewerCacheCleared={onViewerCacheCleared} />}
    {panel === "background" && <Background lang={lang} local={local} snapshot={snapshot} update={update} openModels={() => select("models")} />}
  </section>;
}

function Agents({ lang, ready, snapshot }: { lang: Lang; ready: boolean; snapshot?: StatusSnapshot }) {
  const t = settingsWords(lang);
  const { data, error } = useResource("agent-settings", api.agentSettings, 15_000, ready);
  const [changed, setChanged] = useState<{ base: typeof data; tools: Awaited<ReturnType<typeof api.setAgent>>["tools"] }>();
  const automaticIds = ["claude-code", "codex", "claude-desktop"];
  const tools = ((changed && changed.base === data ? changed.tools : data?.tools) ?? []).filter(tool => automaticIds.includes(tool.id));
  const manualTools = AGENT_TOOLS.filter(tool => !automaticIds.includes(tool.id));
  const [undo, setUndo] = useState<{ id: string; connected: boolean }>();
  const [instructions, setInstructions] = useState(false);
  const mcpConfig = data && JSON.stringify({ mcpServers: { tacit: data.other_mcp } }, null, 2);
  const restartDesktop = undo?.id === "claude-desktop";
  const remoteWithoutDirect = snapshot?.remote?.mode === "remote" && snapshot.remote.channel?.kind !== "direct";
  const join = (names: string[]) => names.join(lang === "zh" ? "、" : ", ");
  const queryTitle = t.l("接入 AI 查询", "Connect AI tools for queries");
  return <Actions lang={lang}>{(run, busy) => <>
    <Section title={t.l(`记录会话（${AGENT_SESSIONS.length} 个）`, `Record sessions (${AGENT_SESSIONS.length})`)}>
      <div className="connection-guide agent-session-list">{join(AGENT_SESSIONS.map(tool => tool.label))}</div>
    </Section>
    {remoteWithoutDirect && (
      <p className="settings-message muted">
        {t.l(
          "当前通过中转信箱连接远端后台，AI 工具需要与远端后台直连（局域网或 Tailscale）才能查询上下文。",
          "Currently connected to the remote backend through relay. AI tools need a direct connection (LAN or Tailscale) to query context.",
        )}
      </p>
    )}
    <Section title={queryTitle} footer={undo && <button type="button" className="text-button" disabled={busy} onClick={() => void run(async () => {
      setChanged({ base: data, tools: (await api.setAgent(undo.id, undo.connected)).tools });
      setUndo(undefined);
    })}>{t.undo}</button>}>
      <Row title={<>{t.l("自动连接", "Connect automatically")} <Help lang={lang} label={queryTitle}>{t.l(
        "接入的 AI 工具可以查询历史记录，每次读取都记在运行记录里。",
        "Connected AI tools can search history. Each read appears in the Run log.",
      )}</Help></>} />
      {!ready ? <p className="settings-message attention">{t.unavailable}</p> : error ? <SettingsError lang={lang} /> : !data && <DelayedMessage text={t.loading} />}
      {tools.map(tool => <Row key={tool.id} title={tool.label} detail={restartDesktop && tool.id === "claude-desktop"
        ? t.l("完全退出并重新打开 Claude Desktop 后生效。", "Quit and reopen Claude Desktop to apply the change.")
        : !tool.installed && !tool.connected ? t.l("这台电脑上没找到", "Not found on this computer") : undefined}>
        {tool.connected && <span className="muted">{t.l("已连接", "Connected")}</span>}
        {(tool.connected || tool.installed) && <button type="button" className="text-button" disabled={busy}
          onClick={() => void run(async () => {
            const result = await api.setAgent(tool.id, !tool.connected);
            setChanged({ base: data, tools: result.tools });
            setUndo({ id: tool.id, connected: tool.connected });
          })}>{tool.connected ? t.l("断开", "Disconnect") : t.l("连接", "Connect")}</button>}
      </Row>)}
      {tools.length === 0 && <div className="connection-guide">{join(AGENT_TOOLS.filter(tool => automaticIds.includes(tool.id)).map(tool => tool.label))}</div>}
      <Row title={t.l("其他 AI 工具", "Other AI tools")} detail={join(manualTools.map(tool => tool.label))}>
        <button type="button" className="text-button" disabled={!mcpConfig} onClick={() => setInstructions(true)}>{t.l("接入方法", "How to connect")}</button>
      </Row>
    </Section>
    {instructions && mcpConfig && <ConfirmDialog title={t.l("接入其他 AI 工具", "Connect other AI tools")} close={() => setInstructions(false)}>
      <p>{t.l("将下面的 MCP 配置添加到你的 AI 工具。", "Add this MCP configuration to your AI tool.")}</p>
      <pre className="settings-code settings-preview">{mcpConfig}</pre>
      <div className="dialog-actions">
        <button type="button" className="text-button neutral" onClick={() => setInstructions(false)}>{t.close}</button>
        <CopyButton lang={lang} value={mcpConfig} />
      </div>
    </ConfirmDialog>}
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
    <SettingsDevices lang={lang} ready={ready && !remote?.frozen} revision={revision} />
    <Section title={t.l("跨网连接", "Connect across networks")}>
      <ConnectionDetails title={<><LinkSimpleIcon size={16} aria-hidden /> Tailscale</>} value={t.l("设置方法", "Setup guide")}>
        <div className="connection-guide">
          <p>{t.l(
            "在两台设备上打开 Tailscale，加入同一网络并允许互访。电脑在线时，可以用已有邀请配对；连接时可手动补填电脑的 Tailscale 地址。",
            "Open Tailscale on both devices, join the same network, and allow them to reach each other. When the computer is online, use your existing invitation and enter its Tailscale address if needed.",
          )}</p>
          <p>{t.l(
            "已配对的手机可以在「直连地址」中补填电脑的 Tailscale 地址和设备端口。设备端口默认 47824，可以自定义；47823 是后台端口。",
            "On a paired phone, enter the computer’s Tailscale address and device port under Direct address. The device port defaults to 47824 and can be customized. The backend port is 47823.",
          )}</p>
        </div>
      </ConnectionDetails>
      <SettingsRelay key={revision} lang={lang} ready={ready && !remote?.frozen} revision={revision} />
    </Section>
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
  </>}</Actions>;
}
