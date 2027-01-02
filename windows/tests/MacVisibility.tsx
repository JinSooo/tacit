import "unicode-segmenter/intl-polyfill";
import { cleanup, host as engine, keymap, mount, signal, Text, View } from "nsh";
import { Root } from "../src/main";
import { connect } from "../src/bridge";
import type { StatusSnapshot } from "../src/backendTypes";
import { fixture } from "../src/mock";
import { toDayKey } from "../src/dates";
import { testHost } from "./fixture";

const sample = fixture(new URLSearchParams("mock=timeline&lang=zh"));
const requests = signal(0);
const host = testHost("timeline", {
  hub_request: args => {
    if (args.path === "/v1/days/" + toDayKey()) requests.update(n => n + 1);
    return sample("hub_request", args);
  },
});
connect({ ...host.transport, params: { mac: true, preferences: {} } });

function App() {
  const reveal = (visible: boolean, sessionLocked = false) =>
    host.send("reader-visibility", { visible, sessionLocked, gainedFocus: false });
  cleanup(keymap.bind({
    "alt+1": () => reveal(false),
    "alt+2": () => reveal(true),
    "alt+3": () => reveal(false, true),
    "alt+4": () => { reveal(false); reveal(true); },
    "alt+5": () => { reveal(false); reveal(false, true); },
  }));
  return (
    <View style={{ flex: 1 }}>
      <Text>{"day reads " + requests()}</Text>
      <Root panel={false} startup={{
        status: sample("get_status") as StatusSnapshot,
        local: { version: "1.2.0", port: 1, language: "zh", firstWeekday: 1 },
        locked: engine.params.locked === true,
        openingDay: engine.params.openingDay === true,
      }} />
    </View>
  );
}
mount(App);
