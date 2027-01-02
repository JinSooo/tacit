import "unicode-segmenter/intl-polyfill";
import { cleanup, keymap, mount } from "nsh";
import { Root } from "../src/main";
import { testHost } from "./fixture";
import { connect } from "../src/bridge";
import { fixture } from "../src/mock";
import { shiftDay, toDayKey } from "../src/dates";
import { changed, location, openSearchResult } from "../src/session";
import type { DayView, HistoryGroups, HistoryRecord } from "../src/backendTypes";
const sample = fixture(new URLSearchParams("mock=detailed-multiple-devices&lang=zh"));
const today = toDayKey();
let fail = false,
  incomplete = false,
  longOverview = false;
const bridge = testHost("detailed-multiple-devices", {
  hub_request: async (args) => {
    const path = String(args.path);
    if (incomplete && path === "/v1/history/segments") {
      incomplete = false;
      return { status: 200, body: { segments: [] } };
    }
    if (fail && path === "/v1/history/segments") {
      fail = false;
      return { status: 503, body: null };
    }
    const reply = (await sample("hub_request", args)) as { status: number; body: unknown };
    if (path === "/v1/days/" + today && reply.status === 200) {
      const day = reply.body as DayView;
      if (day.detail && longOverview) {
        day.detail.overview_closed = true;
        day.detail.summary =
          "志愿者确认了春季交换活动的签到流程。装种子的小纸包需要标注植物名、来源和采集月份，现场还要保留一份填好的样例。图册先收录六种候鸟，按河口与芦苇地分组，照片和飞行姿态的说明放在一起。两名志愿者会在周六早上抵达。";
      }
      for (const item of day.detail?.items ?? [])
        item.devices = [item.id === "today-activity-atlas" ? "win-sample02" : "win-sample01"];
    }
    if (path === "/v1/records" && args.query && (args.query as { limit?: string }).limit === "500") {
      const { records } = reply.body as { records: HistoryRecord[] };
      for (const r of records) {
        if (r.id === "today-note") r.device = "win-sample02";
        if (r.id === "today-screen") r.sensitivity = "private";
      }
    }
    if (path === "/v1/history/segments" && reply.status === 200) {
      const group = (reply.body as HistoryGroups).segments.find((s) => s.record_ids.includes("today-seed"));
      if (group) {
        group.id = "seed-group";
        group.apps = [
          { source: "windows.screen", app: "code.exe", seconds: 120 },
          { source: "codex.session", seconds: 1320 },
        ];
        group.end_ms = Date.parse(today + "T10:46:00");
        group.active_seconds = 1320;
      }
    }
    return reply;
  },
});
connect(bridge.transport);
function Demo() {
  cleanup(
    keymap.bind(
      {
        "alt+1": () => {
          fail = true;
        },
        "alt+5": () => { incomplete = true; },
        "alt+2": () => location({ day: today, record: "today-seed" }),
        "alt+4": () => {
          longOverview = true;
          changed();
        },
        "alt+3": () =>
          openSearchResult({
            day: shiftDay(today, -2),
            record: "earlier-note",
            search: { version: "earlier-note", query: "候鸟" },
          }),
      },
      { when: "always" },
    ),
  );
  return <Root panel={false} />;
}
mount(Demo);
