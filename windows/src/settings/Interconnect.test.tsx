import syncSettings from "../../../schema/fixtures/sync-settings.json";
import samples from "../../../schema/fixtures/device-names.json";
import labels from "../../../schema/fixtures/device-display-names.json";
import { normalizeDeviceName } from "../../../packages/record/device-name";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import type { CheckedTarget, ParsedInvitation, RemoteBackendSnapshot, SwitchPreview } from "../backendTypes";
import type { DeviceRole, DeviceSettings, RelaySettings, ServiceStatus } from "../settingsTypes";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";

import sharedManagement from "../../../schema/fixtures/phone-shared-management.json";

const calls = {
  onlinePorts: [] as number[],
  offlinePorts: [] as number[],
  checked: 0,
  committed: 0,
  paused: 0,
  switchedBack: 0,
  returnedEmpty: false,
  cancelledReturns: 0,
  recovered: 0,
  issues: [] as [string, boolean][],
  deletedBackup: 0,
  reconnected: [] as [string, string | undefined][],
  cancelled: 0,
  dismissed: 0,
  relaySaved: [] as unknown[],
  removed: [] as string[],
  relayTested: [] as string[],
  renamed: [] as [string, string][],
  roleUpdated: [] as [string, { role: DeviceRole; manage_shared?: boolean }][],
  pairingCreated: [] as string[],
};

const initialDevices: DeviceSettings = {
  hub_id: "hub-demo01",
  lan: { open: true, port: 47824, addrs: ["192.168.1.10:47824"] },
  pairing: null,
  current_device_id: "win-aaaa2222",
  devices: [
    { id: "mac-bbbb3333", name: "Desk-Mac", platform: "mac", paired_at: "2026-01-01T01:00:00Z", last_seen: "2026-01-02T00:00:00Z", records: 40, pending_changes: 0, role: "admin" },
    { id: "android-cccc4444", name: "Field-Phone", platform: "android", paired_at: "2026-01-01T02:00:00Z", last_seen: "2026-01-02T00:00:00Z", records: 5, pending_changes: 0, role: "view", manage_shared: false },
    { id: "win-aaaa2222", name: "Studio-PC", platform: "windows", paired_at: "2026-01-01T00:00:00Z", last_seen: "2026-01-02T00:00:00Z", records: 12, pending_changes: 0, role: "admin" },
  ],
};

let relayData: RelaySettings = {
  mode: "off", url: null, connected: false, last_fetch_at: null, paused_until: null,
  used_bytes: null, unprocessable: 0, devices: [], usage: null, retiring: [],
};

let relayTestFails = false;
let actionError: { action: "remove" | "pair" | "relay"; error: FakeRequestError } | undefined;
let readServiceStatus = () => Promise.resolve(serviceStatus);
let changeIssue = () => Promise.resolve();

let devicesData = structuredClone(initialDevices);
let devicesHttpError: number | undefined;
let devicesReason: string | undefined;
let replacementLifetime = 300_000;
let remoteState: RemoteBackendSnapshot;
let inviteExpires = 600_000;
let inviteOverride: { uri?: string; expires_at?: string } | undefined;
let offlinePortError: string | undefined;
let firewallStatus: "blocked" | "public" | "allowed" | "unknown" = "allowed";
let port = 49823;
let nextPort: number | undefined;
let returnEmpty = false;
let remoteFailure: { action: "cancel" | "resume" | "preview"; code: string } | undefined;
let inviteRole = "admin";
let pairedPhones = [{ id: "android-cccc4444", name: "Field-Phone", platform: "android" }];
let serviceStatus: ServiceStatus = { records: { total: 12 }, distill: { last_ok_at: null, config_error: null } };

class FakeRequestError extends Error {
  constructor(readonly status: number, readonly reason?: string, readonly serviceCode?: string) { super("x"); }
}
mock.module("../api", () => ({
  hubRequest: async () => { throw new Error("not part of this test"); },
  native: false,
  RequestError: FakeRequestError,
  api: {
    remoteState: async () => remoteState,
    remoteParseInvite: async (): Promise<ParsedInvitation> => ({
      hub_id: "hub-mac99", hub_name: "Desk-Mac", hub_pk: "pk",
      addrs: ["http://192.168.1.50:47824"], expires_at: new Date(Date.now() + replacementLifetime).toISOString(),
      role: inviteRole, has_relay: false,
    }),
    remoteCheckConnection: async (): Promise<CheckedTarget> => {
      calls.checked += 1;
      return {
        hub_id: "hub-mac99", hub_name: "Desk-Mac", device_id: "win-dddd5555",
        role: "admin", channel: { direct: { origin: "http://192.168.1.50:47824" } }, repairing: false,
      };
    },
    remoteCancelPending: async () => { if (remoteFailure?.action === "cancel") throw remoteFailure.code; calls.cancelled += 1; },
    remoteDismissUnfinishedPairing: async () => { calls.dismissed += 1; return localRemote; },
    remoteSwitchPreview: async (): Promise<SwitchPreview> => ({
      total: 18, private_count: 2, backup_path: "C:\\Example\\Tacit", paired_devices: pairedPhones,
    }),
    remoteCommitSwitch: async () => { calls.committed += 1; return localRemote; },
    remoteReconnectRetained: async (hub: string, address?: string): Promise<CheckedTarget> => {
      calls.reconnected.push([hub, address]);
      if (hub === "hub-removed") throw "retained_invalid";
      if (!address) throw "unreachable";
      return { hub_id: hub, hub_name: "Desk-Mac", device_id: "win-dddd5555", role: "admin", channel: { direct: { origin: address } }, repairing: false };
    },
    remoteReauthenticate: async () => localRemote,
    remotePauseImport: async () => { calls.paused += 1; return localRemote; },
    remoteResumeImport: async () => localRemote,
    remoteReturnPreview: async () => {
      if (remoteFailure?.action === "preview") throw remoteFailure.code;
      return { empty: returnEmpty, pending: 2 };
    },
    remoteCancelReturn: async () => { calls.cancelledReturns += 1; return localRemote; },
    remoteRecoverSwitch: async () => { if (remoteFailure?.action === "resume") throw remoteFailure.code; calls.recovered += 1; return localRemote; },
    remoteImportIssue: async (id: string, retry: boolean) => { calls.issues.push([id, retry]); await changeIssue(); return localRemote; },
    remoteSwitchBack: async (empty: boolean) => { calls.switchedBack += 1; calls.returnedEmpty = empty; return localRemote; },
    remoteDeleteBackup: async () => { calls.deletedBackup += 1; return localRemote; },
    relaySettings: async () => relayData,
    testRelay: async (url: string) => {
      calls.relayTested.push(url);
      if (actionError?.action === "relay") throw actionError.error;
      if (relayTestFails) throw new Error("unavailable");
      return { tacit_relay: 1, tacit_sync: 1, limits: { space_bytes: 50 * 1_048_576, message_bytes: 1_048_576, retention_days: 7 } };
    },
    saveRelay: async (body: unknown) => {
      calls.relaySaved.push(body);
      const { mode, url } = body as { mode: "off" | "sync"; url?: string };
      relayData = { ...relayData, mode: mode === "off" ? "off" : "custom", sync: mode === "sync", sync_pending: false,
        url: mode === "off" ? null : url ?? "https://sync.tacit.jinso.top", connected: mode !== "off" };
      return relayData;
    },
    deviceSettings: async () => {
      if (devicesReason) throw new FakeRequestError(0, devicesReason);
      if (devicesHttpError) throw new FakeRequestError(devicesHttpError);
      return devicesData;
    },
    refreshDeviceDiscovery: async () => {},
    deviceFirewall: async () => firewallStatus,
    allowDevicePort: async () => { firewallStatus = "allowed"; return firewallStatus; },
    waitingRecords: async () => 2,
    audioRetention: async () => 7,
    serviceStatus: () => readServiceStatus(),
    openStatus: async () => {},
    hubPort: async () => ({ port: nextPort ?? port, locked: false }),
    offlineHubPort: async () => ({ port, locked: false }),
    setHubPort: async (next: number) => { calls.onlinePorts.push(next); nextPort = next; return { port: next, restarting: true }; },
    setOfflineHubPort: async (next: number) => { if (offlinePortError) throw offlinePortError; calls.offlinePorts.push(next); nextPort = next; },
    createDevicePairing: async (role: string) => {
      calls.pairingCreated.push(role);
      if (actionError?.action === "pair") throw actionError.error;
      return { uri: `tacit://pair?d=example-${role}-payload`, expires_at: new Date(Date.now() + inviteExpires).toISOString(), ...inviteOverride };
    },
    cancelDevicePairing: async () => ({ ok: true }),
    renameDevice: async (id: string, name: string) => {
      calls.renamed.push([id, name]);
      devicesData = { ...devicesData, devices: devicesData.devices.map(device => device.id === id ? { ...device, name } : device) };
      return { id, name };
    },
    updateDeviceRole: async (id: string, change: { role: DeviceRole; manage_shared?: boolean }) => {
      calls.roleUpdated.push([id, change]);
      devicesData = { ...devicesData, devices: devicesData.devices.map(device => device.id === id ? { ...device, ...change } : device) };
    },
    removeDevice: async (id: string) => {
      calls.removed.push(id);
      if (actionError?.action === "remove") throw actionError.error;
    },
    models: async () => ({ tested_at: { minute: "2026-01-02T00:00:00Z" } }),
    agents: async () => [{ id: "claude-code", connected: true }],
    pending: async () => [],
    updateNotice: async () => null,
    logs: async () => {},
    icon: async () => null,
  },
}));

const { SettingsRemoteBackend } = await import("./RemoteBackend");
const { Backend, LocalBackend } = await import("./Backend");
const { AudioRetention } = await import("./AudioRetention");
const { RelayConnections, showsRelayConnections } = await import("./Relay");
const { useResource } = await import("../useResource");
const { api } = await import("../api");
const { SettingsDevices } = await import("./Devices");
const { SettingsContext } = await import("./pages");

function RelayStage() {
  return <RelayConnections lang="en" canManage otherDevices={1} state={useResource("relay", api.relaySettings)} />;
}

const localRemote: RemoteBackendSnapshot = {
  mode: "local", generation: 0, binding_error: null, hub_id: null, hub_name: null,
  device_id: null, role: null, channel: null, frozen: false, has_relay: false,
  direct_origin: null, import: null, local_backup: null, retained: [],
};

async function setInput(el: HTMLInputElement, value: string) {
  const key = Object.keys(el).find(k => k.startsWith("__reactProps"))!;
  const props = (el as unknown as Record<string, { onChange: (event: { target: { value: string; valueAsNumber: number } }) => void }>)[key];
  await act(async () => {
    props.onChange({ target: { value, valueAsNumber: Number(value) } });
  });
}

async function roleMenu(container: ParentNode, name: string) {
  await click(container.querySelector(`button[aria-label="Permissions for ${name}"]`));
  return document.body.querySelector<HTMLElement>('[role="menu"]')!;
}

async function chooseRole(container: ParentNode, name: string, role: string) {
  const menu = await roleMenu(container, name);
  await click([...menu.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent?.startsWith(role)));
}

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  devicesData = structuredClone(initialDevices);
  devicesHttpError = undefined;
  devicesReason = undefined;
  replacementLifetime = 300_000;
  remoteState = localRemote;
  inviteExpires = 600_000;
  inviteOverride = undefined;
  offlinePortError = undefined;
  firewallStatus = "allowed";
  port = 49823;
  nextPort = undefined;
  remoteFailure = undefined;
  calls.onlinePorts = [];
  calls.offlinePorts = [];
  calls.checked = 0;
  calls.committed = 0;
  calls.paused = 0;
  calls.switchedBack = 0;
  calls.deletedBackup = 0;
  calls.relaySaved = [];
  calls.relayTested = [];
  calls.renamed = [];
  calls.roleUpdated = [];
  calls.removed = [];
  calls.pairingCreated = [];
  relayData = {
    mode: "off", url: null, connected: false, last_fetch_at: null, paused_until: null,
    used_bytes: null, unprocessable: 0, devices: [], usage: null, retiring: [],
  };
  relayTestFails = false;
  actionError = undefined;
  readServiceStatus = () => Promise.resolve(serviceStatus);
  changeIssue = () => Promise.resolve();
});

test("remote backend wizard walks through invite check, paired-device confirmation, and switch commit", async () => {
  let changed = 0;
  const view = await render(
    <SettingsRemoteBackend lang="en" remote={localRemote} onChanged={async () => { changed += 1; }} openModels={() => {}} />,
  );
  await click(byText(view.container, "button", "Connect…"));
  await settle();

  const input = view.container.querySelector("input[type=password]") as HTMLInputElement;
  await setInput(input, "tacit://pair?d=demo");
  await settle();
  expect(view.container.textContent).toContain("Desk-Mac");

  await click(byText(view.container, "button", "Check connection"));
  await settle();
  expect(calls.checked).toBe(1);
  expect(view.container.textContent).toContain("Connection typeDirect connection");

  await click(byText(view.container, "button", "Continue"));
  await settle();
  expect(view.container.textContent).toContain("Field-Phone");

  const switchBtn = byText(view.container, "button", "Switch background service") as HTMLButtonElement;
  expect(switchBtn.disabled).toBe(true);
  await click(view.container.querySelector("input[type=checkbox]"));
  await settle();
  expect(switchBtn.disabled).toBe(false);

  await click(switchBtn);
  await settle();
  expect(calls.committed).toBe(1);
  expect(changed).toBe(1);
  await view.unmount();
});

const connected: RemoteBackendSnapshot = {
    mode: "remote", generation: 1, binding_error: null, hub_id: "hub-mac99", hub_name: "Desk-Mac",
    device_id: "win-dddd5555", role: "admin", channel: { kind: "direct", origin: "http://192.168.1.50:47824" },
    frozen: false, has_relay: false, direct_origin: "http://192.168.1.50:47824",
    import: {
      active: true, paused: false, finished: false, total: 20, private_count: 1, confirmed: 5,
      counts: { added: 5, exists: 0, deleted: 0, conflict: 0, rejected: 0 }, last_error: null,
    },
    local_backup: { exists: true, path: "C:\\Example\\Tacit", can_delete: true },
    retained: [],
  };

test("an invitation that cannot switch this computer says so before it is sent", async () => {
  inviteRole = "view";
  const view = await render(<SettingsRemoteBackend lang="zh" remote={localRemote} onChanged={async () => {}} openModels={() => {}} />);
  await click(byText(view.container, "button", "连接…"));
  await setInput(view.container.querySelector("input[type=password]") as HTMLInputElement, "tacit://pair?d=demo");
  await settle();
  expect(view.container.textContent).toContain("请使用有管理权限的邀请链接。");
  expect((byText(view.container, "button", "检查连接") as HTMLButtonElement).disabled).toBe(true);
  inviteRole = "admin";
  await view.unmount();
});

test("reconnecting asks for an address when the computer is away and is confirmed like a new connection", async () => {
  const kept = (id: string, name: string) => ({ hub_id: id, hub_name: name, device_id: "win-dddd5555", frozen: false });
  const remote = { ...localRemote, retained: [kept("hub-mac99", "Desk-Mac"), kept("hub-removed", "Old-Mac")] };
  calls.reconnected = [];
  const view = await render(<SettingsRemoteBackend lang="zh" remote={remote} onChanged={async () => {}} openModels={() => {}} />);
  const [away, removed] = [...view.container.querySelectorAll("button")].filter(button => button.textContent === "连接");
  await click(away);
  await settle();
  expect(view.container.textContent).toContain("找不到远端后台。");
  const retry = byText(view.container, "button", "重试") as HTMLButtonElement;
  expect(retry.disabled).toBe(true);
  await setInput(view.container.querySelector("input[type=url]") as HTMLInputElement, "http://192.168.1.60:47824");
  await click(retry);
  await settle();
  expect(calls.reconnected).toEqual([["hub-mac99", undefined], ["hub-mac99", "http://192.168.1.60:47824"]]);
  await click(byText(view.container, "button", "继续"));
  await settle();
  expect(view.container.textContent).toContain("Field-Phone");
  expect(calls.committed).toBe(0);

  // Another phone was paired in the meantime: it is shown, and the confirmation starts again.
  await click(view.container.querySelector("input[type=checkbox]"));
  pairedPhones = [...pairedPhones, { id: "android-eeee6666", name: "Field-Phone", platform: "android" }];
  const confirm = () => byText(view.container, "button", "切换后台") as HTMLButtonElement;
  await click(confirm());
  await settle();
  expect(calls.committed).toBe(0);
  expect(view.container.textContent).toContain("1 · Field-Phone");
  expect(view.container.textContent).toContain("2 · Field-Phone");
  expect(confirm().disabled).toBe(true);
  await click(view.container.querySelector("input[type=checkbox]"));
  await click(confirm());
  await settle();
  expect(calls.committed).toBe(1);
  pairedPhones = pairedPhones.slice(0, 1);

  const again = [...view.container.querySelectorAll("button")].filter(button => button.textContent === "连接");
  expect(removed).toBeTruthy();
  await click(again[1]!);
  await settle();
  expect(view.container.textContent).toContain("请粘贴远端后台新签发的管理邀请链接。");
  expect(view.container.querySelector("input[type=url]")).toBeNull();
  await view.unmount();
});

test("a running switch is no interrupted one, and an unfinished pairing stays noted until it is dismissed", async () => {
  const running = { ...connected, recovery: null, switching: true };
  let view = await render(<SettingsRemoteBackend lang="zh" remote={running} onChanged={async () => {}} openModels={() => {}} />);
  expect(view.container.textContent).toBe("正在切换后台");
  await view.unmount();
  calls.dismissed = 0;
  view = await render(<SettingsRemoteBackend lang="zh" remote={{ ...localRemote, unfinished_pairing: true }} onChanged={async () => {}} openModels={() => {}} />);
  expect(view.container.textContent).toContain("远端后台可能留有一条未完成的配对");
  await click(byText(view.container, "button", "知道了"));
  await settle();
  expect(calls.dismissed).toBe(1);
  await view.unmount();
});

test("remote backend view shows import controls, local backup delete, and switch-back dialog", async () => {
  const view = await render(
    <SettingsRemoteBackend lang="en" remote={connected} onChanged={async () => {}} openModels={() => {}} />,
  );
  expect(view.container.textContent).toContain("Connected to Desk-Mac");
  expect(view.container.textContent).toContain("Confirmed 5 of 20 records");
  await click(byText(view.container, "button", "Detailed status"));
  await settle();
  expect(view.container.querySelector("dialog")?.textContent).toContain("Saved records12 records");
  await click(byText(view.container.querySelector("dialog")!, "button", "Close"));

  await click(byText(view.container, "button", "Pause sync"));
  await settle();
  expect(calls.paused).toBe(1);

  await click(byText(view.container, "button", "Delete local backup…"));
  await settle();
  await click(byText(view.container.querySelector("dialog")!, "button", "Delete local backup"));
  await settle();
  expect(calls.deletedBackup).toBe(1);

  await click(byText(view.container, "button", "Switch back to this computer"));
  await settle();
  await click(byText(view.container.querySelector("dialog")!, "button", "Switch back to this computer"));
  await settle();
  expect(calls.switchedBack).toBe(1);
  await view.unmount();
});

test("paused history resumes and mailbox details keep model editing disabled", async () => {
  const remote: RemoteBackendSnapshot = {
    ...connected, channel: { kind: "relay" }, import: { ...connected.import!, paused: true },
  };
  const view = await render(<SettingsRemoteBackend lang="zh" remote={remote} onChanged={async () => {}} openModels={() => {}} />);
  expect(view.container.textContent).toContain("通过中转信箱");
  expect(view.container.textContent).toContain("历史同步已暂停。");
  await click(byText(view.container, "button", "详细状态"));
  expect(view.container.querySelector("dialog")?.textContent).toContain("历史同步已暂停。");
  expect(byText(view.container, "button", "继续同步")).toBeTruthy();
  await view.unmount();

  const finished = await render(<SettingsRemoteBackend lang="zh" remote={{ ...remote, import: { ...remote.import!, finished: true } }}
    onChanged={async () => {}} openModels={() => {}} />);
  expect((byText(finished.container, "button", "设置模型") as HTMLButtonElement).disabled).toBe(true);
  expect(finished.container.textContent).toContain("管理远端后台和使用 AI 工具需要直连。");
  await finished.unmount();
});

test("remote status distinguishes checking, an unanswered probe, and an unavailable route", async () => {
  const reply = deferred<ServiceStatus>();
  readServiceStatus = () => reply.promise;
  const view = await render(<SettingsRemoteBackend lang="zh" remote={connected} onChanged={async () => {}} openModels={() => {}} />);
  try {
    expect(view.container.textContent).toContain("正在检查连接…");
    expect(view.container.textContent).not.toContain("已连接到");
    await act(async () => reply.reject(new FakeRequestError(0, "timed_out")));
    expect(view.container.textContent).toContain("远端后台没有回应");
    expect(view.container.textContent).not.toContain("需要直连");
    await click(byText(view.container, "button", "详细状态"));
    expect(view.container.querySelector("dialog")?.textContent).toContain("等连接恢复后继续。");
  } finally { await view.unmount(); }

  readServiceStatus = async () => { throw new FakeRequestError(0, "background_unavailable"); };
  const offline = await render(<SettingsRemoteBackend lang="zh" remote={{ ...connected, channel: { kind: "offline" } }}
    onChanged={async () => {}} openModels={() => {}} />);
  try {
    expect(offline.container.textContent).toContain("连接不可用");
    expect(offline.container.textContent).not.toContain("需要直连");
    readServiceStatus = () => Promise.resolve(serviceStatus);
    await act(async () => offline.rerender(<SettingsRemoteBackend lang="zh" remote={{ ...connected, channel: { kind: "relay" } }}
      onChanged={async () => {}} openModels={() => {}} />));
    expect(offline.container.textContent).toContain("管理远端后台和使用 AI 工具需要直连。");
  } finally { await offline.unmount(); }
});

test("a confirmed direct backend offers the model page and reports a missing AI tools address", async () => {
  const show = mock(() => {});
  const scope = {
    lang: "en", ready: true, generation: connected.generation, show,
    snapshot: { hub: { state: "running" }, remote: { ...connected, agent_needs_direct: true, import: { ...connected.import!, finished: true } } },
  } as React.ContextType<typeof SettingsContext>;
  const view = await render(<SettingsContext.Provider value={scope}><Backend /></SettingsContext.Provider>);
  try {
    expect(view.container.textContent).toContain("Connected to Desk-Mac");
    expect(view.container.textContent).toContain("Direct connection");
    expect(view.container.textContent).toContain("AI tools are waiting for a direct address.");
    await click(byText(view.container, "button", "Set up models"));
    expect(show).toHaveBeenCalledWith("ai", { page: "models" });
  } finally { await view.unmount(); }
});

test("the remote status shows first-summary waiting and actionable failure with the service time zone", async () => {
  const initial = serviceStatus;
  const remote = { ...connected, import: { ...connected.import!, finished: true } };
  const renderRemote = () => render(<SettingsRemoteBackend lang="zh" remote={remote} onChanged={async () => {}} openModels={() => {}} />);
  serviceStatus = { ...initial, distill: { config_error: null, last_ok_at: null } };
  const waiting = await renderRemote();
  await settle();
  expect(waiting.container.textContent).toContain("等待首次完成");
  await waiting.unmount();

  serviceStatus = {
    ...initial,
    timezone: { current: "Europe/London", warning: "fixture" } as ServiceStatus["timezone"],
    distill: {
      config_error: null, last_ok_at: "2026-01-02T00:00:00Z",
      last_error: { at: "2026-01-02T01:00:00Z", tier: "minute", error: "quota", recovered: false },
    },
  };
  const failed = await renderRemote();
  await settle();
  expect(failed.container.textContent).toContain("模型服务的额度用完了");
  expect(failed.container.textContent).toContain("最近整理");
  expect(failed.container.textContent).toContain("Europe/London");
  await failed.unmount();
  serviceStatus = initial;
});

test("an import conflict remains identifiable and actions address only the selected record", async () => {
  const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  calls.issues = [];
  const remote: RemoteBackendSnapshot = {
    ...connected, import: { ...connected.import!, finished: true, issues: [{ id, category: "record_conflict" }] },
  };
  const view = await render(<SettingsRemoteBackend lang="zh" remote={remote} onChanged={async () => {}} openModels={() => {}} />);
  expect(view.container.textContent).toContain("需要处理");
  await click(byText(view.container, "button", "详细状态"));
  const dialog = view.container.querySelector("dialog")!;
  expect(dialog.textContent).toContain(id);
  expect(dialog.textContent).toContain("远端已有不同版本");
  let action = deferred<void>();
  changeIssue = () => action.promise;
  await click(byText(dialog, "button", "留在备份"));
  expect(dialog.textContent).toContain("正在更新记录状态…");
  expect(view.container.querySelector(".section")?.textContent).not.toContain("正在更新记录状态…");
  await act(async () => action.resolve());
  action = deferred<void>();
  await click(byText(dialog, "button", "重试"));
  expect(dialog.textContent).toContain("正在安排重试…");
  expect(view.container.querySelector(".section")?.textContent).not.toContain("正在安排重试…");
  await act(async () => action.resolve());
  expect(calls.issues).toEqual([[id, false], [id, true]]);
  await view.unmount();
});

test("a refused device can pair again and an interrupted switch exposes the matching recovery action", async () => {
  for (const [patch, action, message] of [
    [{ frozen: true }, "重新配对", "这台电脑的配对已失效"],
    [{ recovery: "return" as const }, "取消切回", "上次切回尚未完成"],
    [{ recovery: "switch" as const }, "恢复切换", "上次后台切换尚未完成"],
  ] as const) {
    const view = await render(<SettingsRemoteBackend lang="zh" remote={{ ...connected, ...patch }} onChanged={async () => {}} openModels={() => {}} />);
    expect(view.container.textContent).toContain(message);
    await click(byText(view.container, "button", action));
    await settle();
    if ("frozen" in patch) expect(view.container.querySelector("input[type=password]")).toBeTruthy();
    await view.unmount();
  }
  expect(calls.cancelledReturns).toBe(1);
  expect(calls.recovered).toBe(1);
});

test("an empty return requires a preview and explicitly confirms idle local history", async () => {
  returnEmpty = true;
  const empty = { ...connected, local_backup: { ...connected.local_backup!, exists: false } };
  const view = await render(<SettingsRemoteBackend lang="zh" remote={empty} onChanged={async () => {}} openModels={() => {}} />);
  expect(view.container.textContent).not.toContain("删除本机备份");
  await click(byText(view.container, "button", "切回这台电脑"));
  await settle();
  const dialog = view.container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("切回只能建立空的本机后台");
  expect(dialog.textContent).toContain("可转回本机的待发记录2 条");
  await click(byText(dialog, "button", "切回这台电脑"));
  await settle();
  expect(calls.returnedEmpty).toBe(true);
  returnEmpty = false;
  await view.unmount();
});

for (const sample of syncSettings) test(`Tacit Sync selection for ${sample.url ?? "off"} (pending ${!!sample.sync_pending})`, async () => {
  relayData = { ...relayData, ...sample, mode: sample.mode === "off" ? "off" : "custom" };
  const view = await render(<RelayStage />);
  try {
    const edit = sample.mode === "custom" || sample.sync_pending;
    await click(byText(view.container, "button", edit ? "Edit mailbox" : "Set up…"));
    expect(view.container.querySelector("select")?.value).toBe(sample.choice);
    expect(Boolean(view.container.querySelector('input[type="url"]'))).toBe(sample.choice === "custom-sync");
    if (sample.sync_pending) {
      expect(view.container.textContent).toContain("Waiting for official Tacit Sync");
      expect(byText(view.container, "button", "Turn off mailbox")).toBeTruthy();
    }
  } finally { await view.unmount(); }
});

test("the mailbox is tested, saved and turned off in place, and a wrong address never leaves this computer", async () => {
  const view = await render(<RelayStage />);
  try {
    await settle();
    expect(view.container.querySelector("input[type=url]")).toBeNull();
    await click(byText(view.container, "button", "Set up…"));
    const select = view.container.querySelector("select")!;
    expect([...select.options].map(o => o.value)).toEqual(["official-sync", "custom-sync"]);
    expect(select.value).toBe("official-sync");
    expect(view.container.querySelector("input[type=password]")).toBeNull();
    await act(async () => {
      select.value = "custom-sync";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const address = view.container.querySelector<HTMLInputElement>("input[type=url]")!;
    await setInput(address, "http://relay.example.test");
    await click(byText(view.container, "button", "Test connection"));
    expect(calls.relayTested).toEqual([]);
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("Enter a valid HTTPS mailbox address");

    await setInput(address, " https://relay.example.test ");
    await click(byText(view.container, "button", "Test connection"));
    await settle();
    expect(calls.relayTested).toEqual(["https://relay.example.test"]);
    expect(view.container.textContent).toContain("Connection test passed.");
    await click(byText(view.container, "button", "Save"));
    await settle();
    expect(calls.relaySaved).toEqual([{ mode: "sync", url: "https://relay.example.test" }]);
    expect(view.container.textContent).toContain("Self-hosted Tacit Sync");
    expect(byText(view.container, "button", "Save")).toBeUndefined();

    await click(byText(view.container, "button", "Turn off mailbox"));
    expect(calls.relaySaved).toHaveLength(1);
    await click(byText(view.container.querySelector("dialog")!, "button", "Turn off mailbox"));
    await settle();
    expect(calls.relaySaved.at(-1)).toEqual({ mode: "off" });
  } finally { await view.unmount(); }
});

test("Tacit Sync defaults to official during migration and never sends a self-hosted activation code there", async () => {
  relayData = { ...relayData, mode: "custom", url: "https://relay.example.test" };
  const view = await render(<RelayStage />);
  try {
    await click(byText(view.container, "button", "Edit mailbox"));
    const select = view.container.querySelector("select")!;
    expect(select.value).toBe("official-sync");
    expect(view.container.querySelector('input[type="checkbox"]')).toBeNull();
    const choose = async (value: string) => act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await choose("custom-sync");
    await setInput(view.container.querySelector<HTMLInputElement>('input[type="password"]')!, "only-for-private");
    await choose("official-sync");
    expect(view.container.querySelector('input[type="password"]')).toBeNull();
    expect(view.container.querySelector('input[type="url"]')).toBeNull();
    expect(view.container.textContent).toContain("up to 7 days");
    const save = () => byText(view.container, "button", "Save") as HTMLButtonElement;
    await click(save());
    expect(calls.relaySaved).toEqual([{ mode: "sync" }]);
    await choose("custom-sync");
    await setInput(view.container.querySelector<HTMLInputElement>('input[type="url"]')!, "https://private.example.test");
    await setInput(view.container.querySelector<HTMLInputElement>('input[type="password"]')!, "test-code");
    await click(save());
    expect(calls.relaySaved.at(-1)).toEqual({ mode: "sync", url: "https://private.example.test", code: "test-code" });
  } finally { await view.unmount(); }
});

test("mailbox trouble stays visible while its settings are hidden, and limited requests are not blamed on the address", async () => {
  relayTestFails = true;
  relayData = { ...relayData, mode: "custom", sync: true, url: "https://relay.example.test" };
  const view = await render(<RelayStage />);
  try {
    await settle();
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("Can't reach the mailbox.");
    await click(byText(view.container, "button", "Edit mailbox"));
    await click(byText(view.container, "button", "Test connection"));
    await settle();
    await click(byText(view.container, "button", "Hide settings"));
    expect([...view.container.querySelectorAll("[role=alert]")].at(-1)?.textContent).toContain("The mailbox operation failed.");
  } finally { await view.unmount(); }
  relayData = { ...relayData, paused_until: new Date(Date.now() + 60_000).toISOString() };
  const limited = await render(<RelayStage />);
  try {
    await settle();
    expect(limited.container.querySelector("[role=alert]")?.textContent).toContain("The mailbox is limiting requests.");
  } finally { await limited.unmount(); }
});

test("settings actions keep the Hub's conflict and permission details and explain a failed connection", async () => {
  const devices = await render(<SettingsDevices lang="zh" ready revision={0} />);
  try {
    actionError = { action: "remove", error: new FakeRequestError(409, undefined, "不能移除最后一台管理设备") };
    await click(devices.container.querySelector('[aria-label="Desk-Mac的操作"]'));
    await click(byText(document.body, '[role="menuitem"]', "移除"));
    await click(byText(devices.container.querySelector("dialog")!, "button", "移除"));
    expect(devices.container.textContent).toContain("不能移除最后一台管理设备");

    actionError = { action: "pair", error: new FakeRequestError(409, undefined, "局域网端口无法监听") };
    await click(byText(devices.container, "button", "添加设备"));
    await click(byText(devices.container.querySelector("dialog")!, "button", "手机"));
    expect(devices.container.querySelector("dialog")?.textContent).toContain("局域网端口无法监听");
  } finally { await devices.unmount(); }

  function ChineseRelay() {
    return <RelayConnections lang="zh" canManage otherDevices={1} state={useResource("relay", api.relaySettings)} />;
  }
  const relay = await render(<ChineseRelay />);
  try {
    await click(byText(relay.container, "button", "设置…"));
    actionError = { action: "relay", error: new FakeRequestError(403, undefined, "当前设备权限不足") };
    await click(byText(relay.container, "button", "测试连接"));
    expect(relay.container.textContent).toContain("当前设备权限不足");
    actionError = { action: "relay", error: new FakeRequestError(0, "background_unavailable") };
    await click(byText(relay.container, "button", "测试连接"));
    expect(relay.container.textContent).toContain("暂时无法与后台服务通信，请稍后再试。");
  } finally { await relay.unmount(); }
});

test("duplicate device labels identify the same computer through removal and rename", async () => {
  const pc = devicesData.devices.find(device => device.platform === "windows")!;
  devicesData = { ...devicesData, devices: labels.slice(0, 2).map(({ id, name }) => ({ ...pc, id, name })) };
  const view = await render(<SettingsDevices lang="zh" ready revision={0} />);
  try {
    await settle();
    const actions = (n: number) => view.container.querySelector(`[aria-label="${n} · 会议室的操作"]`);
    expect(actions(1)).toBeTruthy();
    await click(actions(2));
    await click(byText(document.body, '[role="menuitem"]', "移除"));
    expect(view.container.querySelector("dialog")?.textContent).toContain("2 · 会议室");
    await click(byText(view.container.querySelector("dialog")!, "button", "取消"));
    await click(actions(1));
    await click(byText(document.body, '[role="menuitem"]', "改名…"));
    expect(view.container.querySelector<HTMLInputElement>("dialog input")?.value).toBe("会议室");
  } finally { await view.unmount(); }
});

test("the device editor accepts the same names as the backend", () => {
  for (const sample of samples) expect(normalizeDeviceName(sample.input)).toBe(sample.name);
  expect(normalizeDeviceName("😀".repeat(101))).toBeUndefined();
});

test("renaming this computer leaves its role and pairing intact and reloads the visible name", async () => {
  const previous = devicesData;
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    await settle();
    await click(view.container.querySelector('[aria-label="Actions for Studio-PC"]'));
    expect(byText(document.body, '[role="menuitem"]', "Remove")).toBeUndefined();
    await click(byText(document.body, '[role="menuitem"]', "Rename…"));
    const field = view.container.querySelector<HTMLInputElement>('dialog input[aria-label="Device name"]')!;
    expect(field.value).toBe("Studio-PC");
    const save = view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(save.disabled).toBe(true);
    await setInput(field, "   ");
    expect(save.disabled).toBe(true);
    await setInput(field, "  书房工作站  ");
    expect(save.disabled).toBe(false);
    await act(async () => field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await settle();
    expect(calls.renamed).toEqual([["win-aaaa2222", "书房工作站"]]);
    expect(view.container.textContent).toContain("书房工作站");
    expect(view.container.querySelector("dialog")).toBeNull();
    expect(calls.roleUpdated).toEqual([]);
  } finally {
    devicesData = previous;
    await view.unmount();
  }
});

test("an incompatible phone explains its paused sync until the same pairing resumes", async () => {
  const phone = devicesData.devices.find(device => device.platform === "android")!;
  phone.update_required = true;
  const view = await render(<SettingsDevices lang="zh" ready revision={0} />);
  try {
    await settle();
    expect(view.container.textContent).toContain("同步已暂停，请更新手机上的 Tacit");
    expect(view.container.textContent?.match(/上次连接/g)).toHaveLength(1);
    delete phone.update_required;
    await act(async () => { view.rerender(<SettingsDevices lang="zh" ready revision={1} />); });
    await settle();
    expect(view.container.textContent).not.toContain("同步已暂停");
    expect(view.container.textContent?.match(/上次连接/g)).toHaveLength(2);
  } finally { await view.unmount(); }
});

test("devices settings confirms admin demotion and generates a QR code for phone pairing", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  await settle();
  const names = [...view.container.querySelectorAll(".section:first-child .row-text")].map(item => item.firstChild?.textContent);
  expect(names).toEqual(["Studio-PC", "Desk-Mac", "Field-Phone"]);
  expect(view.container.querySelector('[aria-label="Permissions for Studio-PC"]')).toBeNull();
  expect(view.container.querySelector('[aria-label="Actions for Studio-PC"]')).not.toBeNull();
  expect(view.container.textContent).toContain("Desk-Mac");
  expect(view.container.textContent).toContain("Field-Phone");

  // Demote Desk-Mac from admin to view -> requires confirmation dialog
  await chooseRole(view.container, "Desk-Mac", "View");
  await settle();
  expect(calls.roleUpdated).toEqual([]);
  await click(byText(view.container, "button", "Change to view access"));
  await settle();
  expect(calls.roleUpdated).toEqual([["mac-bbbb3333", { role: "view" }]]);

  // Add phone device -> renders SVG QR code
  await click(byText(view.container, "button", "Add device"));
  await settle();
  await click(byText(view.container, "button", "Phone"));
  await settle();
  expect(calls.pairingCreated).toEqual(["view"]);
  expect(view.container.querySelector("svg.qr-code path")?.getAttribute("d")).toBeTruthy();
  await view.unmount();
});

test("a computer invite names the settings category and action on the receiving desktop", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    await settle();
    await click(byText(view.container, "button", "Add device"));
    await click(byText(view.container, "button", "Computer (Mac or Windows)"));
    await click(byText(view.container, "button", "Generate invite"));
    await settle();
    expect(view.container.querySelector("dialog")?.textContent).toContain("Settings › Devices › Use invite link");
  } finally { await view.unmount(); }
});

test("device permission guide distinguishes shared phone access from administration without covering the controls", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    await settle();
    const toggle = view.container.querySelector<HTMLButtonElement>('button[aria-label="About device permissions"]')!;
    const guide = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(guide.hidden).toBe(true);
    await click(toggle);
    expect(guide.hidden).toBe(false);
    expect([...guide.querySelectorAll("dt")].map(item => item.textContent)).toEqual(["Collect", "View", "Manage shared records", "Manage"]);
    expect(guide.querySelectorAll("dd")[2].textContent).toContain("without access to private originals");
    await act(async () => { toggle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(guide.hidden).toBe(true);
    expect(calls.roleUpdated).toHaveLength(0);
  } finally { await view.unmount(); }
});

test("phone-shared-management fixture grants and revokes sharing while keeping the viewing role", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    await settle();
    const phone = view.container.querySelector('[aria-label="Permissions for Field-Phone"]')!;
    expect(phone.textContent?.trim()).toBe("View");
    await chooseRole(view.container, "Field-Phone", "Manage shared records");
    await settle();
    expect(calls.roleUpdated.at(-1)).toEqual(["android-cccc4444", sharedManagement.grant]);
    expect(phone.textContent?.trim()).toBe("Manage shared records");

    await chooseRole(view.container, "Field-Phone", "View");
    await settle();
    expect(calls.roleUpdated.at(-1)).toEqual(["android-cccc4444", sharedManagement.revoke]);
    await chooseRole(view.container, "Field-Phone", "Collect");
    await settle();
    expect(phone.textContent?.trim()).toBe("Collect");
    const menu = await roleMenu(view.container, "Field-Phone");
    expect(menu.querySelector('[aria-checked="true"]')?.textContent).toContain("Upload this device’s records only");
    expect(menu.textContent).toContain("Upload records and view the timeline");
    expect(menu.textContent).toContain("Edit, correct, highlight, and delete shared records.");
    await click([...menu.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent?.startsWith("Manage shared records")));
    await settle();
    expect(calls.roleUpdated.at(-1)).toEqual(["android-cccc4444", sharedManagement.grant]);
    expect(phone.textContent?.trim()).toBe("Manage shared records");
  } finally { await view.unmount(); }
});

test("an expired invitation hides both the link and QR code", async () => {
  inviteExpires = -1000;
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    await settle();
    await click(byText(view.container, "button", "Add device"));
    await click(byText(view.container, "button", "Phone"));
    await settle();
    expect(view.container.querySelector("dialog")?.textContent).toContain("Invite expired");
    expect(view.container.querySelector("dialog .qr-code")).toBeNull();
    expect(view.container.querySelector("dialog")?.textContent).not.toContain("Copy invite link");
    expect(byText(view.container, "button", "Generate again")).toBeTruthy();
  } finally { await view.unmount(); }
});

test("cross-network settings surface only when a second device or relay information makes them relevant", () => {
  expect(showsRelayConnections(true, 0, relayData)).toBe(false);
  expect(showsRelayConnections(true, 0)).toBe(false);
  expect(showsRelayConnections(true, 1, relayData)).toBe(true);
  expect(showsRelayConnections(true, 0, { ...relayData, mode: "custom" })).toBe(true);
  expect(showsRelayConnections(true, 0, { ...relayData, retiring: [relayData] })).toBe(true);
  expect(showsRelayConnections(true, 0, undefined, true)).toBe(true);
  expect(showsRelayConnections(false, 0)).toBe(true);
});

test("a blocked port is opened with one click on private and public networks, and a firewall nobody can read stops nothing", async () => {
  for (const state of ["allowed", "blocked", "public", "unknown"] as const) {
    firewallStatus = state;
    calls.pairingCreated = [];
    const view = await render(<SettingsDevices lang="en" ready revision={0} local />);
    try {
      await settle();
      const blocked = state === "blocked" || state === "public";
      await click(byText(view.container, "button", "Add device"));
      await click(byText(view.container, "dialog button", "Phone"));
      await settle();
      expect(calls.pairingCreated).toEqual(blocked ? [] : ["view"]);
      if (blocked) {
        const dialog = view.container.querySelector("dialog")!;
        expect(dialog.textContent).toContain(state === "public" ? "treats this network as public" : "Windows Firewall blocks");
        await click(byText(dialog, "button", "Allow connections"));
        await settle();
        expect(calls.pairingCreated).toEqual(["view"]);
      }
    } finally { await view.unmount(); }
  }
});

test("paired devices that Windows shuts out again are mentioned below the list", async () => {
  firewallStatus = "public";
  devicesData = { ...devicesData, lan: { open: true, port: 47824, addrs: [] } };
  const view = await render(<SettingsDevices lang="en" ready revision={0} local />);
  try {
    await settle();
    await click(byText(view.container, "button", "Allow connections"));
    await settle();
    expect(view.container.textContent).not.toContain("Allow connections");
  } finally { await view.unmount(); }
});

test("the backend port form ignores unchanged values, rejects invalid input, and reports a restart", async () => {
  const view = await render(<LocalBackend lang="en" ready generation={0} refresh={async () => {}} />);
  try {
    await settle();
    const input = view.container.querySelector("input")!;
    expect(input.value).toBe("49823");
    expect(view.container.textContent).not.toContain("Save and restart");
    await setInput(input, "65536");
    expect((byText(view.container, "button", "Save and restart") as HTMLButtonElement).disabled).toBeTrue();
    expect(view.container.textContent).toContain("Enter a whole number");
    await click(byText(view.container, "button", "Revert changes"));
    expect(input.value).toBe("49823");
    await setInput(input, "49825");
    await click(byText(view.container, "button", "Save and restart"));
    expect(calls.onlinePorts).toEqual([49825]);
    expect(calls.offlinePorts).toEqual([]);
    expect(view.container.textContent).toContain("Restarting the background service");
    expect(input.disabled).toBeTrue();
    await act(async () => { await Bun.sleep(1050); });
    expect(view.container.textContent).toContain("Port updated.");
  } finally { await view.unmount(); }
});

test("the original audio retention editor reverts an unsaved change using the Mac label", async () => {
  const scope = { lang: "zh", ready: true } as React.ContextType<typeof SettingsContext>;
  const view = await render(<SettingsContext.Provider value={scope}><AudioRetention /></SettingsContext.Provider>);
  try {
    const input = view.container.querySelector<HTMLInputElement>('input[type="number"]')!;
    await setInput(input, "18");
    await click(byText(view.container, "button", "撤销修改"));
    expect(input.valueAsNumber).toBe(7);
    expect(byText(view.container, "button", "撤销修改")).toBeUndefined();
  } finally { await view.unmount(); }
});

test("a port conflict can be corrected even when the backend cannot start", async () => {
  const view = await render(<LocalBackend lang="en" ready={false} failure="Port in use" generation={0} refresh={async () => {}} />);
  try {
    await settle();
    const input = view.container.querySelector("input")!;
    expect(input.disabled).toBeFalse();
    expect(view.container.textContent).toContain("Port in use");
    await setInput(input, "49828");
    await click(byText(view.container, "button", "Prepare again"));
    expect(calls.offlinePorts).toEqual([49828]);
    expect(calls.onlinePorts).toEqual([]);
  } finally { await view.unmount(); }
});

test("removing a device requires confirmation from its actions menu", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    await settle();
    await click(view.container.querySelector('button[aria-label="Actions for Field-Phone"]'));
    await click(byText(document.body, '[role="menuitem"]', "Remove"));
    expect(calls.removed).toEqual([]);
    await click(byText(view.container.querySelector("dialog")!, "button", "Remove"));
    expect(calls.removed).toEqual(["android-cccc4444"]);
  } finally { await view.unmount(); }
});


test("a replacement invitation expires while the confirmation is open and Back accepts a new one", async () => {
  replacementLifetime = 100;
  const view = await render(<SettingsRemoteBackend lang="en" remote={{ ...connected, frozen: true }}
    onChanged={async () => {}} openModels={() => {}} />);
  try {
    await click(byText(view.container, "button", "Pair again"));
    await setInput(view.container.querySelector("input[type=password]")!, "tacit://pair?d=example");
    await click(byText(view.container, "button", "Check connection"));
    const confirm = byText(view.container, "button", "Pair again") as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    await settle(120);
    expect(confirm.disabled).toBe(true);
    expect(calls.committed).toBe(0);
    expect(view.container.textContent).toContain("The invite link has expired. Go back and paste a new link.");
    await click(byText(view.container, "button", "Back"));
    expect(view.container.querySelector<HTMLInputElement>("input[type=password]")?.value).toBe("");
    expect(view.container.textContent).not.toContain("The invite link has expired");
  } finally { await view.unmount(); }
});

test("a restored replacement cannot be submitted after its prepared state expires", async () => {
  const prepared: CheckedTarget = { hub_id: "hub-mac99", hub_name: "Desk-Mac", device_id: "win-fixture", role: "admin", channel: "relay", repairing: true };
  remoteState = { ...connected, prepared };
  const view = await render(<SettingsRemoteBackend lang="en" remote={remoteState} onChanged={async () => {}} openModels={() => {}} />);
  try {
    const confirm = byText(view.container, "button", "Pair again") as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    remoteState = { ...connected, prepared: null };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(confirm.disabled).toBe(true);
    expect(view.container.textContent).toContain("The invite link has expired");
    expect(calls.committed).toBe(0);
  } finally { await view.unmount(); }
});

test("an unavailable local service can be retried and still offers the invitation wizard", async () => {
  let invited = 0, checked = 0;
  const ui = await render(<SettingsDevices lang="en" ready={false} local revision={0}
    retryStatus={async () => { checked++; }} useInvite={() => { invited++; }} />);
  try {
    await click(byText(ui.container, "button", "Retry"));
    await click(byText(ui.container, "button", "Use invite link"));
    expect([checked, invited]).toEqual([1, 1]);
    expect(byText(ui.container, "button", "Add device")).toBeUndefined();
  } finally { await ui.unmount(); }
});

test("a backend without device management shows the update message instead of Retry", async () => {
  devicesHttpError = 404;
  const unsupported = await render(<SettingsDevices lang="zh" ready revision={0} local useInvite={() => {}} />);
  try {
    expect(unsupported.container.textContent).toContain("需要更新后台服务才能管理设备。");
    expect(byText(unsupported.container, "button", "重试")).toBeUndefined();
    expect(byText(unsupported.container, "button", "使用邀请链接")).toBeDefined();
  } finally { await unsupported.unmount(); }
  devicesHttpError = 503;
  const unavailable = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    expect(byText(unavailable.container, "button", "Retry")).toBeDefined();
  } finally { await unavailable.unmount(); }
});

test("a device row's context menu explains roles and preserves demotion confirmation", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    const row = byText(view.container, ".row", "Desk-Mac")!;
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    const menu = document.querySelector('[role=menu][aria-label="Device permissions"]')!;
    expect(menu.textContent).toContain("Upload records and view the timeline and non-private originals");
    expect(menu.textContent).toContain("Upload this device’s records only; no timeline access");
    expect(byText(menu, "button", "Remove")).toBeDefined();
    await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector("[role=menu]")).toBeNull();
    const role = row.querySelector('[aria-label="Permissions for Desk-Mac"]')!;
    await act(async () => role.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })));
    await click(byText(document.querySelector("[role=menu]")!, "button", "Change to view access"));
    expect(calls.roleUpdated).toEqual([]);
    await click(byText(view.container.querySelector("dialog")!, "button", "Change to view access"));
    expect(calls.roleUpdated).toEqual([["mac-bbbb3333", { role: "view" }]]);
  } finally { await view.unmount(); }
});

test("a running backend shows outbox problems next to its port", async () => {
  const scope = { lang: "zh", ready: true, generation: 0, snapshot: {
    hub: { state: "running" }, remote: localRemote, delivery: { waiting: 2, issue: "encrypted_on_disk" },
    deliveryProblem: "后台未确认完整接收，待发送记录已保留。",
  } } as React.ContextType<typeof SettingsContext>;
  const view = await render(<SettingsContext.Provider value={scope}><Backend /></SettingsContext.Provider>);
  try {
    expect(view.container.querySelector<HTMLInputElement>("input")?.value).toBe(String(port));
    const status = [...view.container.querySelectorAll(".row")].find(row => row.querySelector(".row-text")?.textContent === "状态");
    expect(status?.textContent).toContain("后台未确认完整接收，待发送记录已保留。");
  } finally { await view.unmount(); }
});

test("re-pair cancellation and recovery and return preview explain the operation that failed", async () => {
  for (const [action, button, expected, code] of [
    ["cancel", "取消重新配对", "无法取消这次重新配对，请重试。", "fixture_failure"],
    ["resume", "恢复切换", "无法恢复上次的重新配对。", "fixture_failure"],
    ["preview", "切回这台电脑", "无法读取可转回本机的记录数量，请重试。", "fixture_failure"],
    ["cancel", "取消重新配对", "请联系服务器管理员清理本次配对。", "remote_cleanup_required"],
    ["resume", "恢复切换", "重新配对尚未收尾，已保留恢复进度。", "repair_recovery_required"],
    ["preview", "切回这台电脑", "后台切换已经在进行。", "switch_write_paused"],
    ["preview", "切回这台电脑", "无法停止或恢复这台电脑的后台服务。", "local_service_unavailable"],
    ["resume", "恢复切换", "无法核对上一次后台切换的状态。", "switch_checkpoint_invalid"],
    ["resume", "恢复切换", "后台仍有操作未确认，等待超时。", "requests_still_pending"],
    ["resume", "恢复切换", "待发送记录尚未安全保存。", "outbox_not_persisted"],
    ["resume", "恢复切换", "后台切换仍需恢复，已保留进度。", "switch_recovery_failed"],
  ] as const) {
    remoteFailure = { action, code };
    const remote = action === "preview" ? connected : { ...connected, recovery: "repair" as const, can_cancel_repair: true };
    const view = await render(<SettingsRemoteBackend lang="zh" remote={remote} onChanged={async () => {}} openModels={() => {}} />);
    try {
      await click(byText(view.container, "button", button));
      expect(view.container.textContent).toContain(expected);
    } finally { await view.unmount(); }
  }
});

test("device reads explain an unavailable secure link and an unreadable reply", async () => {
  for (const [reason, detail] of [
    ["device_link", "这台电脑和后台之间的加密连接还没建好"],
    ["bad_response", "后台返回的内容读不出来，可能版本不一致"],
  ]) {
    devicesReason = reason;
    const view = await render(<SettingsDevices lang="zh" ready revision={0} />);
    try {
      expect(view.container.querySelector("[role=alert]")?.textContent).toBe(`暂时无法读取设备：${detail}。`);
      expect(byText(view.container, "button", "重试")).toBeDefined();
    } finally { await view.unmount(); }
  }
});

test("a malformed invite expiry gets a specific error and an oversized QR leaves the link copyable", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  try {
    await click(byText(view.container, "button", "Add device"));
    inviteOverride = { expires_at: "not a date" };
    await click(byText(view.container, "button", "Phone"));
    expect(view.container.querySelector("dialog [role=alert]")?.textContent).toBe("The invitation has an invalid expiration time");
    inviteOverride = { uri: "tacit://pair?d=" + "x".repeat(4000) };
    await click(byText(view.container, "button", "Phone"));
    expect(view.container.querySelector("dialog")?.textContent).toContain("The QR code couldn't be displayed. Copy the invite link to continue.");
    expect(view.container.querySelector("svg.qr-code")).toBeNull();
    expect(byText(view.container, "button", "Copy invite link")).toBeDefined();
  } finally { await view.unmount(); }
});

test("an offline port save failure points to data-folder access", async () => {
  offlinePortError = "save_port_failed";
  const view = await render(<LocalBackend lang="en" ready={false} failure="Port in use" generation={0} refresh={async () => {}} />);
  try {
    await setInput(view.container.querySelector("input")!, "49828");
    await click(byText(view.container, "button", "Prepare again"));
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("The port couldn't be saved. Check access to the data folder.");
  } finally { await view.unmount(); }
});
