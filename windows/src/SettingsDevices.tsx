import { useEffect, useState } from "react";
import { DesktopIcon, DeviceMobileIcon, LaptopIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { QrCode } from "./QrCode";
import { CopyButton, dateTime, Row, Section, SettingsError } from "./SettingsControls";
import type { DeviceInfo, DeviceInvitation, DeviceRole, DeviceSettings } from "./settingsTypes";
import { useResource } from "./useResource";
import { settingsWords } from "./words";

type InviteStep = "type" | "confirm-admin" | "active";
interface ActiveInvite {
  invitation: DeviceInvitation;
  role: "view" | "admin";
  kind: "phone" | "computer";
  previousIds: Set<string>;
}

function roleLabel(role: DeviceRole, lang: Lang): string {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  switch (role) {
    case "admin": return l("管理", "Admin");
    case "view": return l("查看", "View");
    case "collect": return l("仅同步记录", "Collect only");
    case "agent": return l("AI 工具", "AI tool");
  }
}

function offeredRoles(device: DeviceInfo): DeviceRole[] {
  if (device.platform === "android") return ["view", "collect"];
  if (device.platform === "mac" || device.platform === "windows") {
    return device.role === "admin" ? ["admin", "view", "collect"] : ["view", "collect"];
  }
  return [device.role];
}

function DeviceIcon({ platform }: { platform: string }) {
  if (platform === "android") return <DeviceMobileIcon size={16} aria-hidden />;
  if (platform === "mac") return <LaptopIcon size={16} aria-hidden />;
  return <DesktopIcon size={16} aria-hidden />;
}

export function SettingsDevices({ lang, ready, revision }: { lang: Lang; ready: boolean; revision: number }) {
  const t = settingsWords(lang);
  const l = t.l;
  const [refreshTick, setRefreshTick] = useState(0);
  const { data, error } = useResource("device-settings:" + revision, api.deviceSettings, 15_000, ready, refreshTick);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [demoteTarget, setDemoteTarget] = useState<{ device: DeviceInfo; role: DeviceRole } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<DeviceInfo | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [inviteStep, setInviteStep] = useState<InviteStep>("type");
  const [activeInvite, setActiveInvite] = useState<ActiveInvite | null>(null);
  const [connectedName, setConnectedName] = useState<string | null>(null);
  const [remainingSec, setRemainingSec] = useState(0);
  const [sheetError, setSheetError] = useState<string | null>(null);

  // Reset modal state on backend switch.
  useEffect(() => {
    setAddOpen(false);
    setActiveInvite(null);
    setConnectedName(null);
    setDemoteTarget(null);
    setRemoveTarget(null);
    setActionError(null);
  }, [revision]);

  // Countdown timer for active invitation.
  useEffect(() => {
    if (!activeInvite) return;
    const expiresMs = Date.parse(activeInvite.invitation.expires_at);
    const update = () => setRemainingSec(Math.max(0, Math.ceil((expiresMs - Date.now()) / 1000)));
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [activeInvite]);

  // Poll every 2 seconds while waiting for a newly paired device.
  useEffect(() => {
    if (!activeInvite || connectedName || !ready) return;
    let active = true;
    const poll = async () => {
      try {
        const latest = await api.deviceSettings();
        if (!active) return;
        const durationMs = activeInvite.role === "admin" ? 300_000 : 600_000;
        const issuedAt = Math.floor(Date.parse(activeInvite.invitation.expires_at) / 1000) * 1000 - durationMs;
        if (latest.pairing === null) {
          const matched = latest.devices.find(dev => {
            if (activeInvite.previousIds.has(dev.id) || dev.role !== activeInvite.role) return false;
            const platformOk = activeInvite.kind === "computer"
              ? dev.platform === "mac" || dev.platform === "windows"
              : dev.platform === "android";
            return platformOk && Date.parse(dev.paired_at) >= issuedAt;
          });
          if (matched) {
            setConnectedName(matched.name);
            setRefreshTick(n => n + 1);
            window.setTimeout(() => {
              if (!active) return;
              setAddOpen(false);
              setActiveInvite(null);
              setConnectedName(null);
            }, 1500);
          }
        }
      } catch {
        // Keep polling while invitation is open.
      }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [activeInvite, connectedName, ready]);

  if (!ready) return null;
  if (error && !data) {
    return <Section title={l("设备", "Devices")}><SettingsError lang={lang} /></Section>;
  }
  if (!data) return null;

  const displayed = displayedDevices(data);

  async function applyRole(device: DeviceInfo, role: DeviceRole) {
    setBusy(true);
    setActionError(null);
    try {
      await api.updateDeviceRole(device.id, role);
      setDemoteTarget(null);
      setRefreshTick(n => n + 1);
    } catch {
      setDemoteTarget(null);
      setActionError(l("更改设备权限失败。", "Failed to change device role."));
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemove(device: DeviceInfo) {
    setBusy(true);
    setActionError(null);
    try {
      await api.removeDevice(device.id);
      setRemoveTarget(null);
      setRefreshTick(n => n + 1);
    } catch {
      setRemoveTarget(null);
      setActionError(l("移除设备失败。不能移除最后一台管理设备。", "Failed to remove device. The last admin device cannot be removed."));
    } finally {
      setBusy(false);
    }
  }

  async function startInvite(role: "view" | "admin", kind: "phone" | "computer") {
    setBusy(true);
    setSheetError(null);
    try {
      const before = await api.deviceSettings();
      const invitation = await api.createDevicePairing(role);
      setActiveInvite({
        invitation,
        role,
        kind,
        previousIds: new Set(before.devices.map(d => d.id)),
      });
      setConnectedName(null);
      setInviteStep("active");
    } catch {
      setSheetError(l("无法生成邀请链接，请稍后重试。", "Could not generate an invitation link. Try again later."));
    } finally {
      setBusy(false);
    }
  }

  async function closeAddModal() {
    if (busy) return;
    if (activeInvite && !connectedName) {
      setBusy(true);
      try {
        await api.cancelDevicePairing();
      } catch {
        // Ignore cancel failure when closing.
      } finally {
        setBusy(false);
      }
    }
    setAddOpen(false);
    setActiveInvite(null);
    setConnectedName(null);
    setInviteStep("type");
    setSheetError(null);
  }

  const mm = String(Math.floor(remainingSec / 60)).padStart(2, "0");
  const ss = String(remainingSec % 60).padStart(2, "0");

  return <>
    <Section title={l("设备", "Devices")}>
      {displayed.length === 0 ? (
        <Row title={l("还没有配对其他设备", "No other paired devices yet")} />
      ) : (
        displayed.map(device => {
          const isCurrent = device.id === data.current_device_id;
          const roles = offeredRoles(device);
          const subtitle = [
            device.records > 0 ? l(`${device.records.toLocaleString()} 条记录`, `${device.records.toLocaleString()} records`) : null,
            device.last_seen ? `${l("最近活跃", "Last seen")} ${dateTime(device.last_seen, lang)}` : null,
          ].filter(Boolean).join(" · ");

          return (
            <Row
              key={device.id}
              title={
                <span className="device-title">
                  <DeviceIcon platform={device.platform} />
                  <span>{device.name}</span>
                </span>
              }
              detail={subtitle}
            >
              {isCurrent && <span className="muted">{l("本机", "This computer")} · {roleLabel(device.role, lang)}</span>}
              {!isCurrent && roles.length > 1 && (
                <select
                  aria-label={l(`${device.name} 权限`, `Role for ${device.name}`)}
                  value={device.role}
                  disabled={busy}
                  onChange={event => {
                    const nextRole = event.target.value as DeviceRole;
                    if (device.role === "admin" && nextRole !== "admin") {
                      setDemoteTarget({ device, role: nextRole });
                    } else {
                      void applyRole(device, nextRole);
                    }
                  }}
                >
                  {roles.map(r => <option key={r} value={r}>{roleLabel(r, lang)}</option>)}
                </select>
              )}
              {!isCurrent && (
                <button
                  type="button"
                  className="text-button attention"
                  disabled={busy}
                  onClick={() => setRemoveTarget(device)}
                >
                  {l("移除", "Remove")}
                </button>
              )}
            </Row>
          );
        })
      )}
      <div className="remote-actions">
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={() => {
            setInviteStep("type");
            setActiveInvite(null);
            setConnectedName(null);
            setSheetError(null);
            setAddOpen(true);
          }}
        >
          {l("添加设备", "Add device")}
        </button>
      </div>
      {actionError && <p className="settings-message attention" role="alert">{actionError}</p>}
    </Section>

    {demoteTarget && (
      <ConfirmDialog
        title={l(`取消 ${demoteTarget.device.name} 的管理权限？`, `Remove admin access for ${demoteTarget.device.name}?`)}
        close={() => { if (!busy) setDemoteTarget(null); }}
      >
        <p>
          {l(
            "改成较低权限后，这台设备不能再修改设置或删除记录，也不能远程升回管理权限。",
            "After lowering its role, this device can no longer change settings or delete records, and cannot be promoted back to admin remotely.",
          )}
        </p>
        <div className="dialog-actions">
          <button type="button" className="text-button neutral" disabled={busy} onClick={() => setDemoteTarget(null)}>{t.cancel}</button>
          <button type="button" className="text-button attention" disabled={busy} onClick={() => void applyRole(demoteTarget.device, demoteTarget.role)}>
            {l(`改为${roleLabel(demoteTarget.role, lang)}`, `Change to ${roleLabel(demoteTarget.role, lang)}`)}
          </button>
        </div>
      </ConfirmDialog>
    )}

    {removeTarget && (
      <ConfirmDialog
        title={l(`移除 ${removeTarget.name}？`, `Remove ${removeTarget.name}?`)}
        close={() => { if (!busy) setRemoveTarget(null); }}
      >
        <p>
          {l(
            "移除后这台设备将立即失去连接权限，已同步过来的记录会保留。",
            "This device will immediately lose access. Records already synced from it will stay.",
          )}
        </p>
        <div className="dialog-actions">
          <button type="button" className="text-button neutral" disabled={busy} onClick={() => setRemoveTarget(null)}>{t.cancel}</button>
          <button type="button" className="text-button attention" disabled={busy} onClick={() => void confirmRemove(removeTarget)}>
            {l("移除", "Remove")}
          </button>
        </div>
      </ConfirmDialog>
    )}

    {addOpen && (
      <ConfirmDialog title={l("添加设备", "Add device")} close={() => void closeAddModal()}>
        {inviteStep === "type" && (
          <div className="invite-choices">
            <p className="muted">{l("选择要连接的设备类型：", "Choose the device to connect:")}</p>
            <button
              type="button"
              className="invite-choice"
              disabled={busy}
              onClick={() => void startInvite("view", "phone")}
            >
              <DeviceMobileIcon size={20} aria-hidden />
              <span>
                <strong>{l("手机", "Phone")}</strong>
                <span className="row-sub">{l("扫码后可查看时间线、同步手机转写", "Scan to view the timeline and sync transcripts")}</span>
              </span>
            </button>
            <button
              type="button"
              className="invite-choice"
              disabled={busy}
              onClick={() => {
                setSheetError(null);
                setInviteStep("confirm-admin");
              }}
            >
              <DesktopIcon size={20} aria-hidden />
              <span>
                <strong>{l("另一台电脑（Mac 或 Windows）", "Another computer (Mac or Windows)")}</strong>
                <span className="row-sub">{l("生成一次性管理邀请链接，连接后共享同一条时间线", "Generate a one-time admin invitation link to share one timeline")}</span>
              </span>
            </button>
            {sheetError && <p className="attention" role="alert">{sheetError}</p>}
            <div className="dialog-actions">
              <button type="button" className="text-button neutral" disabled={busy} onClick={() => void closeAddModal()}>{t.cancel}</button>
            </div>
          </div>
        )}

        {inviteStep === "confirm-admin" && (
          <div className="invite-choices">
            <p>
              {l(
                "管理邀请链接有效期为 5 分钟，对方连接后可以查看所有记录、修改 AI 模型和设备设置。只发给你自己的另一台电脑。",
                "An admin invitation link expires in 5 minutes and allows full access to records, AI models, and device settings. Only use it on another computer you own.",
              )}
            </p>
            {sheetError && <p className="attention" role="alert">{sheetError}</p>}
            <div className="dialog-actions">
              <button type="button" className="text-button neutral" disabled={busy} onClick={() => setInviteStep("type")}>
                {l("返回", "Back")}
              </button>
              <button type="button" className="text-button" disabled={busy} onClick={() => void startInvite("admin", "computer")}>
                {busy ? t.working : l("生成邀请链接", "Generate invitation link")}
              </button>
            </div>
          </div>
        )}

        {inviteStep === "active" && activeInvite && (
          <div className="invite-active">
            {connectedName ? (
              <p className="settings-message" role="status">
                {l(`已连接 ${connectedName}`, `Connected ${connectedName}`)}
              </p>
            ) : remainingSec > 0 ? (
              <>
                {activeInvite.kind === "phone" ? (
                  <>
                    <div className="qr-wrap">
                      <QrCode value={activeInvite.invitation.uri} label={l("手机配对二维码", "Phone pairing QR code")} />
                    </div>
                    <p>{l("在手机的「设置 › 连接电脑」扫码，也可以粘贴邀请链接。", "On the phone, open Settings › Connect to a computer to scan or paste the invite.")}</p>
                  </>
                ) : (
                  <p>
                    {l(
                      `在另一台电脑的「设置 › ${t.devicesAndConnection} › ${t.connectRemote}」粘贴邀请链接。`,
                      `On the other computer, paste the invite under Settings › ${t.devicesAndConnection} › ${t.connectRemote}.`,
                    )}
                  </p>
                )}
                <p className="muted mono-numbers">{l(`剩余有效时间 ${mm}:${ss}`, `Expires in ${mm}:${ss}`)}</p>
                <pre className="settings-code invite-uri">{activeInvite.invitation.uri}</pre>
                <div className="dialog-actions">
                  <CopyButton lang={lang} value={activeInvite.invitation.uri} label={l("复制邀请链接", "Copy invitation link")} />
                  <button type="button" className="text-button neutral" disabled={busy} onClick={() => void closeAddModal()}>
                    {t.cancel}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>{l("这个邀请链接已过期。", "This invitation link has expired.")}</p>
                <div className="dialog-actions">
                  <button type="button" className="text-button neutral" disabled={busy} onClick={() => void closeAddModal()}>{t.cancel}</button>
                  <button type="button" className="text-button" disabled={busy} onClick={() => void startInvite(activeInvite.role, activeInvite.kind)}>
                    {l("重新生成", "Generate again")}
                  </button>
                </div>
              </>
            )}
            {sheetError && <p className="attention" role="alert">{sheetError}</p>}
          </div>
        )}
      </ConfirmDialog>
    )}
  </>;
}

function displayedDevices(settings: DeviceSettings): DeviceInfo[] {
  const visible = settings.devices.filter(d => d.platform === "android" || d.platform === "mac" || d.platform === "windows");
  return visible.sort((a, b) => {
    const aCurrent = a.id === settings.current_device_id ? 0 : 1;
    const bCurrent = b.id === settings.current_device_id ? 0 : 1;
    if (aCurrent !== bCurrent) return aCurrent - bCurrent;
    return a.paired_at.localeCompare(b.paired_at) || a.id.localeCompare(b.id);
  });
}
