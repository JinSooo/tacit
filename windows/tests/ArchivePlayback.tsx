import "unicode-segmenter/intl-polyfill";
import { cleanup, host as engine, keymap, mount, signal, Text, View } from "nsh";
import sample from "../../schema/fixtures/archive-playback.json";
import { connect } from "../src/bridge";
import type { ConversationDetail, HistoryRecord } from "../src/backendTypes";
import { ConversationView } from "../src/record/ConversationDetail";
import { initialize, local, locked } from "../src/session";
import { withdrawCutOwners } from "../src/segment-delete/withdrawal";
import { testHost } from "./fixture";

// Run directly with bun scripts/nsh.ts run tests/ArchivePlayback.tsx.
// Simulate a failed first fetch and a silent retry. No audio device or hub.
const params = engine.params;
const second = "等风停了再移回去。";
const id = "01J00000000000000000000001", revision = "01J00000000000000000000002";
const row = { id, revision_id: revision, segment_cut: !params.legacy,
  t_start: sample.start, t_end: params.merged ? "2026-11-03T10:00:05Z" : sample.end,
  body: sample.body + (params.merged ? "\n[10:00:02] 我：" + second : "") };
const text = sample.body.split("：")[1]!;
const record: HistoryRecord = {
  ...row, title: "窗边的实验", source: params.mac ? "mac.audio" : "windows.audio",
  sensitivity: params.private ? "private" : "normal", sync_copy: !!params.synced,
};
const detail: ConversationDetail = {
  id, state: "short", title: "窗边的实验", start: sample.start, end: row.t_end, app: null,
  summary: null, points: [], records: [row], record_ids: [id],
  turns: [{ text: params.merged ? text + second : text, at: sample.start,
    speaker: params.longName ? "温室与花园养护小组的值班同事" : "我", sources: [
    { record_id: id, revision_id: revision, line_index: sample.line, start: 0, end: text.length },
    ...(params.merged ? [{ record_id: id, revision_id: revision, line_index: 1, start: text.length,
      end: text.length + second.length }] : []),
  ] }],
};
const selection = { id, revision, line: sample.line, grant: "a".repeat(64) };
const next = { ...selection, line: 1, grant: "b".repeat(64) };
const state = signal("idle"), queries = signal(0), requests = signal(0);
let pending: ((ok: boolean) => void) | undefined;
const host = testHost("timeline", {
  conversation_audio_available: () => [!!params.local],
  mac_audio_available: () => params.local ? [0] : [],
  recording_retention: () => null,
  archive_audio_available: (args) => {
    queries.update(n => n + 1);
    if (JSON.stringify(args.records) !== JSON.stringify([{ id, revision }])) throw Error("wrong revision");
    if (params.merged) return [selection, next];
    return params.withdrawn ? [] : [{ ...selection, revision: params.stale ? id : revision }];
  },
  archive_audio_play: (args) => {
    const expected = params.merged && !(params.switchLine && requests() > 0) ? next : selection;
    if (Object.keys(args).length !== 3 || JSON.stringify(args.selection) !== JSON.stringify(expected))
      throw Error("invalid selection");
    requests.update(n => n + 1);
    if ((params.offline || !params.testing) && requests() === 1) throw Error("offline");
    state.set("waiting " + args.playback);
    return new Promise<boolean>(resolve => {
      pending = resolve;
      if (!params.testing) setTimeout(() => {
        if (state() !== "waiting " + args.playback) return resolve(false);
        host.send("playback-progress", { playback: args.playback, ms: 0, duration: 1000 });
        setTimeout(() => resolve(true), 1000);
      }, 1500);
    });
  },
  control_playback: args => state.set(args.action + " " + args.playback),
});
connect({ ...host.transport, params });
function App() {
  const ready = initialize(false, undefined, () => {
    if (params.english) local.update(s => s && { ...s, language: "en" });
  });
  cleanup(keymap.bind({
    "alt+1": () => host.send("playback-progress", { playback: 1, ms: 50, duration: 1000 }),
    "alt+2": () => host.send("playback-progress", { playback: 2, ms: 50, duration: 1000 }),
    "alt+e": () => pending?.(true),
    "alt+w": () => withdrawCutOwners({ all: false, roots: [id], origins: [], playback_only: true }),
    "alt+l": () => locked.set(true),
  }));
  return (
    <View style={{ flex: 1, padding: 16 }}>
      {ready() ? <ConversationView detail={detail} editable={!params.viewer} record={record} origins={{}} /> : null}
      {params.testing ? <Text>{state()}</Text> : null}
      {params.testing ? <Text>{queries() + " lookups, " + requests() + " requests"}</Text> : null}
    </View>
  );
}
mount(App);
