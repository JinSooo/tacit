import { onMac } from "../bridge";
import { cleanup, computed, effect, signal } from "nsh";
import { api } from "../api";
import { deviceActionMessage } from "../deviceErrors";
import { deviceLabels } from "../deviceLabels";
import type { Lang } from "../i18n";
import { QrCode } from "../QrCode";
import { noteDiagnosticButton } from "../report/diagnostic";
import { lang as language, t as l } from "../session";
import type { DeviceInvitation, RelaySettings } from "../settingsTypes";
import { Button, Copy, Group, Hint, Label, Modal, Row, ServiceIcon, Setting, Space } from "../ui/Controls";
import { visible } from "../useResource";
import { settingsWords } from "../words";
import { FirewallLine, keepsDevicesOut, type FirewallState } from "./Firewall";
import { watchPairing } from "./watchPairing";
import { WatchPairingContent } from "./WatchPairingContent";

const invitations = {
  phone: { role: "view", platforms: ["android"], lasts: 600_000 },
  computer: { role: "admin", platforms: ["mac", "windows"], lasts: 300_000 },
} as const;
type Kind = keyof typeof invitations | "watch";
type Invitation = DeviceInvitation & { kind: keyof typeof invitations; previous: Set<string> };

const announce = () => void api.refreshDeviceDiscovery?.().catch(() => {});

function countdown(remaining: number, lang: Lang) {
  const { l } = settingsWords(lang),
    minutes = Math.floor(remaining / 60),
    seconds = remaining % 60;
  if (!minutes) return l(`剩余 ${seconds} 秒`, `${seconds} sec remaining`);
  return seconds
    ? l(`剩余 ${minutes} 分 ${seconds} 秒`, `${minutes} min ${seconds} sec remaining`)
    : l(`剩余 ${minutes} 分钟`, `${minutes} min remaining`);
}

export function AddDevice(p: {
  local: boolean;
  relay?: RelaySettings;
  watchGeneration?: number;
  changed: () => void;
  close: () => void;
}) {
  const lang = language(),
    t = settingsWords(lang);
  const confirming = signal(false),
    blocked = signal<{ kind: Kind; state: FirewallState }>(),
    invitation = signal<Invitation>();
  const connected = signal<string>(),
    busy = signal(false),
    error = signal<string>();
  const watch = watchPairing(p.local ? p.watchGeneration : undefined, p.changed, p.close);
  let live = true;
  cleanup(() => {
    live = false;
  });
  async function invite(kind: Kind) {
    if (!live || busy()) return;
    busy.set(true);
    error.set(undefined);
    try {
      const state = p.local && !onMac() ? await api.deviceFirewall().catch(() => "unknown" as const) : "allowed";
      if (!live) return;
      if (keepsDevicesOut(state)) {
        blocked.set({ kind, state });
        return;
      }
      blocked.set(undefined);
      if (kind === "watch") return void watch.start();
      const { devices } = await api.deviceSettings();
      if (!live) return;
      const created = await api.createDevicePairing(invitations[kind].role);
      if (!live) return;
      if (!Number.isFinite(Date.parse(created.expires_at))) {
        error.set(l("邀请有效期格式错误", "The invitation has an invalid expiration time"));
        return;
      }
      announce();
      invitation.set({ ...created, kind, previous: new Set(devices.map((device) => device.id)) });
    } catch (cause) {
      if (live)
        error.set(
          deviceActionMessage(cause, l("无法生成邀请，请重试。", "Couldn't create the invite. Try again."), lang),
        );
    } finally {
      if (live) busy.set(false);
    }
  }

  effect(() => {
    const current = invitation();
    if (!current || connected() || !visible()) return;
    const { role, platforms, lasts } = invitations[current.kind];
    const issued = Math.floor(Date.parse(current.expires_at) / 1000) * 1000 - lasts;
    let active = true,
      reading = false;
    const timer = setInterval(async () => {
      if (reading || busy()) return;
      reading = true;
      const latest = await api.deviceSettings().catch(() => undefined);
      reading = false;
      if (!active || busy() || !latest || latest.pairing) return;
      const added = latest.devices.find(
        (device) =>
          !current.previous.has(device.id) &&
          device.role === role &&
          platforms.some((platform) => platform === device.platform) &&
          Date.parse(device.paired_at) >= issued,
      );
      if (!added) return;
      connected.set(deviceLabels(latest.devices, lang)(added.id));
      announce();
      p.changed();
    }, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  });
  effect(() => {
    if (!connected()) return;
    const timer = setTimeout(p.close, 1500);
    return () => clearTimeout(timer);
  });

  async function cancel() {
    if (!live || busy()) return;
    const current = invitation();
    if (current && !connected()) {
      busy.set(true);
      try {
        await api.cancelDevicePairing();
        announce();
      } catch (cause) {
        if (Date.parse(current.expires_at) > Date.now()) {
          error.set(
            deviceActionMessage(cause, l("无法取消邀请，请重试。", "Couldn't cancel the invite. Try again."), lang),
          );
          return;
        }
      } finally {
        busy.set(false);
      }
    }
    if (live) p.close();
  }
  const asksForAdmin = computed(() => confirming() && !invitation() && !blocked());
  const make = (kind: Kind) => {
    noteDiagnosticButton("device.pair");
    void invite(kind);
  };
  return (
    <>
      {watch.status() ? (
        <WatchPairingContent watch={watch} close={p.close} />
      ) : (
        <Modal
          id="invite-dialog"
          title={asksForAdmin() ? l("授予管理权限？", "Grant management access?") : l("添加设备", "Add device")}
          busy={busy()}
          close={() => void cancel()}
          footer={
            connected() ? undefined : (
              <Row>
                {asksForAdmin() ? (
                  <Button
                    label={l("返回", "Back")}
                    disabled={busy()}
                    onPress={() => {
                      error.set(undefined);
                      confirming.set(false);
                    }}
                  />
                ) : null}
                <Space />
                <Button id="invite-cancel" disabled={busy()} label={t.cancel} onPress={() => void cancel()} />
                {asksForAdmin() ? (
                  <Button
                    kind="primary"
                    id="make-admin"
                    label={l("生成邀请", "Generate invite")}
                    disabled={busy()}
                    onPress={() => make("computer")}
                  />
                ) : null}
              </Row>
            )
          }
        >
          {connected() ? (
            <Row>
              <ServiceIcon id="tacit" size={36} />
              <Label bold tone="accent">
                {l("已连接 " + connected(), "Connected to " + connected())}
              </Label>
            </Row>
          ) : blocked() ? (
            <FirewallLine
              state={blocked()!.state}
              allow={async () => {
                const kind = blocked()!.kind;
                await api.allowDevicePort();
                await invite(kind);
              }}
            />
          ) : invitation() ? (
            <ActiveInvitation
              invitation={invitation()!}
              relay={p.relay}
              busy={busy()}
              again={() => void invite(invitation()!.kind)}
            />
          ) : confirming() ? (
            <Label>
              {l(
                "另一台电脑将获得管理权限，可以删除记录和修改设置。邀请有效期 5 分钟，配对后可改为查看。",
                "The other computer can delete records and change settings with management access. The invite expires in 5 minutes. After pairing, you can switch the computer to view access.",
              )}
            </Label>
          ) : (
            <Group rows>
              <Setting
                id="invite-phone"
                icon="device-mobile"
                title={l("手机", "Phone")}
                disabled={busy()}
                detail={l(
                  "在 Android 上看时间线，同步手机转写的文字",
                  "View the timeline on Android and sync transcripts from your phone",
                )}
                onPress={() => make("phone")}
              />
              {p.local && p.watchGeneration !== undefined ? (
                <Setting
                  id="invite-watch"
                  icon="watch"
                  title="Apple Watch"
                  disabled={busy()}
                  detail={l("在这台电脑上转写手表的新录音", "Transcribe new watch recordings on this computer")}
                  onPress={() => void invite("watch")}
                />
              ) : null}
              <Setting
                id="invite-computer"
                icon="desktop"
                title={l("电脑（Mac 或 Windows）", "Computer (Mac or Windows)")}
                disabled={busy()}
                detail={l("共用同一份记录", "Shares the same records")}
                onPress={() => {
                  error.set(undefined);
                  confirming.set(true);
                }}
              />
            </Group>
          )}
          {error() ? <Hint danger>{error()}</Hint> : null}
        </Modal>
      )}
    </>
  );
}

function ActiveInvitation(p: { invitation: Invitation; relay?: RelaySettings; busy: boolean; again: () => void }) {
  const time = signal(Date.now());
  const timer = setInterval(() => time.set(Date.now()), 1000);
  cleanup(() => clearInterval(timer));
  const remaining = computed(() => Math.max(0, Math.ceil((Date.parse(p.invitation.expires_at) - time()) / 1000)));
  return (
    <>
      {!remaining() ? (
        <>
          <Label>{l("邀请已过期", "Invite expired")}</Label>
          <Button id="invite-again" label={l("重新生成", "Generate again")} disabled={p.busy} onPress={p.again} />
        </>
      ) : (
        <>
          {p.invitation.kind === "phone" ? (
            <QrCode
              value={p.invitation.uri}
              label={l("手机配对二维码", "Phone pairing QR code")}
              fallback={
                <Hint>
                  {l(
                    "二维码无法显示，请复制邀请链接。",
                    "The QR code couldn't be displayed. Copy the invite link to continue.",
                  )}
                </Hint>
              }
            >
              <Label>
                {l(
                  "在手机的 Tacit 里打开「设置 › 连接电脑」，扫这个二维码。",
                  "In Tacit on your phone, open Settings › Connect to a computer and scan this code.",
                )}
              </Label>
            </QrCode>
          ) : (
            <Label>
              {l(
                "复制邀请链接，在另一台电脑的 Tacit 里打开「设置 › 设备 › 使用邀请链接」，粘贴进去。",
                "Copy the invite link. On the other computer, paste it in Tacit under Settings › Devices › Use invite link.",
              )}
            </Label>
          )}
          {p.relay ? (
            <Hint>
              {p.relay.mode === "custom"
                ? l("不在同一个网络也能连上。", "You can pair even when the devices are on different networks.")
                : l(
                    "两台设备要连同一个 Wi-Fi，或在同一个 Tailscale 网络里。",
                    "Both devices need to be on the same Wi-Fi or Tailscale network.",
                  )}
            </Hint>
          ) : null}
          <Row>
            <Copy id="copy-invitation" secret value={p.invitation.uri} label={l("复制邀请链接", "Copy invite link")} />
            <Space />
            <Hint>{countdown(remaining(), language())}</Hint>
          </Row>
        </>
      )}
    </>
  );
}
