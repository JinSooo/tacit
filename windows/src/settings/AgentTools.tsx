import { cleanup, computed, signal, View } from "nsh";
import { api, RequestError } from "../api";
import { onMac } from "../bridge";
import type { AgentState } from "../backendTypes";
import type { AgentInstaller } from "../settingsTypes";
import type { Lang } from "../i18n";
import { back, canEdit, generation, lang as language, ready, remote, subpage, t as l } from "../session";
import {
  Button,
  Copy,
  Failure,
  Footer,
  Group,
  Hint,
  Label,
  Loading,
  Modal,
  Row,
  ServiceIcon,
  Setting,
  Space,
  Stack,
} from "../ui/Controls";
import { read } from "../useResource";
import { requestErrorMessage, settingsWords } from "../words";
import { dateTime, Help, Link } from "./controls";
import { ManagementNotice } from "./ManagementNotice";
import { modelWords } from "./ModelWords";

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
  const label = !query.ok
    ? l("上次查询失败", "Last query failed")
    : query.returned
      ? l("上次读取", "Last read")
      : l("上次查询", "Last query");
  return [label, dateTime(query.at, lang)].filter(Boolean).join(" ");
}

function AccessNote() {
  return (
    <Stack>
      <Label>
        {l(
          "可查询非私密记录，也能按你说的追加记录、标完成、改项目名、暂停记录。不能改写或删除已有记录。",
          "Can search non-private records. When you ask, it can add entries, finish tasks, rename projects, or pause recording. Cannot rewrite or delete existing records.",
        )}
      </Label>
      <Hint>
        {l("查到的内容可能发给这个工具使用的模型服务商。", "Results may be sent to the tool’s model provider.")}
      </Hint>
    </Stack>
  );
}

// Windows can enumerate local tools through its CLI when paired. The Mac's
// local-only endpoint is unavailable while it is reading a remote library.
const canListTools = () => canEdit() && !(onMac() && remote());
const agentSettings = (interval?: number) =>
  read(api.agentSettings, { enabled: canListTools, key: () => String(generation()), interval });

export function AgentTools() {
  const lang = language(),
    w = modelWords(lang),
    data = agentSettings(30000);
  return (
    <Stack gap={7}>
      <Group
        rows
        separated
        title={l("用 AI 工具查记录", "Query records with AI tools")}
        help={
          <Help
            title={l("连接 AI 工具", "Connect AI tools")}
            body={l(
              "AI 工具能查非私密记录，也能按你说的标完成、改项目名、暂停记录，但删不了东西。每一次都记在「AI 读过什么」里。",
              "AI tools can look up non-private records and, when you ask, finish tasks, rename projects, or pause recording. They can’t delete anything. Every lookup and change is listed in What AI has read.",
            )}
          />
        }
      >
        {!ready() ? (
          <Hint danger>{settingsWords(lang).unavailable}</Hint>
        ) : !canEdit() ? (
          <ManagementNotice agents />
        ) : !canListTools() ? null : data.value() ? (
          <>
            <Each of={data.value()!.tools.filter(listed)} key={(item) => item.id}>
              {(tool) =>
                tool().connected ? (
                  <Link
                    title={tool().label}
                    leading={<ServiceIcon id={tool().id} />}
                    value={queryStatus(tool(), lang)}
                    attention={tool().latest_query?.ok === false}
                    to={{ page: "agentTool", id: tool().id }}
                  />
                ) : (
                  <Setting leading={<ServiceIcon id={tool().id} />} title={tool().label}>
                    <Button
                      id={"settings-agentTool-" + tool().id}
                      kind={tool().partial ? "danger" : "plain"}
                      label={action(tool(), lang)}
                      onPress={() => subpage({ page: "agentTool", id: tool().id })}
                    />
                  </Setting>
                )
              }
            </Each>
          </>
        ) : data.error() ? (
          <Failure error={data.error()} retry={data.reload} />
        ) : (
          <Loading />
        )}
        {canEdit() ? (
          <Link icon="link" title={l("MCP 服务地址", "MCP server URL")}
            value={remote() ? l("在保存记录的电脑上管理", "Manage on the host computer") : l("本机与其他设备", "This computer and other devices")}
            to={{ page: "mcpAccess" }} />
        ) : null}
        {canListTools() && data.value() ? (
          <Link icon="plus" title={w.otherTools} value={l("命令和 JSON", "Command and JSON")} to={{ page: "agentInstructions" }} />
        ) : null}
      </Group>
    </Stack>
  );
}

export function AgentTool(p: { id?: string }) {
  const data = agentSettings(10000),
    tool = computed(() => data.value()?.tools.find((item) => item.id === p.id));
  const lang = language(),
    t = settingsWords(lang);
  return (
    <>
      {!ready() ? (
        <Hint danger>{t.unavailable}</Hint>
      ) : !canEdit() ? (
        <ManagementNotice agents />
      ) : tool() ? (
        <ToolDetail tool={tool()!} refresh={data.reload} />
      ) : data.error() ? (
        <Failure error={data.error()} retry={data.reload} />
      ) : data.value() ? (
        <Hint danger>{t.unavailable}</Hint>
      ) : (
        <Loading />
      )}
    </>
  );
}

function ToolDetail(p: { tool: AgentState; refresh: () => void }) {
  const lang = language(),
    change = signal<{ base: AgentState; current: AgentState }>();
  const asking = signal(false),
    busy = signal<boolean>(),
    message = signal<{ text: string; failed?: boolean }>();
  const value = () => (change()?.base === p.tool ? change()!.current : p.tool);
  const current = value();
  let live = true;
  cleanup(() => {
    live = false;
  });
  const desktop = current.id === "claude-desktop";
  const disconnect = l("断开", "Disconnect");
  const reopen = desktop
    ? l("完全退出并重新打开 Claude Desktop，再试问一句。", "Quit and reopen Claude Desktop, then ask a question.")
    : current.id === "antigravity"
      ? l("重开 Antigravity，确认启用 Tacit 后再试问一句。", "Reopen Antigravity, enable Tacit, then ask a question.")
      : l(
          `在 ${current.label} 里新开一个会话，试问一句。`,
          `Start a new session in ${current.label} and try this question.`,
        );
  async function set(connected: boolean) {
    if (busy() !== undefined || !canEdit()) return;
    const tool = p.tool,
      current = value(),
      refresh = p.refresh;
    busy.set(connected);
    message.set(undefined);
    asking.set(false);
    try {
      const reply = await api.setAgent(current.id, connected);
      if (!live) return;
      const latest = reply.tools.find((item) => item.id === current.id);
      if (!latest) throw new Error("Tool missing from update");
      change.set({ base: tool, current: { ...latest, latest_query: latest.latest_query ?? current.latest_query } });
      refresh();
      if (!connected) {
        back();
        return;
      }
      if (reply.note?.includes("同名技能") || reply.note?.includes("Skipped installing")) {
        message.set({
          text: l(
            "同名技能已存在，已跳过。",
            "A skill named tacit already exists. Skipped installing the Tacit skill.",
          ),
        });
      } else if (
        reply.note === "重开 Antigravity 后生效，它会在首次调用 Tacit 查询时请你批准。" ||
        reply.note === "Reopen Antigravity, then approve its first Tacit query when prompted."
      ) {
        message.set({
          text: l(
            "重开 Antigravity 后生效，它会在首次调用 Tacit 查询时请你批准。",
            "Reopen Antigravity, then approve its first Tacit query when prompted.",
          ),
        });
      } else if (desktop && connected && reply.note) {
        message.set({
          text: l(
            "完全退出并重开 Claude Desktop，再试着问它“我昨天下午在做什么”。",
            "Quit and reopen Claude Desktop, then try asking “What was I doing yesterday afternoon?”",
          ),
        });
      }
    } catch (error) {
      const label = current.label;
      if (error instanceof RequestError) {
        const code = error.serviceCode;
        if (
          connected &&
          error.status === 409 &&
          (code === `这台 Mac 上没找到 ${label}，装好并登录后再连接。` ||
            code === `这台 Windows 电脑上没找到 ${label}，装好并登录后再连接。`)
        ) {
          message.set({
            text: l(`安装并登录 ${label} 后再连接。`, `Install and sign in to ${label} before connecting.`),
            failed: true,
          });
          return;
        }
        if (
          error.status === 500 &&
          code === `没能${connected ? "连接" : "断开"} ${label}，请确认它能正常启动后重试。`
        ) {
          message.set({
            text: l(`确认 ${label} 能正常启动后再试。`, `Check that ${label} opens normally, then try again.`),
            failed: true,
          });
          return;
        }
        if (
          error.status === 500 &&
          (code === `没能更新 ${label} 的配置文件，请检查它是否损坏后重试。` ||
            code === `${label} 中的 tacit 名称已被其他配置占用，请先在 ${label} 中检查该配置` ||
            code === `Another ${label} connection already uses the name tacit. Check that connection first.`)
        ) {
          message.set({
            failed: true,
            text: code.startsWith("没能更新")
              ? l(`检查 ${label} 的配置文件后再试。`, `Check the ${label} configuration file, then try again.`)
              : l(
                  `请先检查 ${label} 中名为 tacit 的现有连接。`,
                  `Check the existing connection named tacit in ${label} first.`,
                ),
          });
          return;
        }
      }
      const fallback = l("无法更新 AI 工具的连接，请重试。", "Couldn't update the AI tool connection. Try again.");
      message.set({
        text:
          error instanceof RequestError && error.status === 500 ? fallback : requestErrorMessage(error, lang, fallback),
        failed: true,
      });
    } finally {
      busy.set(undefined);
    }
  }

  const sample = l(
    "请用 Tacit 查一下我今天做了什么，附上原文出处。",
    "Use Tacit to check what I did today and cite the original records.",
  );
  const cancel = () => asking.set(false);
  return (
    <>
      <Group rows>
        <Setting
          leading={<ServiceIcon id={value().id} size={32} />}
          title={value().label}
          detail={
            value().connected
              ? queryStatus(value(), lang)
              : value().partial
                ? l("连接不完整，请重新连接。", "Reconnect to finish setting up this AI tool.")
                : undefined
          }
        >
          {value().connected ? (
            <Button
              id="agent-audit"
              label={l("AI 读过什么", "What AI has read")}
              onPress={() => subpage({ page: "audit" })}
            />
          ) : null}
        </Setting>
        {value().connected ? (
          <Setting title={sample}>
            <Copy value={sample} />
          </Setting>
        ) : null}
      </Group>
      {value().connected ? (
        <Label>{reopen}</Label>
      ) : (
        <>
          {value().installed ? (
            <Label>
              {skillTools.has(current.id)
                ? l("添加 Tacit 的 MCP 连接和配套技能。", "Add the Tacit MCP connection and skill.")
                : l("添加 Tacit 的 MCP 连接。", "Add the Tacit MCP connection.")}
            </Label>
          ) : null}
          <AccessNote />
        </>
      )}
      {message() ? <Hint danger={message()?.failed}>{message()?.text}</Hint> : null}
      <Row>
        <Space />
        {value().connected || value().partial ? (
          <Button
            id="disconnect-agent"
            kind="danger"
            disabled={busy() !== undefined}
            label={busy() === false ? l("正在断开…", "Disconnecting…") : disconnect}
            onPress={() => asking.set(true)}
          />
        ) : null}
        {value().installed && !value().connected ? (
          <Button
            id="connect-agent"
            kind="primary"
            disabled={busy() !== undefined}
            label={busy() ? l("正在连接…", "Connecting…") : action(value(), lang)}
            onPress={() => void set(true)}
          />
        ) : null}
      </Row>
      {asking() ? (
        <Modal
          title={l(`断开与 ${value().label} 的连接？`, `Disconnect ${value().label}?`)}
          danger
          close={cancel}
          footer={
            <Footer cancel={cancel}>
              <Button label={disconnect} id="confirm-agent" kind="danger" onPress={() => void set(false)} />
            </Footer>
          }
        >
          <Label>
            {l(
              "重开工具后生效。已有记录和读取历史都会保留。",
              "Reopen the tool to apply this. Your records and read history are kept.",
            )}
          </Label>
        </Modal>
      ) : null}
    </>
  );
}

/** Use the Windows argv quoting rules when a settings dialog wants a single argument string. */
function quoteArgument(arg: string) {
  return arg && !/[\s"]/.test(arg) ? arg : '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}

export function AgentInstructions() {
  const data = agentSettings(),
    mode = signal<"json" | "command">("json"),
    message = signal<{ text: string; failed: boolean }>();
  const config = () => data.value()?.other_mcp;
  const json = () => JSON.stringify({ mcpServers: { tacit: config() } }, null, 2);
  const args = () => config()?.args.map(quoteArgument).join(" ") ?? "";
  const add = (installer: AgentInstaller, title: string) =>
    api.openAgentInstaller(installer).then(
      () =>
        message.set({
          failed: false,
          text: l(
            `在 ${title} 里核对并确认添加，再新开一个会话试问。`,
            `Review and confirm in ${title}, then try a new chat.`,
          ),
        }),
      () =>
        message.set({
          failed: true,
          text: l(
            `打不开 ${title}，可以用下面的配置手动添加。`,
            `Could not open ${title}. Add the configuration below manually.`,
          ),
        }),
    );

  return (
    <>
      {!ready() ? (
        <Hint danger>{settingsWords(language()).unavailable}</Hint>
      ) : !canEdit() ? (
        <ManagementNotice agents />
      ) : !config() ? (
        data.error() ? (
          <Failure error={data.error()} retry={data.reload} />
        ) : (
          <Loading />
        )
      ) : (
        <>
          <AccessNote />
          <Row wrap>
            {(
              [
                ["trae", l("TRAE 中国版", "TRAE China")],
                ["vscode", "VS Code"],
              ] as const
            ).map(([installer, title]) => (
              <Button label={l(`在 ${title} 中打开`, `Open in ${title}`)} onPress={() => void add(installer, title)} />
            ))}
          </Row>
          {message() ? <Hint danger={message()?.failed}>{message()?.text}</Hint> : null}
          <Row>
            <Button id="manual-json" label="MCP JSON" selected={mode() === "json"} onPress={() => mode.set("json")} />
            <Button
              id="manual-command"
              label={l("命令和参数", "Command and arguments")}
              selected={mode() === "command"}
              onPress={() => mode.set("command")}
            />
          </Row>
          <Group hint={l("改完重开那个工具生效。", "Reopen the tool to apply the changes.")}>
            {mode() === "json" ? (
              <View selectable>
                <Setting title={json()}>
                  <Copy value={json()} />
                </Setting>
              </View>
            ) : (
              <>
                <Setting title={l("命令", "Command")} detail={config()!.command}>
                  <Copy value={config()!.command} />
                </Setting>
                <Setting title={l("参数", "Arguments")} detail={args()}>
                  <Copy value={args()} />
                </Setting>
              </>
            )}
          </Group>
        </>
      )}
    </>
  );
}
