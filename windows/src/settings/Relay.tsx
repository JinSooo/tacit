import { MailboxIcon, PlugsConnectedIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { api, RequestError } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatDateTime, formatReadingDate, toDayKey } from "../dates";
import { formatTime, type Lang } from "../i18n";
import type { RelaySettings } from "../settingsTypes";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { Help, Message, Row, Section, unreadable } from "./controls";
import { serviceActionMessage } from "../deviceErrors";

type RelayResource = ReturnType<typeof useResource<RelaySettings>>;

/** Without another device there is nothing to connect, unless a mailbox is set up already. */
export function showsRelayConnections(canManage: boolean, otherDevices: number, relay?: RelaySettings, problem = false) {
  return !canManage || otherDevices > 0 || problem || relay?.mode === "custom" || Boolean(relay?.retiring.length);
}

/** Only the same computer may be reached without encryption on the way to the mailbox. */
export function relayAddress(input: string) {
  const address = input.trim();
  if (/[\s\\]/.test(address) || !URL.canParse(address)) return undefined;
  const { protocol, hostname, username, password, search, hash } = new URL(address);
  const allowed = protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname));
  return allowed && !username && !password && !search && !hash ? address : undefined;
}

export function RelayConnections({ lang, canManage, otherDevices, state }: {
  lang: Lang; canManage: boolean; otherDevices: number; state: RelayResource;
}) {
  const { l } = settingsWords(lang);
  const [instructions, showInstructions] = useState(false);
  if (!showsRelayConnections(canManage, otherDevices, state.data, Boolean(state.error))) return null;
  return <Section title={l("跨网连接", "Connections across networks")}>
    <Row icon={<PlugsConnectedIcon size={19} />} title="Tailscale">
      <button type="button" className="button" aria-expanded={instructions} onClick={() => showInstructions(!instructions)}>
        {instructions ? l("收起说明", "Hide instructions") : l("设置方法", "Setup instructions")}
      </button>
    </Row>
    {instructions && <Message>{l(
      "在手机和电脑上打开 Tailscale，加入同一网络并允许两台设备互访。电脑在线时，用「添加设备」生成的邀请照常配对。已配对的手机可在「直连地址」填写电脑的 Tailscale 地址和设备端口，默认端口为 47824。",
      "Open Tailscale on the phone and computer, join the same network, and allow both devices to reach each other. While the computer is online, use the invite from Add device to pair. On a paired phone, enter the computer’s Tailscale address and device port under Direct address, using 47824 if the computer still uses the default.",
    )}</Message>}
    {canManage && <Mailbox lang={lang} state={state} />}
  </Section>;
}

function relayWords(lang: Lang) {
  const { l } = settingsWords(lang);
  const unreachable = l("连不上信箱，请检查地址和网络。", "Can't reach the mailbox. Check the address and your network.");
  const date = (value: string) => formatReadingDate(new Date(value), lang);
  return {
    invalid: l("请输入有效的 HTTPS 信箱地址，本机可用 HTTP。", "Enter a valid HTTPS mailbox address. Localhost can use HTTP."),
    failure(cause: unknown) {
      const request = cause instanceof RequestError ? cause : undefined;
      const message = serviceActionMessage(request?.serviceCode, lang);
      if (message) return message;
      switch (request?.status) {
        case 0: return l("暂时无法与后台服务通信，请稍后再试。", "Can't reach the background service. Try again shortly.");
        case 400: return l("地址无效，或该服务不支持 Tacit Sync。", "Enter a valid address for a server that supports Tacit Sync.");
        case 403: return l("开通码不正确，请检查后再试。", "Check the activation code and try again.");
        case 429: return l("信箱请求次数已达今天的上限，请明天再试。", "The mailbox reached its daily request limit. Try again tomorrow.");
        case 502: return unreachable;
        case 503: return l("后台服务正忙，请稍后再试。", "The background service is busy. Try again shortly.");
        case 507: return l("信箱空间已满，请腾出空间后再试。", "The mailbox is full. Free up space and try again.");
        default: return l("信箱操作失败，请稍后再试。", "The mailbox operation failed. Try again shortly.");
      }
    },
    /** A mailbox that limits requests says so, or people would look for a mistake in the address. */
    connection({ mode, connected, paused_until: until }: RelaySettings) {
      if (mode !== "custom") return undefined;
      if (until && Date.parse(until) > Date.now()) {
        const tomorrow = toDayKey(new Date(until)) !== toDayKey(), time = formatTime(until, lang);
        return l(`信箱暂时限流，${tomorrow ? "明天 " : ""}${time} 再试。`, `The mailbox is limiting requests. Try again ${tomorrow ? "tomorrow at" : "at"} ${time}.`);
      }
      return connected ? undefined : unreachable;
    },
    when: (value: string) => formatDateTime(value, lang),
    retirement({ retiring }: RelaySettings) {
      const last = retiring.flatMap(space => space.retire_at ?? []).sort().at(-1);
      return last && l(`旧信箱保留到 ${date(last)}`, `The old mailbox will be kept until ${date(last)}.`);
    },
  };
}

export const OFFICIAL_SYNC_URL = "https://sync.tacit.jinso.top";
type MailboxMode = "official-sync" | "custom-sync";

function Mailbox({ lang, state }: { lang: Lang; state: RelayResource }) {
  const t = settingsWords(lang), words = relayWords(lang);
  const { l } = t;
  const title = l("中转信箱", "Relay mailbox");
  const [saved, setSaved] = useState<{ before?: RelaySettings; now: RelaySettings }>();
  const settings = saved && saved.before === state.data ? saved.now : state.data;
  const [editing, setEditing] = useState(false);
  // Undefined shows the saved address. Typing a code keeps the address it is meant for.
  const [draft, setDraft] = useState<string>();
  const [draftMode, setDraftMode] = useState<MailboxMode>();
  const [code, setCode] = useState("");
  const [action, setAction] = useState<"test" | "save" | "disable">();
  const [note, setNote] = useState<{ text: string; failed?: boolean }>();
  const [confirm, setConfirm] = useState(false);
  const configured = settings?.mode === "custom";
  const savedMode: MailboxMode = settings?.sync && settings.url !== OFFICIAL_SYNC_URL ? "custom-sync" : "official-sync";
  const labels = {
    "official-sync": l("官方 Tacit Sync", "Official Tacit Sync"),
    "custom-sync": l("自建 Tacit Sync", "Self-hosted Tacit Sync"),
  };
  const mode = draftMode ?? savedMode;
  const address = mode === "official-sync" ? OFFICIAL_SYNC_URL : draft ?? (savedMode === "official-sync" ? "" : settings?.url ?? "");
  const changed = mode !== savedMode || (mode !== "official-sync" && address !== (settings?.url ?? "")) || Boolean(code);
  const canSave = !settings?.sync || changed;

  function revert() {
    setDraft(undefined);
    setDraftMode(undefined);
    setCode("");
    setNote(undefined);
  }
  const busy = Boolean(action);
  const problem = settings && words.connection(settings), retirement = settings && words.retirement(settings);

  async function perform(operation: "test" | "save" | "disable") {
    const url = relayAddress(address);
    if (operation !== "disable" && !url) return setNote({ text: words.invalid, failed: true });
    setAction(operation);
    setNote(undefined);
    try {
      if (operation === "test") {
        const result = await api.testRelay(url!);
        if (result.tacit_sync !== 1) return setNote({ text: l("该服务不支持 Tacit Sync。", "This server does not support Tacit Sync."), failed: true });
        setNote({ text: l("连接测试通过。", "Connection test passed.") });
      } else {
        const now = await api.saveRelay(operation === "disable" ? { mode: "off" }
          : mode === "official-sync" ? { mode: "sync" }
          : { mode: "sync", url: url!, ...(code.trim() && { code: code.trim() }) });
        if (operation === "save" && !now.sync) throw new Error("Tacit Sync unavailable");
        setSaved({ before: state.data, now });
        revert();
      }
    } catch (cause) {
      setNote({ text: words.failure(cause), failed: true });
    } finally { setAction(undefined); }
  }

  return <>
    <Row icon={<MailboxIcon size={19} />} title={title} help={<Help lang={lang} label={title}>{l(
      "首次配对后默认开启官方 Tacit Sync。设备无法直连时，信箱暂存加密记录，送达后即删除副本。",
      "Official Tacit Sync is on by default after the first pairing. If devices can’t connect directly, the mailbox holds encrypted records until delivery.",
    )}</Help>}>
      {settings ? <>
        {settings.sync_pending ? <span className="muted">{l("等待连接官方 Tacit Sync", "Waiting for official Tacit Sync")}</span>
          : configured && <span className="muted">{settings.sync ? labels[savedMode] : l("已配置", "Configured")}</span>}
        <button type="button" className="button" aria-expanded={editing} onClick={() => setEditing(!editing)}>
          {editing ? l("收起设置", "Hide settings") : configured || settings.sync_pending ? l("编辑信箱", "Edit mailbox") : l("设置…", "Set up…")}
        </button>
      </> : !state.error && <span className="muted">{l("正在读取信箱设置…", "Loading relay mailbox settings…")}</span>}
    </Row>
    {settings && editing && <>
      <Row title={l("信箱类型", "Mailbox type")}>
        <select aria-label={l("信箱类型", "Mailbox type")} value={mode} disabled={busy}
          onChange={event => { setDraftMode(event.target.value as MailboxMode); setCode(""); setNote(undefined); }}>
          <option value="official-sync">{labels["official-sync"]}</option>
          <option value="custom-sync">{labels["custom-sync"]}</option>
        </select>
      </Row>
      {mode !== "official-sync" && <Row title={l("信箱地址", "Mailbox address")}>
        <input type="url" aria-label={l("信箱地址", "Mailbox address")} placeholder="https://" value={address} disabled={busy}
          onChange={event => { setDraft(event.target.value); setNote(undefined); }} />
      </Row>}
      {mode === "custom-sync" && <Row title={l("开通码", "Activation code")}>
        <input type="password" aria-label={l("开通码", "Activation code")} placeholder={l("可留空", "Optional")} value={code} disabled={busy}
          onChange={event => { setDraft(address); setCode(event.target.value); setNote(undefined); }} />
      </Row>}
      <Message>{l("主电脑关机时，其他已授权的管理电脑也能搜到手机新增的可分享转写。待收副本端到端加密，最多保留 7 天。",
        "Other authorized admin computers can search new, shareable phone transcripts even when the main computer is off. Copies are end-to-end encrypted and held for up to 7 days until delivery.")}</Message>
      <div className="remote-actions">
        {configured && changed && <button type="button" className="button" disabled={busy} onClick={revert}>
          {l("撤销修改", "Revert changes")}</button>}
        <button type="button" className="button" disabled={busy} onClick={() => void perform("test")}>
          {action === "test" ? l("正在测试…", "Testing…") : l("测试连接", "Test connection")}</button>
        {canSave && <button type="button" className="button" disabled={busy} onClick={() => void perform("save")}>
          {action === "save" ? l("正在保存…", "Saving…") : t.save}</button>}
      </div>
      {configured && <MailboxUse lang={lang} settings={settings} address={address} words={words} />}
      {(configured || settings.sync_pending) && <Row title="">
        <button type="button" className="button attention" disabled={busy} onClick={() => setConfirm(true)}>{l("关闭信箱", "Turn off mailbox")}</button>
      </Row>}
    </>}
    {problem && <Message attention>{problem}</Message>}
    {retirement && <Message>{retirement}</Message>}
    {Boolean(state.error) && <Message attention>{unreadable(state.error, l("暂时无法读取信箱设置。", "Can't read relay mailbox settings right now."), lang)}</Message>}
    {note && <Message attention={note.failed}>{note.text}</Message>}
    {confirm && <ConfirmDialog title={l("关闭中转信箱？", "Turn off the relay mailbox?")} close={() => setConfirm(false)}>
      <p>{l("关闭后，设备只能通过直连同步，包括局域网或 Tailscale。旧信箱里的内容 7 天后清掉。",
        "Devices will need a direct connection, such as a local network or Tailscale, to sync. The old mailbox clears its contents after 7 days.")}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => setConfirm(false)}>{t.cancel}</button>
        <button type="button" className="button attention" onClick={() => { setConfirm(false); void perform("disable"); }}>{l("关闭信箱", "Turn off mailbox")}</button>
      </div>
    </ConfirmDialog>}
  </>;
}

function MailboxUse({ lang, settings, address, words }: { lang: Lang; settings: RelaySettings; address: string; words: ReturnType<typeof relayWords> }) {
  const { l } = settingsWords(lang);
  const { url, last_fetch_at: fetched, usage, devices } = settings;
  const waiting = devices.reduce((total, device) => total + Math.max(0, device.pending ?? 0), 0);
  const count = (n: number, one: string, other: string) => `${n.toLocaleString(lang)} ${n === 1 ? one : other}`;
  return <>
    {url && url !== address && <Row title={l("当前地址", "Current address")}><code>{url}</code></Row>}
    {fetched && <Row title={l("上次取信", "Last retrieval")}><span className="muted mono-numbers">{words.when(fetched)}</span></Row>}
    {usage && <Row title={l("今天的信箱请求", "Mailbox requests today")}><span className={usage.limited_at ? "attention mono-numbers" : "muted mono-numbers"}>
      {l(`${usage.requests.toLocaleString(lang)} 次${usage.limited_at ? "，已到信箱今天的上限" : ""}`,
        count(usage.requests, "request", "requests") + (usage.limited_at ? ", daily mailbox limit reached" : ""))}</span></Row>}
    {waiting > 0 && <Row title={l("待取", "Awaiting retrieval")}><span className="muted mono-numbers">
      {l(`${waiting.toLocaleString(lang)} 条`, count(waiting, "item", "items"))}</span></Row>}
  </>;
}
