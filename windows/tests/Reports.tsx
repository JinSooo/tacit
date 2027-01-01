import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import { Root } from "../src/main";
import { fixture } from "../src/mock";
import { settings } from "../src/session";
import { report } from "../src/report/actions";
import { testHost } from "./fixture";
const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" }));
const opened = signal(0),
  posted = signal(0),
  buttons = signal<string[]>([]);
const host = testHost("timeline", {
  settings_diagnostic: () => ({
    startup_error: "db_open_failed",
    screen: { sent: 17, last_error: "C:/mock/database" },
    private_title: "synthetic secret",
  }),
  diagnostic_button: (args) => buttons.update((v) => [...v, String(args.button)]),
  diagnostic_report_context: () => ({
    version: "1.2.3",
    system: { platform: "Windows", build: 26100 },
    buttons: ["retry", "unrecognised field"],
    private_title: "synthetic secret",
    incomplete: true,
  }),
  diagnostic_open_issue: (args) => {
    const u = String(args.url);
    if (
      !u.startsWith("https://github.com/JinSooo/tacit/issues/new?") ||
      u.includes("synthetic") ||
      u.includes("unrecognised")
    )
      throw Error("invalid issue");
    opened.update((n) => n + 1);
  },
  hub_request: async (args) => {
    if (args.path === "/v1/diagnostic-cases") posted.update((n) => n + 1);
    return sample("hub_request", args);
  },
});
connect(host.transport);
function App() {
  cleanup(keymap.bind({ "alt+a": () => settings("advanced"), "alt+i": () => report("timeline_load") }));
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 10 }}>
        <Text>{"posted " + posted()}</Text>
        <Text>{"opened " + opened()}</Text>
        <Text>{buttons().join(",")}</Text>
      </View>
      <Root panel={false} />
    </View>
  );
}
mount(App);
