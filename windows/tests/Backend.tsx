import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import type { StatusSnapshot, SwitchPreview } from "../src/backendTypes";
import { connect } from "../src/bridge";
import { fixture } from "../src/mock";
import { applyStatus, initialize, settings } from "../src/session";
import { Backend } from "../src/settings/Backend";
import { Button, Label, Page, Row } from "../src/ui/Controls";
import { testHost } from "./fixture";

const selected = signal(""),
  result = signal("no changes");
const scenarios = [
  "local",
  "upload",
  "frozen",
  "mailbox",
  "issues",
  "repair",
  "interrupted",
  "retained",
  "empty",
  "offline",
  "expired",
];
const sample = (scenario: string) => fixture(new URLSearchParams({ mock: "rb-" + scenario, lang: "zh" }));
let current = sample("local"),
  scene = "local",
  previews = 0;
async function snapshot() {
  const value = (await current("get_status", {})) as StatusSnapshot;
  if (scene === "offline") value.hub = { state: "failed", message: "示例端口冲突" };
  return value;
}
const host = testHost("rb-local", {
  get_status: snapshot,
  hub_request: (args) => current("hub_request", args),
  offline_hub_port: (args) => current("offline_hub_port", args),
  set_offline_hub_port: (args) => {
    result.set("offline port " + args.port);
    return current("set_offline_hub_port", args);
  },
  waiting_records: () => 3,
  remote_parse_invite: (args) => ({
    hub_id: args.uri === "wrong" ? "alt" : "hub-example",
    role: args.uri === "view" ? "view" : "admin",
    hub_name: "示例中枢",
    expires_at: new Date(Date.now() + (scene === "expired" ? -1 : 300_000)).toISOString(),
    addrs: ["https://example.test"],
  }),
  remote_check_connection: (args) => current("remote_check_connection", args),
  remote_switch_preview: async (args) => {
    const data = (await current("remote_switch_preview", args)) as SwitchPreview;
    if (++previews > 1) data.paired_devices.push({ id: "android-new", name: "新增手机", platform: "android" });
    return data;
  },
  remote_commit_switch: () => result.set("committed " + previews),
  remote_cancel_pending: () => result.set("cancelled"),
  remote_reauthenticate: () => result.set("restored"),
  remote_reconnect_retained: (args) => current("remote_reconnect_retained", args),
  remote_return_preview: (args) => current("remote_return_preview", args),
  remote_switch_back: (args) => result.set("allow empty " + args.allowEmpty),
  remote_delete_backup: () => result.set("deleted backup"),
  remote_import_issue: (args) => {
    result.set("retry " + args.retry);
  },
  remote_pause_import: () => result.set("paused"),
  remote_recover_switch: () => result.set("recovered"),
  remote_cancel_return: () => result.set("cancelled return"),
  remote_dismiss_unfinished_pairing: (args) => current("remote_dismiss_unfinished_pairing", args),
});
connect(host.transport);
async function choose(which: string) {
  scene = which;
  current = sample(which === "offline" ? "local" : which === "expired" ? "frozen" : which);
  applyStatus(await snapshot());
  settings("devices", { page: "backend" });
  selected.set(which);
}
function App() {
  const ready = initialize(false);
  return (
    <View style={{ flex: 1, padding: 18 }}>
      <Label>{result()}</Label>
      {ready() ? (
        selected() ? (
          <Page id="backend">
            <Backend />
          </Page>
        ) : (
          <Row wrap>
            <Each of={scenarios}>{(item) => <Button label={item()} onPress={() => void choose(item())} />}</Each>
          </Row>
        )
      ) : null}
    </View>
  );
}
mount(App);
