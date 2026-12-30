import { useCallback, useEffect, useId, useState } from "react";
import { CaretDownIcon, DesktopIcon, DeviceMobileIcon, DotsThreeIcon, HardDrivesIcon, InfoIcon, LaptopIcon, LinkIcon, PlusCircleIcon, WatchIcon } from "@phosphor-icons/react";
import { api, native, RequestError } from "../api";
import { pairingExpired } from "../captureStatus";
import { ConfirmDialog } from "../ConfirmDialog";
import { deviceLabels } from "../deviceLabels";
import { relativeTime } from "../dates";
import type { Lang } from "../i18n";
import { noteDiagnosticButton } from "../report/actions";
import type { DeviceInfo, DeviceRole, DeviceSettings, RelaySettings } from "../settingsTypes";
import { MenuButton, MenuItem, MenuSeparator, useContextMenu } from "../ui/Menu";
import { useResource } from "../useResource";
import { settingsWords, words } from "../words";
import { AddDevice } from "./AddDevice";
import { isWatchID } from "./watchPairing";
import { LinkRow, Message, Row, Section, unreadable } from "./controls";
import { FirewallLine, keepsDevicesOut } from "./Firewall";
import { useSettings } from "./pages";
import { RenameDevice } from "./RenameDevice";
import { RelayConnections } from "./Relay";
import { deviceActionMessage } from "../deviceErrors";

export function Devices() {
  const { lang, ready, remote, canManage, snapshot, generation, open, update } = useSettings();
  const { l } = settingsWords(lang);
  const usable = ready && canManage;
  const relay = useResource("relay-settings:" + generation, api.relaySettings, 5000, usable);
  const [otherDevices, setOtherDevices] = useState(0);

  return <>
    {(canManage || !remote && !snapshot?.remote?.binding_error) && <SettingsDevices key={`devices:${generation}`} lang={lang} ready={usable} revision={generation} relay={relay.data}
      onDeviceCount={setOtherDevices} local={!remote}
      retryStatus={() => api.status().then(update)}
      useInvite={!remote ? () => open({ page: "backend", id: "invite" }) : undefined} />}
    <RelayConnections key={`relay:${generation}`} lang={lang} canManage={canManage} otherDevices={otherDevices} state={relay} />
    {remote && <Section><LinkRow icon={<HardDrivesIcon size={19} />} title={l("当前后台", "Current background service")}
      detail={pairingExpired(snapshot?.remote) ? words(lang).pairingExpired : undefined} attention="detail"
      value={snapshot?.remote?.hub_name || l("远端后台", "Remote background service")} open={() => open({ page: "backend" })} /></Section>}
  </>;
}

function roleLabel(role: DisplayRole, lang: Lang): string {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  switch (role) {
    case "admin": return l("管理", "Manage");
    case "view": return l("查看", "View");
    case "collect": return l("采集", "Collect");
    case "manageShared": return l("管理共享记录", "Manage shared records");
    case "agent": return l("AI 工具", "AI tool");
  }
}

type DisplayRole = DeviceRole | "manageShared";

function roleSummary(role: DisplayRole, lang: Lang): string {
  const { l } = settingsWords(lang);
  switch (role) {
    case "admin": return l("完整访问，含私密原文、设备管理和后台设置", "Full access to private originals, devices, and backend settings");
    case "view": return l("上传记录，并查看时间线与非私密原文", "Upload records and view the timeline and non-private originals");
    case "collect": return l("只上传本机记录，看不到时间线", "Upload this device’s records only; no timeline access");
    case "manageShared": return l("可改写、纠错、标重点和删除共享记录，不能查看私密或管理设备",
      "Edit, correct, highlight, and delete shared records. No private access or device management.");
    case "agent": return "";
  }
}

function displayedRole(device: DeviceInfo): DisplayRole {
  return device.platform === "android" && device.role === "view" &&
    device.manage_shared === true ? "manageShared" : device.role;
}

function offeredRoles(device: DeviceInfo): DisplayRole[] {
  if (device.platform === "watch") return [];
  const role = displayedRole(device);
  if (device.platform === "android") {
    switch (role) {
      case "collect": return device.manage_shared == null ? ["view"] : ["view", "manageShared"];
      case "view": return device.manage_shared == null ? ["collect"] : ["manageShared", "collect"];
      case "manageShared": return ["view", "collect"];
      default: return [];
    }
  }
  switch (role) {
    case "admin": return ["view", "collect"];
    case "view": return ["collect"];
    case "collect": return ["view"];
    default: return [];
  }
}


function roleChange(device: DeviceInfo, role: DisplayRole) {
  if (role === "manageShared") return { role: "view" as const, manage_shared: true };
  if (role === "view" && displayedRole(device) === "manageShared") return { role, manage_shared: false };
  return { role };
}

function DeviceIcon({ platform }: { platform: string }) {
  const Icon = platform === "watch" ? WatchIcon : platform === "android" ? DeviceMobileIcon : platform === "mac" ? LaptopIcon : DesktopIcon;
  return <Icon size={20} className="muted" aria-hidden />;
}

type ManagementTarget = DeviceInfo & { watchGeneration?: number };

export function SettingsDevices({ lang, ready, revision, relay, onDeviceCount, local = false, useInvite, retryStatus }: {
  lang: Lang; ready: boolean; revision: number; relay?: RelaySettings; onDeviceCount?: (count: number) => void;
  local?: boolean; useInvite?: () => void; retryStatus?: () => Promise<void>;
}) {
  const t = settingsWords(lang), { l } = t;
  const [changes, setChanges] = useState(0);
  const changed = useCallback(() => setChanges(n => n + 1), []);
  const { data, error } = useResource("device-settings:" + revision, loadDevices, 5000, ready, changes);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [lowering, setLowering] = useState<{ device: DeviceInfo; role: DisplayRole }>();
  const [renaming, setRenaming] = useState<ManagementTarget>();
  const [removing, setRemoving] = useState<ManagementTarget>();
  const [adding, setAdding] = useState(false);
  const [showPermissions, setShowPermissions] = useState(false);
  const guide = useId();
  const stopAdding = useCallback(() => setAdding(false), []);
  const contextMenu = useContextMenu(l("设备权限", "Device permissions"));

  const watchAvailable = local && native;
  const isCurrent = (target: ManagementTarget) => target.platform !== "watch" || watchAvailable && target.watchGeneration === revision;
  const devices = data && displayedDevices(data, watchAvailable);
  const label = deviceLabels(devices ?? [], lang);
  const others = devices?.filter(device => device.id !== data?.current_device_id) ?? [];
  const relayPeers = others.filter(device => device.platform !== "watch").length;
  useEffect(() => { onDeviceCount?.(relayPeers); }, [onDeviceCount, relayPeers]);
  // Another network or another port can shut paired devices out again.
  const [allowed, setAllowed] = useState(0);
  const watched = ready && local && others.length > 0 && Boolean(data?.lan.open);
  const firewall = useResource("device-firewall:" + revision, api.deviceFirewall, 60_000, watched, allowed);

  async function change(failed: string, operation: () => Promise<unknown>) {
    setBusy(true);
    setFailure(undefined);
    setLowering(undefined);
    setRemoving(undefined);
    try {
      await operation();
      changed();
    } catch (cause) { setFailure(deviceActionMessage(cause, failed, lang)); }
    finally { setBusy(false); }
  }
  const setRole = (device: DeviceInfo, role: DisplayRole) =>
    change(l("无法修改设备权限，请重试。", "Couldn't change device permissions. Try again."), () => api.updateDeviceRole(device.id, roleChange(device, role)));
  function selectRole(device: DeviceInfo, role: DisplayRole) {
    // Nobody can hand management access back from here.
    if (device.role === "admin") setLowering({ device, role });
    else void setRole(device, role);
  }

  const invitation = useInvite && <LinkRow icon={<LinkIcon size={19} />} title={l("使用邀请链接", "Use invite link")} disabled={busy} open={useInvite} />;
  if (!ready || data === null && !error) return <>
    <Section>
      {ready ? <Message>{l("需要更新后台服务才能管理设备。", "Update the background service to manage devices.")}</Message>
        : <><Message attention>{l("暂时无法读取设备。", "Can't read devices right now.")}</Message>
          {retryStatus && <Row title=""><button type="button" className="button" disabled={busy} onClick={() => {
            noteDiagnosticButton("retry");
            setBusy(true);
            void retryStatus().catch(() => {}).finally(() => setBusy(false));
          }}>{l("重试", "Retry")}</button></Row>}</>}
    </Section>
    {invitation && <Section>{invitation}</Section>}
  </>;
  const permissions = l("设备权限", "Device permissions");
  return <>
    <Section title={permissions} help={
      <button type="button" className="settings-help-button" aria-label={l("了解设备权限", "About device permissions")}
        aria-controls={guide} aria-expanded={showPermissions} onClick={() => setShowPermissions(value => !value)}
        onKeyDown={event => {
          if (event.key === "Escape" && showPermissions) { event.stopPropagation(); setShowPermissions(false); }
        }}>
        <InfoIcon size={16} weight={showPermissions ? "fill" : "regular"} aria-hidden />
      </button>
    }>
      <dl id={guide} className="role-guide" hidden={!showPermissions}>
        <div><dt>{roleLabel("collect", lang)}</dt><dd>{l("只上传本机记录，看不到时间线。", "Upload records from this device only, with no timeline access.")}</dd></div>
        <div><dt>{roleLabel("view", lang)}</dt><dd>{l("手机默认可上传记录，查看时间线和非私密原文。", "By default, phones can upload records and read the timeline and non-private originals.")}</dd></div>
        <div><dt>{roleLabel("manageShared", lang)}</dt><dd>{l("手机获授权后还可改写、纠错、标重点和删除共享记录，不能查看私密原文或管理设备。",
          "With permission, a phone can also edit, correct, highlight and delete shared records, without access to private originals or device settings.")}</dd></div>
        <div><dt>{roleLabel("admin", lang)}</dt><dd>{l("Mac 和 Windows 还可查看私密原文，管理设备和后台设置。", "On Mac and Windows, also read private originals, manage devices and change backend settings.")}</dd></div>
      </dl>
      {devices?.map(device => {
        const name = label(device.id);
        const here = device.id === data?.current_device_id, role = displayedRole(device), roles = here ? [] : offeredRoles(device);
        const watch = device.platform === "watch";
        const target = watch ? { ...device, watchGeneration: revision } : device;
        const pending = !watch && relay?.mode === "custom" ? relay.devices.find(entry => entry.device === device.id)?.pending ?? 0 : 0;
        const actions = <>
          <MenuItem onSelect={() => { setFailure(undefined); setRenaming(target); }}>{l("改名…", "Rename…")}</MenuItem>
          {!here && <>
            <MenuSeparator />
            <MenuItem danger onSelect={() => setRemoving(target)}>{l("移除", "Remove")}</MenuItem>
          </>}
        </>;
        return <Row key={device.id} icon={<DeviceIcon platform={device.platform} />}
          onContextMenu={busy ? undefined : event => contextMenu.open(event, <>
            {roles.map(next => <MenuItem key={next} onSelect={() => selectRole(device, next)}>
              {l(`改为${roleLabel(next, lang)}`, `Change to ${roleLabel(next, lang).toLowerCase()} access`)}
              <span className="device-role-summary">{roleSummary(next, lang)}</span>
            </MenuItem>)}
            {!!roles.length && <MenuSeparator />}
            {actions}
          </>)}
          title={<>{name}{here && <small className="device-here">{l("本机", "This device")}</small>}</>}
          detail={!here && <>
            {!watch && device.update_required === true
              ? l("同步已暂停，请更新手机上的 Tacit", "Sync paused. Update Tacit on your phone.")
              : device.last_seen ? l(`上次连接 ${relativeTime(device.last_seen, lang)}`, `Last connected ${relativeTime(device.last_seen, lang)}`) : l("暂无连接", "No connection yet")}
            {pending > 0 && <span className="device-mailbox">{l(`信箱待取 ${pending} 条`, `${pending} ${pending === 1 ? "item" : "items"} waiting in mailbox`)}</span>}
          </>}>
          {watch ? <span className="muted" title={l("在这台电脑上转写手表的新录音", "Transcribe new watch recordings on this computer")}>
            {l("仅接收录音", "Receive recordings only")}</span>
            : roles.length ? <MenuButton label={l(`${name}的权限`, `Permissions for ${name}`)} className="button" disabled={busy}
            title={roleSummary(role, lang)} value={roleLabel(role, lang)} icon={<CaretDownIcon size={12} aria-hidden />}>
            <MenuItem checked disabled onSelect={() => {}}>
              {roleLabel(role, lang)}<span className="device-role-summary">{roleSummary(role, lang)}</span>
            </MenuItem>
            {roles.map(next => <MenuItem key={next} checked={false} onSelect={() => selectRole(device, next)}>
              {roleLabel(next, lang)}<span className="device-role-summary">{roleSummary(next, lang)}</span>
            </MenuItem>)}
          </MenuButton>
            : <span className="muted" title={roleSummary(role, lang)}>{roleLabel(role, lang)}</span>}
          <MenuButton label={l(`${name}的操作`, `Actions for ${name}`)} disabled={busy} icon={<DotsThreeIcon size={18} aria-hidden />}>
            {actions}
          </MenuButton>
        </Row>;
      })}
      {!data && !error && <Row title={<span className="muted">{l("正在读取设备…", "Loading devices…")}</span>} />}
      {Boolean(error) && <Message attention>{unreadable(error, l("暂时无法读取设备。", "Can't read devices right now."), lang)}</Message>}
      {Boolean(error) && !data && <Row title=""><button type="button" className="button" onClick={() => { noteDiagnosticButton("retry"); changed(); }}>{l("重试", "Retry")}</button></Row>}
      {watched && !firewall.error && firewall.data && keepsDevicesOut(firewall.data) && <FirewallLine lang={lang} state={firewall.data} allow={async () => {
        await api.allowDevicePort();
        setAllowed(n => n + 1);
      }} />}
      {failure && <Message attention>{failure}</Message>}
    </Section>
    {contextMenu.menu}
    <Section>
      {data && <LinkRow icon={<PlusCircleIcon size={19} />} title={l("添加设备", "Add device")} disabled={busy} open={() => setAdding(true)} />}
      {invitation}
    </Section>
    {renaming && isCurrent(renaming) && <RenameDevice device={renaming} watchGeneration={renaming.watchGeneration}
      lang={lang} close={() => setRenaming(undefined)} changed={changed} />}
    {/* Existing watches stay manageable. New watch invitations wait for the watch app. */}
    {adding && <AddDevice key={revision} lang={lang} local={local} relay={relay} changed={changed} close={stopAdding} />}
    {lowering && <ConfirmDialog title={l(`取消“${label(lowering.device.id)}”的管理权限？`, `Remove management access for “${label(lowering.device.id)}”?`)} close={() => setLowering(undefined)}>
      <p>{l("这台设备将失去访问私密原文、管理设备和后台设置的权限。恢复管理权限需要用新邀请重新配对。",
        "This device will lose access to private originals, device management, and backend settings. Restoring management access requires pairing again with a new invite.")}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => setLowering(undefined)}>{t.cancel}</button>
        <button type="button" className="button attention" onClick={() => void setRole(lowering.device, lowering.role)}>
          {l(`改为${roleLabel(lowering.role, lang)}`, `Change to ${roleLabel(lowering.role, lang).toLowerCase()} access`)}</button>
      </div>
    </ConfirmDialog>}
    {removing && isCurrent(removing) && <ConfirmDialog title={l(`移除“${label(removing.id)}”？`, `Remove “${label(removing.id)}”?`)} close={() => setRemoving(undefined)}>
      <p>{l("已保存的记录会保留，这台设备要重新配对才能再连接。", "Saved records are kept. This device will need to pair again to connect.")}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => setRemoving(undefined)}>{t.cancel}</button>
        <button type="button" className="button attention" onClick={() => {
          noteDiagnosticButton("device.disconnect");
          void change(l("无法移除设备，请重试。", "Couldn't remove the device. Try again."), async () => {
            await api.removeDevice(removing.id, removing.watchGeneration);
            if (removing.platform !== "watch") void api.refreshDeviceDiscovery?.().catch(() => {});
          });
        }}>{l("移除", "Remove")}</button>
      </div>
    </ConfirmDialog>}
  </>;
}

async function loadDevices() {
  try { return await api.deviceSettings(); }
  catch (error) {
    if (error instanceof RequestError && error.status === 404) return null;
    throw error;
  }
}

/** This device first, the others in the order the Hub gives. AI tools are devices to the Hub, too, but not here. */
function displayedDevices({ devices, current_device_id: here }: DeviceSettings, includeWatch: boolean): DeviceInfo[] {
  const shown = devices.filter(device => device.platform === "watch" ? includeWatch && device.role === "collect" && isWatchID(device.id)
    : device.role && device.role !== "agent" && ["android", "mac", "windows"].includes(device.platform));
  return [...shown.filter(device => device.id === here), ...shown.filter(device => device.id !== here)];
}
