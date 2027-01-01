import "unicode-segmenter/intl-polyfill";
import { mount, signal, View } from "nsh";
import { Label } from "../src/ui/Controls";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import type { ConversationDetail, HistoryRecord } from "../src/backendTypes";
import { ConversationView } from "../src/record/ConversationDetail";
import { initialize, overlays } from "../src/session";
import { SegmentCutLayer } from "../src/segment-delete/SegmentCutSheet";

const request = signal("");
const host = testHost("timeline", {
  conversation_audio_available: () => [],
  audio_refinement_options: ({ roots }) => ({
    scope: "fictional-library",
    availableRoots: roots,
    qualities: [
      { quality: "precise", installed: true },
      { quality: "high", installed: false },
    ],
  }),
  audio_refinement_start: ({ scope, roots, quality, allowDownload }) => {
    if (scope !== "fictional-library" || JSON.stringify(roots) !== '["sample"]')
      throw new Error("unexpected request");
    request.set(quality + " download " + allowDownload);
    if (quality === "precise" && allowDownload === false) return "missing";
    if (allowDownload !== true) throw new Error("missing download consent");
    return "operation";
  },
  audio_refinement_state: ({ operationId }) => operationId === "missing"
    ? { phase: "failed", error: "transcription_download_required" }
    : { phase: operationId === "operation" ? "partial" : "failed" },
});
connect(host.transport);
const at = (index: number) => new Date(2026, 5, 9, 14, 0, index).toISOString();
const point = (line_index: number) => ({ record_id: "sample", revision_id: "v2", line_index });
const turns = Array.from({ length: 1800 }, (_, i) => {
  const text = `测试谈话第 ${i + 1} 句，明天整理试验用的种子。`;
  return { text, speaker: "我", at: at(i), sources: [{ ...point(i), start: 0, end: text.length }] };
});
const raw = {
  id: "sample",
  revision_id: "v2",
  t_start: at(0),
  t_end: at(turns.length),
  segment_cut: true,
  body: turns.map((turn, i) => "[" + new Date(at(i)).toTimeString().slice(0, 8) + "] 我：" + turn.text).join("\n"),
};
const record: HistoryRecord = { ...raw, source: "windows.audio", title: "春季试播" };
const detail: ConversationDetail = {
  id: "test",
  state: "ready",
  records: [raw],
  record_ids: [raw.id],
  turns,
  title: record.title,
  start: raw.t_start,
  end: raw.t_end,
  app: null,
  summary: "整理虚构的种子试验。",
  points: ["核对末尾的说明"],
  point_sources: [[point(1679)]],
};
function App() {
  const ready = initialize(false);
  return (
    <View style={{ flex: 1, padding: 24 }}>
      {ready() ? (
        <ConversationView
          detail={detail}
          editable
          record={record}
          origins={{}}
          refine={async (first) => first === "sample"}
        />
      ) : null}
      <SegmentCutLayer />
      {request() ? <Label>{request()}</Label> : null}
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
