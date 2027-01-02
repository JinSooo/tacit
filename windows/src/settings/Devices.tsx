import { computed, signal, View } from "nsh";
import { onMac } from "../bridge";
import { api, RequestError } from "../api";
import { pairingExpired } from "../captureStatus";
import { relativeTime } from "../dates";
import { deviceActionMessage } from "../deviceErrors";
import { deviceLabels } from "../deviceLabels";
import type { Lang } from "../i18n";
import { noteDiagnosticButton } from "../report/diagnostic";
import {
  applyStatus,
  canEdit,
  dismiss,
  generation,
  lang as language,
  present,
  remote,
  status,
  subpage,
  t as l,
} from "../session";
import type { DeviceInfo, DeviceSettings } from "../settingsTypes";
import {
  Button,
  confirm,
  Failure,
  Group,
  Hint,
  Loading,
  More,
  popup,
  Row,
  Setting,
  Space,
  Stack,
  Tool,
  type Items,
} from "../ui/Controls";
import { action, read } from "../useResource";
import { settingsWords, words } from "../words";
import { AddDevice } from "./AddDevice";
import { FirewallLine, keepsDevicesOut } from "./Firewall";
import { RelayConnections } from "./Relay";
import { RenameDevice } from "./RenameDevice";
import { isWatchID } from "./watchStep";
import { displayedRole, offeredRoles, roleChange, type DisplayRole } from "./deviceAccess";

function roleLabel(role: DisplayRole, lang: Lang): string {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  switch (role) {
    case "admin":
      return l("管理", "Manage");
    case "view":
      return l("查看", "View");
    case "collect":
      return l("采集", "Collect");
    case "manageShared":
      return l("管理共享记录", "Manage shared records");
    case "agent":
      return l("AI 工具", "AI tool");
  }
}

function roleSummary(role: DisplayRole, lang: Lang): string {
  const { l } = settingsWords(lang);
  switch (role) {
    case "admin":
      return l(
        "完整访问，含私密原文、设备管理和后台设置",
        "Full access to private originals, devices, and backend settings",
      );
    case "view":
      return l("上传记录，并查看时间线与非私密原文", "Upload records and view the timeline and non-private originals");
    case "collect":
      return l("只上传本机记录，看不到时间线", "Upload this device’s records only; no timeline access");
    case "manageShared":
      return l(
        "可改写、纠错、标重点和删除共享记录，不能查看私密或管理设备",
        "Edit, correct, highlight, and delete shared records. No private access or device management.",
      );
    case "agent":
      return "";
  }
}

export function Devices() {
  const lang = language(),
    local = () => !remote(),
    key = () => String(generation()),
    requests = { key, interval: 5000, enabled: canEdit };
  const relay = read(api.relaySettings, requests),
    list = read(loadDevices, requests),
    data = list.value;
  const devices = computed(() => {
    const snapshot = data();
    return snapshot ? displayedDevices(snapshot, local()) : [];
  });
  const here = (device: DeviceInfo) => device.id === data()?.current_device_id;
  const others = computed(() => devices().filter((device) => !here(device)));
  const label = computed(() => deviceLabels(devices(), lang));
  const job = action(),
    failure = signal<string>(),
    guide = signal(false);
  const firewall = read(api.deviceFirewall, {
    key,
    interval: 60_000,
    enabled: () => !onMac() && canEdit() && local() && others().length > 0 && !!data()?.lan.open,
  });
  const changed = () => {
    list.reload();
    relay.reload();
  };
  const retry = () => {
    noteDiagnosticButton("retry");
    void job.run(() => api.status(), applyStatus);
  };
  function change(message: string, operation: () => Promise<unknown>) {
    if (!canEdit()) return;
    failure.set(message);
    void job.run(operation, changed);
  }
  function setRole(device: DeviceInfo, role: DisplayRole) {
    if (here(device) || !offeredRoles(device).includes(role)) return;
    const apply = () =>
      change(l("无法修改设备权限，请重试。", "Couldn't change device permissions. Try again."), () =>
        api.updateDeviceRole(device.id, roleChange(device, role)),
      );
    if (device.role !== "admin") return apply();
    const name = label()(device.id);
    confirm({
      title: l(`取消“${name}”的管理权限？`, `Remove management access for “${name}”?`),
      message: l(
        "这台设备将失去访问私密原文、管理设备和后台设置的权限。恢复管理权限需要用新邀请重新配对。",
        "This device will lose access to private originals, device management, and backend settings. Restoring management access requires pairing again with a new invite.",
      ),
      danger: true,
      label: l("改为" + roleLabel(role, lang), `Change to ${roleLabel(role, lang).toLowerCase()} access`),
      submit: async () => apply(),
    });
  }
  function remove(device: DeviceInfo, revision?: number) {
    const name = label()(device.id);
    confirm({
      title: l(`移除“${name}”？`, `Remove “${name}”?`),
      danger: true,
      label: l("移除", "Remove"),
      message: l(
        "已保存的记录会保留，这台设备要重新配对才能再连接。",
        "Saved records are kept. This device will need to pair again to connect.",
      ),
      submit: async () => {
        if (here(device)) return;
        noteDiagnosticButton("device.disconnect");
        change(l("无法移除设备，请重试。", "Couldn't remove the device. Try again."), async () => {
          await api.removeDevice(device.id, revision);
          if (device.platform !== "watch") void api.refreshDeviceDiscovery().catch(() => {});
        });
      },
    });
  }
  function add() {
    // Existing watches stay manageable. New invitations wait for the watch app.
    const onThisComputer = local();
    present(() => <AddDevice local={onThisComputer} relay={relay.value()} changed={changed} close={dismiss} />);
  }
  const roles = (d: DeviceInfo) => (here(d) ? [] : offeredRoles(d));
  const choices = (device: DeviceInfo): Items =>
    roles(device).map((role) => ({
      label: roleLabel(role, lang) + " · " + roleSummary(role, lang),
      onSelect: () => setRole(device, role),
    }));
  function actions(device: DeviceInfo): Items {
    const revision = device.platform === "watch" ? generation() : undefined;
    return [
      {
        label: l("改名…", "Rename…"),
        onSelect: () => {
          job.clear();
          present(() => <RenameDevice device={device} watchGeneration={revision} changed={changed} />);
        },
      },
      !here(device) && { type: "separator" },
      !here(device) && { label: l("移除", "Remove"), destructive: true, onSelect: () => remove(device, revision) },
    ];
  }
  const detail = (d: DeviceInfo) => {
    if (here(d)) return l("本机", "This device");
    const pending =
      d.platform !== "watch" && relay.value()?.mode === "custom"
        ? (relay.value()?.devices.find((e) => e.device === d.id)?.pending ?? 0)
        : 0;
    const last =
      d.platform !== "watch" && d.update_required
        ? l("同步已暂停，请更新手机上的 Tacit", "Sync paused. Update Tacit on your phone.")
        : d.last_seen
          ? l("上次连接 " + relativeTime(d.last_seen, lang), "Last connected " + relativeTime(d.last_seen, lang))
          : l("暂无连接", "No connection yet");
    return pending > 0
      ? last + " · " + l(`信箱待取 ${pending} 条`, `${pending} ${pending === 1 ? "item" : "items"} waiting in mailbox`)
      : last;
  };
  const unavailable = () => l("暂时无法读取设备。", "Can't read devices right now.");
  return (
    <Stack gap={18}>
      {canEdit() || (local() && !status()?.remote?.binding_error) ? (
        <>
          {!canEdit() || (data() === null && !list.error()) ? (
            <Group>
              {canEdit() ? (
                <Hint>{l("需要更新后台服务才能管理设备。", "Update the background service to manage devices.")}</Hint>
              ) : (
                <Row>
                  <Hint danger>{unavailable()}</Hint>
                  <Space />
                  <Button label={l("重试", "Retry")} disabled={job.busy()} onPress={retry} />
                </Row>
              )}
            </Group>
          ) : (
            <>
              <Group
                rows
                title={l("设备权限", "Device permissions")}
                help={
                  <Tool
                    icon="info"
                    label={l("了解设备权限", "About device permissions")}
                    compact
                    size={14}
                    id="permissions-guide"
                    selected={guide()}
                    onPress={() => guide.update((v) => !v)}
                  />
                }
              >
                {guide() ? (
                  <View style={{ paddingVertical: 12, gap: 6 }}>
                    <Hint>
                      {l(
                        "采集 · 只上传本机记录，看不到时间线。",
                        "Collect · Upload records from this device only, with no timeline access.",
                      )}
                    </Hint>
                    <Hint>
                      {l(
                        "查看 · 手机默认可上传记录，查看时间线和非私密原文。",
                        "View · By default, phones can upload records and read the timeline and non-private originals.",
                      )}
                    </Hint>
                    <Hint>
                      {l(
                        "管理共享记录 · 手机获授权后还可改写、纠错、标重点和删除共享记录，不能查看私密原文或管理设备。",
                        "Manage shared records · With permission, a phone can also edit, correct, highlight and delete shared records, without access to private originals or device settings.",
                      )}
                    </Hint>
                    <Hint>
                      {l(
                        "管理 · Mac 和 Windows 还可查看私密原文，管理设备和后台设置。",
                        "Manage · On Mac and Windows, also read private originals, manage devices and change backend settings.",
                      )}
                    </Hint>
                  </View>
                ) : null}
                <Each of={devices()} key={(d) => d.id}>
                  {(d) => (
                    <View
                      onContextMenu={(e) => {
                        if (!job.busy())
                          popup([...choices(d()), roles(d()).length > 0 && { type: "separator" }, ...actions(d())], e);
                      }}
                    >
                      <Setting
                        icon={
                          d().platform === "watch"
                            ? "watch"
                            : d().platform === "android"
                              ? "device-mobile"
                              : d().platform === "mac"
                                ? "laptop"
                                : "desktop"
                        }
                        inlineDetail={d().id === data()?.current_device_id}
                        title={label()(d().id)}
                        detail={detail(d())}
                      >
                        {d().platform === "watch" ? (
                          <Hint>{l("仅接收录音", "Receive recordings only")}</Hint>
                        ) : roles(d()).length ? (
                          <Button
                            icon="caret-down"
                            id={"device-role-" + d().id}
                            disabled={job.busy()}
                            tip={roleSummary(displayedRole(d()), lang)}
                            label={roleLabel(displayedRole(d()), lang)}
                            onPress={(e) => popup(choices(d()), e)}
                          />
                        ) : (
                          <Hint>{roleLabel(displayedRole(d()), lang)}</Hint>
                        )}
                        <More
                          id={"device-actions-" + d().id}
                          label={l(label()(d().id) + "的操作", "Actions for " + label()(d().id))}
                          disabled={job.busy()}
                          items={() => actions(d())}
                        />
                      </Setting>
                    </View>
                  )}
                </Each>
                {!data() && !list.error() ? <Loading text={l("正在读取设备…", "Loading devices…")} /> : null}
                <Failure error={list.error()} retry={list.reload} fallback={unavailable()} />
                {keepsDevicesOut(firewall.value()) && !firewall.error() ? (
                  <FirewallLine
                    state={firewall.value()!}
                    allow={async () => {
                      await api.allowDevicePort();
                      firewall.reload();
                    }}
                  />
                ) : null}
                {job.error() ? (
                  <Hint danger>{deviceActionMessage(job.error(), failure() ?? unavailable(), lang)}</Hint>
                ) : null}
              </Group>
            </>
          )}
          {data() || local() ? (
            <Group rows>
              {data() && canEdit() ? (
                <Setting
                  icon="plus-circle"
                  id="device-add"
                  title={l("添加设备", "Add device")}
                  disabled={job.busy()}
                  onPress={add}
                />
              ) : null}
              {local() ? (
                <Setting
                  icon="link"
                  id="device-connect"
                  title={l("使用邀请链接", "Use invite link")}
                  disabled={job.busy()}
                  onPress={() => subpage({ page: "backend", id: "invite" })}
                />
              ) : null}
            </Group>
          ) : null}
        </>
      ) : null}
      <RelayConnections
        canManage={canEdit()}
        otherDevices={others().filter((d) => d.platform !== "watch").length}
        state={relay}
      />
      {remote() ? (
        <Group>
          <Setting
            icon="hard-drives"
            title={l("当前后台", "Current background service")}
            detail={pairingExpired(status()?.remote) ? words(lang).pairingExpired : undefined}
            onPress={() => subpage({ page: "backend" })}
          >
            <Hint>{status()?.remote?.hub_name || l("远端后台", "Remote background service")}</Hint>
          </Setting>
        </Group>
      ) : null}
    </Stack>
  );
}

async function loadDevices() {
  try {
    return await api.deviceSettings();
  } catch (error) {
    if (error instanceof RequestError && error.status === 404) return null;
    throw error;
  }
}

/** This device first, the others in the order the Hub gives. AI tools are devices to the Hub, too, but not here. */
function displayedDevices({ devices, current_device_id: here }: DeviceSettings, includeWatch: boolean): DeviceInfo[] {
  const shown = devices.filter((device) =>
    device.platform === "watch"
      ? includeWatch && device.role === "collect" && isWatchID(device.id)
      : device.role && device.role !== "agent" && ["android", "mac", "windows"].includes(device.platform),
  );
  return [...shown.filter((device) => device.id === here), ...shown.filter((device) => device.id !== here)];
}
