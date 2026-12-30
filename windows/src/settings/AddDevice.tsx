import { deviceLabels } from "../deviceLabels";
import { useEffect, useState } from "react";
import { DesktopIcon, DeviceMobileIcon, WatchIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { QrCode } from "../QrCode";
import { noteDiagnosticButton } from "../report/actions";
import type { DeviceInvitation, RelaySettings } from "../settingsTypes";
import { CopyButton } from "../ui/CopyButton";
import { EnsoMark, InkSpecks } from "../ui/EnsoMark";
import { settingsWords } from "../words";
import { LinkRow, Message } from "./controls";
import { FirewallLine, keepsDevicesOut, type FirewallState } from "./Firewall";
import { deviceActionMessage } from "../deviceErrors";
import { useWatchPairing } from "./watchPairing";
import { WatchPairingContent, watchTitle } from "./WatchPairingContent";

const invitations = {
  phone: { role: "view", platforms: ["android"], lasts: 600_000 },
  computer: { role: "admin", platforms: ["mac", "windows"], lasts: 300_000 },
} as const;
type Kind = keyof typeof invitations | "watch";
type Invitation = DeviceInvitation & { kind: keyof typeof invitations; previous: Set<string> };

const announce = () => void api.refreshDeviceDiscovery?.().catch(() => {});

function countdown(remaining: number, lang: Lang) {
  const { l } = settingsWords(lang), minutes = Math.floor(remaining / 60), seconds = remaining % 60;
  if (!minutes) return l(`剩余 ${seconds} 秒`, `${seconds} sec remaining`);
  return seconds ? l(`剩余 ${minutes} 分 ${seconds} 秒`, `${minutes} min ${seconds} sec remaining`) : l(`剩余 ${minutes} 分钟`, `${minutes} min remaining`);
}

export function AddDevice({ lang, local, relay, watchGeneration, changed, close }: {
  lang: Lang; local: boolean; relay?: RelaySettings; watchGeneration?: number; changed: () => void; close: () => void;
}) {
  const t = settingsWords(lang), { l } = t;
  const [confirming, setConfirming] = useState(false);
  const [blocked, setBlocked] = useState<{ kind: Kind; state: FirewallState }>();
  const [invitation, setInvitation] = useState<Invitation>();
  const [connected, setConnected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const watch = useWatchPairing(local ? watchGeneration : undefined, changed, close);

  async function invite(kind: Kind) {
    setBusy(true);
    setError(undefined);
    try {
      // The invitation opens the port for other devices, and Windows would then ask in its own words, once. Ask first.
      const state = local ? await api.deviceFirewall().catch(() => "unknown" as const) : "allowed";
      if (keepsDevicesOut(state)) return setBlocked({ kind, state });
      setBlocked(undefined);
      if (kind === "watch") return void watch.start();
      // Read again, so a device that is here already is not taken for the new one.
      const { devices } = await api.deviceSettings();
      const created = await api.createDevicePairing(invitations[kind].role);
      if (!Number.isFinite(Date.parse(created.expires_at))) {
        setError(l("邀请有效期格式错误", "The invitation has an invalid expiration time"));
        return;
      }
      announce();
      setInvitation({ ...created, kind, previous: new Set(devices.map(device => device.id)) });
    } catch (cause) {
      setError(deviceActionMessage(cause, l("无法生成邀请，请重试。", "Couldn't create the invite. Try again."), lang));
    } finally { setBusy(false); }
  }

  // The Hub forgets an invitation that was used. The new device is the one with its role and system that was not here before.
  useEffect(() => {
    if (!invitation || connected) return;
    const { role, platforms, lasts } = invitations[invitation.kind];
    const issued = Math.floor(Date.parse(invitation.expires_at) / 1000) * 1000 - lasts;
    let active = true;
    const timer = window.setInterval(async () => {
      const latest = await api.deviceSettings().catch(() => undefined);
      if (!active || !latest || latest.pairing) return;
      const added = latest.devices.find(device => !invitation.previous.has(device.id) && device.role === role
        && platforms.some(platform => platform === device.platform) && Date.parse(device.paired_at) >= issued);
      if (!added) return;
      setConnected(deviceLabels(latest.devices, lang)(added.id));
      announce();
      changed();
    }, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [invitation, connected, changed, lang]);

  useEffect(() => {
    if (!connected) return;
    const timer = window.setTimeout(close, 1500);
    return () => window.clearTimeout(timer);
  }, [connected, close]);

  async function cancel() {
    if (busy) return;
    if (invitation && !connected) {
      setBusy(true);
      try {
        await api.cancelDevicePairing();
        announce();
      } catch (cause) {
        // An invitation that ran out may be gone already.
        if (Date.parse(invitation.expires_at) > Date.now()) {
          return setError(deviceActionMessage(cause, l("无法取消邀请，请重试。", "Couldn't cancel the invite. Try again."), lang));
        }
      } finally { setBusy(false); }
    }
    close();
  }

  const asksForAdmin = confirming && !invitation && !blocked;
  if (local && watchGeneration !== undefined && watch.status) {
    return <ConfirmDialog title={watchTitle(lang, watch.status)} hideTitle={watch.status.step.state === "paired"}
      close={watch.status.busy ? undefined : watch.cancel}>
      <WatchPairingContent lang={lang} status={watch.status} remaining={watch.remaining} countdown={countdown}
        approve={watch.approve} restart={watch.start} cancel={watch.cancel} close={close} />
    </ConfirmDialog>;
  }
  return <ConfirmDialog title={asksForAdmin ? l("授予管理权限？", "Grant management access?") : l("添加设备", "Add device")} close={() => void cancel()}>
    <div className="add-device">
      {connected ? <p className="pair-result" role="status">
        <span aria-hidden><EnsoMark size={36} duration={.72} delay={.26} join /><InkSpecks /></span>
        {l(`已连接 ${connected}`, `Connected to ${connected}`)}
      </p>
        : invitation ? <ActiveInvitation {...{ lang, invitation, relay, busy }} again={() => void invite(invitation.kind)} />
        : blocked ? <FirewallLine lang={lang} state={blocked.state} allow={async () => {
          await api.allowDevicePort();
          await invite(blocked.kind);
        }} />
        : confirming ? <p>{l("另一台电脑将获得管理权限，可以删除记录和修改设置。邀请有效期 5 分钟，配对后可改为查看。",
          "The other computer can delete records and change settings with management access. The invite expires in 5 minutes. After pairing, you can switch the computer to view access.")}</p>
        : <div className="card">
          <LinkRow icon={<DeviceMobileIcon size={20} className="muted" />} title={l("手机", "Phone")} disabled={busy}
            detail={l("在 Android 上看时间线，同步手机转写的文字", "View the timeline on Android and sync transcripts from your phone")}
            open={() => { noteDiagnosticButton("device.pair"); void invite("phone"); }} />
          {local && watchGeneration !== undefined && <LinkRow icon={<WatchIcon size={20} className="muted" />} title="Apple Watch" disabled={busy}
            detail={l("在这台电脑上转写手表的新录音", "Transcribe new watch recordings on this computer")}
            open={() => void invite("watch")} />}
          <LinkRow icon={<DesktopIcon size={20} className="muted" />} title={l("电脑（Mac 或 Windows）", "Computer (Mac or Windows)")} disabled={busy}
            detail={l("共用同一份记录", "Shares the same records")} open={() => { setError(undefined); setConfirming(true); }} />
        </div>}
      {error && <Message attention>{error}</Message>}
    </div>
    {!connected && <div className="dialog-actions">
      {asksForAdmin && <button type="button" className="button dialog-aside" disabled={busy} onClick={() => { setError(undefined); setConfirming(false); }}>{l("返回", "Back")}</button>}
      <button type="button" className="button" disabled={busy} onClick={() => void cancel()}>{t.cancel}</button>
      {asksForAdmin && <button type="button" className="button primary" disabled={busy}
        onClick={() => { noteDiagnosticButton("device.pair"); void invite("computer"); }}>{l("生成邀请", "Generate invite")}</button>}
    </div>}
  </ConfirmDialog>;
}

function ActiveInvitation({ lang, invitation, relay, busy, again }: {
  lang: Lang; invitation: Invitation; relay?: RelaySettings; busy: boolean; again: () => void;
}) {
  const { l } = settingsWords(lang);
  const left = () => Math.max(0, Math.ceil((Date.parse(invitation.expires_at) - Date.now()) / 1000));
  const [remaining, setRemaining] = useState(left);
  useEffect(() => {
    setRemaining(left());
    const timer = window.setInterval(() => setRemaining(left()), 1000);
    return () => window.clearInterval(timer);
  }, [invitation.expires_at]);
  if (!remaining) return <>
    <p>{l("邀请已过期", "Invite expired")}</p>
    <button type="button" className="button add-device-again" disabled={busy} onClick={again}>{l("重新生成", "Generate again")}</button>
  </>;
  return <>
    {invitation.kind === "phone" ? <>
      <QrCode value={invitation.uri} label={l("手机配对二维码", "Phone pairing QR code")}
        fallback={<Message>{l("二维码无法显示，请复制邀请链接。", "The QR code couldn't be displayed. Copy the invite link to continue.")}</Message>}>
        <p>{l("在手机的 Tacit 里打开「设置 › 连接电脑」，扫这个二维码。", "In Tacit on your phone, open Settings › Connect to a computer and scan this code.")}</p>
      </QrCode>
    </> : <p>{l("复制邀请链接，在另一台电脑的 Tacit 里打开「设置 › 设备 › 使用邀请链接」，粘贴进去。",
      "Copy the invite link. On the other computer, paste it in Tacit under Settings › Devices › Use invite link.")}</p>}
    {relay && <p className="row-sub">{relay.mode === "custom" ? l("不在同一个网络也能连上。", "You can pair even when the devices are on different networks.")
      : l("两台设备要连同一个 Wi-Fi，或在同一个 Tailscale 网络里。", "Both devices need to be on the same Wi-Fi or Tailscale network.")}</p>}
    <div className="invite-link">
      <CopyButton lang={lang} text={invitation.uri} label={l("复制邀请链接", "Copy invite link")} className="button" secret />
      <span className="row-sub mono-numbers">{countdown(remaining, lang)}</span>
    </div>
  </>;
}
