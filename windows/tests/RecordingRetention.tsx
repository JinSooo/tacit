import "unicode-segmenter/intl-polyfill";
import { cleanup, host as engine, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import type { ConversationDetail, HistoryRecord } from "../src/backendTypes";
import { ConversationView } from "../src/record/ConversationDetail";
import { initialize, local, overlays, status } from "../src/session";
import { testHost } from "./fixture";

const params = engine.params;
const start = params.past ? new Date(2020, 1, 8) : new Date(Date.now() - 86_400_000);
const at = (seconds: number) => new Date(start.setHours(14, 0, seconds, 0)).toISOString();
function original(id: string, start: number, end: number, text: string) {
  return {
    id, t_start: at(start), t_end: at(end), revision_id: id + "-rev", segment_cut: true,
    body: "[" + at(start).slice(11, 19) + "] 我：" + text,
  };
}
const first = original("first", 0, 10, "纸样放在桌上。");
const nearby = original("nearby", 10, 20, "另一场录音。");
const second = original("second", 20, 35, "蓝色和绿色各印一份。");
const records = [first, nearby, second];
const record: HistoryRecord = {
  ...first, source: params.phone ? "android.audio" : params.mac ? "mac.audio" : "windows.audio",
  title: "试印纸样", sync_copy: params.synced === true,
};
const detail: ConversationDetail = {
  id: "fiction", state: "short", title: "试印纸样", start: first.t_start, end: second.t_end, app: null,
  summary: null, points: [], records, record_ids: records.map((r) => r.id),
  // The first turn's playback also spans "nearby", which has no lines in this turn.
  turns: [first, second].map((row) => {
    const text = row.body.split("：")[1]!;
    return { text, at: row.t_start, speaker: "我",
      sources: [{ record_id: row.id, revision_id: row.revision_id, line_index: 0, start: 0, end: text.length }] };
  }),
};

const kept = new Set<string>(params.kept ? ["first"] : []);
const removed = new Set<string>();
const writes = signal("no writes"), queried = signal("no queries");
let busy = params.busy;
const version = (id: string) => "receipt-" + id + "-" + kept.has(id);
const state = (id: string) => removed.has(id) ? null : { kept: kept.has(id), version: version(id), days: params.days ?? 7,
  remaining_end: params.remaining ? second.t_end : undefined };
const available = (id: string) => !params.silent && !removed.has(id) && (id !== "second" || !!params.multiple);
const host = testHost("timeline", {
  conversation_audio_available: ({ id, ranges }) => (ranges as unknown[]).map(() => available(String(id))),
  mac_audio_available: () => [first, second].flatMap(({ id }, i) => available(id) ? [i] : []),
  recording_retention: ({ id, revision }) => {
    queried.set("read " + id + " " + revision);
    return state(String(id));
  },
  set_recording_retention: ({ id, revision, version: v, keep }) => {
    const target = String(id);
    if (busy) { busy = false; throw Error("busy"); }
    if (params.stale || revision !== target + "-rev" || version(target) !== v || kept.has(target) === keep) throw Error("stale");
    writes.set("write " + id + " " + revision + " " + keep);
    if (keep) kept.add(target);
    else {
      kept.delete(target);
      if (params.past && params.days !== 0) removed.add(target);
    }
    return state(target);
  },
});
connect({ ...host.transport, params });
function App() {
  const ready = initialize(false, undefined, () => {
    if (params.english) local.update((s) => s && { ...s, language: "en" });
  });
  cleanup(keymap.bind({
    "alt+v": () => status.update((s) => s && { ...s, hub: { state: "starting" } }),
  }));
  return (
    <View style={{ flex: 1, padding: 16 }}>
      {ready() ? <ConversationView detail={detail} editable={!params.viewer} record={record} origins={{}} /> : null}
      <Text>{writes()}</Text>
      <Text>{queried()}</Text>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
