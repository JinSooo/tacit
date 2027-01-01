import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { connect } from "../src/bridge";
import { Root } from "../src/main";
import { fixture } from "../src/mock";
import { toDayKey } from "../src/dates";
import type { DayView, DistillRequest } from "../src/backendTypes";
import type { ServiceStatus } from "../src/settingsTypes";
import { testHost } from "./fixture";

const sample = fixture(new URLSearchParams({ mock: "timeline", lang: "zh" })),
  date = toDayKey();
const posted = signal(0),
  reply = signal("idle");
const manual: DistillRequest = {
  id: "current",
  kind: "organize_now",
  status: "queued",
  created_at: date + "T12:00:00",
  from: date,
  to: date,
};
const automatic: DistillRequest = { ...manual, id: "trigger", kind: "regen_days" };
let running = false,
  paused = true,
  failed = false,
  polished = false;
const wait = { kind: "rate_limited", until: new Date(Date.now() + 1800000).toISOString() };
const host = testHost("timeline", {
  hub_request: (args) => {
    if (args.path === "/v1/distill/requests") {
      if (args.method === "POST") {
        if ((args.body as { kind?: string }).kind !== "organize_now") throw new Error("unexpected request");
        posted.update((n) => n + 1);
        if (failed) return { status: 409, body: null };
        running = true;
        return {
          status: 202,
          body: { request: { ...manual }, already_organizing: false, cooldown: paused ? wait : null },
        };
      }
      reply.set(running ? manual.status : "catchup");
      return { status: 200, body: { requests: running ? [automatic, { ...manual }] : [automatic] } };
    }
    if (args.path === "/v1/status") {
      const response = sample("hub_request", args) as { body: ServiceStatus };
      response.body.distill.cooldown = running && paused ? wait : null;
      return response;
    }
    if (args.path === "/v1/days/" + date && polished) {
      const response = sample("hub_request", args) as { body: DayView };
      response.body.drafts = [];
      return response;
    }
    return sample("hub_request", args);
  },
});
connect(host.transport);
function refresh() {
  host.send("reader-visibility", { visible: true, sessionLocked: false, gainedFocus: true });
}
function App() {
  cleanup(
    keymap.bind({
      "alt+r": () => {
        paused = false;
        running = true;
        manual.status = "running";
        refresh();
      },
      "alt+d": () => {
        manual.status = "done";
        manual.unfinished_drafts = 1;
        refresh();
      },
      "alt+p": () => {
        polished = true;
        refresh();
      },
      "alt+f": () => {
        failed = !failed;
      },
      "alt+e": () => {
        manual.status = "failed";
        manual.error = "auth:401";
        refresh();
      },
    }),
  );
  return (
    <View style={{ flex: 1 }}>
      <Text>{posted() + " " + reply()}</Text>
      <Root panel={false} />
    </View>
  );
}
mount(App);
