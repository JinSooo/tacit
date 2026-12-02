import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import type { CheckedTarget, ParsedInvitation, RemoteBackendSnapshot, SecurityEvent, SwitchPreview } from "./backendTypes";
import type { DeviceSettings, RelaySettings } from "./settingsTypes";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

const calls = {
  checked: 0,
  committed: 0,
  paused: 0,
  switchedBack: 0,
  deletedBackup: 0,
  relaySaved: [] as unknown[],
  relayTested: [] as string[],
  roleUpdated: [] as [string, string][],
  pairingCreated: [] as string[],
  securityAcked: [] as string[],
};

let devicesData: DeviceSettings = {
  hub_id: "hub-demo01",
  lan: { open: true, port: 47824, addrs: ["192.168.1.10:47824"] },
  pairing: null,
  current_device_id: "win-aaaa2222",
  devices: [
    { id: "win-aaaa2222", name: "Studio-PC", platform: "windows", paired_at: "2026-01-01T00:00:00Z", last_seen: "2026-01-02T00:00:00Z", records: 12, pending_changes: 0, role: "admin" },
    { id: "mac-bbbb3333", name: "Desk-Mac", platform: "mac", paired_at: "2026-01-01T01:00:00Z", last_seen: "2026-01-02T00:00:00Z", records: 40, pending_changes: 0, role: "admin" },
    { id: "android-cccc4444", name: "Field-Phone", platform: "android", paired_at: "2026-01-01T02:00:00Z", last_seen: "2026-01-02T00:00:00Z", records: 5, pending_changes: 0, role: "view" },
  ],
};

let relayData: RelaySettings = {
  mode: "off", url: null, connected: false, last_fetch_at: null, paused_until: null,
  used_bytes: null, unprocessable: 0, devices: [], usage: null, retiring: [],
};

let securityEventsData: SecurityEvent[] = [];
let relayTestFails = false;

mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    remoteParseInvite: async (): Promise<ParsedInvitation> => ({
      hub_id: "hub-mac99", hub_name: "Desk-Mac", hub_pk: "pk",
      addrs: ["http://192.168.1.50:47824"], expires_at: new Date(Date.now() + 300_000).toISOString(),
      role: "admin", has_relay: false,
    }),
    remoteCheckConnection: async (): Promise<CheckedTarget> => {
      calls.checked += 1;
      return {
        hub_id: "hub-mac99", hub_name: "Desk-Mac", device_id: "win-dddd5555",
        role: "admin", channel: { direct: { origin: "http://192.168.1.50:47824" } }, repairing: false,
      };
    },
    remoteCancelPending: async () => {},
    remoteSwitchPreview: async (): Promise<SwitchPreview> => ({
      total: 18, private_count: 2, backup_path: "C:\\Example\\Tacit",
      paired_devices: [{ id: "android-cccc4444", name: "Field-Phone", platform: "android" }],
    }),
    remoteCommitSwitch: async () => { calls.committed += 1; return localRemote; },
    remoteReconnectRetained: async () => localRemote,
    remoteReauthenticate: async () => localRemote,
    remotePauseImport: async () => { calls.paused += 1; return localRemote; },
    remoteResumeImport: async () => localRemote,
    remoteSwitchBack: async () => { calls.switchedBack += 1; return localRemote; },
    remoteDeleteBackup: async () => { calls.deletedBackup += 1; return localRemote; },
    relaySettings: async () => relayData,
    testRelay: async (url: string) => {
      calls.relayTested.push(url);
      if (relayTestFails) throw new Error("unavailable");
      return { tacit_relay: 1, limits: { space_bytes: 50 * 1_048_576, message_bytes: 1_048_576, retention_days: 7 } };
    },
    saveRelay: async (body: unknown) => {
      calls.relaySaved.push(body);
      relayData = { ...relayData, mode: "custom", url: "https://relay.example.test", connected: true };
      return relayData;
    },
    deviceSettings: async () => devicesData,
    createDevicePairing: async (role: string) => {
      calls.pairingCreated.push(role);
      return { uri: `tacit://pair?d=example-${role}-payload`, expires_at: new Date(Date.now() + 300_000).toISOString() };
    },
    cancelDevicePairing: async () => ({ ok: true }),
    updateDeviceRole: async (id: string, role: string) => { calls.roleUpdated.push([id, role]); },
    removeDevice: async () => {},
    backendStatus: async () => ({ distill: { last_ok_at: "2026-01-02T00:00:00Z", config_error: null } }),
    models: async () => ({ tested_at: { minute: "2026-01-02T00:00:00Z" } }),
    agents: async () => [{ id: "claude-code", connected: true }],
    pending: async () => [],
    updateNotice: async () => null,
    securityEvents: async () => securityEventsData,
    ackSecurityEvent: async (id: string) => { calls.securityAcked.push(id); return { acknowledged: true }; },
    logs: async () => {},
    icon: async () => null,
  },
}));

const { SettingsRemoteBackend } = await import("./SettingsRemoteBackend");
const { SettingsRelay } = await import("./SettingsRelay");
const { SettingsDevices } = await import("./SettingsDevices");
const { TimelineNotice } = await import("./TimelineNotice");

const localRemote: RemoteBackendSnapshot = {
  mode: "local", generation: 0, binding_error: null, hub_id: null, hub_name: null,
  device_id: null, role: null, channel: null, frozen: false, has_relay: false,
  direct_origin: null, import: null, local_backup: null, retained: [],
};

async function setInput(el: HTMLInputElement, value: string) {
  const key = Object.keys(el).find(k => k.startsWith("__reactProps"))!;
  const props = (el as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
  await act(async () => {
    props.onChange({ target: { value } });
  });
}

async function setSelect(el: HTMLSelectElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  calls.checked = 0;
  calls.committed = 0;
  calls.paused = 0;
  calls.switchedBack = 0;
  calls.deletedBackup = 0;
  calls.relaySaved = [];
  calls.relayTested = [];
  calls.roleUpdated = [];
  calls.pairingCreated = [];
  calls.securityAcked = [];
  relayData = {
    mode: "off", url: null, connected: false, last_fetch_at: null, paused_until: null,
    used_bytes: null, unprocessable: 0, devices: [], usage: null, retiring: [],
  };
  securityEventsData = [];
  relayTestFails = false;
});

test("remote backend wizard walks through invite check, paired-device confirmation, and switch commit", async () => {
  let changed = 0;
  const view = await render(
    <SettingsRemoteBackend lang="en" remote={localRemote} onChanged={async () => { changed += 1; }} openModels={() => {}} />,
  );
  await click(byText(view.container, "button", "Connect to a remote service"));
  await settle();

  const input = view.container.querySelector("input[type=password]") as HTMLInputElement;
  await setInput(input, "tacit://pair?d=demo");
  await settle();
  expect(view.container.textContent).toContain("Desk-Mac");

  await click(byText(view.container, "button", "Check connection"));
  await settle();
  expect(calls.checked).toBe(1);
  expect(view.container.textContent).toContain("Direct (http://192.168.1.50:47824)");

  await click(byText(view.container, "button", "Continue"));
  await settle();
  expect(view.container.textContent).toContain("Field-Phone");

  const switchBtn = byText(view.container, "button", "Switch backend") as HTMLButtonElement;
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

test("remote backend view shows import controls, local backup delete, and switch-back dialog", async () => {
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
  const view = await render(
    <SettingsRemoteBackend lang="en" remote={connected} onChanged={async () => {}} openModels={() => {}} />,
  );
  expect(view.container.textContent).toContain("Connected to Desk-Mac");
  expect(view.container.textContent).toContain("Confirmed 5 / 20");

  await click(byText(view.container, "button", "Pause import"));
  await settle();
  expect(calls.paused).toBe(1);

  await click(byText(view.container, "button", "Delete local backup…"));
  await settle();
  await click(byText(view.container.querySelector("dialog")!, "button", "Delete"));
  await settle();
  expect(calls.deletedBackup).toBe(1);

  await click(byText(view.container, "button", "Switch back to this computer"));
  await settle();
  await click(byText(view.container.querySelector("dialog")!, "button", "Switch back"));
  await settle();
  expect(calls.switchedBack).toBe(1);
  await view.unmount();
});

test("relay settings tests and saves a custom relay URL", async () => {
  const view = await render(<SettingsRelay lang="en" ready revision={0} />);
  await settle();
  const details = view.container.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toContain("Off");
  details.open = true;
  await setSelect(view.container.querySelector("select") as HTMLSelectElement, "custom");
  await settle();
  await setInput(view.container.querySelector("input[type=url]") as HTMLInputElement, "https://relay.example.test");
  await settle();

  await click(byText(view.container, "button", "Test connection"));
  await settle();
  expect(calls.relayTested).toEqual(["https://relay.example.test"]);
  expect(view.container.textContent).toContain("50 MB");

  await click(byText(view.container, "button", "Save"));
  await settle();
  expect(calls.relaySaved).toEqual([{ mode: "custom", url: "https://relay.example.test" }]);
  expect(details.querySelector("summary")?.textContent).toContain("Configured");
  await view.unmount();
});

test("relay errors stay visible when connection details are closed", async () => {
  relayTestFails = true;
  relayData = { ...relayData, mode: "custom", url: "https://relay.example.test" };
  const view = await render(<SettingsRelay lang="en" ready revision={0} />);
  await settle();
  const details = view.container.querySelector("details")!;
  details.open = true;
  await click(byText(view.container, "button", "Test connection"));
  details.open = false;
  expect(view.container.querySelector("[role=alert]")?.textContent).toContain("Could not reach this relay mailbox.");
  expect(details.querySelector("[role=alert]")).toBeNull();
  expect(view.container.querySelector("[role=status]")?.textContent).toContain("Relay mailbox disconnected.");
  await view.unmount();
});

test("devices settings confirms admin demotion and generates a QR code for phone pairing", async () => {
  const view = await render(<SettingsDevices lang="en" ready revision={0} />);
  await settle();
  expect(view.container.textContent).toContain("Studio-PC");
  expect(view.container.textContent).toContain("Desk-Mac");
  expect(view.container.textContent).toContain("Field-Phone");

  // Demote Desk-Mac from admin to view -> requires confirmation dialog
  const macSelect = view.container.querySelector('select[aria-label="Role for Desk-Mac"]') as HTMLSelectElement;
  await setSelect(macSelect, "view");
  await settle();
  expect(calls.roleUpdated).toEqual([]);
  await click(byText(view.container, "button", "Change to View"));
  await settle();
  expect(calls.roleUpdated).toEqual([["mac-bbbb3333", "view"]]);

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
    await click(byText(view.container, "button", "Another computer"));
    await click(byText(view.container, "button", "Generate invitation link"));
    await settle();
    expect(view.container.querySelector(".invite-active")?.textContent).toContain("Settings › Devices & connections › Connect to a remote service");
  } finally { await view.unmount(); }
});

test("timeline notice renders and acknowledges security events", async () => {
  securityEventsData = [{ id: "11111111-2222-3333-4444-555555555555", at: "2026-01-02T00:00:00Z", action: "pair.complete" }];
  const view = await render(
    <TimelineNotice snapshot={{ hub: { state: "running" } } as never} statusError={false} projects={[]} lang="en" openSettings={() => {}} onProjectChange={() => {}} />,
  );
  await settle();
  expect(view.container.textContent).toContain("Another admin device was paired");
  await click(byText(view.container, "button", "Got it"));
  await settle();
  expect(calls.securityAcked).toEqual(["11111111-2222-3333-4444-555555555555"]);
  expect(view.container.textContent).not.toContain("Another admin device was paired");
  await view.unmount();
});
