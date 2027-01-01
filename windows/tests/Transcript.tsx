import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { fixture } from "../src/mock";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import { initialize, overlays } from "../src/session";
import type { ConversationDetail, StatusSnapshot, HistoryRecord } from "../src/backendTypes";
import { RecordInspector } from "../src/record/RecordInspector";

const source = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" }));
const at = (second: number) => new Date(2026, 5, 12, 9, 20, second).toISOString();
const original = "[09:20:00] 对方 01：准备试种。\n[09:20:05] 我：好。";
const record: HistoryRecord = {
  id: "plot",
  source: "windows.audio",
  title: "小苗",
  source_ref: "plot-origin",
  body: original,
  t_start: at(0),
  t_end: at(15),
};
const turn = (i: number, text: string, speaker: string) => ({
  at: at(5 * i),
  text,
  speaker,
  named_participant: i === 0 ? (true as const) : undefined,
  sources: [{ record_id: "plot", revision_id: "plot", line_index: i, start: 0, end: text.length }],
});
const detail: ConversationDetail = {
  id: "round",
  record_ids: ["plot"],
  start: at(0),
  end: at(15),
  app: null,
  state: "ready",
  title: "小苗",
  summary: "下周试种。",
  points: [],
  records: [
    {
      id: record.id,
      t_start: at(0),
      t_end: at(15),
      body: original,
      participant_aliases: [{ participant: "1", name: "青苗", alias_revision: "alias-1" }],
    },
  ],
  turns: [turn(0, "准备试种。", "青苗"), turn(1, "好。", "我")],
};
const trace = signal("");
const reads = signal(0);
let status: StatusSnapshot;
let edits = 0;
const ok = (body: unknown) => ({ status: 200, body });
const host = testHost("timeline", {
  get_status: async () => {
    const base = (await source("get_status", {})) as StatusSnapshot;
    return (status ??= {
      ...base,
      remote: {
        ...base.remote,
        mode: "remote",
        generation: 7,
        role: "admin",
        channel: { kind: "direct", origin: "http://fictional.example" },
      } as StatusSnapshot["remote"],
    });
  },
  conversation_audio_available: () => [],
  hub_request: ({ path, method, body }) => {
    if (path === "/v1/records/plot") return ok({ ...record });
    if (path === "/v1/conversations/plot") {
      reads.update((n) => n + 1);
      return ok(JSON.parse(JSON.stringify(detail)));
    }
    if (path === "/v1/conversations/plot/participant-alias" && method === "PATCH") {
      const edit = body as Record<string, unknown>;
      if (
        edit.name === "禾苗" &&
        edit.expected_alias_revision === "alias-1" &&
        edit.revision_id === "plot" &&
        edit.line_index === 0 &&
        edit.record_id === "plot"
      ) {
        trace.set("alias accepted");
        return ok({});
      }
    }
    if (path === "/v1/records" && method === "POST") {
      if (++edits === 1) {
        detail.records[0] = { ...detail.records[0]!, revision_id: "plot-v2", body: original.replace("准备", "明天") };
        return { status: 409, body: { error: "changed" } };
      }
      const edit = body as {
        body: string;
        corrects: string;
        context: {
          extra: {
            conversation_line_correction: { expected_revision_id: string; original_text: string; line_index: number };
          };
        };
      };
      const meta = edit.context.extra.conversation_line_correction;
      if (
        edit.corrects === "plot" &&
        edit.body === original.replace("准备", "周五") &&
        meta.expected_revision_id === "plot-v2" &&
        meta.line_index === 0 &&
        meta.original_text === "明天试种。"
      ) {
        trace.set("corrected");
        return ok({ accepted: 1, duplicates: 0, rejected: [] });
      }
    }
    return { status: 404, body: null };
  },
  share_text: ({ text }) => {
    trace.set("shared " + text);
    throw new Error("unavailable");
  },
});
connect(host.transport);
function App() {
  const ready = initialize(false);
  const channel = (kind: "offline" | "direct") => {
    status = {
      ...status,
      remote: { ...status.remote, channel: { kind, origin: "http://fictional.example" } } as StatusSnapshot["remote"],
    };
    host.send("status-changed", status);
  };
  cleanup(
    keymap.bind(
      {
        "alt+o": () => channel("offline"),
        "alt+d": () => channel("direct"),
        "alt+f": () => host.send("reader-visibility", { visible: true, gainedFocus: true, sessionLocked: false }),
        "alt+s": () => {
          detail.summary = "变更后的计划。";
        },
        "alt+w": () =>
          host.send("segment-cut-withdraw", { ticket: "withdraw", roots: ["plot"], origins: ["plot-origin"] }),
      },
      { when: "always" },
    ),
  );
  return (
    <View style={{ flex: 1 }}>
      {ready() ? <RecordInspector page={{ page: "record", id: "plot" }} /> : null}
      <Text>{trace()}</Text>
      <Text>{"reads=" + reads()}</Text>
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
