import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import { Root } from "../src/main";
import { fixture } from "../src/mock";
import { toDayKey } from "../src/dates";
import type { DayView } from "../src/backendTypes";
import { status } from "../src/session";
import { testHost } from "./fixture";

const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" })),
  path = "/v1/days/" + toDayKey();
const writes = signal(0),
  receipt = signal(""),
  sent = signal("");
let finish: ((status: number) => void) | undefined;
const host = testHost("timeline", {
  hub_request: async (args) => {
    if (String(args.path).startsWith(path + "/segments/")) {
      const body = args.body as {
        expected_description?: string;
        record_ids?: string[];
        t_start?: string;
        description?: string;
      };
      writes.update((n) => n + 1);
      sent.set(
        [args.method, body.record_ids?.join(","), body.expected_description?.slice(0, 6), body.description]
          .filter(Boolean)
          .join(" "),
      );
      const code = await new Promise<number>((resolve) => {
        finish = resolve;
      });
      if (code === 409) {
        await sample("hub_request", {
          method: "PATCH",
          path: path + "/segments/today-activity-seed",
          body: { description: "换种会改在上午" },
        });
      }
      if (code !== 200) return { status: code, body: null };
      if (args.method === "POST") return { status: code, body: { excluded: 1 } };
    }
    const result = (await sample("hub_request", args)) as { body: DayView };
    if (args.path === path && result.body?.detail) result.body.detail.overview_closed = true;
    return result;
  },
  note_page_reload: (args) => {
    if (args.reason === "clear.own_edit") receipt.set("cleared");
  },
});
connect(host.transport);
function App() {
  cleanup(
    keymap.bind(
      {
        "alt+p": () => {
          const previous = status()!;
          host.send("status-changed", {
            ...previous,
            remote: {
              ...previous.remote,
              mode: "remote",
              generation: previous.remote?.generation ?? 0,
              role: "view",
              channel: { kind: "direct" },
            },
          });
        },
        "alt+x": () => finish?.(403),
        "alt+r": () => finish?.(429),
        "alt+c": () => finish?.(409),
        "alt+s": () => finish?.(200),
        "alt+l": () => host.send("reader-visibility", { visible: false, sessionLocked: true }),
        "alt+u": () => host.send("reader-visibility", { visible: true, sessionLocked: false }),
      },
      { when: "always" },
    ),
  );
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Text>{"writes " + writes()}</Text>
        <Text>{sent()}</Text>
        <Text>{receipt()}</Text>
      </View>
      <Root panel={false} />
    </View>
  );
}
mount(App);
