import { useState } from "react";
import { PlusIcon } from "@phosphor-icons/react";
import { api, RequestError } from "../api";
import type { AgentState } from "../backendTypes";
import type { AgentInstaller } from "../settingsTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import { Loading } from "../ui/States";
import type { Lang } from "../i18n";
import { CopyButton } from "../ui/CopyButton";
import { Segmented } from "../ui/Segmented";
import { useResource } from "../useResource";
import { requestErrorMessage, settingsWords } from "../words";
import { dateTime, Help, LinkRow, Message, Row, Section, SettingsError } from "./controls";
import { ManagementNotice } from "./Models";
import { modelWords } from "./ModelWords";
import { ServiceIcon } from "../ui/ServiceIcon";
import { useSettings } from "./pages";

const skillTools = new Set(["codex", "claude-code", "antigravity"]);
const listed = (tool: AgentState) => tool.installed || tool.connected || tool.partial;
const action = (tool: AgentState, lang: Lang) => {
  const { l } = settingsWords(lang);
  return !tool.installed ? l("管理", "Manage") : tool.partial ? l("修复连接", "Repair") : l("连接", "Connect");
};

function queryStatus(tool: AgentState, lang: Lang) {
  const { l } = settingsWords(lang);
  const query = tool.latest_query;
  if (!query) return l("已配置，暂无查询", "Configured, no queries yet");
  const label = !query.ok ? l("上次查询失败", "Last query failed")
    : query.returned ? l("上次读取", "Last read") : l("上次查询", "Last query");
  return [label, dateTime(query.at, lang)].filter(Boolean).join(" ");
}

function AccessNote({ lang }: { lang: Lang }) {
  const { l } = settingsWords(lang);
  return <>
    <p>{l("可查询非私密记录，也能按你说的追加记录、标完成、改项目名、暂停记录。不能改写或删除已有记录。",
      "Can search non-private records. When you ask, it can add entries, finish tasks, rename projects, or pause recording. Cannot rewrite or delete existing records.")}</p>
    <p className="muted">{l("查到的内容可能发给这个工具使用的模型服务商。", "Results may be sent to the tool’s model provider.")}</p>
  </>;
}

export function AgentTools() {
  const { lang, ready, generation, canManage, open } = useSettings();
  const { l, unavailable } = settingsWords(lang);
  const w = modelWords(lang);
  const data = useResource(`agent-list:${generation}`, api.agentSettings, 30_000, ready && canManage);
  const title = l("用 AI 工具查记录", "Query records with AI tools");
  return <Section title={title} help={<Help lang={lang} label={l("连接 AI 工具", "Connect AI tools")}>{l(
    "AI 工具能查非私密记录，也能按你说的标完成、改项目名、暂停记录，但删不了东西。每一次都记在「AI 读过什么」里。",
    "AI tools can look up non-private records and, when you ask, finish tasks, rename projects, or pause recording. They can’t delete anything. Every lookup and change is listed in What AI has read.",
  )}</Help>}>
    {!ready ? <SettingsError lang={lang} message={unavailable} /> : !canManage ? <ManagementNotice agents /> : data.data ? <>
      {data.data.tools.filter(listed).map(tool => {
        const detail = () => open({ page: "agentTool", id: tool.id });
        const icon = <ServiceIcon id={tool.id} />;
        return tool.connected
          ? <LinkRow key={tool.id} icon={icon} title={tool.label} value={queryStatus(tool, lang)}
            attention={tool.latest_query?.ok === false ? "value" : undefined} open={detail} />
          : <Row key={tool.id} icon={icon} title={tool.label}>
            <button type="button" className={tool.partial ? "button attention" : "button"} onClick={detail}>{action(tool, lang)}</button>
          </Row>;
      })}
      <LinkRow icon={<PlusIcon size={18} />} title={w.otherTools} open={() => open({ page: "agentInstructions" })} />
    </> : data.error ? <SettingsError lang={lang} /> : <Loading lang={lang} />}
  </Section>;
}

export function AgentTool({ id }: { id?: string }) {
  const { lang, ready, generation, canManage } = useSettings();
  const t = settingsWords(lang);
  const [revision, refresh] = useState(0);
  const data = useResource(`agent-tool:${generation}`, api.agentSettings, 10_000, ready && canManage, revision);
  if (!ready) return <SettingsError lang={lang} message={settingsWords(lang).unavailable} />;
  if (!canManage) return <Section><ManagementNotice agents /></Section>;
  if (!data.data) return data.error ? <SettingsError lang={lang} /> : <Loading lang={lang} />;
  const tool = data.data.tools.find(tool => tool.id === id);
  return tool ? <ToolDetail key={`${generation}:${tool.id}`} tool={tool} refresh={() => refresh(value => value + 1)} /> : <Message attention>{t.unavailable}</Message>;
}

function ToolDetail({ tool, refresh }: { tool: AgentState; refresh: () => void }) {
  const { lang, open, back } = useSettings();
  const { l, cancel } = settingsWords(lang);
  const [change, setChange] = useState<{ base: AgentState; current: AgentState }>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<boolean>();
  const [message, setMessage] = useState<{ text: string; failed?: boolean }>();
  const current = change?.base === tool ? change.current : tool;
  const desktop = current.id === "claude-desktop";
  const disconnect = l("断开", "Disconnect");
  const reopen = desktop
    ? l("完全退出并重新打开 Claude Desktop，再试问一句。", "Quit and reopen Claude Desktop, then ask a question.")
    : current.id === "antigravity" ? l("重开 Antigravity，确认启用 Tacit 后再试问一句。", "Reopen Antigravity, enable Tacit, then ask a question.")
    : l(`在 ${current.label} 里新开一个会话，试问一句。`, `Start a new session in ${current.label} and try this question.`);
  async function set(connected: boolean) {
    if (busy !== undefined) return;
    setBusy(connected);
    setMessage(undefined);
    setConfirm(false);
    try {
      const reply = await api.setAgent(current.id, connected);
      const latest = reply.tools.find(item => item.id === current.id);
      if (!latest) throw new Error("Tool missing from update");
      setChange({ base: tool, current: { ...latest, latest_query: latest.latest_query ?? current.latest_query } });
      refresh();
      if (!connected) { back(); return; }
      if (reply.note?.includes("同名技能") || reply.note?.includes("Skipped installing")) {
        setMessage({ text: l("同名技能已存在，已跳过。", "A skill named tacit already exists. Skipped installing the Tacit skill.") });
      } else if (reply.note === "重开 Antigravity 后生效，它会在首次调用 Tacit 查询时请你批准。" ||
        reply.note === "Reopen Antigravity, then approve its first Tacit query when prompted.") {
        setMessage({ text: l("重开 Antigravity 后生效，它会在首次调用 Tacit 查询时请你批准。", "Reopen Antigravity, then approve its first Tacit query when prompted.") });
      } else if (desktop && connected && reply.note) {
        setMessage({ text: l("完全退出并重开 Claude Desktop，再试着问它“我昨天下午在做什么”。",
          "Quit and reopen Claude Desktop, then try asking “What was I doing yesterday afternoon?”") });
      }
    } catch (error) {
      const label = current.label;
      if (error instanceof RequestError) {
        const code = error.serviceCode;
        if (connected && error.status === 409 && (
          code === `这台 Mac 上没找到 ${label}，装好并登录后再连接。` ||
          code === `这台 Windows 电脑上没找到 ${label}，装好并登录后再连接。`)) {
          setMessage({ text: l(`安装并登录 ${label} 后再连接。`, `Install and sign in to ${label} before connecting.`), failed: true });
          return;
        }
        if (error.status === 500 && code === `没能${connected ? "连接" : "断开"} ${label}，请确认它能正常启动后重试。`) {
          setMessage({ text: l(`确认 ${label} 能正常启动后再试。`, `Check that ${label} opens normally, then try again.`), failed: true });
          return;
        }
        if (error.status === 500 && (code === `没能更新 ${label} 的配置文件，请检查它是否损坏后重试。` ||
          code === `${label} 中的 tacit 名称已被其他配置占用，请先在 ${label} 中检查该配置` ||
          code === `Another ${label} connection already uses the name tacit. Check that connection first.`)) {
          setMessage({ failed: true, text: code.startsWith("没能更新")
            ? l(`检查 ${label} 的配置文件后再试。`, `Check the ${label} configuration file, then try again.`)
            : l(`请先检查 ${label} 中名为 tacit 的现有连接。`, `Check the existing connection named tacit in ${label} first.`) });
          return;
        }
      }
      const fallback = l("无法更新 AI 工具的连接，请重试。", "Couldn't update the AI tool connection. Try again.");
      setMessage({ text: error instanceof RequestError && error.status === 500 ? fallback : requestErrorMessage(error, lang, fallback), failed: true });
    } finally { setBusy(undefined); }
  }
  return <>
    <Section>
      <Row icon={<ServiceIcon id={current.id} size={32} />} title={<strong>{current.label}</strong>}
        detail={current.connected ? queryStatus(current, lang) : current.partial
          ? l("连接不完整，请重新连接。", "Reconnect to finish setting up this AI tool.") : undefined}>
        {current.connected && <button type="button" className="button" onClick={() => open({ page: "audit" })}>
          {l("AI 读过什么", "What AI has read")}</button>}
      </Row>
      {current.connected && <Row title={l("请用 Tacit 查一下我今天做了什么，附上原文出处。",
        "Use Tacit to check what I did today and cite the original records.")}>
        <CopyButton lang={lang} className="button" text={l("请用 Tacit 查一下我今天做了什么，附上原文出处。",
          "Use Tacit to check what I did today and cite the original records.")} />
      </Row>}
    </Section>
    <div className="ai-agent-note">{current.connected ? <p>{reopen}</p> : <>
      {current.installed && <p>{skillTools.has(current.id)
        ? l("添加 Tacit 的 MCP 连接和配套技能。", "Add the Tacit MCP connection and skill.")
        : l("添加 Tacit 的 MCP 连接。", "Add the Tacit MCP connection.")}</p>}
      <AccessNote lang={lang} />
    </>}</div>
    {message && <Message attention={message.failed}>{message.text}</Message>}
    <div className="settings-save">
      {(current.connected || current.partial) && <button type="button" className="button attention" disabled={busy !== undefined}
        onClick={() => setConfirm(true)}>{busy === false ? l("正在断开…", "Disconnecting…") : disconnect}</button>}
      {current.installed && !current.connected && <button type="button" className="button primary" disabled={busy !== undefined}
        onClick={() => void set(true)}>{busy ? l("正在连接…", "Connecting…") : action(current, lang)}</button>}
    </div>
    {confirm && <ConfirmDialog title={l(`断开与 ${current.label} 的连接？`, `Disconnect ${current.label}?`)} close={() => setConfirm(false)}>
      <p>{l("重开工具后生效。已有记录和读取历史都会保留。", "Reopen the tool to apply this. Your records and read history are kept.")}</p>
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus onClick={() => setConfirm(false)}>{cancel}</button>
        <button type="button" className="button attention" onClick={() => void set(false)}>{disconnect}</button>
      </div>
    </ConfirmDialog>}
  </>;
}

/** Use the Windows argv quoting rules when a settings dialog wants a single argument string. */
function quoteArgument(arg: string) {
  return arg && !/[\s"]/.test(arg) ? arg : '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}

export function AgentInstructions() {
  const { lang, ready, canManage, generation } = useSettings();
  const { l } = settingsWords(lang);
  const data = useResource(`agent-manual:${generation}`, api.agentSettings, 0, ready && canManage);
  const [mode, setMode] = useState<"json" | "command">("json");
  const [message, setMessage] = useState<{ text: string; failed: boolean }>();
  if (!ready) return <SettingsError lang={lang} message={settingsWords(lang).unavailable} />;
  if (!canManage) return <Section><ManagementNotice agents /></Section>;
  if (!data.data?.other_mcp) return data.error ? <SettingsError lang={lang} /> : <Loading lang={lang} />;
  const config = data.data.other_mcp;
  const json = JSON.stringify({ mcpServers: { tacit: config } }, null, 2);
  const args = config.args.map(quoteArgument).join(" ");
  const add = (installer: AgentInstaller, title: string) => api.openAgentInstaller(installer).then(
    () => setMessage({ failed: false, text: l(`在 ${title} 里核对并确认添加，再新开一个会话试问。`, `Review and confirm in ${title}, then try a new chat.`) }),
    () => setMessage({ failed: true, text: l(`打不开 ${title}，可以用下面的配置手动添加。`, `Could not open ${title}. Add the configuration below manually.`) }));
  return <>
    <div className="ai-agent-note"><AccessNote lang={lang} /></div>
    <div className="ai-installers">
      {([["trae", l("TRAE 中国版", "TRAE China")], ["vscode", "VS Code"]] as const).map(([installer, title]) =>
        <button key={installer} type="button" className="button" onClick={() => void add(installer, title)}>
          {l(`在 ${title} 中打开`, `Open in ${title}`)}</button>)}
    </div>
    {message && <Message attention={message.failed}>{message.text}</Message>}
    <Segmented label={l("连接方法", "How to connect")} options={[{ value: "json", label: "MCP JSON" },
      { value: "command", label: l("命令和参数", "Command and arguments") }]} value={mode} change={setMode} />
    <Section footer={l("改完重开那个工具生效。", "Reopen the tool to apply the changes.")}>
      {mode === "json" ? <Row title={<pre className="settings-code">{json}</pre>}><CopyButton lang={lang} className="button" text={json} /></Row>
        : <><Row title={l("命令", "Command")} detail={config.command}><CopyButton lang={lang} className="button" text={config.command} /></Row>
          <Row title={l("参数", "Arguments")} detail={args}><CopyButton lang={lang} className="button" text={args} /></Row></>}
    </Section>
  </>;
}
