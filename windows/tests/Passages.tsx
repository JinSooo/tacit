import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount } from "nsh";
import { connect } from "../src/bridge";
import { Root } from "../src/main";
import { fixture } from "../src/mock";
import { changed, push, rememberOffset, searchSource } from "../src/session";
import type { HistoryRecord } from "../src/backendTypes";
import type { SavedPassage } from "../src/record/passages";
import { testHost } from "./fixture";

const standard = fixture(new URLSearchParams({ lang: "zh", mock: "timeline" }));
const selected = "结尾留两秒，听见远处的汽笛。";
const day = new Date();
day.setDate(day.getDate() - 1);
day.setHours(9, 0, 0, 0);
const when = day.toISOString();
const cue = Math.round(new Date(when).getTime()) * 1000;
const screen: HistoryRecord = {
  id: "screen", title: "放映记录 · 片尾", source: "windows.screen", t_start: when, kind: "event",
  body: "试映会 · 灯塔\r\n" + selected + "\r\n未勾选的临时备注",
};
const voice: HistoryRecord = {
  id: "voice", title: "灯塔 · 第二次试映", source: "mac.audio", t_start: when,
  t_end: new Date(cue / 1000 + 11300).toISOString(),
  body: "[09:00:00] 林：第一版太急了。\n[09:00:05] 林：" + selected,
};
const id = "01J00000000000000000000012";
let saved: SavedPassage | undefined, linked: SavedPassage | undefined, note: HistoryRecord | undefined;
let expired = false, withdrawn = false, sound = true;
let interruption = false;
let paged: "initial" | "removed" | "unavailable" | undefined;
function earlierQuote() {
  const first = "[09:00:00] 林：先听听上一段。";
  const old = Array.from({ length: 85 }, (_, i) =>
    "[09:" + String(Math.floor(i / 60)).padStart(2, "0") + ":" + String(i % 60).padStart(2, "0") + "] 林：第 " + (i + 1) + " 条剪辑意见。");
  old[79] = "[09:01:19] 林：" + selected;
  voice.body = old.join("\n");
  voice.t_end = new Date(cue / 1000 + 88_000).toISOString();
  voice.corrections = ["灯塔先亮起来。", "现在决定保留三秒。"].map((body, i) => ({
    ...voice, id: "rev" + i, t_start: new Date(cue / 1000 + (i + 1) * 3600_000).toISOString(),
    source: "manual.correction", corrects: voice.id, body: first + "\n[09:01:19] 林：" + body,
  }));
  const start = voice.body.indexOf(selected);
  linked = { id: "01J00000000000000000000013", note_id: "note", record_id: voice.id,
    version_id: voice.id, text: selected, start, end: start + selected.length, current_version_id: "rev1",
    source: voice.source, version_source: voice.source, t_start: when, version_time: when };
  rememberOffset("conversation/lighthouse", 1210);
  push({ page: "record", id: voice.id, saved: { id: linked.id, generation: 0 } });
}
const reply = (body: unknown, status = 200) => ({ status, body });
const base = "/v1/saved-passages";
const host = testHost("timeline", {
  passage_audio_available: (args) => sound && args.id === linked?.id && args.generation === 0,
  passage_audio_play: (args) => {
    if (!sound || !linked || args.id !== linked.id || "range" in args) throw new Error("Invalid playback");
    if (interruption) { interruption = false; throw new Error("Audio output interrupted"); }
    return true;
  },
  hub_request: (args) => {
    const path = String(args.path), method = args.method;
    const query = (args.query ?? {}) as Record<string, string>, body = args.body as Record<string, unknown>;
    for (const row of [screen, voice, note]) {
      if (!row) continue;
      if (path === "/v1/records/" + row.id)
        return reply(row === screen && expired ? { ...row, body: "", context: { extra: { body_expired_at: when } } } : row);
      if (path === "/v1/records/" + row.id + "/quote")
        return reply({
          text: row.body.slice(Number(query.start), Number(query.end)),
          t_start: row.t_start, record_id: row.id, version_id: row.id, source: row.source,
          start: Number(query.start), end: Number(query.end),
        });
    }
    if (path === "/v1/quote-marks/selection") return reply({ marked: false, can_mark: true });
    if (path === "/v1/conversations/voice" && voice.corrections) {
      const row = voice.corrections[1]!;
      return reply({ id: "lighthouse", record_ids: ["voice"], start: when, end: voice.t_end,
        state: "ready", title: voice.title, summary: "保留三秒。", points: [], turns: [],
        records: [{ id: "voice", revision_id: row.id, body: row.body, t_start: when, t_end: voice.t_end }] });
    }
    if (path === base + "/status") return reply({ excerpts: !!saved, pending: withdrawn });
    if (path.startsWith(base) && method === "POST") {
      const row = path === base ? screen : voice;
      const start = row.body.indexOf(selected);
      if (withdrawn || (row === screen && expired) || body.text !== selected || body.start !== start ||
          body.end !== start + selected.length || body.current_version_id !== row.id ||
          query.backend_generation !== "0") return reply({}, 409);
      const fields = { id, record_id: row.id, version_id: row.id, start, end: start + selected.length,
        text: selected, t_start: row.t_start, source: row.source, version_time: row.t_start, version_source: row.source };
      if (path === base) {
        saved = { ...fields, note_id: null };
        return reply(saved);
      }
      note = body.note as HistoryRecord;
      if (note.body.includes(selected)) throw Error("The note should not duplicate the quotation");
      linked = { ...fields, id: "01J00000000000000000000013", note_id: note.id, current_version_id: row.id,
        cue: { line: 1, from_us: cue + 5379000, to_us: cue + 8346000 } };
      return reply(linked);
    }
    if (path === base) {
      if (paged && !query.note_id && saved) {
        if (paged === "unavailable") return reply(null, 503);
        const second = { ...saved, text: "还有一朵纸花。", id: "01J00000000000000000000014", record_id: "screen-2" };
        if (query.cursor === "next" || paged === "removed") return reply({ passages: [second], next_cursor: null });
        return reply({ passages: [saved], next_cursor: "next" });
      }
      const item = query.note_id ? linked : saved;
      return reply({ passages: !withdrawn && item && (!query.q || item.text.includes(query.q)) ? [item] : [], next_cursor: null });
    }
    if (path.startsWith(base + "/")) {
      const item = path === base + "/" + id ? saved : linked;
      if (withdrawn || !item) return reply(null, 404);
      if (method === "DELETE") {
        if (item.note_id) linked = undefined;
        else saved = undefined;
        return reply({ removed: true });
      }
      return reply(item);
    }
    return standard("hub_request", args);
  },
});
connect(host.transport);

function App() {
  const open = (row: HistoryRecord) => push({ page: "record", id: row.id, passage: { text: selected, version: row.id, kind: "query" } });
  cleanup(keymap.bind({
    "alt+s": () => open(screen), "alt+v": () => open(voice),
    "alt+e": () => { expired = true; changed(); searchSource(""); },
    "alt+w": () => { withdrawn = true; changed(); },
    "alt+a": () => { sound = false; changed(); },
    "alt+i": () => { interruption = true; },
    "alt+l": () => host.send("reader-visibility", { visible: false, sessionLocked: true, gainedFocus: false }),
    "alt+h": () => host.send("reader-visibility", { visible: false, sessionLocked: false }),
    "alt+r": () => host.send("reader-visibility", { visible: true, sessionLocked: false, gainedFocus: true }),
    "alt+p": earlierQuote,
    "alt+g": () => {
      paged = "initial";
      saved = { id, version_id: "screen", record_id: "screen", start: 0, end: selected.length, text: selected,
        version_source: screen.source, source: screen.source, t_start: when, version_time: when, note_id: null };
      searchSource("");
    },
    // The remote owner changes the library without a local changed() event.
    "alt+d": () => { paged = "removed"; },
    "alt+u": () => { paged = "unavailable"; },
    "alt+t": () => {
      const text = "第一行未命中。\n" + "不用显示的其他文字。\n".repeat(29) + selected;
      saved = { id, version_id: "screen", record_id: "screen", start: 0, end: text.length, text,
        version_source: screen.source, source: screen.source, t_start: when, version_time: when, note_id: null };
      expired = true;
      changed();
      searchSource("");
    },
  }, { when: "always" }));
  return <Root panel={false} />;
}
mount(App);
