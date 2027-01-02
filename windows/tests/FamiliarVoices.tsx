import "unicode-segmenter/intl-polyfill";
import { cleanup, host as engine, keymap, mount, signal, Text, View } from "nsh";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import { initialize, local, overlays, present, settings, settingsRoute, status } from "../src/session";
import { LineEditor } from "../src/record/LineEditor";
import { SettingsPage } from "../src/settings/SettingsPage";
import { originalRows } from "../src/record/transcript";
import { Button } from "../src/ui/Controls";
import type { HistoryRecord } from "../src/backendTypes";

const params = engine.params;
const sample = { id: "prior", name: "小满", at: "2026-12-18T12:10:00Z", seconds: 6, playable: !params.expired };
const record = {
  id: "garden", t_start: "2026-12-20T01:10:00Z", t_end: "2026-12-20T01:10:06Z", body: "[09:10:00] 对方 3：明天带上新的图纸吧。",
  segment_cut: !!params.cut,
  participant_aliases: params.named ? [{ participant: "3", name: "荷花", alias_revision: "assigned" }] : [],
};
const opening: HistoryRecord = {
  ...record, title: "花园", source: params.mac ? "mac.audio" : "windows.audio", sensitivity: params.private ? "private" : "normal",
};
const trace = signal(""), calls = signal(0), teaches = signal(0);
let rows = params.many ? [
  sample, ...["麦冬", "小满", "冬青", "白露", "云舟", "Alex", "新芽"].map((name, i) => ({
    name, id: "v" + i, at: new Date(Date.parse(sample.at) - 3600000 * (i + 1)).toISOString(), seconds: 8, playable: i !== 1,
  })),
] : [sample];
let failed = false;
let unavailable = !!params.unavailable;
const host = testHost("timeline", {
  voice_review: ({ id, revision, line, compare }) => {
    if (id !== "garden" || revision !== id || line !== 0) throw Error("invalid line");
    return params.short ? null : { seconds: 8, saved: false, canBrowse: rows.length > 1,
      match: compare && !params.unmatched ? rows[0] : undefined };
  },
  voice_example_play: ({ sample, line }) => { trace.set(sample ? "played sample" : "played line " + line); return true; },
  voice_remember: ({ name, line }) => {
    teaches.update(n => n + 1);
    if (params.retry && teaches() === 1) throw Error("model busy");
    trace.set("taught " + line + " " + name);
    return true;
  },
  remembered_voices: () => {
    if (unavailable) { unavailable = false; throw Error("unavailable"); }
    return rows;
  },
  voice_rename: ({ sample, expected, name }) => {
    if (!rows.some(row => row.id === sample && row.name === expected) || typeof name !== "string") throw Error("invalid sample");
    if (params.renameFail && !failed) { failed = true; throw Error("busy"); }
    rows = rows.map(row => row.id === sample ? { ...row, name } : row);
    trace.set("renamed " + sample + " " + name);
    return true;
  },
  voice_forget: ({ sample, expected }) => {
    if (!rows.some(row => row.id === sample && row.name === expected)) throw Error("wrong id or name");
    rows = rows.filter(row => row.id !== sample);
    trace.set("forgotten " + sample);
    return true;
  },
  hub_request: ({ path, method, body }) => {
    if (path === "/v1/conversations/garden/participant-alias" && method === "PATCH") {
      calls.update(n => n + 1);
      trace.set("named " + (body as { name: string }).name);
      return { status: 200, body: {} };
    }
    return { status: 404, body: null };
  },
});
connect({ ...host.transport, params });

function App() {
  cleanup(keymap.bind({
    "alt+h": () => host.send("reader-visibility", { visible: false, sessionLocked: false }),
    "alt+r": () => host.send("reader-visibility", { visible: true, sessionLocked: false, gainedFocus: true }),
    "alt+v": () => status.update(s => s && { ...s, hub: { state: "starting" } }),
    "alt+g": () => status.update(s => s && { ...s, hub: { state: "running" } }),
  }));
  const ready = initialize(false, undefined, () => {
    if (params.english) local.update(s => s && { ...s, language: "en" });
  });
  return (
    <View style={{ flex: 1, padding: 24 }}>
      {ready() ? <>
        {settingsRoute() ? <SettingsPage /> : <>
          <Button id="open-speaker" label="这是谁…" onPress={() => present(() =>
            <LineEditor opening={opening} edit={{ mode: "name", row: originalRows([record])[0]! }} />)} />
          <Button id="open-privacy" label="隐私" onPress={() => settings("privacy")} />
          <Button id="open-audio" label="录音" onPress={() => settings("sources", { page: "source", id: "audio" })} />
        </>}
      </> : null}
      <Text>{trace()}</Text><Text>{"aliases " + calls() + " voices " + teaches()}</Text>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
