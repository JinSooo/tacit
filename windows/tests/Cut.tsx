import "unicode-segmenter/intl-polyfill";
import { mount, signal, Text, View } from "nsh";
import fixture from "../../schema/fixtures/segment-delete.json";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import { originalRows } from "../src/record/transcript";
import { initialize, withdrawal } from "../src/session";
import { Button, Row } from "../src/ui/Controls";
import { openCut, SegmentCutLayer } from "../src/segment-delete/SegmentCutSheet";
import { selectionPoints, type CutRequest, type CutPreviewReply } from "../src/segment-delete/model";

const start = new Date(Number(fixture.epochUs) / 1000).toISOString();
const date = start.slice(0, 10);
const item = {
  id: "s1",
  t_start: start,
  t_end: start,
  title: "",
  active_seconds: 0,
  sources: [],
  record_ids: fixture.scene.segment.recordIds,
};
const diary = { date, drafts: [item], detail: null };

const records = fixture.scene.roots.map((root) => ({
  id: root.id,
  revision_id: root.revision,
  t_start: start,
  t_end: null,
  segment_cut: true,
  body: fixture.scene.lines
    .filter((line) => line.root === root.id)
    .map((line, index) => (root.id === "a" && index === 1 ? "对方：" : "我：") + line.text)
    .join("\n"),
}));
const rows = originalRows(records);
const points = selectionPoints(rows.filter((row) => row.record.id === "m" && row.source.line_index === 1))!;

function signed(request: CutRequest, ready = true): CutPreviewReply {
  const scene = fixture.scene;
  return {
    op: request.op,
    state: "preview",
    planMac: "fixture-signature",
    ready,
    cut: scene.expected.cut as [number, number],
    copies: [
      { target: "tablet", role: "viewer" },
      { target: "archive", role: "backup" },
      { target: "phone", role: "unverified" },
    ],
    devices: {
      "mac-abcdefgh": "Studio",
      "android-abcdefgh": "Field recorder",
      tablet: "Tablet",
      archive: "Archive",
      phone: "Phone",
    },
    targets: scene.roots.slice(0, 2).map((root) => ({
      root: root.id,
      owner: root.device,
      revision: root.revision,
      audio: root.id === "a" ? "expired" : "mapped",
      removed: scene.lines
        .filter((line) => line.root === root.id && scene.expected.removedLines.includes(line.id))
        .map((line) => ({ line: line.line, span: line.span as [number, number] })),
    })),
  };
}

let scenario = "",
  previews = 0,
  commits = 0;
const result = signal(""),
  response = (body: unknown) => ({ status: 200, body });
const host = testHost("timeline", {
  hub_request: (args) => {
    const { request, op } = (args.body as { request: CutRequest; op: string }) ?? {};
    const receipt = (id: string) =>
      response({
        op: id,
        state: "committed",
        delivery: [
          { target: "tablet", role: "viewer", phase: "pending", error_code: "upgrade_required" },
          { target: "archive", role: "backup", phase: "blocked", error_code: "storage" },
          { target: "mac-abcdefgh", role: "recorder", phase: "cleaned" },
        ],
      });
    if (String(args.path).startsWith("/v1/timeline/record/")) return response({ date, segment_id: item.id });
    if (String(args.path).startsWith("/v1/days/")) return response(diary);
    switch (args.path) {
      case "/v1/audio/cut/preview": {
        previews++;
        const reply = signed(request, scenario !== "lost");
        if (scenario === "unknown") reply.targets[0]!.removed.push({ line: 1000, span: [0, 1] });
        if (scenario === "slow") return new Promise((resolve) => setTimeout(() => resolve(response(reply)), 400));
        return response(reply);
      }
      case "/v1/audio/cut/cancel":
        result.set("cancelled");
        return response({ op, state: "cancelled" });
      case "/v1/audio/cut/status":
        if (!commits) return response({ op, state: "preview", ready: true });
        return receipt(op);
      case "/v1/audio/cut/commit":
        commits++;
        if (scenario === "changed" && commits === 1) return { status: 409, body: { error: "changed" } };
        result.set(`commits=${commits} previews=${previews}`);
        host.send("segment-cut-withdraw", { roots: ["m", "a"], origins: [], all: false, ticket: "synthetic" });
        if (scenario === "lost") throw new Error("Lost reply");
        return receipt(request.op);
    }
    return { status: 404, body: null };
  },
});
connect(host.transport);
function App() {
  const ready = initialize(false);
  return (
    <View style={{ flex: 1 }}>
      {ready() ? (
        <Row>
          <Each of={["lost", "unknown", "changed", "slow"]}>
            {(kind) => (
              <Button
                id={kind()}
                label={kind()}
                onPress={() => {
                  scenario = kind();
                  openCut(rows, points);
                }}
              />
            )}
          </Each>
        </Row>
      ) : null}
      <Text>{result()}</Text>
      <Text>{withdrawal() > 0 ? "empty" : "sensitive draft"}</Text>
      <SegmentCutLayer />
    </View>
  );
}
mount(App);
