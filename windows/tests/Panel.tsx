import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { initialize } from "../src/session";
import { connect } from "../src/bridge";
import { fixture } from "../src/mock";
import { shiftDay, toDayKey } from "../src/dates";
import type { StatusSnapshot } from "../src/backendTypes";
import { PanelApp } from "../src/panel/PanelApp";
import type { WindowTarget } from "../src/panel/target";
import { testHost } from "./fixture";

const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" }));
let current: StatusSnapshot,
  cache = true,
  generation = 0,
  stalls = false;
const log = signal(""),
  stores = signal(0);
const record = {
  id: "map",
  source: "manual.note",
  title: "绘制虚构的地图",
  body: "按比例缩放。",
  t_start: new Date().toISOString(),
};
const earlier = {
  ...record,
  id: "previous-map",
  t_start: new Date(shiftDay(toDayKey(), -1) + "T10:00:00").toISOString(),
};
const host = testHost("timeline", {
  get_status: async () => (current ??= (await sample("get_status", {})) as StatusSnapshot),
  set_recording_pause: (args) => {
    log.set("pause " + args.action);
    current = { ...current, paused: args.action !== "resume", pauseSaveWarning: undefined };
    return current;
  },
  audio_open_microphone_settings: () => log.set("asked for microphone"),
  panel_open_target: (args) => {
    const t = args.target as WindowTarget;
    log.set(
      "open " +
        t.page +
        (t.page === "record" ? " " + t.id + " " + t.date : t.page === "recentDeletion" ? " " + t.generation : ""),
    );
  },
  panel_dismiss: () => log.set("dismissed"),
  withdrawn: (args) => log.set("withdrawn " + args.ticket),
  panel_cached_reads: () => ({
    epoch: generation,
    data: cache ? { day: toDayKey(), now: Date.now(), timeline: null, recent: [record], reads: 4, pending: 2 } : null,
  }),
  panel_store_reads: (args) => {
    if (args.epoch !== generation) return false;
    stores.update((n) => n + 1);
    return true;
  },
  hub_request: async (args) => {
    if (stalls) return new Promise(() => {});
    const path = String(args.path);
    if (path === "/v1/pending") return { status: 200, body: { pending: [{}, {}] } };
    if (path === "/v1/status") return { status: 200, body: { agent_reads_today: 4 } };
    if (path === "/v1/records") return { status: 200, body: { records: [record, earlier] } };
    if (path.startsWith("/v1/days/")) return { status: 404, body: null };
    return sample("hub_request", args);
  },
});
connect(host.transport);
function update(changes: Partial<StatusSnapshot>) {
  current = { ...current, ...changes };
  host.send("status-changed", current);
}
function remote(role: string, frozen = false) {
  const backend = {
    ...current.remote,
    mode: "remote",
    role,
    frozen,
    generation: 7,
    binding_error: null,
    switching: false,
    recovery: null,
    channel: { kind: "direct", origin: "http://fixture.example" },
  };
  update({ remote: backend as StatusSnapshot["remote"] });
}
function App() {
  const ready = initialize(true);
  cleanup(
    keymap.bind({
      "alt+1": () => update({ paused: true, pauseSaveWarning: "示例暂停未保存" }),
      "alt+2": () =>
        update({
          paused: false,
          settings: { ...current.settings, audio: true },
          audio: { ...current.audio, micIssue: "blocked" },
        }),
      "alt+3": () => update({ hub: { state: "failed", message: "虚构服务暂时停止" } }),
      "alt+4": () => remote("admin", true),
      "alt+5": () => remote("collect"),
      "alt+6": () => remote("admin"),
      "alt+7": () => remote("view"),
      "alt+8": () => {
        cache = false;
        generation++;
        stalls = true;
        host.send("panel-cache-invalidated", { ticket: "synthetic" });
      },
    }),
  );
  return (
    <View style={{ flex: 1 }}>
      <Text>{log()}</Text>
      <Text>{"stored " + stores()}</Text>
      {ready() ? <PanelApp /> : null}
    </View>
  );
}
mount(App);
