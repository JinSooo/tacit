import "unicode-segmenter/intl-polyfill";
import { mount, View, signal, Text } from "nsh";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import { initialize } from "../src/session";
import { Button, Row } from "../src/ui/Controls";
import type { ImportView, ImportAction } from "../src/wechat-import/types";
import { WeChatImport } from "../src/wechat-import/WeChatImport";

// Only the Rust queue would see file paths. Exercise the same events with
// in-memory tickets and fictional names, no contact with another process.
const first = Date.UTC(2026, 7, 5, 10);
let view: ImportView | null = null;
const log = signal(""),
  saved = signal(0);
const host = testHost("timeline", {
  wechat_import_next: () => view,
  wechat_import_action: async (args) => {
    if (!view || args.ticket !== view.ticket) throw Error("changed ticket");
    const action = args.action as ImportAction;
    if (action.type === "close") {
      view = null;
      return view;
    }
    const ticket = view.ticket;
    if (action.type === "choose" && view.state === "form") {
      view = { ...view, choice: action.choice, suggested: "周末步道", canSave: true };
      log.set("owner " + action.choice);
    } else if (action.type === "save" && view.state === "form") {
      if (!view.canSave) throw Error("missing choice");
      log.set("ticket " + ticket + " name " + (action.name ?? "auto"));
      if (action.name === "retry") {
        view = { ticket, state: "retry", remaining: 2 };
        return view;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      saved.update((n) => n + 1);
      view = { state: "saved", ticket, saved: 2, skipped: 1, previous: 0 };
    } else if (action.type === "retry") {
      log.set("retried " + ticket);
      view = { ticket, state: "saved", saved: 0, skipped: 0, previous: 2 };
    }
    return view;
  },
});
connect(host.transport);
function begin(ticket: number) {
  view =
    ticket === 3
      ? { ticket, state: "onlyMedia" }
      : {
          ticket,
          state: "form",
          count: 3,
          first,
          last: first + 120000,
          speakers: ["小松", "小桥"],
          suggested: ticket === 1 ? null : "试播",
          choice: ticket === 1 ? null : 0,
          canSave: ticket !== 1,
        };
  host.send("wechat-import-ready", {});
}
function App() {
  const started = initialize(false);
  return (
    <View style={{ flex: 1, padding: 20 }}>
      <Row>
        {[1, 2, 3].map((id) => (
          <Button id={"batch-" + id} label={"batch " + id} onPress={() => begin(id)} />
        ))}
      </Row>
      <Text>{log()}</Text>
      <Text>{"saved=" + saved()}</Text>
      {started() ? <WeChatImport /> : null}
    </View>
  );
}
mount(App);
