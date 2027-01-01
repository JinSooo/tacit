import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import { Root } from "../src/main";
import { fixture } from "../src/mock";
import { readerFocused } from "../src/useResource";
import type { TimelinePage, Project } from "../src/backendTypes";
import { testHost } from "./fixture";
const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" }));
const progress = signal(0),
  earlier = signal(0),
  queries = signal(0),
  asks = signal(0),
  projects = signal(0);
let skip = 0,
  broken = false;
const host = testHost("timeline", {
  hub_request: async (args) => {
    if (args.path === "/v1/ask") asks.update((n) => n + 1);
    if (args.path === "/v1/projects") {
      projects.update((n) => n + 1);
      const reply = (await sample("hub_request", args)) as { body: { projects: Project[] } };
      if (skip > 0) {
        skip--;
        reply.body.projects = reply.body.projects.filter((p) => p.id !== "seed-library");
      }
      return reply;
    }
    const filter = (args.query ?? {}) as { project_id?: string; before?: string; q?: string };
    if (args.path === "/v1/timeline" && (filter.project_id || filter.q)) {
      if (filter.project_id) {
        if (filter.before) earlier.update((n) => n + 1);
        else progress.update((n) => n + 1);
      } else queries.update((n) => n + 1);
      if (filter.before && broken) {
        broken = false;
        return { status: 503, body: null };
      }
      const reply = (await sample("hub_request", args)) as { body: TimelinePage };
      const days = reply.body.days;
      return { status: 200, body: { days: days.slice(0, 1), next_cursor: days.length > 1 ? days[0]!.date : null } };
    }
    if (args.path === "/v1/records" && filter.q) return { status: 200, body: { records: [], next_cursor: null } };
    return sample("hub_request", args);
  },
});
connect(host.transport);
function App() {
  cleanup(
    keymap.bind(
      {
        "alt+r": readerFocused,
        "alt+f": () => {
          broken = true;
        },
        "alt+x": () => {
          skip = 2;
          readerFocused();
        },
        "alt+v": () => {
          skip = 1;
          readerFocused();
        },
      },
      { when: "always" },
    ),
  );
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 10 }}>
        <Text>{"head " + progress()}</Text>
        <Text>{"earlier " + earlier()}</Text>
        <Text>{"search " + queries()}</Text>
        <Text>{"asks " + asks()}</Text>
        <Text>{"lists " + projects()}</Text>
      </View>
      <Root panel={false} />
    </View>
  );
}
mount(App);
