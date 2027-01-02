import { signal, View } from "nsh";
import { hubRequest, RequestError } from "../api";
import { canEdit, generation, lang, ready, remote, t } from "../session";
import {
  Button,
  Copy,
  Failure,
  Field,
  Footer,
  Group,
  Hint,
  Label,
  Loading,
  Modal,
  Row,
  Setting,
  Space,
} from "../ui/Controls";
import { action, read, sameSnapshot } from "../useResource";
import { requestErrorMessage, settingsWords } from "../words";
import { dateTime, Help } from "./controls";
import { ManagementNotice } from "./ManagementNotice";

type Key = { id: string; name: string; created_at: string };
type Access = {
  keys: Key[];
  url?: string;
  sharing: { available: boolean; enabled: boolean; starting: boolean; url?: string; interrupted: boolean; error?: string };
};
type Dialog = { kind: "new" } | { kind: "revoke"; key: Key } | { kind: "receipt"; copied: boolean };
const busyPort = () =>
  t(
    "端口被占用。释放后重试，或撤销全部密钥并重新创建。",
    "The port is in use. Free it and retry, or revoke all keys and create a new one.",
  );

function problem(error: unknown, code = error instanceof RequestError ? error.serviceCode : undefined) {
  switch (code) {
    case "invalid_key_name":
      return t("请用简短的设备名，不要填入密钥。", "Enter a short device name without any secrets.");
    case "duplicate_key_name":
      return t("已有同名密钥，请换一个名称。", "This name is taken. Choose another name.");
    case "key_limit":
      return t("最多创建 32 把密钥，请先撤销不用的密钥。", "Revoke an unused key first. The limit is 32.");
    case "mcp_port_busy":
      return busyPort();
    case "mcp_in_use":
      return t(
        "另一个本机后台正在管理 MCP。请在那个后台管理密钥，或先将它关闭。",
        "Another local service manages MCP. Manage keys there or stop that service first.",
      );
    case "mcp_access_unreadable":
      return t(
        "无法读取密钥，MCP 地址已停用。请检查本机数据目录的权限。",
        "Could not read the keys. URL access is off. Check the data folder permissions.",
      );
    case "mcp_save_failed":
      return t(
        "无法保存密钥变更，请检查可用空间和数据目录权限。",
        "Could not save the change. Check available space and folder permissions.",
      );
    case "tailscale_missing":
      return t("请先在这台电脑安装 Tailscale。", "Install Tailscale on this computer first.");
    case "tailscale_outdated":
      return t("请将 Tailscale 更新到 1.52 或更高版本。", "Update Tailscale to version 1.52 or later.");
    case "share_host_changed":
      return t(
        "设备域名已更改。确认私网后，请先停止共享，再重新开启。",
        "The device name has changed. Check the network, then stop and restart sharing.",
      );
    case "share_offline":
      return t("请在这台电脑上连接 Tailscale。", "Connect to Tailscale on this computer.");
    case "share_starting":
      return t("正在连接 Tailscale…", "Connecting to Tailscale…");
    case "share_save_failed":
      return t("无法保存设置，共享已关闭。", "Could not save the setting. Sharing is off.");
    case "share_stop_unconfirmed":
      return t(
        "本次共享已停止，但后台重启后可能恢复。请检查磁盘空间和写入权限，再核对共享状态。",
        "Sharing stopped for now but may resume after a restart. Check storage and write permissions, then check sharing again.",
      );
    case "share_port_busy":
      return t(
        "Tailscale 已在使用这个端口，原有转发未改动。",
        "Tailscale already uses this port. Existing routes are unchanged.",
      );
    case "share_unavailable":
      return t(
        "无法开启共享。请检查 Tailscale 已连接，且网络已启用 HTTPS。",
        "Check that Tailscale is connected and HTTPS is enabled on your network.",
      );
    default:
      return requestErrorMessage(error, lang(), t("无法更新 MCP 连接，请重试。", "Could not update MCP access. Try again."));
  }
}

export function McpAccess() {
  const enabled = () => ready() && canEdit() && !remote();
  const query = () => ({ backend_generation: String(generation()) });
  const state = read(() => hubRequest<Access>("/v1/settings/mcp", { query: query() }), {
    enabled,
    key: () => String(generation()),
    equal: sameSnapshot,
    interval: 5000,
  });
  const local = () => state.value()?.url;
  const shared = () => state.value()?.sharing.url;
  const port = () => /^http:\/\/127\.0\.0\.1:(\d+)\/mcp$/.exec(local() ?? "")?.[1];
  const ssh = signal(false),
    help = signal(false),
    name = signal(""),
    dialog = signal<Dialog>();
  const job = action();
  const close = () => {
    job.clear();
    dialog.set(undefined);
  };
  const show = (value: Dialog) => {
    job.clear();
    name.set("");
    dialog.set(value);
  };
  function change<T>(request: () => Promise<T>, complete: (result: T) => void = close) {
    if (job.busy() || !enabled()) return;
    const selected = generation();
    void job.run(
      async () => {
        try {
          return await request();
        } finally {
          // A lost response can still leave a newly issued key to revoke.
          state.reload();
        }
      },
      (result) => {
        if (selected !== generation() || !enabled()) return close();
        complete(result);
      },
    );
  }
  const create = () => {
    const label = name().trim();
    if (!label) return;
    change(
      () => hubRequest<{ copied: boolean }>("/v1/settings/mcp/keys", {
        method: "POST", query: query(), body: { name: label },
      }),
      (result) => show({ kind: "receipt", copied: result.copied === true }),
    );
  };
  const revoke = (id: string) =>
    change(() => hubRequest("/v1/settings/mcp/keys/" + id, { method: "DELETE", query: query() }));
  const retry = () =>
    change(() => hubRequest("/v1/settings/mcp/retry", { method: "POST", query: query(), body: {} }));
  const setSharing = (enabled: boolean) =>
    change(() => hubRequest("/v1/settings/mcp/sharing", { method: "PUT", query: query(), body: { enabled } }));
  const command = () => "ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:" + port() + ":127.0.0.1:" + port() + " user@host";
  const share = () => state.value()?.sharing;
  function actionProblem() {
    const error = job.error();
    if (!error || dialog()) return;
    // Once opted in, the live status includes the latest retry result. A failed
    // manual attempt can already be obsolete. Keep any persistence warning.
    if (error instanceof RequestError && error.status === 409 && share()?.enabled &&
        /^(share|tailscale)_/.test(error.serviceCode ?? "")) return;
    return problem(error);
  }
  const suffix = () => /^https:\/\/[^.]+\.([a-z0-9.-]+\.ts\.net):/i.exec(shared() ?? "")?.[1];
  function connectionHelp() {
    const domain = suffix();
    if (!domain) return t(
      "请确认两台设备的 Tailscale 能互访，且代理允许 MagicDNS 解析私网域名。",
      "Check Tailscale connectivity and let MagicDNS resolve private device names through your proxy.",
    );
    return t(
      "确认两端的 Tailscale 能互访。如果另一台设备开了代理，让它把 " + domain + " 下的域名交给 Tailscale 的 MagicDNS 解析，或使用下方的 SSH 方式。",
      "Check that the two devices can reach each other over Tailscale. If the other device uses a proxy, let Tailscale MagicDNS resolve names under " + domain + " or use SSH below.",
    );
  }
  function shareDetail() {
    const current = share();
    if (shared()) return t("后台重启后自动恢复共享", "Sharing resumes when the background service restarts");
    if (current?.starting) return t("正在连接 Tailscale…", "Connecting to Tailscale…");
    if (current?.error) return problem(undefined, current.error);
    if (current?.enabled && !local()) return t("本机地址可用后才能恢复共享。", "The local URL is needed to resume sharing.");
    if (current?.interrupted || current?.enabled) return t("共享已中断。", "Sharing was interrupted.");
    if (!current?.available) return t("先安装 Tailscale，或使用下方的 SSH 方式。", "Install Tailscale or use SSH below.");
    return t(
      "所有有效密钥均可在私网使用。后台重启后自动恢复。证书会公开设备域名。",
      "All active keys work on the private network. Sharing resumes after a restart. HTTPS certificates make the device’s domain name public.",
    );
  }
  const last = () => state.value()?.keys.length === 1;
  function keyReceipt(value: Dialog) {
    const error = job.error();
    const code = error instanceof RequestError ? error.serviceCode : undefined;
    if (code === "mcp_revoked_unconfirmed")
      return {
        title: t("密钥已停用", "Key disabled"),
        detail: t(
          "这把密钥已失效，但无法确认是否保存成功。请检查可用空间，重启后台后再核对密钥列表。",
          "This key no longer works, but the change may not persist. Check available space and review the keys after restarting the service.",
        ),
      };
    if (code === "mcp_created_unconfirmed")
      return {
        title: t("密钥未复制", "Key not copied"),
        detail: t(
          "无法确认是否保存成功。如果列表中有这把密钥，请撤销后重新创建。",
          "The key may have been saved. If it appears in the list, revoke it and create another.",
        ),
      };
    if (value.kind !== "receipt") return;
    return {
      title: value.copied ? t("密钥已复制", "Key copied") : t("密钥未复制", "Key not copied"),
      detail: value.copied
        ? t(
            "先把密钥粘贴到工具的 Bearer Token 栏，或存入密码管理器，再复制地址。密钥只能复制这一次。",
            "Paste the key into Bearer Token or save it in a password manager before copying the URL. You can only copy the key once.",
          )
        : t(
            "密钥已创建，但无法再次复制。请撤销后重新创建。",
            "The key was created but cannot be copied again. Revoke it and create another.",
          ),
    };
  }
  function prompt(value: Dialog) {
    const receipt = keyReceipt(value);
    if (receipt)
      return (
        <Modal
          title={receipt.title}
          close={close}
          footer={
            <Row>
              <Space />
              <Button id="mcp-done" kind="primary" label={t("知道了", "Done")} onPress={close} />
            </Row>
          }
        >
          <Label>{receipt.detail}</Label>
        </Modal>
      );
    const key = value.kind === "revoke" ? value.key : undefined;
    return (
      <Modal
        busy={job.busy()}
        close={close}
        danger={!!key}
        title={key ? t("撤销密钥？", "Revoke key?") : t("创建访问密钥", "Create an access key")}
        footer={
          <Footer cancel={close} disabled={job.busy()}>
            {key ? (
              <Button
                id="mcp-confirm-revoke"
                kind="danger"
                label={t("撤销", "Revoke")}
                disabled={job.busy()}
                onPress={() => revoke(key.id)}
              />
            ) : (
              <Button
                id="mcp-confirm-create"
                kind="primary"
                label={t("创建并复制", "Create and copy")}
                disabled={job.busy() || !name().trim()}
                onPress={create}
              />
            )}
          </Footer>
        }
      >
        {key ? (
          <>
            <Label>
              {t(
                "使用「" + key.name + "」的工具将立即失去访问权限，已读走的内容仍在对方手中。",
                "Tools using “" + key.name + "” will lose access immediately. They keep anything already read.",
              )}
            </Label>
            {last() ? (
              <Hint>
                {t(
                  "这是最后一把密钥，撤销后服务地址也会停用。",
                  "This is the last key. Revoking it also stops the URL service.",
                )}
              </Hint>
            ) : null}
          </>
        ) : (
          <>
            <Field
              id="mcp-name"
              autofocus
              label={t("密钥名称", "Key name")}
              placeholder={t("设备或工具名称", "Device or tool name")}
              limit={40}
              disabled={job.busy()}
              value={name()}
              change={(v) => {
                job.clear();
                name.set(v);
              }}
              submit={create}
            />
            <Hint>
              {t(
                "名称只作备注。能连接地址并持有密钥的人可以查询全部非私密记录，结果可能发给模型服务商。",
                "The name is a label. Anyone with the key and access to the URL can search all non-private records. Results may go to the tool’s model provider.",
              )}
            </Hint>
          </>
        )}
        {job.error() ? <Hint danger>{problem(job.error())}</Hint> : null}
      </Modal>
    );
  }
  return (
    <>
      {!ready() ? (
        <Hint danger>{settingsWords(lang()).unavailable}</Hint>
      ) : remote() ? (
        <Hint>
          {t(
            "请在保存记录的电脑上打开「设置 → AI → MCP 服务地址」。",
            "Open Settings → AI → MCP server URL on the computer that stores your records.",
          )}
        </Hint>
      ) : !canEdit() ? (
        <ManagementNotice agents />
      ) : state.error() ? (
        ["mcp_access_unreadable", "mcp_in_use"].includes((state.error() as RequestError).serviceCode ?? "") ? (
          <Hint danger>{problem(state.error())}</Hint>
        ) : (
          <Failure error={state.error()} retry={state.reload} />
        )
      ) : !state.value() ? (
        <Loading />
      ) : (
        <>
          <Group
            rows
            title={t("访问密钥", "Access keys")}
            hint={t(
              "在工具中选择 Streamable HTTP，将密钥填入 Bearer Token。",
              "Choose Streamable HTTP in the client and paste the key into Bearer Token.",
            )}
          >
            <Setting
              title={t("仅可查询非私密记录", "Read-only access to non-private records")}
              detail={t(
                "建议每台设备单独创建，方便撤销。",
                "Use a separate key for each device so you can revoke it individually.",
              )}
            >
              <Button
                id="mcp-create"
                icon="plus"
                label={t("创建密钥", "Create key")}
                disabled={job.busy()}
                onPress={() => show({ kind: "new" })}
              />
            </Setting>
            <Each of={state.value()!.keys} key={(item) => item.id}>
              {(item) => (
                <Setting title={item().name} detail={dateTime(item().created_at, lang())}>
                  <Button
                    id={"mcp-revoke-" + item().id}
                    label={t("撤销", "Revoke")}
                    kind="danger"
                    disabled={job.busy()}
                    onPress={() => show({ kind: "revoke", key: item() })}
                  />
                </Setting>
              )}
            </Each>
          </Group>
          <Group title={t("本机", "This computer")} rows separated>
            {local() ? (
              <Setting title={local()!}>
                <Copy id="mcp-copy-local" value={local()!} />
              </Setting>
            ) : state.value()!.keys.length ? (
              <Setting title={busyPort()}>
                <Button
                  id="mcp-retry"
                  label={t("重试", "Retry")}
                  disabled={job.busy()}
                  onPress={retry}
                />
              </Setting>
            ) : (
              <Setting title={t("创建密钥后生成地址", "Create a key to get the URL")} />
            )}
          </Group>
          <Group
            title={t("其他设备", "Other devices")}
            rows
            separated
            help={
              <Help
                title={t("通过私网连接", "Connect over a private network")}
                body={t(
                  "两台设备需在同一 Tailscale 网络内互通。所有有效密钥都能使用共享地址，停止共享不会撤销密钥。",
                  "The devices must be able to reach each other on the same Tailscale network. All valid keys work with the shared URL. Stopping sharing keeps those keys active.",
                )}
              />
            }
          >
            <Setting
              title={t("通过 Tailscale 共享", "Share via Tailscale")}
              detail={shareDetail()}
            >
              {share()?.enabled || shared() || share()?.starting ? (
                <Row>
                  {!shared() && !share()?.starting && local() && share()?.available && share()?.error !== "share_host_changed" ? (
                    <Button id="mcp-reconnect" label={t("重试", "Retry")} disabled={job.busy()}
                      onPress={() => setSharing(true)} />
                  ) : null}
                  <Button id="mcp-stop" label={t("停止共享", "Stop sharing")} disabled={job.busy()}
                    onPress={() => { help.set(false); setSharing(false); }} />
                </Row>
              ) : (
                <Button
                  id="mcp-share"
                  label={job.busy() && !dialog() ? t("连接中…", "Connecting…") : t("开启共享", "Start sharing")}
                  disabled={job.busy() || !local() || !share()?.available}
                  onPress={() => setSharing(true)}
                />
              )}
            </Setting>
            {actionProblem() ? <Hint danger>{actionProblem()}</Hint> : null}
            {shared() ? (
              <>
                <Setting title={shared()!}>
                  <Copy id="mcp-copy-shared" value={shared()!} />
                </Setting>
                <Setting id="mcp-help" title={t("其他设备连不上？", "Trouble connecting?")}
                  expanded={help()} onPress={() => help.set(!help())} />
                {help() ? <Hint>{connectionHelp()}</Hint> : null}
              </>
            ) : null}
            <Setting
              id="mcp-ssh"
              title={t("通过 SSH 连接", "Connect with SSH")}
              expanded={ssh()}
              onPress={() => ssh.set(!ssh())}
            />
            {ssh() ? (
              port() ? (
                <View selectable>
                  <Setting
                    title={command()}
                    detail={t(
                      "把 user@host 换成这台电脑的 SSH 登录名和地址。在另一台设备运行并保持连接，再填上方的本机地址。",
                      "Replace user@host with this computer’s SSH login and host. Run on the other device, keep it open and use the local URL above.",
                    )}
                  >
                    <Copy id="mcp-copy-ssh" value={command()} />
                  </Setting>
                </View>
              ) : (
                <Setting
                  title={t(
                    "本机地址可用后，这里会显示转发命令。",
                    "The forwarding command will appear when the local URL is available.",
                  )}
                />
              )
            ) : null}
          </Group>
          {dialog() ? prompt(dialog()!) : null}
        </>
      )}
    </>
  );
}
