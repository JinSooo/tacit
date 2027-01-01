import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import { connect } from "../src/bridge";
import { dismiss, initialize, overlays, present, settings } from "../src/session";
import { createMockSettings } from "../src/mockSettings";
import type { DeviceInfo, DeviceSettings } from "../src/settingsTypes";
import { AddDevice } from "../src/settings/AddDevice";
import { Devices } from "../src/settings/Devices";
import { Button, Label, Page, Row } from "../src/ui/Controls";
import { testHost } from "./fixture";

const base = "/v1/settings/devices";
const now = new Date().toISOString(),
  mock = createMockSettings("timeline", now);
const devices = mock.request(base, "GET", {}) as DeviceSettings;
const peer = (fields: Partial<DeviceInfo>): DeviceInfo => ({ ...devices.devices[0], ...fields });
devices.devices.push(
  peer({ id: "phone", platform: "android", role: "view", name: "测试手机", manage_shared: false }),
  peer({ id: "other", platform: "mac", name: "测试电脑" }),
  peer({ id: "watch-ax6bcd27", role: "collect", platform: "watch", name: "测试手表" }),
  peer({ id: "fake", role: "collect", platform: "watch", name: "不可管理" }),
  peer({ id: "agent", role: "agent", platform: "agent", name: "工具设备" }),
);
const result = signal("no writes");
let blocked = false,
  code = "01234567",
  approved = false,
  expired = false,
  watched = 0,
  broken = false;
const host = testHost("timeline", {
  hub_request: (args) => {
    const {
      path,
      method,
      body = {},
      query,
    } = args as { path: string; method: string; body?: Record<string, unknown>; query?: Record<string, string> };
    if (path.startsWith(base + "/watch") && !path.startsWith(base + "/watch-")) {
      if (query?.backend_generation !== "7") throw new Error();
      const reply = { session: "fixture", expires_at: new Date(Date.now() + (expired ? -1 : 60_000)).toISOString() };
      if (path.endsWith("/cancel")) {
        result.set("cancelled " + body.session);
        return { status: 200, body: { ok: true } };
      }
      if (method === "POST" && path === base + "/watch")
        return {
          status: 200,
          body: { ...reply, state: "waiting", addrs: ["1.2.3.4:80", "10.1.2.3:4000", "192.168.3.4"] },
        };
      if (path.endsWith("/approve")) {
        if (body.session !== "fixture" || body.code !== code) throw new Error();
        result.set("approved");
        approved = true;
        return { status: 200, body: { ...reply, state: "approved", code } };
      }
      if (approved) return { status: 200, body: { ...reply, state: "paired", device_id: "watch-ax6bcd27" } };
      watched++;
      return { status: 200, body: { ...reply, state: "verify", code } };
    }
    if (path === base + "/pairing") {
      if (method === "DELETE") result.set("cancelled");
      else {
        result.set("invite " + body.role);
        if (broken) return { status: 200, body: { uri: "tacit://pair?d=example", expires_at: "invalid" } };
        if (expired)
          return {
            status: 200,
            body: { uri: "tacit://pair?d=example", expires_at: new Date(Date.now() - 10).toISOString() },
          };
      }
    }
    if (path.endsWith("/role")) result.set("role " + body.role + " / " + body.manage_shared);
    if (path.endsWith("/name")) result.set("name " + body.name + " / " + query?.backend_generation);
    if (path.startsWith(base + "/") && method === "DELETE" && !path.endsWith("/pairing"))
      result.set("removed " + path.split("/").at(-1));
    if (path === "/v1/settings/relay" && method === "PUT") result.set("relay " + body.mode + " / " + !!body.code);
    const answer = mock.request(path, method, body);
    return { status: 200, body: answer ? JSON.parse(JSON.stringify(answer)) : {} };
  },
  copy_secret: (args) => {
    if (args.text === "tacit://pair?d=mock-invite-preview") result.set("secret copy");
    else throw new Error();
  },
  device_firewall: () => (blocked ? "blocked" : "allowed"),
  allow_device_port: () => {
    blocked = false;
    return "allowed";
  },
  refresh_device_discovery: () => {},
});
connect(host.transport);
function App() {
  const ready = initialize(false);
  settings("devices");
  return (
    <View style={{ flex: 1, padding: 18 }}>
      <Row>
        <Label>{result()}</Label>
        <Button
          id="blocked"
          label="blocked"
          onPress={() => {
            blocked = true;
          }}
        />
        <Button
          id="expired"
          label="expired"
          onPress={() => {
            expired = true;
          }}
        />
        <Button
          id="broken"
          label="broken"
          onPress={() => {
            broken = true;
          }}
        />
        <Button
          id="test-watch"
          label="watch fixture"
          onPress={() =>
            present(() => <AddDevice local watchGeneration={7} close={dismiss} changed={() => result.set("paired")} />)
          }
        />
      </Row>
      {ready() ? (
        <Page id="devices">
          <Devices />
        </Page>
      ) : null}
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
