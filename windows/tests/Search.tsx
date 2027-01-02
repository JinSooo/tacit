import "unicode-segmenter/intl-polyfill";
import { mount, signal, Text, View } from "nsh";
import { initialize, route } from "../src/session";
import { connect } from "../src/bridge";
import { fixture } from "../src/mock";
import shared from "../../schema/fixtures/desktop-search-groups.json";
import { SearchPage } from "../src/search/SearchPage";
import { testHost } from "./fixture";
const fallback = fixture(new URLSearchParams({ lang: "zh", mock: "timeline" }));
// Reserve the diagnostic row before the day reply so only the real filters affect layout assertions.
const status = signal("day-reads=0"),
  queries = signal<string[]>([]),
  adjacent = signal(0),
  tries = signal(0);
let fail = true,
  days = 0;
const sampleDay = shared.days[0]!;
const test = testHost("timeline", {
  hub_cancel_ask: (args) => {
    if (args.id === "test-id") status.set("cancelled");
  },
  hub_request: async (args) => {
    const q = (args.query as { q?: string })?.q;
    if (q && args.path === "/v1/records") queries.update((values) => [...values, q]);
    if (q === "共读") {
      if (args.path === "/v1/records") return { status: 200, body: { records: [], next_cursor: null } };
      const days = ["2026-05-10", "2026-05-08"].map((date) => ({
        date,
        items: [
          {
            ...sampleDay.items[0]!,
            id: "paper-" + date,
            project_id: "crafts",
            t_start: date + "T12:00:00",
            t_end: date + "T12:30:00",
          },
        ],
      }));
      return { status: 200, body: { days, next_cursor: null } };
    }
    if (args.path === "/v1/days/2026-05-09" && queries().at(-1) === "共读") {
      adjacent.update((n) => n + 1);
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      return { status: 404, body: null };
    }
    if (q === "慢查") {
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
      return args.path === "/v1/timeline"
        ? { status: 200, body: { days: shared.days, next_cursor: null } }
        : { status: 200, body: { records: shared.records, next_cursor: null } };
    }
    if (q === "手作") {
      if (args.path === "/v1/timeline")
        return {
          status: 200,
          body: {
            days: [{ ...sampleDay, items: sampleDay.items.map((item) => ({ ...item, project_id: "crafts" })) }],
            next_cursor: null,
          },
        };
      if (args.path === "/v1/records") return { status: 200, body: { records: [], next_cursor: null } };
    }
    if (args.path === "/v1/days/" + sampleDay.date) {
      status.set("day-reads=" + ++days);
      return {
        status: 200,
        body: {
          date: sampleDay.date,
          detail: { items: sampleDay.items.map((item, i) => ({ ...item, project_id: i ? "kitchen" : "crafts" })) },
        },
      };
    }
    if (q === shared.query) {
      if (args.path === "/v1/timeline") return { status: 200, body: { days: shared.days, next_cursor: null } };
      if (args.path === "/v1/records") return { status: 200, body: { records: shared.records, next_cursor: null } };
    }
    if (args.path === "/v1/timeline" && fail) {
      fail = false;
      return { status: 503, body: null };
    }
    if (args.path !== "/v1/ask") return fallback("hub_request", args);
    tries.update((v) => v + 1);
    const body = args.body as { question: string; history: unknown[] };
    test.send("ask-registered", { channel: args.cancelChannel, id: "test-id" });
    if (body.question === "等待") await new Promise<void>((resolve) => setTimeout(resolve, 400));
    return {
      status: 200,
      body: {
        status: "answered",
        queries: [],
        sentences: [{ text: body.history.length ? "保留追问范围" : "离线地图支持断点续传。", cites: [1] }],
        evidence: [
          {
            record_id: "today-seed",
            version_id: "today-seed",
            n: 1,
            source: "codex.session",
            title: "春季活动",
            t_start: "2026-12-20T10:00:00Z",
            quote: "登记流程",
          },
        ],
      },
    };
  },
});
connect(test.transport);
function App() {
  const initialized = initialize(false);
  return (
    <View style={{ flex: 1 }}>
      <Text>{status()}</Text>
      <Text>{"requests=" + tries()}</Text>
      <Text>{"queries=" + queries().join(",")}</Text>
      {adjacent() ? <Text>{"adjacent=" + adjacent()}</Text> : null}
      {initialized() ? <SearchPage projects={[{ id: "crafts", name: "纸灯工坊" }]} /> : null}
      <Text>{route().page}</Text>
    </View>
  );
}
mount(App);
