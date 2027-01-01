import { batch, computed, signal } from "nsh";
import { api, RequestError } from "../api";
import { formatDateTime, formatReadingDate, toDayKey } from "../dates";
import { serviceActionMessage } from "../deviceErrors";
import { formatTime, type Lang } from "../i18n";
import { lang as language, t as l } from "../session";
import type { RelaySettings } from "../settingsTypes";
import { Button, Choose, confirm, Failure, Field, Group, Hint, Row, Setting, Space, Stack } from "../ui/Controls";
import { action, read } from "../useResource";
import { settingsWords } from "../words";

import { showsRelayConnections, relayAddress, mailboxMode, OFFICIAL_SYNC_URL, type MailboxMode } from "./mailbox";
type RelayResource = ReturnType<typeof read<RelaySettings>>;
export function RelayConnections(p: { canManage: boolean; otherDevices: number; state: RelayResource }) {
  const instructions = signal(false);
  const show = computed(() => showsRelayConnections(p.canManage, p.otherDevices, p.state.value(), !!p.state.error()));
  return (
    <>
      {show() ? (
        <Group title={l("跨网连接", "Connections across networks")}>
          <Setting icon="plugs-connected" title="Tailscale">
            <Button
              id="tailscale-help"
              label={instructions() ? l("收起说明", "Hide instructions") : l("设置方法", "Setup instructions")}
              onPress={() => instructions.update((v) => !v)}
            />
          </Setting>
          {instructions() ? (
            <Hint>
              {l(
                "在手机和电脑上打开 Tailscale，加入同一网络并允许两台设备互访。电脑在线时，用「添加设备」生成的邀请照常配对。已配对的手机可在「直连地址」填写电脑的 Tailscale 地址和设备端口，默认端口为 47824。",
                "Open Tailscale on the phone and computer, join the same network, and allow both devices to reach each other. While the computer is online, use the invite from Add device to pair. On a paired phone, enter the computer’s Tailscale address and device port under Direct address, using 47824 if the computer still uses the default.",
              )}
            </Hint>
          ) : null}
          {p.canManage ? <Mailbox state={p.state} /> : null}
        </Group>
      ) : null}
    </>
  );
}

function relayWords(lang: Lang) {
  const { l } = settingsWords(lang);
  const unreachable = l(
    "连不上信箱，请检查地址和网络。",
    "Can't reach the mailbox. Check the address and your network.",
  );
  const date = (value: string) => formatReadingDate(new Date(value), lang);
  return {
    invalid: l(
      "请输入有效的 HTTPS 信箱地址，本机可用 HTTP。",
      "Enter a valid HTTPS mailbox address. Localhost can use HTTP.",
    ),
    failure(cause: unknown) {
      const request = cause instanceof RequestError ? cause : undefined;
      const message = serviceActionMessage(request?.serviceCode, lang);
      if (message) return message;
      switch (request?.status) {
        case 0:
          return l("暂时无法与后台服务通信，请稍后再试。", "Can't reach the background service. Try again shortly.");
        case 400:
          return l(
            "地址无效，或该服务不支持 Tacit Sync。",
            "Enter a valid address for a server that supports Tacit Sync.",
          );
        case 403:
          return l("开通码不正确，请检查后再试。", "Check the activation code and try again.");
        case 429:
          return l(
            "信箱请求次数已达今天的上限，请明天再试。",
            "The mailbox reached its daily request limit. Try again tomorrow.",
          );
        case 502:
          return unreachable;
        case 503:
          return l("后台服务正忙，请稍后再试。", "The background service is busy. Try again shortly.");
        case 507:
          return l("信箱空间已满，请腾出空间后再试。", "The mailbox is full. Free up space and try again.");
        default:
          return l("信箱操作失败，请稍后再试。", "The mailbox operation failed. Try again shortly.");
      }
    },
    /** A mailbox that limits requests says so, or people would look for a mistake in the address. */
    connection({ mode, connected, paused_until: until }: RelaySettings) {
      if (mode !== "custom") return undefined;
      if (until && Date.parse(until) > Date.now()) {
        const tomorrow = toDayKey(new Date(until)) !== toDayKey(),
          time = formatTime(until, lang);
        return l(
          `信箱暂时限流，${tomorrow ? "明天 " : ""}${time} 再试。`,
          `The mailbox is limiting requests. Try again ${tomorrow ? "tomorrow at" : "at"} ${time}.`,
        );
      }
      return connected ? undefined : unreachable;
    },
    when: (value: string) => formatDateTime(value, lang),
    retirement({ retiring }: RelaySettings) {
      const last = retiring
        .flatMap((space) => space.retire_at ?? [])
        .sort()
        .at(-1);
      return last && l(`旧信箱保留到 ${date(last)}`, `The old mailbox will be kept until ${date(last)}.`);
    },
  };
}

function Mailbox(p: { state: RelayResource }) {
  const lang = language(),
    t = settingsWords(lang),
    words = relayWords(lang),
    state = p.state;
  const editing = signal(false),
    draft = signal<string>(),
    draftMode = signal<MailboxMode>(),
    code = signal(""),
    job = action();
  const operation = signal<"test" | "save" | "disable">(),
    note = signal<{ text: string; failed?: boolean }>();
  const saved = signal<{ before?: RelaySettings; now: RelaySettings }>();
  const settings = computed(() => (saved() && saved()!.before === state.value() ? saved()!.now : state.value()));
  const expanded = computed(() => !!settings() && editing());
  const configured = computed(() => settings()?.mode === "custom");
  const savedMode = computed(() => mailboxMode(settings()));
  const labels = {
    "official-sync": l("官方 Tacit Sync", "Official Tacit Sync"),
    "custom-sync": l("自建 Tacit Sync", "Self-hosted Tacit Sync"),
  };
  const mode = computed(() => draftMode() ?? savedMode());
  const address = computed(() =>
    mode() === "official-sync"
      ? OFFICIAL_SYNC_URL
      : (draft() ?? (savedMode() === "official-sync" ? "" : (settings()?.url ?? ""))),
  );
  const changed = computed(
    () => mode() !== savedMode() || (mode() !== "official-sync" && address() !== (settings()?.url ?? "")) || !!code(),
  );
  const waiting = computed(() => settings()?.devices.reduce((n, d) => n + Math.max(0, d.pending ?? 0), 0) ?? 0);
  const usage = () => settings()?.usage;
  const problem = () => settings() && words.connection(settings()!),
    retirement = () => settings() && words.retirement(settings()!);
  const count = (n: number, one: string, other: string) => n.toLocaleString(lang) + " " + (n === 1 ? one : other);
  const clear = () => {
    note.set(undefined);
    job.clear();
  };
  const revert = () =>
    batch(() => {
      draft.set(undefined);
      draftMode.set(undefined);
      code.set("");
      clear();
    });
  function perform(op: "test" | "save" | "disable") {
    if (job.busy()) return;
    const url = relayAddress(address());
    clear();
    if (op !== "disable" && !url) {
      note.set({ text: words.invalid, failed: true });
      return;
    }
    operation.set(op);
    void job.run(
      async () => {
        if (op === "test") return api.testRelay(url!);
        const now = await api.saveRelay(
          op === "disable"
            ? { mode: "off" }
            : mode() === "official-sync"
              ? { mode: "sync" }
              : { mode: "sync", url: url!, ...(code().trim() && { code: code().trim() }) },
        );
        if (op === "save" && !now.sync) throw new Error("Tacit Sync unavailable");
        return now;
      },
      (result) => {
        if ("mode" in result) {
          saved.set({ before: state.value(), now: result });
          revert();
          state.reload();
        } else
          note.set(
            result.tacit_sync === 1
              ? { text: l("连接测试通过。", "Connection test passed.") }
              : { text: l("该服务不支持 Tacit Sync。", "This server does not support Tacit Sync."), failed: true },
          );
      },
    );
  }
  const turnOff = () =>
    confirm({
      title: l("关闭中转信箱？", "Turn off the relay mailbox?"),
      message: l(
        "关闭后，设备只能通过直连同步，包括局域网或 Tailscale。旧信箱里的内容 7 天后清掉。",
        "Devices will need a direct connection, such as a local network or Tailscale, to sync. The old mailbox clears its contents after 7 days.",
      ),
      danger: true,
      label: l("关闭信箱", "Turn off mailbox"),
      submit: async () => perform("disable"),
    });
  return (
    <>
      <Setting
        title={l("中转信箱", "Relay mailbox")}
        icon="mailbox"
        detail={l(
          "首次配对后默认开启官方 Tacit Sync。设备无法直连时，信箱暂存加密记录，送达后即删除副本。",
          "Official Tacit Sync is on by default after the first pairing. If devices can’t connect directly, the mailbox holds encrypted records until delivery.",
        )}
      >
        {settings() ? (
          <>
            {settings()?.sync_pending ? (
              <Hint>{l("等待连接官方 Tacit Sync", "Waiting for official Tacit Sync")}</Hint>
            ) : configured() ? (
              <Hint>{settings()?.sync ? labels[savedMode()] : l("已配置", "Configured")}</Hint>
            ) : null}
            <Button
              id="relay-edit"
              label={
                editing()
                  ? l("收起设置", "Hide settings")
                  : configured() || settings()?.sync_pending
                    ? l("编辑信箱", "Edit mailbox")
                    : l("设置…", "Set up…")
              }
              onPress={() => editing.update((v) => !v)}
            />
          </>
        ) : !state.error() ? (
          <Hint>{l("正在读取信箱设置…", "Loading relay mailbox settings…")}</Hint>
        ) : null}
      </Setting>
      {expanded() ? (
        <Stack>
          <Setting title={l("信箱类型", "Mailbox type")}>
            <Choose
              id="relay-type"
              label={l("信箱类型", "Mailbox type")}
              value={mode()}
              disabled={job.busy()}
              items={Object.entries(labels).map(([value, title]) => ({ value, title }))}
              change={(value) => {
                draftMode.set(value as MailboxMode);
                code.set("");
                clear();
              }}
            />
          </Setting>
          {mode() === "custom-sync" ? (
            <>
              <Setting title={l("信箱地址", "Mailbox address")}>
                <Field
                  id="relay-address"
                  label={l("信箱地址", "Mailbox address")}
                  value={address()}
                  width={316}
                  placeholder="https://"
                  disabled={job.busy()}
                  change={(v) => {
                    if (v !== address()) code.set("");
                    draft.set(v);
                    clear();
                  }}
                />
              </Setting>
              <Setting title={l("开通码", "Activation code")}>
                <Field
                  id="relay-code"
                  label={l("开通码", "Activation code")}
                  secret
                  value={code()}
                  width={316}
                  placeholder={l("可留空", "Optional")}
                  disabled={job.busy()}
                  change={(v) => {
                    draftMode.set(mode());
                    draft.set(address());
                    code.set(v);
                    clear();
                  }}
                />
              </Setting>
            </>
          ) : null}
          <Hint>
            {l(
              "主电脑关机时，其他已授权的管理电脑也能搜到手机新增的可分享转写。待收副本端到端加密，最多保留 7 天。",
              "Other authorized admin computers can search new, shareable phone transcripts even when the main computer is off. Copies are end-to-end encrypted and held for up to 7 days until delivery.",
            )}
          </Hint>
          <Row wrap>
            <Space />
            {configured() && changed() ? (
              <Button
                id="relay-revert"
                label={l("撤销修改", "Revert changes")}
                disabled={job.busy()}
                onPress={revert}
              />
            ) : null}
            <Button
              id="relay-test"
              label={
                job.busy() && operation() === "test" ? l("正在测试…", "Testing…") : l("测试连接", "Test connection")
              }
              disabled={job.busy()}
              onPress={() => perform("test")}
            />
            {!settings()?.sync || changed() ? (
              <Button
                id="relay-save"
                kind="primary"
                label={job.busy() && operation() === "save" ? l("正在保存…", "Saving…") : t.save}
                disabled={job.busy()}
                onPress={() => perform("save")}
              />
            ) : null}
          </Row>
          {configured() ? (
            <>
              {settings()?.url && settings()?.url !== address() ? (
                <Setting title={l("当前地址", "Current address")} detail={settings()?.url ?? ""} />
              ) : null}
              {settings()?.last_fetch_at ? (
                <Setting title={l("上次取信", "Last retrieval")}>
                  <Hint>{words.when(settings()!.last_fetch_at!)}</Hint>
                </Setting>
              ) : null}
              {usage() ? (
                <Setting title={l("今天的信箱请求", "Mailbox requests today")}>
                  <Hint danger={!!usage()?.limited_at}>
                    {l(
                      usage()!.requests.toLocaleString(lang) +
                        " 次" +
                        (usage()!.limited_at ? "，已到信箱今天的上限" : ""),
                      count(usage()!.requests, "request", "requests") +
                        (usage()!.limited_at ? ", daily mailbox limit reached" : ""),
                    )}
                  </Hint>
                </Setting>
              ) : null}
              {waiting() > 0 ? (
                <Setting title={l("待取", "Awaiting retrieval")}>
                  <Hint>{l(waiting().toLocaleString(lang) + " 条", count(waiting(), "item", "items"))}</Hint>
                </Setting>
              ) : null}
            </>
          ) : null}
          {configured() || settings()?.sync_pending ? (
            <Row>
              <Button
                kind="danger"
                id="relay-off"
                label={l("关闭信箱", "Turn off mailbox")}
                disabled={job.busy()}
                onPress={turnOff}
              />
            </Row>
          ) : null}
        </Stack>
      ) : null}
      {problem() ? <Hint danger>{problem()}</Hint> : null}
      {retirement() ? <Hint>{retirement()}</Hint> : null}
      {state.error() ? (
        <Failure
          error={state.error()}
          fallback={l("暂时无法读取信箱设置。", "Can't read relay mailbox settings right now.")}
          retry={state.reload}
        />
      ) : null}
      {job.error() ? (
        <Hint danger>{words.failure(job.error())}</Hint>
      ) : note() ? (
        <Hint danger={note()?.failed}>{note()?.text}</Hint>
      ) : null}
    </>
  );
}
