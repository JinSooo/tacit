import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import { Root } from "../src/main";
import { fixture } from "../src/mock";
import { refreshDay } from "../src/session";
import { shiftDay, toDayKey } from "../src/dates";
import type { DayView, StatusSnapshot } from "../src/backendTypes";
import type { WindowTarget } from "../src/panel/target";
import { testHost } from "./fixture";

const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" })),
  date = toDayKey();
let snapshot: StatusSnapshot,
  next: WindowTarget | null = null,
  agent: unknown = null,
  removed = false;
const changes = signal(0),
  reads = signal(0),
  check = signal(0),
  cleared = signal(0),
  receipt = signal(""),
  statusCount = signal(0);
const host = testHost("timeline", {
  get_status: async () => {
    statusCount.update((n) => n + 1);
    return (snapshot ??= (await sample("get_status", {})) as StatusSnapshot);
  },
  take_window_target: () => {
    const found = next;
    next = null;
    return found;
  },
  take_agent_link: () => {
    const found = agent;
    agent = null;
    return found;
  },
  check_update: () => {
    check.update((n) => n + 1);
    return sample("check_update", {});
  },
  close_reader_window: () => receipt.set("closed reader"),
  note_page_reload: (args) => {
    if (args.reason === "timeline.changed") changes.update((n) => n + 1);
    if (args.reason === "clear.sync_removed") cleared.update((n) => n + 1);
  },
  hub_request: (args) => {
    if (args.path === "/v1/days/" + date) {
      reads.update((n) => n + 1);
      if (removed) return { status: 200, body: { date, detail: null, drafts: [] } };
      const result = sample("hub_request", args) as { body: DayView };
      result.body.detail!.overview_closed = true;
      return result;
    }
    return sample("hub_request", args);
  },
  withdrawn: (args) => receipt.set("ack " + args.ticket),
});
connect(host.transport);

function target(value: WindowTarget) {
  next = value;
  host.send("window-target", null);
}
function visibility(visible: boolean, sessionLocked = false, gainedFocus = false) {
  host.send("reader-visibility", { visible, sessionLocked, gainedFocus });
}
function sync(projection: number, withdrawn?: number) {
  snapshot = {
    ...snapshot,
    remote: {
      ...snapshot.remote,
      mode: "local",
      generation: 0,
      projection_generation: projection,
      projection_withdrawal: withdrawn ? { generation: withdrawn, reset: false } : null,
    } as StatusSnapshot["remote"],
  };
  host.send("status-changed", snapshot);
}
function App() {
  cleanup(
    keymap.bind(
      {
        "alt+m": () => refreshDay(shiftDay(date, 1)),
        "alt+1": () => target({ page: "record", date, id: "today-seed" }),
        "alt+2": () => target({ page: "update" }),
        "alt+3": () => target({ page: "timeline" }),
        "alt+4": () => target({ page: "settings" }),
        "alt+5": () => {
          agent = { page: "project", id: "seed-library" };
          host.send("window-target", null);
        },
        "alt+6": () => target({ page: "source", id: "agent-sessions" }),
        "alt+7": () => target({ page: "agentReads" }),
        "alt+8": () => target({ page: "recentDeletion", generation: 43 }),
        "alt+9": () => target({ page: "recentDeletion", generation: 0 }),
        "alt+r": () => {
          for (let i = 0; i < 12; i++) visibility(true);
        },
        "alt+f": () => visibility(true, false, true),
        "alt+h": () => visibility(false),
        "alt+l": () => visibility(false, true),
        "alt+u": () => visibility(true),
        "alt+s": () => sync(1),
        "alt+d": () => {
          removed = true;
          sync(3, 2);
        },
        "alt+g": () => sync(4, 2),
        "alt+w": () => {
          removed = true;
          host.send("segment-cut-withdraw", { ticket: "batch", all: true, roots: [], origins: [] });
        },
      },
      { when: "always" },
    ),
  );
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Text>{"loads " + reads()}</Text>
        <Text>{"changes " + changes()}</Text>
        <Text>{"withdrawals " + cleared()}</Text>
        <Text>{"updates " + check()}</Text>
        <Text>{"status " + statusCount()}</Text>
        <Text>{receipt()}</Text>
      </View>
      <Root panel={false} />
    </View>
  );
}
mount(App);
