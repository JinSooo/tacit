import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import { Root } from "../src/main";
import { fixture } from "../src/mock";
import { shiftDay, toDayKey } from "../src/dates";
import { changeDay } from "../src/session";
import type { NoteRecord } from "../src/timeline/note";
import { testHost } from "./fixture";
const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" })),
  date = toDayKey();
const writes: NoteRecord[] = [],
  result = signal("");
const host = testHost("timeline", {
  hub_request: (args) => {
    if (args.path === "/v1/records" && args.method === "POST") {
      const value = args.body as NoteRecord;
      writes.push(value);
      const first = writes[0]!;
      if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value.id) || value.source !== "manual.note") throw Error("Malformed note");
      result.set(
        [
          writes.length,
          value.id === first.id ? "same" : "changed",
          value.kind,
          value.t_start.slice(11, 16),
          value.t_end?.slice(11, 16),
          value.title,
          value.body,
        ]
          .filter(Boolean)
          .join(" "),
      );
      return writes.length === 1 ? { status: 409, body: null } : { status: 200, body: { accepted: 0, duplicates: 1 } };
    }
    return sample("hub_request", args);
  },
});
connect(host.transport);
function App() {
  cleanup(keymap.bind({ "alt+y": () => changeDay(shiftDay(date, -10)) }));
  return (
    <View style={{ flex: 1 }}>
      <Text>{result() || "no notes"}</Text>
      <Root panel={false} />
    </View>
  );
}
mount(App);
