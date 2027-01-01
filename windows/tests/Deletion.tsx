import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { fixture } from "../src/mock";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import { applyStatus, initialize, route } from "../src/session";
import { RecentDeletionDialog } from "../src/RecentDeletionDialog";
import { Privacy } from "../src/settings/Privacy";
import type { StatusSnapshot } from "../src/backendTypes";

const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" })),
  traces = signal<string[]>([]);
let previews = 0,
  status: StatusSnapshot;
const posts = signal(0),
  invalidations = signal(0);
const to = "2026-11-21T00:05:00Z";
connect(
  testHost("timeline", {
    get_status: async () => {
      const base = (await sample("get_status", {})) as StatusSnapshot;
      status = {
        ...base,
        remote: {
          ...base.remote,
          mode: "remote",
          generation: 7,
          role: "admin",
          channel: { kind: "direct", origin: "http://fixture.example" },
        } as StatusSnapshot["remote"],
      };
      return status;
    },
    panel_invalidate_reads: () => invalidations.update((n) => n + 1),
    diagnostic_button: (args) => traces.update((list) => [...list, String(args.button)]),
    hub_request: async (args) => {
      const query = args.query as { backend_generation?: string },
        body = args.body as { minutes: number; to?: string; selection?: string };
      if (args.path === "/v1/privacy/forget/preview") {
        if (query.backend_generation !== "7" || args.method !== "POST") throw Error("incorrect preview target");
        const { minutes } = body;
        if (minutes === 15) await new Promise((resolve) => setTimeout(resolve, 300));
        const count = minutes === 15 ? 40 : minutes === 180 ? 0 : ++previews === 1 ? 2 : 3;
        return {
          status: 200,
          body: {
            minutes,
            from: new Date(Date.parse(to) - minutes * 60000).toISOString(),
            to,
            count,
            selection: "preview" + count,
          },
        };
      }
      if (args.path === "/v1/privacy/forget") {
        posts.update((n) => n + 1);
        if (query.backend_generation !== "7" || args.method !== "POST" || body.minutes !== 60 || body.to !== to)
          throw Error("incorrect removal target");
        if (body.selection === "preview2") return { status: 409, body: null };
        if (body.selection !== "preview3") throw Error("unreviewed plan");
        return { status: 200, body: { deleted: 3 } };
      }
      return sample("hub_request", args);
    },
  }).transport,
);
function App() {
  const ready = initialize(false);
  cleanup(
    keymap.bind({
      "alt+d": () => {
        status = { ...status, remote: { ...status.remote!, role: "view" } };
        applyStatus(status);
      },
    }),
  );
  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      {ready() ? <Privacy /> : null}
      <Text>{"posted " + posts()}</Text>
      <Text>{"invalidations " + invalidations()}</Text>
      <Text>{traces().join(",")}</Text>
      {route().page === "recentDeletion" ? <RecentDeletionDialog generation={7} /> : null}
    </View>
  );
}
mount(App);
