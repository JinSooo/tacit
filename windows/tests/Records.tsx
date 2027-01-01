import "unicode-segmenter/intl-polyfill";
import { mount, signal, Text, View } from "nsh";
import { testHost } from "./fixture";
import type { HistoryRecord } from "../src/backendTypes";
import { connect } from "../src/bridge";
import { RecordInspector } from "../src/record/RecordInspector";

import { initialize, overlays, type Route } from "../src/session";
import { SegmentCutLayer } from "../src/segment-delete/SegmentCutSheet";
import { Button, Row } from "../src/ui/Controls";

type Page = Extract<Route, { page: "record" }>;
const page = signal<Page>({ page: "record", id: "one", passage: { text: "木棉", version: "one", kind: "query" } });
const status = signal("");
let rejected = false,
  removed = false;
const start = "2026-10-09T03:11:12Z";
const note: HistoryRecord = {
  id: "one",
  title: "试验记录甲",
  body: "计划\r\n移栽木棉🌱",
  t_start: start,
  source: "manual.note",
};
const other: HistoryRecord = { ...note, id: "two", sensitivity: "private", title: "试验记录乙", body: "私人笔记" };
const response = (body: unknown) => ({ status: 200, body });
const marked = { id: "m", text: "木棉", record_id: note.id, version_id: note.id, start: 6, end: 8 };
const host = testHost("timeline", {
  hub_request: (args) => {
    const path = String(args.path),
      method = args.method,
      query = args.query as Record<string, string>,
      body = args.body as Record<string, unknown>;
    if (path === "/v1/records/one" && method === "DELETE") {
      removed = true;
      status.set("deleted");
      return response({ removed: true });
    }
    if (path === "/v1/records/one") return response(removed ? null : { ...note });
    if (path === "/v1/records/two") return response(other);
    if (path === "/v1/quote-marks/m") return response({ ...marked, text: "已失效" });
    if (path === "/v1/quote-marks/selection") {
      if (method === "PUT" && body.start === 6 && body.end === 8 && body.marked === true) status.set("marked");
      return response({ marked: method === "PUT" && body.marked === true, can_mark: true });
    }
    if (path === "/v1/records/one/quote")
      return response({
        ...marked,
        text: note.body.slice(Number(query.start), Number(query.end)),
        source: note.source,
        t_start: start,
      });
    if (path === "/v1/records" && method === "POST") {
      if (!rejected) {
        rejected = true;
        note.corrections = [{ ...note, body: "其他窗口的新稿", id: "fresh" }];
        return { status: 409, body: { error: "changed" } };
      }
      if (body.expected_version_id !== "fresh") return { status: 400, body: null };
      note.corrections = [{ ...note, body: String(body.body), id: "saved" }];
      status.set("saved");
      return response({ accepted: 1, duplicates: 0, rejected: [] });
    }
    return { status: 404, body: null };
  },
});
connect(host.transport);
function App() {
  const ready = initialize(false);
  return (
    <View style={{ flex: 1 }}>
      <Row>
        <Button id="first" label="第一条" onPress={() => page.set({ page: "record", id: "one" })} />
        <Button id="second" label="第二条" onPress={() => page.set({ page: "record", id: "two" })} />
        <Button
          id="marked"
          label="旧重点"
          onPress={() => page.set({ page: "record", id: "one", mark: { id: "m", generation: 0 } })}
        />
        <Text>{status()}</Text>
      </Row>
      {ready() ? <RecordInspector page={page()} removed={() => status.set("deleted")} /> : null}
      <SegmentCutLayer />
      <Each of={overlays()}>{(entry) => entry().render()}</Each>
    </View>
  );
}
mount(App);
