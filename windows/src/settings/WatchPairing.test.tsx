import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import sample from "../../../schema/fixtures/watch-desktop-pairing.json";
import { byText, click, deferred, installDom, removeDom, render, type Rendered } from "../testing";
import type { DeviceSettings } from "../settingsTypes";

const path = "/v1/settings/devices/watch";
const query = { backend_generation: "7" };
type Request = { path: string; method: string; body?: unknown; query: unknown };
const requests: Request[] = [];
const edits: Request[] = [];
const ordinary = mock(() => {});
const changed = mock(() => {});
const close = mock(() => {});
let firewall: "allowed" | "blocked";
let respond: (url: string, method: string) => Promise<unknown>;
let devices: DeviceSettings;
class ApiError extends Error { constructor(readonly status: number) { super("test"); } }
const runtime = globalThis as typeof globalThis & { isTauri?: boolean };
runtime.isTauri = true;
const { api } = await import("../api");
const { SettingsDevices } = await import("./Devices");
const { AddDevice } = await import("./AddDevice");
const { deviceLabels } = await import("../deviceLabels");
let ui: Rendered;
const dialog = () => ui.container.querySelector<HTMLDialogElement>("dialog")!;
const button = (name: string) => byText(ui.container, "button", name) as HTMLButtonElement | undefined;
const tick = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
async function open() {
  ui = await render(<AddDevice lang="en" local watchGeneration={7} changed={changed} close={close} />);
  expect(requests).toHaveLength(0);
  await click(button("Apple Watch"));
}

beforeAll(() => {
  installDom();
  // Use the production web API and intercept the final Tauri call. No server or firewall changes.
  mockIPC(async (command, args) => {
    if (command === "device_firewall") return firewall;
    if (command === "allow_device_port") return firewall = "allowed";
    if (command === "diagnostic_button") return;
    if (command !== "hub_request") return ordinary();
    const request = args as Request;
    if (request.path === "/v1/settings/devices" && request.method === "GET") return { status: 200, body: devices };
    if (request.path.startsWith(path + "-")) {
      edits.push(request);
      return { status: 200, body: { ok: true } };
    }
    if (![path, path + "/approve", path + "/cancel"].includes(request.path)) return ordinary();
    requests.push(request);
    try { return { status: 200, body: await respond(request.path, request.method) }; }
    catch (error) {
      if (error instanceof ApiError && error.status) return { status: error.status, body: {} };
      throw error;
    }
  });
});
afterAll(async () => { clearMocks(); delete runtime.isTauri; await removeDom(); });
beforeEach(() => {
  setSystemTime(new Date(sample.now));
  requests.length = 0;
  edits.length = 0;
  ordinary.mockClear(); changed.mockClear(); close.mockClear();
  firewall = "allowed";
  respond = async (url, method) => url.endsWith("/cancel") ? { ok: true } : method === "POST" ? sample.waiting : sample.verify;
  devices = { devices: [], lan: { open: false, port: 47824, addrs: [] }, current_device_id: "win-sample", hub_id: null, pairing: null };
});
afterEach(async () => {
  await ui?.unmount();
  setSystemTime();
  expect(ordinary).not.toHaveBeenCalled();
});

test("the public device picker offers phones and computers, even on a native local service with a watch", async () => {
  devices.devices.push({ ...sample.watch, role: "collect" });
  ui = await render(<SettingsDevices lang="zh" ready local revision={7} />);
  expect(ui.container.textContent).toContain("仅接收录音");
  await click(button("添加设备"));
  expect(dialog().textContent).toContain("手机");
  expect(dialog().textContent).toContain("电脑（Mac 或 Windows）");
  expect(dialog().textContent).not.toContain("Apple Watch");
  expect(requests).toHaveLength(0);
});

test("the development picker uses the watch route and requests a refresh only after both devices agree", async () => {
  ui = await render(<AddDevice lang="zh" local watchGeneration={7} changed={changed} close={close} />);
  expect(requests).toHaveLength(0);
  await click(button("Apple Watch"));
  expect(requests).toEqual([{ path, query, method: "POST", body: {} }]);
  expect(dialog().textContent).toContain(sample.waiting.addrs[0]);
  expect(dialog().textContent).toContain("底部的电脑图标，输入这个地址");
  expect(dialog().textContent).not.toContain("连接电脑");
  expect(dialog().querySelector("svg.qr-code")).toBeNull();
  expect(dialog().querySelector(".primary")).toBeNull();
  await click(button("换个地址"));
  expect(dialog().textContent).toContain(sample.waiting.addrs[1]);
  await tick();
  expect(dialog().querySelector(".watch-code [aria-hidden]")?.textContent).toBe("0073 4186");
  expect(dialog().textContent).toContain("在本机转写");
  expect(requests.at(-1)).toEqual({ path, method: "GET", query, body: undefined });
  respond = async () => sample.approved;
  await click(button("数字一致"));
  expect(requests.at(-1)).toEqual({ path: path + "/approve", method: "POST", query, body: { session: "desk-sample", code: "00734186" } });
  expect(dialog().textContent).toContain("请在 Apple Watch 上确认");
  expect(dialog().textContent).toContain("0073 4186");
  expect(dialog().querySelector(".primary")).toBeNull();
  expect(changed).not.toHaveBeenCalled();
  respond = async () => sample.paired;
  await tick();
  expect(dialog().querySelector(".pair-result")?.textContent).toContain("已连接 Apple Watch");
  expect(dialog().textContent).toBe("已连接 Apple Watch");
  expect(dialog().getAttribute("aria-label")).toBe("已连接 Apple Watch");
  expect(changed).toHaveBeenCalledTimes(1);
  await tick();
  expect(requests).toHaveLength(4);
});

test("remote managers never see the watch in the list or in the picker", async () => {
  devices.devices.push({ ...sample.watch, role: "collect" });
  ui = await render(<SettingsDevices lang="en" ready revision={7} />);
  await click(button("Add device"));
  expect(ui.container.textContent).not.toContain("Apple Watch");
  expect(requests).toHaveLength(0);
});

test("changing the backend withdraws the open comparison and cancels only the old generation", async () => {
  devices.devices.push({ ...sample.watch, role: "collect" });
  await open();
  await tick();
  expect(dialog().textContent).toContain("0073 4186");
  await act(async () => {
    ui.rerender(<AddDevice lang="en" local={false} changed={changed} close={close} />);
  });
  expect(ui.container.textContent).not.toContain("Apple Watch");
  expect(ui.container.textContent).not.toContain("0073");
  expect(requests.at(-1)).toEqual({ method: "POST", path: path + "/cancel", query, body: { session: "desk-sample" } });
  await tick();
  expect(requests).toHaveLength(3);
});

test("a local watch keeps rename and removal, has no permission menu and does not count as a mailbox peer", async () => {
  const count = mock((_n: number) => {});
  devices.devices.push({ ...sample.watch, role: "collect" });
  ui = await render(<SettingsDevices lang="en" ready local revision={7} onDeviceCount={count} />);
  expect(ui.container.textContent).toContain("Receive recordings only");
  expect(count).toHaveBeenLastCalledWith(0);
  expect(deviceLabels([], "zh")("watch-ax6bcd27")).toBe("Apple Watch");
  expect(ui.container.querySelector('[aria-label="Permissions for Apple Watch"]')).toBeNull();
  await click(ui.container.querySelector('[aria-label="Actions for Apple Watch"]'));
  expect(document.body.querySelector('[role="menu"]')?.textContent).toBe("Rename…Remove");
  await click(byText(document.body, '[role="menuitem"]', "Rename"));
  const field = dialog().querySelector("input")!;
  expect(field.value).toBe("Apple Watch");
  // Use the same controlled-input adapter as the existing device editor tests in happy-dom.
  const key = Object.keys(field).find(k => k.startsWith("__reactProps"))!;
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
  await act(async () => { props.onChange({ target: { value: "Studio watch" } }); });
  expect(dialog().querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
  await act(async () => { field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(edits).toEqual([{ method: "PUT", path: path + "-ax6bcd27/name", body: { name: "Studio watch" }, query }]);
  await act(async () => {
    ui.container.querySelector(".row")?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  expect(document.body.querySelector('[role="menu"]')?.textContent).toBe("Rename…Remove");
  await click(byText(document.body, '[role="menuitem"]', "Remove"));
  expect(dialog().textContent).toContain("Saved records are kept");
  await click(byText(dialog(), "button", "Remove"));
  expect(edits[1]).toEqual({ method: "DELETE", path: path + "-ax6bcd27", query, body: undefined });
  expect(() => api.renameDevice(sample.watch.id, "Studio watch")).toThrow();
  expect(() => api.removeDevice(sample.watch.id)).toThrow();
  expect(edits).toHaveLength(2);
});

test("Windows only proceeds past a blocking firewall on an explicit choice", async () => {
  firewall = "blocked";
  await open();
  expect(requests).toHaveLength(0);
  await click(button("Allow connections"));
  expect(requests).toEqual([{ path, query, method: "POST", body: {} }]);
  await act(async () => { dialog().dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(requests.at(-1)).toEqual({ path: path + "/cancel", method: "POST", query, body: { session: "desk-sample" } });
  expect(close).toHaveBeenCalledTimes(1);
});

test("an obsolete GET cannot undo an approval, and a lost reply is read back without resending it", async () => {
  await open();
  await tick();
  const old = deferred<unknown>();
  respond = async (_url, method) => { if (method === "POST") throw new ApiError(0); return old.promise; };
  await tick();
  await click(button("Pair if codes match"));
  expect(button("Pair if codes match")?.disabled).toBe(true);
  await act(async () => { old.resolve(sample.replaced); });
  expect(dialog().textContent).toContain("Trying again");
  respond = async () => sample.paired;
  await tick();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(requests.filter(r => r.path.endsWith("approve"))).toHaveLength(1);
});

test("409 or a replaced session immediately withdraws approval and allows a fresh attempt", async () => {
  await open();
  await tick();
  respond = async () => { throw new ApiError(409); };
  await click(button("Pair if codes match"));
  expect(dialog().querySelector(".watch-code")).toBeNull();
  respond = async (url, method) => url.endsWith("/cancel") ? { ok: true } : method === "POST" ? sample.waiting : sample.replaced;
  await click(button("Start again"));
  await tick();
  expect(dialog().textContent).not.toContain("4321");
  expect(dialog().querySelector(".watch-code")).toBeNull();
  expect(button("Start again")).toBeDefined();
  const before = requests.length;
  await click(button("Cancel"));
  expect(requests).toHaveLength(before);
});

test("invalid codes, unknown states, expired invites and idle never allow pairing", async () => {
  await open();
  for (const bad of [...sample.invalid_codes.map(code => ({ ...sample.verify, code })), sample.idle,
    { ...sample.verify, state: "unknown" }, { ...sample.verify, code: 12345678 },
    { ...sample.waiting, addrs: [] }, { ...sample.waiting, addrs: sample.invalid_addresses },
    { ...sample.waiting, expires_at: sample.now }, { ...sample.waiting, expires_at: false },
    { ...sample.paired, device_id: "mac-ax6bcd27" }]) {
    respond = async (url, method) => url.endsWith("/cancel") ? { ok: true } : method === "POST" ? sample.waiting : bad;
    await tick();
    expect(dialog().querySelector(".watch-code")).toBeNull();
    expect(button("Pair if codes match")).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    await click(button("Start again"));
  }
});

test("a lost start needs a fresh click, and only numeric addresses with valid ports are shown", async () => {
  respond = async () => { throw new ApiError(0); };
  await open();
  await tick();
  expect(requests).toHaveLength(1);
  expect(dialog().textContent).toContain("Couldn’t start pairing");
  respond = async () => ({ ...sample.waiting, addrs: [...sample.invalid_addresses, sample.waiting.addrs[1]] });
  await click(button("Start again"));
  expect(dialog().textContent).toContain(sample.waiting.addrs[1]);
  expect(button("Next address")).toBeUndefined();
  expect(requests).toHaveLength(2);
});

test("the alternate picker cycles only through private LAN addresses", async () => {
  respond = async () => ({ ...sample.waiting, addrs: [...sample.invalid_addresses, sample.valid_addresses[0], ...sample.valid_addresses] });
  await open();
  for (const address of sample.valid_addresses) {
    expect(dialog().querySelector(".watch-address span")?.textContent).toBe(address);
    await click(button("Next address"));
  }
  expect(dialog().querySelector(".watch-address span")?.textContent).toBe(sample.valid_addresses[0]);
});

test("an approved code cannot be approved again after a state regression", async () => {
  await open();
  await tick();
  respond = async () => sample.approved;
  await click(button("Pair if codes match"));
  expect(dialog().textContent).toContain("0073 4186");
  respond = async () => sample.verify;
  await tick();
  expect(dialog().querySelector(".watch-code")).toBeNull();
  expect(button("Pair if codes match")).toBeUndefined();
  expect(button("Start again")).toBeDefined();
});

test("timed refresh pauses when hidden, skips overlapping reads and hides an expired code before the last read", async () => {
  const real = window.setInterval;
  const timers = new Map<number, () => void>();
  const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
  Object.assign(window, { setInterval(callback: () => void, delay: number) {
    timers.set(delay, callback);
    return real(callback, 60_000);
  } });
  let invisible = true;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => invisible });
  try {
    await open();
    const poll = timers.get(2000)!;
    const clock = timers.get(1000)!;
    await act(async () => { poll(); });
    expect(requests).toHaveLength(1);
    invisible = false;
    await act(async () => { poll(); });
    expect(dialog().querySelector(".watch-code")).not.toBeNull();
    const late = deferred<unknown>();
    respond = () => late.promise;
    await act(async () => { poll(); poll(); });
    expect(requests).toHaveLength(3);
    setSystemTime(new Date(sample.waiting.expires_at));
    await act(async () => { clock(); });
    expect(dialog().querySelector(".watch-code")).toBeNull();
    expect(dialog().getAttribute("aria-label")).toBe("Connect Apple Watch");
    expect(dialog().textContent).toContain("expired");
    await act(async () => { late.resolve(sample.idle); });
    expect(dialog().textContent).toContain("expired");
    await act(async () => { poll(); });
    expect(requests).toHaveLength(3);
  } finally {
    window.setInterval = real;
    if (hidden) Object.defineProperty(document, "hidden", hidden);
    else Reflect.deleteProperty(document, "hidden");
  }
});

test("expiration between painting the code and clicking it never sends approval", async () => {
  await open();
  await tick();
  setSystemTime(new Date(sample.waiting.expires_at));
  await click(button("Pair if codes match"));
  expect(dialog().textContent).toContain("expired");
  expect(requests.some(r => r.path.endsWith("/approve"))).toBe(false);
});

test("a failed cancellation never re-enables confirmation and can be retried", async () => {
  await open();
  await tick();
  respond = async () => { throw new ApiError(0); };
  await click(button("Cancel"));
  expect(button("Pair if codes match")).toBeUndefined();
  expect(close).not.toHaveBeenCalled();
  respond = async url => url.endsWith("/cancel") ? { ok: true } : sample.verify;
  await tick();
  expect(button("Pair if codes match")).toBeUndefined();
  await click(button("Retry cancellation"));
  expect(close).toHaveBeenCalledTimes(1);
});

test("a delayed creation after the sheet closes is cancelled with its own session", async () => {
  const pending = deferred<unknown>();
  respond = async url => url.endsWith("/cancel") ? { ok: true } : pending.promise;
  await open();
  expect(button("Cancel")?.disabled).toBe(false);
  await click(button("Cancel"));
  expect(close).toHaveBeenCalledTimes(1);
  await act(async () => { ui.rerender(<div />); });
  await act(async () => { pending.resolve(sample.waiting); });
  expect(requests.at(-1)).toEqual({ path: path + "/cancel", method: "POST", query, body: { session: sample.waiting.session } });
  await tick();
  expect(requests).toHaveLength(2);
});

test("an older local service never falls back to an ordinary invitation", async () => {
  respond = async () => { throw new ApiError(404); };
  await open();
  await tick();
  expect(dialog().textContent).toContain("Update Tacit on this computer");
  expect(requests).toHaveLength(1);
});
